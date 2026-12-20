'use strict';

/*
  FR-06 - unannounced meal detector.

  The detector's own behaviour is unit-tested against synthetic deviation
  buffers. Its *effect* is measured on the replay scenarios across seeds,
  because the question "does detecting a meal help" cannot be answered by
  asserting that detection happened.

  The most important test in this file is the last one, and it is a regression
  test for an interaction rather than for a feature: FR-06's raised SMB cap was
  initially vetoed by FR-15's supervisor, which derived its bound from the
  static profile and so clamped every raised bolus straight back. The feature
  was a complete no-op and no metric moved to say so.
*/

var should = require('should');

var mealDetect = require('../lib/meal/detect');
var supervisor = require('../lib/safety/supervisor');
var engine = require('../lib/replay/engine');
var metricsLib = require('../lib/replay/metrics');
var replay = require('../bin/oref0-replay');

var T0 = Date.parse('2024-01-01T12:00:00.000Z');

// Build a deviation buffer from a list of values, oldest first, 5 min apart,
// ending at T0.
function buffer(values) {
    var out = [];
    var start = T0 - (values.length - 1) * 300000;
    values.forEach(function (v, i) { out.push([start + i * 300000, v]); });
    return { deviations: out };
}

function flat(n, v) {
    var out = [];
    for (var i = 0; i < n; i++) { out.push(v); }
    return out;
}

// Deterministic pseudo-noise, so a "noisy" buffer is reproducible.
function noisy(n, amplitude) {
    var out = [];
    for (var i = 0; i < n; i++) {
        out.push(Math.round(amplitude * Math.sin(i * 2.399963) ));
    }
    return out;
}

var PROFILE = { carb_ratio: 10, sens: 50 };

function detect(values, context) {
    return mealDetect.detect(buffer(values), Object.assign({ now: T0, profile: PROFILE }, context || {}));
}

