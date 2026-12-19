'use strict';

function reason(rT, msg) {
  rT.reason = (rT.reason ? rT.reason + '. ' : '') + msg;
  console.error(msg);
}

/*
  FR-03: setTempBasal() is a second decision after the cascade has chosen a rate -
  it can clamp to maxSafeBasal, decide no temp is needed, or cancel a running temp.
  Two different branches that both "set 0.9U/hr for 30m" can therefore produce
  quite different pump actions, so the outcome is recorded alongside the branch id
  rather than left to be inferred from rate and duration.
*/
function outcome(rT, name) {
  if (!rT || typeof rT !== 'object') { return rT; }
  if (!rT.decision) { rT.decision = {}; }
  rT.decision.temp_outcome = name;
  return rT;
}

var tempBasalFunctions = {};

tempBasalFunctions.getMaxSafeBasal = function getMaxSafeBasal(profile) {

    var max_daily_safety_multiplier = (isNaN(profile.max_daily_safety_multiplier) || profile.max_daily_safety_multiplier === null) ? 3 : profile.max_daily_safety_multiplier;
    var current_basal_safety_multiplier = (isNaN(profile.current_basal_safety_multiplier) || profile.current_basal_safety_multiplier === null) ? 4 : profile.current_basal_safety_multiplier;

    return Math.min(profile.max_basal, max_daily_safety_multiplier * profile.max_daily_basal, current_basal_safety_multiplier * profile.current_basal);
};

tempBasalFunctions.setTempBasal = function setTempBasal(rate, duration, profile, rT, currenttemp) {
    //var maxSafeBasal = Math.min(profile.max_basal, 3 * profile.max_daily_basal, 4 * profile.current_basal);

    var maxSafeBasal = tempBasalFunctions.getMaxSafeBasal(profile);
    var round_basal = require('./round-basal');

    var clampedToMaxSafe = false;
    if (rate < 0) {
        rate = 0;
    } else if (rate > maxSafeBasal) {
        rate = maxSafeBasal;
        clampedToMaxSafe = true;
    }

    var suggestedRate = round_basal(rate, profile);
    if (typeof(currenttemp) !== 'undefined' && typeof(currenttemp.duration) !== 'undefined' && typeof(currenttemp.rate) !== 'undefined' && currenttemp.duration > (duration-10) && currenttemp.duration <= 120 && suggestedRate <= currenttemp.rate * 1.2 && suggestedRate >= currenttemp.rate * 0.8 && duration > 0 ) {
        rT.reason += " "+currenttemp.duration+"m left and " + currenttemp.rate + " ~ req " + suggestedRate + "U/hr: no temp required";
        return outcome(rT, 'no_temp_required');
    }

    if (suggestedRate === profile.current_basal) {
      if (profile.skip_neutral_temps === true) {
        if (typeof(currenttemp) !== 'undefined' && typeof(currenttemp.duration) !== 'undefined' && currenttemp.duration > 0) {
          reason(rT, 'Suggested rate is same as profile rate, a temp basal is active, canceling current temp');
          rT.duration = 0;
          rT.rate = 0;
          return outcome(rT, 'cancelled_neutral');
        } else {
          reason(rT, 'Suggested rate is same as profile rate, no temp basal is active, doing nothing');
          return outcome(rT, 'nothing_to_do');
        }
      } else {
        reason(rT, 'Setting neutral temp basal of ' + profile.current_basal + 'U/hr');
        rT.duration = duration;
        rT.rate = suggestedRate;
        return outcome(rT, 'neutral');
      }
    } else {
      rT.duration = duration;
      rT.rate = suggestedRate;
      if (clampedToMaxSafe) {
        if (!rT.decision) { rT.decision = {}; }
        if (!rT.decision.limits_hit) { rT.decision.limits_hit = []; }
        if (rT.decision.limits_hit.indexOf('maxSafeBasal') === -1) {
          rT.decision.limits_hit.push('maxSafeBasal');
        }
      }
      return outcome(rT, 'set');
    }
};

module.exports = tempBasalFunctions;
