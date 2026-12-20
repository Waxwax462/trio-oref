'use strict';

/*
  FR-08 - Autotune in the loop, inside a confidence corridor.

  lib/autotune/ already computes basal, ISF and CR from history, but nothing
  ever applies the result: a human reads it and edits the pump by hand. This
  module is the part that lets the loop use it, and the part that makes doing so
  defensible.

  It is NOT a tuner. It takes a tuning that lib/autotune/ already produced and
  decides how much of it may reach a dose. Everything here is a limit.

  Shape:

      var decision = autotuneAdaptation.evaluate(learned, userProfile, stored, { now: ... });
      // decision.basal_factor / isf_factor / cr_factor are multipliers on the
      // USER's profile, each already clamped, rate-limited and gated.

  The factors multiply the user's own profile, never the previous factor. A
  corridor expressed against the user's settings cannot drift: that is the whole
  point of anchoring to them rather than to yesterday's output.

  ---------------------------------------------------------------------------
  Why each limit exists

  1. Corridor (ratio vs the user's profile). lib/autotune/ has its own
     autosens_min..autosens_max clamp, but that clamp protects a value a human
     is about to read. Once the output reaches insulin delivery unread, the
     corridor has to be narrower than the one a reviewing human needed, and it
     has to be separate per quantity.

  2. Daily rate limit. A corridor alone permits the full excursion in a single
     night. A ±20% basal change arriving at once is a change a user cannot
     attribute to anything, which is how trust in an adaptive system dies. The
     limit is per elapsed day, not per run, so two runs in one day cannot buy
     two steps.

  3. Data density gate, per quantity. CR is tuned from meal data, which is the
     noisiest input in the system (announced carbs are an estimate of an
     estimate). Basal is tuned from quiet overnight stretches, which are the
     cleanest. They therefore get different evidence thresholds and different
     corridors, and a shortage of meal data must not block basal learning.

  4. Decay, not freeze, after a long evidence drought. See HOLD_DAYS below.
*/

/*
  Corridor half-widths, as a fraction of the user's profile value.

  CR is deliberately the narrowest. The FR asks for this, and the reason is
  visible in lib/autotune/index.js itself: CR is derived from CRData, whose
  every row depends on the user having announced carbs correctly, and the
  tuner's own comment admits meal data is the least trustworthy.
*/
var CORRIDOR_BASAL = 0.20;
var CORRIDOR_ISF = 0.20;
var CORRIDOR_CR = 0.10;

/*
  Most the applied factor may move per elapsed day, in factor points.
  0.05 means a factor needs four days to cross a 20% corridor end to end.
*/
var MAX_DAILY_CHANGE = 0.05;

/*
  Evidence required before a quantity may be tuned at all. These count the data
  points autotune-prep already produces, so they describe the same evidence the
  tuner itself used rather than a separate proxy for it.
*/
var MIN_BASAL_POINTS = 60;
var MIN_ISF_POINTS = 30;
var MIN_CR_POINTS = 8;

/*
  Minimum share of expected CGM readings over the tuning window. Autotune cannot
  distinguish "basal held this flat" from "the sensor was absent", and a gap
  reads as an absence of deviation, which reads as a correct profile.
*/
var MIN_CGM_COVERAGE = 0.70;

/*
  How long an applied factor is held when the evidence stops arriving, before it
  starts returning to the user's profile.

  Freezing forever is wrong: a factor is a claim about a body, and after a week
  with no data the system has no basis for the claim. Resetting immediately is
  also wrong, and more obviously so - it would throw away a fortnight of good
  evidence because of one bad sensor day, and it would make the factor oscillate
  with sensor quality rather than with physiology.

  So: hold for HOLD_DAYS, then decay toward 1.0 with DECAY_HALF_LIFE_DAYS. The
  direction of the decay matters more than its speed - it ends at the user's own
  setting, which is the one value in the system a human chose on purpose.
*/
var HOLD_DAYS = 3;
var DECAY_HALF_LIFE_DAYS = 7;

