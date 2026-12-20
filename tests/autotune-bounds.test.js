'use strict';

require('should');

var tune = require('../lib/autotune/index.js');

// Autotune had no test coverage at all before this file. These tests cover one thing:
// that the tuning corridor (autosens_min..autosens_max around the pump profile) actually
// holds. They are deliberately written against *repeated* runs, because a single run is
// damped to 20% of the proposed change and therefore cannot reveal a missing bound.

function basalProfile(rate) {
    var out = [];
    for (var h = 0; h < 24; h++) {
        out.push({ start: (h < 10 ? '0' : '') + h + ':00:00', minutes: h * 60, rate: rate, i: h });
    }
    return out;
}

function profile(over) {
    return Object.assign({
        isfProfile: { sensitivities: [ { sensitivity: 50, offset: 0, x: 0 } ] }
        , carb_ratio: 10
        , dia: 6
        , insulinPeakTime: 75
        , curve: 'rapid-acting'
        , useCustomPeakTime: false
        , min_5m_carbimpact: 8
        , autosens_max: 1.2
        , autosens_min: 0.7
        , basalprofile: basalProfile(1.0)
    }, over || {});
}

// CR data describing meals that each took 10 U for 20 g, i.e. a carb ratio of 2 g/U.
// Against a pump CR of 10 that is far outside the corridor in the "needs less CR" direction.
function preppedDemandingCR(gramsPerUnit) {
    var crData = [];
    for (var i = 0; i < 12; i++) {
        crData.push({
            CRInitialIOB: 0, CRInitialBG: 100, CRInitialCarbTime: 0
            , CRInsulin: 10, CRCarbs: 10 * gramsPerUnit
            , CREndIOB: 0, CREndBG: 100, CRGapTime: 10800000
        });
    }
    return {
        CSFGlucoseData: [], ISFGlucoseData: [], basalGlucoseData: []
        , CRData: crData
        // undefined, not []: an empty array is truthy, and autotune reads diaDeviations[2]
        // behind a plain `if (diaDeviations)` guard.
        , diaDeviations: undefined, peakDeviations: undefined
    };
}

// Run autotune `n` times, feeding each night's output back in as the next night's
// previousAutotune, which is how the nightly job actually uses it.
function nightlyRuns(n, pumpOver, prepped) {
    var prev = profile();
    var carbRatios = [];
    for (var d = 0; d < n; d++) {
        prev = tune({
            preppedGlucose: prepped || preppedDemandingCR(2)
            , previousAutotune: prev
            , pumpProfile: profile(pumpOver)
        });
        carbRatios.push(prev.carb_ratio);
    }
    return carbRatios;
}

describe('autotune corridor bounds', function ( ) {

    it('should hold the CR floor across repeated runs', function ( ) {
        var seq = nightlyRuns(14);
        // 0.7 * pump CR of 10
        seq[seq.length - 1].should.be.greaterThanOrEqual(7);
        seq.forEach(function (cr) { cr.should.be.greaterThanOrEqual(7); });
    });

    it('should hold the CR floor when the pump profile carries no basalprofile', function ( ) {
        // The regression: these bounds were assigned inside the basal loop, which this
        // input skips, leaving every bound NaN and every comparison false.
        var seq = nightlyRuns(14, { basalprofile: undefined });
        seq.forEach(function (cr) { cr.should.be.greaterThanOrEqual(7); });
    });

    it('should tune identically with and without a pump basalprofile', function ( ) {
        // The bounds are not supposed to depend on the basal profile's presence at all.
        var withBasal = nightlyRuns(14);
        var withoutBasal = nightlyRuns(14, { basalprofile: undefined });
        withoutBasal.should.eql(withBasal);
    });

    it('should hold the CR ceiling across repeated runs', function ( ) {
        var seq = nightlyRuns(14, { }, preppedDemandingCR(40));
        // 1.2 * pump CR of 10
        seq.forEach(function (cr) { cr.should.be.lessThanOrEqual(12); });
    });

    it('should fall back to the default corridor when autosens_max is absent', function ( ) {
        var seq = nightlyRuns(14, { autosens_max: undefined, autosens_min: undefined });
        seq.forEach(function (cr) { cr.should.be.greaterThanOrEqual(7); });
    });

    it('should fall back rather than clamp to zero when a bound is null', function ( ) {
        // `typeof null !== 'undefined'` is true, so the old guard accepted null, and
        // `rate * null` is 0 -- which would clamp every tuned basal to zero.
        var seq = nightlyRuns(3, { autosens_min: null, autosens_max: null });
        seq.forEach(function (cr) { cr.should.be.greaterThanOrEqual(7); });
    });

    it('should not clamp tuned basals to zero when a bound is null', function ( ) {
        var out = tune({
            preppedGlucose: preppedDemandingCR(2)
            , previousAutotune: profile()
            , pumpProfile: profile({ autosens_min: null, autosens_max: null })
        });
        out.basalprofile.forEach(function (entry) {
            entry.rate.should.be.greaterThan(0);
        });
    });

    it('should respect a widened corridor when the user sets one', function ( ) {
        var narrow = nightlyRuns(14, { autosens_min: 0.7 });
        var wide = nightlyRuns(14, { autosens_min: 0.5 });
        // 0.5 * 10 = 5, so the wide run is allowed strictly further down than the narrow one.
        wide[wide.length - 1].should.be.lessThan(narrow[narrow.length - 1]);
        wide[wide.length - 1].should.be.greaterThanOrEqual(5);
    });

});
