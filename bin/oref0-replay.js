#!/usr/bin/env node
'use strict';

/*
  oref0-replay — run the algorithm against simulation scenarios and report
  glucose/dosing metrics (FR-01).

  Usage:
    oref0-replay                               run every scenario in tests/scenarios
    oref0-replay --scenario meal-unannounced   run one scenario by name or path
    oref0-replay --json replay-out/run.json    also write the full per-cycle record
    oref0-replay --compare replay-out/base.json   diff metrics against an earlier run
    oref0-replay --check                       exit non-zero if a scenario's
                                               `expect` block is violated
    oref0-replay --branches                    print the decision-branch histogram
    oref0-replay --record                      rewrite each scenario's `expect`
                                               guardrails from the current run
    oref0-replay --verbose                     per-cycle trace, algorithm logs included
    oref0-replay --adaptive-state              carry FR-02 adaptation state between cycles
    oref0-replay --estimator                   force the FR-05 CGM estimator on for every scenario

  The simulated body is intentionally simple (see lib/sim/patient.js): absolute
  numbers are not clinical predictions. The purpose is comparing two algorithm
  versions on identical inputs, identical disturbances and identical seed.
*/

var fs = require('fs');
var path = require('path');
var engine = require('../lib/replay/engine');
var metrics = require('../lib/replay/metrics');

var SCENARIO_DIR = path.join(__dirname, '..', 'tests', 'scenarios');

function parseArgs(argv) {
    var opts = { scenarios: [], verbose: false, check: false, branches: false, record: false, json: null, compare: null, adaptiveState: false, estimator: false };
    for (var i = 0; i < argv.length; i++) {
        var arg = argv[i];
        if (arg === '--scenario' || arg === '-s') { opts.scenarios.push(argv[++i]); }
        else if (arg === '--json') { opts.json = argv[++i]; }
        else if (arg === '--compare') { opts.compare = argv[++i]; }
        else if (arg === '--verbose' || arg === '-v') { opts.verbose = true; }
        else if (arg === '--check') { opts.check = true; }
        else if (arg === '--record') { opts.record = true; }
        else if (arg === '--branches') { opts.branches = true; }
        else if (arg === '--adaptive-state') { opts.adaptiveState = true; }
        else if (arg === '--estimator') { opts.estimator = true; }
        else if (arg === '--help' || arg === '-h') { opts.help = true; }
        else { opts.scenarios.push(arg); }
    }
    return opts;
}

function loadScenario(nameOrPath) {
    var file = nameOrPath;
    if (!fs.existsSync(file)) { file = path.join(SCENARIO_DIR, nameOrPath + '.json'); }
    if (!fs.existsSync(file)) { throw new Error('Scenario not found: ' + nameOrPath); }
    var scenario = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.defineProperty(scenario, '__file', { value: file, enumerable: false });
    return scenario;
}

function allScenarios() {
    return fs.readdirSync(SCENARIO_DIR)
        .filter(function (f) { return f.endsWith('.json'); })
        .sort()
        .map(function (f) { return loadScenario(path.join(SCENARIO_DIR, f)); });
}

/*
  `expect` in a scenario is a safety floor, not a target: it exists so CI notices
  when a change makes a scenario worse, not to encode the current numbers.
*/
function checkExpectations(scenario, summary) {
    var expect = scenario.expect || {};
    var failures = [];
    if (typeof expect.tir_min === 'number' && summary.tir_70_180 < expect.tir_min) {
        failures.push('TIR ' + summary.tir_70_180 + '% < required ' + expect.tir_min + '%');
    }
    if (typeof expect.tbr_70_max === 'number' && summary.tbr_70 > expect.tbr_70_max) {
        failures.push('TBR<70 ' + summary.tbr_70 + '% > allowed ' + expect.tbr_70_max + '%');
    }
    if (typeof expect.tbr_54_max === 'number' && summary.tbr_54 > expect.tbr_54_max) {
        failures.push('TBR<54 ' + summary.tbr_54 + '% > allowed ' + expect.tbr_54_max + '%');
    }
    if (typeof expect.tar_180_max === 'number' && summary.tar_180 > expect.tar_180_max) {
        failures.push('TAR>180 ' + summary.tar_180 + '% > allowed ' + expect.tar_180_max + '%');
    }
    if (typeof expect.insulin_per_day_max === 'number' && summary.insulin_per_day > expect.insulin_per_day_max) {
        failures.push('insulin/day ' + summary.insulin_per_day + ' > allowed ' + expect.insulin_per_day_max);
    }
    return failures;
}

