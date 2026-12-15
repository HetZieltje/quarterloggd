/* Quarterloggd V2 - page-layer error copy (shared by options and popup).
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
    invalid_signature: ['The server did not recognise this browser\'s signature. Either the extension and the sync server have drifted apart, or this browser\'s signing key no longer matches the server\'s copy of this device record.', 'Reload the extension at chrome://extensions, or reconnect this browser below to register a fresh key.'],
    device_revoked: ['This browser has been removed from the sync account, so it can no longer sync.', 'Reconnect this browser below if you still want to use it.'],
    revoked_device: ['This browser has been removed from the sync account, so it can no longer sync.', 'Reconnect this browser below if you still want to use it.'],
    unknown_device: ['The server does not know this browser, so it refused the request.', 'Reconnect this browser below.'],
    save_boom: ['Your settings could not be saved.', 'Change the setting again. If it keeps failing, reload the extension at chrome://extensions.'],
    invalid_verbose_debug: ['The diagnostic setting could not be saved.', 'Turn it off and on again, or reload the extension at chrome://extensions.'],
    queue_full: ['Too many changes are waiting to be sent.', 'Your ratings stay saved on this browser. Leave sync on and they will send when the backlog clears.'],
    ratings_guard: ['The server sent more ratings than expected, so this fetch stopped safely.', 'Choose "Check sync status again" above. If it keeps happening, reload the extension at chrome://extensions.'],
    rate_limited: ['The server is asking us to slow down for a moment.', 'Wait a minute, then choose "Check sync status again" above.'],
    http_503: ['The sync server is temporarily unavailable.', 'Wait a moment, then choose "Check sync status again" above.'],
    not_bound: ['This browser is not connected to a sync account yet.', 'Connect this browser above.'],
    worker_down: ['Quarterloggd could not finish checking your sync status.', 'Choose "Check sync status again" above. If it keeps failing, reload the extension at chrome://extensions.'],
    fetch_unavailable: ['This browser could not reach the sync server.', 'Check your internet connection, then choose "Check sync status again" above.'],
    pull_failed: ['Your latest ratings could not be fetched.', 'Check your internet connection, then choose "Check sync status again" above.'],
    push_failed: ['Your latest changes could not be sent.', 'Your ratings stay saved on this browser. Check your connection, then choose "Check sync status again" above.'],
    drain_failed: ['Waiting changes could not be sent.', 'Your ratings stay saved on this browser. Check your connection, then choose "Check sync status again" above.'],
    retry_failed: ['Sync could not be retried.', 'Check your internet connection, then choose "Check sync status again" above.'],
    sync_failed: ['Sync ran into a problem.', 'Choose "Check sync status again" above. If it keeps happening, reload the extension at chrome://extensions.'],
    revoke_failed: ['That browser could not be removed.', 'Check your connection and try again.'],
    disconnect_revoke_failed: ['This browser could not be removed from the sync account on the server.', 'The removal is parked; you can finish or forget it under Advanced, or reconnect this browser for the account so the removal finishes signed by the fresh key.']
  };
  function explainError(error) {
    var code = String(error || '');
    if (ERROR_MESSAGES[code]) return ERROR_MESSAGES[code];
    var flowText = friendly(code);
    if (flowText) return [flowText, ''];
    if (/failed to fetch|network error|fetch/i.test(code)) return ['Could not reach the sync server.', 'Check your internet connection, then choose "Check sync status again" above.'];
    if (code.indexOf('http_') === 0) return ['The sync server returned an error.', 'Wait a moment, then choose "Check sync status again" above.'];
    return null;
  }

  // Result lines for service-worker failures: a known code reads as its plain
  // headline, and only an unknown code ever prints bare.
  function codeText(code, fallback) {
    var ex = explainError(code);
    if (ex) return ex[0];
    return code || fallback || 'Something went wrong.';
  }

  return {
    ERROR_MESSAGES: ERROR_MESSAGES,
    explainError: explainError,
    friendly: friendly,
    friendlyError: friendly,
    codeText: codeText,
  };
});
