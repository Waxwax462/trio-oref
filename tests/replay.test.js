'use strict';

var should = require('should');
var path = require('path');

var Patient = require('../lib/sim/patient');
var metrics = require('../lib/replay/metrics');
var engine = require('../lib/replay/engine');
var replay = require('../bin/oref0-replay');
var tempBasalFunctions = require('../lib/basal-set-temp');

var insulinProfile = { curve: 'rapid-acting', dia: 6, insulinPeakTime: 75, useCustomPeakTime: false };

function runHours(patient, hours, modifiers) {
    var t0 = new Date('2024-01-01T00:00:00.000Z');
    for (var i = 0; i < hours * 12; i++) {
        patient.step(new Date(t0.getTime() + i * 5 * 60000), 5, insulinProfile, modifiers || {});
    }
    return patient.bg;
}

describe('sim/patient', function () {

    it('should lower BG by one ISF per unit of insulin', function () {
        var p = new Patient({ bg: 200, isf: 50, csf: 5 });
        p.deliver(new Date('2024-01-01T00:00:00.000Z'), 1);
        var end = runHours(p, 8);
        // the whole unit is absorbed within DIA, so the total drop is one ISF
        Math.round(200 - end).should.be.within(48, 52);
    });

    it('should raise BG by grams x CSF for a meal', function () {
        var p = new Patient({ bg: 100, isf: 50, csf: 5 });
        p.eat(new Date('2024-01-01T00:00:00.000Z'), 30, 15, 180);
        var end = runHours(p, 8);
        Math.round(end - 100).should.be.within(147, 153);
    });

    it('should scale insulin effect with the sensitivity modifier', function () {
        var p = new Patient({ bg: 250, isf: 50, csf: 5 });
        p.deliver(new Date('2024-01-01T00:00:00.000Z'), 1);
        var end = runHours(p, 8, { isf_factor: 2 });
        Math.round(250 - end).should.be.within(96, 104);
    });

    it('should be deterministic for a given seed', function () {
        function sample(seed) {
            var p = new Patient({ bg: 120, isf: 50, csf: 5, noise_sd: 10, seed: seed });
            var out = [];
            for (var i = 0; i < 20; i++) { out.push(p.sensor()); }
            return out.join(',');
        }
        sample(7).should.equal(sample(7));
        sample(7).should.not.equal(sample(8));
    });

    it('should never report a sensor value outside the CGM range', function () {
        var p = new Patient({ bg: 30, isf: 50, csf: 5, noise_sd: 50, seed: 3 });
        for (var i = 0; i < 200; i++) {
            var sgv = p.sensor();
            sgv.should.be.within(39, 400);
        }
    });
});

describe('replay/metrics', function () {

    it('should compute time in range from the sensor series', function () {
        var cycles = [40, 60, 100, 200, 300].map(function (sgv) { return { sensor: sgv, bg: sgv }; });
        var s = metrics.summarize(cycles);
        s.samples.should.equal(5);
        s.tir_70_180.should.equal(20);
        s.tbr_70.should.equal(40);
        s.tbr_54.should.equal(20);
        s.tar_180.should.equal(40);
        s.tar_250.should.equal(20);
    });

    it('should count a low episode once until recovery', function () {
        var series = [100, 65, 60, 68, 85, 100, 64, 90];
        var s = metrics.summarize(series.map(function (sgv) { return { sensor: sgv }; }));
        s.low_episodes.should.equal(2);
    });

    it('should cap GRI at 100', function () {
        metrics.gri({ below54: 100, below70: 100, above180: 0, above250: 0 }).should.equal(100);
        metrics.gri({ below54: 0, below70: 0, above180: 0, above250: 0 }).should.equal(0);
    });
});

describe('replay/engine', function () {
    this.timeout(60000);

    var scenarios = replay.allScenarios();

    it('should ship at least one scenario', function () {
        scenarios.length.should.be.above(0);
    });

    it('should hold BG at target in the undisturbed baseline', function () {
        var scenario = replay.loadScenario('baseline-steady');
        var result = engine.run(scenario);
        var summary = metrics.summarize(result.cycles);
        summary.tir_70_180.should.be.above(95);
        summary.mean_bg.should.be.within(90, 115);
    });

    it('should reproduce a run exactly for the same scenario and seed', function () {
        var scenario = replay.loadScenario('meal-announced');
        var a = metrics.summarize(engine.run(scenario).cycles);
        var b = metrics.summarize(engine.run(scenario).cycles);
        JSON.stringify(a).should.equal(JSON.stringify(b));
    });

    scenarios.forEach(function (scenario) {
        describe(scenario.name, function () {
            this.timeout(60000);
            var result = engine.run(scenario);
            var summary = metrics.summarize(result.cycles);

            it('should complete every cycle without an algorithm error', function () {
                var errors = result.cycles.filter(function (c) { return c.error; });
                errors.should.have.length(0);
            });

            it('should never request an unusable rate, duration or SMB', function () {
                result.cycles.forEach(function (c) {
                    if (typeof c.rate !== 'undefined') {
                        isNaN(c.rate).should.equal(false);
                        c.rate.should.be.aboveOrEqual(0);
                        c.duration.should.be.within(0, 120);
                    }
                    if (c.units) {
                        isNaN(c.units).should.equal(false);
                        c.units.should.be.above(0);
                    }
                });
            });

            it('should stay within maxSafeBasal', function () {
                // recompute the cap from the same profile the engine built for that cycle
                result.cycles.forEach(function (c) {
                    if (typeof c.rate !== 'number') { return; }
                    var profile = engine.buildProfile(scenario, new Date(c.time), c.minutesIn);
                    var cap = tempBasalFunctions.getMaxSafeBasal(profile);
                    c.rate.should.be.belowOrEqual(cap + 1e-9);
                });
            });

            it('should stay within its recorded expectations', function () {
                var violations = replay.checkExpectations(scenario, summary);
                violations.should.have.length(0, violations.join('; '));
            });
        });
    });
});
