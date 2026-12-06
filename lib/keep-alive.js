// Keep-alive: pings this site's own public URL on a timer so free hosts
// (Render sleeps after ~15 min without traffic) never put it to sleep.
//
// URL: KEEP_ALIVE_URL, else RENDER_EXTERNAL_URL (Render sets it automatically),
// else Railway/Koyeb/Heroku public URL vars. No URL found = keep-alive stays off.
// KEEP_ALIVE_MS sets the interval (default 10 min, min 1 min, max 14 min).
// KEEP_ALIVE=off turns it off.

export const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;
export const MIN_INTERVAL_MS = 60 * 1000;
export const MAX_INTERVAL_MS = 14 * 60 * 1000;
export const PING_PATH = '/api/ping';

export function resolveBaseUrl(env = process.env) {
  const candidates = [
    env.KEEP_ALIVE_URL,
    env.RENDER_EXTERNAL_URL,
    env.RAILWAY_PUBLIC_DOMAIN,
    env.RAILWAY_STATIC_URL,
    env.KOYEB_PUBLIC_DOMAIN,
    env.HEROKU_APP_NAME ? `${env.HEROKU_APP_NAME}.herokuapp.com` : ''
  ];
  for (const raw of candidates) {
    const v = String(raw || '').trim();
    if (!v) continue;
    const withProto = /^https?:\/\//i.test(v) ? v : `https://${v}`;
    try {
      const u = new URL(withProto);
      return u.origin + u.pathname.replace(/\/+$/, '');
    } catch {}
  }
  return '';
}

export function resolveInterval(env = process.env) {
  const n = Number(env.KEEP_ALIVE_MS);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_INTERVAL_MS;
  return Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, Math.floor(n)));
}

export function isDisabled(env = process.env) {
  return ['off', 'false', '0', 'no', 'disabled'].includes(String(env.KEEP_ALIVE || '').trim().toLowerCase());
}

export function buildPingUrl(base) {
  if (!base) return '';
  return base.replace(/\/+$/, '') + PING_PATH;
}

export function createKeepAlive({
  env = process.env,
  fetchImpl = globalThis.fetch,
  log = (...a) => console.log('[KEEP-ALIVE]', ...a),
  timeoutMs = 20000,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval
} = {}) {
  const base = resolveBaseUrl(env);
  const url = buildPingUrl(base);
  const intervalMs = resolveInterval(env);
  const enabled = !isDisabled(env) && Boolean(url) && typeof fetchImpl === 'function';
  const state = { enabled, url, intervalMs, lastPingAt: null, lastStatus: null, lastError: null, okCount: 0, failCount: 0 };
  let timer = null;

  async function ping() {
    if (!enabled) return null;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const t = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { 'User-Agent': 'MIAS-KeepAlive/1.0', 'Cache-Control': 'no-cache' },
        signal: ctrl?.signal
      });
      state.lastPingAt = new Date().toISOString();
      state.lastStatus = res.status;
      if (res.ok) { state.okCount++; state.lastError = null; }
      else { state.failCount++; state.lastError = `HTTP ${res.status}`; log(`ping returned HTTP ${res.status}`); }
      return res.status;
    } catch (err) {
      state.lastPingAt = new Date().toISOString();
      state.lastStatus = null;
      state.failCount++;
      state.lastError = err?.name === 'AbortError' ? 'timeout' : String(err?.message || err);
      log(`ping failed: ${state.lastError}`);
      return null;
    } finally {
      if (t) clearTimeout(t);
    }
  }

  function start() {
    if (!enabled) {
      log(isDisabled(env) ? 'off (KEEP_ALIVE=off)' : 'off (no public URL found; set KEEP_ALIVE_URL)');
      return false;
    }
    if (timer) return true;
    log(`pinging ${url} every ${Math.round(intervalMs / 60000)} min`);
    timer = setIntervalImpl(() => { ping(); }, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    setTimeout(() => { ping(); }, 30000).unref?.();
    return true;
  }

  function stop() {
    if (timer) { clearIntervalImpl(timer); timer = null; }
  }

  return { start, stop, ping, status: () => ({ ...state, running: Boolean(timer) }) };
}
