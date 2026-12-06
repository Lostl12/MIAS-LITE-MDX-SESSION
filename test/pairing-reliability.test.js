import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const server = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const client = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

test('leaving the page never cancels a pairing code (users switch to WhatsApp to type it)', () => {
  const pagehide = client.slice(client.indexOf("addEventListener('pagehide'"));
  const body = pagehide.slice(0, pagehide.indexOf('});'));
  assert.doesNotMatch(body, /cancelRequest\('pair'/);
});

test('the pairing code request is never auto-retried by the browser', () => {
  const block = client.slice(client.indexOf("request('/api/pair/request'"));
  assert.match(block.slice(0, 600), /retries:\s*0/);
});

test('an unfinished pairing is resumed after a reload', () => {
  assert.match(client, /sessionStorage\.setItem\(PAIR_STORE_KEY/);
  assert.match(client, /resumePair\(\);/);
});

test('the code is only requested once WhatsApp has sent link refs (no time shortcut)', () => {
  const wait = server.slice(server.indexOf('async function waitForSocket'), server.indexOf('async function requestPairingCodeWithRetry'));
  assert.match(wait, /wsOpen && t\.pairingReady/);
  assert.doesNotMatch(wait, /2500/);
});

test('pair sockets keep their link ref for the whole attempt', () => {
  assert.match(server, /qrTimeout: PAIR_DEADLINE_MS/);
});

test('a reconnected socket re-registers the same code', () => {
  assert.match(server, /requestPairingCode\(t\.number, t\.rawCode\)/);
});

test('only one socket per tracker and one pairing per number', () => {
  assert.match(server, /gen !== t\.socketGen/);
  assert.match(server, /other\.number === cleanNumber/);
});

test('a cancel cannot kill a link the phone already approved', () => {
  assert.match(server, /if \(!force && t\.registeredAt\)/);
});

test('Android fingerprint is unchanged', () => {
  assert.match(server, /pairingBrowser\(B\.Browsers\)/);
});
