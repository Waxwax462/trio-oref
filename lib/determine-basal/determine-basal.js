'use strict';


/*
  Determine Basal
  Released under MIT license. See the accompanying LICENSE.txt file for
  full terms and conditions
  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
  IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
  FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
  AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
  LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
  OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
  THE SOFTWARE.
*/

// Define various functions used later on, in the main function determine_basal() below

var round_basal = require('../round-basal');
var adaptiveState = require('../adaptive-state');
var autotuneAdaptation = require('../adaptation/autotune');
var supervisor = require('../safety/supervisor');
var mealDetect = require('../meal/detect');
var activityContext = require('../activity/context');
var decision = require('./decision');
// FR-03: stamps a stable branch id on the result and returns it, so a return site
// stays a single expression and tagging cannot alter control flow.
var tag = decision.tag;

// Rounds value to 'digits' decimal places
function round(value, digits) {
    if (! digits) { digits = 0; }
    var scale = Math.pow(10, digits);
    return Math.round(value * scale) / scale;
}

// we expect BG to rise or fall at the rate of BGI,
// adjusted by the rate at which BG would need to rise /
// fall to get eventualBG to target over 2 hours
function calculate_expected_delta(target_bg, eventual_bg, bgi) {
    // (hours * mins_per_hour) / 5 = how many 5 minute periods in 2h = 24
    var five_min_blocks = (2 * 60) / 5;
    var target_delta = target_bg - eventual_bg;
    return /* expectedDelta */ round(bgi + (target_delta / five_min_blocks), 1);
}


function convert_bg(value, profile)
{
    if (profile.out_units === "mmol/L")
    {
        return round(value * 0.0555,1);
    }
    else
    {
        return Math.round(value);
    }
}
function enable_smb(profile, microBolusAllowed, meal_data, bg, target_bg, high_bg, trio_custom_variables, time) {
    if (trio_custom_variables.smbIsScheduledOff){
        /* Below logic is related to profile overrides which can disable SMBs or disable them for a scheduled window.
         * SMBs will be disabled from [start, end), such that if an SMB is scheduled to be disabled from 10 AM to 2 PM,
         * an SMB will not be allowed from 10:00:00 until 1:59:59.
         */
        /*
          getHours() already returns the hour as a number; wrapping it in a Date
          built a date 14 *milliseconds* after the epoch for 2 PM. The relational
          comparisons below still worked by accident, because a Date coerces to its
          numeric value against a number - but `currentHour == startTime` compares
          a Date to a number through its *string* form, so the equal-start-and-end
          case below could never match. Comparing numbers to numbers throughout.
        */
        let currentHour = time.getHours();
        let startTime = trio_custom_variables.start;
        let endTime = trio_custom_variables.end;

        if (startTime < endTime && (currentHour >= startTime && currentHour < endTime)) {
            console.error("SMB disabled: current time is in SMB disabled scheduled")
            return false
        } else if (startTime > endTime && (currentHour >= startTime || currentHour < endTime)) {
            console.error("SMB disabled: current time is in SMB disabled scheduled")
            return false
        } else if (startTime == 0 && endTime == 0) {
            console.error("SMB disabled: current time is in SMB disabled scheduled")
            return false;
        } else if (startTime == endTime && currentHour == startTime) {
            console.error("SMB disabled: current time is in SMB disabled scheduled")
            return false;
        }
    }
    // disable SMB when a high temptarget is set
    if (! microBolusAllowed) {
        console.error("SMB disabled (!microBolusAllowed)");
        return false;
    } else if (! profile.allowSMB_with_high_temptarget && profile.temptargetSet && target_bg > 100) {
        console.error("SMB disabled due to high temptarget of " + target_bg);
        return false;
    } else if (meal_data.bwFound === true && profile.A52_risk_enable === false) {
        console.error("SMB disabled due to Bolus Wizard activity in the last 6 hours.");
        return false;
    }

    // enable SMB/UAM if always-on (unless previously disabled for high temptarget)
    if (profile.enableSMB_always === true) {
        if (meal_data.bwFound) {
            console.error("Warning: SMB enabled within 6h of using Bolus Wizard: be sure to easy bolus 30s before using Bolus Wizard");
        } else {
            console.error("SMB enabled due to enableSMB_always");
        }
        return true;
    }

    // enable SMB/UAM (if enabled in preferences) while we have COB
    if (profile.enableSMB_with_COB === true && meal_data.mealCOB) {
        if (meal_data.bwCarbs) {
            console.error("Warning: SMB enabled with Bolus Wizard carbs: be sure to easy bolus 30s before using Bolus Wizard");
        } else {
            console.error("SMB enabled for COB of " + meal_data.mealCOB);
        }
        return true;
    }

    // enable SMB/UAM (if enabled in preferences) for a full 6 hours after any carb entry
    // (6 hours is defined in carbWindow in lib/meal/total.js)
    if (profile.enableSMB_after_carbs === true && meal_data.carbs ) {
        if (meal_data.bwCarbs) {
            console.error("Warning: SMB enabled with Bolus Wizard carbs: be sure to easy bolus 30s before using Bolus Wizard");
        } else {
            console.error("SMB enabled for 6h after carb entry");
        }
        return true;
    }

    // enable SMB/UAM (if enabled in preferences) if a low temptarget is set
    if (profile.enableSMB_with_temptarget === true && (profile.temptargetSet && target_bg < 100)) {
        if (meal_data.bwFound) {
            console.error("Warning: SMB enabled within 6h of using Bolus Wizard: be sure to easy bolus 30s before using Bolus Wizard");
        } else {
            console.error("SMB enabled for temptarget of " + convert_bg(target_bg, profile));
        }
        return true;
    }

    // enable SMB if high bg is found
    if (profile.enableSMB_high_bg === true && high_bg !== null && bg >= high_bg) {
        console.error("Checking BG to see if High for SMB enablement.");
        console.error("Current BG", bg, " | High BG ", high_bg);
        if (meal_data.bwFound) {
            console.error("Warning: High BG SMB enabled within 6h of using Bolus Wizard: be sure to easy bolus 30s before using Bolus Wizard");
        } else {
            console.error("High BG detected. Enabling SMB.");
        }
        return true;
    }

    console.error("SMB disabled (no enableSMB preferences active or no condition satisfied)");
    return false;
}


/*
  A profile setting read defensively: the value if it is a usable number, the
  default otherwise.

  The same shape of bug has now appeared three times in this file -
  threshold_setting (FR-04) and noisyCGMTargetMultiplier (FR-15) both produced
  NaN from an absent setting, and a NaN that reaches a comparison makes it
  silently false rather than throwing. Trio builds its own profile object, so no
  setting introduced here can assume oref0's profile defaults are present.
*/
function finite_or(value, fallback) {
    return (typeof value === 'number' && isFinite(value)) ? value : fallback;
}