/*
  A state older than this is ignored outright. This is the module's own belt, so
  that a caller persisting the section by some other route cannot resurrect
  month-old learning.

  It has to be the module's own, because adaptive-state's 24 h expiry does not
  constrain this section the way it first appears to. That expiry is measured
  against the container's `updated_at`, which finalize() restamps on every
  five-minute cycle, so the container only expires after a full day with the loop
  switched off. The drought clocks here (HOLD_DAYS, DECAY_HALF_LIFE_DAYS) are
  measured against this section's own stamps instead, and so are unaffected by
  how often the loop runs.

  The interaction is still the safe one: a day with the loop off drops the whole
  container, and the factors restart from the user's profile.
*/
var MAX_STATE_AGE_DAYS = 30;

var MS_PER_DAY = 86400000;

function isFiniteNumber(value) {
    return typeof value === 'number' && isFinite(value);
}

function finiteOr(value, fallback) {
    return isFiniteNumber(value) ? value : fallback;
}

function clamp(value, low, high) {
    return Math.max(low, Math.min(high, value));
}

function round(value, digits) {
    var scale = Math.pow(10, digits);
    return Math.round(value * scale) / scale;
}

/*
  A ratio is only meaningful when both sides are usable positive numbers. A zero
  or absent denominator is the interesting case: `learned / 0` is Infinity, which
  survives a clamp written as Math.min(max, x) and arrives at a dose.
*/
function ratioOf(learned, reference) {
    if (!isFiniteNumber(learned) || !isFiniteNumber(reference)) { return null; }
    if (learned <= 0 || reference <= 0) { return null; }
    return learned / reference;
}

/*
  The average scheduled basal across a 24 h profile, weighted by how long each
  entry is in force. A simple mean over entries would let a profile with four
  entries between 02:00 and 05:00 outvote one entry covering the other 21 hours.
*/
function averageBasal(basalprofile) {
    if (!Array.isArray(basalprofile) || basalprofile.length === 0) { return null; }

    var entries = [];
    for (var i = 0; i < basalprofile.length; i++) {
        var entry = basalprofile[i];
        if (!entry || !isFiniteNumber(entry.rate) || entry.rate < 0) { return null; }
        var minutes = finiteOr(entry.minutes, null);
        if (minutes === null || minutes < 0 || minutes >= 1440) { return null; }
        entries.push({ minutes: minutes, rate: entry.rate });
    }

    entries.sort(function (a, b) { return a.minutes - b.minutes; });

    var weighted = 0;
    for (var j = 0; j < entries.length; j++) {
        var start = entries[j].minutes;
        var end = (j + 1 < entries.length) ? entries[j + 1].minutes : 1440;
        weighted += entries[j].rate * (end - start);
    }

    var average = weighted / 1440;
    return average > 0 ? average : null;
}

/*
  Expand a basal schedule into 24 hourly rates.

  A single average factor cannot express what autotune actually learns. Measured
  on dawn-phenomenon, the canonical case - the body needs more basal for four of
  ten hours - a whole-profile factor moved mean BG by 1 mg/dL, non-monotonically,
  and left insulin unchanged: 115.7 / 114.7 / 114.8 for factors 1.0 / 1.1 / 1.2.
  It does nothing on exactly the mismatch the feature exists for, because raising
  the whole profile adds insulin in the twenty hours that did not need it and the
  loop then suspends it back out.

  So the factors are per hour. 24 of them, each bounded and rate-limited on its
  own, which is the same shape autotune's own output has.
*/
function hourlyRates(basalprofile) {
    if (!Array.isArray(basalprofile) || basalprofile.length === 0) { return null; }

    var entries = [];
    for (var i = 0; i < basalprofile.length; i++) {
        var entry = basalprofile[i];
        if (!entry || !isFiniteNumber(entry.rate) || entry.rate <= 0) { return null; }
        var minutes = finiteOr(entry.minutes, null);
        if (minutes === null || minutes < 0 || minutes >= 1440) { return null; }
        entries.push({ minutes: minutes, rate: entry.rate, untuned: finiteOr(entry.untuned, 0) });
    }
    entries.sort(function (a, b) { return a.minutes - b.minutes; });

    var rates = [];
    for (var hour = 0; hour < 24; hour++) {
        var minuteOfDay = hour * 60;
        var chosen = entries[entries.length - 1];   // wraps past midnight
        for (var j = 0; j < entries.length; j++) {
            if (entries[j].minutes <= minuteOfDay) { chosen = entries[j]; }
            else { break; }
        }
        rates.push({ rate: chosen.rate, untuned: chosen.untuned });
    }
    return rates;
}

