'use strict';

/*
  FR-03 - Structured telemetry for determine_basal().

  Today the reason a dose was chosen exists only as `rT.reason`: a string
  concatenated across ~1500 lines that is simultaneously UI text, log line and
  de-facto API. Anything that wants to analyse decisions - a replay diff, a
  shadow-mode comparison, a branch histogram, an explanation shown to the user -
  has to parse prose that was never meant to be parsed, and that changes
  whenever someone improves the wording.

  `rT.decision` is that same information as data. `rT.reason` is left exactly as
  it is: Trio renders it, and every downstream consumer still expects it.

    rT.decision = {
        branch: 'low.zero_temp',        // which return path produced this result
        temp_outcome: 'set',            // what setTempBasal() did with it, if called
        inputs: { ... },                // the values the branch actually turned on
        limits_hit: [ ... ],            // safety caps that bound this decision
        predictions: { ... },           // the curve minima the branch compared
        adaptation: { ... }             // sensitivity / state in force this cycle
    }

  The branch id is the part that has to stay stable: it is the join key for every
  later comparison. Ids are hierarchical (`<situation>.<action>`) so a histogram
  groups usefully, and they name the *situation and action*, not the line number,
  so moving code does not silently rename a branch.
*/

/*
  Every branch id determine_basal() can report, grouped by the situation that
  leads there. Listed explicitly rather than derived, so that a typo at a return
  site fails a test instead of inventing a new branch that no report expects, and
  so that this file is a readable inventory of what the cascade can decide.
*/
var BRANCHES = [
    // CGM data unusable: cancel high temps, shorten long zero temps.
    'cgm.replace_high_temp'
    , 'cgm.shorten_zero_temp'
    , 'cgm.no_action'

    // Could not run at all. These return an rT.error.
    , 'error.no_target_bg'
    , 'error.iob_undefined'
    , 'error.iob_missing_property'
    , 'error.no_eventual_bg'
    , 'error.no_basal_rate'

    // Pump and loop bookkeeping rather than a glucose decision.
    , 'temp.cancel_rate_mismatch'
    , 'temp.cancel_lasttemp_ended'
    , 'temp.cancel_before_hour'

    // Predicted below threshold: low-glucose suspend.
    , 'lgs.pred_low_zero_temp'

    // eventualBG below target.
    , 'low.naive_under_40_zero_temp'
    , 'low.rising_temp_ok'
    , 'low.rising_set_basal'
    , 'low.temp_too_low_raise'
    , 'low.temp_ok'
    , 'low.zero_temp'
    , 'low.set_rate'

    // Falling faster than expected, but eventualBG is above target.
    , 'falling.temp_ok'
    , 'falling.set_basal'

    // eventualBG or minPredBG inside the target range.
    , 'in_range.temp_ok'
    , 'in_range.set_basal'

    // IOB already over max_iob: no more insulin, whatever BG does.
    , 'maxiob.temp_ok'
    , 'maxiob.set_basal'

    // SMB mode.
    , 'smb.zero_temp'

    // eventualBG above target: high temp.
    , 'high.temp_delivers_2x'
    , 'high.no_temp_set'
    , 'high.temp_ok'
    , 'high.set_rate'
];

var BRANCH_SET = {};
BRANCHES.forEach(function (id) { BRANCH_SET[id] = true; });

/*
  Attach a branch id to a result object and return it, so a return site reads

      return tag(rT, 'low.zero_temp');

  and tagging cannot change control flow or the order of anything else.

  An unknown id throws: a report keyed on branch ids is only as trustworthy as
  the ids, and a silent typo would look exactly like a branch that never fires.
  This runs inside determine_basal() on every cycle, so the check is a plain
  lookup rather than anything that allocates.
*/
function tag(rT, branch) {
    if (!BRANCH_SET[branch]) {
        throw new Error('unknown decision branch: ' + branch);
    }
    if (!rT || typeof rT !== 'object') { return rT; }

    if (!rT.decision) { rT.decision = {}; }
    rT.decision.branch = branch;

    return rT;
}

/*
  Record which safety limit bound this decision. Order of arrival is preserved
  and duplicates are dropped, so `limits_hit` reads as the list of caps that
  actually applied this cycle rather than a count of how often each was tested.
*/
function limit(rT, name) {
    if (!rT || typeof rT !== 'object') { return rT; }
    if (!rT.decision) { rT.decision = {}; }
    if (!rT.decision.limits_hit) { rT.decision.limits_hit = []; }

    if (rT.decision.limits_hit.indexOf(name) === -1) {
        rT.decision.limits_hit.push(name);
    }
    return rT;
}

/*
  Attach one of the grouped sections (inputs, predictions, adaptation). Merges
  rather than replaces, so the cascade can fill a section in the order values
  become known instead of having to assemble it all at one point.

  Non-finite values are dropped: telemetry exists to be aggregated, and a NaN
  that reaches a mean or a percentile silently destroys the whole report.
*/
function record(rT, section, values) {
    if (!rT || typeof rT !== 'object' || !values) { return rT; }
    if (!rT.decision) { rT.decision = {}; }
    if (!rT.decision[section]) { rT.decision[section] = {}; }

    Object.keys(values).forEach(function (key) {
        var value = values[key];
        if (typeof value === 'number' && !isFinite(value)) { return; }
        if (typeof value === 'undefined') { return; }
        rT.decision[section][key] = value;
    });

    return rT;
}

exports = module.exports = {
    tag: tag
    , limit: limit
    , record: record
    , BRANCHES: BRANCHES
};
