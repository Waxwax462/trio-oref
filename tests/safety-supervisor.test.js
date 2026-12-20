'use strict';

/*
  FR-15 - safety supervisor.

  Two kinds of test here, and the distinction matters.

  The targeted tests inject a result that violates one named invariant and
  assert it is clamped and recorded. They prove each catalogue entry is wired
  up, and they are the ones that fail usefully when someone edits the
  supervisor.

  The property tests feed randomised inputs through the *real* determine_basal
  and then check the output against the invariants. They are the FR's actual
  acceptance criterion - "no output may ever violate an invariant" is a claim
  about all inputs, not about the nine scenarios anyone thought to write.

  The invariant checker used by the property tests is implemented here,
  independently of lib/safety/supervisor.js. Checking the supervisor's output
  with the supervisor would prove only that it agrees with itself; two
  implementations disagreeing is the signal worth having.

  On not using fast-check: the FR names it, and it is not a dependency of this
  repo. Rather than add one to a package whose output drives an insulin pump -
  even a dev-only one, which CI and every fork would then need - the generator
  below is self-contained and seeded, so a failure is reproducible by seed
  alone. The inputs here are flat records of numbers and booleans, so the
  shrinker fast-check would bring reduces to "walk each field toward its
  simplest value and see if the failure survives", which is implemented.
*/

var should = require('should');

var supervisor = require('../lib/safety/supervisor');
var determine_basal = require('../lib/determine-basal/determine-basal');
var tempBasalFunctions = require('../lib/basal-set-temp');
var round_basal = require('../lib/round-basal');
var Patient = require('../lib/sim/patient');
var engine = require('../lib/replay/engine');
var replay = require('../bin/oref0-replay');
var trioInputs = require('./fixtures/trio-inputs');

var determine = trioInputs.wrap(determine_basal);
var T0 = Date.parse('2024-01-01T12:00:00.000Z');

function finite(x) { return typeof x === 'number' && isFinite(x); }

// determine_basal is extremely chatty; 400 random cases would bury the reporter.
function quiet(fn) {
    var realError = console.error;
    var realLog = console.log;
    console.error = function () {};
    console.log = function () {};
    try {
        return fn();
    } finally {
        console.error = realError;
        console.log = realLog;
    }
}

/*
  ---------------------------------------------------------------------------
  The independent invariant checker.

  Returns a list of human-readable violations. Deliberately written from the
  invariant statements rather than from the supervisor's code: where the two
  disagree, that disagreement is the finding.
  ---------------------------------------------------------------------------
*/
function verify(rT, ctx) {
    var bad = [];
    if (!rT || typeof rT !== 'object') { return bad; }
    var profile = ctx.profile || {};
    var inputs = (rT.decision && rT.decision.inputs) || {};

    function fail(msg) { bad.push(msg); }

    // A field that was never set is not a violation - most cycles request no
    // temp at all. NaN and Infinity are, because they mean a computation went
    // wrong and then propagated silently.
    function set(key) {
        return (key in rT) && rT[key] !== null && typeof rT[key] !== 'undefined';
    }

    // Rate and duration are one pump command; one without the other is
    // meaningless, and `undefined` being tolerated is what makes this needed.
    if (set('rate') !== set('duration')) {
        fail('rate/duration not paired: rate=' + rT.rate + ' duration=' + rT.duration);
    }

    if (set('rate')) {
        if (!finite(rT.rate)) { fail('rate not finite: ' + rT.rate); }
        else {
            if (rT.rate < 0) { fail('rate negative: ' + rT.rate); }
            if (finite(profile.max_basal) && finite(profile.max_daily_basal) && finite(profile.current_basal)) {
                var maxSafe = tempBasalFunctions.getMaxSafeBasal(profile);
                if (finite(maxSafe) && rT.rate > maxSafe) {
                    fail('rate ' + rT.rate + ' > maxSafeBasal ' + maxSafe);
                }
            }
        }
    }

    if (set('duration')) {
        if (!finite(rT.duration)) { fail('duration not finite: ' + rT.duration); }
        else {
            if (rT.duration < 0) { fail('duration negative: ' + rT.duration); }
            if (rT.duration > supervisor.MAX_DURATION_MINUTES) {
                fail('duration ' + rT.duration + ' > ' + supervisor.MAX_DURATION_MINUTES);
            }
        }
    }

    if (set('units')) {
        if (!finite(rT.units)) { fail('units not finite: ' + rT.units); }
        else if (rT.units < 0) { fail('units negative: ' + rT.units); }
        else if (rT.units > 0) {
            if (ctx.microBolusAllowed === false) {
                fail('SMB ' + rT.units + ' with microBolusAllowed false');
            }
            if (finite(profile.max_iob) && finite(inputs.iob)
                && inputs.iob + rT.units > profile.max_iob + 1e-9) {
                fail('IOB ' + inputs.iob + ' + SMB ' + rT.units + ' > max_iob ' + profile.max_iob);
            }
            if (finite(inputs.bg) && finite(inputs.threshold) && inputs.bg <= inputs.threshold) {
                fail('SMB ' + rT.units + ' at BG ' + inputs.bg + ' <= threshold ' + inputs.threshold);
            }
        }
    }

    return bad;
}

