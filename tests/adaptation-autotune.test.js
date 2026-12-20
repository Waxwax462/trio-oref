'use strict';

require('should');

var adaptation = require('../lib/adaptation/autotune.js');
var engine = require('../lib/replay/engine');
var metricsLib = require('../lib/replay/metrics');
var replay = require('../bin/oref0-replay');

var DAY = 86400000;
var T0 = Date.UTC(2026, 0, 1);

function basalProfile(rate) {
    var out = [];
    for (var h = 0; h < 24; h++) {
        out.push({ start: (h < 10 ? '0' : '') + h + ':00:00', minutes: h * 60, rate: rate, i: h });
    }
    return out;
}

function profile(basal, isf, cr) {
    return {
        basalprofile: basalProfile(basal)
        , isfProfile: { sensitivities: [ { sensitivity: isf, offset: 0, x: 0 } ] }
        , carb_ratio: cr
    };
}

var USER = profile(1.0, 50, 10);

function evidence(over) {
    return Object.assign({
        basal_points: 200, isf_points: 100, cr_points: 20, cgm_coverage: 0.9
    }, over || {});
}

var NO_EVIDENCE = { basal_points: 0, isf_points: 0, cr_points: 0, cgm_coverage: 0.9 };

// Run `nights` consecutive nightly evaluations against the same learned profile.
function run(learned, nights, ev, startState, startDay) {
    var state = startState || null;
    var result = null;
    var day = startDay || 0;
    for (var n = 0; n < nights; n++) {
        result = adaptation.evaluate(learned, USER, state, {
            now: T0 + (day + n) * DAY, evidence: ev || evidence()
        });
        state = result.state;
    }
    return result;
}

