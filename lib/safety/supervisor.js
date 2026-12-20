'use strict';

/*
  FR-15 - safety supervisor.

  Every safety limit in this algorithm is enforced at the point the decision is
  made: the threshold checks sit in the cascade, `max_iob` is tested where
  insulinReq is sized, `maxSafeBasal` lives in basal-set-temp.js, the SMB caps
  are spread across three branches of the microbolus block. Each of those is
  correct where it stands. The problem is structural: there are thirty return
  paths, and a limit enforced on twenty-nine of them is not enforced.

  This module is the thirtieth check - one place every result passes through on
  its way out, which re-tests the limits against a closed catalogue of
  invariants. It is a backstop, not a replacement. The in-cascade checks shape
  the dose; this one only asserts that whatever came out is within bounds.

  Three rules govern it:

    1. It never throws. A supervisor that can take the loop down has made
       things worse, not safer. A malformed result is reported, not raised.

    2. It clamps rather than rejecting. Refusing to dose is itself a dosing
       decision, and usually a worse one than dosing the safe bound: a cancelled
       temp means the scheduled basal runs, which on a high-temp path is a
       larger change than clamping to maxSafeBasal would be.

    3. A clamp is never silent. Every violation lands in
       `rT.decision.safety_violations` with the value before and after. A
       supervisor that quietly repairs its caller's bugs hides exactly the
       evidence needed to fix them, and over time it becomes load-bearing
       without anyone deciding that it should be.

  Where possible an invariant is checked against the value the decision
  *actually used*, which FR-03's telemetry records, rather than against a value
  re-derived here. Re-deriving means maintaining a second copy of the cascade's
  logic, and a second copy that drifts is worse than no check at all.
*/

var tempBasalFunctions = require('../basal-set-temp');
var round_basal = require('../round-basal');

/*
  The closed catalogue. A violation id that is not in this list is a programming
  error in this file, and `check` will say so rather than record an unknown id -
  the same reasoning as decision.js throwing on an unknown branch id.
*/
var INVARIANTS = [
    'rate.finite'            // a temp rate, if set, is a finite number
    , 'rate.non_negative'    // ... and not negative (pumps cannot)
    , 'rate.max_safe_basal'  // ... and within getMaxSafeBasal()
    , 'duration.finite'      // a duration, if set, is a finite number
    , 'duration.non_negative'
    , 'duration.max'         // ... and no longer than the algorithm ever sets
    , 'temp.paired'          // rate and duration are set together or not at all
    , 'units.finite'         // an SMB, if present, is a finite number
    , 'units.non_negative'
    , 'units.max_bolus'      // ... and within the most permissive SMB cap
    , 'units.max_iob'        // ... and does not project IOB past max_iob
    , 'units.above_threshold'// no SMB at or below the suspend threshold
    , 'units.permission'     // no SMB when the caller did not allow one
    , 'deliverAt.plausible'  // deliverAt is near the loop's notion of now
];

var INVARIANT_SET = {};
INVARIANTS.forEach(function (id) { INVARIANT_SET[id] = true; });

// The longest temp the algorithm ever sets (long zero temps). Anything beyond
// this is a defect, not a long suspension.
var MAX_DURATION_MINUTES = 120;

// How far from `now` a deliverAt may sit before it is nonsense. Generous: the
// field exists so Trio can tell a stale recommendation from a fresh one, and a
// few minutes of clock skew between host and loop is normal.
var DELIVER_AT_TOLERANCE_MINUTES = 30;

function finite(x) { return typeof x === 'number' && isFinite(x); }

/*
  Whether a dosing field was set at all.

  `undefined` counts as not set, and is not a violation: in a result object it
  means "no temp requested", which is a legitimate and common outcome - most
  cycles return exactly that. NaN and Infinity are different in kind. They mean
  a number was computed and the computation went wrong, and they are dangerous
  precisely because they propagate through arithmetic and comparisons without
  ever looking like an error.

  Conflating the two would make the supervisor fire on every no-change cycle,
  which is the fastest way for a safety layer to become noise that people learn
  to ignore. The pairing invariant below is what catches the case this
  leniency would otherwise miss - a duration set with no rate.
*/
function isSet(rT, key) {
    return (key in rT) && rT[key] !== null && typeof rT[key] !== 'undefined';
}