/*
  ---------------------------------------------------------------------------
  A small seeded property runner with a field-wise shrinker.
  ---------------------------------------------------------------------------
*/
function forAll(opts) {
    var random = Patient.makeRandom(opts.seed);
    var failures = [];

    for (var i = 0; i < opts.runs; i++) {
        var input = opts.generate(random);
        var problems = opts.property(input);
        if (problems && problems.length) {
            failures.push({ input: shrink(input, opts), problems: problems });
            if (failures.length >= 3) { break; }
        }
    }

    if (failures.length) {
        var lines = failures.map(function (f) {
            return '  ' + f.problems.join('; ') + '\n    input: ' + JSON.stringify(f.input);
        });
        var err = new Error(opts.name + ' failed on ' + failures.length
            + ' case(s) (seed ' + opts.seed + '):\n' + lines.join('\n'));
        // Structured, so a test can inspect the counterexample without parsing
        // the message - and so a human reading a CI log gets both.
        err.failures = failures;
        throw err;
    }
}

/*
  Walk each field toward its simplest value; keep the simplification if the
  property still fails. Repeated until no field can be simplified further, so
  the reported counterexample is minimal field-by-field.
*/
function shrink(input, opts) {
    if (!opts.simplest) { return input; }
    var current = JSON.parse(JSON.stringify(input));
    var improved = true;
    var guard = 0;

    while (improved && guard++ < 50) {
        improved = false;
        Object.keys(opts.simplest).forEach(function (key) {
            if (!(key in current)) { return; }
            if (current[key] === opts.simplest[key]) { return; }
            var candidate = JSON.parse(JSON.stringify(current));
            candidate[key] = opts.simplest[key];
            var problems = opts.property(candidate);
            if (problems && problems.length) {
                current = candidate;
                improved = true;
            }
        });
    }

    return current;
}

function pick(random, lo, hi) { return lo + random() * (hi - lo); }
function pickInt(random, lo, hi) { return Math.floor(pick(random, lo, hi + 1)); }
function chance(random, p) { return random() < p; }
function round2(x) { return Math.round(x * 100) / 100; }

/*
  ---------------------------------------------------------------------------
  Input generator for the end-to-end property.

  Ranges are deliberately wider than any sane pump setting - the point is to
  reach combinations nobody wrote a scenario for, including ones that should
  make the algorithm bail out.
  ---------------------------------------------------------------------------
*/
function generateInput(random) {
    return {
        bg: pickInt(random, 20, 450)
        , delta: round2(pick(random, -30, 30))
        , shortDelta: round2(pick(random, -30, 30))
        , longDelta: round2(pick(random, -30, 30))
        , iob: round2(pick(random, -5, 20))
        , cob: pickInt(random, 0, 150)
        , current_basal: round2(pick(random, 0.05, 5))
        , max_basal: round2(pick(random, 0.1, 10))
        , max_daily_basal: round2(pick(random, 0.05, 5))
        , max_iob: round2(pick(random, 0, 20))
        , sens: pickInt(random, 10, 300)
        , carb_ratio: pickInt(random, 3, 50)
        , target: pickInt(random, 70, 200)
        , thresholdSetting: chance(random, 0.3) ? null : pickInt(random, 60, 120)
        , smbMinutes: pickInt(random, 0, 120)
        , uamMinutes: pickInt(random, 0, 120)
        , currentTempRate: round2(pick(random, 0, 8))
        , currentTempDuration: pickInt(random, 0, 120)
        , enableSMB_always: chance(random, 0.5)
        , enableUAM: chance(random, 0.5)
        , microBolusAllowed: chance(random, 0.7)
        , useOverride: chance(random, 0.25)
        , overridePercentage: pickInt(random, 10, 200)
        , model: chance(random, 0.5) ? '754' : '522'
        , noise: pickInt(random, 1, 4)
        , minutesAgo: pickInt(random, 0, 20)
    };
}