/*
  How many consecutive runs an hour may be interpolated from its neighbours
  before this module stops adopting its rate.

  autotune marks such an hour with `untuned`: it had no data of its own, so the
  tuner filled it from the hours either side. That is a reasonable thing for a
  human to read and a poor thing to dose on. One or two is tolerable - the first
  run marks every quiet hour - but a rate that has been a guess three runs
  running is not evidence.
*/
var MAX_UNTUNED_RUNS = 3;

function firstSensitivity(isfProfile) {
    if (!isfProfile || !Array.isArray(isfProfile.sensitivities)) { return null; }
    var first = isfProfile.sensitivities[0];
    if (!first || !isFiniteNumber(first.sensitivity)) { return null; }
    return first.sensitivity > 0 ? first.sensitivity : null;
}

/*
  Evidence sufficiency for one quantity. Returns a confidence in [0,1] and the
  reason it is not 1, so the telemetry can say which input was short rather than
  only that the feature declined to act.
*/
function evidenceFor(points, required, coverage) {
    if (!isFiniteNumber(points) || points < required) {
        return { sufficient: false, confidence: 0, reason: 'insufficient_data'
            , points: isFiniteNumber(points) ? points : null, required: required };
    }
    if (coverage !== null && coverage < MIN_CGM_COVERAGE) {
        return { sufficient: false, confidence: 0, reason: 'low_cgm_coverage'
            , points: points, required: required };
    }

    // Saturating at twice the requirement: more evidence than that does not make
    // the estimate better, it just makes it older.
    var depth = clamp(points / (required * 2), 0, 1);
    var breadth = coverage === null ? 1 : clamp(coverage, 0, 1);
    return { sufficient: true, confidence: round(depth * breadth, 3), reason: null
        , points: points, required: required };
}

/*
  Most elapsed days that may be banked into one step. Without this an absent
  stamp (Infinity) or a long gap buys an unbounded budget, which would let the
  very first run cross the whole corridor at once - the thing the daily limit
  exists to prevent. Three days caps one step at 0.15.
*/
var MAX_BANKED_DAYS = 3;

/*
  Move `previous` toward `target` by at most MAX_DAILY_CHANGE per elapsed day.
  Elapsed days, not runs: the nightly job may be missed, run twice, or run after
  a clock change, and none of those should change how fast a factor may move.

  With no previous factor the anchor is 1.0, not "unlimited". A first run is the
  single most important one to rate-limit: it is the step that moves the user off
  their own settings, and it is the one they have had no chance to observe. An
  earlier draft returned `target` unlimited here, and the corridor was crossed
  whole on night one.
*/
function rateLimit(previous, target, elapsedDays) {
    var anchor = previous === null ? 1 : previous;
    var days = previous === null ? 1 : Math.max(0, elapsedDays);
    var budget = MAX_DAILY_CHANGE * Math.min(days, MAX_BANKED_DAYS);
    var delta = target - anchor;
    if (Math.abs(delta) <= budget) { return { value: target, limited: false }; }
    return { value: anchor + (delta > 0 ? budget : -budget), limited: true };
}