describe('FR-08 adaptation/autotune corridor', function ( ) {

    describe('corridor', function ( ) {

        it('should never exceed the basal corridor however long it runs', function ( ) {
            var r = run(profile(2.0, 50, 10), 60);
            r.basal_factor.should.equal(1 + adaptation.CORRIDOR_BASAL);
            r.basal.clamped.should.equal(true);
        });

        it('should never fall below the basal corridor', function ( ) {
            var r = run(profile(0.1, 50, 10), 60);
            r.basal_factor.should.equal(1 - adaptation.CORRIDOR_BASAL);
        });

        it('should hold CR to a tighter corridor than basal', function ( ) {
            adaptation.CORRIDOR_CR.should.be.lessThan(adaptation.CORRIDOR_BASAL);
            var r = run(profile(2.0, 50, 40), 60);
            r.cr_factor.should.equal(1 + adaptation.CORRIDOR_CR);
            r.basal_factor.should.equal(1 + adaptation.CORRIDOR_BASAL);
        });

        it('should anchor the corridor on the user profile, not on yesterday', function ( ) {
            // 60 nights of a learned value far outside the corridor must not walk
            // the factor out of it by re-anchoring each night on the previous one.
            var r = run(profile(5.0, 50, 10), 60);
            r.basal_factor.should.be.lessThanOrEqual(1 + adaptation.CORRIDOR_BASAL);
        });

        it('should accept a caller-supplied corridor', function ( ) {
            var state = null, r = null;
            for (var n = 0; n < 60; n++) {
                r = adaptation.evaluate(profile(2.0, 50, 10), USER, state
                    , { now: T0 + n * DAY, evidence: evidence(), corridor_basal: 0.05 });
                state = r.state;
            }
            r.basal_factor.should.equal(1.05);
        });

    });

    describe('daily rate limit', function ( ) {

        it('should not cross the corridor on the first night', function ( ) {
            // The regression this exists for: with no previous factor an earlier
            // draft took the rate limit to mean "unlimited" and jumped straight to
            // the corridor edge on night one.
            var r = run(profile(1.4, 50, 10), 1);
            r.basal_factor.should.equal(1 + adaptation.MAX_DAILY_CHANGE);
            r.basal.rate_limited.should.equal(true);
        });

        it('should take one step per night toward the corridor edge', function ( ) {
            var seen = [];
            var state = null;
            for (var n = 0; n < 4; n++) {
                var r = adaptation.evaluate(profile(1.4, 50, 10), USER, state
                    , { now: T0 + n * DAY, evidence: evidence() });
                seen.push(r.basal_factor);
                state = r.state;
            }
            seen.should.eql([1.05, 1.1, 1.15, 1.2]);
        });

        it('should not let two runs in one day buy two steps', function ( ) {
            var first = adaptation.evaluate(profile(1.4, 50, 10), USER, null
                , { now: T0, evidence: evidence() });
            var second = adaptation.evaluate(profile(1.4, 50, 10), USER, first.state
                , { now: T0, evidence: evidence() });
            second.basal_factor.should.equal(first.basal_factor);
        });

        it('should cap how much a long gap can bank into one step', function ( ) {
            var first = adaptation.evaluate(profile(2.0, 50, 10), USER, null
                , { now: T0, evidence: evidence() });
            var later = adaptation.evaluate(profile(2.0, 50, 10), USER, first.state
                , { now: T0 + 400 * DAY, evidence: evidence() });
            // 400 days of budget must not become 400 * MAX_DAILY_CHANGE.
            var maxStep = adaptation.MAX_DAILY_CHANGE * adaptation.MAX_BANKED_DAYS;
            (later.basal_factor - first.basal_factor).should.be.lessThanOrEqual(maxStep + 1e-9);
        });

    });

    describe('evidence gating', function ( ) {

        it('should not tune at all without enough data points', function ( ) {
            var r = run(profile(1.4, 50, 10), 5, NO_EVIDENCE);
            r.basal_factor.should.equal(1);
            r.actionable.should.equal(false);
            r.basal.reason.should.equal('insufficient_data');
        });

        it('should gate each quantity independently', function ( ) {
            // Plenty of basal evidence, no meals at all: basal tunes, CR does not.
            var r = run(profile(1.4, 50, 4), 10, evidence({ cr_points: 0 }));
            r.basal_factor.should.be.greaterThan(1);
            r.cr_factor.should.equal(1);
            r.cr.reason.should.equal('insufficient_data');
        });

        it('should refuse to tune on poor CGM coverage however many points there are', function ( ) {
            var r = run(profile(1.4, 50, 10), 10, evidence({ cgm_coverage: 0.4 }));
            r.basal_factor.should.equal(1);
            r.basal.reason.should.equal('low_cgm_coverage');
        });

        it('should report a confidence that rises with evidence', function ( ) {
            var thin = run(profile(1.1, 50, 10), 1, evidence({ basal_points: 60 }));
            var thick = run(profile(1.1, 50, 10), 1, evidence({ basal_points: 600 }));
            thick.basal.confidence.should.be.greaterThan(thin.basal.confidence);
        });

    });

    describe('evidence drought', function ( ) {

        function established() {
            return run(profile(1.4, 50, 10), 6).state;
        }

        it('should hold a learned factor through a short drought', function ( ) {
            var state = established();
            var r = adaptation.evaluate(profile(1.4, 50, 10), USER, state
                , { now: T0 + (5 + adaptation.HOLD_DAYS) * DAY, evidence: NO_EVIDENCE });
            r.basal_factor.should.equal(1.2);
            r.basal.decaying.should.equal(false);
        });

        it('should decay toward the user profile after a long drought', function ( ) {
            var state = established();
            var factor = null;
            for (var k = 1; k <= 30; k++) {
                var r = adaptation.evaluate(profile(1.4, 50, 10), USER, state
                    , { now: T0 + (5 + k) * DAY, evidence: NO_EVIDENCE });
                state = r.state;
                factor = r.basal_factor;
            }
            factor.should.be.lessThan(1.02);
            factor.should.be.greaterThanOrEqual(1);
        });

        it('should decay at the stated half-life regardless of run spacing', function ( ) {
            // A half-life that depends on how often the job happens to run is not a
            // half-life. An earlier draft decayed the already-decayed value over the
            // whole drought length, which compounded and ran far ahead of the curve.
            function droughtTo(stepDays, totalDays) {
                var state = established();
                var factor = null;
                for (var k = stepDays; k <= totalDays; k += stepDays) {
                    var r = adaptation.evaluate(profile(1.4, 50, 10), USER, state
                        , { now: T0 + (5 + k) * DAY, evidence: NO_EVIDENCE });
                    state = r.state;
                    factor = r.basal_factor;
                }
                return factor;
            }
            var daily = droughtTo(1, 21);
            var weekly = droughtTo(7, 21);
            Math.abs(daily - weekly).should.be.lessThan(0.001);

            // and it should match the analytic curve, not merely be self-consistent
            var past = 21 - adaptation.HOLD_DAYS;
            var exact = 1 + 0.2 * Math.pow(0.5, past / adaptation.DECAY_HALF_LIFE_DAYS);
            Math.abs(daily - exact).should.be.lessThan(0.001);
        });

        it('should run a per-quantity drought clock', function ( ) {
            // Basal keeps its evidence, CR loses it. Only CR may decay.
            // A learned CR of 4 against a user CR of 10 is a ratio of 0.4, so this
            // factor sits at the corridor's LOWER edge; decaying toward the user
            // profile therefore moves it up, not down.
            var state = run(profile(1.4, 50, 4), 10).state;
            var before = state.cr_factor;
            before.should.equal(1 - adaptation.CORRIDOR_CR);
            for (var k = 1; k <= 20; k++) {
                var r = adaptation.evaluate(profile(1.4, 50, 4), USER, state
                    , { now: T0 + (9 + k) * DAY, evidence: evidence({ cr_points: 0 }) });
                state = r.state;
            }
            state.cr_factor.should.be.greaterThan(before);
            state.cr_factor.should.be.lessThanOrEqual(1);
            // basal kept its evidence throughout, so it must not have moved at all
            state.basal_factor.should.equal(1 + adaptation.CORRIDOR_BASAL);
        });

    });

    describe('untrustworthy inputs', function ( ) {

        it('should decline without a clock', function ( ) {
            var r = adaptation.evaluate(profile(1.4, 50, 10), USER, null, { evidence: evidence() });
            r.actionable.should.equal(false);
            r.reason.should.equal('no_clock');
            r.basal_factor.should.equal(1);
        });

        it('should decline without a learned profile', function ( ) {
            adaptation.evaluate(null, USER, null, { now: T0 }).reason.should.equal('no_learned_profile');
        });

        it('should decline without a user profile', function ( ) {
            adaptation.evaluate(profile(1.4, 50, 10), null, null, { now: T0 })
                .reason.should.equal('no_user_profile');
        });

        it('should ignore a state stamped in the future', function ( ) {
            var future = { updated_at: T0 + 10 * DAY, basal_factor: 1.2, isf_factor: 1, cr_factor: 1 };
            var r = adaptation.evaluate(profile(1.4, 50, 10), USER, future
                , { now: T0, evidence: evidence() });
            // History dropped, so this is a first run again: one step off 1.0.
            r.basal_factor.should.equal(1 + adaptation.MAX_DAILY_CHANGE);
        });

        it('should ignore a state older than the hard age limit', function ( ) {
            var ancient = { updated_at: T0, basal_factor: 1.2, isf_factor: 1, cr_factor: 1 };
            var r = adaptation.evaluate(profile(1.4, 50, 10), USER, ancient
                , { now: T0 + (adaptation.MAX_STATE_AGE_DAYS + 1) * DAY, evidence: evidence() });
            r.basal_factor.should.equal(1 + adaptation.MAX_DAILY_CHANGE);
        });

        it('should not produce a factor from a zero or absent reference value', function ( ) {
            var zeroUser = profile(1.0, 50, 0);
            var r = adaptation.evaluate(profile(1.0, 50, 10), zeroUser, null
                , { now: T0, evidence: evidence() });
            // learned / 0 would be Infinity, which survives a naive Math.min clamp.
            r.cr_factor.should.equal(1);
            r.cr.reason.should.equal('no_learned_value');
        });

        it('should reject a basal profile containing a non-finite rate', function ( ) {
            var broken = profile(1.4, 50, 10);
            broken.basalprofile[5].rate = NaN;
            var r = adaptation.evaluate(broken, USER, null, { now: T0, evidence: evidence() });
            r.basal_factor.should.equal(1);
            r.basal.reason.should.equal('no_learned_value');
        });

        it('should produce only finite factors for every input it accepts', function ( ) {
            var r = run(profile(1.4, 50, 10), 10);
            [r.basal_factor, r.isf_factor, r.cr_factor, r.confidence].forEach(function (v) {
                v.should.be.a.Number();
                isFinite(v).should.equal(true);
            });
        });

    });

    describe('weighted basal average', function ( ) {

        it('should weight each basal entry by the time it is in force', function ( ) {
            // Four entries covering 02:00-05:00 must not outvote one covering 21 hours.
            var lopsided = {
                basalprofile: [
                    { start: '00:00:00', minutes: 0, rate: 1.0 }
                    , { start: '02:00:00', minutes: 120, rate: 3.0 }
                    , { start: '03:00:00', minutes: 180, rate: 3.0 }
                    , { start: '04:00:00', minutes: 240, rate: 3.0 }
                    , { start: '05:00:00', minutes: 300, rate: 1.0 }
                ]
            };
            var average = adaptation._internal.averageBasal(lopsided.basalprofile);
            // 21 h at 1.0 plus 3 h at 3.0 = 30/24 = 1.25, not the unweighted mean of 2.2
            average.should.be.approximately(1.25, 0.001);
        });

        it('should be order-independent', function ( ) {
            var ordered = adaptation._internal.averageBasal(basalProfile(1.3));
            var shuffled = basalProfile(1.3).slice().reverse();
            adaptation._internal.averageBasal(shuffled).should.be.approximately(ordered, 1e-9);
        });

    });

    describe('stored state', function ( ) {

        it('should contain no null values, which adaptive-state would reject', function ( ) {
            var r = run(profile(1.4, 50, 10), 1, NO_EVIDENCE);
            Object.keys(r.state).forEach(function (key) {
                (r.state[key] === null).should.equal(false);
            });
        });

        it('should round-trip through JSON unchanged', function ( ) {
            var r = run(profile(1.4, 50, 10), 3);
            var reloaded = JSON.parse(JSON.stringify(r.state));
            var a = adaptation.evaluate(profile(1.4, 50, 10), USER, r.state
                , { now: T0 + 3 * DAY, evidence: evidence() });
            var b = adaptation.evaluate(profile(1.4, 50, 10), USER, reloaded
                , { now: T0 + 3 * DAY, evidence: evidence() });
            b.basal_factor.should.equal(a.basal_factor);
            b.state.should.eql(a.state);
        });

        it('should be a pure function of its inputs', function ( ) {
            var state = run(profile(1.4, 50, 10), 3).state;
            var frozen = JSON.parse(JSON.stringify(state));
            adaptation.evaluate(profile(1.4, 50, 10), USER, state
                , { now: T0 + 3 * DAY, evidence: evidence() });
            // evaluate() must not mutate the state it was handed
            state.should.eql(frozen);
        });

    });

});

