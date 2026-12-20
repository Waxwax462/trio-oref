'use strict';

/*
  FR-07 - activity and context channel.

  The central claim being tested is not "it detects exercise" but "it can only
  ever withhold insulin". That property is what makes a false positive cost a
  high BG instead of a hypo, and it is asserted directly rather than inferred
  from the scenarios.

  The other test worth pointing at is the telemetry one in the integration
  block. rT is reassigned wholesale partway through determine_basal, so a
  section recorded before that point vanishes while the dose it describes still
  changes - the feature works and the telemetry is empty, which is the most
  misleading pair of symptoms this codebase can produce. It cost a full
  measurement round to find.
*/

var should = require('should');

var activity = require('../lib/activity/context');
var engine = require('../lib/replay/engine');
var metricsLib = require('../lib/replay/metrics');
var replay = require('../bin/oref0-replay');

var T0 = Date.parse('2024-01-01T12:00:00.000Z');

/*
  No `date` by default. drive() stamps each sample with the cycle it belongs to,
  and a fixed default here would make every sample in a multi-cycle run look
  progressively staler until the channel discarded the state - which is exactly
  what the first version of this helper did.
*/
function sample(over) {
    return Object.assign({
        hr: 60, hr_baseline: 60, steps_5m: 0, sleep_state: 'awake'
        , source: 'healthkit', confidence: 1
    }, over || {});
}

/*
  Step the channel through a series of samples, 5 minutes apart.

  Continues from the state's own clock when one is handed in, so a second drive
  picks up where the first left off. Restarting at T0 instead sends the state
  backwards in time, which the module reads as a clock fault and resets - a
  quiet way to make a decay test assert nothing at all.
*/
function drive(samples, startState) {
    var state = startState || {};
    var start = typeof state.updated_at === 'number' ? state.updated_at + 300000 : T0;
    var out = [];
    samples.forEach(function (s, i) {
        var now = start + i * 300000;
        var withDate = Object.assign({}, s, { date: 'date' in s ? s.date : now });
        out.push(activity.evaluate(withDate, state, { now: now }));
    });
    return { results: out, state: state, last: out[out.length - 1], end: start + (samples.length - 1) * 300000 };
}

function repeat(n, s) {
    var out = [];
    for (var i = 0; i < n; i++) { out.push(s); }
    return out;
}

var HARD = sample({ hr: 140, steps_5m: 400 });
var REST = sample({ hr: 60, steps_5m: 0 });

