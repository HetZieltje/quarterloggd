/* Quarterloggd - export/import core.
 *
 * Pure, dependency-free module shared by the options page (classic script,
 * exposes `self.BGDQSExport`) and Node unit tests (`require()`).
 *
 * File format (ARCHITECTURE.md section 8):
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
 *   version 2 (grouped; emitted by createExportGroups, accepted by validate):
 *
 *   {
 *     format: 'bgd-qs-ratings',
 *     version: 2,
 *     exportedAt: <positive integer ms>,
 *     exportedBy: <Backloggd username | null>,
 *     extensionVersion: '<manifest version>',
 *     accounts: [{ account: <username | null>, userId: <positive int | null>,
 *                  publicId: <string | null>,
 *                  ratings: [{ gameId, title?, stars, updatedAt }] }]
 *   }
 *
 *   A v1 file is a single unscoped group. validate() normalizes EVERY file to an
 *   `accounts` array (a v1 file becomes one group whose account/userId/publicId
 *   are null) while keeping its original `version`, so callers always read the
 *   groups from `accounts`.
 *
 * Rules enforced here:
 *  - gameId is a string of 1-12 digits (the server's `^[0-9]{1,12}$` shape);
 *  - stars is a quarter step in [0.5, 5], or 0 on import (a tombstone clears
 *    the rating); tombstones are never exported;
 *  - updatedAt is a positive safe integer;
 *  - at most 50000 ratings, no duplicate gameIds in one file;
 *  - merge() is last-write-wins per gameId by updatedAt and only ever handles
 *    rating records - log ids are never read, copied or written.
 *
 * validate()/parse() are the options page's PRE-CHECK; the worker's importer
 * (background/sw.js importRatings) is the authority. The pre-check still
 * HARD-FAILS on what the worker rejects (non-JSON, wrong format/version, a
 * non-array ratings list) plus what a backup should never be (malformed
 * records, duplicate gameIds, over the 50000 cap). Where the worker would
 * still accept the file it only WARNS: missing/invalid envelope metadata
 * (exportedAt, exportedBy and extensionVersion are ignored by the worker) and
 * stars-0 tombstones (the worker applies them as deletes). Warnings never
 * block an import; the result carries them in `warnings`.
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
  var VERSION_GROUPED = 2;
  var PUBLIC_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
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
      stars >= 0.5 && stars <= 5 &&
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

  /* Normalizes one rating record. `allowTombstone` is used by merge() for the
   * existing side and by validate() on import: a stored/imported tombstone
   * (stars 0) is a real LWW record that clears a rating, so it must be able to
   * win against an older value. createExport never allows it. Unknown fields
   * (logId, deviceId, ...) are dropped; the result flags a tombstone so the
   * caller can count them into one warning. */
  function normalizeRecord(raw, where, allowTombstone) {
    if (!isPlainObject(raw)) return fail(where + ': not an object');
    if (typeof raw.gameId !== 'string' || !GAME_ID_RE.test(raw.gameId)) {
      return fail(where + ': gameId must be a string of 1-12 digits');
    }
    var stars = raw.stars;
    var tombstone = allowTombstone && stars === 0;
    if (!tombstone && !isQuarterStep(stars)) {
      return fail(where + ': stars must be a quarter step between 0.5 and 5');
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
    return { ok: true, value: out, tombstone: stars === 0 };
  }

  /* Validation of a parsed export object. Returns
   * { ok: true, value, warnings } with a normalized copy, or
   * { ok: false, error }. Hard failures are reserved for what the worker
   * rejects or what a backup must never contain; everything the worker would
   * still import becomes a warning. */
  function validateRatings(list, where) {
    var seen = Object.create(null);
    var ratings = [];
    var tombstones = 0;
    for (var i = 0; i < list.length; i++) {
      var result = normalizeRecord(list[i], where + '[' + i + ']', true);
      if (!result.ok) return result;
      if (seen[result.value.gameId]) {
        return fail(where + '[' + i + ']: duplicate gameId ' + result.value.gameId);
      }
      seen[result.value.gameId] = true;
      if (result.tombstone) tombstones++;
      ratings.push(result.value);
    }
    return { ok: true, ratings: ratings, tombstones: tombstones };
  }

  function validateEnvelope(data, warnings) {
    var exportedAt = 0;
    if (isPositiveInteger(data.exportedAt)) exportedAt = data.exportedAt;
    else warnings.push('exportedAt is missing or not a positive integer (the worker ignores it)');
    var exportedBy = null;
    if (data.exportedBy !== undefined && data.exportedBy !== null) {
      if (typeof data.exportedBy !== 'string') {
        warnings.push('exportedBy is not a string (the worker ignores it)');
      } else if (data.exportedBy.length > MAX_EXPORTED_BY_LENGTH) {
        warnings.push('exportedBy is too long (the worker ignores it)');
      } else {
        exportedBy = data.exportedBy;
      }
    }
    var extensionVersion = null;
    if (typeof data.extensionVersion === 'string' && data.extensionVersion) {
      extensionVersion = data.extensionVersion;
    } else {
      warnings.push('extensionVersion is missing or not a string (the worker ignores it)');
    }
    return { exportedAt: exportedAt, exportedBy: exportedBy, extensionVersion: extensionVersion };
  }

  function validateGrouped(data, env, warnings) {
    if (!Array.isArray(data.accounts)) return fail('accounts must be an array');
    if (!data.accounts.length) return fail('accounts must not be empty');
    var groups = [];
    var total = 0;
    var tombstones = 0;
    var seenUsers = Object.create(null);
    var seenPubs = Object.create(null);
    var seenAccounts = Object.create(null);
    for (var g = 0; g < data.accounts.length; g++) {
      var raw = data.accounts[g];
      var where = 'accounts[' + g + ']';
      if (!isPlainObject(raw)) return fail(where + ': not an object');
      var account = raw.account === undefined ? null : raw.account;
      if (account !== null && (typeof account !== 'string' || account.length > MAX_EXPORTED_BY_LENGTH)) {
        return fail(where + ': account must be a string or null');
      }
      // Two groups wearing the same account label are ambiguous for the import
      // picker and would merge into one target, so reject the duplicate rather
      // than guess. Null (unscoped) groups may repeat; they carry no label.
      if (account !== null) {
        if (seenAccounts[account]) return fail(where + ': duplicate account ' + account + ' across groups');
        seenAccounts[account] = true;
      }
      var userId = raw.userId === undefined ? null : raw.userId;
      if (userId !== null && !isPositiveInteger(userId)) {
        return fail(where + ': userId must be a positive integer or null');
      }
      var publicId = raw.publicId === undefined ? null : raw.publicId;
      if (publicId !== null && (typeof publicId !== 'string' || !PUBLIC_ID_RE.test(publicId))) {
        return fail(where + ': publicId is malformed');
      }
      if (userId !== null && seenUsers[userId]) return fail(where + ': duplicate userId ' + userId + ' across groups');
      if (publicId !== null && seenPubs[publicId]) return fail(where + ': duplicate publicId across groups');
      if (userId !== null) seenUsers[userId] = true;
      if (publicId !== null) seenPubs[publicId] = true;
      if (!Array.isArray(raw.ratings)) return fail(where + '.ratings must be an array');
      // The worker imports an empty group as nothing, so this warns rather than
      // rejects; createExportGroups never emits one, so it only reaches here
      // from a hand-edited or older file.
      if (!raw.ratings.length) warnings.push(where + ' has no ratings');
      total += raw.ratings.length;
      if (total > MAX_RATINGS) return fail('ratings exceeds the ' + MAX_RATINGS + ' entry cap');
      var checked = validateRatings(raw.ratings, where + '.ratings');
      if (!checked.ok) return checked;
      tombstones += checked.tombstones;
      groups.push({ account: account, userId: userId, publicId: publicId, ratings: checked.ratings });
    }
    if (tombstones) {
      warnings.push(tombstones + ' tombstone record' + (tombstones === 1 ? '' : 's') +
        ' (stars 0) clear ratings on import');
    }
    var flat = [];
    groups.forEach(function (group) { flat = flat.concat(group.ratings); });
    return {
      ok: true, warnings: warnings,
      value: {
        format: FORMAT, version: VERSION_GROUPED,
        exportedAt: env.exportedAt, exportedBy: env.exportedBy,
        extensionVersion: env.extensionVersion,
        accounts: groups, ratings: flat
      }
    };
  }

  function validate(data) {
    if (!isPlainObject(data)) return fail('export must be a JSON object');
    if (data.format !== FORMAT) return fail("format must be '" + FORMAT + "'");
    if (data.version !== VERSION && data.version !== VERSION_GROUPED) {
      return fail('version must be ' + VERSION + ' or ' + VERSION_GROUPED);
    }
    var warnings = [];
    var env = validateEnvelope(data, warnings);
    if (data.version === VERSION_GROUPED) return validateGrouped(data, env, warnings);
    var exportedAt = env.exportedAt;
    var exportedBy = env.exportedBy;
    var extensionVersion = env.extensionVersion;
    if (!Array.isArray(data.ratings)) return fail('ratings must be an array');
    if (data.ratings.length > MAX_RATINGS) {
      return fail('ratings exceeds the ' + MAX_RATINGS + ' entry cap');
    }
    var seen = Object.create(null);
    var ratings = [];
    var tombstones = 0;
    for (var i = 0; i < data.ratings.length; i++) {
      var result = normalizeRecord(data.ratings[i], 'ratings[' + i + ']', true);
      if (!result.ok) return result;
      if (seen[result.value.gameId]) {
        return fail('ratings[' + i + ']: duplicate gameId ' + result.value.gameId);
      }
      seen[result.value.gameId] = true;
      if (result.tombstone) tombstones++;
      ratings.push(result.value);
    }
    // One aggregate line, not one per record: a 50000-tombstone file must not
    // produce a 50000-entry warning list.
    if (tombstones) {
      warnings.push(tombstones + ' tombstone record' + (tombstones === 1 ? '' : 's') +
        ' (stars 0) clear ratings on import');
    }
    return {
      ok: true,
      warnings: warnings,
      value: {
        format: FORMAT,
        version: VERSION,
        exportedAt: exportedAt,
        exportedBy: exportedBy,
        extensionVersion: extensionVersion,
        ratings: ratings,
        // One normalized shape for every caller: a v1 file is a single
        // unscoped group; version stays 1 for the worker.
        accounts: [{ account: null, userId: null, publicId: null, ratings: ratings }]
      }
    };
  }

  /* JSON text -> validated export. Never throws.
   * Parse failures speak the worker's import error codes so the options
   * page can map them through the shared error copy; validate() keeps
   * its descriptive messages for createExport/merge callers. */
  function parse(text) {
    if (typeof text !== 'string') return fail('file content is not text');
    var data;
    try {
      data = JSON.parse(text);
    } catch (error) {
      return fail('invalid_json');
    }
    var result = validate(data);
    if (!result.ok) return fail(importErrorCode(result.error));
    return result;
  }

  // The pre-check rejects what the worker rejects (non-JSON, wrong
  // format/version, malformed records, duplicate gameIds) and speaks the
  // same error codes the worker's import path uses.
  function importErrorCode(error) {
    var e = String(error || '');
    if (/^(export must be a JSON object|"format must be|version must be|ratings must be an array|accounts must be an array)/.test(e)) return 'invalid_format';
    return 'invalid_import';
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
    // validate() only WARNS on envelope metadata because an imported file may
    // legitimately be loose; the file this extension WRITES must stay fully
    // valid, so a warning here is a caller bug.
    if (exportObject.warnings.length) throw new Error(exportObject.warnings[0]);
    return exportObject.value;
  }

  /* Builds a grouped v2 export. Each group dedupes within itself only, so
   * the same game rated differently by two accounts survives. Groups:
   * [{ account, userId, publicId, records }] (records may be `ratings`).
   * Empty groups are omitted. Throws on invalid input, like createExport.
   * No production caller yet: the options page exports through the worker's
   * qs2_export, which returns a flat v1 file, so createExportGroups exists for
   * multi-account grouped exports and the unit tests. Like merge(), it is a
   * pure helper over validate(); the worker's importer stays the authority and
   * is looser than this pre-check (see the file header). */
  function createExportGroups(groups, opts) {
    if (!Array.isArray(groups) || !groups.length) throw new TypeError('groups must be a non-empty array');
    opts = opts || {};
    var accounts = [];
    groups.forEach(function (group, gi) {
      var records = Array.isArray(group.records) ? group.records : group.ratings;
      if (!Array.isArray(records)) throw new TypeError('groups[' + gi + '].records must be an array');
      var single = createExport(records, {
        exportedBy: 'x', extensionVersion: 'x', now: 1
      });
      if (!single.ratings.length) return;
      accounts.push({
        account: group.account === undefined ? null : group.account,
        userId: group.userId === undefined ? null : group.userId,
        publicId: group.publicId === undefined ? null : group.publicId,
        ratings: single.ratings
      });
    });
    if (!accounts.length) throw new Error('no ratings to export');
    var exportObject = validate({
      format: FORMAT,
      version: VERSION_GROUPED,
      exportedAt: opts.now === undefined ? Date.now() : opts.now,
      exportedBy: opts.exportedBy === undefined ? null : opts.exportedBy,
      extensionVersion: opts.extensionVersion,
      accounts: accounts
    });
    if (!exportObject.ok) throw new Error(exportObject.error);
    if (exportObject.warnings.length) throw new Error(exportObject.warnings[0]);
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
    VERSION_GROUPED: VERSION_GROUPED,
    MAX_RATINGS: MAX_RATINGS,
    GAME_ID_RE: GAME_ID_RE,
    isQuarterStep: isQuarterStep,
    validate: validate,
    parse: parse,
    createExport: createExport,
    createExportGroups: createExportGroups,
    merge: merge
  };
});