describe('FR-08 determine-basal integration', function ( ) {
    this.timeout(600000);

    function storedState(over) {
        return {
            autotune: Object.assign({
                updated_at: Date.UTC(2024, 0, 1)
                , basal_factor: 1.2, isf_factor: 1, cr_factor: 1
                , basal_confidence: 0.8, isf_confidence: 0.8, cr_confidence: 0.8
            }, over || {})
        };
    }

    function variant(name, profileExtra, seed, opts) {
        var s = JSON.parse(JSON.stringify(replay.loadScenario(name)));
        s.profile = Object.assign({}, s.profile || {}, profileExtra || {});
        if (opts && opts.dynISF) {
            s.preferences = Object.assign({}, s.preferences || {}, { useNewFormula: true });
            s.custom_variables = Object.assign({}, s.custom_variables || {}
                , { weightedAverage: 40, currentTDD: 40 });
            s.profile = Object.assign({}, s.profile, { weightPercentage: 0.65, adjustmentFactor: 0.8 });
        }
        return engine.run(s, { adaptiveState: true, adaptiveSeed: seed });
    }

    function telemetryOf(cycle) {
        return cycle.decision && cycle.decision.adaptation && cycle.decision.adaptation.autotune;
    }

    function actionableCycles(result) {
        return result.cycles.filter(function (c) {
            var a = telemetryOf(c);
            return a && a.actionable;
        });
    }

    it('should record its telemetry on every cycle', function ( ) {
        /*
          determine_basal reassigns rT wholesale partway through, so anything
          recorded before that line is discarded while the dose it describes still
          changes. FR-07 lost its entire telemetry channel to this and reported
          zero actionable cycles while moving the trough by 12 mg/dL.
        */
        var r = variant('baseline-steady', { enableAutotuneAdaptation: true }, storedState());
        var withTelemetry = r.cycles.filter(telemetryOf);
        withTelemetry.length.should.equal(r.cycles.length);
        actionableCycles(r).length.should.be.above(0);
    });

    it('should do nothing without the enable preference', function ( ) {
        var r = variant('baseline-steady', { }, storedState());
        actionableCycles(r).length.should.equal(0);
        r.cycles.forEach(function (c) {
            telemetryOf(c).basal_factor.should.equal(1);
        });
    });

    it('should do nothing without a stored adaptation', function ( ) {
        var r = variant('baseline-steady', { enableAutotuneAdaptation: true }, undefined);
        actionableCycles(r).length.should.equal(0);
    });

    it('should apply the basal factor to the rate the decision uses', function ( ) {
        var off = variant('baseline-steady', { }, storedState());
        var on = variant('baseline-steady', { enableAutotuneAdaptation: true }, storedState());
        var before = off.cycles[10].decision.inputs.current_basal;
        var after = on.cycles[10].decision.inputs.current_basal;
        after.should.be.approximately(before * 1.2, 0.001);
    });

    it('should re-clamp a stored factor that is outside the corridor', function ( ) {
        // The stored state has survived a crash, a backup or a hand edit, and the
        // clamp that produced it ran against a profile the user may have changed.
        var r = variant('baseline-steady', { enableAutotuneAdaptation: true }
            , storedState({ basal_factor: 3.0 }));
        var t = telemetryOf(r.cycles[10]);
        t.basal_factor.should.equal(1 + adaptation.CORRIDOR_BASAL);
        t.corridor_reclamped.should.equal(true);
    });

    it('should fall back to the user profile on a corrupt stored factor', function ( ) {
        var r = variant('baseline-steady', { enableAutotuneAdaptation: true }
            , storedState({ basal_factor: 0 }));
        // A zero factor would otherwise zero the basal rate outright.
        telemetryOf(r.cycles[10]).basal_factor.should.equal(1);
    });

    describe('interaction with dynamic ISF', function ( ) {

        /*
          FR-08 asks for this interaction to be tested explicitly, and the test
          found a real defect rather than confirming the design.

          dynISF computes its ratio from profile.sens and then derives ISF back out
          as `sens = sensitivity / sensitivityRatio`. Scaling profile.sens scales
          both sides and cancels exactly, so the ISF factor had no effect on ISF at
          all -- while still moving sensitivityRatio, which drives the basal
          adjustment. An ISF adaptation silently became a basal one. It is now
          withheld in dynISF mode, and the telemetry says so.
        */

        it('should not move the sensitivity ratio in dynISF mode', function ( ) {
            /*
              basal_factor is pinned to 1 here so that ISF is the only thing that
              differs. dynISF derives its ratio from BG, and a raised basal changes
              the glucose trajectory, so leaving the default 1.2 in place makes the
              two runs diverge for a legitimate reason and the ratio difference
              would be attributed to the ISF factor rather than to the basal one.
            */
            var off = variant('baseline-steady', { }
                , storedState({ isf_factor: 1, basal_factor: 1 }), { dynISF: true });
            var on = variant('baseline-steady', { enableAutotuneAdaptation: true }
                , storedState({ isf_factor: 0.85, basal_factor: 1 }), { dynISF: true });
            var a = off.cycles[40].decision.adaptation;
            var b = on.cycles[40].decision.adaptation;
            b.sensitivityRatio.should.be.approximately(a.sensitivityRatio, 1e-9);
            b.sens.should.equal(a.sens);
        });

        it('should report the ISF factor it withheld', function ( ) {
            var r = variant('baseline-steady', { enableAutotuneAdaptation: true }
                , storedState({ isf_factor: 0.85 }), { dynISF: true });
            var t = telemetryOf(r.cycles[40]);
            t.isf_factor.should.equal(1);
            t.isf_factor_withheld.should.equal(true);
            t.isf_factor_stored.should.equal(0.85);
        });

        it('should still apply the ISF factor when dynISF is off', function ( ) {
            var off = variant('baseline-steady', { }, storedState({ isf_factor: 1 }));
            var on = variant('baseline-steady', { enableAutotuneAdaptation: true }
                , storedState({ isf_factor: 0.85 }));
            var a = off.cycles[40].decision.adaptation;
            var b = on.cycles[40].decision.adaptation;
            b.sens.should.be.approximately(a.sens * 0.85, 0.06);
            (telemetryOf(on.cycles[40]).isf_factor_withheld === undefined).should.equal(true);
        });

        it('should still apply the basal factor in dynISF mode', function ( ) {
            // Only ISF is self-referential; basal is not, so it must survive.
            var off = variant('baseline-steady', { }, storedState({ basal_factor: 1 }), { dynISF: true });
            var on = variant('baseline-steady', { enableAutotuneAdaptation: true }
                , storedState({ basal_factor: 1.2 }), { dynISF: true });
            on.cycles[10].decision.inputs.current_basal.should.be.approximately(
                off.cycles[10].decision.inputs.current_basal * 1.2, 0.001);
        });

    });

    describe('acceptance: an adaptation must not change a disabled loop', function ( ) {

        var SCENARIOS = ['baseline-steady', 'meal-announced', 'meal-unannounced'
            , 'dawn-phenomenon', 'sensor-noise', 'exercise-no-temptarget'];

        SCENARIOS.forEach(function (name) {
            it('leaves ' + name + ' metrically identical with the feature off', function ( ) {
                var off = variant(name, { }, undefined);
                var seeded = variant(name, { }, storedState());
                metricsLib.summarize(seeded.cycles).should.eql(metricsLib.summarize(off.cycles));
            });
        });

    });

});

