/* Quarterloggd V2 - export/import core.
 *
 * Pure, dependency-free module shared by the options page (classic script,
 * exposes `self.BGDQSExport`) and Node unit tests (`require()`).
 *
 * File format:
 *
 *   {
 *     format: 'bgd-qs-ratings',
 *     version: 1,
 *     exportedAt: <positive integer ms>,
 *     exportedBy: <Backloggd username | null>,
 *     extensionVersion: '<manifest version>',
 *     ratings: [{ gameId, title?, stars, updatedAt }]
 *   }
 *
 * Rules enforced here:
 *  - gameId is a string of 1-12 digits (the server's `^[0-9]{1,12}$` shape);
 *  - stars is a quarter step in [0.25, 5]; tombstones (stars 0) are never
 *    exported and are rejected on import;
 *  - updatedAt is a positive safe integer;
 *  - at most 50000 ratings, no duplicate gameIds in one file;
 *  - merge() is last-write-wins per gameId by updatedAt and only ever handles
 *    rating records - log ids are never read, copied or written.
 *
 * validate()/parse() are the options page's PRE-CHECK, intentionally stricter
 * than the worker's importer (background/sw.js importRatings): the worker
 * accepts a looser envelope and stars 0 (a tombstone clears a rating), while
 * this module checks the backup file the extension itself writes. A file
 * rejected here may still import server-side; the worker is the authority.
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.BGDQSExport = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var FORMAT = 'bgd-qs-ratings';
  var VERSION = 1;
  var MAX_RATINGS = 50000;
  var GAME_ID_RE = /^[0-9]{1,12}$/;
  var MAX_TITLE_LENGTH = 4096;
  var MAX_EXPORTED_BY_LENGTH = 128;

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function isPositiveInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  }

  function isQuarterStep(stars) {
    return typeof stars === 'number' &&
      Number.isFinite(stars) &&
      stars >= 0.25 && stars <= 5 &&
      Number.isInteger(stars * 4);
  }

  function fail(error) {
    return { ok: false, error: error };
  }

  // Numeric game id order; falls back to string order for equal numbers
  // (e.g. '1' vs '01') so the output is deterministic.
  function compareGameIds(a, b) {
    var na = parseInt(a, 10);
    var nb = parseInt(b, 10);
    if (na !== nb) return na - nb;
    return a < b ? -1 : a > b ? 1 : 0;
  }

  /* Normalizes one rating record. `allowTombstone` is only used by merge()
   * for the existing side: a stored tombstone (stars 0) is a real LWW record
   * and must be able to win against an older imported value. Export/import
   * records never allow it. Unknown fields (logId, deviceId, ...) are dropped. */
  function normalizeRecord(raw, where, allowTombstone) {
    if (!isPlainObject(raw)) return fail(where + ': not an object');
    if (typeof raw.gameId !== 'string' || !GAME_ID_RE.test(raw.gameId)) {
      return fail(where + ': gameId must be a string of 1-12 digits');
    }
    var stars = raw.stars;
    var tombstone = allowTombstone && stars === 0;
    if (!tombstone && !isQuarterStep(stars)) {
      return fail(where + ': stars must be a quarter step between 0.25 and 5');
    }
    if (!isPositiveInteger(raw.updatedAt)) {
      return fail(where + ': updatedAt must be a positive integer');
    }
    var out = { gameId: raw.gameId };
    if (raw.title !== undefined && raw.title !== null) {
      if (typeof raw.title !== 'string') return fail(where + ': title must be a string');
      if (raw.title.length > MAX_TITLE_LENGTH) {
        return fail(where + ': title is longer than ' + MAX_TITLE_LENGTH + ' characters');
      }
      out.title = raw.title;
    }
    out.stars = stars;
    out.updatedAt = raw.updatedAt;
    return { ok: true, value: out };
  }

  /* Strict validation of a parsed export object. Returns
   * { ok: true, value } with a normalized copy, or { ok: false, error }. */
  function validate(data) {
    if (!isPlainObject(data)) return fail('export must be a JSON object');
    if (data.format !== FORMAT) return fail("format must be '" + FORMAT + "'");
    if (data.version !== VERSION) return fail('version must be ' + VERSION);
    if (!isPositiveInteger(data.exportedAt)) {
      return fail('exportedAt must be a positive integer');
    }
    var exportedBy = null;
    if (data.exportedBy !== undefined && data.exportedBy !== null) {
      if (typeof data.exportedBy !== 'string') {
        return fail('exportedBy must be a string or null');
      }
      if (data.exportedBy.length > MAX_EXPORTED_BY_LENGTH) {
        return fail('exportedBy is too long');
      }
      exportedBy = data.exportedBy;
    }
    if (typeof data.extensionVersion !== 'string' || !data.extensionVersion) {
      return fail('extensionVersion must be a non-empty string');
    }
    if (!Array.isArray(data.ratings)) return fail('ratings must be an array');
    if (data.ratings.length > MAX_RATINGS) {
      return fail('ratings exceeds the ' + MAX_RATINGS + ' entry cap');
    }
    var seen = Object.create(null);
    var ratings = [];
    for (var i = 0; i < data.ratings.length; i++) {
      var result = normalizeRecord(data.ratings[i], 'ratings[' + i + ']', false);
      if (!result.ok) return result;
      if (seen[result.value.gameId]) {
        return fail('ratings[' + i + ']: duplicate gameId ' + result.value.gameId);
      }
      seen[result.value.gameId] = true;
      ratings.push(result.value);
    }
    return {
      ok: true,
      value: {
        format: FORMAT,
        version: VERSION,
        exportedAt: data.exportedAt,
        exportedBy: exportedBy,
        extensionVersion: data.extensionVersion,
        ratings: ratings
      }
    };
  }

  /* JSON text -> validated export. Never throws. */
  function parse(text) {
    if (typeof text !== 'string') return fail('file content is not text');
    var data;
    try {
      data = JSON.parse(text);
    } catch (error) {
      return fail('invalid JSON: ' + error.message);
    }
    return validate(data);
  }

  /* Builds a validated export object from raw rating records.
   *  - tombstones (stars 0) are dropped: exports never carry them;
   *  - duplicate gameIds keep the newest updatedAt;
   *  - records that fail validation throw (a caller bug, not user input).
   * opts: { exportedBy, extensionVersion, now } */
  function createExport(records, opts) {
    if (!Array.isArray(records)) throw new TypeError('records must be an array');
    opts = opts || {};
    var byId = Object.create(null);
    for (var i = 0; i < records.length; i++) {
      var raw = records[i];
      if (isPlainObject(raw) && raw.stars === 0) continue; // tombstone
      var result = normalizeRecord(raw, 'records[' + i + ']', false);
      if (!result.ok) throw new Error(result.error);
      var previous = byId[result.value.gameId];
      if (!previous || result.value.updatedAt > previous.updatedAt) {
        byId[result.value.gameId] = result.value;
      }
    }
    var ratings = Object.keys(byId).sort(compareGameIds).map(function (gameId) {
      return byId[gameId];
    });
    var exportObject = validate({
      format: FORMAT,
      version: VERSION,
      exportedAt: opts.now === undefined ? Date.now() : opts.now,
      exportedBy: opts.exportedBy === undefined ? null : opts.exportedBy,
      extensionVersion: opts.extensionVersion,
      ratings: ratings
    });
    if (!exportObject.ok) throw new Error(exportObject.error);
    return exportObject.value;
  }

  /* LWW merge of imported records into existing rating records.
   *
   * records:  exported (validated) rating records - no tombstones.
   * existing: array of rating records, or an object map of them. May contain
   *           tombstones (stars 0, e.g. the pending queue) so an older import
   *           can never resurrect a cleared rating.
   * Returns:  sorted array of merged records. On an updatedAt tie the
   *           existing record wins (an import can never clobber an equal-age
   *           local value); the worker's real merge breaks ties by deviceId
   *           instead, and merge() has no production caller - it exists for
   *           offline previews and tests. Invalid input records are skipped;
   *           log ids are never part of any record and are never touched. */
  function merge(records, existing) {
    var merged = Object.create(null);
    function addAll(source, allowTombstone) {
      if (!source) return;
      var list;
      if (Array.isArray(source)) {
        list = source;
      } else if (isPlainObject(source)) {
        list = Object.keys(source).map(function (key) { return source[key]; });
      } else {
        return;
      }
      for (var i = 0; i < list.length; i++) {
        var raw = list[i];
        if (!isPlainObject(raw)) continue;
        var result = normalizeRecord(raw, 'merge', allowTombstone);
        if (!result.ok) continue;
        var next = result.value;
        var previous = merged[next.gameId];
        if (!previous) {
          merged[next.gameId] = next;
        } else if (next.updatedAt > previous.updatedAt) {
          if (!next.title && previous.title) next.title = previous.title;
          merged[next.gameId] = next;
        } else if (next.updatedAt === previous.updatedAt && !previous.title && next.title) {
          previous.title = next.title;
        }
      }
    }
    addAll(existing, true);
    addAll(records, false);
    return Object.keys(merged).sort(compareGameIds).map(function (gameId) {
      return merged[gameId];
    });
  }

  return {
    FORMAT: FORMAT,
    VERSION: VERSION,
    MAX_RATINGS: MAX_RATINGS,
    GAME_ID_RE: GAME_ID_RE,
    isQuarterStep: isQuarterStep,
    validate: validate,
    parse: parse,
    createExport: createExport,
    merge: merge
  };
});
