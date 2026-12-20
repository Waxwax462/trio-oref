'use strict';

/*
  FR-05 - CGM state estimator.

  Three layers, because the feature spans three:

    1. lib/glucose/estimate.js in isolation - does the filter track, does it
       reject what it should, does it detect the two artefacts it claims to;
    2. lib/glucose-get-last.js - does the estimate get attached without
       disturbing a single pre-FR-05 field;
    3. determine-basal.js - does the estimate change dosing only when it is
       switched on, and only ever downward.

  The replay acceptance at the end is the one that matters most: it asserts
  against the *estimator-off run of the same scenario*, a comparison neither
  side can win by construction.
*/

var should = require('should');

var estimate = require('../lib/glucose/estimate');
var getLastGlucose = require('../lib/glucose-get-last');
var determine_basal = require('../lib/determine-basal/determine-basal');
var tempBasalFunctions = require('../lib/basal-set-temp');
var engine = require('../lib/replay/engine');
var metricsLib = require('../lib/replay/metrics');
var replay = require('../bin/oref0-replay');
var trioInputs = require('./fixtures/trio-inputs');

var determine = trioInputs.wrap(determine_basal);

var T0 = Date.parse('2024-01-01T12:00:00.000Z');

/*
  Build a newest-first glucose array from a list of values given oldest-first,
  five minutes apart. `opts.step` changes the spacing; `opts.gapBefore` inserts
  a longer gap before the reading at that index.
*/
function series(values, opts) {
    opts = opts || {};
    var step = (opts.step || 5) * 60000;
    var out = [];
    var t = T0 - (values.length - 1) * step;

    for (var i = 0; i < values.length; i++) {
        if (opts.gapBefore === i) { t += (opts.gapMinutes || 40) * 60000; }
        out.push({
            date: t
            , dateString: new Date(t).toISOString()
            , sgv: values[i]
            , glucose: values[i]
            , device: opts.device || 'test'
            , type: 'sgv'
            , noise: opts.noise || 1
        });
        t += step;
    }

    // The newest reading defines "now" for the estimator, so align T0 onto it.
    var shift = T0 - out[out.length - 1].date;
    out.forEach(function (e) {
        e.date += shift;
        e.dateString = new Date(e.date).toISOString();
    });

    return out.reverse();
}

// A flat run of `n` readings at `value`.
function flat(n, value) {
    var v = [];
    for (var i = 0; i < n; i++) { v.push(value); }
    return v;
}

// A linear ramp of `n` readings rising `per5` mg/dL per five minutes.
function ramp(n, start, per5) {
    var v = [];
    for (var i = 0; i < n; i++) { v.push(start + i * per5); }
    return v;
}