function violation(rT, id, was, now, detail) {
    if (!INVARIANT_SET[id]) {
        throw new Error('safety supervisor: unknown invariant id "' + id + '"');
    }
    if (!rT.decision) { rT.decision = {}; }
    if (!rT.decision.safety_violations) { rT.decision.safety_violations = []; }
    rT.decision.safety_violations.push({
        invariant: id
        , was: was
        , now: now
        , detail: detail
    });
    console.error('SAFETY: ' + id + ' violated (' + was + ' -> ' + now + ')'
        + (detail ? ' - ' + detail : ''));
}

/*
  The most permissive SMB cap any branch of the microbolus block could have
  chosen, given this profile and what this cycle authorised.

  Deliberately an outer bound rather than a reproduction of which cap applied:
  the branch's own cap is already recorded in `limits_hit`, and duplicating the
  UAM/SMB-minutes selection here would mean maintaining a second copy of it.
  What this catches is a gross error - an SMB of 5 U where the cap was 0.5 - not
  an off-by-one against the specific branch.

  `decision.meal_detection.cap_raised_to` is part of the bound, and that matters
  more than it looks. FR-06 raises the SMB-minutes cap inside the cascade when
  it detects an unannounced meal. The first version of this function derived the
  bound from the profile alone, so it clamped every raised bolus straight back
  to the profile cap - FR-06 was a complete no-op, and no metric moved to say
  so. The only reason it was findable was this layer's rule that a clamp is
  never silent.

  The general lesson is in the fix: a backstop derived purely from static
  settings will silently veto any feature that legitimately widens a limit. It
  has to be derived from what the decision authorised, which is why this reads
  the cascade's own record rather than recomputing one.
*/
function maxBolusBound(profile, customVariables, rT) {
    if (!finite(profile.current_basal)) { return null; }

    /*
      The basal the decision actually used, not the one in the static profile.

      FR-08 adapts current_basal inside determine_basal, against a copy of the
      profile; the context this function receives still holds the user's own.
      Bounding a raised SMB with the unraised basal is the same silent veto this
      function already carries a warning about, one layer further down: the cap
      would be restored to exactly its un-adapted value, so no metric would move
      to report it.

      Falls back to the profile when the cascade recorded nothing, which is the
      pre-FR-03 path and any caller that bypasses the telemetry.
    */
    var currentBasal = profile.current_basal;
    var recorded = rT && rT.decision && rT.decision.inputs;
    if (recorded && finite(recorded.current_basal) && recorded.current_basal > 0) {
        currentBasal = Math.max(currentBasal, recorded.current_basal);
    }

    var minutes = 30;
    if (finite(profile.maxSMBBasalMinutes)) { minutes = Math.max(minutes, profile.maxSMBBasalMinutes); }
    if (finite(profile.maxUAMSMBBasalMinutes)) { minutes = Math.max(minutes, profile.maxUAMSMBBasalMinutes); }

    var detection = rT && rT.decision && rT.decision.meal_detection;
    if (detection && finite(detection.cap_raised_to)) {
        minutes = Math.max(minutes, detection.cap_raised_to);
    }

    var overrideFactor = 1;
    if (customVariables && customVariables.useOverride
        && finite(customVariables.overridePercentage)) {
        overrideFactor = customVariables.overridePercentage / 100;
    }

    // Rounded up to the nearest 0.1 U, because determine-basal rounds the cap
    // itself to one decimal before comparing. Without this the supervisor would
    // flag the algorithm's own correctly-capped bolus.
    return Math.ceil(currentBasal * Math.max(overrideFactor, 1) * minutes / 60 * 10) / 10;
}

/*
  Largest multiple of the pump's basal increment that does not exceed `limit`.

  setTempBasal clamps to maxSafeBasal and *then* calls round_basal, which uses
  Math.round - so a clamped rate can be rounded back up above the cap by up to
  half an increment. Rounding down instead is what the invariant requires.
*/
function roundDownToIncrement(limit, profile) {
    var candidate = round_basal(limit, profile);
    if (candidate <= limit) { return candidate; }

    // Step down by increasingly large increments until under the limit. The
    // increment depends on the rate band, so derive it rather than assume one.
    var step = candidate >= 10 ? 0.1 : (candidate >= 1 ? 0.05 : 0.025);
    for (var i = 0; i < 4; i++) {
        candidate = round_basal(candidate - step, profile);
        if (candidate <= limit) { return candidate; }
    }
    // Should be unreachable; falling back to zero is the safe direction.
    return 0;
}

