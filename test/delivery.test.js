import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeDeliveryTarget,
  normalizePlatform,
  postLinkSyncDecision,
  buildDmPayloads,
  POST_LINK_MIN_MS,
  POST_LINK_IDLE_MS,
  POST_LINK_NO_HISTORY_MS,
  POST_LINK_MAX_MS
} from '../lib/delivery.js';

const SESSION = 'MIAS_LITE_MDX~abc123';

test('delivery target accepts dm and browser only', () => {
  assert.equal(normalizeDeliveryTarget('browser'), 'browser');
  assert.equal(normalizeDeliveryTarget('DM'), 'dm');
  assert.equal(normalizeDeliveryTarget(''), 'dm');
  assert.equal(normalizeDeliveryTarget('both'), 'dm');
});

test('platform falls back to panel for unknown values', () => {
  assert.equal(normalizePlatform('railway'), 'railway');
  assert.equal(normalizePlatform('Heroku'), 'heroku');
  assert.equal(normalizePlatform('zip'), 'panel');
  assert.equal(normalizePlatform(undefined), 'panel');
});

test('panel DM delivery is the panel zip with setup steps', () => {
  const p = buildDmPayloads('panel', SESSION);
  assert.equal(p.length, 1);
  assert.equal(p[0].fileName, 'MIAS-LITE-MDX-panel.zip');
  assert.equal(p[0].mimetype, 'application/zip');
  assert.ok(Buffer.isBuffer(p[0].document));
  assert.equal(p[0].document.readUInt32LE(0), 0x04034b50);
  assert.match(p[0].caption, /Unarchive/);
  assert.match(p[0].caption, /index\.js/);
});

test('railway DM delivery sends the session ID as text plus Railway steps, no file', () => {
  const p = buildDmPayloads('railway', SESSION);
  assert.equal(p.length, 2);
  assert.equal(p[0].text, SESSION);
  assert.match(p[1].text, /Railway/);
  assert.match(p[1].text, /SESSION_ID/);
  assert.ok(p.every(m => !m.document));
});

test('heroku DM delivery sends the session ID as text plus Heroku steps, no file', () => {
  const p = buildDmPayloads('heroku', SESSION);
  assert.equal(p.length, 2);
  assert.equal(p[0].text, SESSION);
  assert.match(p[1].text, /Heroku/);
  assert.match(p[1].text, /dashboard\.heroku\.com/);
  assert.ok(p.every(m => !m.document));
});

test('post-link socket stays open long enough for the phone to finish syncing', () => {
  assert.equal(postLinkSyncDecision({ elapsedMs: POST_LINK_MIN_MS - 1, recentComplete: true, msSinceLastHistory: 99999 }), 'wait');
  assert.equal(postLinkSyncDecision({ elapsedMs: POST_LINK_MIN_MS, recentComplete: true, msSinceLastHistory: 0 }), 'close');
  assert.equal(postLinkSyncDecision({ elapsedMs: POST_LINK_MIN_MS + 1000, recentComplete: false, msSinceLastHistory: 1000 }), 'wait');
  assert.equal(postLinkSyncDecision({ elapsedMs: POST_LINK_MIN_MS + 1000, recentComplete: false, msSinceLastHistory: POST_LINK_IDLE_MS }), 'close');
  assert.equal(postLinkSyncDecision({ elapsedMs: POST_LINK_MIN_MS + 1000, recentComplete: false, msSinceLastHistory: null }), 'wait');
  assert.equal(postLinkSyncDecision({ elapsedMs: POST_LINK_NO_HISTORY_MS, recentComplete: false, msSinceLastHistory: null }), 'close');
  assert.equal(postLinkSyncDecision({ elapsedMs: POST_LINK_MAX_MS, recentComplete: false, msSinceLastHistory: 0 }), 'close');
});
