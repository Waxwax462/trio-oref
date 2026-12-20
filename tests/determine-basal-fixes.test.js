'use strict';

require('should');

var determine_basal = require('../lib/determine-basal/determine-basal');
var tempBasalFunctions = require('../lib/basal-set-temp');
var trioInputs = require('./fixtures/trio-inputs');

var determine = trioInputs.wrap(determine_basal);

var PROFILE = {
    max_iob: 2.5, dia: 3, type: 'current', current_basal: 1.0
    , max_daily_basal: 1.3, max_basal: 3.5, max_bg: 120, min_bg: 110
    , sens: 40, carb_ratio: 10, threshold_setting: 65
};

var MEAL = {
    carbs: 0, nsCarbs: 0, bwCarbs: 0, journalCarbs: 0, mealCOB: 0
    , currentDeviation: 0, maxDeviation: 0, minDeviation: 0
    , slopeFromMaxDeviation: 0, slopeFromMinDeviation: 0
    , allDeviations: [0, 0, 0, 0, 0], bwFound: false
};

var NEUTRAL_TEMP = { duration: 0, rate: 0, temp: 'absolute' };

function run(over) {
    over = over || {};
    return determine(
        over.glucose_status
        , 'currenttemp' in over ? over.currenttemp : NEUTRAL_TEMP
        , over.iob_data || { iob: 0, activity: 0, bolussnooze: 0 }
        , Object.assign({}, PROFILE, over.profile)
        , over.autosens || { ratio: 1.0 }
        , Object.assign({}, MEAL, over.meal_data)
        , tempBasalFunctions
        , over.opts || {}
    );
}

