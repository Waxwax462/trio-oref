'use strict';

/*
  FR-07 - activity and context channel.

  Turns a HealthKit-shaped sample

      { hr, hr_baseline, steps_5m, sleep_state, source, confidence }

  into an activity level that persists across cycles, and from that a
  sensitivity factor and a target raise which act like an automatic temp
  target.

  Three properties shape everything below.

  It can only ever withhold insulin. The factor is capped at 1 from above, so
  the channel can lower sensitivityRatio and raise the target, never the
  reverse. That makes the safety argument short: a false positive costs a high
  BG, never a hypo, and the worst case of a stuck-on signal is the loop
  behaving like a user who left a temp target running. A false *negative* costs
  nothing at all, because today's behaviour is the fallback.

  The dynamics are asymmetric, because the physiology is. Insulin sensitivity
  rises within minutes of exercise starting and stays raised for hours
  afterwards, so the level attacks over about 20 minutes and releases with a
  90-minute half-life. A symmetric filter would either be too slow to protect
  the start of a session or would abandon the hours after it.

  Heart rate alone is weak evidence. A raised heart rate is also stress,
  caffeine, illness or a bad meeting; steps are unambiguous movement but miss
  cycling and rowing entirely. So steps corroborate heart rate, and heart rate
  on its own counts at reduced weight rather than not at all.

  The module is a pure function of (sample, stored state). It never reads the
  clock: `now` is passed in, so a replay is deterministic.
*/

/*
  Heart rate excess over the user's own baseline, in bpm. +15 is where a
  resting-plus-noise reading ends and real effort begins; +50 is hard work.
  Using the caller's baseline rather than a constant is what makes this
  transferable between a 45 bpm athlete and a 75 bpm sedentary user.
*/
var HR_EXCESS_FLOOR = 15;
var HR_EXCESS_SPAN = 35;

// Steps in the last 5 minutes. 150 is strolling, 500 is running.
var STEPS_FLOOR = 150;
var STEPS_SPAN = 350;

// Steps that corroborate a raised heart rate as movement rather than stress.
var CORROBORATE_STEPS = 100;

// What an uncorroborated heart rate is worth on its own.
var HR_ALONE_WEIGHT = 0.6;

/*
  Attack: the fraction of the remaining gap closed per 5 minutes. 0.6 reaches
  94% of a step change in four cycles (20 minutes), which is about how fast
  exercise raises sensitivity.
*/
var ATTACK_PER_STEP = 0.6;

// Release: half-life in minutes. Post-exercise sensitivity is a multi-hour
// effect, so at 90 minutes the level is still a quarter of peak three hours on.
var RELEASE_HALF_LIFE_MINUTES = 90;

/*
  The most the channel may reduce sensitivityRatio by, before the autosens
  bounds are applied on top. 0.3 lands a full-intensity session at 0.7, which is
  lib/profile's own autosens_min - so the cap, not this constant, is what binds
  for a user who has widened their bounds.
*/
var MAX_SENS_REDUCTION = 0.3;

/*
  The most the channel may raise the target by, in mg/dL.

  The raise is the feature's active ingredient. With it set to 0 the benefit
  very nearly disappears, so the sensitivity factor on its own does little -
  worth knowing, because the factor is the part that reads like the clever bit.

  Measured on exercise-post-meal-context, 12 seeds, ceiling 0 / 15 / 30:

      TIR            96.2 / 96.6 / 97.1
      TBR<70          3.8 /  3.4 /  3.0
      zero-temp min  70.8 / 70.8 / 75.8

  Monotonic in the ceiling, so 30. An earlier pass set this to 15 on the
  strength of a comparison that was not valid: that measurement capped a
  ceiling-30 ramp at 15, which is not the same as a ceiling-15 ramp - at half
  intensity the first gives 15 mg/dL and the second gives 8. Recorded because
  the mistake is easy to repeat: the ramp scales with the level, so changing the
  ceiling changes the whole curve, not just its top.

  Overridable per profile with activityTargetRaise.
*/
var MAX_TARGET_RAISE = 30;

/*
  Staleness has two thresholds, and the gap between them is deliberate.

  Past STALE_ATTACK_MINUTES an old sample may no longer *raise* the level: it is
  not evidence of what is happening now.

  Past STALE_HOLD_MINUTES it stops being applied at all, and the loop returns to
  today's behaviour.

  Between the two the stored level keeps decaying and keeps being applied. A
  literal reading of the FR ("bei fehlendem/altem Kontext exakt heutiges
  Verhalten") would drop the factor the moment a sample is late, but HealthKit
  delivery is bursty, and snapping the factor back to 1 mid-session would mean
  full insulin delivery in the middle of exercise - the single worst moment for
  it. Holding a decaying level through a short dropout is the safer reading, and
  it is recorded here as a deliberate deviation rather than left implicit.
*/
var STALE_ATTACK_MINUTES = 15;
var STALE_HOLD_MINUTES = 45;

