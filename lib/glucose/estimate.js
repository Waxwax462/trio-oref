'use strict';

/*
  FR-05 - CGM state estimator.

  `glucose-get-last.js` answers "how fast is BG moving?" by averaging three
  fixed delta windows (~5m, ~5-15m, ~20-40m). That is a crude low-pass filter
  with three properties this module exists to fix:

    - it reports no uncertainty, so a rate derived from two clean readings and
      one derived from two noisy readings are indistinguishable downstream;
    - a single bad reading moves `delta` by the full error, and `delta` is what
      the dosing cascade reacts to first;
    - its only defence against bad data is the caller's binary `noise >= 3`
      check, which stops the loop entirely rather than trusting it less.

  What this module adds is an estimate of BG *level and rate together*, each
  with a variance, plus explicit hypotheses about two artefacts the averages
  cannot represent: compression lows and post-restart sensor warmup.

  Design: a two-state Kalman filter (level, rate) run forward over the readings
  in the window on every call, rather than a filter whose covariance is
  persisted across cycles.

  That is deliberate. The glucose array already *is* the history - two hours of
  readings is far more than the filter needs to converge - so persisting state
  would buy nothing and would add a corruption path to the one input the whole
  algorithm trusts most. A stateless estimator is also reproducible: the same
  array always yields the same estimate, which is what makes FR-01 replay
  comparisons meaningful at all.

  Units follow oref0 convention: `rate` and `rate_sigma` are mg/dL per 5
  minutes, directly comparable to `delta`/`short_avgdelta`/`long_avgdelta`.

  This module computes; it does not decide. Nothing here reads a preference or
  changes a dose. determine-basal.js chooses what, if anything, to do with the
  output.
*/

// --- tuning ---------------------------------------------------------------
//
// These are the filter's priors. They are module constants rather than
// preferences on purpose: they describe CGM physics, not user taste, and a
// user-tunable process noise is a user-tunable rate estimate.

// Measurement noise variance (mg/dL^2). sd 6 mg/dL is representative of a
// modern CGM against YSI in the euglycaemic range.
var MEAS_SD = 6;

// Extra measurement sd per unit of the entry's own `noise` field above 1.
// xDrip/Dexcom report 1 (clean) .. 4 (unusable); a reading flagged noisy is
// trusted less rather than discarded.
var MEAS_SD_PER_NOISE = 4;

// Process noise spectral density for the rate state, (mg/dL/5min)^2 per 5min.
// Governs how fast the filter will believe the rate has changed. Too low and
// it lags a real meal rise; too high and it tracks noise, which is exactly the
// behaviour being replaced.
var RATE_PROCESS_Q = 0.8;

// Initial uncertainty, before any reading has been folded in.
var INIT_LEVEL_SD = 40;
var INIT_RATE_SD = 4;

// Outlier gate, in units of normalised innovation squared (y^2 / S).
// 9 == 3 sigma.
var GATE_NIS = 9;

// A rejected reading inflates the rate covariance by this factor, so the
// filter can still catch up if the "outlier" was the truth arriving suddenly.
var REJECT_INFLATE = 2.5;

// Readings older than this are not part of the *filter* (minutes). The filter
// converges in well under an hour, so this is about bounding work, not about
// how far back the module can see.
var WINDOW_MINUTES = 90;

// A gap at least this long is treated as a sensor restart or dropout.
var GAP_MINUTES = 25;

/*
  How long after a restart to consider the sensor still warming up.

  Deliberately longer than WINDOW_MINUTES, which is why session detection scans
  the whole array rather than the filter window. Tying the two together would
  make warmup unreportable between WINDOW_MINUTES and WARMUP_MINUTES, and would
  hide a restart that followed a gap longer than the window - precisely the
  case where the data is least trustworthy.
*/
var WARMUP_MINUTES = 120;

// Compression-low shape: a drop at least this far below the filter's
// prediction, which then returns to within RETURN_MGDL of the trajectory it
// left, within RETURN_MINUTES.
var COMPRESSION_DROP_MGDL = 15;
var COMPRESSION_RETURN_MGDL = 12;
var COMPRESSION_RETURN_MINUTES = 35;

/*
  How long a confirmed artefact keeps counting as recent (minutes).

  Set to cover `long_avgdelta`'s window (~20-40 min), because that is the span
  the dosing cascade is still reading. An artefact that ended half an hour ago
  is gone from the BG trace but very much alive in the averages the decision is
  made from, and it is the artefact's *recovery* - which reads as a genuine
  rise - that earns the SMB this guard exists to withhold.
*/
var COMPRESSION_RECENT_MINUTES = 45;

