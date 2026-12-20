#!/usr/bin/env node

/*
  FR-08 - turn an autotune result into a bounded adaptation the loop may use.

  This is the nightly half of FR-08. oref0-autotune-core.js already produces a
  tuned profile; this reads that, compares it against the user's own profile, and
  writes the bounded factors into the adaptive_state that determine_basal reads.

  It deliberately does NOT write a profile. Nothing here edits the user's
  settings: the user's profile stays the anchor every corridor is measured from,
  and the adaptation is a separate, bounded, reversible layer on top. Deleting
  the adaptive_state returns the user to exactly their own settings, which is the
  property that makes applying autotune automatically defensible at all.

  Usage:
    oref0-autotune-adapt.js <autotune/glucose.json> <autotune/autotune.json> \
        <settings/profile.json> [--state=<adaptive_state.json>] [--output-file=<file>]

  <autotune/glucose.json>  prepped glucose, as fed to oref0-autotune-core.js.
                           Used only to count the evidence behind each quantity.
  <autotune/autotune.json> the tuned profile that oref0-autotune-core.js produced.
  <settings/profile.json>  the USER's profile. The anchor, not the tuned one.

  Released under MIT license. See the accompanying LICENSE.txt file for
  full terms and conditions.
*/

var adaptation = require('../lib/adaptation/autotune');
var stringify = require('json-stable-stringify');

/*
  Expected CGM readings over the window the tuning covers, used to turn a raw
  point count into a coverage fraction. autotune works on 5-minute glucose, so a
  fully covered day is 288 readings.
*/
var READINGS_PER_DAY = 288;

function countOf(value) {
    return Array.isArray(value) ? value.length : 0;
}

/*
  Evidence behind each tuned quantity, taken from the same prepped data autotune
  itself consumed. Counting the tuner's own inputs rather than inventing a
  separate measure means the gate cannot disagree with what was actually tuned.
*/
function evidenceFrom(prepped, days) {
    var basalPoints = countOf(prepped.basalGlucoseData);
    var isfPoints = countOf(prepped.ISFGlucoseData);
    var crPoints = countOf(prepped.CRData);
    var csfPoints = countOf(prepped.CSFGlucoseData);

    var window = Math.max(1, days);
    var expected = READINGS_PER_DAY * window;
    var seen = basalPoints + isfPoints + csfPoints;

    return {
        basal_points: basalPoints
        , isf_points: isfPoints
        , cr_points: crPoints
        , cgm_coverage: Math.min(1, seen / expected)
    };
}

if (!module.parent) {
    var argv = require('yargs')
        .usage("$0 <autotune/glucose.json> <autotune/autotune.json> <settings/profile.json> [--state=<adaptive_state.json>] [--output-file=<file>]")
        .option('state', {
            describe: 'Existing adaptive_state.json to carry forward'
            , default: null
        })
        .option('days', {
            describe: 'Days of history the tuning covers, for the coverage estimate'
            , default: 1
        })
        .option('output-file', {
            alias: 'o'
            , describe: 'File to write output'
            , default: null
        })
        .demand(3)
        .strict(true)
        .help('help');

    var params = argv.argv;
    var inputs = params._;

    var fs = require('fs');
    var prepped, learned, userProfile;
    try {
        prepped = JSON.parse(fs.readFileSync(inputs[0], 'utf8'));
        learned = JSON.parse(fs.readFileSync(inputs[1], 'utf8'));
        userProfile = JSON.parse(fs.readFileSync(inputs[2], 'utf8'));
    } catch (e) {
        console.log('{ "error": "Could not parse input data" }');
        return console.error("Could not parse input data: ", e);
    }

    /*
      A missing or unreadable state is not an error: it is the first run, or a
      state that was deliberately deleted to reset the adaptation. Either way the
      correct response is to start again from the user's profile, which is what
      passing null does.
    */
    var state = null;
    if (params.state) {
        try {
            var container = JSON.parse(fs.readFileSync(params.state, 'utf8'));
            if (container && container.sections && container.sections.autotune) {
                state = container.sections.autotune;
            }
        } catch (e) {
            console.error("No usable adaptive_state at " + params.state + "; starting from the user profile");
        }
    }

    var days = Number(params.days);
    if (!isFinite(days) || days <= 0) { days = 1; }

    var result = adaptation.evaluate(learned, userProfile, state, {
        now: Date.now()
        , evidence: evidenceFrom(prepped, days)
    });

    /*
      What this prints is the autotune SECTION, not a whole adaptive_state
      container. The caller merges it, because the container also carries sections
      owned by the live loop (the CGM filter, the meal detector), and a nightly job
      must not overwrite those with whatever it happened to read earlier.
    */
    var output = {
        autotune: result.state
        , summary: {
            actionable: result.actionable
            , reason: result.reason
            , basal_factor: result.basal_factor
            , isf_factor: result.isf_factor
            , cr_factor: result.cr_factor
            , confidence: result.confidence
            , basal: result.basal
            , isf: result.isf
            , cr: result.cr
        }
    };

    if (params["output-file"]) {
        fs.writeFileSync(params["output-file"], stringify(output, { space: '   ' }));
    } else {
        console.log(stringify(output, { space: '   ' }));
    }

    if (result.actionable) {
        console.error("Adaptation: ISF x" + result.isf_factor
            + ", CR x" + result.cr_factor
            + " (confidence " + result.confidence + ")");
        /*
          Printed hour by hour, and only for the hours that actually moved. A
          single average factor is not what this applies - it was measured and
          found to do nothing on a time-of-day mismatch, which is the kind
          autotune mostly finds - so printing one average would misdescribe what
          was written.
        */
        if (Array.isArray(result.basal_factors)) {
            var moved = [];
            result.basal_factors.forEach(function (factor, hour) {
                if (factor !== 1) {
                    moved.push((hour < 10 ? '0' : '') + hour + ':00 x' + factor);
                }
            });
            if (moved.length) {
                console.error("Basal, by hour: " + moved.join(', '));
            } else {
                console.error("Basal: unchanged in every hour");
            }
        }
    } else {
        console.error("No adaptation applied" + (result.reason ? ": " + result.reason : ""));
    }
}
