var _ = require('lodash');

/*
  Return the insulin sensitivity factor in effect at `timestamp`.

  Note on the removed cache: this function used to memoize the last schedule
  entry in a module-level `lastResult` and return it whenever the current minute
  fell inside that entry's window - without checking that the caller passed the
  same schedule. Because a single all-day segment yields a window of 0..1440,
  the first lookup then pinned the answer for the lifetime of the JavaScript
  context, so a changed ISF profile was silently ignored (Trio runs these
  bundles in a long-lived JavaScriptCore context). The cache also wrote an
  `endOffset` property onto the caller's schedule object. Both are gone: the
  lookup walks at most 48 entries, which is not worth caching.
*/
function isfLookup(isf_data, timestamp) {

    var nowDate = timestamp;

    if (typeof(timestamp) === 'undefined') {
        nowDate = new Date();
    }

    var nowMinutes = nowDate.getHours() * 60 + nowDate.getMinutes();

    var sensitivities = _.sortBy(isf_data.sensitivities, function(o) { return o.offset; });

    if (sensitivities[0].offset !== 0) {
        return -1;
    }

    var isfSchedule = sensitivities[sensitivities.length - 1];

    for (var i = 0; i < sensitivities.length - 1; i++) {
        var currentISF = sensitivities[i];
        var nextISF = sensitivities[i+1];
        if (nowMinutes >= currentISF.offset && nowMinutes < nextISF.offset) {
            isfSchedule = sensitivities[i];
            break;
        }
    }

    return isfSchedule.sensitivity;
}

isfLookup.isfLookup = isfLookup;
exports = module.exports = isfLookup;
