/* Quarterloggd - page-layer error copy (shared by options and popup).
 *
 * Pure, dependency-free module in the same split as options/connect-flow.js:
 * a classic script exposing `self.BGDQSErrors` on the page, and a CommonJS
 * module under Node unit tests. It owns the wording for turning raw
 * service-worker error codes into user-visible sentences:
 *
 *  - friendly(error, retryAfterSeconds, opts): the connect-flow step mapper.
 *    Delegates to BGDQSConnectFlow.friendlyError (options/connect-flow.js)
 *    looked up at call time, so script load order between the two modules
 *    never matters; returns null when that module is absent or the code is
 *    one it does not know, leaving the caller to fall back to its own
 *    wording (with the raw code).
 *  - explainError(code): the options-page plain-language map,
 *    {what happened, what to do next}. The ERROR_MESSAGES table wins, then
 *    the connect-flow wording, then the fetch/http fallbacks; null for
 *    unrecognised codes. The popup deliberately does NOT use this layer:
 *    its friendly() result (or the raw code) is what it has always printed.
 *  - codeText(code, fallback): result-line text - the explainError headline
 *    for a known code, else the raw code, else the caller's fallback.
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.BGDQSErrors = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function friendly(error, retryAfterSeconds, opts) {
    var flow = (typeof globalThis !== 'undefined' ? globalThis : null);
    flow = flow && flow.BGDQSConnectFlow;
    if (flow && flow.friendlyError) return flow.friendlyError(error, retryAfterSeconds, opts);
    return null;
  }

  // Plain-language map for sync/status errors: {what happened, what to do next}.
  // The raw code is never the headline; it stays only in the Advanced tile
  // fallback for unrecognised codes and in the diagnostic log.
  var ERROR_MESSAGES = {
    invalid_signature: ['The server no longer recognises this computer.', 'Reload the extension, or set up sync on this computer again below.'],
    device_revoked: ['This computer was removed from the sync account and can no longer sync.', 'Set up sync for this computer again if you still want to use it.'],
    revoked_device: ['This computer was removed from the sync account and can no longer sync.', 'Set up sync for this computer again if you still want to use it.'],
    unknown_device: ['The server does not recognise this computer.', 'Set up sync for this computer again below.'],
    save_boom: ['Your settings could not be saved.', 'Change the setting again. If it keeps failing, reload the extension at chrome://extensions.'],
    invalid_verbose_debug: ['The logging setting could not be saved.', 'Turn it off and on again, or reload the extension.'],
    queue_full: ['Too many changes are waiting to sync.', 'Your ratings stay saved on this computer. Leave sync on and they will be sent when the server catches up.'],
    ratings_guard: ['The server sent more ratings than expected, so Quarterloggd stopped safely.', 'Choose "Check sync status" in Your ratings. If it keeps happening, reload the extension.'],
    rate_limited: ['The server is asking us to slow down for a moment.', 'Wait a minute, then choose "Check sync status" in Your ratings.'],
    http_503: ['The sync server is temporarily unavailable.', 'Wait a moment, then choose "Check sync status" in Your ratings.'],
    not_bound: ['This computer is not set up for sync yet.', 'Set up sync for this computer below.'],
    worker_down: ['Quarterloggd could not finish checking your sync status.', 'Choose "Check sync status" in Your ratings. If it keeps failing, reload the extension at chrome://extensions.'],
    fetch_unavailable: ['This computer could not reach the sync server.', 'Check your internet connection, then choose "Check sync status" in Your ratings.'],
    pull_failed: ['Quarterloggd could not get your latest ratings.', 'Check your internet connection, then choose "Check sync status" in Your ratings.'],
    push_failed: ['Your latest changes could not be sent.', 'Your ratings stay saved on this computer. Check your connection, then choose "Check sync status" in Your ratings.'],
    drain_failed: ['Changes that were waiting could not be sent.', 'Your ratings stay saved on this computer. Check your connection, then choose "Check sync status" in Your ratings.'],
    retry_failed: ['Sync could not run again.', 'Check your internet connection, then choose "Check sync status" in Your ratings.'],
    sync_failed: ['Sync ran into a problem.', 'Choose "Check sync status" in Your ratings. If it keeps happening, reload the extension at chrome://extensions.'],
    revoke_failed: ['That computer could not be removed from the sync account.', 'Check your connection and try again.'],
    disconnect_revoke_failed: ['This computer could not be removed from the sync account on the server.', 'Check your connection, then turn off sync again. If it keeps failing, reload the extension.']
  };
  function explainError(error) {
    var code = String(error || '');
    if (ERROR_MESSAGES[code]) return ERROR_MESSAGES[code];
    var flowText = friendly(code);
    if (flowText) return [flowText, ''];
    if (/failed to fetch|network error|fetch/i.test(code)) return ['Could not reach the sync server.', 'Check your internet connection, then choose "Check sync status" in Your ratings.'];
    if (code.indexOf('http_') === 0) return ['The sync server returned an error.', 'Wait a moment, then choose "Check sync status" in Your ratings.'];
    return null;
  }

  // Result lines for service-worker failures: a known code reads as its plain
  // headline, and only an unknown code ever prints bare.
  function codeText(code, fallback) {
    var ex = explainError(code);
    if (ex) return ex[0];
    if (fallback && fallback !== 'Something went wrong.') return fallback;
    return 'Something went wrong. Check the troubleshooting log for details.';
  }

  return {
    ERROR_MESSAGES: ERROR_MESSAGES,
    explainError: explainError,
    friendly: friendly,
    friendlyError: friendly,
    codeText: codeText,
  };
});