/*
  Return a held factor toward 1.0 once the evidence drought passes HOLD_DAYS.

  The decay is applied over the interval since the previous run, not over the
  whole drought, because `factor` is already the previous run's decayed value.
  Decaying the decayed value by the full drought length compounds: an earlier
  draft did exactly that and a stated 7-day half-life consumed a 0.2 factor
  almost entirely in 11 days (1.0003 where 1.067 was intended). Applying
  0.5^(interval / half-life) at each step multiplies out to 0.5^(total /
  half-life) across any number of steps, of any spacing, which is what a
  half-life is supposed to mean.

  Only the part of the interval that falls past HOLD_DAYS decays, so the hold
  boundary is not skipped by a long gap between runs.
*/
function decayToward1(factor, droughtDays, intervalDays) {
    if (droughtDays <= HOLD_DAYS) { return { value: factor, decaying: false }; }

    var pastHold = droughtDays - HOLD_DAYS;
    var interval = isFiniteNumber(intervalDays) ? Math.max(0, intervalDays) : pastHold;
    var decayDays = Math.min(interval, pastHold);
    if (decayDays <= 0) { return { value: factor, decaying: false }; }

    var remaining = Math.pow(0.5, decayDays / DECAY_HALF_LIFE_DAYS);
    return { value: 1 + (factor - 1) * remaining, decaying: true };
}

/*
  One quantity, end to end: raw ratio, corridor, rate limit, drought handling.
*/
function resolve(spec) {
    var out = {
        factor: 1
        , raw: null
        , confidence: 0
        , applied: false
        , reason: null
        , clamped: false
        , rate_limited: false
        , decaying: false
    };

    var previous = isFiniteNumber(spec.previous) ? spec.previous : null;

    if (!spec.evidence.sufficient) {
        out.reason = spec.evidence.reason;
        // No fresh evidence: keep what was already applied, subject to drought decay.
        if (previous !== null) {
            var held = decayToward1(previous, spec.droughtDays, spec.intervalDays);
            out.factor = round(held.value, 4);
            out.decaying = held.decaying;
            out.applied = out.factor !== 1;
            out.confidence = spec.previousConfidence;
        }
        return out;
    }

    if (spec.raw === null) {
        out.reason = 'no_learned_value';
        if (previous !== null) {
            var kept = decayToward1(previous, spec.droughtDays, spec.intervalDays);
            out.factor = round(kept.value, 4);
            out.decaying = kept.decaying;
            out.applied = out.factor !== 1;
            out.confidence = spec.previousConfidence;
        }
        return out;
    }

    out.raw = round(spec.raw, 4);

    var bounded = clamp(spec.raw, 1 - spec.corridor, 1 + spec.corridor);
    out.clamped = bounded !== spec.raw;

    var limited = rateLimit(previous, bounded, spec.elapsedDays);
    out.rate_limited = limited.limited;

    out.factor = round(limited.value, 4);
    out.confidence = spec.evidence.confidence;
    out.applied = out.factor !== 1;
    if (out.clamped) { out.reason = 'corridor'; }
    else if (out.rate_limited) { out.reason = 'rate_limited'; }

    return out;
}

/*
  The inert result: every factor 1.0, nothing applied. Returned whenever the
  feature is off, the inputs are unusable, or the state is untrustworthy, so a
  caller never has to distinguish "declined" from "no opinion".
*/
function inactive(reason, extra) {
    var out = {
        actionable: false
        , reason: reason
        , basal_factor: 1
        , isf_factor: 1
        , cr_factor: 1
        , confidence: 0
        , basal: null
        , isf: null
        , cr: null
        , state: null
    };
    if (extra) { Object.keys(extra).forEach(function (key) { out[key] = extra[key]; }); }
    return out;
}

