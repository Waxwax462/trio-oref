'use strict';

/*
  Glucose and dosing metrics for replay runs (FR-01).

  Everything is computed from the *sensor* series, because that is what a user
  and a report would see. Percentages are of the number of samples, so a run
  with a 5-minute cadence reports time-in-range directly.
*/

function pct(count, total) {
    if (!total) { return 0; }
    return Math.round(1000 * count / total) / 10;
}

function mean(values) {
    if (!values.length) { return 0; }
    var sum = 0;
    for (var i = 0; i < values.length; i++) { sum += values[i]; }
    return sum / values.length;
}

function stddev(values) {
    if (values.length < 2) { return 0; }
    var m = mean(values);
    var sum = 0;
    for (var i = 0; i < values.length; i++) { sum += (values[i] - m) * (values[i] - m); }
    return Math.sqrt(sum / (values.length - 1));
}

/*
  Glycemia Risk Index (Klonoff et al. 2022), computed from the same series.
  GRI = 3.0*VLow + 2.4*Low + 1.6*VHigh + 0.8*High   (percentages), capped at 100.
*/
function gri(shares) {
    var value = 3.0 * shares.below54 + 2.4 * (shares.below70 - shares.below54)
        + 1.6 * shares.above250 + 0.8 * (shares.above180 - shares.above250);
    return Math.round(10 * Math.min(100, Math.max(0, value))) / 10;
}

/*
  cycles: array of per-cycle records from the replay engine, each with
    { bg, sensor, units (SMB U, optional), rate, duration, basal, netInsulin, carbsReq }
*/
function summarize(cycles) {
    var sensors = [];
    var trueBGs = [];
    var below70 = 0, below54 = 0, inRange = 0, above180 = 0, above250 = 0;
    var smbCount = 0, smbUnits = 0, insulin = 0, zeroTempMinutes = 0, carbsReqEvents = 0;
    var lowEpisodes = 0, inLow = false;

    cycles.forEach(function (c) {
        var sgv = c.sensor;
        sensors.push(sgv);
        if (typeof c.bg === 'number') { trueBGs.push(c.bg); }
        if (sgv < 54) { below54++; }
        if (sgv < 70) { below70++; } else if (sgv > 250) { above250++; above180++; }
        else if (sgv > 180) { above180++; } else { inRange++; }

        if (sgv < 70 && !inLow) { lowEpisodes++; inLow = true; }
        if (sgv >= 80) { inLow = false; }

        if (c.units > 0) { smbCount++; smbUnits += c.units; }
        if (typeof c.netInsulin === 'number') { insulin += c.netInsulin; }
        if (c.rate === 0 && c.duration > 0) { zeroTempMinutes += 5; }
        if (c.carbsReq > 0) { carbsReqEvents++; }
    });

    var total = sensors.length;
    var shares = {
        below54: pct(below54, total)
        , below70: pct(below70, total)
        , inRange: pct(inRange, total)
        , above180: pct(above180, total)
        , above250: pct(above250, total)
    };

    var hours = total * 5 / 60;

    return {
        samples: total
        , hours: Math.round(hours * 10) / 10
        , mean_bg: Math.round(mean(sensors))
        , mean_true_bg: trueBGs.length ? Math.round(mean(trueBGs)) : null
        , sd_bg: Math.round(stddev(sensors))
        , cv: Math.round(1000 * stddev(sensors) / (mean(sensors) || 1)) / 10
        , tir_70_180: shares.inRange
        , tbr_70: shares.below70
        , tbr_54: shares.below54
        , tar_180: shares.above180
        , tar_250: shares.above250
        , gri: gri(shares)
        , low_episodes: lowEpisodes
        , smb_count: smbCount
        , smb_units: Math.round(smbUnits * 100) / 100
        , net_insulin: Math.round(insulin * 100) / 100
        , insulin_per_day: hours > 0 ? Math.round(insulin / hours * 24 * 100) / 100 : 0
        , zero_temp_minutes: zeroTempMinutes
        , carbs_req_events: carbsReqEvents
    };
}

// Histogram of decision branches, for FR-03 once branch IDs exist; falls back to
// the first clause of rT.reason so it is already useful today.
function branchHistogram(cycles) {
    var counts = {};
    cycles.forEach(function (c) {
        var key = c.branch || (c.reason || '').split(';')[0].slice(0, 60) || 'unknown';
        counts[key] = (counts[key] || 0) + 1;
    });
    return counts;
}

function formatTable(summary) {
    var rows = [
        ['Duration', summary.hours + ' h (' + summary.samples + ' cycles)']
        , ['Mean sensor BG', summary.mean_bg + ' mg/dL']
        , ['SD / CV', summary.sd_bg + ' mg/dL / ' + summary.cv + ' %']
        , ['TIR 70-180', summary.tir_70_180 + ' %']
        , ['TBR <70 / <54', summary.tbr_70 + ' % / ' + summary.tbr_54 + ' %']
        , ['TAR >180 / >250', summary.tar_180 + ' % / ' + summary.tar_250 + ' %']
        , ['GRI', String(summary.gri)]
        , ['Low episodes', String(summary.low_episodes)]
        , ['SMBs', summary.smb_count + ' (' + summary.smb_units + ' U)']
        , ['Net insulin', summary.net_insulin + ' U (' + summary.insulin_per_day + ' U/day)']
        , ['Zero-temp time', summary.zero_temp_minutes + ' min']
        , ['carbsReq events', String(summary.carbs_req_events)]
    ];
    var width = rows.reduce(function (w, r) { return Math.max(w, r[0].length); }, 0);
    return rows.map(function (r) {
        return '  ' + r[0] + ' '.repeat(width - r[0].length) + '  ' + r[1];
    }).join('\n');
}

module.exports = {
    summarize: summarize
    , branchHistogram: branchHistogram
    , formatTable: formatTable
    , gri: gri
    , mean: mean
    , stddev: stddev
};