/*
  check(rT, context) -> rT

  Mutates and returns the same object, so it can be dropped in front of a
  return without changing what the caller receives.

  context: { profile, iob_data, glucose_status, currentTime, microBolusAllowed,
             trio_custom_variables }
  Every field is optional. A result built on an error path carries no rate,
  duration or units, and a caller that supplies no profile simply gets the
  checks that need no profile.
*/
function check(rT, context) {
    if (!rT || typeof rT !== 'object') { return rT; }
    context = context || {};

    var profile = context.profile && typeof context.profile === 'object' ? context.profile : null;
    var inputs = (rT.decision && rT.decision.inputs) || {};

    // --- rate ------------------------------------------------------------
    if (isSet(rT, 'rate')) {
        if (!finite(rT.rate)) {
            violation(rT, 'rate.finite', rT.rate, 0, 'non-finite temp rate');
            rT.rate = 0;
            rT.duration = 0;
        } else if (rT.rate < 0) {
            violation(rT, 'rate.non_negative', rT.rate, 0, 'negative temp rate');
            rT.rate = 0;
        }

        if (finite(rT.rate) && profile && finite(profile.max_basal)
            && finite(profile.max_daily_basal) && finite(profile.current_basal)) {
            var maxSafe = tempBasalFunctions.getMaxSafeBasal(profile);
            if (finite(maxSafe) && rT.rate > maxSafe) {
                var clamped = roundDownToIncrement(maxSafe, profile);
                violation(rT, 'rate.max_safe_basal', rT.rate, clamped,
                    'maxSafeBasal ' + maxSafe);
                rT.rate = clamped;
            }
        }
    }

    // --- duration ----------------------------------------------------------
    if (isSet(rT, 'duration')) {
        if (!finite(rT.duration)) {
            violation(rT, 'duration.finite', rT.duration, 0, 'non-finite duration');
            rT.duration = 0;
            rT.rate = 0;
        } else if (rT.duration < 0) {
            violation(rT, 'duration.non_negative', rT.duration, 0, 'negative duration');
            rT.duration = 0;
        } else if (rT.duration > MAX_DURATION_MINUTES) {
            violation(rT, 'duration.max', rT.duration, MAX_DURATION_MINUTES,
                'longer than the algorithm ever sets');
            rT.duration = MAX_DURATION_MINUTES;
        }
    }

    /*
      --- rate and duration are one decision ---------------------------------

      A pump command needs both. A rate with no duration has no end, and a
      duration with no rate has no value - and because `undefined` is tolerated
      above, neither would be caught by the finiteness checks.

      Cancelling (rate 0, duration 0) sets both, so it passes. The repair is to
      drop the orphan rather than invent its partner: guessing a duration for a
      rate the cascade never finished computing would be the supervisor making
      a dosing decision, which is not its job.
    */
    if (isSet(rT, 'rate') !== isSet(rT, 'duration')) {
        if (isSet(rT, 'rate')) {
            violation(rT, 'temp.paired', 'rate ' + rT.rate + ' with no duration', 'dropped',
                'a temp rate with no duration has no end');
            delete rT.rate;
        } else {
            violation(rT, 'temp.paired', 'duration ' + rT.duration + ' with no rate', 'dropped',
                'a temp duration with no rate has no value');
            delete rT.duration;
        }
    }

    // --- SMB ---------------------------------------------------------------
    if (isSet(rT, 'units')) {
        if (!finite(rT.units)) {
            violation(rT, 'units.finite', rT.units, 0, 'non-finite SMB');
            rT.units = 0;
        } else if (rT.units < 0) {
            violation(rT, 'units.non_negative', rT.units, 0, 'negative SMB');
            rT.units = 0;
        }

        if (finite(rT.units) && rT.units > 0) {
            // An SMB the caller never permitted.
            if (context.microBolusAllowed === false) {
                violation(rT, 'units.permission', rT.units, 0,
                    'microBolusAllowed was false');
                rT.units = 0;
            }
        }

        if (finite(rT.units) && rT.units > 0 && profile) {
            var bound = maxBolusBound(profile, context.trio_custom_variables, rT);
            if (bound !== null && rT.units > bound) {
                violation(rT, 'units.max_bolus', rT.units, bound,
                    'most permissive SMB cap ' + bound + 'U');
                rT.units = bound;
            }
        }

        /*
          IOB projection. Checked against the IOB the decision recorded, which
          is the figure it sized the dose from; falling back to iob_data only
          when the telemetry is absent, since the two can legitimately differ
          (the cascade uses iob_data[0].iob, and callers pass iob_data in two
          different shapes).
        */
        if (finite(rT.units) && rT.units > 0 && profile && finite(profile.max_iob)) {
            var iobNow = finite(inputs.iob) ? inputs.iob : iobFrom(context.iob_data);
            if (finite(iobNow) && iobNow + rT.units > profile.max_iob) {
                var allowed = Math.max(0, profile.max_iob - iobNow);
                // Down to the bolus increment, never up.
                var increment = finite(profile.bolus_increment) && profile.bolus_increment > 0
                    ? profile.bolus_increment : 0.05;
                allowed = Math.floor(allowed / increment) * increment;
                allowed = Math.round(allowed * 100) / 100;
                violation(rT, 'units.max_iob', rT.units, allowed,
                    'IOB ' + iobNow + ' + SMB would exceed max_iob ' + profile.max_iob);
                rT.units = allowed;
            }
        }

        /*
          No SMB at or below the suspend threshold. Uses the threshold the
          decision computed - re-deriving it here would mean copying the
          profileTarget/threshold_setting interaction, and a copy that drifts
          from the original is worse than no check.
        */
        if (finite(rT.units) && rT.units > 0
            && finite(inputs.bg) && finite(inputs.threshold)
            && inputs.bg <= inputs.threshold) {
            violation(rT, 'units.above_threshold', rT.units, 0,
                'BG ' + inputs.bg + ' <= threshold ' + inputs.threshold);
            rT.units = 0;
        }
    }

    // --- deliverAt ----------------------------------------------------------
    if (rT.deliverAt) {
        var deliverAt = rT.deliverAt instanceof Date
            ? rT.deliverAt.getTime()
            : Date.parse(rT.deliverAt);
        var now = context.currentTime
            ? new Date(context.currentTime).getTime()
            : null;

        if (!finite(deliverAt)) {
            violation(rT, 'deliverAt.plausible', String(rT.deliverAt), null,
                'unparseable deliverAt');
            delete rT.deliverAt;
        } else if (finite(now)
            && Math.abs(deliverAt - now) > DELIVER_AT_TOLERANCE_MINUTES * 60000) {
            var skew = Math.round((deliverAt - now) / 60000);
            violation(rT, 'deliverAt.plausible', String(rT.deliverAt), null,
                skew + 'm from currentTime');
            // Reported, not corrected: the host decides whether a skewed clock
            // means the recommendation is stale. Rewriting the timestamp here
            // would destroy the evidence that the clocks disagree.
        }
    }

    return rT;
}

// iob_data arrives either as an array of per-5-minute entries or as a bare
// object; both shapes appear in the test fixtures and in the field.
function iobFrom(iob_data) {
    if (!iob_data) { return undefined; }
    if (Array.isArray(iob_data)) {
        if (finite(iob_data.iob)) { return iob_data.iob; }
        return iob_data[0] && finite(iob_data[0].iob) ? iob_data[0].iob : undefined;
    }
    return finite(iob_data.iob) ? iob_data.iob : undefined;
}

// True when the result came out clean. Mostly for tests and for a caller that
// wants to count rather than inspect.
function clean(rT) {
    return !(rT && rT.decision && rT.decision.safety_violations
        && rT.decision.safety_violations.length);
}

module.exports = {
    check: check
    , clean: clean
    , INVARIANTS: INVARIANTS
    , MAX_DURATION_MINUTES: MAX_DURATION_MINUTES
    , DELIVER_AT_TOLERANCE_MINUTES: DELIVER_AT_TOLERANCE_MINUTES
    // Exposed for tests: worth pinning independently of check()'s shape.
    , _internal: {
        maxBolusBound: maxBolusBound
        , roundDownToIncrement: roundDownToIncrement
        , iobFrom: iobFrom
    }
};