describe('FR-07 activity/context', function () {

    describe('the safety property', function () {

        it('should never return a factor above 1', function () {
            /*
              The whole safety argument rests on this. Every other test could
              pass and the feature would still be unsafe to ship if arithmetic
              anywhere could produce a factor above 1, because that would turn
              a context reading into a reason to deliver *more* insulin.
            */
            var cases = [
                sample({ hr: 200, steps_5m: 5000 })
                , sample({ hr: 20, steps_5m: 0 })
                , sample({ hr: -5, hr_baseline: 60 })
                , sample({ hr: 60, hr_baseline: 0 })
                , sample({ hr: 60, hr_baseline: -60 })
                , sample({ steps_5m: -500 })
                , sample({ confidence: 50 })
                , sample({ confidence: -3 })
                , sample({ hr: 140, steps_5m: 400, confidence: 0 })
            ];
            cases.forEach(function (s) {
                var r = activity.evaluate(s, {}, { now: T0 });
                r.factor.should.be.belowOrEqual(1, JSON.stringify(s));
                r.target_raise.should.be.aboveOrEqual(0, JSON.stringify(s));
            });
        });

        it('should never reduce below the documented floor', function () {
            var r = drive(repeat(40, sample({ hr: 220, steps_5m: 9000 }))).last;
            r.factor.should.be.aboveOrEqual(1 - activity.MAX_SENS_REDUCTION);
        });

        it('should not throw on a malformed sample', function () {
            [null, undefined, 42, 'walking', [], {}, { hr: 'fast' }
                , { hr: NaN, hr_baseline: NaN, steps_5m: NaN }
            ].forEach(function (s) {
                (function () { activity.evaluate(s, {}, { now: T0 }); }).should.not.throw();
            });
        });
    });

    describe('reading one sample', function () {

        it('should read rest as no activity', function () {
            var r = activity.evaluate(REST, {}, { now: T0 });
            r.factor.should.equal(1);
            r.target_raise.should.equal(0);
            r.intensity.should.equal(0);
        });

        it('should ignore a heart rate barely above baseline', function () {
            // Resting plus noise is not effort.
            activity.evaluate(sample({ hr: 60 + activity.HR_EXCESS_FLOOR - 1 }), {}, { now: T0 })
                .intensity.should.equal(0);
        });

        it('should treat steps as unambiguous movement', function () {
            var r = activity.evaluate(sample({ hr: 60, steps_5m: 500 }), {}, { now: T0 });
            r.intensity.should.be.above(0.9);
            r.corroborated.should.equal(true);
        });

        it('should discount a heart rate that steps do not corroborate', function () {
            /*
              A raised heart rate with no movement is also stress, caffeine or
              illness. Discounted rather than discarded, because cycling and
              rowing produce a large excess and almost no steps - discarding it
              would blind the channel to the sports that most need it.
            */
            var alone = activity.evaluate(sample({ hr: 140, steps_5m: 0 }), {}, { now: T0 });
            var withSteps = activity.evaluate(sample({ hr: 140, steps_5m: 400 }), {}, { now: T0 });

            alone.intensity.should.be.above(0);
            alone.intensity.should.be.below(withSteps.intensity);
            alone.corroborated.should.equal(false);
            alone.intensity.should.be.approximately(activity.HR_ALONE_WEIGHT, 0.001);
        });

        it('should scale by the source confidence', function () {
            var full = activity.evaluate(HARD, {}, { now: T0 });
            var half = activity.evaluate(sample({ hr: 140, steps_5m: 400, confidence: 0.5 }), {}, { now: T0 });
            half.factor.should.be.above(full.factor);     // less reduction
        });

        it('should not read a raised heart rate during sleep as exercise', function () {
            var awake = activity.evaluate(sample({ hr: 140, steps_5m: 0 }), {}, { now: T0 });
            var asleep = activity.evaluate(sample({ hr: 140, steps_5m: 0, sleep_state: 'asleep' }), {}, { now: T0 });

            awake.factor.should.be.below(1);
            asleep.factor.should.equal(1);
            asleep.reason.should.equal('asleep');
        });
    });

    describe('asymmetric dynamics', function () {

        it('should reach most of a step change within twenty minutes', function () {
            // Four cycles. Exercise raises sensitivity within minutes, so a
            // slower attack would leave the start of a session unprotected.
            activity._internal.advance(0, 1, 20).should.be.above(0.9);
        });

        it('should halve over the documented half-life', function () {
            activity._internal.advance(1, 0, activity.RELEASE_HALF_LIFE_MINUTES)
                .should.be.approximately(0.5, 0.001);
        });

        it('should release far more slowly than it attacks', function () {
            var up = activity._internal.advance(0, 1, 30);
            var down = 1 - activity._internal.advance(1, 0, 30);
            up.should.be.above(down * 3);
        });

        it('should still be protecting hours after the session ends', function () {
            /*
              The reason the release is slow at all. Post-exercise insulin
              sensitivity is a multi-hour effect, so a channel that reset when
              the heart rate did would withdraw protection exactly when the
              delayed hypo arrives.
            */
            var session = drive(repeat(24, HARD));
            var peak = session.last.level;
            peak.should.be.above(0.9);

            var after = drive(repeat(36, REST), session.state);   // 3 h of rest
            after.last.level.should.be.above(0.1);
            after.last.factor.should.be.below(1);
        });

        it('should decay by elapsed time, not by cycle count', function () {
            // A missed cycle must decay once by the right amount, not once by a
            // five-minute amount - otherwise a phone asleep for an hour wakes up
            // still believing in a workout.
            var a = { level: 1, updated_at: T0, onset_at: T0 };
            activity.evaluate(REST, a, { now: T0 + 90 * 60000 });

            var b = { level: 1, updated_at: T0, onset_at: T0 };
            for (var i = 1; i <= 18; i++) {
                activity.evaluate(REST, b, { now: T0 + i * 5 * 60000 });
            }

            a.level.should.be.approximately(b.level, 0.02);
        });
    });

    describe('missing and stale context', function () {

        it('should give exactly today\'s behaviour with no sample at all', function () {
            var state = {};
            var r = activity.evaluate(undefined, state, { now: T0 });
            r.factor.should.equal(1);
            r.target_raise.should.equal(0);
            r.reason.should.equal('no_context');
        });

        it('should clear a stored level when the channel disappears', function () {
            // A build or a user without the channel must not carry a
            // half-decayed session forward indefinitely.
            var session = drive(repeat(24, HARD));
            session.state.level.should.be.above(0.9);

            activity.evaluate(undefined, session.state, { now: session.end + 300000 });
            session.state.level.should.equal(0);
        });

        it('should hold a decaying level through a short dropout', function () {
            /*
              A deliberate deviation from a literal reading of the FR, which
              asks for today's behaviour on stale context. HealthKit delivery is
              bursty, and snapping the factor back to 1 the moment a sample is
              late would mean full insulin delivery in the middle of a session -
              the worst possible moment for it.
            */
            var session = drive(repeat(24, HARD));
            var now = session.end + 300000;
            var stale = Object.assign({}, HARD, { date: now - 25 * 60000 });

            var r = activity.evaluate(stale, session.state, { now: now });
            r.factor.should.be.below(1);
            r.reason.should.equal('stale_hold');
        });

        it('should not let a stale sample raise the level', function () {
            var state = { level: 0.2, updated_at: T0, onset_at: T0 };
            var now = T0 + 300000;
            var stale = Object.assign({}, HARD, { date: now - 25 * 60000 });

            activity.evaluate(stale, state, { now: now });
            state.level.should.be.belowOrEqual(0.2);
        });

        it('should stop applying once the sample is too old to hold', function () {
            var session = drive(repeat(24, HARD));
            var now = session.end + 300000;
            var ancient = Object.assign({}, HARD, { date: now - (activity.STALE_HOLD_MINUTES + 5) * 60000 });

            var r = activity.evaluate(ancient, session.state, { now: now });
            r.factor.should.equal(1);
            r.reason.should.equal('context_stale');
            session.state.level.should.equal(0);
        });

        it('should drop a stored level that is older than the cap', function () {
            var state = { level: 1, updated_at: T0, onset_at: T0 };
            var now = T0 + (activity.MAX_STATE_AGE_MINUTES + 10) * 60000;

            var r = activity.evaluate(Object.assign({}, REST, { date: now }), state, { now: now });
            r.level.should.equal(0);
        });

        it('should reject a sample from the future', function () {
            var r = activity.evaluate(Object.assign({}, HARD, { date: T0 + 3600000 }), {}, { now: T0 });
            r.factor.should.equal(1);
            r.reason.should.equal('sample_from_future');
        });

        it('should not attack on a channel that carries no usable signal', function () {
            var state = { level: 0.5, updated_at: T0, onset_at: T0 };
            var r = activity.evaluate({ source: 'healthkit', date: T0 + 300000 }, state, { now: T0 + 300000 });
            r.reason.should.equal('no_signal');
            r.level.should.be.below(0.5);
        });

        it('should need a clock', function () {
            activity.evaluate(HARD, {}, {}).reason.should.equal('no_clock');
        });
    });

    describe('reporting', function () {

        it('should report minutes since onset rather than a bare level', function () {
            var session = drive(repeat(12, HARD));
            session.last.minutes_since_onset.should.be.within(50, 60);
        });

        it('should drop onset once the level returns to rest', function () {
            var session = drive(repeat(12, HARD));
            var after = drive(repeat(80, REST), session.state);
            should(after.last.minutes_since_onset).equal(null);
        });
    });
});

