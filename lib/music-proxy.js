// CORS-friendly audio proxy used by the music card for client-side caching.
//
// The timeout only covers connecting and receiving response headers. Once audio
// is streaming, a long track must not be cut off by a timer. If the upstream
// fails mid-stream, the error is handled here so it cannot crash the process,
// and the client connection is closed so it knows the audio is incomplete.
import { Readable, pipeline } from 'stream';

const UPSTREAM_TIMEOUT_MS = 30000;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export function createMusicProxy({ fetchImpl = fetch, timeoutMs = UPSTREAM_TIMEOUT_MS } = {}) {
  return async function musicProxy(req, res) {
    const audioUrl = req.query.url;
    if (!audioUrl || !/^https?:\/\//i.test(audioUrl)) {
      return res.status(400).json({ ok: false, error: 'Valid audio URL required' });
    }

    const controller = new AbortController();
    const connectTimer = setTimeout(() => controller.abort(), timeoutMs);
    let upstream;
    try {
      upstream = await fetchImpl(audioUrl, {
        headers: {
          'User-Agent': USER_AGENT,
          'Accept': 'audio/*,*/*;q=0.9',
          ...(req.headers.range ? { 'Range': req.headers.range } : {})
        },
        signal: controller.signal
      });
    } catch (err) {
      console.warn('[music-proxy] upstream request failed:', err.message);
      if (!res.headersSent) res.status(502).end();
      return;
    } finally {
      clearTimeout(connectTimer);
    }

    if (!upstream.ok && upstream.status !== 206) {
      return res.status(upstream.status).end();
    }

    res.status(upstream.status);
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'audio/mpeg');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
    const contentLength = upstream.headers.get('content-length');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    const contentRange = upstream.headers.get('content-range');
    if (contentRange) res.setHeader('Content-Range', contentRange);
    const acceptRanges = upstream.headers.get('accept-ranges');
    if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);

    if (!upstream.body) return res.end();

    const body = Readable.fromWeb(upstream.body);
    // Listener went away: stop pulling audio from upstream.
    res.on('close', () => body.destroy());
    pipeline(body, res, (err) => {
      if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
        console.warn('[music-proxy] stream ended early:', err.message);
      }
    });
  };
}
