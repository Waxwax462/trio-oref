'use strict';

/*
  Closed-loop replay engine (FR-01).

  Runs the complete Trio pipeline in 5-minute steps against a scenario:

      profile  ->  iob (from synthesized pumphistory)
               ->  meal / COB (from announced carbs)
               ->  determine_basal
               ->  pump (temp basal + SMB)
               ->  patient model  ->  next CGM reading

  Nothing here reimplements algorithm logic: lib/iob, lib/meal,
  lib/glucose-get-last, lib/basal-set-temp and lib/determine-basal are the real
  production modules. Only the pump and the body are simulated.

  Why the profile is assembled here instead of via lib/profile/index.js:
  that module reads `new Date()` through profile/targets.js, so it cannot be
  evaluated at a historical or simulated timestamp. The engine therefore builds
  the profile object directly from the scenario and the schedule lookups that do
  accept an explicit time.
*/

var get_iob = require('../iob');
var get_meal = require('../meal');
var getLastGlucose = require('../glucose-get-last');
var determine_basal = require('../determine-basal/determine-basal');
var tempBasalFunctions = require('../basal-set-temp');
var basalLookup = require('../profile/basal').basalLookup;
var profileDefaults = require('../profile').defaults;
var Patient = require('../sim/patient');
var adaptiveState = require('../adaptive-state');

var STEP_MINUTES = 5;

/*
  The algorithm logs its reasoning to console.log / console.error / stderr.
  A 12-hour run produces thousands of such lines, which would drown the report,
  so the engine captures them per cycle and hands them back for inspection
  instead of letting them escape. `--verbose` turns capturing off.
*/
function captureLogs(enabled, fn) {
    if (!enabled) { return { result: fn(), logs: [] }; }
    var logs = [];
    var origLog = console.log;
    var origError = console.error;
    var origWrite = process.stderr.write;
    console.log = function () { logs.push(Array.prototype.join.call(arguments, ' ')); };
    console.error = function () { logs.push(Array.prototype.join.call(arguments, ' ')); };
    process.stderr.write = function (chunk) { logs.push(String(chunk)); return true; };
    try {
        return { result: fn(), logs: logs };
    } finally {
        console.log = origLog;
        console.error = origError;
        process.stderr.write = origWrite;
    }
}

function iso(date) {
    return new Date(date).toISOString();
}

function round(value, digits) {
    var scale = Math.pow(10, digits || 0);
    return Math.round(value * scale) / scale;
}

// ---------------------------------------------------------------------------
// Scenario -> profile
// ---------------------------------------------------------------------------

function basalProfileFrom(scenario) {
    var segments = scenario.basal_profile || [{ start: '00:00:00', minutes: 0, rate: scenario.basal }];
    return segments.map(function (seg, i) {
        return { i: i, start: seg.start || '00:00:00', minutes: seg.minutes || 0, rate: seg.rate };
    });
}

function activeTempTarget(scenario, minutesIn) {
    var targets = scenario.temp_targets || [];
    for (var i = 0; i < targets.length; i++) {
        var t = targets[i];
        if (minutesIn >= t.at_minutes && minutesIn < t.at_minutes + t.duration) { return t; }
    }
    return null;
}

function buildProfile(scenario, time, minutesIn) {
    var profile = profileDefaults();
    var basalprofile = basalProfileFrom(scenario);

    Object.assign(profile, scenario.profile || {});

    profile.dia = scenario.dia || profile.dia || 6;
    profile.basalprofile = basalprofile;
    profile.current_basal = basalLookup(basalprofile, time);
    profile.max_daily_basal = basalprofile.reduce(function (max, s) { return Math.max(max, s.rate); }, 0);
    profile.max_basal = scenario.max_basal || Math.max(4 * profile.max_daily_basal, 2);
    profile.sens = scenario.isf;
    profile.isfProfile = { units: 'mg/dL', sensitivities: [{ offset: 0, sensitivity: scenario.isf, start: '00:00:00' }] };
    profile.carb_ratio = scenario.carb_ratio;
    profile.out_units = scenario.out_units || 'mg/dL';
    profile.model = scenario.model || '754';

    var target = scenario.target;
    var tt = activeTempTarget(scenario, minutesIn);
    profile.temptargetSet = Boolean(tt);
    if (tt) { target = tt.target; }
    profile.min_bg = target;
    profile.max_bg = target;   // Trio collapses the target range to a single value

    return profile;
}