var determine_basal_core = function determine_basal_core(glucose_status, currenttemp, iob_data, profile, autosens_data, meal_data, tempBasalFunctions, microBolusAllowed, reservoir_data, currentTime, pumphistory, preferences, basalprofile, trio_custom_variables, middleWare, adaptive, context_data) {

    // Bail out before touching any input property: without a profile there is no
    // safe basal rate to fall back on, and every read below would throw instead of
    // returning a usable error to the caller.
    if (typeof profile === 'undefined' || typeof profile.current_basal === 'undefined') {
        return tag({ error: 'Error: could not get current basal rate' }, 'error.no_basal_rate');
    }

    /*
      FR-08 - apply a stored autotune adaptation, if there is one.

      Placed here, before any profile value is read, so that every later
      calculation sees one consistent profile. Applying it further down would
      leave whichever reads happened earlier running on the user's unadapted
      numbers, and the mix would be invisible in the output.

      This consumes a factor the nightly job computed; it never tunes. See
      lib/adaptation/autotune.js for why the corridor is applied a second time
      here rather than trusted from the stored state.
    */
    var adaptation = autotuneAdaptation.applyStored(null);
    if (profile.enableAutotuneAdaptation === true
        && adaptive && adaptive.state && adaptive.state.autotune) {
        /*
          The local hour of this decision, so the per-hour basal factor can be
          chosen. Local, because lib/profile/basal.js indexes a basal schedule by
          `nowDate.getHours()`, and a factor array indexed any other way would
          apply the 03:00 correction at some other time of day.
        */
        var adaptationHour = (currentTime ? new Date(currentTime) : new Date()).getHours();
        adaptation = autotuneAdaptation.applyStored(adaptive.state.autotune, {
            corridor_basal: profile.autotuneCorridorBasal
            , corridor_isf: profile.autotuneCorridorISF
            , corridor_cr: profile.autotuneCorridorCR
            , hour: adaptationHour
        });
    }
    /*
      The ISF factor is withheld in dynamic-ISF mode, and this is not a
      simplification - applying it there is actively wrong.

      dynISF computes its ratio FROM profile.sens:

          newRatio = sensitivity * adjustmentFactor * tdd * ln(BG/insulinFactor + 1) / 1800

      and ISF is then derived back out as `sens = sensitivity / sensitivityRatio`.
      Scaling profile.sens therefore scales numerator and denominator alike and
      cancels exactly. Measured, with a 0.85 factor and tdd > 0: sens 53.6 -> 53.6,
      unchanged, while sensitivityRatio went 0.932 -> 0.793.

      The factor does not vanish harmlessly. sensitivityRatio also drives the basal
      adjustment, so an ISF adaptation silently becomes a 15% BASAL change - an
      adaptation applied to a quantity the user never asked to adapt, invisible in
      any ISF reading. That is worse than the double-counting FR-08 set out to
      avoid, because nothing in the output names it.

      Withholding is also what the FR itself describes: autotune shifts a baseline,
      dynISF tracks TDD and BG continuously. Where dynISF is on, ISF is already
      derived from measured delivery rather than from a profile setting, and there
      is no baseline left for autotune to shift.

      Keyed on the preference, not on `tdd > 0`. dynISF falls inert when TDD is
      unavailable, and an adaptation that switched itself on and off with data
      availability would be far harder to reason about than one that is simply off.
    */
    var dynISFActive = !!(preferences && preferences.useNewFormula);
    var isfFactorWithheld = dynISFActive && adaptation.isf_factor !== 1;
    var appliedIsfFactor = dynISFActive ? 1 : adaptation.isf_factor;

    if (adaptation.actionable) {
        /*
          A shallow copy, never a mutation. determine_basal_core does not write to
          `profile` anywhere, and Trio runs it in a single long-lived
          JavaScriptCore context that is reused every five minutes: mutating the
          caller's object would apply the factor again on the next cycle, and the
          next, compounding an adaptation that is supposed to be bounded. The
          nested objects are shared by reference, which is safe precisely because
          nothing here writes to them.
        */
        profile = Object.assign({}, profile, {
            current_basal: profile.current_basal * adaptation.basal_factor
            , sens: profile.sens * appliedIsfFactor
            , carb_ratio: profile.carb_ratio * adaptation.cr_factor
        });
        console.error('Autotune adaptation: basal x' + adaptation.basal_factor
            + ', ISF x' + appliedIsfFactor
            + (isfFactorWithheld ? ' (ISF x' + adaptation.isf_factor + ' withheld: dynISF derives ISF itself)' : '')
            + ', CR x' + adaptation.cr_factor
            + ' (confidence ' + adaptation.confidence + ')');
    }

    var profileTarget = profile.min_bg;
    var overrideTarget = trio_custom_variables.overrideTarget;
    // A profile override replaces the target with a single value, so it collapses
    // the range deliberately. Tracked separately from the range below, which a
    // ranged temp target is allowed to keep.
    var targetOverridden = false;
    if (overrideTarget != 0 && overrideTarget != 6 && trio_custom_variables.useOverride && !profile.temptargetSet) {
        profileTarget = overrideTarget;
        targetOverridden = true;
    }
    const smbIsOff = trio_custom_variables.smbIsOff;
    const advancedSettings = trio_custom_variables.advancedSettings;
    const isfAndCr = trio_custom_variables.isfAndCr;
    const isf = trio_custom_variables.isf;
    const cr_ = trio_custom_variables.cr;
    const smbMinutes = trio_custom_variables.smbMinutes;
    const uamMinutes = trio_custom_variables.uamMinutes;
    // tdd past 24 hour
    let tdd = trio_custom_variables.currentTDD;
    var logOutPut = "";
    var tddReason = "";

    var dynISFenabled = preferences.useNewFormula

    var insulinForManualBolus = 0;
    var manualBolusErrorString = 0;
    var threshold = profileTarget;

    var systemTime = new Date();
    if (currentTime) {
        systemTime = new Date(currentTime);
    }



    const weightedAverage = trio_custom_variables.weightedAverage;
    var overrideFactor = 1;
    var sensitivity = profile.sens;
    var carbRatio = profile.carb_ratio;
    if (trio_custom_variables.useOverride) {
        overrideFactor = trio_custom_variables.overridePercentage / 100;
        if (isfAndCr) {
            sensitivity /= overrideFactor;
            carbRatio /= overrideFactor;
        } else {
            if (cr_) { carbRatio /= overrideFactor; }
            if (isf) { sensitivity /= overrideFactor; }
        }
    }
    const weightPercentage = profile.weightPercentage;
    const average_total_data = trio_custom_variables.average_total_data;

    /*
      The autosens bounds are the ceiling and floor for every sensitivity
      adjustment in this function, so an absent one does not degrade a dose - it
      destroys it. Math.min(0.75, undefined) is NaN, and sensitivityRatio scales
      both ISF and basal for the whole cycle, so the cycle ends in
      "could not calculate eventualBG" with no rate and no duration at all.

      Read defensively once here rather than at each of the fourteen places that
      consume them. Same defaults as lib/profile/index.js, which supplies them
      for an oref0-assembled profile; a profile assembled elsewhere need not.
    */
    var autosensMax = finite_or(profile.autosens_max, 1.2);
    var autosensMin = finite_or(profile.autosens_min, 0.7);

    // In case the autosens.min/max limits are reversed:
    const minLimitChris = Math.min(autosensMin, autosensMax);
    const maxLimitChris = Math.max(autosensMin, autosensMax);

    // Turn off when autosens.min = autosens.max
    if (maxLimitChris == minLimitChris || maxLimitChris < 1 || minLimitChris > 1) {
        dynISFenabled = false;
        console.log("Dynamic ISF disabled due to current autosens settings");
    }

    // Dynamic ratios
    const BG = glucose_status.glucose;
    const adjustmentFactor = preferences.adjustmentFactor;
    const adjustmentFactorSigmoid = preferences.adjustmentFactorSigmoid;
    const enable_sigmoid = preferences.sigmoid;
    const currentMinTarget = profileTarget;
    var exerciseSetting = false;
    var log = "";
    var tdd24h_14d_Ratio = 1;
    var basal_ratio_log = "";


    if (average_total_data > 0) {
        tdd24h_14d_Ratio = weightedAverage / average_total_data;
    }

    // respect autosens_max/min for tdd24h_14d_Ratio, used to adjust basal similarly as autosens
    if (tdd24h_14d_Ratio > 1) {
        tdd24h_14d_Ratio = Math.min(tdd24h_14d_Ratio, autosensMax);
        tdd24h_14d_Ratio = round(tdd24h_14d_Ratio,2);
        basal_ratio_log = "Basal adjustment with a 24 hour  to total average (up to 14 days of data) TDD ratio (limited by Autosens max setting). Basal Ratio: " + tdd24h_14d_Ratio + ". Upper limit = Autosens max (" + autosensMax + ")";
    }
    else if (tdd24h_14d_Ratio < 1) {
        tdd24h_14d_Ratio = Math.max(tdd24h_14d_Ratio, autosensMin);
        tdd24h_14d_Ratio = round(tdd24h_14d_Ratio,2);
        basal_ratio_log = "Basal adjustment with a 24 hour to  to total average (up to 14 days of data) TDD ratio (limited by Autosens min setting). Basal Ratio: " + tdd24h_14d_Ratio + ". Lower limit = Autosens min (" + autosensMin + ")";
    }
    else {
        basal_ratio_log = "Basal adjusted with a 24 hour to total average (up to 14 days of data) TDD ratio: " + tdd24h_14d_Ratio;
    }

    basal_ratio_log = ", Basal ratio: " + tdd24h_14d_Ratio;

    // One of two exercise settings (they share the same purpose)

    if (profile.high_temptarget_raises_sensitivity || profile.exercise_mode) {
    exerciseSetting = true;
    }

    // Turn off Chris' formula when using a temp target >= 118 (6.5 mol/l) and if an exercise setting is enabled.
    if (currentMinTarget >= 118 && exerciseSetting) {
        dynISFenabled = false;
        log = "Dynamic ISF temporarily off due to a high temp target/exercising. Current min target: " + currentMinTarget;
    }

    var startLog = ", Dynamic ratios log: ";
    var afLog = ", AF: " + (enable_sigmoid ? adjustmentFactorSigmoid : adjustmentFactor);
    var bgLog = "BG: " + BG + " mg/dl (" + (BG * 0.0555).toPrecision(2) + " mmol/l)";
    var formula = "";
    var weightLog = "";

    // Insulin curve
    const curve = preferences.curve;
    const ipt = profile.insulinPeakTime;
    const ucpk = preferences.useCustomPeakTime;
    var insulinFactor = 55; // deafult (120-65)
    var insulinPA = 65; // default (Novorapid/Novolog)

    switch (curve) {
        case "rapid-acting":
            insulinPA = 65;
            break;
        case "ultra-rapid":
            insulinPA = 50;
            break;
    }

    if (ucpk) {
        insulinFactor = 120 - ipt;
        console.log("Custom insulinpeakTime set to :" + ipt + ", insulinFactor: " + insulinFactor);
    } else {
        insulinFactor = 120 - insulinPA;
        console.log("insulinFactor set to : " + insulinFactor);
    }

    // Use weighted TDD average
    var tdd_before = tdd;
    if (weightPercentage < 1 && weightedAverage > 1) {
        tdd = weightedAverage;
        console.log("Using weighted TDD average: " + round(tdd,2) + " U, instead of past 24 h (" + round(tdd_before,2) + " U), weight: " + weightPercentage);
        weightLog = ", Weighted TDD: " + round(tdd,2) + " U";
    }

    // Modified Chris Wilson's' formula with added adjustmentFactor for tuning and use of the autosens.ratio:
    // var newRatio = profile.sens * adjustmentFactor * tdd * BG / 277700;
    //
    // New logarithmic formula : var newRatio = profile.sens * adjustmentFactor * tdd * ln(( BG/insulinFactor) + 1 )) / 1800
    //

    var sigmoidLog = ""

    if (dynISFenabled) {
        // Logarithmic
        if (!enable_sigmoid) {
            var newRatio = sensitivity * adjustmentFactor * tdd * Math.log(BG/insulinFactor+1) / 1800;
            formula = ", Logarithmic formula";
        }
        // Sigmoid
        else {
            const as_min = minLimitChris;
            const autosens_interval = maxLimitChris - as_min;
            //Blood glucose deviation from set target (the lower BG target) converted to mmol/l to fit current formula.
            const bg_dev = (BG - profileTarget) * 0.0555;
            // Account for TDD of insulin. Compare last 2 hours with total data (up to 14 days)
            var tdd_factor = tdd24h_14d_Ratio; // weighted average TDD / total data average TDD
            var max_minus_one = maxLimitChris - 1;
            // Avoid division by 0
            if (maxLimitChris == 1) {
                max_minus_one = maxLimitChris + 0.01 - 1;
            }
            //Makes sigmoid factor(y) = 1 when BG deviation(x) = 0.
            const fix_offset = (Math.log10(1/max_minus_one-as_min/max_minus_one) / Math.log10(Math.E));
            //Exponent used in sigmoid formula
            const exponent = bg_dev * adjustmentFactorSigmoid * tdd_factor + fix_offset;
            // The sigmoid function
            const sigmoid_factor = autosens_interval / (1 + Math.exp(-exponent)) + as_min;
            newRatio = sigmoid_factor;
            formula = ", Sigmoid function";
        }
    }

    var dynamicISFLog = "";
    var limitLog = "";

    if (dynISFenabled && tdd > 0) {

        dynamicISFLog = ", Dynamic ISF: On";

        // Respect autosens.max and autosens.min limitLogs
        if (newRatio > maxLimitChris) {
            log = ", Dynamic ISF limited by autosens_max setting: " + maxLimitChris + " (" +  round(newRatio,2) + "), ";
            limitLog = ", Autosens/Dynamic Limit: " + maxLimitChris + " (" +  round(newRatio,2) + ")";
            newRatio = maxLimitChris;
        } else if (newRatio < minLimitChris) {
            log = ", Dynamic ISF limited by autosens_min setting: " + minLimitChris + " (" +  round(newRatio,2) + "). ";
            limitLog = ", Autosens/Dynamic Limit: " + minLimitChris + " (" +  round(newRatio,2) + ")";
            newRatio = minLimitChris;
        }

        const isf = sensitivity / newRatio;

         // Set the new ratio
         autosens_data.ratio = newRatio;

        sigmoidLog = ". Using Sigmoid function, the autosens ratio has been adjusted with sigmoid factor to: " + round(autosens_data.ratio, 2) + ". New ISF = " + round(isf, 2) + " mg/dl (" + round(0.0555 * isf, 2) + " (mmol/l).";

        if (!enable_sigmoid) {
            log += ", Dynamic autosens.ratio set to " + round(newRatio,2) + " with ISF: " + isf.toPrecision(3) + " mg/dl/U (" + (isf * 0.0555).toPrecision(3) + " mmol/l/U)";
        } else { log += sigmoidLog }


        logOutPut += startLog + bgLog + afLog + formula + log + dynamicISFLog + weightLog;

    } else { logOutPut += startLog + "Dynamic Settings disabled"; }

    console.log(logOutPut);

    if (!dynISFenabled) {
        tddReason += "";
    } else if (dynISFenabled && profile.tddAdjBasal) {
        tddReason += dynamicISFLog + formula + limitLog + afLog + basal_ratio_log;
    }
    else if (dynISFenabled && !profile.tddAdjBasal) { tddReason += dynamicISFLog + formula + limitLog + afLog; }

    // Default to the documented 0.5 when the caller omits the setting, so a missing
    // preference cannot turn the SMB share into NaN further down.
    var smb_delivery_ratio = typeof profile.smb_delivery_ratio === 'number' && !isNaN(profile.smb_delivery_ratio)
        ? profile.smb_delivery_ratio
        : 0.5;
    if (0.5 !== smb_delivery_ratio) {
        tddReason += ", SMB Ratio: " + Math.min(smb_delivery_ratio, 1);
    }

    // Not confident but something like this in iAPS v3.0.3
    if (middleWare !== "" && middleWare !== "Nothing changed"){
        tddReason += ", Middleware: " + middleWare;
    }

    // --------------- END OF DYNAMIC RATIOS CALCULATION  ------ A FEW LINES ADDED ALSO AT LINE NR 1136 and 1178 ------------------------------------------------


    // Set variables required for evaluating error conditions
    var rT = {}; //short for requestedTemp

    var deliverAt = new Date(systemTime);

    // (profile / current_basal are validated at the top of determine_basal)
    var profile_current_basal = round_basal(profile.current_basal, profile) * overrideFactor;
    var basal = profile_current_basal;

    // Print Current Override factor, if any
    if (trio_custom_variables.useOverride) {
        if (trio_custom_variables.duration == 0) {
            console.log("Profile Override is active. Override " + round(overrideFactor * 100, 0) + "%. Override Duration: " + "Enabled indefinitely");
        } else
            console.log("Profile Override is active. Override " + round(overrideFactor * 100, 0) + "%. Override Expires in: " + trio_custom_variables.duration + " min.");
    }

    var bgTime = new Date(glucose_status.date);
    var minAgo = round( (systemTime - bgTime) / 60 / 1000 ,1);

    var bg = glucose_status.glucose;
    var noise = glucose_status.noise;

    /*
      FR-05: the CGM state estimator's output, when glucose-get-last was able to
      produce one. `null` is the ordinary answer for "not enough usable data",
      not an error, so every use below has to tolerate it.

      `estimatorActive` gates the *dosing* effects only. The telemetry below is
      recorded either way, so the estimate can be observed in the field for as
      long as it takes to trust it before anyone turns it on - which is the
      shadow-mode pattern FR-16 generalises.
    */
    var gEstimate = (glucose_status.estimate && typeof glucose_status.estimate === 'object')
        ? glucose_status.estimate
        : null;
    var estimatorActive = profile.enableGlucoseEstimator === true && gEstimate !== null;

// Prep various delta variables.
    var tick;

    if (glucose_status.delta > -0.5) {
        tick = "+" + round(glucose_status.delta,0);
    } else {
        tick = round(glucose_status.delta,0);
    }
    //var minDelta = Math.min(glucose_status.delta, glucose_status.short_avgdelta, glucose_status.long_avgdelta);
    var minDelta = Math.min(glucose_status.delta, glucose_status.short_avgdelta);
    var minAvgDelta = Math.min(glucose_status.short_avgdelta, glucose_status.long_avgdelta);
    var maxDelta = Math.max(glucose_status.delta, glucose_status.short_avgdelta, glucose_status.long_avgdelta);


// Cancel high temps (and replace with neutral) or shorten long zero temps for various error conditions

    // 38 is an xDrip error state that usually indicates sensor failure
    // all other BG values between 11 and 37 mg/dL reflect non-error-code BG values, so we should zero temp for those
// First, print out different explanations for each different error condition
    if (bg <= 10 || bg === 38 || noise >= 3) {  //Dexcom is in ??? mode or calibrating, or xDrip reports high noise
        rT.reason = "CGM is calibrating, in ??? state, or noise is high";
    }
    if (bg > 60 && glucose_status.delta == 0 && glucose_status.short_avgdelta > -1 && glucose_status.short_avgdelta < 1 && glucose_status.long_avgdelta > -1 && glucose_status.long_avgdelta < 1) {
        if (glucose_status.device == "fakecgm") {
            console.error("CGM data is unchanged (" + convert_bg(bg,profile) + "+" + convert_bg(glucose_status.delta,profile)+ ") for 5m w/ " + convert_bg(glucose_status.short_avgdelta,profile) + " mg/dL ~15m change & " + convert_bg(glucose_status.long_avgdelta,2) + " mg/dL ~45m change");
            console.error("Simulator mode detected (" + glucose_status.device + "): continuing anyway");
        } 
    }

    if (minAgo > 12 || minAgo < -5) { // Dexcom data is too old, or way in the future
        rT.reason = "If current system time " + systemTime + " is correct, then BG data is too old. The last BG data was read "+minAgo+"m ago at "+bgTime;

        // if BG is too old/noisy, or is completely unchanging, cancel any high temps and shorten any long zero temps
    } else if ( glucose_status.short_avgdelta === 0 && glucose_status.long_avgdelta === 0 ) {
        if ( glucose_status.last_cal && glucose_status.last_cal < 3 ) {
            rT.reason = "CGM was just calibrated";
        } else {
            rT.reason = "CGM data is unchanged (" + convert_bg(bg,profile) + "+" + convert_bg(glucose_status.delta,profile) + ") for 5m w/ " + convert_bg(glucose_status.short_avgdelta,profile) + " mg/dL ~15m change & " + convert_bg(glucose_status.long_avgdelta,profile) + " mg/dL ~45m change";
        }
    }

    if (bg <= 10 || bg === 38 || noise >= 3 || minAgo > 12 || minAgo < -5) {
        if (currenttemp.rate >= basal) { // high temp is running
            rT.reason += ". Replacing high temp basal of "+currenttemp.rate+" with neutral temp of "+basal;
            rT.deliverAt = deliverAt;
            rT.temp = 'absolute';
            rT.duration = 30;
            rT.rate = basal;
            return tag(rT, 'cgm.replace_high_temp');
            // don't use setTempBasal(), as it has logic that allows <120% high temps to continue running
            //return tempBasalFunctions.setTempBasal(basal, 30, profile, rT, currenttemp);
        } else if ( currenttemp.rate === 0 && currenttemp.duration > 30 ) { //shorten long zero temps to 30m
            rT.reason += ". Shortening " + currenttemp.duration + "m long zero temp to 30m. ";
            rT.deliverAt = deliverAt;
            rT.temp = 'absolute';
            rT.duration = 30;
            rT.rate = 0;
            return tag(rT, 'cgm.shorten_zero_temp');
            // don't use setTempBasal(), as it has logic that allows long zero temps to continue running
            //return tempBasalFunctions.setTempBasal(0, 30, profile, rT, currenttemp);
        } else { //do nothing.
            rT.reason += ". Temp " + currenttemp.rate + " <= current basal " + basal + "U/hr; doing nothing. ";
            return tag(rT, 'cgm.no_action');
        }
    }


// Get configured target, and return if unable to do so.
// This should occur after checking that we're not in one of the CGM-data-related error conditions handled above,
// and before using target_bg to adjust sensitivityRatio below.
    var max_iob = profile.max_iob; // maximum amount of non-bolus IOB OpenAPS will ever deliver

    // if min and max are set, then set target to their average
    var target_bg;
    var min_bg;
    var max_bg;
    var high_bg;

    if (typeof profileTarget !== 'undefined') {
            min_bg = profileTarget;
    }
    /*
      max_bg used to be assigned profileTarget, which discarded profile.max_bg
      entirely and collapsed the target range onto a single point. For an ordinary
      profile target that is invisible - lib/profile/targets.js sets high = low, so
      the two are equal anyway - but a *temp target* carries a real range
      (targetBottom/targetTop), and flattening it made `Math.min(eventualBG,
      minPredBG) < max_bg` compare against the bottom of the range instead of the
      top. The in-range branch could therefore never fire inside a ranged temp
      target, and the loop kept correcting towards the bottom of a range the user
      had deliberately widened.

      A profile override is still a single value by definition, so it collapses
      both ends, as before.
    */
    if (typeof profile.max_bg !== 'undefined') {
            max_bg = targetOverridden ? profileTarget : profile.max_bg;
    }
    if (typeof profile.enableSMB_high_bg_target !== 'undefined') {
        high_bg = profile.enableSMB_high_bg_target;
    }
    if (typeof profileTarget !== 'undefined') {
        target_bg = profileTarget;

    } else {
        rT.error ='Error: could not determine target_bg. ';
        return tag(rT, 'error.no_target_bg');
    }


// Calculate sensitivityRatio based on temp targets, if applicable, or using the value calculated by autosens
    var sensitivityRatio;
    var high_temptarget_raises_sensitivity = profile.exercise_mode || profile.high_temptarget_raises_sensitivity;
    var normalTarget = 100; // evaluate high/low temptarget against 100, not scheduled target (which might change)
    var halfBasalTarget = 160;  // when temptarget is 160 mg/dL, run 50% basal (120 = 75%; 140 = 60%)
    // 80 mg/dL with low_temptarget_lowers_sensitivity would give 1.5x basal, but is limitLoged to autosens_max (1.2x by default)
    /*
      The guard that used to stand here was commented out, which turned an
      absent setting into a loop that stops deciding.

      With exercise_mode on, a temp target above 100 and no
      half_basal_exercise_target, `c` below is NaN, so sensitivityRatio is NaN,
      so `sens` is NaN, and determine_basal bails out with
      "could not calculate eventualBG" - setting no temp basal at all, on every
      cycle, for as long as the temp target is held. That is exactly during
      exercise, which is when the loop is least able to afford it. FR-15's
      supervisor does not catch it either: the error path sets no rate, so there
      is no out-of-range value to clamp.

      lib/profile/index.js does default this to 160, but Trio builds its own
      profile object and need not include it - the same root cause as the
      noisyCGMTargetMultiplier defect FR-15 found.

      Fourth instance of absent-setting-becomes-NaN, hence finite_or rather than
      a fourth bespoke guard.
    */
    halfBasalTarget = finite_or(profile.half_basal_exercise_target, 160);

    if ( high_temptarget_raises_sensitivity && profile.temptargetSet && target_bg > normalTarget ||
        profile.low_temptarget_lowers_sensitivity && profile.temptargetSet && target_bg < normalTarget ) {
        // w/ target 100, temp target 110 = .89, 120 = 0.8, 140 = 0.67, 160 = .57, and 200 = .44
        // e.g.: Sensitivity ratio set to 0.8 based on temp target of 120; Adjusting basal from 1.65 to 1.35; ISF from 58.9 to 73.6
        //sensitivityRatio = 2/(2+(target_bg-normalTarget)/40);
        var c = halfBasalTarget - normalTarget;
        // getting multiplication less or equal to 0 means that we have a really low target with a really low halfBasalTarget
        // with low TT and lowTTlowersSensitivity we need autosens_max as a value
        // we use multiplication instead of the division to avoid "division by zero error"
        if (c * (c + target_bg-normalTarget) <= 0.0) {
          sensitivityRatio = autosensMax;
        }
        else {
          sensitivityRatio = c/(c+target_bg-normalTarget);
        }
        // limit sensitivityRatio to profile.autosens_max (1.2x by default)
        sensitivityRatio = Math.min(sensitivityRatio, autosensMax);
        sensitivityRatio = round(sensitivityRatio,2);
        process.stderr.write("Sensitivity ratio set to "+sensitivityRatio+" based on temp target of "+target_bg+"; ");
    }
    else if (typeof autosens_data !== 'undefined' && autosens_data) {
        sensitivityRatio = autosens_data.ratio;

        // Override Profile.Target
    if (overrideTarget !== 0 && overrideTarget !== 6 && overrideTarget !== profile.min_bg && !profile.temptargetSet) {
        target_bg = overrideTarget;
        console.log("Current Override Profile Target: " + convert_bg(overrideTarget, profile) + " " + profile.out_units);
    }
        process.stderr.write("Autosens ratio: "+sensitivityRatio+"; ");
    }

    // Increase the dynamic ratio when using a low temp target
    if (profile.temptargetSet && target_bg < normalTarget && dynISFenabled && BG >= target_bg) {
        if (sensitivityRatio < newRatio) {
            autosens_data.ratio = newRatio * (normalTarget/target_bg);
            //Use autosesns.max limit
            autosens_data.ratio = Math.min(autosens_data.ratio, autosensMax);
            sensitivityRatio = round(autosens_data.ratio, 2);
            console.log("Dynamic ratio increased from " + round(newRatio, 2) + " to " + round(autosens_data.ratio,2) + " due to a low temp target (" + target_bg + ").");
        }
    }

    /*
      FR-07 - the activity channel, applied where sensitivityRatio and target_bg
      are both final but neither has been consumed yet.

      Two rules make this safe to reason about.

      It can only withhold. The factor is at most 1 and the raise at least 0, and
      the result is taken as a minimum against the ratio the cascade already
      chose - so the channel can lower the ratio and lift the target, never the
      reverse. A false positive therefore costs a high BG, never a hypo.

      A manual temp target wins outright. When the user has set one, this channel
      does nothing at all. Stacking an automatic reduction on top of a deliberate
      one would double-count the same intent, and the point of the channel is to
      remove the need for that action rather than to argue with it once taken.
      The cost is that a modest temp target during hard exercise gets no extra
      help; that is the predictable failure, and the predictable one is the right
      one to choose here.

      The autosens bounds are the hard cap the FR asks for, applied last.
    */
    var activity = activityContext.inactive('disabled');
    if (adaptive && adaptive.state && adaptive.state.activity) {
        activity = activityContext.evaluate(context_data, adaptive.state.activity, { now: systemTime.getTime() });
    }

    var activityActionable = profile.enableActivityContext === true
        && activity.factor < 1
        && !profile.temptargetSet;

    var activityApplied = null;
    /*
      Tracked separately because the raise must move the dosing target without
      moving the hypo threshold. See where threshold is derived below: it is a
      function of min_bg, so a +30 raise lifts the alert line by +15, and the
      loop then asks the user for carbs far more often - measured at 12.5 -> 19.8
      prompts per run on exercise-post-meal-context, a 58% increase. Since
      removing exactly that interaction is the feature's whole purpose, the
      threshold is computed from the target the user actually configured.
    */
    var activityRaiseApplied = 0;
    if (activityActionable && finite_or(sensitivityRatio, 0) > 0) {
        var ratioWithActivity = Math.max(autosensMin, Math.min(autosensMax, sensitivityRatio * activity.factor));
        // Never upward, whatever the bounds say.
        ratioWithActivity = Math.min(sensitivityRatio, ratioWithActivity);

        if (ratioWithActivity !== sensitivityRatio) {
            activityApplied = { from: sensitivityRatio, to: round(ratioWithActivity, 2) };
            sensitivityRatio = round(ratioWithActivity, 2);
        }

        var raiseLimit = finite_or(profile.activityTargetRaise, activityContext.MAX_TARGET_RAISE);
        activityRaiseApplied = Math.max(0, Math.min(activity.target_raise, raiseLimit));
        if (activityRaiseApplied > 0) {
            min_bg += activityRaiseApplied;
            max_bg += activityRaiseApplied;
            target_bg += activityRaiseApplied;
        }

        console.error("Activity (" + activity.reason + ", level " + activity.level
            + (activity.hr_excess === null ? "" : ", HR +" + activity.hr_excess)
            + (activity.steps_5m === null ? "" : ", " + activity.steps_5m + " steps")
            + "): sensitivity ratio " + (activityApplied ? activityApplied.from + " to " + activityApplied.to : "unchanged")
            + ", target +" + activity.target_raise);
    }

    /*
      Recorded further down, not here. rT is reassigned wholesale once the result
      object is built, so anything attached to it before that point is silently
      discarded - the dose changes and the telemetry comes back empty, which is
      the most misleading pair of symptoms available. The values are carried in
      locals and written once rT is final.
    */

    if (sensitivityRatio && !dynISFenabled) { // Only enable adjustment of basal by sensitivityRatio when not using dISF
        basal = profile.current_basal * overrideFactor * sensitivityRatio;
        basal = round_basal(basal, profile);
        if (basal !== profile_current_basal) {
            process.stderr.write("Adjusting basal from "+profile_current_basal+" to "+basal+"; ");
        } else {
            process.stderr.write("Basal unchanged: "+basal+"; ");
        }
    }

    else if (dynISFenabled && profile.tddAdjBasal) {
        basal = profile.current_basal * tdd24h_14d_Ratio * overrideFactor;
        basal = round_basal(basal, profile);
        if (average_total_data > 0) {
            process.stderr.write("TDD-adjustment of basals activated, using tdd24h_14d_Ratio " + round(tdd24h_14d_Ratio,2) + ", TDD 24h = " + round(tdd_before,2) + "U, Weighted average TDD = " + round(weightedAverage,2) + "U, (Weight percentage = " + weightPercentage + "), Total data of TDDs (up to 14 days) average = " + round(average_total_data,2) + "U. " );
            if (basal !== profile_current_basal * overrideFactor) {
                process.stderr.write("Adjusting basal from " + profile_current_basal * overrideFactor + " U/h to " + basal + " U/h; ");
            } else { process.stderr.write("Basal unchanged: " + basal + " U/h; "); }
        }
    }

// Conversely, adjust BG target based on autosens ratio if no temp target is running
    // adjust min, max, and target BG for sensitivity, such that 50% increase in ISF raises target from 100 to 120
    if (profile.temptargetSet) {
        //process.stderr.write("Temp Target set, not adjusting with autosens; ");
    } else if (typeof autosens_data !== 'undefined' && autosens_data) {
        if ( profile.sensitivity_raises_target && autosens_data.ratio < 1 || profile.resistance_lowers_target && autosens_data.ratio > 1 ) {
            // with a target of 100, default 0.7-1.2 autosens min/max range would allow a 93-117 target range
            min_bg = round((min_bg - 60) / autosens_data.ratio) + 60;
            max_bg = round((max_bg - 60) / autosens_data.ratio) + 60;
            var new_target_bg = round((target_bg - 60) / autosens_data.ratio) + 60;
            // don't allow target_bg below 80
            new_target_bg = Math.max(80, new_target_bg);
            if (target_bg === new_target_bg) {
                process.stderr.write("target_bg unchanged: " + convert_bg(new_target_bg, profile) + "; ");
            } else {
                process.stderr.write("target_bg from "+ convert_bg(target_bg, profile) + " to " + convert_bg(new_target_bg, profile) + "; ");
            }
            target_bg = new_target_bg;
        }
    }

    // Display if differing in enacted box
    var targetLog = convert_bg(target_bg, profile);
    if  (target_bg != profileTarget) {
        if (overrideTarget !== 0 && overrideTarget !== 6 && overrideTarget !== target_bg) {
            targetLog = convert_bg(profileTarget, profile) + "\u2192" + convert_bg(overrideTarget, profile) + "\u2192" + convert_bg(target_bg, profile);
        } else {
            targetLog = convert_bg(profileTarget, profile) + "\u2192" + convert_bg(target_bg, profile);
        }
    }

    // Raise target for noisy / raw CGM data.
    var adjustedMinBG = 200;
    var adjustedTargetBG = 200;
    var adjustedMaxBG = 200;
    if (glucose_status.noise >= 2) {
        /*
          Increase target at least 10% (default 30%) for raw / noisy data.

          The setting is read defensively for the same reason threshold_setting
          is (FR-04): Math.max(1.1, undefined) is NaN, and that NaN then lands in
          min_bg, target_bg *and* max_bg at once. Every later comparison against
          a NaN target is false, so the cascade does not fail - it silently takes
          a different branch, which is the worst of the two outcomes.

          oref0's own lib/profile/index.js defaults this to 1.3, but Trio builds
          its profile object itself and passes it straight in, so the default is
          not guaranteed to be there. Found by FR-15's randomised property run,
          not by a scenario.
        */
        var noisyMultiplierSetting = typeof profile.noisyCGMTargetMultiplier === 'number'
            && !isNaN(profile.noisyCGMTargetMultiplier)
            ? profile.noisyCGMTargetMultiplier : 1.3;
        var noisyCGMTargetMultiplier = Math.max( 1.1, noisyMultiplierSetting );
        adjustedMinBG = round(Math.min(200, min_bg * noisyCGMTargetMultiplier ));
        adjustedTargetBG = round(Math.min(200, target_bg * noisyCGMTargetMultiplier ));
        adjustedMaxBG = round(Math.min(200, max_bg * noisyCGMTargetMultiplier ));
        process.stderr.write("Raising target_bg for noisy / raw CGM data, from " + convert_bg(target_bg, profile) + " to " + convert_bg(adjustedTargetBG, profile) + "; ");
        min_bg = adjustedMinBG;
        target_bg = adjustedTargetBG;
        max_bg = adjustedMaxBG;
    }

    // min_bg thresholds: 80->60, 90->65, 100->70, 110->75, 120->80
    /*
      From the configured target, not the activity-raised one. The threshold is
      the "tell the user" line rather than a dosing input, and raising it during
      exercise manufactures the prompts FR-07 exists to remove. The raise still
      applies to every dosing comparison below.
    */
    var thresholdBase = min_bg - activityRaiseApplied;
    threshold = thresholdBase - 0.5*(thresholdBase-40);
    // Set threshold to the user's setting, as long as it's between 60-120 and above the default calculated threshold
    var thresholdSetting = typeof profile.threshold_setting === 'number' && !isNaN(profile.threshold_setting)
        ? profile.threshold_setting
        : 60;
    threshold = Math.min(Math.max(thresholdSetting, threshold, 60), 120);
    console.error(`Threshold set to ${convert_bg(threshold, profile)}`);

// If iob_data or its required properties are missing, return.
// This has to be checked after checking that we're not in one of the CGM-data-related error conditions handled above,
// and before attempting to use iob_data below.

// Adjust ISF based on sensitivityRatio
    var isfreason = ""
    var profile_sens = round(sensitivity,1);
    var sens = sensitivity;
    if (typeof autosens_data !== 'undefined' && autosens_data) {
        sens = sensitivity / sensitivityRatio;
        sens = round(sens, 1);
        if (sens !== sensitivity) {
            process.stderr.write("ISF from "+ convert_bg(sensitivity,profile) +" to " + convert_bg(sens,profile));
        } else {
            process.stderr.write("ISF unchanged: "+ convert_bg(sens,profile));
        }
        //process.stderr.write(" (autosens ratio "+sensitivityRatio+")");
        isfreason += "Autosens ratio: " + round(sensitivityRatio, 2) + ", ISF: " + convert_bg(sensitivity,profile) + "\u2192" + convert_bg(sens,profile);

    }
    console.error("CR:" + carbRatio);

    if (typeof iob_data === 'undefined' ) {
        rT.error ='Error: iob_data undefined. ';
        return tag(rT, 'error.iob_undefined');
    }

    var iobArray = iob_data;

    if (typeof(iob_data.length) && iob_data.length > 1) {
        iob_data = iobArray[0];
    }

    if (typeof iob_data.activity === 'undefined' || typeof iob_data.iob === 'undefined' ) {
        rT.error ='Error: iob_data missing some property. ';
        return tag(rT, 'error.iob_missing_property');
    }

// Compare currenttemp to iob_data.lastTemp and cancel temp if they don't match, as a safety check
// This should occur after checking that we're not in one of the CGM-data-related error conditions handled above,
// and before returning (doing nothing) below if eventualBG is undefined.
    var lastTempAge;
    if (typeof iob_data.lastTemp !== 'undefined' ) {
        lastTempAge = round(( new Date(systemTime).getTime() - iob_data.lastTemp.date ) / 60000); // in minutes
    } else {
        lastTempAge = 0;
    }
    //console.error("currenttemp:",currenttemp,"lastTemp:",JSON.stringify(iob_data.lastTemp),"lastTempAge:",lastTempAge,"m");
    var tempModulus = (lastTempAge + currenttemp.duration) % 30;
    console.error("currenttemp:" + currenttemp.rate + " lastTempAge:" + lastTempAge + "m, tempModulus:" + tempModulus + "m");
    rT.temp = 'absolute';
    rT.deliverAt = deliverAt;
    if ( microBolusAllowed && currenttemp && iob_data.lastTemp && currenttemp.rate !== iob_data.lastTemp.rate && lastTempAge > 10 && currenttemp.duration ) {
        rT.reason = "Warning: currenttemp rate " + currenttemp.rate + " != lastTemp rate " + iob_data.lastTemp.rate + " from pumphistory; canceling temp"; // reason.conclusion started
        return tag(tempBasalFunctions.setTempBasal(0, 0, profile, rT, currenttemp), 'temp.cancel_rate_mismatch');
    }
    if ( currenttemp && iob_data.lastTemp && currenttemp.duration > 0 ) {
        //console.error(lastTempAge, round(iob_data.lastTemp.duration,1), round(lastTempAge - iob_data.lastTemp.duration,1));
        var lastTempEnded = lastTempAge - iob_data.lastTemp.duration;
        if ( lastTempEnded > 5 && lastTempAge > 10 ) {
            rT.reason = "Warning: currenttemp running but lastTemp from pumphistory ended " + lastTempEnded + "m ago; canceling temp"; // reason.conclusion started
            //console.error(currenttemp, round(iob_data.lastTemp,1), round(lastTempAge,1));
            return tag(tempBasalFunctions.setTempBasal(0, 0, profile, rT, currenttemp), 'temp.cancel_lasttemp_ended');
        }
    }

// Calculate BGI, deviation, and eventualBG.
// This has to happen after we obtain iob_data

    //calculate BG impact: the amount BG "should" be rising or falling based on insulin activity alone
    var bgi = round(( -iob_data.activity * sens * 5 ), 2);
    // project deviations for 30 minutes
    var deviation = round( 30 / 5 * ( minDelta - bgi ) );
    // don't overreact to a big negative delta: use minAvgDelta if deviation is negative
    if (deviation < 0) {
        deviation = round( (30 / 5) * ( minAvgDelta - bgi ) );
        // and if deviation is still negative, use long_avgdelta
        if (deviation < 0) {
            deviation = round( (30 / 5) * ( glucose_status.long_avgdelta - bgi ) );
        }
    }

    // calculate the naive (bolus calculator math) eventual BG based on net IOB and sensitivity
    var naive_eventualBG = bg;
    if (iob_data.iob > 0) {
        naive_eventualBG = round( bg - (iob_data.iob * sens) );
    } else { // if IOB is negative, be more conservative and use the lower of sens, profile.sens
        naive_eventualBG = round( bg - (iob_data.iob * Math.min(sens, sensitivity) ) );
    }
    // and adjust it for the deviation above
    var eventualBG = naive_eventualBG + deviation;

    if (typeof eventualBG === 'undefined' || isNaN(eventualBG)) {
        rT.error ='Error: could not calculate eventualBG. Sensitivity: ' + sens + ' Deviation: ' + deviation;
        return tag(rT, 'error.no_eventual_bg');
    }
    var expectedDelta = calculate_expected_delta(target_bg, eventualBG, bgi);
    var minPredBG;
    var minGuardBG;



    //console.error(reservoir_data);

// Initialize rT (requestedTemp) object. Has to be done after eventualBG is calculated.
    rT = {
        'temp': 'absolute'
        , 'bg': bg
        , 'tick': tick
        , 'eventualBG': eventualBG
        , 'insulinReq': 0
        , 'reservoir' : reservoir_data // The expected reservoir volume at which to deliver the microbolus (the reservoir volume from right before the last pumphistory run)
        , 'deliverAt' : deliverAt // The time at which the microbolus should be delivered
        , 'sensitivityRatio' : sensitivityRatio
        , 'CR' : round(carbRatio, 1)
        , 'current_target': round(target_bg, 0)
        , 'insulinForManualBolus': insulinForManualBolus
        , 'manualBolusErrorString': manualBolusErrorString
        , 'minDelta':  minDelta
        , 'expectedDelta':  expectedDelta
        , 'minGuardBG':  minGuardBG
        , 'minPredBG':  minPredBG
        , 'threshold': convert_bg(threshold, profile)
    };

// Generate predicted future BGs based on IOB, COB, and current absorption rate

// Initialize and calculate variables used for predicting BGs
    var COBpredBGs = [];
    var IOBpredBGs = [];
    var UAMpredBGs = [];
    var ZTpredBGs = [];
    COBpredBGs.push(bg);
    IOBpredBGs.push(bg);
    ZTpredBGs.push(bg);
    UAMpredBGs.push(bg);
    let enableSMB = false;

    // If SMB is always off, don't bother checking if we should enable SMBs
    if (smbIsOff) {
        console.error("SMBs are always off.");
        enableSMB = false;
    } else {
        enableSMB = enable_smb(
            profile,
            microBolusAllowed,
            meal_data,
            bg,
            target_bg,
            high_bg,
            trio_custom_variables,
            systemTime
        );
    }

    var enableUAM = (profile.enableUAM);

    //console.error(meal_data);
    // carb impact and duration are 0 unless changed below
    var ci = 0;
    var cid = 0;
    // calculate current carb absorption rate, and how long to absorb all carbs
    // CI = current carb impact on BG in mg/dL/5m
    ci = round((minDelta - bgi),1);
    var uci = round((minDelta - bgi),1);
    // ISF (mg/dL/U) / CR (g/U) = CSF (mg/dL/g)

    // use autosens-adjusted sens to counteract autosens meal insulin dosing adjustments so that
    // autotuned CR is still in effect even when basals and ISF are being adjusted by TT or autosens
    // this avoids overdosing insulin for large meals when low temp targets are active
    var csf = sens / carbRatio;
    console.error("profile.sens:" + convert_bg(sensitivity,profile) + ", sens:" + convert_bg(sens,profile) + ", CSF:" + round(csf,1));

    var maxCarbAbsorptionRate = 30; // g/h; maximum rate to assume carbs will absorb if no CI observed
    // limitLog Carb Impact to maxCarbAbsorptionRate * csf in mg/dL per 5m
    var maxCI = round(maxCarbAbsorptionRate*csf*5/60,1);
    if (ci > maxCI) {
        console.error("Limiting carb impact from " + ci + " to " + maxCI + "mg/dL/5m (" + maxCarbAbsorptionRate + "g/h)");
        ci = maxCI;
    }
    var remainingCATimeMin = 3; // h; minimum duration of expected not-yet-observed carb absorption
    // adjust remainingCATime (instead of CR) for autosens if sensitivityRatio defined
    if (sensitivityRatio) {
        remainingCATimeMin = remainingCATimeMin / sensitivityRatio;
    }
    // 20 g/h means that anything <= 60g will get a remainingCATimeMin, 80g will get 4h, and 120g 6h
    // when actual absorption ramps up it will take over from remainingCATime
    var assumedCarbAbsorptionRate = 20; // g/h; maximum rate to assume carbs will absorb if no CI observed
    var remainingCATime = remainingCATimeMin;
    if (meal_data.carbs) {
        // if carbs * assumedCarbAbsorptionRate > remainingCATimeMin, raise it
        // so <= 90g is assumed to take 3h, and 120g=4h
        remainingCATimeMin = Math.max(remainingCATimeMin, meal_data.mealCOB/assumedCarbAbsorptionRate);
        var lastCarbAge = round(( new Date(systemTime).getTime() - meal_data.lastCarbTime ) / 60000);
        //console.error(meal_data.lastCarbTime, lastCarbAge);

        var fractionCOBAbsorbed = ( meal_data.carbs - meal_data.mealCOB ) / meal_data.carbs;
        // if the lastCarbTime was 1h ago, increase remainingCATime by 1.5 hours
        remainingCATime = remainingCATimeMin + 1.5 * lastCarbAge/60;
        remainingCATime = round(remainingCATime,1);
        //console.error(fractionCOBAbsorbed, remainingCATimeAdjustment, remainingCATime)
        console.error("Last carbs " + lastCarbAge + " minutes ago; remainingCATime:" + remainingCATime + "hours; " + round(fractionCOBAbsorbed*100, 1) + "% carbs absorbed");
    }

    // calculate the number of carbs absorbed over remainingCATime hours at current CI
    // CI (mg/dL/5m) * (5m)/5 (m) * 60 (min/hr) * 4 (h) / 2 (linear decay factor) = total carb impact (mg/dL)
    var totalCI = Math.max(0, ci / 5 * 60 * remainingCATime / 2);
    // totalCI (mg/dL) / CSF (mg/dL/g) = total carbs absorbed (g)
    var totalCA = totalCI / csf;
    var remainingCarbsCap = 90; // default to 90
    var remainingCarbsFraction = 1;
    if (profile.remainingCarbsCap) { remainingCarbsCap = Math.min(90,profile.remainingCarbsCap); }
    if (profile.remainingCarbsFraction) { remainingCarbsFraction = Math.min(1,profile.remainingCarbsFraction); }
    var remainingCarbsIgnore = 1 - remainingCarbsFraction;
    var remainingCarbs = Math.max(0, meal_data.mealCOB - totalCA - meal_data.carbs*remainingCarbsIgnore);
    remainingCarbs = Math.min(remainingCarbsCap,remainingCarbs);
    // assume remainingCarbs will absorb in a /\ shaped bilinear curve
    // peaking at remainingCATime / 2 and ending at remainingCATime hours
    // area of the /\ triangle is the same as a remainingCIpeak-height rectangle out to remainingCATime/2
    // remainingCIpeak (mg/dL/5m) = remainingCarbs (g) * CSF (mg/dL/g) * 5 (m/5m) * 1h/60m / (remainingCATime/2) (h)
    var remainingCIpeak = remainingCarbs * csf * 5 / 60 / (remainingCATime/2);
    //console.error(profile.min_5m_carbimpact,ci,totalCI,totalCA,remainingCarbs,remainingCI,remainingCATime);

    // calculate peak deviation in last hour, and slope from that to current deviation
    var slopeFromMaxDeviation = round(meal_data.slopeFromMaxDeviation,2);
    // calculate lowest deviation in last hour, and slope from that to current deviation
    var slopeFromMinDeviation = round(meal_data.slopeFromMinDeviation,2);
    // assume deviations will drop back down at least at 1/3 the rate they ramped up
    var slopeFromDeviations = Math.min(slopeFromMaxDeviation,-slopeFromMinDeviation/3);
    //console.error(slopeFromMaxDeviation);

    //5m data points = g * (1U/10g) * (40mg/dL/1U) / (mg/dL/5m)
    // duration (in 5m data points) = COB (g) * CSF (mg/dL/g) / ci (mg/dL/5m)
    // limitLog cid to remainingCATime hours: the reset goes to remainingCI
    var nfcid = 0;
    if (ci === 0) {
        // avoid divide by zero
        cid = 0;
    } else { cid = Math.min(remainingCATime*60/5/2,Math.max(0, meal_data.mealCOB * csf / ci )); }

    // duration (hours) = duration (5m) * 5 / 60 * 2 (to account for linear decay)
    console.error("Carb Impact:" + ci + "mg/dL per 5m; CI Duration:" + round(cid*5/60*2,1) + "hours; remaining CI (" + remainingCATime/2 + "h peak):" + round(remainingCIpeak,1) + "mg/dL per 5m");

    var minIOBPredBG = 999;
    var minCOBPredBG = 999;
    var minUAMPredBG = 999;
    //minGuardBG = bg;
    var minCOBGuardBG = 999;
    var minUAMGuardBG = 999;
    var minIOBGuardBG = 999;
    var minZTGuardBG = 999;
    // minPredBG is declared further up, where rT is assembled; this is the same binding.
    var avgPredBG;
    var IOBpredBG = eventualBG;
    /*
      COBpredBG and UAMpredBG were assigned inside the prediction loop below without
      ever being declared. Under 'use strict' that assignment throws - and because
      the loop is wrapped in a try/catch that reports "Problem with iobArray" and
      carries on, the throw was swallowed and *every* prediction curve was silently
      abandoned. Replay showed the cost: TIR on dawn-phenomenon fell from 100% to
      85.8% and TBR<70 rose from 0% to 14.2%, with no error anywhere in the output.
    */
    var COBpredBG;
    var UAMpredBG;
    var maxIOBPredBG = bg;
    var maxCOBPredBG = bg;
    var maxUAMPredBG = bg;
    var eventualPredBG = bg;
    var lastIOBpredBG;
    var lastCOBpredBG;
    var lastUAMpredBG;
    var lastZTpredBG;
    var UAMduration = 0;
    var remainingCItotal = 0;
    var remainingCIs = [];
    var predCIs = [];
    try {
        iobArray.forEach(function(iobTick) {
            //console.error(iobTick);
            var predBGI = round(( -iobTick.activity * sens * 5 ), 2);
            var predZTBGI = round(( -iobTick.iobWithZeroTemp.activity * sens * 5 ), 2);
            var ZTpredBG = naive_eventualBG;

            // for IOBpredBGs, predicted deviation impact drops linearly from current deviation down to zero
            // over 60 minutes (data points every 5m)
            var predDev = ci * ( 1 - Math.min(1,IOBpredBGs.length/(60/5)) );

            // Adding dynamic ISF in predictions for ZT and IOB. Modification from Tim Street's AAPS but with default as off:
            switch(true) {
                case dynISFenabled && !enable_sigmoid:
                    //IOBpredBG = IOBpredBGs[IOBpredBGs.length-1] + predBGI + predDev; // Adding dynamic ISF in predictions for UAM, ZT and IOB:
                    IOBpredBG = IOBpredBGs[IOBpredBGs.length-1] + (round(( -iobTick.activity * (1800 / ( tdd * adjustmentFactor * (Math.log((Math.max( IOBpredBGs[IOBpredBGs.length-1],39) / insulinFactor ) + 1 ) ) )) * 5 ),2)) + predDev;
                    //var ZTpredBG = ZTpredBGs[ZTpredBGs.length-1] + predZTBGI; // Adding dynamic ISF in predictions for UAM, ZT and IOB:
                    ZTpredBG = ZTpredBGs[ZTpredBGs.length-1] + (round(( -iobTick.iobWithZeroTemp.activity * (1800 / ( tdd * adjustmentFactor * (Math.log(( Math.max(ZTpredBGs[ZTpredBGs.length-1],39) / insulinFactor ) + 1 ) ) )) * 5 ), 2));
                    console.log("Dynamic ISF (Logarithmic Formula) )adjusted predictions for IOB and ZT: IOBpredBG: " + round(IOBpredBG,2) + " , ZTpredBG: " + round(ZTpredBG,2));
                    break;
                default:
                    IOBpredBG = IOBpredBGs[IOBpredBGs.length-1] + predBGI + predDev;
                    // calculate predBGs with long zero temp without deviations
                    ZTpredBG = ZTpredBGs[ZTpredBGs.length-1] + predZTBGI;
            }

            // for COBpredBGs, predicted carb impact drops linearly from current carb impact down to zero
            // eventually accounting for all carbs (if they can be absorbed over DIA)
            var predCI = Math.max(0, Math.max(0,ci) * ( 1 - COBpredBGs.length/Math.max(cid*2,1) ) );
            // if any carbs aren't absorbed after remainingCATime hours, assume they'll absorb in a /\ shaped
            // bilinear curve peaking at remainingCIpeak at remainingCATime/2 hours (remainingCATime/2*12 * 5m)
            // and ending at remainingCATime h (remainingCATime*12 * 5m intervals)
            var intervals = Math.min( COBpredBGs.length, (remainingCATime*12)-COBpredBGs.length );
            var remainingCI = Math.max(0, intervals / (remainingCATime/2*12) * remainingCIpeak );
            remainingCItotal += predCI+remainingCI;
            remainingCIs.push(round(remainingCI,0));
            predCIs.push(round(predCI,0));
            //process.stderr.write(round(predCI,1)+"+"+round(remainingCI,1)+" ");
            COBpredBG = COBpredBGs[COBpredBGs.length-1] + predBGI + Math.min(0,predDev) + predCI + remainingCI;
            // for UAMpredBGs, predicted carb impact drops at slopeFromDeviations
            // calculate predicted CI from UAM based on slopeFromDeviations
            var predUCIslope = Math.max(0, uci + ( UAMpredBGs.length*slopeFromDeviations ) );
            // if slopeFromDeviations is too flat, predicted deviation impact drops linearly from
            // current deviation down to zero over 3h (data points every 5m)
            var predUCImax = Math.max(0, uci * ( 1 - UAMpredBGs.length/Math.max(3*60/5,1) ) );
            //console.error(predUCIslope, predUCImax);
            // predicted CI from UAM is the lesser of CI based on deviationSlope or DIA
            var predUCI = Math.min(predUCIslope, predUCImax);
            if(predUCI>0) {
                //console.error(UAMpredBGs.length,slopeFromDeviations, predUCI);
                UAMduration=round((UAMpredBGs.length+1)*5/60,1);
            }

            // Adding dynamic ISF in predictions for UAM. Modification from Tim Street's AAPS but with default as off:
            switch(true) {
                case dynISFenabled && !enable_sigmoid:
                    //UAMpredBG = UAMpredBGs[UAMpredBGs.length-1] + predBGI + Math.min(0, predDev) + predUCI; // Adding dynamic ISF in predictions for UAM:
                    UAMpredBG = UAMpredBGs[UAMpredBGs.length-1] + (round(( -iobTick.activity * (1800 / ( tdd * adjustmentFactor * (Math.log(( Math.max(UAMpredBGs[UAMpredBGs.length-1],39) / insulinFactor ) + 1 ) ) )) * 5 ),2)) + Math.min(0, predDev) + predUCI;
                    console.log("Dynamic ISF (Logarithmic Formula) adjusted prediction for UAM: UAMpredBG: " + round(UAMpredBG,2));
                    break;
                default:
                    UAMpredBG = UAMpredBGs[UAMpredBGs.length-1] + predBGI + Math.min(0, predDev) + predUCI;
            }
            //console.error(predBGI, predCI, predUCI);
            // truncate all BG predictions at 4 hours
            if ( IOBpredBGs.length < 48 ) { IOBpredBGs.push(IOBpredBG); }
            if ( COBpredBGs.length < 48 ) { COBpredBGs.push(COBpredBG); }
            if ( UAMpredBGs.length < 48 ) { UAMpredBGs.push(UAMpredBG); }
            if ( ZTpredBGs.length < 48 ) { ZTpredBGs.push(ZTpredBG); }
            // calculate minGuardBGs without a wait from COB, UAM, IOB predBGs
            if ( COBpredBG < minCOBGuardBG ) { minCOBGuardBG = round(COBpredBG); }
            if ( UAMpredBG < minUAMGuardBG ) { minUAMGuardBG = round(UAMpredBG); }
            if ( IOBpredBG < minIOBGuardBG ) { minIOBGuardBG = round(IOBpredBG); }
            if ( ZTpredBG < minZTGuardBG ) { minZTGuardBG = round(ZTpredBG); }

            // set minPredBGs starting when currently-dosed insulin activity will peak
            // look ahead 60m (regardless of insulin type) so as to be less aggressive on slower insulins
            var insulinPeakTime = 60;
            // add 30m to allow for insulin delivery (SMBs or temps)
            insulinPeakTime = 90;
            var insulinPeak5m = (insulinPeakTime/60)*12;
            //console.error(insulinPeakTime, insulinPeak5m, profile.insulinPeakTime, profile.curve);

            // wait 90m before setting minIOBPredBG
            if ( IOBpredBGs.length > insulinPeak5m && (IOBpredBG < minIOBPredBG) ) { minIOBPredBG = round(IOBpredBG); }
            if ( IOBpredBG > maxIOBPredBG ) { maxIOBPredBG = IOBpredBG; }
            // wait 85-105m before setting COB and 60m for UAM minPredBGs
            if ( (cid || remainingCIpeak > 0) && COBpredBGs.length > insulinPeak5m && (COBpredBG < minCOBPredBG) ) { minCOBPredBG = round(COBpredBG); }
            if ( (cid || remainingCIpeak > 0) && COBpredBG > maxIOBPredBG ) { maxCOBPredBG = COBpredBG; }
            if ( enableUAM && UAMpredBGs.length > 12 && (UAMpredBG < minUAMPredBG) ) { minUAMPredBG = round(UAMpredBG); }
            if ( enableUAM && UAMpredBG > maxIOBPredBG ) { maxUAMPredBG = UAMpredBG; }
        });
        // set eventualBG to include effect of carbs
        //console.error("PredBGs:",JSON.stringify(predBGs));
    } catch (e) {
        console.error("Problem with iobArray.  Optional feature Advanced Meal Assist disabled");
    }
    if (meal_data.mealCOB) {
        console.error("predCIs (mg/dL/5m):" + predCIs.join(" "));
        console.error("remainingCIs:      " + remainingCIs.join(" "));
    }
    rT.predBGs = {};
    IOBpredBGs.forEach(function(p, i, theArray) {
        theArray[i] = round(Math.min(401,Math.max(39,p)));
    });
    for (var i=IOBpredBGs.length-1; i > 12; i--) {

        if (IOBpredBGs[i-1] !== IOBpredBGs[i]) { break; }
        else { IOBpredBGs.pop(); }
    }
    rT.predBGs.IOB = IOBpredBGs;
    lastIOBpredBG=round(IOBpredBGs[IOBpredBGs.length-1]);
    ZTpredBGs.forEach(function(p, i, theArray) {
        theArray[i] = round(Math.min(401,Math.max(39,p)));
    });
    for (i=ZTpredBGs.length-1; i > 6; i--) {
        // stop displaying ZTpredBGs once they're rising and above target
        if (ZTpredBGs[i-1] >= ZTpredBGs[i] || ZTpredBGs[i] <= target_bg) { break; }
        else { ZTpredBGs.pop(); }
    }
    rT.predBGs.ZT = ZTpredBGs;
    lastZTpredBG=round(ZTpredBGs[ZTpredBGs.length-1]);
    if (meal_data.mealCOB > 0 && ( ci > 0 || remainingCIpeak > 0 )) {
        COBpredBGs.forEach(function(p, i, theArray) {
            theArray[i] = round(Math.min(1500,Math.max(39,p)));
        });
        for (i=COBpredBGs.length-1; i > 12; i--) {
            if (COBpredBGs[i-1] !== COBpredBGs[i]) { break; }
            else { COBpredBGs.pop(); }
        }
        rT.predBGs.COB = COBpredBGs;
        lastCOBpredBG=round(COBpredBGs[COBpredBGs.length-1]);
        eventualBG = Math.max(eventualBG, round(COBpredBGs[COBpredBGs.length-1]));
        console.error("COBpredBG: " + round(COBpredBGs[COBpredBGs.length-1]) );
    }
    if (ci > 0 || remainingCIpeak > 0) {
        if (enableUAM) {
            UAMpredBGs.forEach(function(p, i, theArray) {
                theArray[i] = round(Math.min(401,Math.max(39,p)));
            });
            for (i=UAMpredBGs.length-1; i > 12; i--) {
                if (UAMpredBGs[i-1] !== UAMpredBGs[i]) { break; }
                else { UAMpredBGs.pop(); }
            }
            rT.predBGs.UAM = UAMpredBGs;
            lastUAMpredBG=round(UAMpredBGs[UAMpredBGs.length-1]);
            if (UAMpredBGs[UAMpredBGs.length-1]) {
                eventualBG = Math.max(eventualBG, round(UAMpredBGs[UAMpredBGs.length-1]) );
            }
        }

        // set eventualBG based on COB or UAM predBGs
        rT.eventualBG = eventualBG;
    }

    console.error("UAM Impact:" + uci + "mg/dL per 5m; UAM Duration:" + UAMduration + "hours");

    minIOBPredBG = Math.max(39,minIOBPredBG);
    minCOBPredBG = Math.max(39,minCOBPredBG);
    minUAMPredBG = Math.max(39,minUAMPredBG);
    minPredBG = round(minIOBPredBG);

    var fractionCarbsLeft = meal_data.mealCOB/meal_data.carbs;
    // if we have COB and UAM is enabled, average both
    if ( minUAMPredBG < 999 && minCOBPredBG < 999 ) {
        // weight COBpredBG vs. UAMpredBG based on how many carbs remain as COB
        avgPredBG = round( (1-fractionCarbsLeft)*UAMpredBG + fractionCarbsLeft*COBpredBG );
        // if UAM is disabled, average IOB and COB
    } else if ( minCOBPredBG < 999 ) {
        avgPredBG = round( (IOBpredBG + COBpredBG)/2 );
        // if we have UAM but no COB, average IOB and UAM
    } else if ( minUAMPredBG < 999 ) {
        avgPredBG = round( (IOBpredBG + UAMpredBG)/2 );
    } else {
        avgPredBG = round( IOBpredBG );
    }
    // if avgPredBG is below minZTGuardBG, bring it up to that level
    if ( minZTGuardBG > avgPredBG ) {
        avgPredBG = minZTGuardBG;
    }

    // if we have both minCOBGuardBG and minUAMGuardBG, blend according to fractionCarbsLeft
    if ( (cid || remainingCIpeak > 0) ) {
        if ( enableUAM ) {
            minGuardBG = fractionCarbsLeft*minCOBGuardBG + (1-fractionCarbsLeft)*minUAMGuardBG;
        } else {
            minGuardBG = minCOBGuardBG;
        }
    } else if ( enableUAM ) {
        minGuardBG = minUAMGuardBG;
    } else {
        minGuardBG = minIOBGuardBG;
    }
    minGuardBG = round(minGuardBG);
    //console.error(minCOBGuardBG, minUAMGuardBG, minIOBGuardBG, minGuardBG);

    var minZTUAMPredBG = minUAMPredBG;
    // if minZTGuardBG is below threshold, bring down any super-high minUAMPredBG by averaging
    // this helps prevent UAM from giving too much insulin in case absorption falls off suddenly
    if ( minZTGuardBG < threshold ) {
        minZTUAMPredBG = (minUAMPredBG + minZTGuardBG) / 2;
    // if minZTGuardBG is between threshold and target, blend in the averaging
    } else if ( minZTGuardBG < target_bg ) {
        // target 100, threshold 70, minZTGuardBG 85 gives 50%: (85-70) / (100-70)
        var blendPct = (minZTGuardBG-threshold) / (target_bg-threshold);
        var blendedMinZTGuardBG = minUAMPredBG*blendPct + minZTGuardBG*(1-blendPct);
        minZTUAMPredBG = (minUAMPredBG + blendedMinZTGuardBG) / 2;
        //minZTUAMPredBG = minUAMPredBG - target_bg + minZTGuardBG;
    // if minUAMPredBG is below minZTGuardBG, bring minUAMPredBG up by averaging
    // this allows more insulin if lastUAMPredBG is below target, but minZTGuardBG is still high
    } else if ( minZTGuardBG > minUAMPredBG ) {
        minZTUAMPredBG = (minUAMPredBG + minZTGuardBG) / 2;
    }
    minZTUAMPredBG = round(minZTUAMPredBG);
    //console.error("minUAMPredBG:",minUAMPredBG,"minZTGuardBG:",minZTGuardBG,"minZTUAMPredBG:",minZTUAMPredBG);
    // if any carbs have been entered recently
    if (meal_data.carbs) {

        // if UAM is disabled, use max of minIOBPredBG, minCOBPredBG
        if ( ! enableUAM && minCOBPredBG < 999 ) {
            minPredBG = round(Math.max(minIOBPredBG, minCOBPredBG));
        // if we have COB, use minCOBPredBG, or blendedMinPredBG if it's higher
        } else if ( minCOBPredBG < 999 ) {
            // calculate blendedMinPredBG based on how many carbs remain as COB
            var blendedMinPredBG = fractionCarbsLeft*minCOBPredBG + (1-fractionCarbsLeft)*minZTUAMPredBG;
            // if blendedMinPredBG > minCOBPredBG, use that instead
            minPredBG = round(Math.max(minIOBPredBG, minCOBPredBG, blendedMinPredBG));
        // if carbs have been entered, but have expired, use minUAMPredBG
        } else if ( enableUAM ) {
            minPredBG = minZTUAMPredBG;
        } else {
            minPredBG = minGuardBG;
        }
    // in pure UAM mode, use the higher of minIOBPredBG,minUAMPredBG
    } else if ( enableUAM ) {
        minPredBG = round(Math.max(minIOBPredBG,minZTUAMPredBG));
    }

    // make sure minPredBG isn't higher than avgPredBG
    minPredBG = Math.min( minPredBG, avgPredBG );

// Print summary variables based on predBGs etc.

    process.stderr.write("minPredBG: "+minPredBG+" minIOBPredBG: "+minIOBPredBG+" minZTGuardBG: "+minZTGuardBG);
    if (minCOBPredBG < 999) {
        process.stderr.write(" minCOBPredBG: "+minCOBPredBG);
    }
    if (minUAMPredBG < 999) {
        process.stderr.write(" minUAMPredBG: "+minUAMPredBG);
    }
    console.error(" avgPredBG:" + avgPredBG + " COB/Carbs:" + meal_data.mealCOB + "/" + meal_data.carbs);
    // But if the COB line falls off a cliff, don't trust UAM too much:
    // use maxCOBPredBG if it's been set and lower than minPredBG
    if ( maxCOBPredBG > bg ) {
        minPredBG = Math.min(minPredBG, maxCOBPredBG);
    }

    rT.COB=meal_data.mealCOB;
    rT.IOB=iob_data.iob;
    rT.BGI=convert_bg(bgi,profile);
    rT.deviation=convert_bg(deviation, profile);
    rT.ISF=convert_bg(sens, profile);
    rT.CR=round(carbRatio, 1);
    rT.target_bg=convert_bg(target_bg, profile);
    rT.reason = isfreason + ", COB: " + rT.COB + ", Dev: " + rT.deviation + ", BGI: " + rT.BGI + ", CR: " + rT.CR + ", Target: " + targetLog + ", minPredBG " + convert_bg(minPredBG, profile) + ", minGuardBG " + convert_bg(minGuardBG, profile) + ", IOBpredBG " + convert_bg(lastIOBpredBG, profile);
    if (lastCOBpredBG > 0) {
        rT.reason += ", COBpredBG " + convert_bg(lastCOBpredBG, profile);
    }
    if (lastUAMpredBG > 0) {
        rT.reason += ", UAMpredBG " + convert_bg(lastUAMpredBG, profile);
    }
    rT.reason += tddReason;

    rT.reason += "; "; // reason.conclusion started

    /*
      FR-03: the same values the reason string above reports, as data. Recorded here
      because this is the point where every prediction curve has been evaluated and
      the sensitivity for this cycle is settled - before the dosing cascade begins,
      so it is attached no matter which branch ends up returning.

      The early bail-outs above (unusable CGM data, missing IOB) return before this
      line and carry only a branch id, which is correct: on those paths these values
      were never computed, and emitting zeros would be inventing data.
    */
    decision.record(rT, 'activity', {
        reason: activity.reason
        , actionable: activityActionable
        , level: activity.level
        , intensity: activity.intensity
        , factor: activity.factor
        , target_raise: activityActionable ? activity.target_raise : 0
        , hr_excess: activity.hr_excess
        , steps_5m: activity.steps_5m
        , corroborated: activity.corroborated
        , sleep_state: activity.sleep_state
        , stale_minutes: activity.stale_minutes
        , minutes_since_onset: activity.minutes_since_onset
        , ratio_from: activityApplied ? activityApplied.from : null
        , ratio_to: activityApplied ? activityApplied.to : null
    });

    decision.record(rT, 'inputs', {
        bg: bg
        , delta: glucose_status.delta
        , short_avgdelta: glucose_status.short_avgdelta
        , long_avgdelta: glucose_status.long_avgdelta
        , iob: iob_data.iob
        , cob: meal_data.mealCOB
        , target_bg: target_bg
        , min_bg: min_bg
        , max_bg: max_bg
        , threshold: threshold
        , current_basal: profile_current_basal
        , microBolusAllowed: microBolusAllowed === true
        , enableSMB: enableSMB === true
    });

    /*
      FR-05 telemetry. Recorded whenever an estimate exists, regardless of
      whether it is allowed to influence dosing, so the filtered rate can be
      compared against `delta` over real data before it is trusted with one.

      `rate` is in the same units as `delta` (mg/dL per 5 min), so the two are
      directly comparable in a log or a replay report.
    */
    if (gEstimate) {
        decision.record(rT, 'glucose', {
            estimator_active: estimatorActive
            , level: gEstimate.level
            , level_sigma: gEstimate.level_sigma
            , rate: gEstimate.rate
            , rate_sigma: gEstimate.rate_sigma
            , compression_suspected: gEstimate.compression_suspected === true
            , compression_recent: gEstimate.compression_recent === true
            , warmup: gEstimate.warmup === true
            , warmup_reason: gEstimate.warmup_reason
            , readings_used: gEstimate.readings_used
            , readings_rejected: gEstimate.readings_rejected
        });
    }

    decision.record(rT, 'predictions', {
        eventualBG: eventualBG
        , naive_eventualBG: naive_eventualBG
        , minPredBG: minPredBG
        , minGuardBG: minGuardBG
        , minIOBPredBG: minIOBPredBG
        , lastIOBpredBG: lastIOBpredBG
        , lastCOBpredBG: lastCOBpredBG > 0 ? lastCOBpredBG : undefined
        , lastUAMpredBG: lastUAMpredBG > 0 ? lastUAMpredBG : undefined
        , expectedDelta: expectedDelta
        , minDelta: minDelta
    });

    function isFiniteNumberLocal(value) {
        return typeof value === 'number' && isFinite(value);
    }
    var autotuneTelemetry = {
        reason: adaptation.reason
        , actionable: adaptation.actionable
        , corridor_reclamped: adaptation.clamped
    };
    ['basal_factor', 'cr_factor', 'confidence'].forEach(function (key) {
        var value = adaptation[key];
        if (typeof value === 'number' && isFinite(value)) { autotuneTelemetry[key] = value; }
    });
    /*
      isf_factor reports what was APPLIED, not what was stored, so that a reader
      comparing it against the ISF in the same section is never misled. The stored
      value is reported alongside it when the two differ.
    */
    if (isFinite(appliedIsfFactor)) { autotuneTelemetry.isf_factor = appliedIsfFactor; }
    if (isFiniteNumberLocal(adaptation.basal_hour)) { autotuneTelemetry.basal_hour = adaptation.basal_hour; }
    if (isfFactorWithheld) {
        autotuneTelemetry.isf_factor_withheld = true;
        autotuneTelemetry.isf_factor_stored = adaptation.isf_factor;
    }

    decision.record(rT, 'adaptation', {
        sensitivityRatio: sensitivityRatio
        , sens: sens
        , carbRatio: carbRatio
        , dynISFenabled: dynISFenabled === true
        , autosens_ratio: autosens_data ? autosens_data.ratio : undefined
        , adaptive_state_reset: adaptive ? adaptive.reset : undefined
        , adaptive_state_reset_reason: adaptive ? adaptive.reset_reason : undefined
        /*
          FR-08, nested as the FR specifies, which also keeps it clear of the keys
          above: `sens` and `carbRatio` here are the values actually used, already
          multiplied by these factors.

          decision.record() drops a non-finite value, but it does not recurse, so a
          NaN inside a nested object would survive. The factors are finite by
          construction in applyStored(), and the nesting is built below rather than
          spread, so that guarantee is stated in one place instead of assumed here.
        */
        , autotune: autotuneTelemetry
    });

    /*
      FR-06: unannounced meal detection.

      Runs here because this is the point where `sens` is settled - the detector
      converts accumulated deviation into carbs, and doing that with the static
      profile ISF while the cascade doses on a dynamic one would make the two
      disagree. It is also before any dosing decision, so the result is
      available to the SMB caps below.

      Only when the caller passes adaptive_state: the detector needs a deviation
      history longer than cob.js produces, and that history lives in
      adaptive_state.meal. Without it there is no detection and behaviour is
      exactly today's - which is also what happens for the first hour after any
      state reset, by design.
    */
    var detectedMeal = mealDetect.noDetection('disabled');
    if (adaptive && adaptive.state && adaptive.state.meal) {
        mealDetect.appendDeviation(adaptive.state.meal, systemTime, meal_data.currentDeviation);
        detectedMeal = mealDetect.detect(adaptive.state.meal, {
            now: systemTime
            , profile: { carb_ratio: carbRatio, sens: sens }
            , mealCOB: meal_data.mealCOB
            , glucose_estimate: gEstimate
            // Calibration hook, not a user setting. Left in because the
            // latency/false-positive trade is a property of a population's CGM
            // and will need re-measuring, and because sweeping it is how the
            // production default was chosen in the first place.
            , cusum_h: finite_or(profile.detectedMealCusumH, undefined)
        });
    }

    /*
      Whether the detection is allowed to influence a dose, as distinct from
      whether it happened.

      `bg > target_bg` is a detection requirement here, not only a safety
      margin. Measured on the replay scenarios, an unannounced meal and an
      exercise recovery produce near-identical deviation sequences; what
      separates them is that one is at 145 and climbing and the other at 82 and
      recovering. Without this test the detector would read post-exercise
      recovery as a meal and dose into it.
    */
    var detectedMealActionable = detectedMeal.detected
        && profile.enableDetectedMeal === true
        // FR-05's estimator is a hard prerequisite, not a recommendation. The
        // detector's remaining false positives are compression artefacts - a
        // sharp rise with no insulin explanation, which this statistic cannot
        // tell from absorption - and FR-05's compression guard is what disables
        // SMB on exactly those cycles. Acting on a detection without it would
        // mean dosing into an artefact.
        && estimatorActive
        && bg > target_bg
        && detectedMeal.confidence >= finite_or(profile.detectedMealMinConfidence, 0.5);

    decision.record(rT, 'meal_detection', {
        detected: detectedMeal.detected
        , actionable: detectedMealActionable
        , reason: detectedMeal.reason
        , confidence: detectedMeal.confidence
        , minutes_since_t0: detectedMeal.minutes_since_t0
        , estimated_cob: detectedMeal.estimated_cob
        , absorption_rate: detectedMeal.absorption_rate
        , shape: detectedMeal.shape
        , remaining_ca_time: detectedMeal.remaining_ca_time
        , cusum: detectedMeal.cusum
        , sigma: detectedMeal.sigma
        , samples: detectedMeal.samples
    });
// Use minGuardBG to prevent overdosing in hypo-risk situations
    // use naive_eventualBG if above 40, but switch to minGuardBG if both eventualBGs hit floor of 39
    var carbsReqBG = naive_eventualBG;
    if ( carbsReqBG < 40 ) {
        carbsReqBG = Math.min( minGuardBG, carbsReqBG );
    }
    var bgUndershoot = threshold - carbsReqBG;
    // calculate how long until COB (or IOB) predBGs drop below min_bg
    var minutesAboveMinBG = 240;
    var minutesAboveThreshold = 240;
    if (meal_data.mealCOB > 0 && ( ci > 0 || remainingCIpeak > 0 )) {
        for (i=0; i<COBpredBGs.length; i++) {
            if ( COBpredBGs[i] < min_bg ) {
                minutesAboveMinBG = 5*i;
                break;
            }
        }
        for (i=0; i<COBpredBGs.length; i++) {
            if ( COBpredBGs[i] < threshold ) {
                minutesAboveThreshold = 5*i;
                break;
            }
        }
    }

    else {
        for (i=0; i<IOBpredBGs.length; i++) {
            //console.error(IOBpredBGs[i], min_bg);
            if ( IOBpredBGs[i] < min_bg ) {
                minutesAboveMinBG = 5*i;
                break;
            }
        }
        for (i=0; i<IOBpredBGs.length; i++) {
            //console.error(IOBpredBGs[i], threshold);
            if ( IOBpredBGs[i] < threshold ) {
                minutesAboveThreshold = 5*i;
                break;
            }
        }
    }

    if (enableSMB && minGuardBG < threshold) {
        console.error("minGuardBG " + convert_bg(minGuardBG, profile) + " projected below " + convert_bg(threshold, profile) + " - disabling SMB");
        rT.manualBolusErrorString = 1;
        rT.minGuardBG = minGuardBG;
        rT.insulinForManualBolus = round((rT.eventualBG - rT.target_bg) / sens, 2);

        //rT.reason += "minGuardBG "+minGuardBG+"<"+threshold+": SMB disabled; ";
        enableSMB = false;
    }
// Disable SMB for sudden rises (often caused by calibrations or activation/deactivation of Dexcom's noise-filtering algorithm)
// Added maxDelta_bg_threshold as a hidden preference and included a cap at 0.4 as a safety limitLog
var maxDelta_bg_threshold;
    if (typeof profile.maxDelta_bg_threshold === 'undefined') {
        maxDelta_bg_threshold = 0.2;
    }
    if (typeof profile.maxDelta_bg_threshold !== 'undefined') {
        maxDelta_bg_threshold = Math.min(profile.maxDelta_bg_threshold, 0.4);
    }
    if ( maxDelta > maxDelta_bg_threshold * bg ) {
        console.error("maxDelta " + convert_bg(maxDelta, profile)+ " > " + 100 * maxDelta_bg_threshold + "% of BG " + convert_bg(bg, profile) + " - disabling SMB");
        rT.reason += "maxDelta " + convert_bg(maxDelta, profile) + " > " + 100 * maxDelta_bg_threshold + "% of BG " + convert_bg(bg, profile) + " - SMB disabled!, ";
        decision.limit(rT, 'maxDelta_guard');
        enableSMB = false;
    }

/*
  FR-05: disable SMB while the CGM data is suspect in a way the averages cannot
  express - a compression artefact in progress or just ended, or a sensor still
  warming up after a restart or a long gap.

  Both effects only ever withhold an SMB on the cycle they fire, and neither
  touches the low-glucose safety path. That asymmetry is the point. A
  compression low is a spurious dip followed by a spurious recovery, and it is
  the recovery that is dangerous: it looks like a real rise and can earn a real
  SMB. Suppressing the low *response* instead - acting on the algorithm's guess
  that a low is not real - would be the opposite trade, and is not something
  this feature does.

  Note what that does and does not buy. Withholding a dose changes the BG
  trajectory, which changes every later cycle's decision, so "removes insulin
  here" does not imply "less insulin, or less time low, overall". The guards'
  direction is an argument for why they are safe to try; it is not evidence
  that they help. That evidence is in tests/glucose-estimate.test.js, measured
  across seeds.

  Today the only response to bad CGM data is `noise >= 3`, which stops the loop
  outright. Holding SMB while continuing to run basal and the full prediction
  cascade is both gentler and more informative than that.
*/
    if (estimatorActive && enableSMB && (gEstimate.compression_suspected || gEstimate.compression_recent)) {
        // "suspected" is an unresolved drop in the newest readings; "recent" is
        // a confirmed drop-and-return still inside the delta windows. Reporting
        // last_innovation here would be misleading - a confirmed artefact can
        // sit several readings back, by which time the newest innovation is
        // small and says nothing about why SMB is being withheld.
        var compressionWhich = gEstimate.compression_suspected ? "in progress" : "within the delta windows";
        console.error("Compression low " + compressionWhich + " (" + gEstimate.compression_count
            + " confirmed, " + gEstimate.readings_rejected + " readings rejected) - disabling SMB");
        rT.reason += "compression low " + compressionWhich + " - SMB disabled!, ";
        decision.limit(rT, 'compression_guard');
        enableSMB = false;
    }

    if (estimatorActive && enableSMB && gEstimate.warmup) {
        console.error("Sensor warmup (" + gEstimate.warmup_reason + ", " + gEstimate.warmup_minutes + "m) - disabling SMB");
        rT.reason += "sensor warmup (" + gEstimate.warmup_minutes + "m) - SMB disabled!, ";
        decision.limit(rT, 'warmup_guard');
        enableSMB = false;
    }

// Calculate carbsReq (carbs required to avoid a hypo)
    console.error("BG projected to remain above " + convert_bg(min_bg, profile) + " for " + minutesAboveMinBG + "minutes");
    if ( minutesAboveThreshold < 240 || minutesAboveMinBG < 60 ) {
        console.error("BG projected to remain above " + convert_bg(threshold,profile) + " for " + minutesAboveThreshold + "minutes");
    }
    // include at least minutesAboveThreshold worth of zero temps in calculating carbsReq
    // always include at least 30m worth of zero temp (carbs to 80, low temp up to target)
    var zeroTempDuration = minutesAboveThreshold;
    // BG undershoot, minus effect of zero temps until hitting min_bg, converted to grams, minus COB
    var zeroTempEffect = profile.current_basal*overrideFactor*sens*zeroTempDuration/60;
    // don't count the last 25% of COB against carbsReq
    var COBforCarbsReq = Math.max(0, meal_data.mealCOB - 0.25*meal_data.carbs);
    var carbsReq = (bgUndershoot - zeroTempEffect) / csf - COBforCarbsReq;
    zeroTempEffect = round(zeroTempEffect);
    carbsReq = round(carbsReq);
    console.error("naive_eventualBG:",naive_eventualBG,"bgUndershoot:",bgUndershoot,"zeroTempDuration:",zeroTempDuration,"zeroTempEffect:",zeroTempEffect,"carbsReq:",carbsReq);
    if ( meal_data.reason == "Could not parse clock data" ) {
        console.error("carbsReq unknown: Could not parse clock data");
    } else if ( carbsReq >= profile.carbsReqThreshold && minutesAboveThreshold <= 45 ) {
        rT.carbsReq = carbsReq;
        rT.reason += carbsReq + " add'l carbs req w/in " + minutesAboveThreshold + "m; ";
    }

// Begin core dosing logic: check for situations requiring low or high temps, and return appropriate temp after first match

    // don't low glucose suspend if IOB is already super negative and BG is rising faster than predicted
    var worstCaseInsulinReq = 0;
    var durationReq = 0;
    if (bg < threshold && iob_data.iob < -profile.current_basal*overrideFactor*20/60 && minDelta > 0 && minDelta > expectedDelta) {
        rT.reason += "IOB "+iob_data.iob+" < " + round(-profile.current_basal*overrideFactor*20/60,2);
        rT.reason += " and minDelta " + convert_bg(minDelta, profile) + " > " + "expectedDelta " + convert_bg(expectedDelta, profile) + "; ";
     // predictive low glucose suspend mode: BG is / is projected to be < threshold
    } else if ( bg < threshold || minGuardBG < threshold ) {
        rT.reason += "minGuardBG " + convert_bg(minGuardBG, profile) + "<" + convert_bg(threshold, profile);
        bgUndershoot = target_bg - minGuardBG;

        if (minGuardBG < threshold) {
            rT.manualBolusErrorString = 2;
            rT.minGuardBG = minGuardBG;
        }
        rT.insulinForManualBolus =  round((eventualBG - target_bg) / sens, 2);

        worstCaseInsulinReq = bgUndershoot / sens;
        durationReq = round(60*worstCaseInsulinReq / (profile.current_basal * overrideFactor));
        durationReq = round(durationReq/30)*30;
        // always set a 30-120m zero temp (oref0-pump-loop will let any longer SMB zero temp run)
        durationReq = Math.min(120,Math.max(30,durationReq));
        return tag(tempBasalFunctions.setTempBasal(0, durationReq, profile, rT, currenttemp), 'lgs.pred_low_zero_temp');
    }

    // if not in LGS mode, cancel temps before the top of the hour to reduce beeping/vibration
    // console.error(profile.skip_neutral_temps, rT.deliverAt.getMinutes());
    if ( profile.skip_neutral_temps && rT.deliverAt.getMinutes() >= 55 ) {
        if (!enableSMB) {
            rT.reason += "; Canceling temp at " + (60 - rT.deliverAt.getMinutes()) + "min before turn of the hour to avoid beeping of MDT. SMB are disabled anyways.";
            return tag(tempBasalFunctions.setTempBasal(0, 0, profile, rT, currenttemp), 'temp.cancel_before_hour');
        } else {
             console.error((60 - rT.deliverAt.getMinutes()) + "min before turn of the hour, but SMB's are enabled - not skipping neutral temps.")
        }
    }

    var insulinReq = 0;
    var rate = basal;
    var insulinScheduled = 0;
    if (eventualBG < min_bg) { // if eventual BG is below target:
        rT.reason += "Eventual BG " + convert_bg(eventualBG, profile) + " < " + convert_bg(min_bg, profile);
        // if 5m or 30m avg BG is rising faster than expected delta
        if ( minDelta > expectedDelta && minDelta > 0 && !carbsReq ) {
            // if naive_eventualBG < 40, set a 30m zero temp (oref0-pump-loop will let any longer SMB zero temp run)
            if (naive_eventualBG < 40) {
                rT.reason += ", naive_eventualBG < 40. ";
                return tag(tempBasalFunctions.setTempBasal(0, 30, profile, rT, currenttemp), 'low.naive_under_40_zero_temp');
            }
            if (glucose_status.delta > minDelta) {
                rT.reason += ", but Delta " + convert_bg(tick, profile) + " > expectedDelta " + convert_bg(expectedDelta, profile);
            } else {
                rT.reason += ", but Min. Delta " + minDelta.toFixed(2) + " > Exp. Delta " + convert_bg(expectedDelta, profile);
            }
            if (currenttemp.duration > 15 && (round_basal(basal, profile) === round_basal(currenttemp.rate, profile))) {
                rT.reason += ", temp " + currenttemp.rate + " ~ req " + basal + "U/hr. ";
                return tag(rT, 'low.rising_temp_ok');
            } else {
                rT.reason += "; setting current basal of " + basal + " as temp. ";
                return tag(tempBasalFunctions.setTempBasal(basal, 30, profile, rT, currenttemp), 'low.rising_set_basal');
            }
        }

        // calculate 30m low-temp required to get projected BG up to target
        // multiply by 2 to low-temp faster for increased hypo safety
        insulinReq = 2 * Math.min(0, (eventualBG - target_bg) / sens);
        insulinReq = round( insulinReq , 2);
        // calculate naiveInsulinReq based on naive_eventualBG
        var naiveInsulinReq = Math.min(0, (naive_eventualBG - target_bg) / sens);
        naiveInsulinReq = round( naiveInsulinReq , 2);
        if (minDelta < 0 && minDelta > expectedDelta) {
            // if we're barely falling, newinsulinReq should be barely negative
            var newinsulinReq = round(( insulinReq * (minDelta / expectedDelta) ), 2);
            //console.error("Increasing insulinReq from " + insulinReq + " to " + newinsulinReq);
            insulinReq = newinsulinReq;
        }
        // rate required to deliver insulinReq less insulin over 30m:
        rate = basal + (2 * insulinReq);
        rate = round_basal(rate, profile);

        // if required temp < existing temp basal
        insulinScheduled = currenttemp.duration * (currenttemp.rate - basal) / 60;
        // if current temp would deliver a lot (30% of basal) less than the required insulin,
        // by both normal and naive calculations, then raise the rate
        var minInsulinReq = Math.min(insulinReq,naiveInsulinReq);

        console.log("naiveInsulinReq:" + naiveInsulinReq);

        if (insulinScheduled < minInsulinReq - basal*0.3) {
            rT.reason += ", " + currenttemp.duration + "m@" + (currenttemp.rate).toFixed(2) + " is a lot less than needed. ";
            return tag(tempBasalFunctions.setTempBasal(rate, 30, profile, rT, currenttemp), 'low.temp_too_low_raise');
        }
        if (typeof currenttemp.rate !== 'undefined' && (currenttemp.duration > 5 && rate >= currenttemp.rate * 0.8)) {
            rT.reason += ", temp " + currenttemp.rate + " ~< req " + rate + "U/hr. ";
            return tag(rT, 'low.temp_ok');
        }

        else {
            // calculate a long enough zero temp to eventually correct back up to target
            if ( rate <=0 ) {
                bgUndershoot = target_bg - naive_eventualBG;
                worstCaseInsulinReq = bgUndershoot / sens;
                durationReq = round(60*worstCaseInsulinReq / (profile.current_basal * overrideFactor));
                if (durationReq < 0) {
                    durationReq = 0;
                // don't set a temp longer than 120 minutes
                } else {
                    durationReq = round(durationReq/30)*30;
                    durationReq = Math.min(120,Math.max(0,durationReq));
                }
                //console.error(durationReq);
                if (durationReq > 0) {
                    rT.reason += ", setting " + durationReq + "m zero temp. ";
                    return tag(tempBasalFunctions.setTempBasal(rate, durationReq, profile, rT, currenttemp), 'low.zero_temp');
                }
            }

            else {
                rT.reason += ", setting " + rate + "U/hr. ";
            }
            return tag(tempBasalFunctions.setTempBasal(rate, 30, profile, rT, currenttemp), 'low.set_rate');
        }
    }

    // if eventual BG is above min_bg but BG is falling faster than expected Delta
    if (minDelta < expectedDelta) {

        rT.minDelta = minDelta;
        rT.expectedDelta = expectedDelta;

        //Describe how the glucose is changing
        if (expectedDelta - minDelta >= 2 || (expectedDelta + (-1 * minDelta) >= 2)) {
            if (minDelta >= 0 && expectedDelta > 0) {
                rT.manualBolusErrorString = 3;
            }
            else if ((minDelta < 0 && expectedDelta <= 0) ||  (minDelta < 0 && expectedDelta >= 0)) {
                rT.manualBolusErrorString = 4;
            }
            else {
                rT.manualBolusErrorString = 5;
            }
        }

        rT.insulinForManualBolus = round((rT.eventualBG - rT.target_bg) / sens, 2);

        // if in SMB mode, don't cancel SMB zero temp
        if (! (microBolusAllowed && enableSMB)) {
            if (glucose_status.delta < minDelta) {
                rT.reason += "Eventual BG " + convert_bg(eventualBG, profile) + " > " + convert_bg(min_bg, profile) + " but Delta " + convert_bg(tick, profile) + " < Exp. Delta " + convert_bg(expectedDelta, profile);
            } else {
                rT.reason += "Eventual BG " + convert_bg(eventualBG, profile) + " > " + convert_bg(min_bg, profile) + " but Min. Delta " + minDelta.toFixed(2) + " < Exp. Delta " + convert_bg(expectedDelta, profile);
            }
            if (currenttemp.duration > 15 && (round_basal(basal, profile) === round_basal(currenttemp.rate, profile))) {
                rT.reason += ", temp " + currenttemp.rate + " ~ req " + basal + "U/hr. ";
                return tag(rT, 'falling.temp_ok');
            } else {
                rT.reason += "; setting current basal of " + basal + " as temp. ";
                return tag(tempBasalFunctions.setTempBasal(basal, 30, profile, rT, currenttemp), 'falling.set_basal');
            }
        }
    }
    // eventualBG or minPredBG is below max_bg
    if (Math.min(eventualBG,minPredBG) < max_bg) {
        if (minPredBG < min_bg && eventualBG > min_bg) {
            rT.manualBolusErrorString = 6;
            rT.insulinForManualBolus = round((rT.eventualBG - rT.target_bg) / sens, 2);
        }

        // Moving this out of the if condition in L1429, so that minPredBG is becomes always available in rT object (aka Trio's determination)
        rT.minPredBG = minPredBG;

        // if in SMB mode, don't cancel SMB zero temp
        if (! (microBolusAllowed && enableSMB )) {
            rT.reason += convert_bg(eventualBG, profile)+ "-" + convert_bg(minPredBG, profile) + " in range: no temp required";
            if (currenttemp.duration > 15 && (round_basal(basal, profile) === round_basal(currenttemp.rate, profile))) {
                rT.reason += ", temp " + currenttemp.rate + " ~ req " + basal + "U/hr. ";
                return tag(rT, 'in_range.temp_ok');
            } else {
                rT.reason += "; setting current basal of " + basal + " as temp. ";
                return tag(tempBasalFunctions.setTempBasal(basal, 30, profile, rT, currenttemp), 'in_range.set_basal');
            }
        }
    }

    // eventual BG is at/above target
    // if iob is over max, just cancel any temps
    if ( eventualBG >= max_bg ) {
        rT.reason += "Eventual BG " + convert_bg(eventualBG, profile) + " >= " +  convert_bg(max_bg, profile) + ", ";
        if (eventualBG > max_bg) {
        rT.insulinForManualBolus = round((eventualBG - target_bg) / sens, 2);
        }
    }
    if (iob_data.iob > max_iob) {
        rT.reason += "IOB " + round(iob_data.iob,2) + " > max_iob " + max_iob;
        if (currenttemp.duration > 15 && (round_basal(basal, profile) === round_basal(currenttemp.rate, profile))) {
            rT.reason += ", temp " + currenttemp.rate + " ~ req " + basal + "U/hr. ";
            return tag(rT, 'maxiob.temp_ok');
        } else {
            rT.reason += "; setting current basal of " + basal + " as temp. ";
            return tag(tempBasalFunctions.setTempBasal(basal, 30, profile, rT, currenttemp), 'maxiob.set_basal');
        }
    }

    else { // otherwise, calculate 30m high-temp required to get projected BG down to target
        // insulinReq is the additional insulin required to get minPredBG down to target_bg
        //console.error(minPredBG,eventualBG);
        insulinReq = round( (Math.min(minPredBG,eventualBG) - target_bg) / sens, 2);
        insulinForManualBolus = round((eventualBG - target_bg) / sens, 2);
        // if that would put us over max_iob, then reduce accordingly
        if (insulinReq > max_iob-iob_data.iob) {
            console.error("SMB limited by maxIOB: " + max_iob-iob_data.iob + " (. insulinReq: " + insulinReq + " U)");
            rT.reason += "max_iob " + max_iob + ", ";
            decision.limit(rT, 'max_iob');
            insulinReq = max_iob-iob_data.iob;
        } else { console.error("SMB not limited by maxIOB ( insulinReq: " + insulinReq + " U).");}

        if (insulinForManualBolus > max_iob-iob_data.iob) {
            console.error("Ev. Bolus limited by maxIOB: " + max_iob-iob_data.iob + " (. insulinForManualBolus: " + insulinForManualBolus + " U)");
            rT.reason += "max_iob " + max_iob + ", ";
        } else { console.error("Ev. Bolus would not be limited by maxIOB ( insulinForManualBolus: " + insulinForManualBolus + " U).");}

        // rate required to deliver insulinReq more insulin over 30m:
        rate = basal + (2 * insulinReq);
        rate = round_basal(rate, profile);
        insulinReq = round(insulinReq,3);
        rT.insulinReq = insulinReq;
        //console.error(iob_data.lastBolusTime);
        // minutes since last bolus
        var lastBolusAge = round(( new Date(systemTime).getTime() - iob_data.lastBolusTime ) / 60000,1);

        //console.error(lastBolusAge);
        //console.error(profile.temptargetSet, target_bg, rT.COB);
        // only allow microboluses with COB or low temp targets, or within DIA hours of a bolus
        if (microBolusAllowed && enableSMB && bg > threshold) {
            // never bolus more than maxSMBBasalMinutes worth of basal


            var smbMinutesSetting =  30;
            if (typeof profile.maxSMBBasalMinutes !== 'undefined') {
                smbMinutesSetting = profile.maxSMBBasalMinutes;
            }
            var uamMinutesSetting = 30;
            if (typeof profile.maxUAMSMBBasalMinutes !== 'undefined') {
                uamMinutesSetting = profile.maxUAMSMBBasalMinutes;
            }

            if (trio_custom_variables.useOverride && advancedSettings && smbMinutes !== smbMinutesSetting) {
                console.error("SMB Max Minutes - setting overriden from " + smbMinutesSetting + " to " + smbMinutes);
                smbMinutesSetting = smbMinutes;
            }
            if (trio_custom_variables.useOverride && advancedSettings && uamMinutes !== uamMinutesSetting) {
                console.error("UAM Max Minutes - setting overriden from " + uamMinutesSetting + " to " + uamMinutes);
                uamMinutesSetting = uamMinutes;
            }

            /*
              FR-06: a detected meal raises the SMB cap, and nothing else.

              The FR prescribes a fifth prediction curve fed by the detector.
              This does not build one, deliberately. The prediction block is the
              most delicate part of the cascade and FR-12 (MPC) is slated to
              replace how it drives dosing altogether; adding a curve now means
              writing code to be deleted, through the part of the algorithm
              where a mistake is least visible.

              Raising the cap gets the same effect with a far smaller surface.
              UAM already recognises an unexplained rise and already sizes a
              dose for it - it is capped conservatively because, without a
              detector, the cap has to be set for the worst case. The detector
              is precisely the evidence that justifies a larger cap on this
              cycle, so that is what it is spent on. insulinReq is still
              computed by the untouched cascade, and FR-15's supervisor still
              bounds the result.

              Only ever raises. A detection must never be able to make the loop
              more timid than it would have been, or a false negative would
              become a dosing change in its own right.
            */
            if (detectedMealActionable) {
                var detectedMinutes = finite_or(profile.maxDetectedMealSMBBasalMinutes, 45);
                var capRaisedTo = null;
                if (detectedMinutes > uamMinutesSetting) {
                    console.error("Detected meal (confidence " + detectedMeal.confidence + ", "
                        + detectedMeal.shape + ", ~" + detectedMeal.estimated_cob + "g): raising UAM SMB minutes from "
                        + uamMinutesSetting + " to " + detectedMinutes);
                    uamMinutesSetting = detectedMinutes;
                    capRaisedTo = detectedMinutes;
                }
                if (detectedMinutes > smbMinutesSetting) {
                    smbMinutesSetting = detectedMinutes;
                    capRaisedTo = detectedMinutes;
                }
                if (capRaisedTo !== null) {
                    rT.reason += "detected meal (" + detectedMeal.shape + ", ~"
                        + detectedMeal.estimated_cob + "g): SMB cap " + capRaisedTo + "m, ";
                }
                decision.record(rT, 'meal_detection', { cap_raised_to: capRaisedTo });
            }

            var mealInsulinReq = round( meal_data.mealCOB / carbRatio ,3);
            var maxBolus = 0;
            if (typeof smbMinutesSetting === 'undefined' ) {
                maxBolus = round(profile.current_basal *overrideFactor * 30 / 60 ,1);
                console.error("smbMinutesSetting undefined: defaulting to 30m");

                if( insulinReq > maxBolus ) {
                  console.error("SMB limited by maxBolus: " + maxBolus + " ( " + insulinReq + " U)");
                }
            } else if ( iob_data.iob > mealInsulinReq && iob_data.iob > 0 ) {
                console.error("IOB" + iob_data.iob + "> COB" + meal_data.mealCOB + "; mealInsulinReq =" + mealInsulinReq);
                if (uamMinutesSetting) {
                    console.error("maxUAMSMBBasalMinutes: " + uamMinutesSetting + ", profile.current_basal: " + profile.current_basal * overrideFactor);
                    maxBolus = round(profile.current_basal * overrideFactor * uamMinutesSetting / 60 ,1);
                } else {
                    console.error("maxUAMSMBBasalMinutes undefined: defaulting to 30m");
                    maxBolus = round( profile.current_basal  * overrideFactor * 30 / 60 ,1);
                }
                if( insulinReq > maxBolus ) {
                  console.error("SMB limited by maxUAMSMBBasalMinutes [ " + uamMinutesSetting + "m ]: " + maxBolus + "U ( " + insulinReq + "U )");
                } else { console.error("SMB is not limited by maxUAMSMBBasalMinutes. ( insulinReq: " + insulinReq + "U )"); }
            } else {
                console.error(".maxSMBBasalMinutes: " + smbMinutesSetting + ", profile.current_basal: " + profile.current_basal * overrideFactor);
                maxBolus = round(profile.current_basal  * overrideFactor * smbMinutesSetting / 60 ,1);
                if( insulinReq > maxBolus ) {
                  console.error("SMB limited by maxSMBBasalMinutes: " + smbMinutesSetting + "m ]: " + maxBolus + "U ( insulinReq: " + insulinReq + "U )");
                } else { console.error("SMB is not limited by maxSMBBasalMinutes. ( insulinReq: " + insulinReq + "U )"); }
            }
            // bolus 1/2 the insulinReq, up to maxBolus, rounding down to nearest bolus increment
            var bolusIncrement = profile.bolus_increment;
            //if (profile.bolus_increment) { bolusIncrement=profile.bolus_increment };
            var roundSMBTo = 1 / bolusIncrement;

            var smb_ratio = Math.min(smb_delivery_ratio, 1);

            if (smb_ratio != 0.5) {
                console.error("SMB Delivery Ratio changed from default 0.5 to " + round(smb_ratio,2))
            }
            var microBolus = Math.min(insulinReq*smb_ratio, maxBolus);

            // Which of the two bounded the bolus. maxBolus is derived from
            // maxSMBBasalMinutes / maxUAMSMBBasalMinutes above, so naming the cap
            // here is what lets a report tell "the algorithm wanted little" apart
            // from "the user's cap allowed little".
            if (insulinReq * smb_ratio > maxBolus) {
                decision.limit(rT, 'maxSMBBasalMinutes');
            }
            decision.record(rT, 'inputs', {
                insulinReq: insulinReq
                , smb_ratio: smb_ratio
                , maxBolus: maxBolus
            });

            microBolus = Math.floor(microBolus*roundSMBTo)/roundSMBTo;
            // calculate a long enough zero temp to eventually correct back up to target
            var smbTarget = target_bg;
            worstCaseInsulinReq = (smbTarget - (naive_eventualBG + minIOBPredBG)/2 ) / sens;
            durationReq = round(60*worstCaseInsulinReq / (profile.current_basal * overrideFactor));

            // if insulinReq > 0 but not enough for a microBolus, don't set an SMB zero temp
            if (insulinReq > 0 && microBolus < bolusIncrement) {
                durationReq = 0;
                decision.limit(rT, 'bolus_increment');
            }

            var smbLowTempReq = 0;
            if (durationReq <= 0) {
                durationReq = 0;
            // don't set an SMB zero temp longer than 60 minutes
            } else if (durationReq >= 30) {
                durationReq = round(durationReq/30)*30;
                durationReq = Math.min(60,Math.max(0,durationReq));
            } else {
                // if SMB durationReq is less than 30m, set a nonzero low temp
                smbLowTempReq = round( basal * durationReq/30 ,2);
                durationReq = 30;
            }
            rT.reason += " insulinReq " + insulinReq;
            if (microBolus >= maxBolus) {
                rT.reason +=  "; maxBolus " + maxBolus;
            }
            if (durationReq > 0) {
                rT.reason += "; setting " + durationReq + "m low temp of " + smbLowTempReq + "U/h";
            }
            rT.reason += ". ";

            //allow SMBs every 3 minutes by default
            var SMBInterval = 3;
            if (profile.SMBInterval) {
                // allow SMBIntervals between 1 and 10 minutes
                SMBInterval = Math.min(10,Math.max(1,profile.SMBInterval));
            }
            var nextBolusMins = round(SMBInterval-lastBolusAge,0);
            var nextBolusSeconds = round((SMBInterval - lastBolusAge) * 60, 0) % 60;
            //console.error(naive_eventualBG, insulinReq, worstCaseInsulinReq, durationReq);
            console.error("naive_eventualBG " + naive_eventualBG + "," + durationReq + "m " + smbLowTempReq + "U/h temp needed; last bolus " + lastBolusAge +"m ago; maxBolus: " + maxBolus);

            if (lastBolusAge > SMBInterval) {
                if (microBolus > 0) {
                    rT.units = microBolus;
                    rT.reason += "Microbolusing " + microBolus + "U. ";
                }
            } else {
                rT.reason += "Waiting " + nextBolusMins + "m " + nextBolusSeconds + "s to microbolus again. ";
            }
            //rT.reason += ". ";

            // if no zero temp is required, don't return yet; allow later code to set a high temp
            if (durationReq > 0) {
                rT.rate = smbLowTempReq;
                rT.duration = durationReq;
                return tag(rT, 'smb.zero_temp');
            }

        }

        var maxSafeBasal = tempBasalFunctions.getMaxSafeBasal(profile);

        if (rate > maxSafeBasal) {
            rT.reason += "adj. req. rate: " + rate + " to maxSafeBasal: " + round(maxSafeBasal,2) + ", ";
            decision.limit(rT, 'maxSafeBasal');
            rate = round_basal(maxSafeBasal, profile);
        }

        insulinScheduled = currenttemp.duration * (currenttemp.rate - basal) / 60;
        if (insulinScheduled >= insulinReq * 2) { // if current temp would deliver >2x more than the required insulin, lower the rate
            rT.reason += currenttemp.duration + "m@" + (currenttemp.rate).toFixed(2) + " > 2 * insulinReq. Setting temp basal of " + rate + "U/hr. ";
            return tag(tempBasalFunctions.setTempBasal(rate, 30, profile, rT, currenttemp), 'high.temp_delivers_2x');
        }

        if (typeof currenttemp.duration === 'undefined' || currenttemp.duration === 0) { // no temp is set
            rT.reason += "no temp, setting " + rate + "U/hr. ";
            return tag(tempBasalFunctions.setTempBasal(rate, 30, profile, rT, currenttemp), 'high.no_temp_set');
        }

        if (currenttemp.duration > 5 && (round_basal(rate, profile) <= round_basal(currenttemp.rate, profile))) { // if required temp <~ existing temp basal
            rT.reason += "temp " + currenttemp.rate + " >~ req " + rate + "U/hr. ";
            return tag(rT, 'high.temp_ok');
        }

        // required temp > existing temp basal
        rT.reason += "temp " + currenttemp.rate + "<" + rate + "U/hr. ";
        return tag(tempBasalFunctions.setTempBasal(rate, 30, profile, rT, currenttemp), 'high.set_rate');
    }

};