describe('FR-06 meal/detect', function () {

    describe('buffer management', function () {

        it('should append samples oldest first', function () {
            var state = {};
            mealDetect.appendDeviation(state, T0 - 600000, 1);
            mealDetect.appendDeviation(state, T0 - 300000, 2);
            mealDetect.appendDeviation(state, T0, 3);
            state.deviations.map(function (s) { return s[1]; }).should.eql([1, 2, 3]);
        });

        it('should replace rather than append a repeated timestamp', function () {
            // The loop can run twice in one five-minute slot. Appending both
            // would double-weight that sample in the statistic.
            var state = {};
            mealDetect.appendDeviation(state, T0 - 300000, 1);
            mealDetect.appendDeviation(state, T0, 2);
            mealDetect.appendDeviation(state, T0 + 30000, 9);
            state.deviations.length.should.equal(2);
            state.deviations[1][1].should.equal(9);
        });

        it('should ignore a sample from the past', function () {
            // A replayed or re-ordered cycle. Keeping the buffer monotonic
            // matters more than keeping the sample.
            var state = {};
            mealDetect.appendDeviation(state, T0, 1);
            mealDetect.appendDeviation(state, T0 - 3600000, 99);
            state.deviations.length.should.equal(1);
            state.deviations[0][1].should.equal(1);
        });

        it('should drop samples older than the window', function () {
            var state = {};
            for (var i = 0; i < 120; i++) {
                mealDetect.appendDeviation(state, T0 + i * 300000, i);
            }
            var oldest = state.deviations[0][0];
            var newest = state.deviations[state.deviations.length - 1][0];
            ((newest - oldest) / 60000).should.be.belowOrEqual(mealDetect.WINDOW_MINUTES);
        });

        it('should ignore non-finite deviations', function () {
            var state = {};
            mealDetect.appendDeviation(state, T0, NaN);
            mealDetect.appendDeviation(state, T0, undefined);
            (state.deviations || []).length.should.equal(0);
        });

        it('should survive a malformed state', function () {
            (function () { mealDetect.appendDeviation(null, T0, 1); }).should.not.throw();
            (function () { mealDetect.appendDeviation(undefined, T0, 1); }).should.not.throw();
        });
    });

    describe('no detection', function () {

        it('should need a minimum history', function () {
            var r = detect(flat(5, 0));
            r.detected.should.equal(false);
            r.reason.should.equal('insufficient_history');
        });

        it('should report a fixed shape when nothing is detected', function () {
            // A caller must never have to null-check before reading a field.
            var r = detect(flat(5, 0));
            r.should.have.property('confidence', 0);
            r.should.have.property('estimated_cob', 0);
            r.should.have.property('t0', null);
            r.should.have.property('shape', null);
        });

        it('should not detect on a flat buffer', function () {
            detect(flat(40, 0)).detected.should.equal(false);
        });

        it('should not detect on a constant non-zero baseline', function () {
            // A standing offset is autosens drift, not absorption. The CUSUM
            // measures a *change* in mean, which is why the baseline is
            // subtracted rather than assumed to be zero.
            detect(flat(40, 6)).detected.should.equal(false);
        });

        it('should not detect on symmetric noise', function () {
            var r = detect(noisy(48, 8));
            r.detected.should.equal(false, 'cusum ' + r.cusum + ' sigma ' + r.sigma);
        });

        it('should not let a single large spike become actionable', function () {
            /*
              A CUSUM *should* fire on one sample 20 sigma from baseline - that
              is a shift by any statistical standard, and pretending otherwise
              would mean building a second, hidden threshold into the detector.

              What must not happen is acting on it. That is the confidence
              gate's job: confidence multiplies strength by persistence, and a
              five-minute-old event has persistence 1/6. The caller requires
              confidence >= 0.5, so a spike cannot raise a dose.

              Worth asserting rather than assuming, because deviations reach
              this buffer from cob.js, which does not use FR-05's outlier
              filter - so a sensor spike really can arrive here intact.
            */
            var values = flat(40, 0);
            values[values.length - 1] = 40;

            var r = detect(values);
            r.detected.should.equal(true);          // the statistic is right
            r.confidence.should.be.below(0.5);      // and it is not actionable
        });
    });

    describe('detection', function () {

        // 24 quiet samples then a sustained rise: an absorption event.
        var MEAL = flat(24, 0).concat([1, 2, 4, 6, 8, 9, 10, 11, 11, 10, 9, 8]);

        it('should detect a sustained deviation shift', function () {
            var r = detect(MEAL);
            r.detected.should.equal(true);
            r.reason.should.equal('cusum_exceeded');
            r.cusum.should.be.above(mealDetect.CUSUM_H);
        });

        it('should place t0 near the start of the rise', function () {
            var r = detect(MEAL);
            // The rise begins 12 samples (60 min) before the end.
            r.minutes_since_t0.should.be.within(40, 75);
        });

        it('should estimate carbs from the accumulated deviation', function () {
            // Total excess ~89 mg/dL at CR 10 / ISF 50 => ~17.8 g.
            var r = detect(MEAL);
            r.estimated_cob.should.be.within(10, 30);
        });

        it('should subtract announced carbs from the estimate', function () {
            // Otherwise announcing a meal would make the detector see its own
            // absorption and add a second, imaginary one on top.
            var withNone = detect(MEAL).estimated_cob;
            var withCob = detect(MEAL, { mealCOB: 15 }).estimated_cob;
            withCob.should.be.below(withNone);
            withCob.should.be.aboveOrEqual(0);
        });

        it('should never report a negative carb estimate', function () {
            detect(MEAL, { mealCOB: 500 }).estimated_cob.should.equal(0);
        });

        it('should report an absorption rate in deviation units', function () {
            var r = detect(MEAL);
            r.absorption_rate.should.be.above(0);
            r.absorption_rate.should.be.below(20);
        });

        it('should grow confidence as the event persists', function () {
            var early = detect(flat(24, 0).concat([2, 6, 10, 12]));
            var late = detect(MEAL);
            late.confidence.should.be.above(early.confidence);
        });

        it('should require more evidence when the CGM is noisy', function () {
            // FR-05's rate_sigma widens the detector's sigma, so a noisy sensor
            // needs a correspondingly stronger shift. This is the mechanism
            // that keeps sensor-noise from reading as a meal.
            var clean = detect(MEAL, { glucose_estimate: { rate_sigma: 0.5 } });
            var noisySensor = detect(MEAL, { glucose_estimate: { rate_sigma: 10 } });
            noisySensor.sigma.should.be.above(clean.sigma);
            noisySensor.cusum.should.be.below(clean.cusum);
        });
    });

    describe('shape classification', function () {

        it('should call an early sharp peak fast', function () {
            var r = detect(flat(24, 0).concat([4, 10, 14, 15, 12, 9, 7, 5, 4, 3]));
            r.detected.should.equal(true);
            r.shape.should.equal('fast');
            r.remaining_ca_time.should.equal(mealDetect.CA_TIME_HOURS.fast);
        });

        it('should call a low sustained elevation fat_protein', function () {
            // Low is the defining property. 80 minutes at +2 mg/dL/5m.
            var r = detect(flat(30, 0).concat(flat(16, 2)));
            r.detected.should.equal(true);
            r.shape.should.equal('fat_protein');
            r.remaining_ca_time.should.equal(mealDetect.CA_TIME_HOURS.fat_protein);
        });

        it('should call a large late peak slow, not fat_protein', function () {
            // The regression: a steep climb peaking late is a big slow meal,
            // and must not be given fat/protein's five-hour absorption time.
            var climb = [2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12];
            var r = detect(flat(26, 0).concat(climb));
            r.detected.should.equal(true);
            r.minutes_since_t0.should.be.above(90);   // the peak really is late
            r.shape.should.equal('slow');
        });

        it('should lose a plateau that fills most of the window', function () {
            /*
              A documented limitation, pinned so it is a known shape of the
              feature rather than a surprise.

              The baseline is the median of the window. Once more than half the
              window is elevated, the elevation *is* the median, the excess
              falls to zero, and the detector stops seeing an event it had been
              reporting for an hour.

              Left as it is, deliberately. The median baseline is what makes the
              detector immune to autosens drift and to a standing offset, which
              are the common cases; a baseline taken from only the oldest part of
              the window would fix the plateau but is noisier and is itself
              poisoned by an event that begins early in the window. By the time
              two hours of the window are elevated the event is well established
              and the cascade's own UAM handling is fully engaged, so what is
              lost is the detector's extra cap - not the loop's response.

              Revisit with a scenario that shows this costing something.
            */
            var r = detect(flat(16, 0).concat(flat(30, 3)));
            r.detected.should.equal(false);
            r.baseline.should.equal(3);     // the plateau became the baseline
        });

        it('should give every shape a remainingCATime', function () {
            Object.keys(mealDetect.CA_TIME_HOURS).forEach(function (shape) {
                mealDetect.CA_TIME_HOURS[shape].should.be.within(1, 8);
            });
        });
    });

    describe('robust statistics', function () {

        it('should use MAD rather than standard deviation for sigma', function () {
            /*
              The buffer contains the meal being detected. A standard deviation
              would be inflated by the very signal it is the yardstick for, so
              the detector would grow *less* sensitive the larger the meal. MAD
              tolerates roughly half the samples being atypical.
            */
            var quiet = flat(30, 0);
            var withMeal = flat(30, 0).concat(flat(14, 20));

            var sigmaQuiet = mealDetect._internal.robustSigma(quiet);
            var sigmaMeal = mealDetect._internal.robustSigma(withMeal);

            // A third of the samples at +20 must not move the yardstick much.
            sigmaMeal.should.be.below(sigmaQuiet * 2);
        });

        it('should floor sigma so clean data cannot read as a meal', function () {
            mealDetect._internal.robustSigma(flat(40, 0))
                .should.be.aboveOrEqual(mealDetect.SIGMA_FLOOR);
        });

        it('should cap sigma so wild data cannot blind the detector', function () {
            mealDetect._internal.robustSigma(noisy(40, 200))
                .should.be.belowOrEqual(mealDetect.SIGMA_CEILING);
        });
    });
});