// Trio-specific inputs. Neutral unless the scenario says otherwise, so a run
// isolates the algorithm change under test rather than override interactions.
function buildPreferences(scenario) {
    return Object.assign({
        useNewFormula: false
        , sigmoid: false
        , adjustmentFactor: 0.8
        , adjustmentFactorSigmoid: 0.5
        , curve: 'rapid-acting'
        , useCustomPeakTime: false
    }, scenario.preferences || {});
}

function buildCustomVariables(scenario) {
    return Object.assign({
        useOverride: false
        , overridePercentage: 100
        , overrideTarget: 0
        , duration: 0
        , isfAndCr: false
        , isf: false
        , cr: false
        , advancedSettings: false
        , smbIsOff: false
        , smbIsScheduledOff: false
        , start: 0
        , end: 0
        , smbMinutes: 30
        , uamMinutes: 30
        , currentTDD: 0
        , weightedAverage: 0
        , average_total_data: 0
    }, scenario.custom_variables || {});
}

// ---------------------------------------------------------------------------
// Simulated pump
// ---------------------------------------------------------------------------

function Pump() {
    this.temp = { rate: 0, duration: 0, startedAt: null };
    this.history = [];   // Medtronic-style records, newest first
}

Pump.prototype.currenttemp = function currenttemp(time) {
    if (!this.temp.startedAt) { return { duration: 0, rate: 0, temp: 'absolute' }; }
    var elapsed = (time.getTime() - this.temp.startedAt) / 60000;
    var remaining = Math.max(0, this.temp.duration - elapsed);
    return { duration: Math.round(remaining), rate: this.temp.rate, temp: 'absolute' };
};

Pump.prototype.setTemp = function setTemp(time, rate, duration) {
    this.temp = { rate: rate, duration: duration, startedAt: time.getTime() };
    var timestamp = iso(time);
    // TempBasalDuration must precede TempBasal with the same timestamp in a
    // newest-first history, which is how lib/iob/history.js pairs them.
    this.history.unshift({ _type: 'TempBasal', temp: 'absolute', rate: rate, timestamp: timestamp });
    this.history.unshift({ _type: 'TempBasalDuration', 'duration (min)': duration, timestamp: timestamp });
};

Pump.prototype.bolus = function bolus(time, units) {
    this.history.unshift({ _type: 'Bolus', amount: units, programmed: units, unabsorbed: 0, duration: 0, timestamp: iso(time) });
};

// Rate actually running over the next step.
Pump.prototype.rateAt = function rateAt(time, scheduledBasal) {
    var current = this.currenttemp(time);
    return current.duration > 0 ? current.rate : scheduledBasal;
};

// ---------------------------------------------------------------------------
// Disturbances
// ---------------------------------------------------------------------------

function modifiersAt(scenario, minutesIn) {
    var isfFactor = 1;
    var drift = scenario.baseline_drift || 0;
    (scenario.disturbances || []).forEach(function (d) {
        if (minutesIn >= d.from_minutes && minutesIn < d.to_minutes) {
            if (typeof d.isf_factor === 'number') { isfFactor *= d.isf_factor; }
            if (typeof d.drift === 'number') { drift += d.drift; }
            return;
        }
        /*
          FR-07: an optional decaying tail after the window closes.

          Without it every disturbance ends abruptly, and the exercise scenarios
          therefore model a body whose insulin sensitivity snaps back the moment
          the session stops. Real post-exercise sensitivity persists for hours,
          which is the whole reason FR-07 releases its activity level slowly - so
          testing a slow release against an abrupt body would measure the
          mismatch rather than the feature.

          Linear rather than exponential: less realistic in the tail, but a
          scenario author can see at a glance what it does, and the point here is
          a body that does not lie about the direction of the effect.

          Opt-in, so every existing scenario and its recorded baseline is
          untouched.
        */
        if (typeof d.tail_minutes === 'number' && d.tail_minutes > 0
            && minutesIn >= d.to_minutes && minutesIn < d.to_minutes + d.tail_minutes) {
            var remaining = 1 - (minutesIn - d.to_minutes) / d.tail_minutes;
            if (typeof d.isf_factor === 'number') { isfFactor *= 1 + (d.isf_factor - 1) * remaining; }
            if (typeof d.drift === 'number') { drift += d.drift * remaining; }
        }
    });
    return { isf_factor: isfFactor, drift: drift };
}

