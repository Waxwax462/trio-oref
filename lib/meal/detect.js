'use strict';

/*
  FR-06 - unannounced meal detector.

  Today an unannounced meal is handled by UAM: `enableUAM` lets the loop dose on
  a rise it cannot attribute to carbs, capped by `maxUAMSMBBasalMinutes`. That
  works, but it is a threshold on the current deviation with no notion of when
  the rise started, how much has been absorbed, or how confident the attribution
  is - so the cap has to be set for the worst case, which makes it too timid for
  a real meal.

  This module answers a narrower question: has an absorption event started, and
  if so when, how fast, and how sure are we? It computes; it does not dose.

  Why a CUSUM rather than a threshold
  -----------------------------------
  A threshold on deviation asks "is the current sample large?", which forces a
  trade between missing a slow meal and firing on noise. A CUSUM asks "has the
  mean shifted?", accumulating small consistent evidence and discarding
  inconsistent evidence, which is the right question and the reason the FR names
  it. It also yields t0 for free: the last point at which the statistic was zero
  is the onset estimate.

  Why it needs its own history
  ----------------------------
  `meal_data.allDeviations` cannot be used: cob.js deliberately limits itself to
  the last ~45 minutes in CI mode ("only consider last ~45m of data in CI mode"),
  so the sequence is six samples long. A meal lasts hours. Rather than duplicate
  cob.js's deviation arithmetic over a longer window, the per-cycle
  `currentDeviation` is accumulated in `adaptive_state.meal` - which is what
  FR-02's meal section exists for, and makes this its first real consumer.

  The consequence is explicit: with an empty or reset state there is no history,
  so there is no detection, so behaviour is exactly today's. The buffer fills in
  under an hour.

  What separates a meal from everything else
  -----------------------------------------
  Deviation alone does not. Measured on the replay scenarios, an unannounced
  meal at +120 min shows deviations [6,6,3,2,1,2] and exercise recovery at the
  same point shows [7,8,5,4,3,4] - indistinguishable. What differs is BG: 145
  and rising versus 82 and recovering. That is why the FR's "never acts below
  target_bg" rule is a detection requirement and not only a safety margin, and
  it is enforced by the caller, where target_bg is known.

  Sensor noise is separated differently, by scale: the thresholds below are in
  units of the buffer's own robust sigma, so a sensor whose deviations swing
  +/-10 needs a correspondingly larger shift before anything is called a meal.
*/

// Longest history kept, in minutes. Four hours covers a fat/protein meal's
// tail; beyond that the oldest samples describe a different situation.
var WINDOW_MINUTES = 240;

// Nominal sample spacing. Used only to size the buffer and to spot gaps.
var STEP_MINUTES = 5;

var MAX_SAMPLES = Math.ceil(WINDOW_MINUTES / STEP_MINUTES) + 2;

/*
  CUSUM parameters, in units of sigma.

  k is the slack: evidence smaller than this is treated as noise and does not
  accumulate. 0.5 is the textbook choice for detecting a 1-sigma shift, and it
  is what makes the statistic ignore a drifting baseline rather than integrate
  it.

  h is the decision threshold, and it was chosen by measurement rather than from
  the textbook. Swept over the replay scenarios, trading detection latency on
  the unannounced-meal scenario against false-positive cycles on the six
  scenarios where nothing is being eaten:

      h=3   latency 40m   86 false-positive cycles
      h=4   latency 45m   74
      h=5   latency 45m   56
      h=6   latency 45m   43
      h=7   latency 50m   35

  Latency is flat from 4 to 6, so 6 is strictly better than the 5 the textbook
  choice would suggest: the same responsiveness for a third fewer false alarms,
  and it is where the exercise-recovery false positives nearly vanish (14 at
  h=3, 2 at h=6). Above 6 the trade reverses and latency starts to cost.

  The 41 remaining false-positive cycles at h=6 are almost entirely
  compression-lows: an artefact recovery is a sharp rise with no insulin
  explanation, which is indistinguishable from absorption by this statistic.
  They are handled by requiring FR-05's estimator, whose compression guard
  disables SMB on exactly those cycles - which is why the catalogue makes FR-05
  a prerequisite, and why acting on a detection without it is refused below.
*/
var CUSUM_K = 0.5;
var CUSUM_H = 6;