/*
  learned      - output of lib/autotune/ (a full profile object)
  userProfile  - the user's own profile; the anchor every corridor is measured from
  stored       - the previous adaptive_state.autotune section, or null
  options.now  - epoch ms. Never read from the clock here: a replay must be
                 reproducible, and a tuning decision must be reconstructable from
                 its inputs alone.
*/
function evaluate(learned, userProfile, stored, options) {
    var opts = options || {};
    var now = finiteOr(opts.now, null);
    if (now === null) { return inactive('no_clock'); }

    if (!learned || typeof learned !== 'object') { return inactive('no_learned_profile'); }
    if (!userProfile || typeof userProfile !== 'object') { return inactive('no_user_profile'); }

    var state = (stored && typeof stored === 'object') ? stored : {};
    var updatedAt = finiteOr(state.updated_at, null);

    /*
      A state stamped in the future means the clock moved backwards (a timezone
      fix, an NTP correction, a restored backup). Elapsed-day arithmetic against
      it would hand out an unbounded rate-limit budget, so the history is dropped
      rather than trusted - the factors simply start again from the user's profile.
    */
    if (updatedAt !== null && updatedAt > now) {
        state = {};
        updatedAt = null;
    }
    if (updatedAt !== null && (now - updatedAt) > MAX_STATE_AGE_DAYS * MS_PER_DAY) {
        state = {};
        updatedAt = null;
    }

    var elapsedDays = updatedAt === null ? Infinity : (now - updatedAt) / MS_PER_DAY;

    var evidence = opts.evidence || {};
    var coverage = isFiniteNumber(evidence.cgm_coverage) ? evidence.cgm_coverage : null;

    var basalEvidence = evidenceFor(evidence.basal_points, MIN_BASAL_POINTS, coverage);
    var isfEvidence = evidenceFor(evidence.isf_points, MIN_ISF_POINTS, coverage);
    var crEvidence = evidenceFor(evidence.cr_points, MIN_CR_POINTS, coverage);

    /*
      The drought is measured per quantity, from the last time that quantity had
      enough evidence to be tuned. CR routinely goes days without enough meals
      while basal is tuned every night; a shared drought clock would decay a
      sound basal factor because the user ate less.
    */
    function droughtDays(key, sufficient) {
        if (sufficient) { return 0; }
        var last = finiteOr(state[key], null);
        if (last === null || last > now) { return Infinity; }
        return (now - last) / MS_PER_DAY;
    }

    /*
      Every factor here is expressed on the quantity's own value: learned ÷ user,
      applied by multiplying the user's value. ISF is the one to be careful with,
      because its units inverse the intuition - ISF is mg/dL per unit, so a lower
      ISF means each unit moves BG less, which means MORE insulin is needed, not
      less. This module performs no inversion. If a consumer needs one, it
      belongs at the point of use, where the units are in view.
    */
    /*
      Per-hour basal factors. Each hour is resolved independently, against the
      same hour of the user's profile, with its own stored previous value, so an
      hour the body genuinely needs more insulin in can move while the rest stay
      where the user put them.

      An hour autotune had to interpolate (see MAX_UNTUNED_RUNS) is treated as
      having no evidence of its own: its previous factor is held, subject to the
      usual drought decay, rather than adopting a rate derived from its neighbours.
    */
    var learnedHours = hourlyRates(learned.basalprofile);
    var userHours = hourlyRates(userProfile.basalprofile);
    var storedHourly = Array.isArray(state.basal_factors) && state.basal_factors.length === 24
        ? state.basal_factors : null;

    var basalHourly = [];
    var hourlyDetail = [];
    for (var hour = 0; hour < 24; hour++) {
        var hourEvidence = basalEvidence;
        if (learnedHours && learnedHours[hour].untuned >= MAX_UNTUNED_RUNS) {
            hourEvidence = { sufficient: false, confidence: 0, reason: 'hour_interpolated'
                , points: null, required: MIN_BASAL_POINTS };
        }
        var resolvedHour = resolve({
            raw: (learnedHours && userHours)
                ? ratioOf(learnedHours[hour].rate, userHours[hour].rate) : null
            , corridor: finiteOr(opts.corridor_basal, CORRIDOR_BASAL)
            , evidence: hourEvidence
            , previous: storedHourly ? storedHourly[hour] : undefined
            , previousConfidence: finiteOr(state.basal_confidence, 0)
            , elapsedDays: elapsedDays
            , intervalDays: elapsedDays
            , droughtDays: droughtDays('basal_evidence_at', hourEvidence.sufficient)
        });
        basalHourly.push(resolvedHour.factor);
        hourlyDetail.push(resolvedHour);
    }

    var basal = resolve({
        raw: ratioOf(averageBasal(learned.basalprofile), averageBasal(userProfile.basalprofile))
        , corridor: finiteOr(opts.corridor_basal, CORRIDOR_BASAL)
        , evidence: basalEvidence
        , previous: state.basal_factor
        , previousConfidence: finiteOr(state.basal_confidence, 0)
        , elapsedDays: elapsedDays
        , intervalDays: elapsedDays
        , droughtDays: droughtDays('basal_evidence_at', basalEvidence.sufficient)
    });

    var isf = resolve({
        raw: ratioOf(firstSensitivity(learned.isfProfile), firstSensitivity(userProfile.isfProfile))
        , corridor: finiteOr(opts.corridor_isf, CORRIDOR_ISF)
        , evidence: isfEvidence
        , previous: state.isf_factor
        , previousConfidence: finiteOr(state.isf_confidence, 0)
        , elapsedDays: elapsedDays
        , intervalDays: elapsedDays
        , droughtDays: droughtDays('isf_evidence_at', isfEvidence.sufficient)
    });

    var cr = resolve({
        raw: ratioOf(learned.carb_ratio, userProfile.carb_ratio)
        , corridor: finiteOr(opts.corridor_cr, CORRIDOR_CR)
        , evidence: crEvidence
        , previous: state.cr_factor
        , previousConfidence: finiteOr(state.cr_confidence, 0)
        , elapsedDays: elapsedDays
        , intervalDays: elapsedDays
        , droughtDays: droughtDays('cr_evidence_at', crEvidence.sufficient)
    });

    var confidence = round(Math.min(basal.confidence, isf.confidence, cr.confidence), 3);

    var nextState = {
        updated_at: now
        , basal_factor: basal.factor
        , basal_factors: basalHourly
        , isf_factor: isf.factor
        , cr_factor: cr.factor
        , basal_confidence: basal.confidence
        , isf_confidence: isf.confidence
        , cr_confidence: cr.confidence
        , basal_evidence_at: basalEvidence.sufficient ? now : finiteOr(state.basal_evidence_at, null)
        , isf_evidence_at: isfEvidence.sufficient ? now : finiteOr(state.isf_evidence_at, null)
        , cr_evidence_at: crEvidence.sufficient ? now : finiteOr(state.cr_evidence_at, null)
    };
    // adaptive-state rejects a whole state containing null, so drop unset stamps.
    Object.keys(nextState).forEach(function (key) {
        if (nextState[key] === null) { delete nextState[key]; }
    });

    var hourlyActionable = basalHourly.some(function (f) { return f !== 1; });

    return {
        actionable: hourlyActionable || basal.applied || isf.applied || cr.applied
        , reason: null
        , basal_factor: basal.factor
        , basal_factors: basalHourly
        , basal_hourly: hourlyDetail
        , isf_factor: isf.factor
        , cr_factor: cr.factor
        , confidence: confidence
        , basal: basal
        , isf: isf
        , cr: cr
        , state: nextState
    };
}