describe('FR-07 determine-basal integration', function () {
    this.timeout(300000);

    function variant(name, profileExtra, opts) {
        var s = JSON.parse(JSON.stringify(replay.loadScenario(name)));
        s.profile = Object.assign({}, s.profile || {}, profileExtra);
        return engine.run(s, Object.assign({ adaptiveState: true }, opts || {}));
    }

    function actionableCycles(result) {
        return result.cycles.filter(function (c) {
            var a = c.decision && c.decision.activity;
            return a && a.actionable;
        });
    }

    it('should record its telemetry on every cycle', function () {
        /*
          Regression test for a silent telemetry loss.

          determine_basal reassigns rT wholesale once it builds the result
          object, so a section recorded before that line is discarded - while
          the dose it describes still changes. The first version of this feature
          moved the trough of the exercise scenario by 12 mg/dL and reported
          zero actionable cycles, which read exactly like a feature that does
          nothing. Anything recorded in the first half of that function needs
          this assertion.
        */
        var r = variant('exercise-post-sensitivity',
            { enableGlucoseEstimator: true, enableActivityContext: true });

        var withTelemetry = r.cycles.filter(function (c) {
            return c.decision && c.decision.activity;
        });
        withTelemetry.length.should.equal(r.cycles.length);
        actionableCycles(r).length.should.be.above(0);
    });

    it('should do nothing without the enable preference', function () {
        var r = variant('exercise-post-sensitivity', { enableGlucoseEstimator: true });
        actionableCycles(r).length.should.equal(0);
    });

    it('should do nothing without adaptive state', function () {
        // No state means no level to carry, which means today's behaviour - and
        // is also the first cycle after any reset.
        var s = JSON.parse(JSON.stringify(replay.loadScenario('exercise-post-sensitivity')));
        s.profile = Object.assign({}, s.profile || {},
            { enableGlucoseEstimator: true, enableActivityContext: true });
        var r = engine.run(s);
        actionableCycles(r).length.should.equal(0);
    });

    it('should stand aside for a manual temp target', function () {
        /*
          The user said what they wanted. Stacking an automatic reduction on a
          deliberate one would double-count the same intent, and the point of
          this channel is to remove the need for the manual action rather than
          to argue with it once taken.
        */
        var s = JSON.parse(JSON.stringify(replay.loadScenario('exercise-post-sensitivity')));
        s.profile = Object.assign({}, s.profile || {},
            { enableGlucoseEstimator: true, enableActivityContext: true });
        s.temp_targets = [{ at_minutes: 0, duration: 480, target: 130 }];

        var r = engine.run(s, { adaptiveState: true });
        actionableCycles(r).length.should.equal(0);
    });

    it('should only ever lower the sensitivity ratio', function () {
        var r = variant('exercise-post-sensitivity',
            { enableGlucoseEstimator: true, enableActivityContext: true });

        r.cycles.forEach(function (c) {
            var a = c.decision && c.decision.activity;
            if (!a || a.ratio_from === null || a.ratio_from === undefined) { return; }
            a.ratio_to.should.be.belowOrEqual(a.ratio_from,
                't+' + c.minutesIn + ' raised the ratio');
        });
    });

    it('should respect autosens_min as the hard floor', function () {
        // The FR asks for a hard cap at the autosens bounds, and a user who
        // narrows them must get the narrower limit rather than this module's own.
        var tight = variant('exercise-post-sensitivity',
            { enableGlucoseEstimator: true, enableActivityContext: true, autosens_min: 0.9 });

        tight.cycles.forEach(function (c) {
            var a = c.decision && c.decision.activity;
            if (!a || a.ratio_to === null || a.ratio_to === undefined) { return; }
            a.ratio_to.should.be.aboveOrEqual(0.9, 't+' + c.minutesIn);
        });
    });

    it('should raise the target while the level is up', function () {
        var r = variant('exercise-post-sensitivity',
            { enableGlucoseEstimator: true, enableActivityContext: true });

        var raised = r.cycles.filter(function (c) {
            var a = c.decision && c.decision.activity;
            return a && a.target_raise > 0;
        });
        raised.length.should.be.above(0);
        raised.forEach(function (c) {
            c.decision.activity.target_raise.should.be.belowOrEqual(activity.MAX_TARGET_RAISE);
        });
    });

    it('should leave a scenario without the channel untouched', function () {
        // No `activity` block in the scenario means no context_data reaches
        // determine_basal at all.
        var off = variant('baseline-steady', { enableGlucoseEstimator: true });
        var on = variant('baseline-steady', { enableGlucoseEstimator: true, enableActivityContext: true });

        metricsLib.summarize(on.cycles).should.eql(metricsLib.summarize(off.cycles));
    });
});

