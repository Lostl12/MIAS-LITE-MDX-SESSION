// After a phone links, WhatsApp sends app-state keys and chat history to the new
// companion. Closing the socket at the first 'open' cuts that off, so the session
// is finished only after the sync settles, or after the maximum wait.
export const COMPANION_SYNC_MIN_MS = 15_000;
export const COMPANION_SYNC_MAX_MS = 25_000;

/**
 * @returns {'wait' | 'finish'}
 */
export function companionSyncDecision({
  elapsedMs,
  ready,
  minMs = COMPANION_SYNC_MIN_MS,
  maxMs = COMPANION_SYNC_MAX_MS
}) {
  if (elapsedMs >= minMs && ready) return 'finish';
  if (elapsedMs >= maxMs) return 'finish';
  return 'wait';
}