/*
  ---------------------------------------------------------------------------
  The consuming half.

  evaluate() belongs to the nightly job: it is given a fresh tuning and decides
  what may be stored. applyStored() belongs to determine_basal: it is given only
  the stored result and decides what may reach a dose.

  They are deliberately separate. determine_basal runs every five minutes and
  must never run a tuner - autotune reads days of history and is far too
  expensive - so the only thing it can do is consume a factor someone else
  computed. That makes the stored factor an *input from outside*, and it gets
  the same treatment as any other: the corridor is applied again here.

  Re-clamping is not redundant. The stored state has survived a release, a
  crash, a restored backup or a hand edit, and the clamp that produced it ran in
  a different process, possibly a different version, possibly against a profile
  the user has since changed. A factor is only safe relative to the profile it is
  applied to, and that profile is known only here.
*/
function applyStored(stored, options) {
    var opts = options || {};

    if (!stored || typeof stored !== 'object') {
        return { actionable: false, reason: 'no_state'
            , basal_factor: 1, isf_factor: 1, cr_factor: 1, confidence: 0, clamped: false };
    }

    var corridors = {
        basal_factor: finiteOr(opts.corridor_basal, CORRIDOR_BASAL)
        , isf_factor: finiteOr(opts.corridor_isf, CORRIDOR_ISF)
        , cr_factor: finiteOr(opts.corridor_cr, CORRIDOR_CR)
    };

    var out = { actionable: false, reason: null, confidence: 0, clamped: false };

    Object.keys(corridors).forEach(function (key) {
        var raw = stored[key];
        if (!isFiniteNumber(raw) || raw <= 0) {
            // Absent, NaN, zero or negative: fall back to the user's own profile.
            // A zero factor would silently zero a basal rate or an ISF.
            out[key] = 1;
            return;
        }
        var bounded = clamp(raw, 1 - corridors[key], 1 + corridors[key]);
        if (bounded !== raw) { out.clamped = true; }
        out[key] = round(bounded, 4);
    });

    out.confidence = round(Math.min(
        finiteOr(stored.basal_confidence, 0)
        , finiteOr(stored.isf_confidence, 0)
        , finiteOr(stored.cr_confidence, 0)
    ), 3);

    /*
      The per-hour basal factors, re-clamped the same way and for the same reason.

      `hour` is the local hour of the decision, matching how lib/profile/basal.js
      indexes a basal schedule (`nowDate.getHours()`). Resolved by the caller
      rather than read from a clock here, so that a replay stays reproducible.

      Falls back to the scalar factor when the array is absent or unusable, which
      keeps a state written by an older build working, and keeps a corrupt array
      from disabling the adaptation silently.
    */
    var hourly = stored.basal_factors;
    out.basal_hour = null;
    if (Array.isArray(hourly) && hourly.length === 24 && isFiniteNumber(opts.hour)) {
        var hour = Math.floor(opts.hour);
        if (hour >= 0 && hour < 24) {
            var raw = hourly[hour];
            if (isFiniteNumber(raw) && raw > 0) {
                var bounded = clamp(raw, 1 - corridors.basal_factor, 1 + corridors.basal_factor);
                if (bounded !== raw) { out.clamped = true; }
                out.basal_factor = round(bounded, 4);
                out.basal_hour = hour;
            }
        }
    }

    out.actionable = out.basal_factor !== 1 || out.isf_factor !== 1 || out.cr_factor !== 1;
    if (!out.actionable) { out.reason = 'no_adaptation'; }
    return out;
}

