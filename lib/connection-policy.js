// Pure decision logic for WhatsApp socket disconnects.
// Kept free of I/O so it can be unit tested.

export const DisconnectCode = Object.freeze({
  loggedOut: 401,
  forbidden: 403,
  timedOut: 408,
  multideviceMismatch: 411,
  connectionClosed: 428,
  connectionReplaced: 440,
  badSession: 500,
  restartRequired: 515,
  unavailableService: 503
});

export const MAX_RECONNECTS = 12; // transient drops (network, timeouts)
export const MAX_RESTARTS = 6;    // WhatsApp-requested restarts (515)

const TERMINAL_MESSAGES = {
  401: 'WhatsApp ended this link. Remove any stale linked-device entry in WhatsApp, then start again.',
  403: 'WhatsApp refused this login. Wait a few minutes, then start again.',
  411: 'This account has a multi-device conflict. Remove old linked devices in WhatsApp, then start again.',
  440: 'This login was replaced by another session. Start again with a fresh code.',
  500: 'WhatsApp rejected the saved handshake. Start again with a fresh code.'
};

export function backoffDelay(attempt, base = 1000, cap = 8000) {
  return Math.min(cap, base * 2 ** Math.max(0, attempt));
}

/**
 * @param {number|undefined} statusCode  Baileys disconnect status code
 * @param {{reconnects?: number, restarts?: number}} state
 * @returns {{action: 'retry'|'fail', delayMs?: number, message?: string}}
 */
export function classifyDisconnect(statusCode, { reconnects = 0, restarts = 0, registered = true } = {}) {
  const code = Number(statusCode) || 0;

  // Code 500 is only a terminal 'badSession' (rejected saved handshake) if the session was previously registered/authenticated.
  // During initial pairing/handshake, 500 is emitted by Baileys for generic WebSocket/network errors and must be retried.
  if (code === DisconnectCode.badSession && !registered) {
    if (reconnects >= MAX_RECONNECTS) {
      return { action: 'fail', message: 'WhatsApp connection kept dropping. Check your network and try again.' };
    }
    return { action: 'retry', delayMs: backoffDelay(reconnects) };
  }

  if (TERMINAL_MESSAGES[code]) {
    return { action: 'fail', message: TERMINAL_MESSAGES[code] };
  }

  if (code === DisconnectCode.restartRequired) {
    // Expected right after a phone links. Restart quickly, but never forever.
    if (restarts >= MAX_RESTARTS) {
      return { action: 'fail', message: 'WhatsApp kept asking for a restart. Start again with a fresh code.' };
    }
    return { action: 'retry', delayMs: 0 };
  }

  if (reconnects >= MAX_RECONNECTS) {
    return { action: 'fail', message: 'WhatsApp connection kept dropping. Check your network and try again.' };
  }

  return { action: 'retry', delayMs: backoffDelay(reconnects) };
}
