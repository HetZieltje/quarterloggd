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
 *    one it does not know, leaving the caller to use its plain fallback
 *    wording.
 *  - explainError(code): the options-page plain-language map,
 *    {what happened, what to do next}. The ERROR_MESSAGES table wins, then
 *    the connect-flow wording, then the fetch/http fallbacks; null for
 *    unknown codes. The popup uses friendly() and its own plain fallback
 *    wording.
 *  - codeText(code, fallback): result-line text - the explainError headline
 *    for a known code, else the caller's plain fallback.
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
  // Error codes stay out of visible messages; unknown codes use plain fallback text.
  var ERROR_MESSAGES = {
    identity_storage_error: ['Quarterloggd could not read this computer\u2019s sync setup.', 'Reload the extension and try again. Your ratings stay saved on this computer.'],
    device_rate_limited: ['The server is limiting new sync requests right now.', 'Wait a moment, then choose "Check sync status" in Your ratings.'],
    too_many_reads: ['This account has reached its read limit for a short time.', 'Wait a moment, then try again.'],
    unverified_account: ['This account has not finished checking yet.', 'Finish setting up sync for this account and try again.'],
    user_cap: ['This account has reached the sync server limit.', 'Wait a moment, then try again.'],
    batch_too_large: ['Too many ratings were sent at once.', 'Leave sync on. The server will receive the changes in smaller groups.'],
    invalid_stars: ['One of the ratings could not be sent.', 'Reload the extension and try again.'],
    verify_failed: ['The check could not finish.', 'Check your connection, then try again.'],
    unknown_token: ['This code has expired or was already used.', 'Get a new code and try again.'],
    token_used: ['This code has expired or was already used.', 'Get a new code and try again.'],
    expired_token: ['This code has expired or was already used.', 'Get a new code and try again.'],
    challenge_superseded: ['This code was replaced by a newer one.', 'Get a new code and try again.'],
    cancelled: ['The check was stopped.', 'Try again when you are ready.'],
    no_response: ['Quarterloggd did not get a reply.', 'Reload the extension and try again.'],
    delete_account_failed: ['Your account could not be deleted from the server.', 'Check your connection, then try again.'],
    invalid_patch: ['Your settings could not be saved.', 'Reload the extension and try again.'],
    invalid_storage_mode: ['Your settings could not be saved.', 'Reload the extension and try again.'],
    invalid_show_others: ['Your settings could not be saved.', 'Reload the extension and try again.'],
    invalid_share_enabled: ['Your sharing setting could not be saved.', 'Reload the extension and try again.'],
    invalid_device_id: ['This computer could not be identified for sync.', 'Reload the extension and try again.'],
    invalid_account: ['That account could not be found.', 'Check the account name and try again.'],
    invalid_import: ['That file could not be restored.', 'Choose a Quarterloggd backup file and try again.'],
    invalid_json: ['That file could not be read.', 'Choose a Quarterloggd backup file and try again.'],
    invalid_format: ['That file is not a Quarterloggd backup.', 'Choose another file and try again.'],
    invalid_sender: ['Quarterloggd could not complete that request.', 'Reload the extension and try again.'],
    profile_lookup_failed: ['The account could not be checked.', 'Check your connection, then try again.'],
    pending_expired_clear_failed: ['The finished check could not be cleared.', 'Reload the extension and try again.'],
    scope_repair_failed: ['Your sync accounts could not be read.', 'Reload the extension and try again.'],
    scope_registry_failed: ['Your sync accounts could not be read.', 'Reload the extension and try again.'],
    retry_alarm_failed: ['Sync could not be scheduled to try again.', 'Leave sync on and check again in a moment.'],
    push_rejected: ['Some ratings could not be sent to the server.', 'Your ratings stay saved on this computer. Choose "Check sync status" in Your ratings.'],
    invalid_signature: ['The server no longer recognises this computer.', 'Reload the extension, or set up sync on this computer again below.'],
    device_revoked: ['This computer was removed from the sync account and can no longer sync.', 'Set up sync for this computer again if you still want to use it.'],
    revoked_device: ['This computer was removed from the sync account and can no longer sync.', 'Set up sync for this computer again if you still want to use it.'],
    unknown_device: ['The server does not recognise this computer.', 'Set up sync for this computer again below.'],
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
    disconnect_revoke_failed: ['This computer could not be removed from the sync account on the server.', 'Check your connection, then turn off sync again. If it keeps failing, reload the extension.'],
    storage_quota_exceeded: ['This browser is out of storage space, so ratings cannot be saved until space is freed.', 'Remove old data in Quarterloggd, or free up space in your browser, then try again.'],
    local_cleanup_failed: ['The saved data could not be cleared after this computer was removed.', 'Some data may still sit on this computer. Reload the extension and try again.'],
    device_already_revoked_rebind_to_delete_account: ['This computer was already removed from the sync account.', 'Set up sync on this computer again, or delete this account, before you can continue.'],
    // Server and proof-of-work codes the connect/verify paths can return.
    too_many_usernames: ['The server is limiting how many accounts it checks right now.', 'Wait a moment, then try again.'],
    anubis_blocked: ['Backloggd is blocking checks right now.', 'Wait a few minutes, then try again.'],
    retry_later: ['The sync server needs a moment before it can check again.', 'Wait about half a minute, then try again.'],
    pow_already_spent: ['This check already spent its proof-of-work answer.', 'Run the check again to try once more.'],
    pow_not_issued: ['The server did not issue a proof-of-work challenge for this check.', 'Run the check again.'],
    anubis_not_required: ['Backloggd is not blocking the check right now.', 'Run the check again.'],
    device_limit_reached: ['This account has reached the limit of computers set up for sync.', 'Remove a computer from the account, then try again.'],
    username_taken: ['That username is already set up for sync.', 'Use the computer already set up for it, or set up sync for this computer as a new account.'],
    device_conflict: ['This computer conflicts with one already set up for the account.', 'Remove the other computer, or set up sync again below.'],
    device_key_mismatch: ['This computer does not match the sync setup already saved for that username.', 'Set up sync again, or use the computer already set up for it.'],
    token_not_found: ['The server cannot find that code.', 'Check that the list is public and the title matches the code exactly, then try again.'],
    challenge_expired: ['This code has expired or was already used.', 'Get a new code and try again.']
  };
  function explainError(error) {
    var code = String(error || '');
    if (code.indexOf('identity_') === 0 || code.indexOf('indexeddb_') === 0) return ERROR_MESSAGES.identity_storage_error;
    if (code.indexOf('push_rejected:') === 0) return ERROR_MESSAGES.push_rejected;
    if (ERROR_MESSAGES[code]) return ERROR_MESSAGES[code];
    // Generic scope repair wording, but only after the exact table lookup so a
    // code with its own entry (scope_registry_failed) is never shadowed.
    if (code.indexOf('scope_') === 0 && code.slice(-7) === '_failed') return ERROR_MESSAGES.scope_repair_failed;
    var flowText = friendly(code);
    if (flowText) return [flowText, ''];
    if (/failed to fetch|network error|fetch/i.test(code)) return ['Could not reach the sync server.', 'Check your internet connection, then choose "Check sync status" in Your ratings.'];
    if (code.indexOf('http_') === 0) return ['The sync server returned an error.', 'Wait a moment, then choose "Check sync status" in Your ratings.'];
    return null;
  }

  // Result lines for service-worker failures never print an unknown code.
  function codeText(code, fallback) {
    var ex = explainError(code);
    if (ex) return ex[0];
    if (fallback) return fallback;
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
