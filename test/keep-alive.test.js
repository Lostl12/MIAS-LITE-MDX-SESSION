import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveBaseUrl, resolveInterval, isDisabled, buildPingUrl, createKeepAlive,
  DEFAULT_INTERVAL_MS, MIN_INTERVAL_MS, MAX_INTERVAL_MS
} from '../lib/keep-alive.js';

test('uses Render external URL, explicit URL wins', () => {
  assert.equal(resolveBaseUrl({ RENDER_EXTERNAL_URL: 'https://mias.onrender.com' }), 'https://mias.onrender.com');
  assert.equal(resolveBaseUrl({ KEEP_ALIVE_URL: 'https://x.com/', RENDER_EXTERNAL_URL: 'https://y.com' }), 'https://x.com');
  assert.equal(resolveBaseUrl({ RAILWAY_PUBLIC_DOMAIN: 'app.up.railway.app' }), 'https://app.up.railway.app');
  assert.equal(resolveBaseUrl({}), '');
});

test('interval defaults and clamps under Render sleep window', () => {
  assert.equal(resolveInterval({}), DEFAULT_INTERVAL_MS);
  assert.equal(resolveInterval({ KEEP_ALIVE_MS: '1000' }), MIN_INTERVAL_MS);
  assert.equal(resolveInterval({ KEEP_ALIVE_MS: String(60 * 60 * 1000) }), MAX_INTERVAL_MS);
  assert.ok(MAX_INTERVAL_MS < 15 * 60 * 1000);
});

test('can be turned off', () => {
  assert.equal(isDisabled({ KEEP_ALIVE: 'off' }), true);
  assert.equal(isDisabled({}), false);
  const ka = createKeepAlive({ env: { KEEP_ALIVE: 'off', RENDER_EXTERNAL_URL: 'https://a.com' }, log: () => {} });
  assert.equal(ka.start(), false);
});

test('stays off without a URL', () => {
  const ka = createKeepAlive({ env: {}, log: () => {} });
  assert.equal(ka.status().enabled, false);
  assert.equal(ka.start(), false);
});

test('pings the ping endpoint and records results', async () => {
  const calls = [];
  const ka = createKeepAlive({
    env: { RENDER_EXTERNAL_URL: 'https://mias.onrender.com' },
    fetchImpl: async (u) => { calls.push(u); return { ok: true, status: 200 }; },
    log: () => {}
  });
  assert.equal(buildPingUrl('https://mias.onrender.com'), 'https://mias.onrender.com/api/ping');
  assert.equal(await ka.ping(), 200);
  assert.deepEqual(calls, ['https://mias.onrender.com/api/ping']);
  assert.equal(ka.status().okCount, 1);
});

test('ping failures never throw', async () => {
  const ka = createKeepAlive({
    env: { RENDER_EXTERNAL_URL: 'https://mias.onrender.com' },
    fetchImpl: async () => { throw new Error('ECONNRESET'); },
    log: () => {}
  });
  assert.equal(await ka.ping(), null);
  assert.equal(ka.status().failCount, 1);
  assert.equal(ka.status().lastError, 'ECONNRESET');
});

test('start schedules on the interval and stop clears it', () => {
  let scheduled = null; let cleared = false;
  const ka = createKeepAlive({
    env: { RENDER_EXTERNAL_URL: 'https://mias.onrender.com', KEEP_ALIVE_MS: '600000' },
    fetchImpl: async () => ({ ok: true, status: 200 }),
    log: () => {},
    setIntervalImpl: (fn, ms) => { scheduled = ms; return { unref() {} }; },
    clearIntervalImpl: () => { cleared = true; }
  });
  assert.equal(ka.start(), true);
  assert.equal(scheduled, 600000);
  assert.equal(ka.status().running, true);
  ka.stop();
  assert.equal(cleared, true);
});