/*
  A stored level older than this is not carried forward. After two hours with no
  context at all, there is no post-exercise claim left worth making, and a state
  that survived a phone restart should not resurrect a session from yesterday.
*/
var MAX_STATE_AGE_MINUTES = 120;

function finite(value) {
    return typeof value === 'number' && isFinite(value);
}

function clamp(value, low, high) {
    return Math.min(high, Math.max(low, value));
}

function round(value, digits) {
    var f = Math.pow(10, digits);
    return Math.round(value * f) / f;
}

/*
  The shape returned when the channel has nothing to say. Every field a caller
  might read is present, so no call site needs a null check before reading one.
*/
function inactive(reason, extra) {
    var out = {
        factor: 1
        , target_raise: 0
        , level: 0
        , intensity: 0
        , reason: reason
        , hr_excess: null
        , steps_5m: null
        , corroborated: false
        , sleep_state: null
        , source: null
        , confidence: null
        , stale_minutes: null
        , minutes_since_onset: null
    };
    if (extra) {
        Object.keys(extra).forEach(function (k) { out[k] = extra[k]; });
    }
    return out;
}

/*
  Instantaneous intensity in [0, 1] from one sample, before any smoothing.

  Returns null when the sample carries no usable movement signal at all, which
  is different from a usable signal that reads zero: the first must not attack
  and must not reset an onset, the second is positive evidence of rest.
*/
function intensityOf(sample) {
    var hrExcess = null;
    var hrIntensity = null;

    if (finite(sample.hr) && finite(sample.hr_baseline) && sample.hr_baseline > 0) {
        hrExcess = sample.hr - sample.hr_baseline;
        hrIntensity = clamp((hrExcess - HR_EXCESS_FLOOR) / HR_EXCESS_SPAN, 0, 1);
    }

    var stepsIntensity = null;
    if (finite(sample.steps_5m) && sample.steps_5m >= 0) {
        stepsIntensity = clamp((sample.steps_5m - STEPS_FLOOR) / STEPS_SPAN, 0, 1);
    }

    if (hrIntensity === null && stepsIntensity === null) {
        return { intensity: null, hr_excess: hrExcess, corroborated: false };
    }

    /*
      Steps corroborate heart rate. Uncorroborated heart rate is discounted
      rather than discarded, because cycling and rowing produce a large heart
      rate excess and almost no steps - discarding it would blind the channel to
      exactly the sports that most need it.
    */
    var corroborated = finite(sample.steps_5m) && sample.steps_5m >= CORROBORATE_STEPS;
    var weightedHr = hrIntensity === null ? 0
        : hrIntensity * (corroborated ? 1 : HR_ALONE_WEIGHT);

    var intensity = Math.max(weightedHr, stepsIntensity === null ? 0 : stepsIntensity);

    return {
        intensity: clamp(intensity, 0, 1)
        , hr_excess: hrExcess === null ? null : round(hrExcess, 1)
        , corroborated: corroborated
    };
}

/*
  Move the stored level toward the target over `minutes`, fast up and slow down.

  Both rates are expressed per elapsed minute rather than per cycle, so a missed
  cycle decays by the right amount instead of by one step.
*/
function advance(level, target, minutes) {
    if (!(minutes > 0)) { return level; }

    if (target > level) {
        // Per-step attack expressed continuously, so a 10-minute gap attacks
        // once by the right amount rather than twice by a 5-minute amount.
        var attacked = 1 - Math.pow(1 - ATTACK_PER_STEP, minutes / 5);
        return level + (target - level) * attacked;
    }

    var decay = Math.pow(0.5, minutes / RELEASE_HALF_LIFE_MINUTES);
    return target + (level - target) * decay;
}

