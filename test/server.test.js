import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = 4100 + Math.floor(Math.random() * 500);
const base = `http://127.0.0.1:${port}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mias-test-'));
let server;

async function waitUp() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`${base}/api/health`); if (r.ok) return; } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('server did not start');
}

before(async () => {
  server = spawn(process.execPath, ['index.js'], {
    cwd: root,
    env: { ...process.env, STALE_GUARD: 'off', RAILWAY_GIT_COMMIT_SHA: 'c0ffee1234567', PORT: String(port), SESSION_STORE_DIR: path.join(tmp, 'sessions'), AUTH_STORE_DIR: path.join(tmp, 'auth') },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.on('data', () => {});
  server.stderr.on('data', () => {});
  await waitUp();
});

after(() => {
  server?.kill('SIGTERM');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('health endpoint is reachable and reports status', async () => {
  const r = await fetch(`${base}/api/health`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.ok, true);
  assert.equal(body.status, 'operational');
});

test('home page serves the new page with security headers', async () => {
  const r = await fetch(`${base}/`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  const html = await r.text();
  assert.match(html, /id="music"/);
  assert.match(html, /id="panel-qr"/);
});

test('/pair and /qr routes both serve the page', async () => {
  for (const p of ['/pair', '/qr']) {
    const r = await fetch(`${base}${p}`);
    assert.equal(r.status, 200, p);
    assert.match(await r.text(), /MIAS LITE MDX/);
  }
});

test('legacy pair.html and qr.html redirect into the page', async () => {
  const pair = await (await fetch(`${base}/pair.html`)).text();
  const qr = await (await fetch(`${base}/qr.html`)).text();
  assert.match(pair, /mode=pair/);
  assert.match(qr, /mode=qr/);
});

test('pair request rejects invalid numbers without touching WhatsApp', async () => {
  for (const number of ['', '123', '1234567890123456789']) {
    const r = await fetch(`${base}/api/pair/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ number })
    });
    assert.equal(r.status, 400, `number ${number}`);
    const body = await r.json();
    assert.equal(body.ok, false);
  }
});

test('unknown pair and QR requests report expired instead of spinning', async () => {
  for (const kind of ['pair', 'qr']) {
    const r = await fetch(`${base}/api/${kind}/status/nope`);
    assert.equal(r.status, 404);
    const body = await r.json();
    assert.equal(body.expired, true);
  }
});

test('cancel endpoints are safe to call for unknown ids', async () => {
  const r = await fetch(`${base}/api/qr/does-not-exist`, { method: 'DELETE' });
  assert.equal(r.status, 200);
});

test('invalid session lookups return a clean 404', async () => {
  const r = await fetch(`${base}/session/MIAS_LITE_MDX~notarealsession`);
  assert.equal(r.status, 404);
  const body = await r.json();
  assert.equal(body.ok, false);
});