/*
  Re-record the guardrails from a run. Margins are deliberately one-sided: a
  metric may not get worse than the recorded value plus a small allowance, and
  the allowance is relative to the magnitude so it also works for the negative
  net-insulin figures a zero-temping scenario produces.
*/
function recordExpectations(scenario, summary, file) {
    function worseAllowed(value, slack) {
        return Math.round((value + Math.max(slack, 0.25 * Math.abs(value))) * 100) / 100;
    }
    scenario.expect = {
        tir_min: Math.max(0, Math.round(summary.tir_70_180) - 3)
        , tbr_70_max: worseAllowed(summary.tbr_70, 3)
        , tbr_54_max: worseAllowed(summary.tbr_54, 1)
        , tar_180_max: worseAllowed(summary.tar_180, 5)
        , insulin_per_day_max: worseAllowed(summary.insulin_per_day, 1)
    };
    scenario.expect_note = 'Status-quo guardrails recorded with `oref0-replay --record`, not clinical '
        + 'targets. They exist so CI notices a regression; tighten them when a change actually improves '
        + 'the scenario, and re-record only with the reason stated in the commit message.';
    scenario.measured_baseline = {
        tir_70_180: summary.tir_70_180
        , tbr_70: summary.tbr_70
        , tbr_54: summary.tbr_54
        , tar_180: summary.tar_180
        , gri: summary.gri
        , smb_count: summary.smb_count
        , insulin_per_day: summary.insulin_per_day
        , carbs_req_events: summary.carbs_req_events
    };
    fs.writeFileSync(file, JSON.stringify(scenario, null, 2) + '\n');
}

function diffLine(label, now, before) {
    if (typeof before !== 'number') { return null; }
    var delta = Math.round((now - before) * 10) / 10;
    var sign = delta > 0 ? '+' : '';
    return '    ' + label + ': ' + before + ' -> ' + now + ' (' + sign + delta + ')';
}

function main() {
    var opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        process.stdout.write(fs.readFileSync(__filename, 'utf8').split('*/')[0].split('/*')[1] + '\n');
        return 0;
    }

    var scenarios = opts.scenarios.length ? opts.scenarios.map(loadScenario) : allScenarios();
    var baseline = opts.compare ? JSON.parse(fs.readFileSync(opts.compare, 'utf8')) : null;
    var report = { generated_at: new Date().toISOString(), runs: {} };
    var failed = 0;

    scenarios.forEach(function (scenario) {
        /*
          FR-05: --estimator switches the CGM estimator on for scenarios that do
          not declare it, so the same scenario can be run both ways and diffed
          with --compare. Without the flag every pre-FR-05 scenario stays on the
          pre-FR-05 path, which keeps it usable as the reference.
        */
        if (opts.estimator) {
            scenario = Object.assign({}, scenario, {
                profile: Object.assign({}, scenario.profile || {}, { enableGlucoseEstimator: true })
            });
        }
        var result = engine.run(scenario, { verbose: opts.verbose, adaptiveState: opts.adaptiveState });
        var summary = metrics.summarize(result.cycles);
        report.runs[scenario.name] = { summary: summary, cycles: result.cycles };

        process.stdout.write('\n' + scenario.name + '\n');
        if (scenario.description) { process.stdout.write('  (' + scenario.description + ')\n'); }
        process.stdout.write(metrics.formatTable(summary) + '\n');

        var errors = result.cycles.filter(function (c) { return c.error; });
        if (errors.length) {
            process.stdout.write('  !! ' + errors.length + ' cycles returned an error, first: ' + errors[0].error + '\n');
            failed++;
        }

        if (opts.branches) {
            var hist = metrics.branchHistogram(result.cycles);
            process.stdout.write('  decision branches:\n');
            Object.keys(hist).sort(function (a, b) { return hist[b] - hist[a]; }).slice(0, 10).forEach(function (k) {
                process.stdout.write('    ' + String(hist[k]).padStart(4) + '  ' + k + '\n');
            });
        }

        if (baseline && baseline.runs && baseline.runs[scenario.name]) {
            var before = baseline.runs[scenario.name].summary;
            process.stdout.write('  vs baseline:\n');
            ['tir_70_180', 'tbr_70', 'tbr_54', 'tar_180', 'gri', 'insulin_per_day', 'smb_count'].forEach(function (key) {
                var line = diffLine(key, summary[key], before[key]);
                if (line) { process.stdout.write(line + '\n'); }
            });
        }

        if (opts.record && scenario.__file) {
            recordExpectations(scenario, summary, scenario.__file);
            process.stdout.write('  recorded guardrails in ' + path.relative(process.cwd(), scenario.__file) + '\n');
        }

        if (opts.check) {
            var violations = checkExpectations(scenario, summary);
            violations.forEach(function (v) { process.stdout.write('  FAIL ' + v + '\n'); });
            if (violations.length) { failed++; }
        }
    });

    if (opts.json) {
        fs.mkdirSync(path.dirname(opts.json), { recursive: true });
        fs.writeFileSync(opts.json, JSON.stringify(report, null, 1));
        process.stdout.write('\nwrote ' + opts.json + '\n');
    }

    if (opts.check) {
        process.stdout.write('\n' + (failed ? failed + ' scenario(s) failed expectations' : 'all scenarios within expectations') + '\n');
    }
    return failed ? 1 : 0;
}

/* istanbul ignore next */
if (!module.parent) {
    process.exit(main());
}

module.exports = {
    main: main
    , loadScenario: loadScenario
    , allScenarios: allScenarios
    , checkExpectations: checkExpectations
    , recordExpectations: recordExpectations
};