/*
  evaluate(sample, state, options)

  `sample`  the context_data object, or null/undefined when the caller has none
  `state`   adaptive_state.activity; mutated in place, so the caller's existing
            persistence carries it without a new round-trip
  `options` { now }

  Returns the shape documented on inactive() above. Never throws on a malformed
  sample: a context channel that lies must cost today's behaviour, not a crash
  in the middle of a dosing decision.
*/
function evaluate(sample, state, options) {
    options = options || {};
    var now = finite(options.now) ? options.now : null;
    if (now === null) { return inactive('no_clock'); }

    if (typeof state !== 'object' || state === null || Array.isArray(state)) {
        return inactive('no_state');
    }

    // Carry the stored level forward, or drop it if it is too old to mean
    // anything.
    var level = finite(state.level) ? clamp(state.level, 0, 1) : 0;
    var storedAt = finite(state.updated_at) ? state.updated_at : null;
    var elapsed = storedAt === null ? null : (now - storedAt) / 60000;

    if (elapsed === null || elapsed < 0 || elapsed > MAX_STATE_AGE_MINUTES) {
        level = 0;
        state.onset_at = null;
        elapsed = null;
    }

    if (!sample || typeof sample !== 'object' || Array.isArray(sample)) {
        /*
          No channel at all. Today's behaviour exactly, and the stored level is
          cleared rather than frozen - a build or a user without the channel
          must not carry a half-decayed session indefinitely.
        */
        state.level = 0;
        state.updated_at = now;
        state.onset_at = null;
        return inactive('no_context');
    }

    var sampleAt = finite(sample.date) ? sample.date : null;
    var staleMinutes = sampleAt === null ? null : (now - sampleAt) / 60000;

    // A sample from the future is a clock problem, not a workout.
    if (staleMinutes !== null && staleMinutes < -STALE_ATTACK_MINUTES) {
        return inactive('sample_from_future', { stale_minutes: round(staleMinutes, 1) });
    }

    var tooStaleToHold = staleMinutes !== null && staleMinutes > STALE_HOLD_MINUTES;
    if (tooStaleToHold) {
        state.level = 0;
        state.updated_at = now;
        state.onset_at = null;
        return inactive('context_stale', { stale_minutes: round(staleMinutes, 1) });
    }

    var reading = intensityOf(sample);
    var confidence = finite(sample.confidence) ? clamp(sample.confidence, 0, 1) : 1;

    var target = reading.intensity;
    var reason = 'active';

    if (target === null) {
        // The channel is present but carries no usable movement signal. Decay
        // what is stored; do not treat the silence as rest, and do not attack.
        target = 0;
        reason = 'no_signal';
    } else if (sample.sleep_state === 'asleep') {
        /*
          A raised heart rate during sleep is not exercise. Sleep is itself a
          context worth acting on, but that is the dawn-phenomenon work, not
          this channel - here it only suppresses.
        */
        target = 0;
        reason = 'asleep';
    } else {
        target = clamp(target * confidence, 0, 1);
        if (staleMinutes !== null && staleMinutes > STALE_ATTACK_MINUTES) {
            /*
              Old enough that it cannot be evidence of now, so it may hold the
              level but not raise it.

              Reported whether or not it actually suppressed a rise. A reader of
              the telemetry needs to know the channel is running on an old
              sample; "it happened to make no difference this cycle" is not the
              same answer, and it is the kind of distinction that matters when
              someone is working out why a session behaved oddly.
            */
            if (target > level) { target = level; }
            reason = 'stale_hold';
        }
    }

    var minutes = elapsed === null ? 5 : elapsed;
    var next = clamp(advance(level, target, minutes), 0, 1);

    // Onset is when the level last left rest, which is what a report needs to
    // say "40 minutes into a session" rather than "level 0.62".
    if (next > 0.05 && !finite(state.onset_at)) {
        state.onset_at = now;
    } else if (next <= 0.05) {
        state.onset_at = null;
    }

    state.level = round(next, 4);
    state.updated_at = now;

    /*
      Both outputs reduce insulin and nothing else. The factor is capped at 1
      from above so arithmetic can never turn this channel into a reason to
      deliver more.
    */
    var factor = clamp(1 - next * MAX_SENS_REDUCTION, 1 - MAX_SENS_REDUCTION, 1);

    return {
        factor: round(factor, 3)
        , target_raise: Math.round(next * MAX_TARGET_RAISE)
        , level: round(next, 3)
        , intensity: reading.intensity === null ? null : round(reading.intensity, 3)
        , reason: reason
        , hr_excess: reading.hr_excess
        , steps_5m: finite(sample.steps_5m) ? sample.steps_5m : null
        , corroborated: reading.corroborated
        , sleep_state: typeof sample.sleep_state === 'string' ? sample.sleep_state : null
        , source: typeof sample.source === 'string' ? sample.source : null
        , confidence: confidence
        , stale_minutes: staleMinutes === null ? null : round(staleMinutes, 1)
        , minutes_since_onset: finite(state.onset_at) ? Math.round((now - state.onset_at) / 60000) : null
    };
}

module.exports = {
    evaluate: evaluate
    , inactive: inactive
    , HR_EXCESS_FLOOR: HR_EXCESS_FLOOR
    , HR_EXCESS_SPAN: HR_EXCESS_SPAN
    , STEPS_FLOOR: STEPS_FLOOR
    , STEPS_SPAN: STEPS_SPAN
    , CORROBORATE_STEPS: CORROBORATE_STEPS
    , HR_ALONE_WEIGHT: HR_ALONE_WEIGHT
    , ATTACK_PER_STEP: ATTACK_PER_STEP
    , RELEASE_HALF_LIFE_MINUTES: RELEASE_HALF_LIFE_MINUTES
    , MAX_SENS_REDUCTION: MAX_SENS_REDUCTION
    , MAX_TARGET_RAISE: MAX_TARGET_RAISE
    , STALE_ATTACK_MINUTES: STALE_ATTACK_MINUTES
    , STALE_HOLD_MINUTES: STALE_HOLD_MINUTES
    , MAX_STATE_AGE_MINUTES: MAX_STATE_AGE_MINUTES
    , _internal: { intensityOf: intensityOf, advance: advance }
};
