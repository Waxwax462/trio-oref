'use strict';

require('should');

var decision = require('../lib/determine-basal/decision');
var determine_basal = require('../lib/determine-basal/determine-basal');
var tempBasalFunctions = require('../lib/basal-set-temp');
var trioInputs = require('./fixtures/trio-inputs');
var engine = require('../lib/replay/engine');
var replay = require('../bin/oref0-replay');

var determine = trioInputs.wrap(determine_basal);

var BASE = {
    currenttemp: { duration: 0, rate: 0, temp: 'absolute' }
    , iob_data: { iob: 0, activity: 0, bolussnooze: 0 }
    , autosens: { ratio: 1.0 }
    , profile: {
        max_iob: 2.5, dia: 3, type: 'current', current_basal: 0.9
        , max_daily_basal: 1.3, max_basal: 3.5, max_bg: 120, min_bg: 110
        , sens: 40, carb_ratio: 10
    }
    , meal_data: {
        carbs: 0, nsCarbs: 0, bwCarbs: 0, journalCarbs: 0, mealCOB: 0
        , currentDeviation: 0, maxDeviation: 0, minDeviation: 0
        , slopeFromMaxDeviation: 0, slopeFromMinDeviation: 0
        , allDeviations: [0, 0, 0, 0, 0], bwFound: false
    }
};

function run(over) {
    over = over || {};
    return determine(
        over.glucose_status || { delta: 0, glucose: 115, long_avgdelta: 0.1, short_avgdelta: 0 }
        , over.currenttemp || BASE.currenttemp
        , 'iob_data' in over ? over.iob_data : BASE.iob_data
        , 'profile' in over ? over.profile : BASE.profile
        , over.autosens || BASE.autosens
        , over.meal_data || BASE.meal_data
        , tempBasalFunctions
        , over.opts || {}
    );
}