describe('FR-05 glucose/estimate', function () {

    describe('insufficient data', function () {

        it('should return null for an empty array', function () {
            should(estimate([])).equal(null);
        });

        it('should return null for a non-array', function () {
            should(estimate(undefined)).equal(null);
            should(estimate(null)).equal(null);
        });

        it('should return null for a single reading', function () {
            // One reading carries a level but no rate. Reporting rate 0 here
            // would be indistinguishable from a confidently flat BG, which is
            // the mistake this return value exists to prevent.
            should(estimate(series([120]))).equal(null);
        });

        it('should return null when every entry is unusable', function () {
            should(estimate([{ date: T0, sgv: null }, { date: T0 - 300000, sgv: null }])).equal(null);
        });
    });

    describe('level and rate tracking', function () {

        it('should report a rate near zero for flat clean data', function () {
            var e = estimate(series(flat(18, 120)));
            e.should.be.an.Object();
            e.rate.should.be.within(-0.5, 0.5);
            e.level.should.be.within(118, 122);
        });

        it('should recover a known linear slope', function () {
            // True slope 3 mg/dL per 5 min over 90 minutes.
            var e = estimate(series(ramp(18, 100, 3)));
            e.rate.should.be.within(2.5, 3.5);
        });

        it('should recover a negative slope', function () {
            var e = estimate(series(ramp(18, 200, -4)));
            e.rate.should.be.within(-4.5, -3.5);
        });

        it('should track the level to the newest reading on clean data', function () {
            var values = ramp(18, 100, 3);
            var e = estimate(series(values));
            // Within a couple of mg/dL of the last measurement; the filter is
            // smoothing, not extrapolating past it.
            Math.abs(e.level - values[values.length - 1]).should.be.below(4);
        });

        it('should report rate in the same units as delta', function () {
            // delta is mg/dL per 5 minutes. A 3 mg/dL per 5 min ramp must read
            // as ~3, not ~36 (per hour) and not ~0.6 (per minute).
            var raw = series(ramp(18, 100, 3));
            var gs = getLastGlucose(raw.map(function (g) { return Object.assign({}, g); }));
            gs.delta.should.be.within(2.5, 3.5);
            gs.estimate.rate.should.be.within(2.5, 3.5);
        });
    });

    describe('uncertainty', function () {

        it('should report finite, positive sigmas', function () {
            var e = estimate(series(flat(18, 120)));
            e.level_sigma.should.be.above(0);
            e.rate_sigma.should.be.above(0);
            isFinite(e.level_sigma).should.equal(true);
            isFinite(e.rate_sigma).should.equal(true);
        });

        it('should report a wider rate sigma when the entries are flagged noisy', function () {
            // Same values, different self-reported noise. The filter trusts the
            // flagged data less, which has to show up as uncertainty - this is
            // the information the binary `noise >= 3` check throws away.
            var clean = estimate(series(flat(18, 120), { noise: 1 }));
            var noisy = estimate(series(flat(18, 120), { noise: 4 }));
            noisy.rate_sigma.should.be.above(clean.rate_sigma);
            noisy.level_sigma.should.be.above(clean.level_sigma);
        });

        it('should shrink the rate sigma as more readings arrive', function () {
            var few = estimate(series(flat(4, 120)));
            var many = estimate(series(flat(18, 120)));
            many.rate_sigma.should.be.below(few.rate_sigma);
        });
    });

    describe('outlier rejection', function () {

        it('should reject a single spike without moving the level much', function () {
            var values = flat(18, 120);
            values[values.length - 1] = 210;        // one absurd reading

            var e = estimate(series(values));
            e.readings_rejected.should.equal(1);
            // The raw delta would be +90; the filter must not follow it.
            e.level.should.be.below(140);
        });

        it('should still follow a sustained change', function () {
            // Two strikes and the data wins: a departure that persists is the
            // truth arriving suddenly, and a filter that refuses to follow it
            // is worse than no filter at all.
            var values = flat(12, 120).concat([170, 180, 190, 200, 210, 220]);
            var e = estimate(series(values));
            e.level.should.be.above(190);
            e.rate.should.be.above(3);
        });

        it('should never reject two readings in a row', function () {
            var values = flat(10, 120).concat([200, 205, 210, 215, 220, 225, 230, 235]);
            var trace = estimate._internal.runFilter(
                estimate._internal.usableReadings(series(values), T0)
            );
            for (var i = 1; i < trace.length; i++) {
                (trace[i].rejected && trace[i - 1].rejected).should.equal(false);
            }
        });
    });

    describe('compression low detection', function () {

        it('should flag a drop that returns to its trajectory', function () {
            // Flat at 120, a 45 mg/dL dip over three readings, then back.
            var values = flat(10, 120)
                .concat([98, 78, 92, 118, 120, 121, 119, 120]);
            var e = estimate(series(values));
            e.compression_count.should.be.above(0);
            e.compression_recent.should.equal(true);
        });

        it('should not flag a genuine sustained fall', function () {
            // The same initial drop, but BG stays down. Nothing returns, so
            // there is no artefact - and the loop must treat this as real.
            var values = flat(10, 120)
                .concat([98, 78, 70, 64, 58, 54, 50, 48]);
            var e = estimate(series(values));
            e.compression_recent.should.equal(false);
            e.compression_count.should.equal(0);
        });

        it('should not flag a steady rise', function () {
            var e = estimate(series(ramp(18, 90, 4)));
            e.compression_count.should.equal(0);
            e.compression_recent.should.equal(false);
            e.compression_suspected.should.equal(false);
        });

        it('should mark an unresolved drop as suspected rather than confirmed', function () {
            // The dip is the newest data; there has been no time for a return,
            // so the hypothesis is open. Reporting it as confirmed would be a
            // claim the data cannot support yet.
            var values = flat(14, 120).concat([100, 80, 72, 70]);
            var e = estimate(series(values));
            e.compression_suspected.should.equal(true);
            e.compression_recent.should.equal(false);
        });

        it('should not flag flat data', function () {
            var e = estimate(series(flat(18, 120)));
            e.compression_count.should.equal(0);
            e.compression_suspected.should.equal(false);
        });
    });

    describe('sensor warmup detection', function () {

        it('should detect a long gap as a session start', function () {
            // 40-minute hole partway through, then fresh readings.
            var e = estimate(series(flat(14, 120), { gapBefore: 7, gapMinutes: 40 }));
            e.warmup.should.equal(true);
            e.warmup_reason.should.equal('session_gap');
            e.warmup_minutes.should.be.above(0);
        });

        it('should not report warmup for evenly spaced readings', function () {
            var e = estimate(series(flat(18, 120)));
            e.warmup.should.equal(false);
            should(e.warmup_reason).equal(null);
        });

        it('should treat a calibration record as a session start', function () {
            var data = series(flat(6, 120));
            data.push({ date: T0 - 40 * 60000, type: 'cal', device: 'test' });
            var e = estimate(data);
            e.warmup.should.equal(true);
            e.warmup_reason.should.equal('calibration');
        });

        it('should stop reporting warmup once the window has passed', function () {
            // Gap more than WARMUP_MINUTES ago, with readings running right up
            // to now: still a session start, no longer a reason to be careful.
            var e = estimate(series(flat(40, 120), { gapBefore: 10, gapMinutes: 40 }));
            e.warmup.should.equal(false);
        });

        it('should not infer a session start from a short array', function () {
            // A short array is ambiguous between a new sensor and a caller that
            // passed few entries, and only the caller knows which. Treating it
            // as a warmup would make the loop's aggression depend on how much
            // history its host hands it - which is not a property of the
            // patient. Asserted because an earlier draft did exactly that, and
            // it moved every replay scenario's metrics.
            var e = estimate(series(flat(5, 120)));
            e.warmup.should.equal(false);
            should(e.warmup_reason).equal(null);
        });
    });

    describe('input handling', function () {

        it('should accept entries that carry only sgv', function () {
            var data = series(ramp(18, 100, 2)).map(function (e) {
                return { date: e.date, sgv: e.sgv, device: e.device, type: 'sgv', noise: 1 };
            });
            estimate(data).rate.should.be.within(1.5, 2.5);
        });

        it('should ignore readings from a different device', function () {
            var data = series(flat(18, 120));
            // Interleave garbage from another transmitter.
            data.splice(3, 0, { date: data[3].date - 1000, sgv: 300, device: 'other', type: 'sgv', noise: 1 });
            var e = estimate(data);
            e.level.should.be.within(115, 125);
        });

        it('should not read past a calibration record', function () {
            var data = series(ramp(10, 100, 2));
            data.splice(4, 0, { date: data[4].date - 1000, type: 'cal', device: 'test' });
            var e = estimate(data);
            // Only the four readings newer than the cal remain.
            e.readings_used.should.equal(4);
        });

        it('should drop 38 mg/dL error codes', function () {
            var values = flat(18, 120);
            var data = series(values);
            data[5].sgv = 38;
            data[5].glucose = 38;
            var e = estimate(data);
            e.readings_used.should.equal(17);
            e.level.should.be.within(115, 125);
        });

        it('should ignore readings older than the window', function () {
            var e = estimate(series(flat(60, 120)));
            // 90-minute window at 5-minute spacing is 19 readings at most.
            e.span_minutes.should.be.belowOrEqual(estimate.constants.WINDOW_MINUTES);
        });

        it('should collapse duplicate timestamps into one measurement', function () {
            var data = series(flat(10, 120));
            data.splice(1, 0, Object.assign({}, data[1], { sgv: 124, glucose: 124 }));
            var e = estimate(data);
            e.readings_used.should.equal(10);
        });

        it('should emit only finite numbers', function () {
            var e = estimate(series(ramp(18, 100, 3)));
            ['level', 'level_sigma', 'rate', 'rate_sigma', 'last_innovation'].forEach(function (k) {
                isFinite(e[k]).should.equal(true, k + ' is not finite: ' + e[k]);
            });
        });

        it('should not mutate the caller\'s entries', function () {
            var data = series(flat(10, 120));
            var before = JSON.stringify(data);
            estimate(data);
            JSON.stringify(data).should.equal(before);
        });
    });
});