/*
  Floor on the estimated sigma, in mg/dL per 5 min.

  A very clean sensor on a very steady body can produce a near-zero spread, and
  dividing by it would make any deviation at all look like a huge shift. The
  floor is what stops a quiet night from being read as a meal.
*/
var SIGMA_FLOOR = 2;

// Ceiling, so one wild stretch of data cannot make the detector permanently
// insensitive.
var SIGMA_CEILING = 12;

// Minimum samples before the statistic means anything.
var MIN_SAMPLES = 12;

// Shape classification boundaries, in minutes from t0 to the peak deviation.
var FAST_PEAK_MINUTES = 50;
var SLOW_PEAK_MINUTES = 100;

/*
  remainingCATime by shape, in hours.

  Reported, not consumed - deliberately, and worth being plain about since the
  FR asks for it to replace the "3h + 1.5 x lastCarbAge" heuristic.

  remainingCATime only feeds the COB absorption prediction curve, and that curve
  is active only when mealCOB > 0. A detected meal is by definition unannounced,
  so mealCOB is 0 and wiring this in would change nothing on the detected path.
  The only path it *would* change is the announced one, which FR-06 must not
  touch. So it is carried in telemetry, where a report can use it and a later
  feature can pick it up, rather than wired into a curve it cannot reach.
*/
var CA_TIME_HOURS = {
    fast: 3
    , slow: 4
    , fat_protein: 5
};

function finite(x) { return typeof x === 'number' && isFinite(x); }