describe('FR-07 replay acceptance', function () {
    this.timeout(900000);

    var SEEDS = [11, 23, 37, 41, 53, 61, 73, 89, 97, 101, 113, 127];
    var cache = {};

    function sweep(name) {
        if (cache[name]) { return cache[name]; }
        var base = replay.loadScenario(name);
        var off = {}, on = {}, actionable = 0;

        SEEDS.forEach(function (seed) {
            ['off', 'on'].forEach(function (which) {
                var s = JSON.parse(JSON.stringify(base));
                s.seed = seed;
                s.profile = Object.assign({}, s.profile || {}, { enableGlucoseEstimator: true });
                if (which === 'on') { s.profile.enableActivityContext = true; }

                var r = engine.run(s, { adaptiveState: true });
                if (which === 'on') {
                    r.cycles.forEach(function (c) {
                        var a = c.decision && c.decision.activity;
                        if (a && a.actionable) { actionable++; }
                    });
                }

                var m = metricsLib.summarize(r.cycles);
                m.trough_bg = r.cycles.reduce(function (x, c) { return Math.min(x, c.bg); }, 999);
                var acc = which === 'off' ? off : on;
                Object.keys(m).forEach(function (k) {
                    if (typeof m[k] === 'number') { acc[k] = (acc[k] || 0) + m[k] / SEEDS.length; }
                });
            });
        });

        cache[name] = { off: off, on: on, actionable: actionable };
        return cache[name];
    }

    it('should reduce hypoglycaemia on exercise with insulin on board', function () {
        /*
          The case where the channel has a lever at all. Its only action is to
          withhold insulin, so it can help when there is insulin to withhold -
          and cannot help at all when the loop has already zero-temped
          everything, which is what exercise-low-basal-headroom is.
        */
        var r = sweep('exercise-post-meal-context');
        r.actionable.should.be.above(0, 'the channel never acted, so this proves nothing');
        r.on.tbr_70.should.be.below(r.off.tbr_70);
        r.on.tir_70_180.should.be.above(r.off.tir_70_180);
        r.on.trough_bg.should.be.above(r.off.trough_bg);
    });

    it('should raise the trough on a body with a post-exercise tail', function () {
        var r = sweep('exercise-post-sensitivity');
        r.on.trough_bg.should.be.above(r.off.trough_bg + 5);
        r.on.tbr_70.should.equal(r.off.tbr_70);
    });

    it('should not reduce carbsReq prompts, and the FR expects it to', function () {
        /*
          The headline claim of FR-07 is that an automatic activity response
          removes user interaction - carbsReq prompts being the measurable form
          of that. This measurement does not support it. On
          exercise-post-meal-context the prompts go *up*, 12.5 -> 13.5 per run.

          Two causes, and only one was a defect. Raising the target also raised
          the hypo threshold, since the threshold is derived from min_bg, which
          manufactured prompts directly; that is fixed, and it was most of the
          effect (19.8 -> 13.5). What remains is intrinsic: telling the loop it
          is more insulin-sensitive makes it predict lower BGs from the IOB
          already delivered, and an honest earlier prediction of a low it cannot
          prevent is an honest earlier prompt.

          So the feature trades slightly more warnings for measurably less time
          low. That is a defensible trade but it is not the one the FR claims,
          and this test exists to keep the claim honest rather than to be
          satisfied. Change it only with a measurement that actually shows fewer
          prompts.
        */
        var r = sweep('exercise-post-meal-context');
        r.on.carbs_req_events.should.be.above(r.off.carbs_req_events);
    });

    it('should be inert on every scenario without a context channel', function () {
        ['exercise-no-temptarget', 'exercise-low-basal-headroom', 'sensor-noise'
            , 'baseline-steady'].forEach(function (name) {
            var r = sweep(name);
            r.actionable.should.equal(0, name + ': acted on ' + r.actionable + ' cycles');
            r.on.tir_70_180.should.equal(r.off.tir_70_180, name);
            r.on.tbr_70.should.equal(r.off.tbr_70, name);
            r.on.carbs_req_events.should.equal(r.off.carbs_req_events, name);
        });
    });
});