/*
  FR-02 - adaptation state round-trip.

  determine_basal_core() has around 25 return paths, several of them early bail-outs
  for stale CGM data or a missing profile. Wrapping it, rather than touching each
  return, is what guarantees the stored state survives *every* exit: an early return
  that dropped the state would quietly erase a day of learning, and would do it only
  on the cycles that are hardest to reproduce.

  The state is loaded before the cycle and stamped afterwards. No estimator writes to
  it yet (consumers arrive with FR-05 and later), so today this is an inert round-trip
  by design - that is exactly FR-02's acceptance criterion.

  `adaptive_state` is attached only when the caller passes one. Callers that predate
  this parameter - upstream oref0, bin/oref0-determine-basal.js, the existing tests -
  therefore get a byte-identical result object, so adding the container cannot by
  itself change a dose.
*/
var determine_basal = function determine_basal(glucose_status, currenttemp, iob_data, profile, autosens_data, meal_data, tempBasalFunctions, microBolusAllowed, reservoir_data, currentTime, pumphistory, preferences, basalprofile, trio_custom_variables, middleWare, adaptive_state, context_data) {

    /*
      FR-15: the context the safety supervisor re-checks the result against.

      Built once here rather than threaded through the core, because the core
      has thirty return paths and the whole point of the supervisor is to be the
      one place all thirty pass through.
    */
    var safetyContext = {
        profile: profile
        , iob_data: iob_data
        , glucose_status: glucose_status
        , currentTime: currentTime
        , microBolusAllowed: microBolusAllowed
        , trio_custom_variables: trio_custom_variables
    };

    /*
      The pre-FR-02 path: a caller that passes no adaptive_state gets a result
      without the field, exactly as before.

      It still goes through the supervisor. A safety layer that only applies to
      callers who opted into an unrelated feature is not a safety layer, and
      this is also the path every existing test and every current Trio build
      takes - so it is the one that most needs checking.
    */
    if (typeof adaptive_state === 'undefined') {
        return supervisor.check(
            determine_basal_core(glucose_status, currenttemp, iob_data, profile, autosens_data, meal_data, tempBasalFunctions, microBolusAllowed, reservoir_data, currentTime, pumphistory, preferences, basalprofile, trio_custom_variables, middleWare, undefined)
            , safetyContext
        );
    }

    // currentTime is the loop's notion of "now"; fall back to the wall clock the
    // same way the core function does, so a replay run ages the state against
    // scenario time rather than against the time the test happens to run.
    var now = currentTime ? new Date(currentTime) : new Date();

    var adaptive = adaptiveState.load(adaptive_state, now);
    if (adaptive.reset) {
        console.error('adaptive_state reset (' + adaptive.reset_reason + '); using default behaviour');
    }

    var rT = determine_basal_core(glucose_status, currenttemp, iob_data, profile, autosens_data, meal_data, tempBasalFunctions, microBolusAllowed, reservoir_data, currentTime, pumphistory, preferences, basalprofile, trio_custom_variables, middleWare, adaptive, context_data);

    /*
      Supervisor before adaptive_state is attached, so a clamp is recorded
      against the cycle that produced it, and so the state written out describes
      the dose that will actually be delivered rather than the one the cascade
      proposed.
    */
    rT = supervisor.check(rT, safetyContext);

    // setTempBasal() builds its own result object on some paths, so re-check
    // rather than assume the object returned is the one the core started with.
    if (rT && typeof rT === 'object') {
        rT.adaptive_state = adaptiveState.finalize(adaptive, now);
    }

    return rT;
};

determine_basal.core = determine_basal_core;

module.exports = determine_basal;