describe('FR-05 glucose-get-last integration', function () {

    it('should leave every pre-FR-05 field untouched', function () {
        // The delta windows are computed by the original code path; the
        // estimator must be purely additive. These values are what the
        // pre-FR-05 implementation produces for this input.
        var gs = getLastGlucose(series(ramp(12, 100, 2)));
        gs.delta.should.equal(2);
        gs.short_avgdelta.should.equal(2);
        gs.long_avgdelta.should.equal(2);
        gs.glucose.should.equal(122);
        gs.noise.should.equal(1);
        gs.device.should.equal('test');
        gs.last_cal.should.equal(0);
    });

    it('should attach an estimate object', function () {
        var gs = getLastGlucose(series(flat(18, 120)));
        gs.estimate.should.be.an.Object();
        gs.estimate.should.have.property('rate');
        gs.estimate.should.have.property('rate_sigma');
        gs.estimate.should.have.property('level_sigma');
    });

    it('should attach null rather than a zeroed estimate when data is thin', function () {
        var gs = getLastGlucose(series([120]));
        should(gs.estimate).equal(null);
        // The pre-FR-05 fields still work.
        gs.glucose.should.equal(120);
    });

    it('should survive an array that would break the estimator', function () {
        // Whatever happens in the estimator, the caller must still get deltas.
        var gs = getLastGlucose([
            { date: T0, sgv: 120, device: 'x', noise: 1 }
            , { date: T0 - 300000, sgv: 118, device: 'x', noise: 1 }
        ]);
        gs.should.have.property('delta');
        gs.should.have.property('glucose');
    });
});