/*
  FR-07: the HealthKit-shaped context channel.

  Generated from the scenario's own `activity` windows, which are specified
  independently of the `disturbances` that change the body's sensitivity. That
  separation is the point: in reality heart rate rises before sensitivity does
  and recovers before it, and a channel synthesized from the disturbance window
  would hand the detector the answer. A scenario therefore states both, and may
  state them out of step.

  The signal is deliberately imperfect - noisy heart rate, a bursty delivery
  delay, a recovery that lags the session end - so that what is measured is a
  feature reading a plausible sensor rather than reading an oracle.

  Its noise is drawn from a separate stream, so switching the channel on cannot
  shift the patient's own draws. Learned the hard way in FR-05: a change that
  perturbs the body's PRNG moves every metric in every scenario and looks for
  all the world like a regression in the feature.
*/
function contextAt(scenario, minutesIn, random, time) {
    if (!scenario.activity || !scenario.activity.length) { return undefined; }

    var baselineHr = typeof scenario.activity_baseline_hr === 'number'
        ? scenario.activity_baseline_hr : 60;

    var hr = baselineHr;
    var steps = 0;

    scenario.activity.forEach(function (a) {
        var ramp = typeof a.ramp_minutes === 'number' ? a.ramp_minutes : 10;
        var recovery = typeof a.recovery_minutes === 'number' ? a.recovery_minutes : 25;
        var peak = typeof a.hr_peak === 'number' ? a.hr_peak : baselineHr + 45;
        var stepRate = typeof a.steps_per_5m === 'number' ? a.steps_per_5m : 0;

        if (minutesIn >= a.from_minutes && minutesIn < a.to_minutes) {
            var into = minutesIn - a.from_minutes;
            var climb = ramp > 0 ? Math.min(1, into / ramp) : 1;
            hr = Math.max(hr, baselineHr + (peak - baselineHr) * climb);
            steps = Math.max(steps, stepRate);
        } else if (minutesIn >= a.to_minutes && minutesIn < a.to_minutes + recovery) {
            // Heart rate comes down over minutes; steps stop the moment the
            // session does.
            var out = 1 - (minutesIn - a.to_minutes) / recovery;
            hr = Math.max(hr, baselineHr + (peak - baselineHr) * out);
        }
    });

    // +/- 3 bpm of sensor and beat-to-beat noise.
    hr = Math.round(hr + (random() * 2 - 1) * 3);
    if (steps > 0) { steps = Math.max(0, Math.round(steps * (0.85 + random() * 0.3))); }

    // HealthKit delivers in bursts, so the freshest sample is usually a few
    // minutes old.
    var delayMinutes = Math.round(random() * 6);

    return {
        hr: hr
        , hr_baseline: baselineHr
        , steps_5m: steps
        , sleep_state: sleepStateAt(scenario, minutesIn)
        , source: 'healthkit'
        , confidence: typeof scenario.activity_confidence === 'number' ? scenario.activity_confidence : 1
        , date: time.getTime() - delayMinutes * 60000
    };
}