describe('FR-08 per-hour basal factors', function ( ) {

    /*
      A single average factor was measured and found useless on the case autotune
      exists for. dawn-phenomenon needs more basal for four of ten hours; a
      whole-profile factor moved mean BG by 1 mg/dL, non-monotonically, and left
      insulin unchanged (115.7 / 114.7 / 114.8 at x1.0 / x1.1 / x1.2). Raising the
      whole profile adds insulin to the hours that did not need it, and the loop
      suspends it straight back out.
    */

    function schedule(rates) {
        var out = [];
        for (var h = 0; h < 24; h++) {
            out.push({ start: (h < 10 ? '0' : '') + h + ':00:00', minutes: h * 60
                , rate: rates[h], i: h });
        }
        return out;
    }

    function flat(rate) {
        var out = [];
        for (var h = 0; h < 24; h++) { out.push(rate); }
        return out;
    }

    function hourlyProfile(rates) {
        return {
            basalprofile: schedule(rates)
            , isfProfile: { sensitivities: [ { sensitivity: 50, offset: 0, x: 0 } ] }
            , carb_ratio: 10
        };
    }

    var USER_HOURLY = hourlyProfile(flat(1.0));

    function nights(learnedRates, count, evidenceOver) {
        var state = null, result = null;
        for (var n = 0; n < count; n++) {
            result = adaptation.evaluate(hourlyProfile(learnedRates), USER_HOURLY, state, {
                now: T0 + n * DAY
                , evidence: Object.assign({ basal_points: 200, isf_points: 100
                    , cr_points: 20, cgm_coverage: 0.9 }, evidenceOver || {})
            });
            state = result.state;
        }
        return result;
    }

    it('should raise only the hours the body needs raised', function ( ) {
        var learned = flat(1.0);
        [3, 4, 5, 6].forEach(function (h) { learned[h] = 1.4; });
        var r = nights(learned, 6);

        r.basal_factors.length.should.equal(24);
        [3, 4, 5, 6].forEach(function (h) {
            r.basal_factors[h].should.equal(1 + adaptation.CORRIDOR_BASAL);
        });
        [0, 1, 2, 7, 12, 23].forEach(function (h) {
            r.basal_factors[h].should.equal(1);
        });
    });

    it('should rate-limit each hour independently', function ( ) {
        var learned = flat(1.0);
        learned[3] = 1.4;
        var r = nights(learned, 1);
        r.basal_factors[3].should.equal(1 + adaptation.MAX_DAILY_CHANGE);
        r.basal_factors[4].should.equal(1);
    });

    it('should not adopt an hour autotune had to interpolate', function ( ) {
        var learned = flat(1.0);
        learned[3] = 1.4;
        var profile = hourlyProfile(learned);
        // autotune marks an hour it filled from its neighbours.
        profile.basalprofile[3].untuned = adaptation.MAX_UNTUNED_RUNS;

        var r = adaptation.evaluate(profile, USER_HOURLY, null, {
            now: T0
            , evidence: { basal_points: 200, isf_points: 100, cr_points: 20, cgm_coverage: 0.9 }
        });
        r.basal_factors[3].should.equal(1);
        r.basal_hourly[3].reason.should.equal('hour_interpolated');
    });

    it('should still adopt an hour interpolated only once', function ( ) {
        var learned = flat(1.0);
        learned[3] = 1.4;
        var profile = hourlyProfile(learned);
        profile.basalprofile[3].untuned = 1;
        var r = adaptation.evaluate(profile, USER_HOURLY, null, {
            now: T0
            , evidence: { basal_points: 200, isf_points: 100, cr_points: 20, cgm_coverage: 0.9 }
        });
        r.basal_factors[3].should.be.above(1);
    });

    describe('applyStored hour selection', function ( ) {

        function stateWith(hours) {
            var arr = flat(1);
            Object.keys(hours).forEach(function (h) { arr[Number(h)] = hours[h]; });
            return { basal_factors: arr, basal_factor: 1, isf_factor: 1, cr_factor: 1
                , basal_confidence: 0.8, isf_confidence: 0.8, cr_confidence: 0.8 };
        }

        it('should pick the factor for the hour it is given', function ( ) {
            var state = stateWith({ 3: 1.2, 4: 1.2 });
            adaptation.applyStored(state, { hour: 3 }).basal_factor.should.equal(1.2);
            adaptation.applyStored(state, { hour: 2 }).basal_factor.should.equal(1);
            adaptation.applyStored(state, { hour: 4 }).basal_hour.should.equal(4);
        });

        it('should re-clamp an out-of-corridor hour', function ( ) {
            var out = adaptation.applyStored(stateWith({ 3: 5.0 }), { hour: 3 });
            out.basal_factor.should.equal(1 + adaptation.CORRIDOR_BASAL);
            out.clamped.should.equal(true);
        });

        it('should fall back to the scalar when the array is unusable', function ( ) {
            var state = stateWith({ 3: 1.2 });
            state.basal_factors = [1, 2, 3];          // wrong length
            state.basal_factor = 1.1;
            adaptation.applyStored(state, { hour: 3 }).basal_factor.should.equal(1.1);
        });

        it('should fall back to the scalar for a corrupt hour entry', function ( ) {
            var state = stateWith({ 3: 1.2 });
            state.basal_factors[3] = NaN;
            state.basal_factor = 1.1;
            adaptation.applyStored(state, { hour: 3 }).basal_factor.should.equal(1.1);
        });

        it('should fall back to the scalar with no hour supplied', function ( ) {
            // A caller that predates per-hour factors still gets the old behaviour.
            var state = stateWith({ 3: 1.2 });
            state.basal_factor = 1.1;
            adaptation.applyStored(state).basal_factor.should.equal(1.1);
        });

        it('should ignore an hour outside 0..23', function ( ) {
            var state = stateWith({ 3: 1.2 });
            state.basal_factor = 1.1;
            adaptation.applyStored(state, { hour: 24 }).basal_factor.should.equal(1.1);
            adaptation.applyStored(state, { hour: -1 }).basal_factor.should.equal(1.1);
        });

    });

    describe('hourlyRates', function ( ) {

        it('should expand a sparse schedule across all 24 hours', function ( ) {
            var sparse = [
                { minutes: 0, rate: 0.8 }
                , { minutes: 180, rate: 1.4 }
                , { minutes: 420, rate: 0.9 }
            ];
            var hours = adaptation._internal.hourlyRates(sparse);
            hours.length.should.equal(24);
            hours[0].rate.should.equal(0.8);
            hours[2].rate.should.equal(0.8);
            hours[3].rate.should.equal(1.4);
            hours[6].rate.should.equal(1.4);
            hours[7].rate.should.equal(0.9);
            hours[23].rate.should.equal(0.9);
        });

        it('should reject a schedule containing a non-positive rate', function ( ) {
            (adaptation._internal.hourlyRates([{ minutes: 0, rate: 0 }]) === null).should.equal(true);
            (adaptation._internal.hourlyRates([{ minutes: 0, rate: NaN }]) === null).should.equal(true);
        });

        it('should be order-independent', function ( ) {
            var ordered = adaptation._internal.hourlyRates([
                { minutes: 0, rate: 0.8 }, { minutes: 180, rate: 1.4 }]);
            var reversed = adaptation._internal.hourlyRates([
                { minutes: 180, rate: 1.4 }, { minutes: 0, rate: 0.8 }]);
            reversed.should.eql(ordered);
        });

    });

});
