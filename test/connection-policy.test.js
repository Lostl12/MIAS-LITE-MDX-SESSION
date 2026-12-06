import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyDisconnect, backoffDelay, MAX_RECONNECTS, MAX_RESTARTS } from '../lib/connection-policy.js';

test('restartRequired (515) after linking retries quickly', () => {
  const d = classifyDisconnect(515, { reconnects: 0, restarts: 0 });
  assert.equal(d.action, 'retry');
  assert.ok(d.delayMs <= 1000);
});

test('515 restarts are capped so a loop can never run forever', () => {
  const d = classifyDisconnect(515, { restarts: MAX_RESTARTS });
  assert.equal(d.action, 'fail');
  assert.match(d.message, /restart/i);
});

test('terminal codes fail immediately with a helpful message', () => {
  for (const code of [401, 403, 411, 440, 500]) {
    const d = classifyDisconnect(code, { reconnects: 0 });
    assert.equal(d.action, 'fail', `code ${code} should fail`);
    assert.ok(d.message.length > 10);
  }
});

test('transient drops retry with exponential backoff', () => {
  const a = classifyDisconnect(408, { reconnects: 0 });
  const b = classifyDisconnect(428, { reconnects: 2 });
  const c = classifyDisconnect(undefined, { reconnects: 1 });
  assert.equal(a.action, 'retry');
  assert.equal(a.delayMs, 1000);
  assert.equal(b.delayMs, 4000);
  assert.equal(c.delayMs, 2000);
});

test('transient drops stop after the reconnect budget', () => {
  const d = classifyDisconnect(408, { reconnects: MAX_RECONNECTS });
  assert.equal(d.action, 'fail');
});

test('backoffDelay is capped', () => {
  assert.equal(backoffDelay(0), 1000);
  assert.equal(backoffDelay(20), 8000);
});

test('500 disconnect during pairing setup (unregistered) retries transiently', () => {
  const d = classifyDisconnect(500, { reconnects: 0, registered: false });
  assert.equal(d.action, 'retry');
  assert.equal(d.delayMs, 1000);
});

test('500 disconnect when registered fails immediately as terminal badSession', () => {
  const d = classifyDisconnect(500, { reconnects: 0, registered: true });
  assert.equal(d.action, 'fail');
  assert.match(d.message, /handshake/i);
});
