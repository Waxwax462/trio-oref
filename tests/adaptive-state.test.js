'use strict';

require('should');

var adaptiveState = require('../lib/adaptive-state');
var determine_basal = require('../lib/determine-basal/determine-basal');
var trioInputs = require('./fixtures/trio-inputs');

var NOW = new Date('2024-01-01T12:00:00Z');

function storedState(overrides) {
    return Object.assign({
        version: adaptiveState.SCHEMA_VERSION
        , updated_at: new Date(NOW.getTime() - 60 * 60 * 1000).toISOString()  // 1h old
        , sections: { sensitivity: { ratio: 1.2 } }
    }, overrides || {});
}

describe('FR-02 adaptive_state', function () {

    describe('load', function () {

        it('starts from a fresh state when nothing is stored', function () {
            var loaded = adaptiveState.load(undefined, NOW);
            loaded.reset.should.equal(true);
            loaded.reset_reason.should.equal('absent');
            adaptiveState.isEmpty(loaded).should.equal(true);
        });

        it('treats an empty object as the documented "start from scratch" input', function () {
            var loaded = adaptiveState.load({}, NOW);
            loaded.reset_reason.should.equal('empty');
            adaptiveState.isEmpty(loaded).should.equal(true);
        });

        it('keeps a recent, well-formed state', function () {
            var loaded = adaptiveState.load(storedState(), NOW);
            loaded.reset.should.equal(false);
            loaded.state.sensitivity.ratio.should.equal(1.2);
            adaptiveState.isEmpty(loaded).should.equal(false);
        });

        it('accepts the stored state as a JSON string', function () {
            var loaded = adaptiveState.load(JSON.stringify(storedState()), NOW);
            loaded.reset.should.equal(false);
            loaded.state.sensitivity.ratio.should.equal(1.2);
        });

        // Each of these is a way a real stored state goes bad; all of them must
        // degrade to today's behaviour rather than feed a dosing decision.
        var corruptions = {
            unparseable: 'not json at all'
            , not_an_object: JSON.stringify([1, 2, 3])
            , version_mismatch: storedState({ version: 99 })
            , bad_timestamp: storedState({ updated_at: 'never' })
            , missing_sections: storedState({ sections: undefined })
        };

        Object.keys(corruptions).forEach(function (reason) {
            it('resets on ' + reason.replace(/_/g, ' '), function () {
                var loaded = adaptiveState.load(corruptions[reason], NOW);
                loaded.reset.should.equal(true);
                loaded.reset_reason.should.equal(reason);
                adaptiveState.isEmpty(loaded).should.equal(true);
            });
        });

        it('expires a state older than the maximum age', function () {
            var old = storedState({
                updated_at: new Date(NOW.getTime() - 25 * 60 * 60 * 1000).toISOString()
            });
            adaptiveState.load(old, NOW).reset_reason.should.equal('stale');
        });

        it('keeps a state that is just inside the maximum age', function () {
            var fresh = storedState({
                updated_at: new Date(NOW.getTime() - 23 * 60 * 60 * 1000).toISOString()
            });
            adaptiveState.load(fresh, NOW).reset.should.equal(false);
        });

        // A phone that changed time zone or a state copied between devices: the
        // age cannot be known, so the state cannot be trusted.
        it('rejects a state stamped in the future', function () {
            var future = storedState({
                updated_at: new Date(NOW.getTime() + 60 * 60 * 1000).toISOString()
            });
            adaptiveState.load(future, NOW).reset_reason.should.equal('timestamp_in_future');
        });

        // The failure that matters most: NaN survives arithmetic silently and
        // surfaces as a NaN dose far from its cause.
        it('rejects a state containing a non-finite number', function () {
            var nan = storedState({ sections: { sensitivity: { ratio: NaN } } });
            adaptiveState.load(nan, NOW).reset_reason.should.equal('non_finite_value');
        });

        it('rejects a non-finite number nested in an array', function () {
            var nan = storedState({ sections: { glucose: { history: [1, 2, Infinity] } } });
            adaptiveState.load(nan, NOW).reset_reason.should.equal('non_finite_value');
        });

        it('drops sections this build does not know about', function () {
            var unknown = storedState({
                sections: { sensitivity: { ratio: 1.1 }, from_the_future: { x: 1 } }
            });
            var loaded = adaptiveState.load(unknown, NOW);
            loaded.reset.should.equal(false);
            loaded.state.sensitivity.ratio.should.equal(1.1);
            (loaded.state.from_the_future === undefined).should.equal(true);
        });

        it('does not mutate the stored object it was given', function () {
            var stored = storedState();
            var before = JSON.stringify(stored);
            adaptiveState.load(stored, NOW);
            JSON.stringify(stored).should.equal(before);
        });
    });

    describe('finalize', function () {

        it('stamps version and timestamp for storage', function () {
            var out = adaptiveState.finalize(adaptiveState.load({}, NOW), NOW);
            out.version.should.equal(adaptiveState.SCHEMA_VERSION);
            out.updated_at.should.equal(NOW.toISOString());
        });

        it('round-trips a state written by an estimator', function () {
            var loaded = adaptiveState.load({}, NOW);
            loaded.state.sensitivity.ratio = 1.3;

            var reloaded = adaptiveState.load(adaptiveState.finalize(loaded, NOW), NOW);
            reloaded.reset.should.equal(false);
            reloaded.state.sensitivity.ratio.should.equal(1.3);
        });

        // An estimator that divides by zero must not be able to poison storage.
        it('discards a state an estimator corrupted with a non-finite value', function () {
            var loaded = adaptiveState.load({}, NOW);
            loaded.state.sensitivity.ratio = 0 / 0;

            var out = adaptiveState.finalize(loaded, NOW);
            Object.keys(out.sections.sensitivity).length.should.equal(0);
        });

        it('produces output that survives JSON serialization unchanged', function () {
            var loaded = adaptiveState.load({}, NOW);
            loaded.state.meal.t0 = NOW.getTime();

            var out = adaptiveState.finalize(loaded, NOW);
            JSON.parse(JSON.stringify(out)).should.eql(out);
        });
    });

    /*
      FR-02's acceptance criterion: the container must not move a dose. These run
      the real determine_basal() rather than the module in isolation, because the
      claim is about the decision, not about the state object.
    */
    describe('acceptance: an empty state reproduces today\'s behaviour', function () {

        var determine = trioInputs.wrap(determine_basal);
        var tempBasalFunctions = require('../lib/basal-set-temp');

        var currenttemp = { duration: 0, rate: 0, temp: 'absolute' };
        var iob_data = { iob: 0, activity: 0, bolussnooze: 0 };
        var autosens = { ratio: 1.0 };
        var profile = {
            max_iob: 2.5, dia: 3, type: 'current', current_basal: 0.9
            , max_daily_basal: 1.3, max_basal: 3.5, max_bg: 120, min_bg: 110
            , sens: 40, carb_ratio: 10
        };
        var meal_data = {
            carbs: 50, nsCarbs: 50, bwCarbs: 0, journalCarbs: 0, mealCOB: 0
            , currentDeviation: 0, maxDeviation: 0, minDeviation: 0
            , slopeFromMaxDeviation: 0, slopeFromMinDeviation: 0
            , allDeviations: [0, 0, 0, 0, 0], bwFound: false
        };

        /*
          Several distinct branches of the decision cascade, so the claim covers
          more than one return path: a high temp, a zero temp, and an SMB cycle.
        */
        var cases = {
            'above target': { delta: 0, glucose: 115, long_avgdelta: 0.1, short_avgdelta: 0 }
            , 'low, zero temp': { delta: -5, glucose: 75, long_avgdelta: -5, short_avgdelta: -5 }
            , 'rising, SMB': { delta: 8, glucose: 160, long_avgdelta: 7, short_avgdelta: 8 }
        };

        function decision(glucose_status, opts) {
            return determine(glucose_status, currenttemp, iob_data, profile
                , autosens, meal_data, tempBasalFunctions, opts);
        }

        /*
          What counts as "the dosing decision" for this comparison.

          Dropped: deliverAt (wall-clock, differs between any two calls),
          adaptive_state (the feature under test), and the two FR-03 telemetry
          fields that report on the container itself. Those two *should* differ -
          a caller that passed a corrupt state is told so - and asserting they do
          not would be asserting the telemetry is broken.

          Everything else stays in, including decision.branch and limits_hit: if
          carrying a state ever sent a cycle down a different branch or tripped a
          different cap, that is precisely the regression this must catch.
        */
        function dosing(rT) {
            var copy = Object.assign({}, rT);
            delete copy.adaptive_state;
            delete copy.deliverAt;

            if (copy.decision && copy.decision.adaptation) {
                var adaptation = Object.assign({}, copy.decision.adaptation);
                delete adaptation.adaptive_state_reset;
                delete adaptation.adaptive_state_reset_reason;
                copy.decision = Object.assign({}, copy.decision, { adaptation: adaptation });
            }

            /*
              FR-06's detector only runs when a caller carries state, so its
              telemetry legitimately differs between the two callers. It is an
              observation rather than a dose, so excluding it leaves this
              acceptance claim intact.

              But deleting the section outright would also delete the evidence
              of the one thing that *would* break the claim - the detector
              raising the SMB cap - so that is asserted here rather than
              assumed away.
            */
            if (copy.decision && copy.decision.meal_detection) {
                copy.decision.meal_detection.should.not.have.property('cap_raised_to');
                copy.decision = Object.assign({}, copy.decision);
                delete copy.decision.meal_detection;
            }

            // FR-07, same reasoning as FR-06 above: the channel only runs for a
            // caller that carries state, and what would break this claim is the
            // channel *acting*, so that is asserted rather than deleted.
            if (copy.decision && copy.decision.activity) {
                copy.decision.activity.actionable.should.equal(false);
                copy.decision = Object.assign({}, copy.decision);
                delete copy.decision.activity;
            }
            return copy;
        }

        Object.keys(cases).forEach(function (name) {
            var glucose_status = cases[name];

            it('matches a caller that passes no state at all (' + name + ')', function () {
                var without = decision(glucose_status, { microBolusAllowed: true });
                var withEmpty = decision(glucose_status, { microBolusAllowed: true, adaptive_state: {} });
                dosing(withEmpty).should.eql(dosing(without));
            });

            it('matches when the stored state is corrupt (' + name + ')', function () {
                var without = decision(glucose_status, { microBolusAllowed: true });
                var withCorrupt = decision(glucose_status, {
                    microBolusAllowed: true, adaptive_state: '{"version":99}'
                });
                dosing(withCorrupt).should.eql(dosing(without));
            });
        });

        it('omits adaptive_state entirely for callers that predate the parameter', function () {
            decision(cases['above target'], {}).should.not.have.property('adaptive_state');
        });

        it('returns a storable state to callers that opt in', function () {
            var rT = decision(cases['above target'], { adaptive_state: {} });
            rT.should.have.property('adaptive_state');
            rT.adaptive_state.version.should.equal(adaptiveState.SCHEMA_VERSION);
            rT.adaptive_state.should.have.property('sections');
        });

        // The early bail-outs are the paths most likely to drop the state, and the
        // hardest to notice losing it in the field.
        it('carries the state through an early bail-out on stale CGM data', function () {
            var stale = { delta: 0, glucose: 115, long_avgdelta: 0, short_avgdelta: 0
                , date: new Date('2020-01-01T00:00:00Z').getTime() };
            var rT = decision(stale, { currentTime: new Date('2024-01-01T12:00:00Z'), adaptive_state: {} });
            rT.should.have.property('adaptive_state');
        });

        it('carries the state through a missing-profile bail-out', function () {
            var rT = determine(cases['above target'], currenttemp, iob_data, {}
                , autosens, meal_data, tempBasalFunctions, { adaptive_state: {} });
            rT.should.have.property('error');
            rT.should.have.property('adaptive_state');
        });
    });

    /*
      The acceptance criterion as FR-02 states it: identical metrics across every
      checked-in scenario, not just a single cycle. A single-cycle comparison would
      miss the case that actually matters - a state that validates on the way out
      but not on the way back in, which only shows up on cycle two and later.
    */
    describe('acceptance: whole-scenario replay is unchanged', function () {
        this.timeout(120000);

        var engine = require('../lib/replay/engine');
        var metricsLib = require('../lib/replay/metrics');
        var replay = require('../bin/oref0-replay');

        replay.allScenarios().forEach(function (scenario) {

            it('produces identical metrics with state carried (' + scenario.name + ')', function () {
                var baseline = metricsLib.summarize(engine.run(scenario).cycles);
                var carried = engine.run(scenario, { adaptiveState: true });

                metricsLib.summarize(carried.cycles).should.eql(baseline);
            });

            it('never resets the state after the first cycle (' + scenario.name + ')', function () {
                var result = engine.run(scenario, { adaptiveState: true });

                // Cycle 0 resets by design: it is handed `{}`. A reset at any later
                // minute means the state this build writes is one it cannot read
                // back, which would silently erase learning every single cycle.
                var lateResets = result.adaptive.resets.filter(function (r) { return r.minute > 0; });
                lateResets.should.have.length(0);
            });

            it('ends with a storable, re-loadable state (' + scenario.name + ')', function () {
                var result = engine.run(scenario, { adaptiveState: true });

                var final = result.adaptive.final_state;
                final.version.should.equal(adaptiveState.SCHEMA_VERSION);
                // Re-load it against the scenario's own end time, not wall clock.
                var reloaded = adaptiveState.load(final, new Date(final.updated_at));
                reloaded.reset.should.equal(false);
            });
        });
    });
});