exports.evaluate = evaluate;
exports.applyStored = applyStored;
exports.inactive = inactive;

exports.CORRIDOR_BASAL = CORRIDOR_BASAL;
exports.CORRIDOR_ISF = CORRIDOR_ISF;
exports.CORRIDOR_CR = CORRIDOR_CR;
exports.MAX_DAILY_CHANGE = MAX_DAILY_CHANGE;
exports.MIN_BASAL_POINTS = MIN_BASAL_POINTS;
exports.MIN_ISF_POINTS = MIN_ISF_POINTS;
exports.MIN_CR_POINTS = MIN_CR_POINTS;
exports.MIN_CGM_COVERAGE = MIN_CGM_COVERAGE;
exports.HOLD_DAYS = HOLD_DAYS;
exports.DECAY_HALF_LIFE_DAYS = DECAY_HALF_LIFE_DAYS;
exports.MAX_STATE_AGE_DAYS = MAX_STATE_AGE_DAYS;
exports.MAX_BANKED_DAYS = MAX_BANKED_DAYS;

exports.MAX_UNTUNED_RUNS = MAX_UNTUNED_RUNS;

exports._internal = {
    averageBasal: averageBasal
    , hourlyRates: hourlyRates
    , ratioOf: ratioOf
    , evidenceFor: evidenceFor
    , rateLimit: rateLimit
    , decayToward1: decayToward1
    , resolve: resolve
};
