'use strict';

/*
  Shared Trio input fixtures for determine-basal tests.

  Trio's determine_basal() has a wider signature than upstream oref0:

    determine_basal(glucose_status, currenttemp, iob_data, profile, autosens_data,
                    meal_data, tempBasalFunctions, microBolusAllowed, reservoir_data,
                    currentTime, pumphistory, preferences, basalprofile,
                    trio_custom_variables, middleWare)

  The historical test suite still calls it with the upstream seven arguments, which
  throws before any algorithm logic runs (`preferences.useNewFormula`,
  `trio_custom_variables.overrideTarget`). This fixture supplies neutral values for
  the Trio-specific arguments so tests exercise the algorithm instead of crashing.

  "Neutral" means: no profile override, no scheduled SMB window, dynamic ISF off.
  With these values determine_basal() behaves like plain oref0 — which is exactly
  what the inherited test expectations describe.
*/

// Dynamic ISF / TDD settings, all disabled.
function preferences(overrides) {
    return Object.assign({
        useNewFormula: false        // dynamic ISF off
        , sigmoid: false
        , adjustmentFactor: 0.8
        , adjustmentFactorSigmoid: 0.5
        , curve: 'rapid-acting'
        , useCustomPeakTime: false
    }, overrides || {});
}

// Trio profile overrides / scheduled SMB windows / TDD inputs, all neutral.
function customVariables(overrides) {
    return Object.assign({
        useOverride: false
        , overridePercentage: 100
        , overrideTarget: 0        // 0 means "no target override"
        , duration: 0
        , isfAndCr: false
        , isf: false
        , cr: false
        , advancedSettings: false
        , smbIsOff: false
        , smbIsScheduledOff: false
        , start: 0
        , end: 0
        , smbMinutes: 30
        , uamMinutes: 30
        , currentTDD: 0            // 0 disables TDD-derived adjustments
        , weightedAverage: 0
        , average_total_data: 0
    }, overrides || {});
}

/*
  Wraps determine_basal so existing seven-argument call sites keep working.
  Extra behaviour is opt-in via `opts`:

    determine(gs, temp, iob, profile, autosens, meal, tempBasalFunctions, {
        microBolusAllowed: true,
        currentTime: new Date(...),
        preferences: { useNewFormula: true, sigmoid: true },
        customVariables: { currentTDD: 45 },
        adaptive_state: {}
    })

  Omitting `adaptive_state` is not the same as passing `{}`: omitted means the
  caller predates FR-02 and gets a result object without the field at all.
*/
function wrap(determine_basal) {
    return function determine(glucose_status, currenttemp, iob_data, profile,
                              autosens_data, meal_data, tempBasalFunctions, opts) {
        opts = opts || {};
        return determine_basal(
            glucose_status
            , currenttemp
            , iob_data
            , profile
            , autosens_data
            , meal_data
            , tempBasalFunctions
            , 'microBolusAllowed' in opts ? opts.microBolusAllowed : false
            , 'reservoir_data' in opts ? opts.reservoir_data : null
            , 'currentTime' in opts ? opts.currentTime : null
            , 'pumphistory' in opts ? opts.pumphistory : []
            , preferences(opts.preferences)
            , 'basalprofile' in opts ? opts.basalprofile : []
            , customVariables(opts.customVariables)
            , 'middleWare' in opts ? opts.middleWare : ''
            // FR-02: only forwarded when the caller opts in, so the default call
            // stays on the pre-adaptive_state code path.
            , 'adaptive_state' in opts ? opts.adaptive_state : undefined
        );
    };
}

module.exports = {
    preferences: preferences
    , customVariables: customVariables
    , wrap: wrap
};