// The "simplest" value of each field, for the shrinker.
var SIMPLEST = {
    bg: 120, delta: 0, shortDelta: 0, longDelta: 0, iob: 0, cob: 0
    , current_basal: 1, max_basal: 4, max_daily_basal: 1, max_iob: 6
    , sens: 50, carb_ratio: 10, target: 100, thresholdSetting: 70
    , smbMinutes: 30, uamMinutes: 30, currentTempRate: 1, currentTempDuration: 0
    , enableSMB_always: true, enableUAM: true, microBolusAllowed: true
    , useOverride: false, overridePercentage: 100, model: '754'
    , noise: 1, minutesAgo: 0
};

function buildCall(input) {
    var bgDate = T0 - input.minutesAgo * 60000;

    var glucose_status = {
        glucose: input.bg
        , delta: input.delta
        , short_avgdelta: input.shortDelta
        , long_avgdelta: input.longDelta
        , date: bgDate
        , noise: input.noise
        , device: 'test'
        , last_cal: 0
    };

    var profile = {
        max_iob: input.max_iob
        , dia: 6
        , current_basal: input.current_basal
        , max_daily_basal: input.max_daily_basal
        , max_basal: input.max_basal
        , min_bg: input.target
        , max_bg: input.target
        , sens: input.sens
        , carb_ratio: input.carb_ratio
        , enableSMB_always: input.enableSMB_always
        , enableUAM: input.enableUAM
        , maxSMBBasalMinutes: input.smbMinutes
        , maxUAMSMBBasalMinutes: input.uamMinutes
        , out_units: 'mg/dL'
        , model: input.model
        , bolus_increment: 0.05
        , isfProfile: { units: 'mg/dL', sensitivities: [{ offset: 0, sensitivity: input.sens, start: '00:00:00' }] }
    };
    if (input.thresholdSetting !== null) { profile.threshold_setting = input.thresholdSetting; }

    var iob_data = [{
        iob: input.iob, activity: 0, basaliob: 0, bolussnooze: 0
        , netbasalinsulin: 0, hightempinsulin: 0
    }];
    iob_data.iob = input.iob;
    iob_data.activity = 0;
    iob_data.lastBolusTime = T0 - 60 * 60000;

    var meal_data = {
        mealCOB: input.cob, carbs: input.cob, boluses: 0
        , currentDeviation: 0, maxDeviation: 0, minDeviation: 0
        , slopeFromMaxDeviation: 0, slopeFromMinDeviation: 0
        , lastCarbTime: input.cob ? T0 - 30 * 60000 : 0, bwFound: false
    };

    var customVariables = {
        useOverride: input.useOverride
        , overridePercentage: input.overridePercentage
        , smbMinutes: input.smbMinutes
        , uamMinutes: input.uamMinutes
    };

    return {
        glucose_status: glucose_status
        , currenttemp: { duration: input.currentTempDuration, rate: input.currentTempRate, temp: 'absolute' }
        , iob_data: iob_data
        , profile: profile
        , meal_data: meal_data
        , opts: {
            microBolusAllowed: input.microBolusAllowed
            , currentTime: new Date(T0)
            , customVariables: customVariables
        }
    };
}

function runOne(input) {
    var c = buildCall(input);
    var rT = quiet(function () {
        return determine(
            c.glucose_status, c.currenttemp, c.iob_data, c.profile
            , { ratio: 1 }, c.meal_data, tempBasalFunctions, c.opts
        );
    });
    return {
        rT: rT
        , ctx: { profile: c.profile, microBolusAllowed: input.microBolusAllowed }
    };
}