test('music manifest is served as JSON for multi-genre tracks', async () => {
  const r = await fetch(`${base}/music/tracks.json`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.ok(Array.isArray(body.tracks));
});

test('api responses are never cached', async () => {
  const r = await fetch(`${base}/api/health`);
  assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('panel starter zip download returns valid zip for session id', async () => {
  const r = await fetch(`${base}/api/panel/download?sessionId=MIAS_LITE_MDX~abc123test`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/zip');
  assert.match(r.headers.get('content-disposition'), /MIAS-LITE-MDX-panel\.zip/);
  const buf = Buffer.from(await r.arrayBuffer());
  assert.equal(buf.readUInt32LE(0), 0x04034b50);
});

test('panel starter zip download rejects request without session id', async () => {
  const r = await fetch(`${base}/api/panel/download`);
  assert.equal(r.status, 400);
  const body = await r.json();
  assert.equal(body.ok, false);
});

test('home page includes deployment platform choices', async () => {
  const r = await fetch(`${base}/`);
  const html = await r.text();
  assert.match(html, /data-platform="panel"/);
  assert.match(html, /data-platform="railway"/);
  assert.match(html, /data-platform="heroku"/);
  assert.match(html, /id="download-zip-btn"/);
  assert.match(html, /id="railway-deploy-btn"/);
  assert.match(html, /id="heroku-deploy-btn"/);
});

test('home page asks for DM or browser delivery first and sends the choice', async () => {
  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /id="delivery-section"/);
  assert.match(html, /data-delivery="dm"/);
  assert.match(html, /data-delivery="browser"/);
  assert.match(html, /id="platform-section" hidden/);
  assert.match(html, /class="tabs" role="tablist" aria-label="Link method" hidden/);
  assert.ok(html.indexOf('id="delivery-section"') < html.indexOf('id="platform-section"'));
  const js = await (await fetch(`${base}/app.js`)).text();
  assert.ok(js.includes("deliveryTarget: app.delivery"));
  assert.ok(js.includes('&deliveryTarget='));
  assert.ok(js.includes('function chooseDelivery'));
});

test('panel starter file download returns standalone index.js with embedded session id', async () => {
  const r = await fetch(`${base}/api/panel/file?sessionId=MIAS_LITE_MDX~filetest123`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /application\/javascript/);
  assert.match(r.headers.get('content-disposition'), /index\.js/);
  const text = await r.text();
  assert.ok(text.includes("const SESSION_ID = 'MIAS_LITE_MDX~filetest123';"));
  assert.ok(text.includes('MIAS LITE MDX — Panel & VPS Auto-Clone Starter'));
});

test('panel download format=file returns standalone index.js', async () => {
  const r = await fetch(`${base}/api/panel/download?sessionId=MIAS_LITE_MDX~formatfile&format=file`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /application\/javascript/);
  assert.match(r.headers.get('content-disposition'), /index\.js/);
  const text = await r.text();
  assert.ok(text.includes("const SESSION_ID = 'MIAS_LITE_MDX~formatfile';"));
});

test('music proxy rejects invalid or missing url with clean 400', async () => {
  const r = await fetch(`${base}/api/music/proxy?url=invalid`);
  assert.equal(r.status, 400);
  const body = await r.json();
  assert.equal(body.ok, false);
});

test('customized lyrics include word-by-word builder, vibrant color palettes, and fly-away animations', async () => {
  const cssRes = await fetch(`${base}/style.css`);
  assert.equal(cssRes.status, 200);
  const css = await cssRes.text();
  assert.ok(css.includes('.lyric-word'));
  assert.ok(css.includes('word-build-in'));
  for (const motion of ['scatter', 'split', 'spin', 'prune', 'float', 'drop', 'spiral', 'dissolve', 'wave', 'flip']) {
    assert.ok(css.includes(`exit-${motion}`), `missing ${motion} exit style`);
  }
  for (const entrance of ['rise', 'drop', 'zoom', 'scatter', 'split', 'spin', 'spiral', 'glitch', 'wave', 'bloom']) {
    assert.ok(css.includes(`enter-${entrance}`), `missing ${entrance} entrance style`);
  }
  assert.ok(css.includes('.has-gradient'));
  assert.ok(css.includes('--w-gradient'));
  assert.ok(css.includes('.round-loader-btn'));

  const jsRes = await fetch(`${base}/app.js`);
  assert.equal(jsRes.status, 200);
  const js = await jsRes.text();
  assert.ok(js.includes('LYRIC_PALETTES'));
  assert.ok(js.includes('--fly-x'));
  assert.ok(js.includes('--fly-y'));
  assert.ok(js.includes('lyricExitSequence % 100'));
  assert.ok(js.includes('lyricEnterSequence % 100'));
  assert.ok(js.includes('--in-x'));
  assert.ok(js.includes('--in-y'));
  assert.ok(js.includes('--w-gradient'));
  assert.ok(js.includes('--w-glow-2'));
  assert.ok(js.includes('advanceAfterTrackEnd'));
  assert.ok(js.includes("a.addEventListener('ended', advanceAfterTrackEnd)"));
  assert.ok(js.includes('unlockAndPlayAudio'));
});

test('music card includes working pause state, next button, scrubber, and dope stage atmosphere', async () => {
  const htmlRes = await fetch(`${base}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(html.includes('id="music-next"'), 'missing music-next button');
  assert.ok(html.includes('id="music-progress-wrapper"'), 'missing music-progress-wrapper');
  assert.ok(!html.includes('lyrics-stage-badge'), 'floating live stage badge should be removed');
  assert.ok(html.includes('id="music-curr-time"'), 'missing music-curr-time');
  assert.ok(html.includes('id="music-total-time"'), 'missing music-total-time');

  const cssRes = await fetch(`${base}/style.css`);
  assert.equal(cssRes.status, 200);
  const css = await cssRes.text();
  assert.ok(!css.includes('.lyrics-stage-badge'));
  assert.ok(css.includes('stage-halo'));
  assert.ok(css.includes('.music-progress-wrapper'));
  assert.ok(css.includes('.music-scrub-handle'));
  assert.ok(css.includes('.music-time-row'));
  assert.ok(css.includes('.music.is-paused .lyrics::before'));

  const jsRes = await fetch(`${base}/app.js`);
  assert.equal(jsRes.status, 200);
  const js = await jsRes.text();
  assert.ok(js.includes('userPaused'));
  assert.ok(js.includes('music-next'));
  assert.ok(js.includes('music-progress-wrapper'));
  assert.ok(js.includes('formatTime'));
  assert.ok(js.includes('--stage-glow'));
  assert.ok(js.includes('--stage-ambient'));
});

test('version endpoint reports the running commit and pages are revalidated', async () => {
  const r = await fetch(`${base}/api/version`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.ok, true);
  assert.equal(body.commit, 'c0ffee1234567');
  assert.equal(body.state, 'disabled');
  const page = await fetch(`${base}/app.js`);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
});