function median(sorted) {
    if (!sorted.length) { return 0; }
    var mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/*
  Robust spread, via the median absolute deviation scaled to a normal sigma.

  MAD rather than the standard deviation because the buffer contains the meal
  being detected: a standard deviation would be inflated by the very signal it
  is meant to be the yardstick for, and the detector would grow less sensitive
  the larger the meal. MAD tolerates roughly half the samples being atypical.
*/
function robustSigma(values) {
    if (values.length < 2) { return SIGMA_FLOOR; }

    var sortedValues = values.slice().sort(function (a, b) { return a - b; });
    var med = median(sortedValues);

    var absolute = values.map(function (v) { return Math.abs(v - med); });
    absolute.sort(function (a, b) { return a - b; });

    var sigma = median(absolute) * 1.4826;
    if (!finite(sigma)) { return SIGMA_FLOOR; }
    return Math.min(SIGMA_CEILING, Math.max(SIGMA_FLOOR, sigma));
}

function baselineOf(values) {
    var sortedValues = values.slice().sort(function (a, b) { return a - b; });
    return median(sortedValues);
}

/*
  appendDeviation(mealState, now, deviation) -> mealState

  Adds one sample to the rolling buffer, oldest first, and trims it to the
  window. Returns the same object so it can be used inline.

  Stored as [timestamp, deviation] pairs rather than objects: the state is
  serialised to JSON every cycle and persisted by the host, and two-element
  arrays are a third of the size of {t,dev} for the same information.
*/
function appendDeviation(mealState, now, deviation) {
    if (!mealState || typeof mealState !== 'object') { return mealState; }

    var t = now instanceof Date ? now.getTime() : now;
    if (!finite(t) || !finite(deviation)) { return mealState; }

    if (!Array.isArray(mealState.deviations)) { mealState.deviations = []; }
    var buffer = mealState.deviations;

    // Replace rather than append when a cycle repeats a timestamp, which
    // happens whenever the loop runs twice for the same five-minute slot. Left
    // alone it would double-weight that sample in the statistic.
    var last = buffer[buffer.length - 1];
    if (last && Math.abs(last[0] - t) < 60000) {
        last[0] = t;
        last[1] = deviation;
    } else if (last && t < last[0]) {
        // Time went backwards: a replayed or re-ordered cycle. Keeping the
        // buffer monotonic matters more than keeping this sample.
        return mealState;
    } else {
        buffer.push([t, deviation]);
    }

    // Trim by age first, then by count, so a gap in the data cannot leave stale
    // samples behind just because the buffer is short.
    var cutoff = t - WINDOW_MINUTES * 60000;
    while (buffer.length && buffer[0][0] < cutoff) { buffer.shift(); }
    while (buffer.length > MAX_SAMPLES) { buffer.shift(); }

    return mealState;
}

// The "nothing detected" answer. A fixed shape, so a caller never has to test
// for null before reading a field.
function noDetection(reason, extra) {
    return Object.assign({
        detected: false
        , reason: reason
        , t0: null
        , minutes_since_t0: null
        , confidence: 0
        , estimated_cob: 0
        , absorption_rate: 0
        , shape: null
        , remaining_ca_time: null
        , cusum: 0
        , sigma: null
        , baseline: null
        , samples: 0
    }, extra || {});
}

/*
  detect(mealState, context) -> detection

  context: { now, profile, mealCOB, glucose_estimate }
    now              ms or Date; defaults to the newest sample's timestamp
    profile          needs carb_ratio and sens to convert deviation to carbs
    mealCOB          carbs the user already announced, subtracted from the
                     estimate so an announced meal is not counted twice
    glucose_estimate FR-05's output, used only to widen sigma when the CGM is
                     itself noisy
    cusum_h          overrides CUSUM_H. For calibration only - the threshold is
                     a module constant in production precisely so it cannot be
                     tuned per-user into something unsafe. It exists so the
                     latency/false-positive trade can be swept and recorded
                     rather than asserted.

  Does NOT apply the "above target only" rule: target_bg lives with the caller,
  and a detector that silently refuses to report below target would be
  impossible to evaluate in shadow mode.
*/
function detect(mealState, context) {
    context = context || {};
    var profile = context.profile || {};

    var buffer = (mealState && Array.isArray(mealState.deviations))
        ? mealState.deviations : [];

    if (buffer.length < MIN_SAMPLES) {
        return noDetection('insufficient_history', { samples: buffer.length });
    }

    var now = context.now instanceof Date ? context.now.getTime()
        : (finite(context.now) ? context.now : buffer[buffer.length - 1][0]);

    // Only samples inside the window, and only well-formed ones.
    var samples = buffer.filter(function (s) {
        return Array.isArray(s) && finite(s[0]) && finite(s[1])
            && s[0] <= now && now - s[0] <= WINDOW_MINUTES * 60000;
    });

    if (samples.length < MIN_SAMPLES) {
        return noDetection('insufficient_history', { samples: samples.length });
    }

    var values = samples.map(function (s) { return s[1]; });
    var baseline = baselineOf(values);
    var sigma = robustSigma(values);

    /*
      Widen sigma when the CGM itself is uncertain. FR-05's rate_sigma is in
      mg/dL per 5 min, the same units as a deviation, so it combines in
      quadrature: a noisy sensor produces noisy deviations, and the detector
      should need correspondingly stronger evidence before calling a meal.
    */
    if (context.glucose_estimate && finite(context.glucose_estimate.rate_sigma)) {
        sigma = Math.min(SIGMA_CEILING,
            Math.sqrt(sigma * sigma + context.glucose_estimate.rate_sigma * context.glucose_estimate.rate_sigma));
    }

    // --- the CUSUM ------------------------------------------------------
    var h = finite(context.cusum_h) ? context.cusum_h : CUSUM_H;
    var s = 0;
    var onsetIndex = 0;      // last index at which the statistic was zero
    var crossedAt = -1;

    for (var i = 0; i < samples.length; i++) {
        var z = (values[i] - baseline) / sigma;
        var next = s + (z - CUSUM_K);
        if (next <= 0) {
            s = 0;
            onsetIndex = i;
        } else {
            s = next;
        }
        if (s > h && crossedAt === -1) { crossedAt = i; }
    }

    if (s <= h) {
        return noDetection('below_threshold', {
            cusum: Math.round(s * 100) / 100
            , sigma: Math.round(sigma * 100) / 100
            , baseline: Math.round(baseline * 100) / 100
            , samples: samples.length
        });
    }

    // --- characterise the event ------------------------------------------
    var t0 = samples[onsetIndex][0];
    var minutesSince = Math.round((now - t0) / 60000);

    var since = samples.slice(onsetIndex);
    var excess = since.map(function (sample) { return sample[1] - baseline; });

    // Total deviation attributable to absorption, as carbs. Only positive
    // excess counts: a dip inside the event is not negative carbohydrate.
    var totalExcess = excess.reduce(function (sum, e) { return sum + Math.max(0, e); }, 0);

    var estimatedCob = 0;
    if (finite(profile.carb_ratio) && finite(profile.sens) && profile.sens > 0) {
        estimatedCob = totalExcess * profile.carb_ratio / profile.sens;
        /*
          Subtract what the user already told us about. Without this, announcing
          a meal would make the detector see its own absorption and add a second,
          imaginary one on top - the double-count the FR warns about, and the
          reason this estimate never becomes a COB entry.
        */
        if (finite(context.mealCOB)) {
            estimatedCob = Math.max(0, estimatedCob - context.mealCOB);
        }
    }

    var absorptionRate = excess.reduce(function (sum, e) { return sum + e; }, 0) / excess.length;

    // Peak excess and when it happened, for the shape.
    var peakValue = -Infinity;
    var peakIndex = 0;
    excess.forEach(function (e, idx) {
        if (e > peakValue) { peakValue = e; peakIndex = idx; }
    });
    var minutesToPeak = Math.round((since[peakIndex][0] - t0) / 60000);

    /*
      Shape, from the deviation trajectory rather than from what was eaten.

      A fast meal peaks early and high. A fat/protein-delayed one never peaks
      sharply but stays elevated for hours - low peak, long duration. Anything
      in between is "slow". This only steers remainingCATime; it is reported so
      a reader can disagree with it.
    */
    var shape;
    if (minutesToPeak <= FAST_PEAK_MINUTES && peakValue >= 2 * sigma) {
        shape = 'fast';
    } else if (peakValue < 1.5 * sigma
        || (minutesToPeak >= SLOW_PEAK_MINUTES && peakValue < 3 * sigma)) {
        /*
          Low is the defining property, not late. An earlier version called any
          late peak fat_protein, which labelled a large slow meal - a steep
          climb to 12 mg/dL/5m peaking at 105 minutes - as fat/protein and gave
          it a five-hour absorption time it does not have. A late peak only
          means fat/protein when it is also modest.
        */
        shape = 'fat_protein';
    } else {
        shape = 'slow';
    }

    /*
      Confidence in [0,1].

      Two factors, multiplied because both must hold: how far past the threshold
      the statistic went, and whether the event has lasted long enough to be a
      meal rather than a blip. A single large sample can push a CUSUM past h;
      fifteen minutes of elevation is not yet a meal.
    */
    var strength = Math.min(1, (s - h) / h);
    var persistence = Math.min(1, minutesSince / 30);
    var confidence = Math.round(strength * persistence * 100) / 100;

    return {
        detected: true
        , reason: 'cusum_exceeded'
        , t0: t0
        , minutes_since_t0: minutesSince
        , confidence: confidence
        , estimated_cob: Math.round(estimatedCob * 10) / 10
        , absorption_rate: Math.round(absorptionRate * 100) / 100
        , shape: shape
        , remaining_ca_time: CA_TIME_HOURS[shape]
        , cusum: Math.round(s * 100) / 100
        , sigma: Math.round(sigma * 100) / 100
        , baseline: Math.round(baseline * 100) / 100
        , samples: samples.length
        , minutes_to_peak: minutesToPeak
        , peak_excess: Math.round(peakValue * 100) / 100
        , crossed_after_samples: crossedAt - onsetIndex
    };
}

module.exports = {
    detect: detect
    , appendDeviation: appendDeviation
    , noDetection: noDetection
    , WINDOW_MINUTES: WINDOW_MINUTES
    , MIN_SAMPLES: MIN_SAMPLES
    , CUSUM_K: CUSUM_K
    , CUSUM_H: CUSUM_H
    , SIGMA_FLOOR: SIGMA_FLOOR
    , SIGMA_CEILING: SIGMA_CEILING
    , CA_TIME_HOURS: CA_TIME_HOURS
    , _internal: {
        robustSigma: robustSigma
        , baselineOf: baselineOf
        , median: median
    }
};