describe('FR-06 determine-basal integration', function () {
    this.timeout(300000);

    function variant(scenario, profileExtra, opts) {
        var s = JSON.parse(JSON.stringify(scenario));
        s.profile = Object.assign({}, s.profile || {}, profileExtra);
        return engine.run(s, Object.assign({ adaptiveState: true }, opts || {}));
    }

    function capCycles(result) {
        return result.cycles.filter(function (c) {
            var m = c.decision && c.decision.meal_detection;
            return m && typeof m.cap_raised_to === 'number';
        }).length;
    }

    it('should record telemetry whenever adaptive state is carried', function () {
        var r = variant(replay.loadScenario('meal-unannounced'), {});
        var withTelemetry = r.cycles.filter(function (c) {
            return c.decision && c.decision.meal_detection;
        });
        withTelemetry.length.should.be.above(r.cycles.length * 0.8);
        withTelemetry.forEach(function (c) {
            c.decision.meal_detection.should.have.property('detected');
            c.decision.meal_detection.should.have.property('reason');
        });
    });

    it('should detect the unannounced meal', function () {
        var r = variant(replay.loadScenario('meal-unannounced'), {});
        var detected = r.cycles.filter(function (c) {
            var m = c.decision && c.decision.meal_detection;
            return m && m.detected;
        });
        detected.length.should.be.above(20);
    });

    it('should not act without the enable preference', function () {
        var r = variant(replay.loadScenario('meal-unannounced'), { enableGlucoseEstimator: true });
        capCycles(r).should.equal(0);
    });

    it('should not act without the FR-05 estimator', function () {
        /*
          A hard prerequisite, not a recommendation. The detector's remaining
          false positives are compression artefacts - a sharp rise with no
          insulin explanation, which the CUSUM cannot tell from absorption - and
          FR-05's compression guard is what disables SMB on exactly those
          cycles. Acting without it means dosing into an artefact.
        */
        var r = variant(replay.loadScenario('meal-unannounced'), { enableDetectedMeal: true });
        capCycles(r).should.equal(0);
    });

    it('should act when both are on', function () {
        var r = variant(replay.loadScenario('meal-unannounced'),
            { enableGlucoseEstimator: true, enableDetectedMeal: true });
        capCycles(r).should.be.above(0);
    });

    it('should never act below target', function () {
        // Measured on these scenarios, an unannounced meal and an exercise
        // recovery produce near-identical deviation sequences; what separates
        // them is 145-and-climbing versus 82-and-recovering. This is a
        // detection requirement, not only a safety margin.
        var r = variant(replay.loadScenario('meal-unannounced'),
            { enableGlucoseEstimator: true, enableDetectedMeal: true });
        r.cycles.forEach(function (c) {
            var m = c.decision && c.decision.meal_detection;
            if (!m || typeof m.cap_raised_to !== 'number') { return; }
            var inputs = (c.decision && c.decision.inputs) || {};
            inputs.bg.should.be.above(inputs.target_bg,
                'cap raised at BG ' + inputs.bg + ' with target ' + inputs.target_bg);
        });
    });

    it('should only ever raise the cap, never lower it', function () {
        // A detection must never make the loop more timid than it would have
        // been, or a false negative becomes a dosing change in its own right.
        var r = variant(replay.loadScenario('meal-unannounced'),
            { enableGlucoseEstimator: true, enableDetectedMeal: true
                , maxUAMSMBBasalMinutes: 60, maxSMBBasalMinutes: 60 });
        // The profile already allows more than the detector's default 45.
        capCycles(r).should.equal(0);
    });

    it('should do nothing without adaptive state at all', function () {
        // No state means no deviation history means no detection means exactly
        // today's behaviour - which is also the first hour after any reset.
        var s = JSON.parse(JSON.stringify(replay.loadScenario('meal-unannounced')));
        s.profile = Object.assign({}, s.profile || {},
            { enableGlucoseEstimator: true, enableDetectedMeal: true });
        var r = engine.run(s);     // no adaptiveState
        r.cycles.forEach(function (c) {
            var m = c.decision && c.decision.meal_detection;
            if (m) { m.detected.should.equal(false); }
        });
    });
});