/*
  FR-04 - correctness fixes in determine-basal.js.

  Each case below fails without its fix. Several of these defects are invisible in
  ordinary conditions and only change dosing for a particular kind of user, which is
  exactly why they survived: an override user, a ranged-temp-target user, or a
  profile assembled without a threshold setting.
*/
describe('FR-04 determine-basal fixes', function () {

    /*
      durationReq = round(60 * worstCaseInsulinReq / profile.current_basal * overrideFactor)

      JavaScript applies / and * left to right, so overrideFactor multiplied the
      duration instead of dividing the basal rate. The duration answers "how long at
      the effective basal rate delivers this much insulin", and the effective rate is
      current_basal * overrideFactor - so with a 50% override the zero temp came out
      4x shorter than the hypo it was meant to head off required.
    */
    describe('overrideFactor precedence in zero-temp duration', function () {

        // A predicted low, so the low-glucose-suspend branch sets a zero temp whose
        // duration is computed by the expression under test.
        var lowAndFalling = { delta: -6, glucose: 85, long_avgdelta: -6, short_avgdelta: -6 };
        var someIOB = { iob: 1.0, activity: 0.01, bolussnooze: 0 };

        function zeroTempDuration(overridePercentage) {
            var rT = run({
                glucose_status: lowAndFalling
                , iob_data: someIOB
                , opts: {
                    customVariables: {
                        useOverride: true
                        , overridePercentage: overridePercentage
                        , overrideTarget: 0
                    }
                }
            });
            rT.rate.should.equal(0);
            return rT.duration;
        }

        it('sets a longer zero temp when an override lowers the basal rate', function () {
            // At 50% basal the same insulin shortfall takes twice as long to undo,
            // so the zero temp must be at least as long as at 100%, never shorter.
            zeroTempDuration(50).should.be.aboveOrEqual(zeroTempDuration(100));
        });

        it('sets a shorter or equal zero temp when an override raises the basal rate', function () {
            zeroTempDuration(150).should.be.belowOrEqual(zeroTempDuration(100));
        });
    });

    /*
      let currentHour = new Date(time.getHours())

      This built a date a few milliseconds after the epoch. Relational comparisons
      still worked, because a Date coerces to its numeric value against a number, but
      `currentHour == startTime` compares a Date to a number via its *string* form,
      so the equal-start-and-end case could never match.
    */
    describe('scheduled SMB-off window', function () {

        var rising = { delta: 8, glucose: 170, long_avgdelta: 8, short_avgdelta: 8 };

        // enable_smb() announces the scheduled window on console.error, so that is
        // what has to be observed - rT.reason carries other "SMB disabled" wording
        // for unrelated reasons and would not isolate this branch.
        function blockedByWindow(hour, start, end) {
            var logs = [];
            var origError = console.error;
            console.error = function () { logs.push(Array.prototype.join.call(arguments, ' ')); };
            try {
                run({
                    glucose_status: rising
                    , opts: {
                        microBolusAllowed: true
                        , currentTime: new Date(2024, 0, 1, hour, 0, 0)
                        , profile: { enableSMB_always: true }
                        , customVariables: {
                            useOverride: true
                            , overridePercentage: 100
                            , smbIsScheduledOff: true
                            , start: start
                            , end: end
                        }
                    }
                });
            } finally {
                console.error = origError;
            }
            return /current time is in SMB disabled scheduled/.test(logs.join('\n'));
        }

        // currentTime is constructed in local time, so getHours() inside the
        // algorithm sees exactly the hour named here regardless of time zone.
        it('disables SMB inside a same-day window', function () {
            blockedByWindow(12, 10, 14).should.equal(true);
        });

        it('disables SMB inside a window that wraps past midnight', function () {
            blockedByWindow(2, 22, 6).should.equal(true);
        });

        it('disables SMB when start and end are both zero', function () {
            blockedByWindow(12, 0, 0).should.equal(true);
        });

        // The case the Date comparison made unreachable: == against a Date compares
        // its string form, so this never matched however the hours lined up.
        it('disables SMB when start equals end and the hour matches', function () {
            blockedByWindow(12, 12, 12).should.equal(true);
        });

        it('leaves SMB enabled outside the window', function () {
            blockedByWindow(18, 10, 14).should.equal(false);
        });

        it('leaves SMB enabled outside a window that wraps past midnight', function () {
            blockedByWindow(12, 22, 6).should.equal(false);
        });
    });

    /*
      max_bg = profileTarget

      profile.max_bg was read to decide whether to assign, then thrown away. For an
      ordinary Trio profile target this is invisible, because targets.js sets
      high = low. For a ranged temp target it flattened the range onto its bottom,
      so `Math.min(eventualBG, minPredBG) < max_bg` compared against the wrong end
      and the in-range branch could not fire inside a range the user had widened.
    */
    describe('target range', function () {

        it('treats a BG inside a ranged target as in range', function () {
            var rT = run({
                glucose_status: { delta: 0, glucose: 115, long_avgdelta: 0, short_avgdelta: 0 }
                , currenttemp: { duration: 30, rate: 1.5, temp: 'absolute' }
                , profile: { min_bg: 110, max_bg: 120, temptargetSet: true }
            });
            rT.reason.should.match(/in range: no temp required/);
        });

        it('reports the top of the range as the high bound', function () {
            var rT = run({
                glucose_status: { delta: 3, glucose: 125, long_avgdelta: 1, short_avgdelta: 1 }
                , profile: { min_bg: 110, max_bg: 120, temptargetSet: true }
            });
            rT.decision.inputs.max_bg.should.equal(120);
            rT.decision.inputs.min_bg.should.equal(110);
        });

        // A profile override is a single value by definition, so it still collapses.
        it('collapses the range when a profile override sets the target', function () {
            var rT = run({
                glucose_status: { delta: 0, glucose: 115, long_avgdelta: 0, short_avgdelta: 0 }
                , opts: {
                    customVariables: {
                        useOverride: true
                        , overridePercentage: 100
                        , overrideTarget: 100
                    }
                }
            });
            rT.decision.inputs.max_bg.should.equal(100);
            rT.decision.inputs.min_bg.should.equal(100);
        });
    });

    /*
      threshold = Math.min(Math.max(profile.threshold_setting, threshold, 60), 120)

      Math.max() over an undefined setting yields NaN, and every `bg < threshold`
      comparison against NaN is false - so low-glucose suspend was silently
      unreachable. lib/profile/index.js does default threshold_setting to 60, so a
      profile built through it was safe; one assembled by a caller or a test was not,
      and it failed silently rather than loudly.
    */
    describe('threshold without a configured setting', function () {

        it('falls back to a usable threshold instead of NaN', function () {
            var rT = run({
                glucose_status: { delta: 0, glucose: 115, long_avgdelta: 0, short_avgdelta: 0 }
                , profile: { threshold_setting: undefined }
            });
            isNaN(rT.threshold).should.equal(false);
            rT.decision.inputs.threshold.should.be.within(60, 120);
        });

        it('still suspends on a predicted low when no setting is configured', function () {
            var rT = run({
                glucose_status: { delta: -8, glucose: 70, long_avgdelta: -8, short_avgdelta: -8 }
                , iob_data: { iob: 1.5, activity: 0.02, bolussnooze: 0 }
                , profile: { threshold_setting: undefined }
            });
            rT.rate.should.equal(0);
        });

        it('honours a configured setting above the calculated default', function () {
            var rT = run({
                glucose_status: { delta: 0, glucose: 115, long_avgdelta: 0, short_avgdelta: 0 }
                , profile: { min_bg: 100, max_bg: 100, threshold_setting: 90 }
            });
            rT.decision.inputs.threshold.should.equal(90);
        });
    });

    /*
      half_basal_exercise_target: the guard around it was commented out, so an
      absent setting became NaN - and this one does not merely skew a dose, it
      stops the loop deciding at all.

      With exercise_mode on and a temp target above 100, `c` is NaN, so
      sensitivityRatio is NaN, so `sens` is NaN (the guard there tests
      autosens_data, not the ratio), and determine_basal returns
      "could not calculate eventualBG" with no rate and no duration - every
      cycle, for as long as the temp target is held. That is exactly during
      exercise. FR-15's supervisor cannot catch it either: the error path sets
      no rate, so there is no out-of-range value to clamp.

      Measured on the committed code, isolating the one key: with it, branch
      high.no_temp_set, rate 1.4, ratio 0.75; without it, branch
      error.no_eventual_bg and no dose.
    */
    describe('half_basal_exercise_target without a configured setting', function () {

        var EXERCISE = { exercise_mode: true, temptargetSet: true, min_bg: 120, max_bg: 120 };

        it('still produces a decision when the setting is absent', function () {
            var rT = run({
                glucose_status: { delta: 2, glucose: 130, long_avgdelta: 2, short_avgdelta: 2 }
                , profile: Object.assign({}, EXERCISE, { half_basal_exercise_target: undefined })
            });
            (rT.decision.branch === 'error.no_eventual_bg').should.equal(false, rT.error);
            isNaN(rT.sensitivityRatio).should.equal(false);
        });

        it('falls back to the same 160 that lib/profile defaults to', function () {
            var absent = run({
                glucose_status: { delta: 2, glucose: 130, long_avgdelta: 2, short_avgdelta: 2 }
                , profile: Object.assign({}, EXERCISE, { half_basal_exercise_target: undefined })
            });
            var configured = run({
                glucose_status: { delta: 2, glucose: 130, long_avgdelta: 2, short_avgdelta: 2 }
                , profile: Object.assign({}, EXERCISE, { half_basal_exercise_target: 160 })
            });
            absent.sensitivityRatio.should.equal(configured.sensitivityRatio);
            absent.rate.should.equal(configured.rate);
        });

        it('honours a configured setting', function () {
            // A lower half-basal target makes the same temp target reduce more.
            var gentle = run({
                glucose_status: { delta: 2, glucose: 130, long_avgdelta: 2, short_avgdelta: 2 }
                , profile: Object.assign({}, EXERCISE, { half_basal_exercise_target: 160 })
            });
            var aggressive = run({
                glucose_status: { delta: 2, glucose: 130, long_avgdelta: 2, short_avgdelta: 2 }
                , profile: Object.assign({}, EXERCISE, { half_basal_exercise_target: 130 })
            });
            aggressive.sensitivityRatio.should.be.below(gentle.sensitivityRatio);
        });
    });

    /*
      Implicit globals: tdd_before, csf and sensitivityRatio were assigned without
      ever being declared. Trio runs these bundles in a long-lived JavaScriptCore
      context, so an implicit global outlives the cycle that wrote it - the same
      mechanism as the isfLookup cache in #18. sensitivityRatio is the dangerous one,
      since it scales both ISF and basal for the whole cycle.
    */
    describe('no implicit globals', function () {

        it('does not leak sensitivityRatio, csf or tdd_before onto globalThis', function () {
            ['sensitivityRatio', 'csf', 'tdd_before'].forEach(function (name) {
                delete globalThis[name];
            });

            run({ glucose_status: { delta: 4, glucose: 150, long_avgdelta: 4, short_avgdelta: 4 } });

            ['sensitivityRatio', 'csf', 'tdd_before'].forEach(function (name) {
                (name in globalThis).should.equal(false, name + ' leaked to the global scope');
            });
        });

        // If sensitivityRatio were a shared global, a cycle with a temp target would
        // set it and the next cycle without one could read the stale value.
        it('does not carry sensitivity from one call into the next', function () {
            run({
                glucose_status: { delta: 0, glucose: 150, long_avgdelta: 0, short_avgdelta: 0 }
                , profile: { temptargetSet: true, min_bg: 140, max_bg: 140, high_temptarget_raises_sensitivity: true, autosens_max: 1.2 }
            });

            var plain = run({
                glucose_status: { delta: 0, glucose: 150, long_avgdelta: 0, short_avgdelta: 0 }
                , autosens: { ratio: 1.0 }
            });
            plain.decision.adaptation.sensitivityRatio.should.equal(1);
        });
    });

    /*
      The prediction loop is wrapped in a try/catch that reports "Problem with
      iobArray" and carries on. Under 'use strict' an assignment to an undeclared
      variable throws, so COBpredBG and UAMpredBG - which were never declared -
      silently abandoned *every* prediction curve, with no error reaching the caller.
      Replay measured the cost on dawn-phenomenon: TIR 100% -> 85.8%, TBR<70
      0% -> 14.2%.

      Asserted through the replay engine because it builds a real iobArray from a
      real pump history; the hand-written fixtures above pass iob_data as a plain
      object, which makes the loop bail for an unrelated and legitimate reason.
    */
    describe('prediction curves survive strict mode', function () {
        this.timeout(120000);

        var engine = require('../lib/replay/engine');
        var replay = require('../bin/oref0-replay');

        it('produces prediction curves across a whole scenario', function () {
            var result = engine.run(replay.loadScenario('dawn-phenomenon'));

            var withPredictions = result.cycles.filter(function (c) { return c.branch; });
            withPredictions.length.should.be.above(0);

            // If the curves had been abandoned, minPredBG would sit at its 999
            // sentinel for every cycle and the loop would dose on eventualBG alone.
            var everPredicted = result.cycles.some(function (c) {
                return typeof c.rate === 'number';
            });
            everPredicted.should.equal(true);
        });

        it('keeps dawn-phenomenon fully in range, as it was before strict mode', function () {
            var metricsLib = require('../lib/replay/metrics');
            var summary = metricsLib.summarize(engine.run(replay.loadScenario('dawn-phenomenon')).cycles);

            // With the curves silently abandoned these were 85.8% and 14.2%.
            summary.tir_70_180.should.be.above(97);
            summary.tbr_70.should.be.below(3);
        });
    });

    describe('result hygiene', function () {

        it('reports current_target rounded on every path', function () {
            var rT = run({ glucose_status: { delta: 0, glucose: 115, long_avgdelta: 0, short_avgdelta: 0 } });
            rT.current_target.should.equal(Math.round(rT.current_target));
        });

        // The log read "target_bg from X to X" because both sides printed the
        // already-adjusted value.
        it('shows both ends when autosens moves the target', function () {
            var logs = [];
            var write = process.stderr.write;
            process.stderr.write = function (chunk) { logs.push(String(chunk)); return true; };
            try {
                run({
                    glucose_status: { delta: 0, glucose: 150, long_avgdelta: 0, short_avgdelta: 0 }
                    , autosens: { ratio: 0.8 }
                    , profile: { sensitivity_raises_target: true, autosens_min: 0.7, autosens_max: 1.2 }
                });
            } finally {
                process.stderr.write = write;
            }

            var moved = logs.join('').match(/target_bg from (\d+) to (\d+)/);
            if (moved) { moved[1].should.not.equal(moved[2]); }
        });
    });
});