describe('FR-05 determine-basal integration', function () {

    // A plainly-above-target cycle with SMB available, so there is an SMB for
    // the guards to take away.
    function profileWith(extra) {
        return Object.assign({
            max_iob: 6
            , dia: 6
            , current_basal: 1
            , max_daily_basal: 1
            , max_basal: 4
            , min_bg: 100
            , max_bg: 100
            , sens: 50
            , carb_ratio: 10
            , enableSMB_always: true
            , enableUAM: true
            , maxSMBBasalMinutes: 30
            , maxUAMSMBBasalMinutes: 30
            , out_units: 'mg/dL'
            , model: '754'
            , threshold_setting: 70
            , isfProfile: { units: 'mg/dL', sensitivities: [{ offset: 0, sensitivity: 50, start: '00:00:00' }] }
        }, extra || {});
    }

    /*
      A minimal iob_data. `lastBolusTime` matters: without it determine-basal
      computes a NaN bolus age, the SMBInterval comparison is false, and no SMB
      is ever issued - which would make every assertion below pass for the wrong
      reason.
    */
    function fakeIob() {
        var iob = [{ iob: 0, activity: 0, basaliob: 0, bolussnooze: 0, netbasalinsulin: 0, hightempinsulin: 0 }];
        iob.iob = 0;
        iob.activity = 0;
        iob.lastBolusTime = T0 - 60 * 60000;
        return iob;
    }

    function runCycle(values, profileExtra) {
        var raw = series(values);
        var gs = getLastGlucose(raw.map(function (g) { return Object.assign({}, g); }));
        var iob = fakeIob();

        return determine(
            gs
            , { duration: 0, rate: 1, temp: 'absolute' }
            , iob
            , profileWith(profileExtra)
            , { ratio: 1 }
            , { mealCOB: 0, carbs: 0, boluses: 0, currentDeviation: 0, maxDeviation: 0, minDeviation: 0, slopeFromMaxDeviation: 0, slopeFromMinDeviation: 0, lastCarbTime: 0, bwFound: false }
            , tempBasalFunctions
            , { microBolusAllowed: true, currentTime: new Date(T0) }
        );
    }

    // Flat at 160, then a dip-and-return: above target throughout, so SMB is
    // on the table, and the recovery from the dip is the part that earns one.
    var COMPRESSION = flat(10, 160).concat([138, 118, 132, 158, 160, 161, 159, 160]);
    var CLEAN = flat(18, 160);
    var GAPPED_OPTS = { gapBefore: 7, gapMinutes: 40 };

    function limits(rT) { return (rT.decision && rT.decision.limits_hit) || []; }

    it('should record estimator telemetry even when the feature is off', function () {
        // Observable before it is trusted: this is what makes a shadow-mode
        // rollout possible without shipping a behaviour change first.
        var rT = runCycle(CLEAN);
        rT.decision.glucose.should.be.an.Object();
        rT.decision.glucose.estimator_active.should.equal(false);
        rT.decision.glucose.should.have.property('rate');
        rT.decision.glucose.should.have.property('rate_sigma');
    });

    it('should mark the estimator active when the preference is on', function () {
        var rT = runCycle(CLEAN, { enableGlucoseEstimator: true });
        rT.decision.glucose.estimator_active.should.equal(true);
    });

    it('should not hit the compression guard when the feature is off', function () {
        var rT = runCycle(COMPRESSION);
        rT.decision.glucose.compression_recent.should.equal(true);   // it was seen
        limits(rT).indexOf('compression_guard').should.equal(-1);    // and ignored
    });

    it('should hit the compression guard when the feature is on', function () {
        var rT = runCycle(COMPRESSION, { enableGlucoseEstimator: true });
        limits(rT).indexOf('compression_guard').should.be.above(-1);
        rT.decision.inputs.enableSMB.should.equal(true);  // was on before the guard
        rT.reason.should.match(/compression low/);
    });

    it('should not hit the warmup guard when the feature is off', function () {
        var raw = series(CLEAN, GAPPED_OPTS);
        var gs = getLastGlucose(raw.map(function (g) { return Object.assign({}, g); }));
        gs.estimate.warmup.should.equal(true);   // the gap was seen

        var iob = fakeIob();

        var rT = determine(
            gs
            , { duration: 0, rate: 1, temp: 'absolute' }
            , iob
            , profileWith()
            , { ratio: 1 }
            , { mealCOB: 0, carbs: 0, boluses: 0, currentDeviation: 0, maxDeviation: 0, minDeviation: 0, slopeFromMaxDeviation: 0, slopeFromMinDeviation: 0, lastCarbTime: 0, bwFound: false }
            , tempBasalFunctions
            , { microBolusAllowed: true, currentTime: new Date(T0) }
        );

        limits(rT).indexOf('warmup_guard').should.equal(-1);         // and ignored
    });

    it('should hit the warmup guard after a data gap when the feature is on', function () {
        var raw = series(CLEAN, GAPPED_OPTS);
        var gs = getLastGlucose(raw.map(function (g) { return Object.assign({}, g); }));
        gs.estimate.warmup.should.equal(true);

        var iob = fakeIob();

        var rT = determine(
            gs
            , { duration: 0, rate: 1, temp: 'absolute' }
            , iob
            , profileWith({ enableGlucoseEstimator: true })
            , { ratio: 1 }
            , { mealCOB: 0, carbs: 0, boluses: 0, currentDeviation: 0, maxDeviation: 0, minDeviation: 0, slopeFromMaxDeviation: 0, slopeFromMinDeviation: 0, lastCarbTime: 0, bwFound: false }
            , tempBasalFunctions
            , { microBolusAllowed: true, currentTime: new Date(T0) }
        );

        limits(rT).indexOf('warmup_guard').should.be.above(-1);
        rT.reason.should.match(/sensor warmup/);
    });

    it('should stop the SMB before it is sized', function () {
        /*
          Asserted via limits_hit rather than rT.units, because a hand-built
          iob_data cannot produce an SMB at all: the prediction arrays fail to
          build ("Problem with iobArray"), minPredBG stays 999, and the cascade
          takes a high-temp branch instead. That is a property of the fixture,
          not of the guard.

          What the fixture *can* show is where each run stopped. The off run
          reaches SMB sizing and is capped by maxSMBBasalMinutes; the on run
          never gets there, because enableSMB was already false. The claim that
          a dose which would have been delivered is not delivered belongs at the
          replay layer, where iob is real - and it is measured there, as a
          3.36 -> 1.58 U drop in SMB units across twelve seeds.
        */
        var off = runCycle(COMPRESSION);
        var on = runCycle(COMPRESSION, { enableGlucoseEstimator: true });

        limits(off).indexOf('maxSMBBasalMinutes').should.be.above(
            -1, 'the off run must reach SMB sizing, or this proves nothing');
        limits(on).indexOf('maxSMBBasalMinutes').should.equal(-1);
        limits(on).indexOf('compression_guard').should.be.above(-1);

        // Both still dose basal: the guard withholds the bolus, it does not
        // stop the loop the way `noise >= 3` does.
        on.rate.should.equal(off.rate);
        on.duration.should.equal(off.duration);
    });

    it('should leave a clean cycle completely alone', function () {
        var off = runCycle(CLEAN);
        var on = runCycle(CLEAN, { enableGlucoseEstimator: true });
        (on.units || 0).should.equal(off.units || 0);
        on.rate.should.equal(off.rate);
        on.duration.should.equal(off.duration);
        on.decision.branch.should.equal(off.decision.branch);
    });

    it('should tolerate a glucose_status with no estimate at all', function () {
        // Any caller that builds glucose_status by hand, which every pre-FR-05
        // test fixture does.
        var iob = fakeIob();

        var rT = determine(
            { glucose: 160, delta: 2, short_avgdelta: 2, long_avgdelta: 2, date: T0, noise: 1, device: 'test' }
            , { duration: 0, rate: 1, temp: 'absolute' }
            , iob
            , profileWith({ enableGlucoseEstimator: true })
            , { ratio: 1 }
            , { mealCOB: 0, carbs: 0, boluses: 0, currentDeviation: 0, maxDeviation: 0, minDeviation: 0, slopeFromMaxDeviation: 0, slopeFromMinDeviation: 0, lastCarbTime: 0, bwFound: false }
            , tempBasalFunctions
            , { microBolusAllowed: true, currentTime: new Date(T0) }
        );

        should(rT.error).equal(undefined);
        should(rT.decision.glucose).equal(undefined);
        limits(rT).indexOf('compression_guard').should.equal(-1);
    });
});