function sleepStateAt(scenario, minutesIn) {
    var windows = scenario.sleep || [];
    for (var i = 0; i < windows.length; i++) {
        if (minutesIn >= windows[i].from_minutes && minutesIn < windows[i].to_minutes) {
            return 'asleep';
        }
    }
    return windows.length ? 'awake' : null;
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

/*
  scenario (see tests/scenarios/*.json):
    name, duration_hours, start (ISO), seed
    basal | basal_profile, isf, carb_ratio, target, dia, max_basal
    body: { isf (true), csf (true), noise_sd, start_bg }
    meals: [{ at_minutes, grams, announced, announced_grams, delay, duration }]
    boluses: [{ at_minutes, units }]
    temp_targets: [{ at_minutes, duration, target }]
    disturbances: [{ from_minutes, to_minutes, isf_factor, drift, tail_minutes }]
    activity: [{ from_minutes, to_minutes, hr_peak, steps_per_5m, ramp_minutes, recovery_minutes }]
    sleep: [{ from_minutes, to_minutes }]
    profile / preferences / custom_variables: overrides passed through

  options:
    microBolusAllowed (default true), autosens (default { ratio: 1 }), verbose
*/
function run(scenario, options) {
    options = options || {};
    var microBolusAllowed = options.microBolusAllowed !== false;
    var autosens = options.autosens || { ratio: 1 };

    var start = new Date(scenario.start || '2024-01-01T00:00:00.000Z');
    var steps = Math.round((scenario.duration_hours || 6) * 60 / STEP_MINUTES);
    var body = scenario.body || {};
    var trueISF = typeof body.isf === 'number' ? body.isf : scenario.isf;
    var trueCSF = typeof body.csf === 'number' ? body.csf : scenario.isf / scenario.carb_ratio;

    var patient = new Patient({
        bg: typeof body.start_bg === 'number' ? body.start_bg : scenario.target
        , isf: trueISF
        , csf: trueCSF
        , noise_sd: body.noise_sd || 0
        , seed: scenario.seed || 1
        // FR-05: compression lows and other shaped sensor artefacts, declared
        // per scenario. Empty for every pre-FR-05 scenario.
        , artifacts: body.sensor_artifacts || []
    });

    /*
      A separate PRNG stream for the context channel, so switching it on cannot
      shift the patient's own draws. The offset is an arbitrary large prime; all
      that matters is that the two streams do not interleave.
    */
    var contextRandom = Patient.makeRandom((scenario.seed || 1) + 15485863);

    var pump = new Pump();
    var glucose = [];   // newest first
    var carbs = [];     // announced carbs, as Nightscout-style treatments
    var cycles = [];

    // Warm up one hour of flat CGM history so deltas exist on the first cycle.
    for (var w = 12; w > 0; w--) {
        var warmTime = new Date(start.getTime() - w * STEP_MINUTES * 60000);
        glucose.unshift({
            date: warmTime.getTime()
            , dateString: iso(warmTime)
            , sgv: patient.sensor(-w * STEP_MINUTES)
            , device: 'sim'
            , type: 'sgv'
            , noise: 1
        });
    }

    var pendingMeals = (scenario.meals || []).slice();
    var pendingBoluses = (scenario.boluses || []).slice();

    /*
      FR-02: the adaptation state Trio persists between cycles. Carried across the
      whole run so a scenario exercises the round-trip the way the field does -
      the state a cycle returns is the state the next cycle is handed.

      Off unless the run asks for it (`--adaptive-state`), so the default replay
      stays on the pre-FR-02 code path and remains the reference for comparison.
    */
    var adaptiveEnabled = options.adaptiveState === true;
    var adaptiveCarry = adaptiveEnabled ? {} : undefined;
    /*
      A seeded state, for features whose state is produced outside the loop.
      FR-08 is the first: its factors come from a nightly autotune run, so a
      replay that wants to exercise them has to start with them already present
      rather than wait for the loop to learn them, which it never would.

      Seeded as a full container, because that is what Trio persists and hands
      back; building it here keeps the test from having to know the schema.
    */
    if (adaptiveEnabled && options.adaptiveSeed) {
        adaptiveCarry = {
            version: adaptiveState.SCHEMA_VERSION
            , updated_at: start.toISOString()
            , sections: options.adaptiveSeed
        };
    }
    var adaptiveResets = [];

    for (var i = 0; i < steps; i++) {
        var time = new Date(start.getTime() + i * STEP_MINUTES * 60000);
        var minutesIn = i * STEP_MINUTES;
        var profile = buildProfile(scenario, time, minutesIn);
        var scheduledBasal = profile.current_basal;

        // --- meals and user boluses due this step -------------------------
        pendingMeals.filter(function (m) { return m.at_minutes >= minutesIn && m.at_minutes < minutesIn + STEP_MINUTES; })
            .forEach(function (m) {
                patient.eat(time, m.grams, m.delay, m.duration);
                if (m.announced) {
                    carbs.unshift({ created_at: iso(time), carbs: typeof m.announced_grams === 'number' ? m.announced_grams : m.grams, enteredBy: 'sim' });
                }
            });
        pendingBoluses.filter(function (b) { return b.at_minutes >= minutesIn && b.at_minutes < minutesIn + STEP_MINUTES; })
            .forEach(function (b) {
                patient.deliver(time, b.units);
                pump.bolus(time, b.units);
            });

        // --- what the loop sees -------------------------------------------
        var currenttemp = pump.currenttemp(time);
        var glucose_status;
        var iob_data;
        var meal_data;

        var captured = captureLogs(!options.verbose, function () {
            var glucoseForLoop = glucose.map(function (g) { return Object.assign({}, g); });
            glucose_status = getLastGlucose(glucose.map(function (g) { return Object.assign({}, g); }));

            iob_data = get_iob({
                clock: iso(time)
                , history: pump.history
                , profile: profile
            });

            meal_data = get_meal({
                clock: iso(time)
                , history: pump.history
                , carbs: carbs
                , glucose: glucoseForLoop
                , profile: profile
                , basalprofile: profile.basalprofile
            });

            return determine_basal(
                glucose_status
                , currenttemp
                , iob_data
                , profile
                , autosens
                , meal_data
                , tempBasalFunctions
                , microBolusAllowed
                , null                      // reservoir
                , time
                , pump.history
                , buildPreferences(scenario)
                , profile.basalprofile
                , buildCustomVariables(scenario)
                , ''
                , adaptiveCarry
                , contextAt(scenario, minutesIn, contextRandom, time)
            );
        });
        var rT = captured.result;

        // Hand this cycle's state to the next one. A cycle that returned no state
        // (an error path that built a bare object) leaves the carry untouched
        // rather than resetting it to empty.
        if (adaptiveEnabled && rT && rT.adaptive_state) {
            adaptiveCarry = rT.adaptive_state;
        }
        if (adaptiveEnabled) {
            var resetNote = /adaptive_state reset \(([a-z_]+)\)/.exec((captured.logs || []).join('\n'));
            if (resetNote) { adaptiveResets.push({ minute: minutesIn, reason: resetNote[1] }); }
        }

        // --- enact ---------------------------------------------------------
        if (typeof rT.units === 'number' && rT.units > 0) {
            patient.deliver(time, rT.units);
            pump.bolus(time, rT.units);
        }
        if (typeof rT.rate === 'number' && typeof rT.duration === 'number') {
            pump.setTemp(time, rT.rate, rT.duration);
        }

        // --- advance the body ----------------------------------------------
        var effectiveRate = pump.rateAt(time, scheduledBasal);
        var netBasal = (effectiveRate - scheduledBasal) * STEP_MINUTES / 60;
        if (netBasal !== 0) { patient.deliver(time, netBasal); }

        var mods = modifiersAt(scenario, minutesIn);
        var state = patient.step(time, STEP_MINUTES, profile, mods);

        var nextTime = new Date(time.getTime() + STEP_MINUTES * 60000);
        // minutesIn + STEP_MINUTES: this reading is timestamped at nextTime, so
        // an artefact window is evaluated at the moment the sample is taken.
        var sgv = patient.sensor(minutesIn + STEP_MINUTES);
        glucose.unshift({
            date: nextTime.getTime()
            , dateString: iso(nextTime)
            , sgv: sgv
            , device: 'sim'
            , type: 'sgv'
            , noise: 1
        });
        if (glucose.length > 288) { glucose.length = 288; }

        cycles.push({
            time: iso(time)
            , minutesIn: minutesIn
            , bg: round(state.bg, 1)
            , sensor: glucose_status.glucose
            , next_sensor: sgv
            , iob: iob_data[0] ? iob_data[0].iob : 0
            , cob: meal_data.mealCOB || 0
            , eventualBG: rT.eventualBG
            , minPredBG: rT.minPredBG
            , minGuardBG: rT.minGuardBG
            , rate: rT.rate
            , duration: rT.duration
            , units: rT.units || 0
            , carbsReq: rT.carbsReq || 0
            , basal: scheduledBasal
            , effectiveRate: effectiveRate
            , netInsulin: round(netBasal + (rT.units || 0), 3)
            , isf_factor: mods.isf_factor
            , reason: rT.reason
            , error: rT.error
            , branch: rT.decision && rT.decision.branch
            // The whole FR-03 record, not just the branch id. Analyses that ask
            // what the loop *saw* on a cycle - FR-05's filtered rate against the
            // delta it replaces, for instance - need the sections too, and a
            // cycle is the only place they are still available afterwards.
            , decision: rT.decision
        });

        if (options.verbose) {
            process.stderr.write(iso(time) + '  BG ' + Math.round(state.bg) + '  SGV ' + glucose_status.glucose
                + '  IOB ' + round(iob_data[0] ? iob_data[0].iob : 0, 2)
                + '  COB ' + (meal_data.mealCOB || 0)
                + '  -> ' + (typeof rT.rate === 'number' ? rT.rate + 'U/h/' + rT.duration + 'm' : 'no change')
                + (rT.units ? ' + SMB ' + rT.units + 'U' : '') + '\n');
        }
    }

    var result = { scenario: scenario.name, cycles: cycles };
    if (adaptiveEnabled) {
        // A reset after the first cycle means the state failed validation on the
        // way back in - the round-trip is broken, and a reader of the report needs
        // to see that rather than infer it from unchanged metrics.
        result.adaptive = {
            final_state: adaptiveCarry
            , resets: adaptiveResets
        };
    }
    return result;
}

module.exports = {
    run: run
    , buildProfile: buildProfile
    , Pump: Pump
    , STEP_MINUTES: STEP_MINUTES
};
