import test from 'node:test';
import assert from 'node:assert/strict';
import { pairingBrowser, PAIRING_BROWSER, SESSION_BROWSER_TAG } from '../lib/pairing-browser.js';
import { companionSyncDecision, COMPANION_SYNC_MIN_MS, COMPANION_SYNC_MAX_MS } from '../lib/companion-sync.js';

test('pairing links as an Android companion (needed for view-once on personal WhatsApp)', () => {
  assert.deepEqual(pairingBrowser(undefined), ['13', 'Android', '']);
  assert.deepEqual([...PAIRING_BROWSER], ['13', 'Android', '']);
  assert.equal(SESSION_BROWSER_TAG, 'android');
});

test('pairingBrowser uses Baileys android preset and never falls back to Chrome', () => {
  const calls = [];
  const fake = {
    android: (v) => { calls.push(v); return [v, 'Android', '']; },
    ubuntu: () => { throw new Error('Chrome must not be used'); }
  };
  assert.deepEqual(pairingBrowser(fake), ['13', 'Android', '']);
  assert.deepEqual(calls, ['13']);
  assert.deepEqual(pairingBrowser({ ubuntu: () => ['Ubuntu', 'Chrome', '1'] }), ['13', 'Android', '']);
});

test('companion sync waits for the minimum even when ready early', () => {
  assert.equal(companionSyncDecision({ elapsedMs: 2000, ready: true }), 'wait');
  assert.equal(companionSyncDecision({ elapsedMs: COMPANION_SYNC_MIN_MS, ready: true }), 'finish');
});

test('companion sync waits for readiness up to the maximum, then finishes anyway', () => {
  assert.equal(companionSyncDecision({ elapsedMs: 20000, ready: false }), 'wait');
  assert.equal(companionSyncDecision({ elapsedMs: COMPANION_SYNC_MAX_MS, ready: false }), 'finish');
});
