'use strict';

/*
  Minimal glucose-response model for closed-loop simulation (FR-01).

  Scope and honesty note
  ---------------------
  This is deliberately NOT a physiological patient model. It is the smallest
  model that makes the loop's own feedback visible: insulin the loop delivers
  lowers BG through the very insulin activity curve the algorithm assumes
  (lib/iob/calculate.js), carbs raise it through a bilinear absorption ramp,
  and everything else the body does is a configurable drift term.

  Consequences, stated up front:
  - Absolute BG values are not predictions of what a real person would do.
  - What the model *is* good for is comparing two algorithm versions on the
    same scenario: identical inputs, identical disturbances, identical seed.
  - Insulin is modelled as NET insulin relative to scheduled basal, matching
    oref's own net-IOB semantics. Scheduled basal is assumed to balance
    endogenous glucose production; profile mismatch is expressed as `drift`.

  Model per 5-minute step:

    bg += carbImpact - insulinImpact + drift

    insulinImpact = sum(activityContrib of all net-insulin treatments)
                    * isf_actual * 5           [mg/dL]
    carbImpact    = gramsAbsorbedInStep * csf_actual
    drift         = scenario drift for this time of day      [mg/dL / 5 min]

  `isf_actual` is the body's true sensitivity, which the scenario may set away
  from the profile ISF (that mismatch is what adaptation features must find).
*/

var iobCalc = require('../iob/calculate');