function entryDate(entry) {
    if (typeof entry.date === 'number') { return entry.date; }
    var parsed = Date.parse(entry.display_time || entry.dateString);
    return isNaN(parsed) ? undefined : parsed;
}

function entryGlucose(entry) {
    var g = typeof entry.glucose === 'number' ? entry.glucose : entry.sgv;
    return typeof g === 'number' && isFinite(g) ? g : undefined;
}

function finite(x) { return typeof x === 'number' && isFinite(x); }

/*
  Pull the usable readings out of a raw glucose array, oldest first.

  Mirrors getLastGlucose's filtering so the two see the same data: same device
  as the newest reading, nothing at or below the 38 mg/dL error code, nothing
  older than a calibration record.

  Takes its own copy of each entry. getLastGlucose mutates `now.glucose` when
  it averages sub-2.5-minute duplicates, and this must not depend on whether
  it has run yet.
*/
function usableReadings(data, nowDate) {
    if (!Array.isArray(data) || !data.length) { return []; }

    var newest = null;
    var out = [];

    for (var i = 0; i < data.length; i++) {
        var e = data[i];
        if (!e || typeof e !== 'object') { continue; }

        // A calibration record ends the window: readings before it are on a
        // different calibration and their deltas are not comparable.
        if (e.type === 'cal') { break; }

        var g = entryGlucose(e);
        var d = entryDate(e);
        if (!finite(g) || !finite(d)) { continue; }

        if (newest === null) {
            newest = { glucose: g, date: d, device: e.device, noise: e.noise };
        } else if (e.device !== newest.device) {
            continue;
        } else if (g <= 38) {
            // Error code, not a measurement.
            continue;
        }

        if (nowDate - d > WINDOW_MINUTES * 60000) { break; }

        out.push({ glucose: g, date: d, noise: finite(e.noise) ? e.noise : 1 });
    }

    // Array arrives newest first.
    out.reverse();

    // Collapse duplicate timestamps; two readings in the same minute are one
    // measurement as far as the filter is concerned, and feeding both would
    // halve the effective measurement noise for no reason.
    var deduped = [];
    for (var j = 0; j < out.length; j++) {
        var prev = deduped[deduped.length - 1];
        if (prev && Math.abs(out[j].date - prev.date) < 60000) {
            prev.glucose = (prev.glucose + out[j].glucose) / 2;
            prev.noise = Math.max(prev.noise, out[j].noise);
            continue;
        }
        deduped.push(out[j]);
    }

    return deduped;
}

// Measurement variance for one reading, widened by its own noise flag.
function measurementVariance(noise) {
    var extra = finite(noise) && noise > 1 ? (noise - 1) * MEAS_SD_PER_NOISE : 0;
    var sd = MEAS_SD + extra;
    return sd * sd;
}

/*
  Run the filter over `readings` (oldest first) and return the per-step trace.

  Each step records the prediction before the update, so artefact detection
  afterwards can ask "how far was this reading from where the filter expected
  it, given only earlier data?" - which is the question that distinguishes a
  compression dip from a genuine fall.
*/
function runFilter(readings) {
    var trace = [];
    if (!readings.length) { return trace; }

    // Seed on the oldest reading with wide priors rather than a guessed rate.
    var level = readings[0].glucose;
    var rate = 0;
    var p00 = INIT_LEVEL_SD * INIT_LEVEL_SD;
    var p01 = 0;
    var p11 = INIT_RATE_SD * INIT_RATE_SD;

    var consecutiveRejects = 0;

    for (var i = 0; i < readings.length; i++) {
        var r = readings[i];
        var dt = i === 0 ? 0 : (r.date - readings[i - 1].date) / 300000; // 5-min units
        if (!finite(dt) || dt < 0) { dt = 0; }

        // --- predict ------------------------------------------------------
        // F = [[1, dt], [0, 1]]
        var predLevel = level + rate * dt;
        var predRate = rate;

        // P <- F P F' + Q, continuous white-noise-acceleration Q.
        var n00 = p00 + dt * (p01 + p01) + dt * dt * p11;
        var n01 = p01 + dt * p11;
        var n11 = p11;

        var q = RATE_PROCESS_Q;
        n00 += q * dt * dt * dt / 3;
        n01 += q * dt * dt / 2;
        n11 += q * dt;

        // --- innovation ---------------------------------------------------
        var mr = measurementVariance(r.noise);
        var s = n00 + mr;
        var innovation = r.glucose - predLevel;
        var nis = s > 0 ? (innovation * innovation) / s : 0;

        // Reject a single implausible reading, but never two in a row: a
        // sustained departure is the truth arriving, not an artefact, and a
        // filter that refuses to follow it is worse than no filter.
        var rejected = nis > GATE_NIS && consecutiveRejects === 0 && i > 0;

        if (rejected) {
            consecutiveRejects++;
            // Keep the prediction, but widen the rate so the next reading can
            // move the estimate quickly.
            level = predLevel;
            rate = predRate;
            p00 = n00 * REJECT_INFLATE;
            p01 = n01;
            p11 = n11 * REJECT_INFLATE;
        } else {
            consecutiveRejects = 0;
            // --- update ---
            var k0 = n00 / s;
            var k1 = n01 / s;
            level = predLevel + k0 * innovation;
            rate = predRate + k1 * innovation;
            p00 = (1 - k0) * n00;
            p01 = (1 - k0) * n01;
            p11 = n11 - k1 * n01;
        }

        trace.push({
            date: r.date
            , glucose: r.glucose
            , predicted: predLevel
            , innovation: innovation
            , nis: nis
            , rejected: rejected
            , level: level
            , rate: rate
            , level_var: p00
            , rate_var: p11
            , gap_minutes: i === 0 ? 0 : (r.date - readings[i - 1].date) / 60000
        });
    }

    return trace;
}

