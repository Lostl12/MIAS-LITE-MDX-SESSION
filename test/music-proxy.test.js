import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createMusicProxy } from '../lib/music-proxy.js';

// Starts a tiny express app with the proxy mounted, using a fake upstream fetch.
async function start(fetchImpl, opts = {}) {
  const app = express();
  app.get('/api/music/proxy', createMusicProxy({ fetchImpl, ...opts }));
  app.get('/ping', (_req, res) => res.send('pong'));
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise(r => server.close(r)) };
}

const audioUrl = encodeURIComponent('https://cdn.example/track.mp3');

test('rejects missing or non-http urls with 400', async () => {
  const s = await start(async () => { throw new Error('should not fetch'); });
  try {
    const r = await fetch(`${s.base}/api/music/proxy?url=invalid`);
    assert.equal(r.status, 400);
  } finally { await s.close(); }
});

test('streams the full audio with CORS and cache headers', async () => {
  const s = await start(async () => new Response('AUDIO-DATA', {
    status: 200, headers: { 'content-type': 'audio/mpeg' }
  }));
  try {
    const r = await fetch(`${s.base}/api/music/proxy?url=${audioUrl}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'audio/mpeg');
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    assert.equal(await r.text(), 'AUDIO-DATA');
  } finally { await s.close(); }
});

test('a timeout mid-stream does not crash the process and the client sees an incomplete response', async () => {
  const s = await start(async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('first-chunk'));
        setTimeout(() => controller.error(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 20);
      }
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  });
  try {
    let failed = false;
    try {
      const r = await fetch(`${s.base}/api/music/proxy?url=${audioUrl}`);
      await r.arrayBuffer();
    } catch { failed = true; }
    assert.equal(failed, true, 'client should see the broken transfer');
    // The server must still be alive and serving requests afterwards.
    const ping = await fetch(`${s.base}/ping`);
    assert.equal(await ping.text(), 'pong');
  } finally { await s.close(); }
});

test('a long stream is not cut off by the connect timeout', async () => {
  const s = await start(async () => {
    const body = new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('part1-'));
        await new Promise(r => setTimeout(r, 150));
        controller.enqueue(new TextEncoder().encode('part2'));
        controller.close();
      }
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  }, { timeoutMs: 50 });
  try {
    const r = await fetch(`${s.base}/api/music/proxy?url=${audioUrl}`);
    assert.equal(await r.text(), 'part1-part2');
  } finally { await s.close(); }
});

test('upstream connect timeout returns 502 cleanly', async () => {
  const s = await start(async () => { throw new DOMException('timed out', 'TimeoutError'); });
  try {
    const r = await fetch(`${s.base}/api/music/proxy?url=${audioUrl}`);
    assert.equal(r.status, 502);
  } finally { await s.close(); }
});

test('client disconnect cancels the upstream stream', async () => {
  let cancelled = false;
  const s = await start(async () => {
    const body = new ReadableStream({
      pull(controller) {
        return new Promise(r => setTimeout(() => {
          if (!cancelled) controller.enqueue(new TextEncoder().encode('x'.repeat(1024)));
          r();
        }, 10));
      },
      cancel() { cancelled = true; }
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  });
  try {
    const ac = new AbortController();
    const r = await fetch(`${s.base}/api/music/proxy?url=${audioUrl}`, { signal: ac.signal });
    const reader = r.body.getReader();
    await reader.read();
    ac.abort();
    for (let i = 0; i < 50 && !cancelled; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(cancelled, true, 'upstream should be cancelled when the listener leaves');
  } finally { await s.close(); }
});