describe('FR-03 structured telemetry', function () {

    describe('decision module', function () {

        it('rejects a branch id that is not in the inventory', function () {
            (function () { decision.tag({}, 'not.a.real.branch'); }).should.throw(/unknown decision branch/);
        });

        it('returns the same object it was handed, so a return site stays one expression', function () {
            var rT = { rate: 1 };
            decision.tag(rT, 'high.set_rate').should.equal(rT);
        });

        it('has no duplicate branch ids', function () {
            var seen = {};
            var dupes = decision.BRANCHES.filter(function (id) {
                if (seen[id]) { return true; }
                seen[id] = true;
                return false;
            });
            dupes.should.have.length(0);
        });

        it('records limits in arrival order without repeats', function () {
            var rT = {};
            decision.limit(rT, 'max_iob');
            decision.limit(rT, 'maxSafeBasal');
            decision.limit(rT, 'max_iob');
            rT.decision.limits_hit.should.eql(['max_iob', 'maxSafeBasal']);
        });

        // A NaN reaching a mean or a percentile destroys a whole report, and the
        // cascade produces NaN in more places than it should (see FR-04).
        it('drops non-finite values rather than publishing them', function () {
            var rT = {};
            decision.record(rT, 'inputs', { good: 1, bad: NaN, worse: Infinity, missing: undefined });
            rT.decision.inputs.should.eql({ good: 1 });
        });

        it('merges a section across several calls', function () {
            var rT = {};
            decision.record(rT, 'inputs', { a: 1 });
            decision.record(rT, 'inputs', { b: 2 });
            rT.decision.inputs.should.eql({ a: 1, b: 2 });
        });
    });

    describe('determine_basal tagging', function () {

        it('tags every result with a known branch', function () {
            var rT = run();
            rT.decision.branch.should.be.a.String();
            decision.BRANCHES.indexOf(rT.decision.branch).should.not.equal(-1);
        });

        it('leaves the reason string untouched for existing consumers', function () {
            var rT = run();
            rT.reason.should.be.a.String();
            rT.reason.length.should.be.above(0);
        });

        /*
          The branch ids these inputs must produce. Pinning the id to the situation
          is the point of FR-03: if a refactor sends one of these cases down a
          different path, that is a behaviour change and should fail here rather
          than quietly re-label a line in every future report.
        */
        var situations = {
            'error.no_basal_rate': { profile: {} }
            , 'error.iob_undefined': { iob_data: undefined }
            , 'high.no_temp_set': { glucose_status: { delta: 8, glucose: 160, long_avgdelta: 7, short_avgdelta: 8 } }
            /*
              Reaching the low-glucose-suspend branch needs threshold_setting in the
              profile. Without it `threshold` evaluates to NaN - Math.max() over an
              undefined setting - so every `bg < threshold` comparison is false and
              LGS can never fire. That is one of the FR-04 defects; this case pins
              the branch id and documents the precondition until it is fixed.
            */
            , 'lgs.pred_low_zero_temp': {
                glucose_status: { delta: -8, glucose: 70, long_avgdelta: -8, short_avgdelta: -8 }
                , iob_data: { iob: 1.5, activity: 0.02, bolussnooze: 0 }
                , profile: Object.assign({}, BASE.profile, { threshold_setting: 70 })
            }
            /*
              max_iob is checked only after eventualBG has been found to be at or
              above target, so this needs a BG high enough that 5U of IOB still
              leaves eventualBG above it - at 200 the same IOB predicts a low and
              the cascade returns on a low branch first.
            */
            , 'maxiob.set_basal': {
                glucose_status: { delta: 2, glucose: 400, long_avgdelta: 2, short_avgdelta: 2 }
                , iob_data: { iob: 5, activity: 0, bolussnooze: 0 }
            }
        };

        Object.keys(situations).forEach(function (branch) {
            it('reports ' + branch, function () {
                run(situations[branch]).decision.branch.should.equal(branch);
            });
        });

        it('records the inputs the branch actually turned on', function () {
            var rT = run({ glucose_status: { delta: 8, glucose: 160, long_avgdelta: 7, short_avgdelta: 8 } });
            rT.decision.inputs.bg.should.equal(160);
            rT.decision.inputs.delta.should.equal(8);
            rT.decision.inputs.iob.should.equal(0);
        });

        it('records the prediction minima the branch compared', function () {
            var rT = run({ glucose_status: { delta: 8, glucose: 160, long_avgdelta: 7, short_avgdelta: 8 } });
            rT.decision.predictions.should.have.property('eventualBG');
            rT.decision.predictions.should.have.property('minPredBG');
            rT.decision.predictions.should.have.property('minGuardBG');
        });

        it('records the sensitivity in force this cycle', function () {
            var rT = run();
            rT.decision.adaptation.sensitivityRatio.should.equal(1);
            rT.decision.adaptation.sens.should.equal(40);
        });

        // The early bail-outs run before any curve is evaluated. Reporting zeros
        // there would be inventing data that was never computed.
        it('carries only a branch id on paths that return before the predictions', function () {
            var rT = run({ profile: {} });
            rT.decision.branch.should.equal('error.no_basal_rate');
            rT.decision.should.not.have.property('predictions');
        });

        it('names the cap that bound a high temp', function () {
            var rT = run({
                glucose_status: { delta: 15, glucose: 350, long_avgdelta: 15, short_avgdelta: 15 }
                , profile: Object.assign({}, BASE.profile, { max_basal: 1.0 })
            });
            // maxSafeBasal = min(max_basal, 3*max_daily_basal, 4*current_basal) = 1.0
            (rT.decision.limits_hit || []).should.containEql('maxSafeBasal');
        });

        it('records what setTempBasal did with the rate', function () {
            var rT = run({ glucose_status: { delta: 8, glucose: 160, long_avgdelta: 7, short_avgdelta: 8 } });
            rT.decision.temp_outcome.should.equal('set');
        });

        it('distinguishes a neutral temp from a rate that was actually requested', function () {
            var rT = run({
                glucose_status: { delta: 0, glucose: 110, long_avgdelta: 0, short_avgdelta: 0 }
                , currenttemp: { duration: 0, rate: 0, temp: 'absolute' }
            });
            ['set', 'neutral', 'no_temp_required', 'nothing_to_do', 'cancelled_neutral']
                .indexOf(rT.decision.temp_outcome).should.not.equal(-1);
        });
    });

    /*
      FR-03's acceptance criterion is that the replay report can produce a branch
      histogram, which only works if every cycle is attributable.
    */
    describe('acceptance: replay can attribute every cycle', function () {
        this.timeout(120000);

        replay.allScenarios().forEach(function (scenario) {

            it('tags every cycle with a known branch (' + scenario.name + ')', function () {
                var result = engine.run(scenario);

                var untagged = result.cycles.filter(function (c) { return !c.branch; });
                untagged.should.have.length(0);

                var unknown = result.cycles.filter(function (c) {
                    return decision.BRANCHES.indexOf(c.branch) === -1;
                });
                unknown.should.have.length(0);
            });
        });

        it('exercises several distinct branches across the scenario set', function () {
            var seen = {};
            replay.allScenarios().forEach(function (scenario) {
                engine.run(scenario).cycles.forEach(function (c) {
                    if (c.branch) { seen[c.branch] = true; }
                });
            });
            // A histogram is only worth reading if the scenarios actually spread
            // across the cascade rather than all landing on one branch.
            Object.keys(seen).length.should.be.above(3);
        });
    });
});
