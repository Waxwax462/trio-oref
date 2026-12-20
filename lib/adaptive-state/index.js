'use strict';

/*
  FR-02 - Persistent adaptation state.

  determine_basal() is a stateless 5-minute controller: every cycle rebuilds its
  whole view of the world from raw inputs. Any estimator that needs to learn
  across days (a CGM filter, an absorption model, an insulin-model estimate, a
  circadian profile) needs somewhere to keep that between cycles.

  This module owns that container, and nothing else. It does not learn anything
  and it does not read or change a dosing decision. Consumers arrive with
  FR-05 and later; until then the round-trip is deliberately inert, so that an
  empty state reproduces today's behaviour exactly.

  Contract with the caller (Trio persists the JSON much as it does autosens.json):

    var adaptive = adaptiveState.load(previousJson, now);   // never throws
    ... estimators read adaptive.state and write to it ...
    rT.adaptive_state = adaptiveState.finalize(adaptive, now);

  Trust model: the stored JSON is data that survived a release, a crash, or a
  hand edit. It is never assumed to be well-formed. Anything that fails
  validation is discarded in favour of a fresh state rather than repaired,
  because a half-trusted estimate feeding insulin dosing is worse than no
  estimate at all - a fresh state simply means today's behaviour.
*/

// Bump when the shape of `sections` changes incompatibly, and add a migration
// below. A state carrying any other version is discarded, not guessed at.
var SCHEMA_VERSION = 1;

// A state older than this is treated as unusable: the estimators inside it
// describe a body that has since eaten, slept, exercised and possibly changed
// its pump site. Stale adaptation is a silent-overdose risk, so it expires.
var MAX_AGE_HOURS = 24;

/*
  The sections an estimator may own. Each is namespaced to the FR that
  introduces it, so two features can never quietly share a key, and a section
  belonging to a disabled feature can be dropped without touching the rest.
*/
var SECTIONS = ['glucose', 'meal', 'activity', 'autotune', 'sensitivity', 'insulin_model', 'circadian'];
/*
  Adding a section needs no SCHEMA_VERSION bump. A state written by an older
  build simply lacks it and freshState() supplies an empty one; a state written
  by a newer build has it dropped by the filter below. Only a change to the
  *shape* of an existing section needs a migration.
*/

function isFiniteNumber(value) {
    return typeof value === 'number' && isFinite(value);
}

/*
  A stored state must contain only JSON scalars, arrays and plain objects.
  NaN and Infinity are the failure mode that matters: they survive arithmetic
  silently and turn a dose into NaN several layers away from the cause, so a
  state containing one is rejected whole rather than patched.
*/
function isClean(value, depth) {
    if (depth > 8) { return false; }   // runaway nesting: treat as corrupt
    if (value === null) { return true; }

    switch (typeof value) {
        case 'boolean':
        case 'string':
            return true;
        case 'number':
            return isFiniteNumber(value);
        case 'object':
            if (Array.isArray(value)) {
                return value.every(function (entry) { return isClean(entry, depth + 1); });
            }
            return Object.keys(value).every(function (key) {
                return isClean(value[key], depth + 1);
            });
        default:
            // undefined, function, symbol - not valid JSON, so not ours
            return false;
    }
}

function freshState() {
    var sections = {};
    SECTIONS.forEach(function (name) { sections[name] = {}; });
    return sections;
}

function parse(raw) {
    if (typeof raw !== 'string') { return raw; }
    try {
        return JSON.parse(raw);
    } catch (e) {
        return undefined;
    }
}

function ageHours(updatedAt, now) {
    var then = new Date(updatedAt).getTime();
    if (!isFiniteNumber(then)) { return undefined; }
    var current = (now instanceof Date ? now : new Date(now)).getTime();
    if (!isFiniteNumber(current)) { return undefined; }
    return (current - then) / 3600000;
}