/*
  Compression lows: lying on the sensor starves the interstitial site, so BG
  reads far below truth, then snaps back when the pressure comes off. The
  shape, not the depth, is what identifies it - a genuine fall does not return
  to the trajectory it left.

  Returns the trace indices that belong to a confirmed drop-and-return, plus
  whether a drop is currently in progress (the newest readings are far below
  prediction and no return has happened yet, so the hypothesis is unconfirmed).
*/
function detectCompression(trace) {
    var confirmed = [];
    var inProgress = false;

    for (var i = 1; i < trace.length; i++) {
        if (trace[i].innovation > -COMPRESSION_DROP_MGDL) { continue; }

        // Where the filter thought BG was heading before the dip.
        var baseLevel = trace[i - 1].level;
        var baseRate = trace[i - 1].rate;
        var baseDate = trace[i - 1].date;

        var returned = false;
        for (var j = i + 1; j < trace.length; j++) {
            var minutes = (trace[j].date - baseDate) / 60000;
            if (minutes > COMPRESSION_RETURN_MINUTES) { break; }
            var expected = baseLevel + baseRate * (minutes / 5);
            if (Math.abs(trace[j].glucose - expected) <= COMPRESSION_RETURN_MGDL) {
                returned = true;
                break;
            }
        }

        if (returned) {
            confirmed.push(i);
        } else if ((trace[trace.length - 1].date - trace[i].date) / 60000 <= COMPRESSION_RETURN_MINUTES) {
            // Too recent to have returned yet - cannot confirm or rule out.
            inProgress = true;
        }
    }

    return { confirmed: confirmed, in_progress: inProgress };
}

/*
  Every usable reading's timestamp, newest first, with no window cut.

  Session detection needs to see further back than the filter does, and it
  needs to see the gap itself - which by definition sits before the readings
  the filter is using.
*/
function timeline(data) {
    var out = [];
    var device;

    for (var i = 0; i < data.length; i++) {
        var e = data[i];
        if (!e || typeof e !== 'object') { continue; }
        if (e.type === 'cal') { break; }
        var g = entryGlucose(e);
        var d = entryDate(e);
        if (!finite(g) || !finite(d)) { continue; }
        if (typeof device === 'undefined') { device = e.device; }
        else if (e.device !== device) { continue; }
        else if (g <= 38) { continue; }
        out.push(d);
    }

    return out;
}

/*
  Sensor warmup. A long gap in the data means a restart or a dropout; both
  leave the following readings less trustworthy, and both call for the same
  conservative response, so they are not distinguished here. A calibration
  record is reported separately because it is a known cause of a step change.

  Scans `dates` (newest first, unwindowed) for the most recent gap. Two shapes
  count as a session start:

    - a gap between two readings, which is a restart we can see both sides of;
    - a calibration record.

  Both are things positively *present* in the data. A short array is not: it is
  ambiguous between a new sensor and a caller that simply passed few entries,
  and which of those it is depends on the caller, not on the glucose. Inferring
  a session start from absent data would therefore make the loop's aggression
  depend on how much history its host happens to hand it, which is not a
  property of the patient. A restart whose pre-gap readings have already aged
  out of the array is consequently not detected, and that is the honest answer
  rather than a guess.
*/
function detectWarmup(dates, hadCal, nowDate) {
    var startDate = null;
    var reason = null;

    // Newest first, so the first gap found is the most recent one.
    for (var i = 0; i < dates.length - 1; i++) {
        if ((dates[i] - dates[i + 1]) / 60000 >= GAP_MINUTES) {
            startDate = dates[i];
            reason = 'session_gap';
            break;
        }
    }

    var oldest = dates.length ? dates[dates.length - 1] : null;

    // A calibration truncated the history; what follows it is on a new
    // calibration and is treated the same way.
    if (hadCal && oldest !== null && (startDate === null || oldest > startDate)) {
        startDate = oldest;
        reason = 'calibration';
    }

    if (startDate === null) {
        return { active: false, reason: null, minutes_since_start: null };
    }

    var since = (nowDate - startDate) / 60000;
    return {
        active: since < WARMUP_MINUTES
        , reason: reason
        , minutes_since_start: Math.round(since * 10) / 10
    };
}