describe('FR-05 replay acceptance', function () {
    // 24 twelve-hour replays per sweep; comfortably under two minutes alone,
    // but not when the whole suite is competing for the same core.
    this.timeout(900000);

    function withEstimator(scenario) {
        var copy = JSON.parse(JSON.stringify(scenario));
        copy.profile = Object.assign({}, copy.profile || {}, { enableGlucoseEstimator: true });
        return copy;
    }

    function summarize(scenario) {
        return metricsLib.summarize(engine.run(scenario).cycles);
    }

    /*
      Across seeds rather than on one, because the single-seed result is not
      evidence. compression-lows runs 144 samples, so one sample of time-below
      is 0.7 percentage points: a 0.7 -> 2.1 "regression" is two samples moving,
      which is noise. Only the aggregate over independent draws distinguishes a
      real effect from one draw's luck.
    */
    var sweepCache = {};

    function sweep(name, seeds) {
        // Each sweep is 2 x seeds full replays, so the four assertions below
        // share one. Without this the file alone runs ~100 twelve-hour
        // simulations and nobody runs the suite.
        var cacheKey = name + ':' + seeds.join(',');
        if (sweepCache[cacheKey]) { return sweepCache[cacheKey]; }

        var base = replay.loadScenario(name);
        var totals = { off: {}, on: {} };
        var lower = {};

        seeds.forEach(function (seed) {
            var off = JSON.parse(JSON.stringify(base));
            off.seed = seed;
            var a = summarize(off);
            var b = summarize(withEstimator(off));

            Object.keys(a).forEach(function (k) {
                if (typeof a[k] !== 'number') { return; }
                totals.off[k] = (totals.off[k] || 0) + a[k];
                totals.on[k] = (totals.on[k] || 0) + b[k];
                if (!lower[k]) { lower[k] = { lower: 0, higher: 0, same: 0 }; }
                if (b[k] < a[k]) { lower[k].lower++; }
                else if (b[k] > a[k]) { lower[k].higher++; }
                else { lower[k].same++; }
            });
        });

        Object.keys(totals.off).forEach(function (k) {
            totals.off[k] /= seeds.length;
            totals.on[k] /= seeds.length;
        });

        sweepCache[cacheKey] = { mean: totals, direction: lower, n: seeds.length };
        return sweepCache[cacheKey];
    }

    var SEEDS = [11, 23, 37, 41, 53, 61, 73, 89, 97, 101, 113, 127];

    it('should more than halve the insulin delivered into compression artefacts', function () {
        var r = sweep('compression-lows', SEEDS);

        // The body is flat, so every SMB here is a reaction to an artefact.
        r.mean.off.smb_units.should.be.above(2, 'the off run must react to the artefacts, or there is nothing to fix');
        r.mean.on.smb_units.should.be.below(r.mean.off.smb_units * 0.6);

        // Not one lucky draw: every seed, in the same direction.
        r.direction.smb_units.higher.should.equal(0);
        r.direction.smb_count.higher.should.equal(0);
        r.direction.smb_units.lower.should.equal(r.n);
    });

    it('should not pay for that with time below range', function () {
        var r = sweep('compression-lows', SEEDS);
        r.mean.on.tbr_54.should.be.belowOrEqual(r.mean.off.tbr_54);
        r.mean.on.tbr_70.should.be.belowOrEqual(r.mean.off.tbr_70 + 0.1);
        r.mean.on.tir_70_180.should.be.aboveOrEqual(r.mean.off.tir_70_180 - 0.1);
        r.direction.low_episodes.higher.should.equal(0);
    });

    it('should spend less time digging out of its own over-delivery', function () {
        // Zero-temping is what the loop does to undo an SMB it should not have
        // given. Less reactive insulin means less of it to undo, and this is
        // the clearest single sign that the guard is removing the right doses
        // rather than simply removing doses.
        var r = sweep('compression-lows', SEEDS);
        r.mean.on.zero_temp_minutes.should.be.below(r.mean.off.zero_temp_minutes);
        r.direction.zero_temp_minutes.higher.should.equal(0);
    });

    it('should not claim net insulin falls', function () {
        /*
          Recorded as a finding rather than asserted away.

          Net insulin goes slightly *up* with the estimator on (mean 0.30 ->
          0.34 U over these seeds), and that is the correct outcome, not a
          regression: the off run over-delivers SMB and then has to zero-temp
          to recover, so its net lands further *below* the scheduled basal that
          this flat body actually needs.

          The more general point is that "the guard only removes insulin on the
          cycle it fires" does not imply "less insulin overall". Removing a dose
          changes the BG trajectory, which changes every later decision. In a
          closed loop, local monotonicity in one input buys no monotonicity in
          the outcome - which is why the claims above are measured across seeds
          instead of argued from the guard's direction.
        */
        var r = sweep('compression-lows', SEEDS);
        r.mean.on.net_insulin.should.be.above(r.mean.off.net_insulin - 0.05);
    });

    it('should cut the hypoglycaemia the loop chases itself into on a noisy sensor', function () {
        /*
          The largest effect FR-05 has, and it was not the one the feature was
          built for.

          sensor-noise is a flat body behind a sensor with sd 12 mg/dL. Today
          the loop chases that noise: it reads a spurious rise, boluses, the
          noise reverts, and the patient is genuinely low. `noise >= 3` does not
          help, because simulated noise never sets that flag - and in the field
          it is the same story whenever a sensor is noisy without reporting it.

          The compression detector catches this because noise-driven excursions
          have the same signature as a compression artefact: a departure from
          the filtered trajectory that returns to it. That is not a coincidence
          or a happy accident - "moved away and came back" is what distinguishes
          an artefact from a trend, whatever the physical cause.
        */
        var r = sweep('sensor-noise', SEEDS);

        r.mean.on.tir_70_180.should.be.above(r.mean.off.tir_70_180 + 8);
        r.mean.on.tbr_70.should.be.below(r.mean.off.tbr_70 - 8);
        r.mean.on.tbr_54.should.be.below(r.mean.off.tbr_54 * 0.5);

        // Every seed, same direction - not one lucky draw.
        r.direction.tir_70_180.lower.should.equal(0);
        r.direction.tbr_70.higher.should.equal(0);
        r.direction.tbr_54.higher.should.equal(0);
    });

    it('should not fire at all on clean meal, dawn and exercise scenarios', function () {
        /*
          Specificity. A guard that withholds insulin is only useful if it stays
          silent when the data is fine: firing on a genuine meal rise would make
          it a slow-acting dosing cut, not an artefact detector.

          A meal rise, a dawn rise and an exercise fall all leave the filtered
          trajectory and do *not* come back to it, which is exactly what the
          detector tests for.
        */
        ['baseline-steady', 'dawn-phenomenon', 'meal-announced', 'meal-unannounced'
            , 'meal-fat-protein', 'exercise-no-temptarget', 'exercise-low-basal-headroom'
            , 'override-reduced-basal'].forEach(function (name) {
            var result = engine.run(withEstimator(replay.loadScenario(name)));
            var fired = 0;
            result.cycles.forEach(function (c) {
                var hit = (c.decision && c.decision.limits_hit) || [];
                if (hit.indexOf('compression_guard') > -1 || hit.indexOf('warmup_guard') > -1) { fired++; }
            });
            fired.should.equal(0, name + ': guards fired on ' + fired + ' cycles');
        });
    });

    it('should not degrade any existing scenario when switched on', function () {
        // Every pre-FR-05 scenario, estimator forced on. These are single-seed
        // runs, so the tolerance is one sample's worth of time-below rather
        // than zero - a tighter bound here would be asserting noise.
        replay.allScenarios().forEach(function (scenario) {
            if (scenario.name === 'compression-lows') { return; }   // swept above
            var off = summarize(scenario);
            var on = summarize(withEstimator(scenario));
            on.tbr_54.should.be.belowOrEqual(
                off.tbr_54 + 1
                , scenario.name + ': TBR<54 rose from ' + off.tbr_54 + ' to ' + on.tbr_54
            );
            on.tir_70_180.should.be.aboveOrEqual(
                off.tir_70_180 - 1.5
                , scenario.name + ': TIR fell from ' + off.tir_70_180 + ' to ' + on.tir_70_180
            );
        });
    });

    it('should populate the estimate on every cycle of a normal run', function () {
        var result = engine.run(replay.loadScenario('baseline-steady'));
        var withGlucose = result.cycles.filter(function (c) {
            return c.decision && c.decision.glucose;
        });
        // Early bail-out cycles carry no telemetry at all; the rest must.
        withGlucose.length.should.be.above(result.cycles.length * 0.9);
        withGlucose.forEach(function (c) {
            isFinite(c.decision.glucose.rate).should.equal(true);
            isFinite(c.decision.glucose.rate_sigma).should.equal(true);
        });
    });

    it('should track the delta it replaces, without copying it', function () {
        // If the filtered rate simply equalled `delta` the feature would be
        // pointless; if it were unrelated to it the filter would be broken.
        var result = engine.run(replay.loadScenario('meal-announced'));
        var pairs = result.cycles
            .filter(function (c) { return c.decision && c.decision.glucose && c.decision.inputs; })
            .map(function (c) { return [c.decision.inputs.delta, c.decision.glucose.rate]; });

        pairs.length.should.be.above(50);

        var identical = pairs.filter(function (p) { return p[0] === p[1]; }).length;
        identical.should.be.below(pairs.length * 0.5, 'filtered rate is just delta');

        var meanAbsDiff = pairs.reduce(function (sum, p) {
            return sum + Math.abs(p[0] - p[1]);
        }, 0) / pairs.length;
        meanAbsDiff.should.be.below(4, 'filtered rate has drifted away from reality');
    });
});