// Deterministic PRNG (mulberry32) so a scenario + seed always replays identically.
function makeRandom(seed) {
    var a = (seed >>> 0) || 1;
    return function random() {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        var t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// Box-Muller, mean 0, sd 1.
function gaussian(random) {
    var u = 1 - random();
    var v = random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/*
  Bilinear absorption: ramps up from `delay`, peaks at delay + duration/2,
  ends at delay + duration. Returns grams absorbed in [t0, t0+stepMinutes).
*/
function gramsAbsorbed(meal, minutesSinceMeal, stepMinutes) {
    var start = meal.delay;
    var end = meal.delay + meal.duration;
    if (minutesSinceMeal + stepMinutes <= start || minutesSinceMeal >= end) { return 0; }
    var peakRate = 2 * meal.grams / meal.duration; // g/min at the apex of the triangle
    var mid = start + meal.duration / 2;
    var total = 0;
    // integrate minute by minute: cheap, exact enough, and easy to read
    for (var m = 0; m < stepMinutes; m++) {
        var t = minutesSinceMeal + m;
        if (t < start || t >= end) { continue; }
        var rate = t < mid
            ? peakRate * (t - start) / (mid - start)
            : peakRate * (end - t) / (end - mid);
        total += rate;
    }
    return total;
}

/*
  opts:
    bg            starting BG (mg/dL)
    isf           the body's true ISF (mg/dL/U)
    csf           the body's true carb sensitivity (mg/dL/g)
    noise_sd      sensor noise standard deviation (mg/dL), default 0
    artifacts     sensor artefacts, [{ at_minutes, duration_minutes, depth }]
    seed          PRNG seed, default 1
*/
function Patient(opts) {
    this.bg = opts.bg;
    this.isf = opts.isf;
    this.csf = opts.csf;
    this.noise_sd = opts.noise_sd || 0;
    /*
      FR-05: sensor artefacts, as distinct from sensor noise.

      A compression low is not noise - it is a bounded, shaped excursion caused
      by pressure on the site starving it of interstitial fluid, which ends when
      the pressure does. Gaussian noise cannot produce that shape at any sd, so
      a scenario that needs one has to say so explicitly.

      `depth` is subtracted from the reported value, ramped in and out over the
      window so the artefact has the characteristic fall-and-recover profile
      rather than a square step.
    */
    this.artifacts = Array.isArray(opts.artifacts) ? opts.artifacts : [];
    this.start_time = null;
    this.random = makeRandom(opts.seed || 1);
    this.treatments = [];   // net insulin: { date, insulin }
    this.meals = [];        // { date, grams, delay, duration }
    this.trace = [];
}

// Net insulin delivered (U), positive or negative, at time `date`.
Patient.prototype.deliver = function deliver(date, units) {
    if (!units) { return; }
    this.treatments.push({ date: date instanceof Date ? date.getTime() : date, insulin: units });
};

Patient.prototype.eat = function eat(date, grams, delay, duration) {
    this.meals.push({
        date: date instanceof Date ? date.getTime() : date
        , grams: grams
        , delay: typeof delay === 'number' ? delay : 15
        , duration: typeof duration === 'number' ? duration : 180
    });
};

/*
  Advance the model by `stepMinutes` starting at `time`.

  profile       used only for the insulin curve (curve / dia / insulinPeakTime)
  modifiers     { isf_factor, drift } for this step (exercise, dawn, ...)
*/
Patient.prototype.step = function step(time, stepMinutes, profile, modifiers) {
    modifiers = modifiers || {};
    var isfFactor = typeof modifiers.isf_factor === 'number' ? modifiers.isf_factor : 1;
    var drift = typeof modifiers.drift === 'number' ? modifiers.drift : 0;
    var isf = this.isf * isfFactor;

    // Insulin activity over the step, sampled per minute and averaged.
    var activitySum = 0;
    for (var m = 0; m < stepMinutes; m++) {
        var t = new Date(time.getTime() + m * 60000);
        for (var i = 0; i < this.treatments.length; i++) {
            var tr = this.treatments[i];
            if (tr.date > t.getTime()) { continue; }
            var contrib = iobCalc(tr, t, profile.curve, profile.dia, profile.insulinPeakTime, profile);
            if (contrib && contrib.activityContrib) { activitySum += contrib.activityContrib; }
        }
    }
    var insulinImpact = activitySum * isf;   // activityContrib is U/min, summed over the step

    var carbImpact = 0;
    for (var j = 0; j < this.meals.length; j++) {
        var meal = this.meals[j];
        var minutesSince = (time.getTime() - meal.date) / 60000;
        if (minutesSince < -stepMinutes) { continue; }
        carbImpact += gramsAbsorbed(meal, minutesSince, stepMinutes) * this.csf;
    }

    this.bg = this.bg + carbImpact - insulinImpact + drift;
    // A body does not go below ~25 mg/dL without counter-regulation; clamp so a
    // scenario cannot produce physically meaningless numbers.
    if (this.bg < 25) { this.bg = 25; }

    return {
        time: time
        , bg: this.bg
        , carbImpact: carbImpact
        , insulinImpact: insulinImpact
        , drift: drift
        , isf_factor: isfFactor
    };
};

/*
  Sensor reading for the current true BG, with noise and any active artefact.
  Clamped to CGM range.

  `minutesIn` is optional and only needed by scenarios that declare artefacts;
  callers that pass nothing get the pre-FR-05 behaviour exactly.
*/
Patient.prototype.sensor = function sensor(minutesIn) {
    var value = this.bg;
    if (this.noise_sd > 0) { value += gaussian(this.random) * this.noise_sd; }
    if (this.artifacts.length && typeof minutesIn === 'number') {
        value -= this.artifactOffset(minutesIn);
    }
    value = Math.round(value);
    if (value < 39) { value = 39; }
    if (value > 400) { value = 400; }
    return value;
};

/*
  How far below truth the sensor reads at `minutesIn`, summed over every
  declared artefact. Triangular: down over the first half of the window, back
  up over the second, so the recovery is as real as the fall.
*/
Patient.prototype.artifactOffset = function artifactOffset(minutesIn) {
    var total = 0;
    for (var i = 0; i < this.artifacts.length; i++) {
        var a = this.artifacts[i];
        var start = a.at_minutes;
        var dur = a.duration_minutes || 20;
        if (minutesIn < start || minutesIn >= start + dur) { continue; }
        var phase = (minutesIn - start) / dur;          // 0 .. 1
        var shape = phase < 0.5 ? phase * 2 : (1 - phase) * 2;
        total += (a.depth || 40) * shape;
    }
    return total;
};

Patient.makeRandom = makeRandom;
Patient.gramsAbsorbed = gramsAbsorbed;

module.exports = Patient;
