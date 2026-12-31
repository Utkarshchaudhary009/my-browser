(function (root) {
  "use strict";

  const BACKOFF_STEPS_MS = [2000, 4000, 8000, 16000, 32000, 60000];
  const NON_RETRYABLE_CLOSE_CODES = new Set([4000, 4001]);
  const NON_RETRYABLE_REASONS = new Set([
    "user_toggle",
    "user_cancel",
    "credentials_changed",
    "canceled_by_user",
    "replaced_by_other_tab",
    "session_revoked",
    "switching_tab",
    "unpaired",
  ]);

  function getReconnectDelayMs(attempt) {
    const idx = Math.max(0, Math.min(Math.floor(Number(attempt) || 0), BACKOFF_STEPS_MS.length - 1));
    return BACKOFF_STEPS_MS[idx];
  }

  function shouldRetryClose({
    closeCode = 0,
    autoReconnect = false,
    wantsConnected = false,
    reason = "",
    paired = false,
  } = {}) {
    if (!autoReconnect || !wantsConnected || !paired) {
      return false;
    }
    if (NON_RETRYABLE_CLOSE_CODES.has(Number(closeCode))) {
      return false;
    }
    if (reason && NON_RETRYABLE_REASONS.has(String(reason))) {
      return false;
    }
    return true;
  }

  function formatSecondsRemaining(nextRetryAt, now = Date.now()) {
    const remainingMs = Math.max(0, Number(nextRetryAt || 0) - Number(now || 0));
    return Math.max(1, Math.ceil(remainingMs / 1000));
  }

  root.MyBrowserReconnect = {
    BACKOFF_STEPS_MS,
    NON_RETRYABLE_CLOSE_CODES,
    NON_RETRYABLE_REASONS,
    getReconnectDelayMs,
    shouldRetryClose,
    formatSecondsRemaining,
  };
})(globalThis);