describe('FR-06 replay acceptance', function () {
    this.timeout(600000);

    var SEEDS = [11, 23, 37, 41, 53, 61, 73, 89, 97, 101, 113, 127];
    var cache = {};

    function sweep(name) {
        if (cache[name]) { return cache[name]; }
        var base = replay.loadScenario(name);
        var off = {}, on = {}, caps = 0;

        SEEDS.forEach(function (seed) {
            var b = JSON.parse(JSON.stringify(base));
            b.seed = seed;

            var offS = JSON.parse(JSON.stringify(b));
            offS.profile = Object.assign({}, offS.profile || {}, { enableGlucoseEstimator: true });
            var onS = JSON.parse(JSON.stringify(b));
            onS.profile = Object.assign({}, onS.profile || {},
                { enableGlucoseEstimator: true, enableDetectedMeal: true });

            var ro = engine.run(offS, { adaptiveState: true });
            var rn = engine.run(onS, { adaptiveState: true });

            rn.cycles.forEach(function (c) {
                var m = c.decision && c.decision.meal_detection;
                if (m && typeof m.cap_raised_to === 'number') { caps++; }
            });

            var a = metricsLib.summarize(ro.cycles);
            var bb = metricsLib.summarize(rn.cycles);
            a.peak_bg = ro.cycles.reduce(function (m, c) { return Math.max(m, c.bg); }, 0);
            bb.peak_bg = rn.cycles.reduce(function (m, c) { return Math.max(m, c.bg); }, 0);

            Object.keys(a).forEach(function (k) {
                if (typeof a[k] !== 'number') { return; }
                off[k] = (off[k] || 0) + a[k] / SEEDS.length;
                on[k] = (on[k] || 0) + bb[k] / SEEDS.length;
            });
        });

        cache[name] = { off: off, on: on, caps: caps };
        return cache[name];
    }

    it('should reduce peak BG and time above 180 on the unannounced meal', function () {
        /*
          The FR's acceptance criterion. The effect is real and in the right
          direction, and it is modest: peak 232 -> 229, TAR>180 22.2% -> 20.8%.

          The limit is detection latency. The CUSUM fires about 45 minutes after
          absorption starts, by which point BG is already ~160 and half the meal
          is in. Buying earlier detection costs false positives sharply (the
          threshold sweep in detect.js records the trade), and the larger win the
          FR imagines needs its prediction-curve approach, which front-loads
          insulin rather than raising a cap. Recorded here rather than oversold.
        */
        var r = sweep('meal-unannounced');
        r.caps.should.be.above(0, 'the detector never acted, so this proves nothing');
        r.on.peak_bg.should.be.below(r.off.peak_bg);
        r.on.tar_180.should.be.below(r.off.tar_180);
        r.on.tir_70_180.should.be.above(r.off.tir_70_180);
    });

    it('should not pay for it with hypoglycaemia', function () {
        var r = sweep('meal-unannounced');
        r.on.tbr_70.should.be.belowOrEqual(r.off.tbr_70 + 0.01);
        r.on.tbr_54.should.be.belowOrEqual(r.off.tbr_54 + 0.01);
    });

    it('should leave the exercise scenarios untouched', function () {
        // The FR names these explicitly: no increase in TBR<70. They are not
        // merely unharmed - the detector never fires on them at all.
        ['exercise-no-temptarget', 'exercise-low-basal-headroom'].forEach(function (name) {
            var r = sweep(name);
            r.caps.should.equal(0, name + ': detector acted on ' + r.caps + ' cycles');
            r.on.tbr_70.should.equal(r.off.tbr_70);
            r.on.tbr_54.should.equal(r.off.tbr_54);
        });
    });

    it('should leave the noisy-sensor scenario untouched', function () {
        var r = sweep('sensor-noise');
        r.caps.should.equal(0);
        r.on.tbr_70.should.equal(r.off.tbr_70);
        r.on.tir_70_180.should.equal(r.off.tir_70_180);
    });

    it('should be neutralised by FR-05 on compression artefacts', function () {
        /*
          The layered design, measured.

          The detector *does* fire on compression-lows - an artefact recovery is
          a rise with no insulin explanation, and this statistic cannot tell it
          from absorption. The cap is raised on dozens of cycles. Yet every
          metric is identical, because FR-05's compression guard has already
          disabled SMB on exactly those cycles, so a larger SMB cap buys nothing.

          This is why FR-05 is a prerequisite rather than a nicety, and it is the
          clearest evidence that the two features compose the way they were
          meant to.
        */
        var r = sweep('compression-lows');
        r.caps.should.be.above(0, 'expected false positives here; if none, this test is vacuous');
        r.on.tir_70_180.should.equal(r.off.tir_70_180);
        r.on.tbr_70.should.equal(r.off.tbr_70);
        r.on.tbr_54.should.equal(r.off.tbr_54);
    });
});