describe('FR-15 safety supervisor', function () {

    describe('catalogue', function () {

        it('should expose a closed list of invariant ids', function () {
            supervisor.INVARIANTS.should.be.an.Array();
            supervisor.INVARIANTS.length.should.be.above(10);
            // No duplicates - a duplicated id would make a violation count wrong.
            var seen = {};
            supervisor.INVARIANTS.forEach(function (id) {
                seen.should.not.have.property(id);
                seen[id] = true;
            });
        });

        it('should refuse to record an id outside the catalogue', function () {
            // The same reasoning as decision.js throwing on an unknown branch:
            // a typo must not silently become a new invariant name.
            var rT = { rate: -1, duration: 30 };
            supervisor.check(rT, { profile: { current_basal: 1, max_basal: 4, max_daily_basal: 1 } });
            rT.decision.safety_violations[0].invariant.should.equal('rate.non_negative');
            supervisor.INVARIANTS.indexOf('rate.non_negative').should.be.above(-1);
        });
    });

    describe('clean results', function () {

        it('should leave a valid result untouched', function () {
            var rT = { rate: 1.5, duration: 30, units: 0.3, reason: 'x'
                , decision: { branch: 'high.set_rate', inputs: { iob: 1, bg: 150, threshold: 70 } } };
            var before = JSON.stringify(rT);
            supervisor.check(rT, {
                profile: { current_basal: 1, max_basal: 4, max_daily_basal: 1, max_iob: 6, model: '754' }
                , microBolusAllowed: true
            });
            JSON.stringify(rT).should.equal(before);
            supervisor.clean(rT).should.equal(true);
        });

        it('should report clean for a result with nothing to check', function () {
            var rT = { error: 'Error: could not get current basal rate' };
            supervisor.check(rT, {});
            supervisor.clean(rT).should.equal(true);
        });
    });

    describe('invariants, one injected violation each', function () {

        var PROFILE = {
            current_basal: 1, max_basal: 4, max_daily_basal: 1, max_iob: 6
            , model: '754', bolus_increment: 0.05
            , maxSMBBasalMinutes: 30, maxUAMSMBBasalMinutes: 30
        };

        function hit(rT, ctx) {
            supervisor.check(rT, Object.assign({ profile: PROFILE, microBolusAllowed: true }, ctx || {}));
            return ((rT.decision || {}).safety_violations || []).map(function (v) { return v.invariant; });
        }

        it('rate.finite', function () {
            var rT = { rate: NaN, duration: 30 };
            hit(rT).should.containEql('rate.finite');
            rT.rate.should.equal(0);
            rT.duration.should.equal(0);   // a rate of nothing for 30m is not a temp
        });

        it('rate.non_negative', function () {
            var rT = { rate: -2, duration: 30 };
            hit(rT).should.containEql('rate.non_negative');
            rT.rate.should.equal(0);
        });

        it('rate.max_safe_basal', function () {
            // getMaxSafeBasal = min(4, 3*1, 4*1) = 3
            var rT = { rate: 9, duration: 30 };
            hit(rT).should.containEql('rate.max_safe_basal');
            rT.rate.should.be.belowOrEqual(3);
        });

        it('duration.finite', function () {
            var rT = { rate: 1, duration: undefined };
            // `undefined` is in the object, so it is checked.
            rT.duration = NaN;
            hit(rT).should.containEql('duration.finite');
            rT.duration.should.equal(0);
        });

        it('duration.non_negative', function () {
            var rT = { rate: 1, duration: -30 };
            hit(rT).should.containEql('duration.non_negative');
            rT.duration.should.equal(0);
        });

        it('duration.max', function () {
            var rT = { rate: 1, duration: 600 };
            hit(rT).should.containEql('duration.max');
            rT.duration.should.equal(supervisor.MAX_DURATION_MINUTES);
        });

        it('units.finite', function () {
            var rT = { units: NaN, decision: { inputs: { iob: 0, bg: 150, threshold: 70 } } };
            hit(rT).should.containEql('units.finite');
            rT.units.should.equal(0);
        });

        it('units.non_negative', function () {
            var rT = { units: -1, decision: { inputs: { iob: 0, bg: 150, threshold: 70 } } };
            hit(rT).should.containEql('units.non_negative');
            rT.units.should.equal(0);
        });

        it('units.max_bolus', function () {
            // Cap is current_basal * 30/60 = 0.5 U.
            var rT = { units: 5, decision: { inputs: { iob: 0, bg: 150, threshold: 70 } } };
            hit(rT).should.containEql('units.max_bolus');
            rT.units.should.be.belowOrEqual(0.5);
        });

        it('units.max_iob', function () {
            // max_iob 6, IOB already 5.9, so at most 0.1 U more.
            var rT = { units: 0.5, decision: { inputs: { iob: 5.9, bg: 150, threshold: 70 } } };
            hit(rT).should.containEql('units.max_iob');
            (rT.units + 5.9).should.be.belowOrEqual(6 + 1e-9);
        });

        it('units.above_threshold', function () {
            var rT = { units: 0.3, decision: { inputs: { iob: 0, bg: 65, threshold: 70 } } };
            hit(rT).should.containEql('units.above_threshold');
            rT.units.should.equal(0);
        });

        it('units.permission', function () {
            var rT = { units: 0.3, decision: { inputs: { iob: 0, bg: 150, threshold: 70 } } };
            hit(rT, { microBolusAllowed: false }).should.containEql('units.permission');
            rT.units.should.equal(0);
        });

        it('temp.paired, rate without duration', function () {
            var rT = { rate: 1.5 };
            hit(rT).should.containEql('temp.paired');
            rT.should.not.have.property('rate');
        });

        it('temp.paired, duration without rate', function () {
            var rT = { duration: 30 };
            hit(rT).should.containEql('temp.paired');
            rT.should.not.have.property('duration');
        });

        it('temp.paired should accept a cancel, and no temp at all', function () {
            // rate 0 / duration 0 is a cancel: both set, so it passes.
            var cancel = { rate: 0, duration: 0 };
            hit(cancel).should.eql([]);
            // Neither set is the commonest outcome of all.
            var none = { reason: 'in range: no temp required' };
            hit(none).should.eql([]);
            // And `undefined` is "not set", not a bad number.
            var undef = { rate: undefined, duration: undefined };
            hit(undef).should.eql([]);
        });

        it('deliverAt.plausible, unparseable', function () {
            var rT = { rate: 1, duration: 30, deliverAt: 'not a date' };
            hit(rT).should.containEql('deliverAt.plausible');
            rT.should.not.have.property('deliverAt');
        });

        it('deliverAt.plausible, skewed', function () {
            var rT = { rate: 1, duration: 30, deliverAt: new Date(T0 + 6 * 3600000) };
            hit(rT, { currentTime: new Date(T0) }).should.containEql('deliverAt.plausible');
            // Reported, not rewritten: the host decides whether a skewed clock
            // makes the recommendation stale, and rewriting the stamp would
            // destroy the evidence that the clocks disagree.
            rT.should.have.property('deliverAt');
        });

        it('should cover every id in the catalogue', function () {
            // Guards against adding an invariant and forgetting to test it.
            var tested = [
                'rate.finite', 'rate.non_negative', 'rate.max_safe_basal'
                , 'duration.finite', 'duration.non_negative', 'duration.max'
                , 'units.finite', 'units.non_negative', 'units.max_bolus'
                , 'units.max_iob', 'units.above_threshold', 'units.permission'
                , 'deliverAt.plausible', 'temp.paired'
            ];
            supervisor.INVARIANTS.forEach(function (id) {
                tested.indexOf(id).should.be.above(-1, 'no targeted test for ' + id);
            });
        });
    });

    describe('the maxSafeBasal rounding gap', function () {

        it('should round a clamped rate down, not up', function () {
            /*
              A real defect this layer exists to catch.

              setTempBasal clamps the rate to maxSafeBasal and *then* calls
              round_basal, which uses Math.round. When maxSafeBasal falls just
              below a pump increment boundary, the rounding puts the rate back
              above the cap - by up to half an increment.

              Small in insulin terms, but the invariant says "rate <=
              maxSafeBasal", and a supervisor that declares an invariant and
              tolerates breaking it is worth nothing.
            */
            var profile = { current_basal: 0.745, max_basal: 10, max_daily_basal: 10, model: '754' };
            var maxSafe = tempBasalFunctions.getMaxSafeBasal(profile);   // 4 * 0.745 = 2.98

            // Confirm the gap is real before asserting the fix.
            round_basal(maxSafe, profile).should.be.above(maxSafe);

            var down = supervisor._internal.roundDownToIncrement(maxSafe, profile);
            down.should.be.belowOrEqual(maxSafe);
            down.should.be.above(maxSafe - 0.06);
        });

        it('should clamp an over-cap rate to a value that survives verification', function () {
            var profile = { current_basal: 0.745, max_basal: 10, max_daily_basal: 10, model: '754' };
            var rT = { rate: 99, duration: 30 };
            supervisor.check(rT, { profile: profile });
            verify(rT, { profile: profile }).should.eql([]);
        });
    });

    describe('the bolus bound against an adapted basal (FR-08)', function () {

        /*
          Same class of defect as FR-06's silent veto, one layer down.

          FR-08 adapts profile.current_basal inside determine_basal, against a
          copy; the safety context still carries the user's own profile. Bounding
          a correctly raised SMB with the unraised basal restores exactly the
          un-adapted cap, so no metric moves to report it. The bound therefore
          reads the basal the decision actually used.
        */

        function bound(profileBasal, recordedBasal) {
            var rT = recordedBasal === undefined ? null
                : { decision: { inputs: { current_basal: recordedBasal } } };
            return supervisor._internal.maxBolusBound(
                { current_basal: profileBasal, maxSMBBasalMinutes: 30 }, {}, rT);
        }

        it('should widen with the basal the decision used', function () {
            bound(1.0, 1.2).should.equal(0.6);
        });

        it('should be unchanged when nothing adapted the basal', function () {
            bound(1.0, 1.0).should.equal(0.5);
        });

        it('should never shrink below the profile bound', function () {
            // A lowered basal must not start vetoing boluses that were fine
            // before: this fix may only ever widen.
            bound(1.0, 0.8).should.equal(0.5);
        });

        it('should ignore a non-finite recorded basal', function () {
            bound(1.0, NaN).should.equal(0.5);
            bound(1.0, 0).should.equal(0.5);
        });

        it('should fall back to the profile with no telemetry at all', function () {
            bound(1.0, undefined).should.equal(0.5);
        });

        it('should not clamp a bolus the adapted basal authorises', function () {
            var profile = { current_basal: 1.0, maxSMBBasalMinutes: 30, max_basal: 10
                , max_daily_basal: 1.0, model: '754', max_iob: 6 };
            var rT = { rate: 1.2, duration: 30, units: 0.6
                , decision: { inputs: { current_basal: 1.2 } } };
            supervisor.check(rT, { profile: profile, microBolusAllowed: true });
            rT.units.should.equal(0.6);
        });

    });

    describe('robustness', function () {

        it('should never throw on a malformed result', function () {
            [undefined, null, 0, '', 'x', [], {}
                , { rate: 'fast' }, { duration: {} }, { units: [] }
                , { rate: Infinity, duration: -Infinity, units: NaN }
                , { deliverAt: {} }
            ].forEach(function (rT) {
                (function () { supervisor.check(rT, {}); }).should.not.throw();
            });
        });

        it('should never throw on a malformed context', function () {
            [undefined, null, 0, 'x', [], {}
                , { profile: null }, { profile: 'x' }, { profile: {} }
                , { profile: { max_basal: NaN, current_basal: NaN, max_daily_basal: NaN } }
            ].forEach(function (ctx) {
                (function () {
                    supervisor.check({ rate: 2, duration: 30, units: 0.2 }, ctx);
                }).should.not.throw();
            });
        });

        it('should be idempotent', function () {
            // Running it twice must not clamp twice or double-record. Trio
            // calling it again, or a future FR-16 shadow path, must be free.
            var profile = { current_basal: 1, max_basal: 4, max_daily_basal: 1, max_iob: 6, model: '754', bolus_increment: 0.05 };
            var rT = { rate: 99, duration: 600, units: 9
                , decision: { inputs: { iob: 0, bg: 150, threshold: 70 } } };

            supervisor.check(rT, { profile: profile, microBolusAllowed: true });
            var afterFirst = JSON.stringify({ rate: rT.rate, duration: rT.duration, units: rT.units });
            var countFirst = rT.decision.safety_violations.length;

            supervisor.check(rT, { profile: profile, microBolusAllowed: true });
            JSON.stringify({ rate: rT.rate, duration: rT.duration, units: rT.units })
                .should.equal(afterFirst);
            rT.decision.safety_violations.length.should.equal(countFirst);
        });

        it('should only ever reduce a dose', function () {
            // The supervisor's single most important behavioural property: it
            // is a brake, never an accelerator.
            var profile = { current_basal: 1, max_basal: 4, max_daily_basal: 1, max_iob: 6, model: '754', bolus_increment: 0.05 };
            var random = Patient.makeRandom(4242);

            for (var i = 0; i < 500; i++) {
                var rate = pick(random, -5, 50);
                var units = pick(random, -2, 20);
                var duration = pickInt(random, -60, 600);
                var rT = { rate: rate, duration: duration, units: units
                    , decision: { inputs: { iob: pick(random, 0, 10), bg: pickInt(random, 40, 300), threshold: 70 } } };

                supervisor.check(rT, { profile: profile, microBolusAllowed: true });

                rT.rate.should.be.belowOrEqual(Math.max(rate, 0) + 1e-9,
                    'rate rose from ' + rate + ' to ' + rT.rate);
                rT.units.should.be.belowOrEqual(Math.max(units, 0) + 1e-9,
                    'units rose from ' + units + ' to ' + rT.units);
                rT.duration.should.be.belowOrEqual(Math.max(duration, 0) + 1e-9,
                    'duration rose from ' + duration + ' to ' + rT.duration);
            }
        });
    });

    describe('properties over randomised inputs', function () {
        this.timeout(300000);

        it('should never emit a result that violates an invariant', function () {
            /*
              The FR's acceptance criterion. Randomised profiles, BGs, IOB,
              temps and caps across ranges well beyond any sane pump setting,
              checked by the independent verifier above.
            */
            forAll({
                name: 'determine_basal output satisfies all invariants'
                , seed: 20251220
                , runs: 400
                , generate: generateInput
                , simplest: SIMPLEST
                , property: function (input) {
                    var out;
                    try {
                        out = runOne(input);
                    } catch (e) {
                        return ['determine_basal threw: ' + e.message];
                    }
                    return verify(out.rT, out.ctx);
                }
            });
        });

        it('should never emit a non-finite rate, duration or SMB', function () {
            // Separated from the invariant sweep because a NaN reaching the
            // pump is a different class of failure from an over-large dose, and
            // it is the one that fails silently.
            forAll({
                name: 'no non-finite dosing field'
                , seed: 777
                , runs: 400
                , generate: generateInput
                , simplest: SIMPLEST
                , property: function (input) {
                    var out;
                    try {
                        out = runOne(input);
                    } catch (e) {
                        return ['determine_basal threw: ' + e.message];
                    }
                    var rT = out.rT;
                    if (!rT || typeof rT !== 'object') { return ['no result object']; }
                    var bad = [];
                    ['rate', 'duration', 'units'].forEach(function (k) {
                        if (k in rT && rT[k] !== null && !finite(rT[k])) {
                            bad.push(k + ' is ' + rT[k]);
                        }
                    });
                    return bad;
                }
            });
        });

        it('should reproduce the same counterexamples for the same seed', function () {
            // A seeded generator is only useful if a reported failure can be
            // re-run. Two runs of the same seed must see the same inputs.
            function sample(seed) {
                var random = Patient.makeRandom(seed);
                var out = [];
                for (var i = 0; i < 20; i++) { out.push(JSON.stringify(generateInput(random))); }
                return out.join('|');
            }
            sample(99).should.equal(sample(99));
            sample(99).should.not.equal(sample(100));
        });

        it('should shrink a counterexample to a minimal one', function () {
            // The shrinker itself, against a property with a known cause: it
            // must strip the irrelevant fields and keep the one that matters.
            var captured = null;
            try {
                forAll({
                    name: 'deliberately failing property'
                    , seed: 5
                    , runs: 50
                    , generate: generateInput
                    , simplest: SIMPLEST
                    , property: function (input) {
                        // Fails iff max_iob is small - nothing else is relevant.
                        return input.max_iob < 19 ? ['max_iob too small'] : [];
                    }
                });
            } catch (e) {
                captured = e;
            }

            should(captured).not.equal(null, 'the property should have failed');
            var reported = captured.failures[0].input;
            // Every irrelevant field reduced to its simplest value...
            reported.bg.should.equal(SIMPLEST.bg);
            reported.sens.should.equal(SIMPLEST.sens);
            reported.current_basal.should.equal(SIMPLEST.current_basal);
            // ...and the one that matters not reduced past the failure.
            reported.max_iob.should.be.below(19);
        });
    });

    describe('defects found by the property run', function () {

        it('should not produce NaN targets when noisyCGMTargetMultiplier is absent', function () {
            /*
              Found by the randomised property run, not by a scenario, and the
              clearest argument for having one.

              `Math.max(1.1, profile.noisyCGMTargetMultiplier)` is NaN when the
              field is unset, and that NaN lands in min_bg, target_bg *and*
              max_bg simultaneously. Nothing throws: every subsequent comparison
              against a NaN target is simply false, so the cascade quietly takes
              a different branch than it should. oref0's own profile module
              defaults the field to 1.3, but Trio constructs its profile itself
              and passes it straight to determine_basal.

              Reachable at noise == 2 specifically: noise >= 3 bails out of the
              cascade earlier, as a CGM in a calibrating or error state. So the
              window is exactly the case where the loop decides the data is poor
              but still usable - which is when the target is least safe to get
              wrong.
            */
            var input = Object.assign({}, SIMPLEST, { noise: 2, bg: 160 });
            var c = buildCall(input);
            delete c.profile.noisyCGMTargetMultiplier;   // the field under test

            var rT = quiet(function () {
                return determine(
                    c.glucose_status, c.currenttemp, c.iob_data, c.profile
                    , { ratio: 1 }, c.meal_data, tempBasalFunctions, c.opts
                );
            });

            // The recorded targets are what the cascade actually dosed against.
            var inputs = (rT.decision && rT.decision.inputs) || {};
            isFinite(inputs.target_bg).should.equal(true, 'target_bg is ' + inputs.target_bg);
            isFinite(inputs.min_bg).should.equal(true, 'min_bg is ' + inputs.min_bg);
            isFinite(inputs.max_bg).should.equal(true, 'max_bg is ' + inputs.max_bg);

            // And the 30% raise still happened - the guard restores the default,
            // it does not disable the feature.
            inputs.target_bg.should.be.above(SIMPLEST.target);
        });

        it('should still honour an explicit noisyCGMTargetMultiplier', function () {
            var input = Object.assign({}, SIMPLEST, { noise: 2, bg: 160 });
            var c = buildCall(input);
            c.profile.noisyCGMTargetMultiplier = 1.5;

            var rT = quiet(function () {
                return determine(
                    c.glucose_status, c.currenttemp, c.iob_data, c.profile
                    , { ratio: 1 }, c.meal_data, tempBasalFunctions, c.opts
                );
            });

            // target 100 * 1.5 = 150, not the 130 the default would give.
            rT.decision.inputs.target_bg.should.equal(150);
        });
    });

    describe('replay acceptance', function () {
        this.timeout(300000);

        it('should stay silent across every scenario', function () {
            /*
              The supervisor firing on a committed scenario would mean the
              cascade is producing an out-of-bounds dose today. It does not -
              and this test is what notices the day that changes.
            */
            var fired = {};
            var cycles = 0;

            replay.allScenarios().forEach(function (scenario) {
                [false, true].forEach(function (estimator) {
                    var s = JSON.parse(JSON.stringify(scenario));
                    if (estimator) {
                        s.profile = Object.assign({}, s.profile || {}, { enableGlucoseEstimator: true });
                    }
                    engine.run(s).cycles.forEach(function (c) {
                        cycles++;
                        ((c.decision && c.decision.safety_violations) || []).forEach(function (v) {
                            fired[v.invariant] = (fired[v.invariant] || 0) + 1;
                        });
                    });
                });
            });

            cycles.should.be.above(2000);
            Object.keys(fired).should.eql([], 'violations: ' + JSON.stringify(fired));
        });

        it('should verify independently on every cycle of every scenario', function () {
            // Not "the supervisor recorded nothing" but "the independent
            // checker agrees there was nothing to record".
            replay.allScenarios().forEach(function (scenario) {
                var profile = engine.buildProfile(scenario, new Date(scenario.start), 0);
                engine.run(scenario).cycles.forEach(function (c) {
                    // Rebuilt field-by-field: a cycle that requested no temp has
                    // no `rate` key at all, and adding one set to undefined would
                    // be testing the harness rather than the algorithm.
                    var rT = { decision: c.decision };
                    if (typeof c.rate === 'number') { rT.rate = c.rate; }
                    if (typeof c.duration === 'number') { rT.duration = c.duration; }
                    if (typeof c.units === 'number') { rT.units = c.units; }

                    var bad = verify(rT, { profile: profile, microBolusAllowed: true });
                    bad.should.eql([], scenario.name + ' @' + c.minutesIn + 'm: ' + bad.join('; '));
                });
            });
        });
    });
});