function round2(x) { return Math.round(x * 100) / 100; }

/*
  estimate(data, options) -> estimate object, or null when there is not enough
  usable data to say anything.

  `data` is a raw glucose array, newest first, as getLastGlucose receives it.
  options.now overrides "now" (ms); defaults to the newest reading's time.

  Returning null rather than a zeroed estimate is deliberate: a caller must not
  be able to mistake "no information" for "rate is zero, confidently".
*/
function estimate(data, options) {
    options = options || {};

    var hadCal = Array.isArray(data) && data.some(function (e) {
        return e && e.type === 'cal';
    });

    var newestDate;
    if (finite(options.now)) {
        newestDate = options.now;
    } else {
        var first = Array.isArray(data) ? data.find(function (e) {
            return e && finite(entryDate(e)) && finite(entryGlucose(e));
        }) : null;
        if (!first) { return null; }
        newestDate = entryDate(first);
    }

    var readings = usableReadings(data, newestDate);

    // Two readings is the minimum that can carry a rate at all. Below that the
    // honest answer is "unknown", not a rate of zero.
    if (readings.length < 2) { return null; }

    var trace = runFilter(readings);
    var last = trace[trace.length - 1];

    var compression = detectCompression(trace);
    var warmup = detectWarmup(timeline(data), hadCal, newestDate);

    var recentConfirmed = compression.confirmed.filter(function (i) {
        return (newestDate - trace[i].date) / 60000 <= COMPRESSION_RECENT_MINUTES;
    });

    var rejected = trace.filter(function (t) { return t.rejected; });

    return {
        // Filtered level and rate, with uncertainty. `rate` is mg/dL per 5
        // minutes, the same units as `delta`.
        level: round2(last.level)
        , level_sigma: round2(Math.sqrt(Math.max(last.level_var, 0)))
        , rate: round2(last.rate)
        , rate_sigma: round2(Math.sqrt(Math.max(last.rate_var, 0)))

        // Artefact hypotheses.
        , compression_suspected: compression.in_progress
        , compression_recent: recentConfirmed.length > 0
        , compression_count: compression.confirmed.length

        , warmup: warmup.active
        , warmup_reason: warmup.active ? warmup.reason : null
        , warmup_minutes: warmup.active ? warmup.minutes_since_start : null

        // How the filter got here, for FR-03 telemetry and for debugging a
        // surprising rate without re-running the scenario.
        , readings_used: readings.length
        , readings_rejected: rejected.length
        , last_innovation: round2(last.innovation)
        , span_minutes: Math.round((readings[readings.length - 1].date - readings[0].date) / 60000)
    };
}

estimate.constants = {
    MEAS_SD: MEAS_SD
    , MEAS_SD_PER_NOISE: MEAS_SD_PER_NOISE
    , RATE_PROCESS_Q: RATE_PROCESS_Q
    , GATE_NIS: GATE_NIS
    , WINDOW_MINUTES: WINDOW_MINUTES
    , GAP_MINUTES: GAP_MINUTES
    , WARMUP_MINUTES: WARMUP_MINUTES
    , COMPRESSION_DROP_MGDL: COMPRESSION_DROP_MGDL
    , COMPRESSION_RETURN_MGDL: COMPRESSION_RETURN_MGDL
    , COMPRESSION_RETURN_MINUTES: COMPRESSION_RETURN_MINUTES
    , COMPRESSION_RECENT_MINUTES: COMPRESSION_RECENT_MINUTES
};

// Exposed for tests: these are the pieces whose behaviour is worth pinning
// independently of the public estimate() shape.
estimate._internal = {
    usableReadings: usableReadings
    , runFilter: runFilter
    , detectCompression: detectCompression
    , detectWarmup: detectWarmup
    , timeline: timeline
};

module.exports = estimate;