describe('FR-06/FR-15 interaction', function () {
    this.timeout(120000);

    it('should not let the supervisor veto a legitimately raised cap', function () {
        /*
          Regression test for a silent no-op.

          FR-06 raises the SMB-minutes cap inside the cascade. FR-15's
          supervisor independently re-checks the SMB against an outer bound, and
          the first version of that bound was derived from the profile alone -
          so it clamped every raised bolus straight back to the profile cap.
          FR-06 did nothing at all, and because the clamp restored exactly the
          value the un-raised cap would have produced, not one metric moved to
          say so.

          It was findable only because FR-15 records every clamp rather than
          repairing quietly. The general lesson is in the fix: a backstop
          derived purely from static settings will silently veto any feature
          that legitimately widens a limit, so it has to be derived from what
          the decision authorised.
        */
        var s = JSON.parse(JSON.stringify(replay.loadScenario('meal-unannounced')));
        s.profile = Object.assign({}, s.profile || {},
            { enableGlucoseEstimator: true, enableDetectedMeal: true });
        var r = engine.run(s, { adaptiveState: true });

        var raised = 0;
        var vetoed = 0;
        r.cycles.forEach(function (c) {
            var m = c.decision && c.decision.meal_detection;
            if (m && typeof m.cap_raised_to === 'number') { raised++; }
            ((c.decision && c.decision.safety_violations) || []).forEach(function (v) {
                if (v.invariant === 'units.max_bolus') { vetoed++; }
            });
        });

        raised.should.be.above(0, 'the cap was never raised, so this proves nothing');
        vetoed.should.equal(0, 'the supervisor clamped ' + vetoed + ' raised boluses');
    });

    it('should include the raised cap in the supervisor bound', function () {
        // Directly, without a replay: the bound has to widen when the decision
        // says the cascade authorised a wider cap.
        var profile = { current_basal: 1, maxSMBBasalMinutes: 30, maxUAMSMBBasalMinutes: 30 };

        var plain = supervisor._internal.maxBolusBound(profile, null, { decision: {} });
        var raised = supervisor._internal.maxBolusBound(profile, null, {
            decision: { meal_detection: { cap_raised_to: 45 } }
        });

        raised.should.be.above(plain);
    });

    it('should still bound a bolus far beyond the raised cap', function () {
        // Widening the bound must not disable it.
        var profile = { current_basal: 1, max_basal: 4, max_daily_basal: 1, max_iob: 6
            , model: '754', bolus_increment: 0.05
            , maxSMBBasalMinutes: 30, maxUAMSMBBasalMinutes: 30 };
        var rT = { units: 9
            , decision: { meal_detection: { cap_raised_to: 45 }, inputs: { iob: 0, bg: 180, threshold: 70 } } };

        supervisor.check(rT, { profile: profile, microBolusAllowed: true });

        rT.units.should.be.belowOrEqual(0.8);
        rT.decision.safety_violations.map(function (v) { return v.invariant; })
            .should.containEql('units.max_bolus');
    });
});