/*
  Load a stored state, falling back to a fresh one whenever it cannot be
  trusted. Never throws: a corrupt state must degrade to today's behaviour, not
  take the loop down.

  Returns { state, sections, reset, reset_reason, age_hours }, where `reset`
  says the stored state was discarded and `reset_reason` says why. The reason
  is carried into telemetry (FR-03) rather than only logged, because silent
  repeated resets would otherwise look exactly like a feature that never learns.
*/
function load(raw, now, options) {
    var opts = options || {};
    var maxAgeHours = isFiniteNumber(opts.maxAgeHours) ? opts.maxAgeHours : MAX_AGE_HOURS;

    function reset(reason) {
        return { state: freshState(), reset: true, reset_reason: reason };
    }

    if (raw === undefined || raw === null || raw === '') { return reset('absent'); }

    var stored = parse(raw);
    if (stored === undefined) { return reset('unparseable'); }
    if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) {
        return reset('not_an_object');
    }

    // `{}` is the documented "start from scratch" input, not a corrupt state.
    if (Object.keys(stored).length === 0) { return reset('empty'); }

    if (stored.version !== SCHEMA_VERSION) {
        var migrated = migrate(stored);
        if (!migrated) { return reset('version_mismatch'); }
        stored = migrated;
    }

    var age = ageHours(stored.updated_at, now);
    if (age === undefined) { return reset('bad_timestamp'); }
    // A state stamped in the future means a clock change on the phone, or a
    // state copied between devices. Either way its age is unknowable.
    if (age < 0) { return reset('timestamp_in_future'); }
    if (age > maxAgeHours) { return reset('stale'); }

    if (typeof stored.sections !== 'object' || stored.sections === null || Array.isArray(stored.sections)) {
        return reset('missing_sections');
    }
    if (!isClean(stored.sections, 0)) { return reset('non_finite_value'); }

    // Keep only sections this build knows about: a state written by a newer
    // build must not smuggle fields past validation, and an unknown section
    // has no owner to interpret it.
    var sections = freshState();
    SECTIONS.forEach(function (name) {
        var section = stored.sections[name];
        if (typeof section === 'object' && section !== null && !Array.isArray(section)) {
            sections[name] = section;
        }
    });

    return { state: sections, reset: false, reset_reason: null, age_hours: age };
}

/*
  Upgrade a state from an older schema. Returns undefined when the state cannot
  be carried forward, which makes the caller reset.

  No migrations exist yet: version 1 is the first schema. The hook is here so
  that the first estimator to change shape has an obvious place to land, rather
  than inventing its own compatibility path.
*/
function migrate(stored) {
    if (stored.version === SCHEMA_VERSION) { return stored; }
    return undefined;
}

/*
  Stamp a state for storage. Returns a plain JSON-safe object for rT.adaptive_state.

  Validated on the way out as well as in: an estimator with a divide-by-zero
  would otherwise persist a NaN that every later cycle has to reject, so a
  state that cannot be trusted is replaced here rather than written out.
*/
function finalize(loaded, now) {
    var sections = (loaded && loaded.state) || freshState();
    var when = (now instanceof Date ? now : new Date(now));
    if (!isFiniteNumber(when.getTime())) { when = new Date(); }

    if (!isClean(sections, 0)) { sections = freshState(); }

    return {
        version: SCHEMA_VERSION
        , updated_at: when.toISOString()
        , sections: sections
    };
}

/*
  True when no estimator has written anything. Used by the replay harness to
  assert FR-02's acceptance criterion - an empty state in, an empty state out,
  and an unchanged dosing decision.
*/
function isEmpty(loaded) {
    var sections = (loaded && loaded.state) || {};
    return Object.keys(sections).every(function (name) {
        var section = sections[name];
        return !section || Object.keys(section).length === 0;
    });
}

exports = module.exports = {
    load: load
    , finalize: finalize
    , isEmpty: isEmpty
    , freshState: freshState
    , SCHEMA_VERSION: SCHEMA_VERSION
    , MAX_AGE_HOURS: MAX_AGE_HOURS
    , SECTIONS: SECTIONS
};
