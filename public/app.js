function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

// MIAS LITE MDX — session page controller (weak-network aware)
import { parseLrc, activeLineIndex, playableTracks, createShuffler, spreadPlainLyrics } from './js/music-core.js';
import { MusicCacheManager, getConnectionInfo, preloadCoverImage } from './js/music-cache.js';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ── Network helpers ───────────────────────────────────────────
class NetError extends Error {}

function backoff(attempt) {
  return Math.min(8000, 800 * 2 ** attempt) + Math.floor(Math.random() * 250);
}

function waitForOnline(maxMs = 30000) {
  if (navigator.onLine) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { window.removeEventListener('online', done); clearTimeout(timer); resolve(); };
    const timer = setTimeout(done, maxMs);
    window.addEventListener('online', done);
  });
}

/**
 * fetch with timeout, retries (network errors, 5xx, 429), backoff and a "slow" callback.
 * options: { retries, timeoutMs, retryOn5xx, as: 'json'|'text', onSlow }
 */
async function request(url, init = {}, { retries = 2, timeoutMs = 12000, retryOn5xx = true, as = 'json', onSlow } = {}) {
  for (let attempt = 0; ; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const slow = onSlow ? setTimeout(onSlow, 4000) : null;
    try {
      if (!navigator.onLine) throw new NetError('offline');
      const res = await fetch(url, { cache: 'no-store', ...init, signal: ctrl.signal });
      clearTimeout(timer);
      clearTimeout(slow);

      const retryable = res.status === 429 || (retryOn5xx && res.status >= 500);
      if (retryable && attempt < retries) {
        await sleep(backoff(attempt));
        continue;
      }

      let data = null;
      try { data = as === 'text' ? await res.text() : await res.json(); } catch {}
      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      clearTimeout(timer);
      clearTimeout(slow);
      const transient = err.name === 'AbortError' || err instanceof NetError || err instanceof TypeError;
      if (transient && attempt < retries) {
        await waitForOnline();
        await sleep(backoff(attempt));
        continue;
      }
      if (transient) throw new NetError('Network is weak or offline. Check your connection and try again.');
      throw err;
    }
  }
}

// ── Toast & banners ───────────────────────────────────────────
let toastTimer = null;
function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

function banner(message) {
  const el = $('net-banner');
  if (!message) { el.classList.remove('show'); setTimeout(() => { if (!el.classList.contains('show')) el.hidden = true; }, 400); return; }
  el.textContent = message;
  el.hidden = false;
  requestAnimationFrame(() => el.classList.add('show'));
}

window.addEventListener('offline', () => banner('You are offline. We will continue when the connection is back.'));
window.addEventListener('online', () => { banner(''); toast('Back online'); });

// ── Copy ──────────────────────────────────────────────────────
async function copyText(text, message) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast(message); } catch { toast('Copy failed. Select the text manually.'); }
    ta.remove();
  }
}

// ── Views & state ─────────────────────────────────────────────
const CODE_TTL = 120;
const POLL_BASE = 1800;

const app = {
  mode: 'pair',
  selectedPlatform: 'panel',
  delivery: null,   // 'dm' | 'browser', chosen on the first screen
  linked: null,     // last linked status payload
  showHere: false,  // user asked to see a DM session on this page too
  pair: { requestId: null, timer: null, deadline: 0 },
  qr: { requestId: null, lastImage: null },
  poll: null,       // { kind, id, timeout, fails }
  busy: false
};

function setTabs(mode) {
  const pairTab = $('tab-pair');
  const qrTab = $('tab-qr');
  pairTab.classList.toggle('active', mode === 'pair');
  qrTab.classList.toggle('active', mode === 'qr');
  pairTab.setAttribute('aria-selected', String(mode === 'pair'));
  qrTab.setAttribute('aria-selected', String(mode === 'qr'));
  $('card').querySelector('.tabs').classList.toggle('qr', mode === 'qr');
  const ready = Boolean(app.delivery) && $('success').hidden;
  $('panel-pair').hidden = !ready || mode !== 'pair';
  $('panel-qr').hidden = !ready || mode !== 'qr';
}

// Step 1 (delivery choice) and step 2 (platform + link) are never shown together.
function showSetup() {
  const chosen = Boolean(app.delivery);
  $('delivery-section').hidden = chosen;
  $('delivery-chip').hidden = !chosen;
  $('platform-section').hidden = !chosen;
  $('card').querySelector('.tabs').hidden = !chosen;
  document.querySelectorAll('.delivery-card').forEach(btn => {
    const on = btn.dataset.delivery === app.delivery;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-checked', String(on));
  });
  $('delivery-chip-label').textContent = app.delivery === 'browser' ? 'Browser page' : 'WhatsApp DM';
  setTabs(app.mode);
}

function chooseDelivery(target) {
  if (target !== 'dm' && target !== 'browser') return;
  app.delivery = target;
  showSetup();
  if (app.mode === 'qr' && !app.qr.requestId) startQr();
}

function changeDelivery() {
  stopPolling();
  cancelRequest('qr', app.qr.requestId);
  app.qr.requestId = null;
  resetPair();
  app.delivery = null;
  showSetup();
}

function showSuccessView(show) {
  $('success').hidden = !show;
  const chosen = Boolean(app.delivery);
  $('panel-pair').hidden = show || !chosen || app.mode !== 'pair';
  $('panel-qr').hidden = show || !chosen || app.mode !== 'qr';
  $('card').querySelector('.tabs').hidden = show || !chosen;
  $('platform-section').hidden = show || !chosen;
  $('delivery-chip').hidden = show || !chosen;
  $('delivery-section').hidden = show || chosen;
}

function switchPlatform(plat) {
  app.selectedPlatform = plat;
  document.querySelectorAll('.platform-card').forEach(btn => {
    const isTarget = btn.dataset.platform === plat;
    btn.classList.toggle('active', isTarget);
    btn.setAttribute('aria-checked', String(isTarget));
  });
  setSuccessPlatformPane(plat);
}

function setSuccessPlatformPane(plat) {
  document.querySelectorAll('.plat-tab').forEach(tab => {
    tab.classList.toggle('active', tab.dataset.plat === plat);
  });
  const panePanel = $('pane-panel');
  const paneRailway = $('pane-railway');
  const paneHeroku = $('pane-heroku');
  if (panePanel) panePanel.hidden = plat !== 'panel';
  if (paneRailway) paneRailway.hidden = plat !== 'railway';
  if (paneHeroku) paneHeroku.hidden = plat !== 'heroku';
}

function triggerDownload(url, filename = 'index.js') {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 800);
}

function stopPolling() {
  if (app.poll?.timeout) clearTimeout(app.poll.timeout);
  app.poll = null;
}

function startPolling(kind, id) {
  stopPolling();
  app.poll = { kind, id, timeout: null, fails: 0 };
  schedulePoll(0);
}

function schedulePoll(ms) {
  if (!app.poll) return;
  clearTimeout(app.poll.timeout);
  app.poll.timeout = setTimeout(pollTick, ms);
}

async function pollTick() {
  const p = app.poll;
  if (!p) return;

  if (!navigator.onLine) { schedulePoll(1500); return; }

  try {
    const res = await request(`/api/${p.kind}/status/${p.id}`, {}, { retries: 0, timeoutMs: 8000 });
    if (app.poll !== p) return;

    if (res.status === 404) {
      expireCurrent(res.data?.error || 'This expired. Start again.');
      return;
    }

    p.fails = 0;
    banner('');
    handleStatus(p.kind, res.data || {});
    if (app.poll === p) schedulePoll(POLL_BASE);
  } catch {
    if (app.poll !== p) return;
    p.fails++;
    const wait = Math.min(8000, POLL_BASE * 2 ** Math.min(p.fails, 3));
    if (p.fails >= 2) banner('Weak connection. Still trying…');
    schedulePoll(wait);
  }
}

function handleStatus(kind, data) {
  if (data.linked) return onLinked(data);
  if (app.linked) return;
  if (data.failed) return onFailed(data.error);

  if (kind === 'pair') {
    if (data.code) setCode(data.code);
    $('pair-status').textContent = data.status === 'linking' ? 'Linking…' : 'Waiting for link…';
    $('pair-status').classList.toggle('strong', data.status === 'linking');
  } else {
    if (data.qr && data.qr !== app.qr.lastImage) setQrImage(data.qr);
    $('qr-status').textContent = data.status === 'linking' ? 'Linking…' : 'Waiting for scan…';
    $('qr-status').classList.toggle('strong', data.status === 'linking');
  }
}

// ── Pairing code ──────────────────────────────────────────────
function normalizeNumber(raw) {
  return String(raw || '').replace(/[^0-9]/g, '');
}

function setCode(code) {
  $('code-value').textContent = code;
}

// The active pairing survives a reload or the browser being closed while the user
// is in WhatsApp typing the code, so the page can pick it up again afterwards.
const PAIR_STORE_KEY = 'mias.activePair';

function savePairState(state) {
  try { sessionStorage.setItem(PAIR_STORE_KEY, JSON.stringify(state)); } catch {}
}

function loadPairState() {
  try {
    const s = JSON.parse(sessionStorage.getItem(PAIR_STORE_KEY) || 'null');
    if (s && s.requestId && s.code && Number(s.expiresAt) > Date.now()) return s;
  } catch {}
  clearPairState();
  return null;
}

function clearPairState() {
  try { sessionStorage.removeItem(PAIR_STORE_KEY); } catch {}
}

function startCodeTimer(expiresAt) {
  clearInterval(app.pair.timer);
  const serverDeadline = Number(expiresAt);
  app.pair.deadline = Number.isFinite(serverDeadline) && serverDeadline > Date.now()
    ? serverDeadline
    : Date.now() + CODE_TTL * 1000;
  const total = Math.max(1, (app.pair.deadline - Date.now()) / 1000);
  const tick = () => {
    const left = Math.max(0, Math.ceil((app.pair.deadline - Date.now()) / 1000));
    $('code-timer').style.width = `${Math.min(100, (left / total) * 100)}%`;
    if (left <= 0) {
      clearInterval(app.pair.timer);
      $('pair-status').textContent = 'This code expired. Get a new one.';
    }
  };
  tick();
  app.pair.timer = setInterval(tick, 1000);
}

function setPairBusy(busy, label = 'Get code') {
  const btn = $('pair-btn');
  btn.disabled = busy;
  btn.querySelector('.btn-label').textContent = label;
  btn.querySelector('.spinner').hidden = !busy;
}

async function requestPairCode(e) {
  e?.preventDefault();
  if (app.busy) return;

  const input = $('phone');
  const number = normalizeNumber(input.value);
  if (number.length < 9 || number.length > 15) {
    input.classList.add('invalid');
    setTimeout(() => input.classList.remove('invalid'), 500);
    toast('Enter the number with country code, for example 2348012345678');
    input.focus();
    return;
  }

  app.busy = true;
  setPairBusy(true, 'Connecting…');
  try {
    const res = await request('/api/pair/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ number, platform: app.selectedPlatform, deliveryTarget: app.delivery || 'browser' })
    }, {
      // Never auto-retry: a second request for the same number makes WhatsApp
      // reject the first code. The server answers within about a minute.
      retries: 0,
      timeoutMs: 75000,
      retryOn5xx: false,
      onSlow: () => setPairBusy(true, 'Still connecting…')
    });

    const errorMsg = res.data?.error
      || (res.status === 504 ? 'Request timed out. Please try again.' : '')
      || (res.status === 502 || res.status === 503 ? 'Server connection busy. Please try again in a moment.' : '')
      || 'Could not create a code. Try again.';
    if (!res.ok || !res.data?.ok) throw new Error(errorMsg);

    app.pair.requestId = res.data.requestId;
    savePairState({
      requestId: res.data.requestId,
      code: res.data.code,
      expiresAt: res.data.expiresAt,
      delivery: app.delivery || 'browser',
      platform: app.selectedPlatform
    });
    showPairCode(res.data.code, res.data.expiresAt);
    startPolling('pair', res.data.requestId);
  } catch (err) {
    toast(err.message || 'Something went wrong. Try again.');
  } finally {
    app.busy = false;
    setPairBusy(false);
  }
}

function showPairCode(code, expiresAt) {
  setCode(code);
  $('pair-status').textContent = 'Waiting for link…';
  $('pair-status').classList.remove('strong');
  $('code-view').hidden = false;
  $('pair-form').hidden = true;
  startCodeTimer(expiresAt);
}

// Picks an unfinished pairing back up after a reload or a return from WhatsApp.
function resumePair() {
  const saved = loadPairState();
  if (!saved) return false;
  app.mode = 'pair';
  app.delivery = saved.delivery === 'dm' ? 'dm' : 'browser';
  if (saved.platform) switchPlatform(saved.platform);
  showSetup();
  app.pair.requestId = saved.requestId;
  showPairCode(saved.code, saved.expiresAt);
  startPolling('pair', saved.requestId);
  return true;
}

function resetPair() {
  clearPairState();
  clearInterval(app.pair.timer);
  cancelRequest('pair', app.pair.requestId);
  app.pair.requestId = null;
  $('code-view').hidden = true;
  $('pair-form').hidden = false;
  setPairBusy(false);
}

// ── QR ───────────────────────────────────────────────────────
function setQrImage(src) {
  app.qr.lastImage = src;
  const img = $('qr-img');
  img.src = src;
  img.hidden = false;
  $('qr-loading').hidden = true;
  $('qr-refresh').hidden = true;
}

async function startQr() {
  if (!app.delivery) return;
  stopPolling();
  cancelRequest('qr', app.qr.requestId);
  app.qr.requestId = null;
  app.qr.lastImage = null;
  $('qr-img').hidden = true;
  $('qr-loading').hidden = false;
  $('qr-refresh').hidden = true;
  $('qr-status').textContent = 'Preparing QR…';
  $('qr-status').classList.remove('strong');

  try {
    const qs = `platform=${encodeURIComponent(app.selectedPlatform)}&deliveryTarget=${encodeURIComponent(app.delivery || 'browser')}`;
    const res = await request(`/api/qr/request?${qs}`, {}, {
      retries: 2,
      timeoutMs: 35000,
      onSlow: () => { $('qr-status').textContent = 'Slow connection, still preparing…'; }
    });
    if (app.mode !== 'qr') return;
    if (!res.ok || !res.data?.ok) throw new Error(res.data?.error || 'Could not create a QR code.');

    app.qr.requestId = res.data.requestId;
    setQrImage(res.data.qr);
    $('qr-status').textContent = 'Waiting for scan…';
    startPolling('qr', res.data.requestId);
  } catch (err) {
    if (app.mode !== 'qr') return;
    $('qr-loading').hidden = true;
    $('qr-status').textContent = err.message || 'Could not create a QR code.';
    $('qr-refresh').hidden = false;
  }
}

// ── Cancel helpers (keepalive so they survive page leaves) ───────
function cancelRequest(kind, requestId) {
  if (!requestId) return;
  fetch(`/api/${kind}/${requestId}`, { method: 'DELETE', keepalive: true }).catch(() => {});
}

function switchMode(mode) {
  if (mode === app.mode) return;
  app.mode = mode;
  setTabs(mode);
  stopPolling();

  if (mode === 'pair') {
    cancelRequest('qr', app.qr.requestId);
    app.qr.requestId = null;
    if (app.pair.requestId) startPolling('pair', app.pair.requestId);
  } else {
    cancelRequest('pair', app.pair.requestId);
    clearPairState();
    app.pair.requestId = null;
    clearInterval(app.pair.timer);
    $('code-view').hidden = true;
    $('pair-form').hidden = false;
    setPairBusy(false);
    startQr();
  }
}

// ── Outcomes ──────────────────────────────────────────────────
const DM_WAIT_MS = 90 * 1000;

function onLinked(data) {
  const first = !app.linked;
  app.linked = data;

  if (first) {
    clearPairState();
    clearInterval(app.pair.timer);
    app.pair.requestId = null;
    app.qr.requestId = null;
    app.linkedAt = Date.now();

    const session = data.sessionId || data.selfContainedSessionId || data.shortSessionId || '';
    $('session-id').textContent = session;
    $('session-id').dataset.value = session;

    const activePlat = data.platform || app.selectedPlatform || 'panel';
    setSuccessPlatformPane(activePlat);

    const fileUrl = data.panelZipUrl || `/api/panel/download?sessionId=${encodeURIComponent(session)}`;
    app.fileUrl = fileUrl;
    const dlBtn = $('download-zip-btn');
    if (dlBtn) dlBtn.onclick = () => triggerDownload(fileUrl, 'MIAS-LITE-MDX-panel.zip');

    const rwBtn = $('railway-deploy-btn');
    if (rwBtn) rwBtn.href = data.railwayDeployUrl || 'https://railway.com/new';
    const hkBtn = $('heroku-deploy-btn');
    if (hkBtn) hkBtn.href = data.herokuDeployUrl || 'https://dashboard.heroku.com/new?template=https://github.com/precious125588/MIAS-LITE-MDX';

    // Browser delivery: hand the panel file over right away.
    if ((data.deliveryTarget || app.delivery) === 'browser' && activePlat === 'panel') {
      setTimeout(() => triggerDownload(fileUrl, 'MIAS-LITE-MDX-panel.zip'), 400);
    }
    showSuccessView(true);
    toast('Session ready');
  }

  renderDelivery(data);

  const waitingForDm = (data.deliveryTarget === 'dm') && data.dmStatus === 'pending'
    && Date.now() - (app.linkedAt || 0) < DM_WAIT_MS;
  if (!waitingForDm) stopPolling();
}

function renderDelivery(data) {
  const target = data.deliveryTarget || app.delivery || 'browser';
  const plat = data.platform || app.selectedPlatform || 'panel';
  const dmResult = $('dm-result');
  const browserResult = $('browser-result');
  const status = $('dm-status');

  if (target !== 'dm') {
    dmResult.hidden = true;
    browserResult.hidden = false;
    status.textContent = plat === 'panel'
      ? 'Session ready. Your panel zip is downloading, or tap Download panel zip.'
      : 'Session ready. Copy SESSION_ID and deploy below.';
    return;
  }

  dmResult.hidden = false;
  status.textContent = '';
  const timedOut = data.dmStatus === 'pending' && Date.now() - (app.linkedAt || 0) >= DM_WAIT_MS;
  const failed = data.dmStatus === 'failed' || timedOut;
  const what = plat === 'panel' ? 'your panel zip' : 'your session ID and deploy steps';

  if (data.dmStatus === 'sent') {
    $('dm-result-icon').textContent = '✅';
    $('dm-result-title').textContent = 'Sent to your WhatsApp DM';
    $('dm-result-sub').textContent = `Open WhatsApp and check the chat with yourself for ${what}.`;
  } else if (failed) {
    $('dm-result-icon').textContent = '⚠️';
    $('dm-result-title').textContent = "Couldn't send to your WhatsApp DM";
    $('dm-result-sub').textContent = 'No problem, your session is below. Copy it or download it here.';
  } else {
    $('dm-result-icon').textContent = '💬';
    $('dm-result-title').textContent = 'Sending to your WhatsApp DM…';
    $('dm-result-sub').textContent = `We're sending ${what} to the chat with yourself.`;
  }
  $('show-in-browser').hidden = failed || app.showHere;
  browserResult.hidden = !(failed || app.showHere);
}

function onFailed(message) {
  stopPolling();
  toast(message || 'Pairing stopped. Start again.');
  if (app.mode === 'pair') resetPair();
  else {
    $('qr-status').textContent = message || 'Pairing stopped.';
    $('qr-refresh').hidden = false;
    $('qr-loading').hidden = true;
  }
}

function expireCurrent(message) {
  stopPolling();
  if (app.mode === 'pair') {
    clearPairState();
    $('pair-status').textContent = message;
    clearInterval(app.pair.timer);
    app.pair.requestId = null;
  } else {
    $('qr-status').textContent = message;
    $('qr-refresh').hidden = false;
    app.qr.requestId = null;
  }
}

function startAgain() {
  stopPolling();
  app.linked = null;
  app.showHere = false;
  showSuccessView(false);
  if (app.mode === 'pair') {
    resetPair();
  } else {
    startQr();
  }
  setTabs(app.mode);
}

// ── Music ─────────────────────────────────────────────────────
// Multi-genre songs come from /api/music/next with synced lyrics from music APIs.
// public/music/tracks.json is only a local fallback when that service is down.
const musicCache = new MusicCacheManager();

const music = {
  audio: $('music-audio'),
  section: $('music'),
  localShuffler: null,
  current: null,
  lyrics: [],
  plainText: '',
  offset: 0,
  renderedIndex: -2,
  stallTimer: null,
  retryTimer: null,
  rafId: null,
  gestureArmed: false,
  userPaused: false,
  autoMuted: false,
  loading: false,
  prefetch: null,
  recent: [],
  cache: musicCache,
  isFetchingMore: false,
  trackVersion: 0,
  advancedVersion: -1
};

const MUSIC_RECENT_LIMIT = 5;

const savedVolume = Number(localStorage.getItem('mias.volume'));
music.audio.volume = Number.isFinite(savedVolume) && savedVolume > 0 ? savedVolume : 0.85;
music.audio.muted = false; // Always unmuted by default so music plays immediately with sound

function setMutedUI() {
  music.section.classList.toggle('is-muted', music.audio.muted);
  $('music-mute').setAttribute('aria-pressed', String(music.audio.muted));
}

function setPausedUI() {
  const isPaused = music.audio.paused || music.userPaused;
  music.section.classList.toggle('is-paused', isPaused);
  $('music-toggle').setAttribute('aria-label', isPaused ? 'Play' : 'Pause');
}

let lyricEnterSequence = 0;
let lyricExitSequence = 0;

const LYRIC_PALETTES = [
  {
    name: 'aurora',
    colors: ['#c084fc', '#38bdf8', '#34d399', '#818cf8', '#22d3ee'],
    glow: 'rgba(192, 132, 252, 0.55)',
    glowSecondary: 'rgba(56, 189, 248, 0.45)'
  },
  {
    name: 'sunset',
    colors: ['#fb7185', '#f97316', '#fde047', '#f43f5e', '#fbbf24'],
    glow: 'rgba(251, 113, 133, 0.55)',
    glowSecondary: 'rgba(249, 115, 22, 0.45)'
  },
  {
    name: 'cyber',
    colors: ['#f43f5e', '#d946ef', '#a855f7', '#06b6d4', '#ec4899'],
    glow: 'rgba(217, 70, 239, 0.55)',
    glowSecondary: 'rgba(6, 182, 212, 0.45)'
  },
  {
    name: 'emerald',
    colors: ['#2dd4bf', '#10b981', '#34d399', '#38bdf8', '#4ade80'],
    glow: 'rgba(45, 212, 191, 0.55)',
    glowSecondary: 'rgba(52, 211, 153, 0.45)'
  },
  {
    name: 'diamond',
    colors: ['#ffffff', '#f1f5f9', '#e2e8f0', '#93c5fd', '#c4b5fd'],
    glow: 'rgba(255, 255, 255, 0.65)',
    glowSecondary: 'rgba(147, 197, 253, 0.5)'
  },
  {
    name: 'solar',
    colors: ['#fbbf24', '#f59e0b', '#fb7185', '#f472b6', '#fde047'],
    glow: 'rgba(245, 158, 11, 0.55)',
    glowSecondary: 'rgba(251, 113, 133, 0.45)'
  },
  {
    name: 'prismatic',
    colors: ['#ff4d4d', '#ff944d', '#ffd11a', '#34d399', '#00e5ff', '#a855f7', '#ff00aa'],
    glow: 'rgba(0, 229, 255, 0.6)',
    glowSecondary: 'rgba(255, 0, 170, 0.5)'
  },
  {
    name: 'neon-mix',
    colors: ['#e056fd', '#38bdf8', '#22c55e', '#facc15', '#f43f5e', '#a855f7'],
    glow: 'rgba(224, 86, 253, 0.6)',
    glowSecondary: 'rgba(56, 189, 248, 0.5)'
  },
  {
    name: 'iridescent',
    colors: ['#a8ff78', '#78ffd6', '#fdcbf1', '#e0e7ff', '#a1c4fd', '#fbcfe8'],
    glow: 'rgba(120, 255, 214, 0.6)',
    glowSecondary: 'rgba(253, 203, 241, 0.5)'
  },
  {
    name: 'cosmic',
    colors: ['#ec4899', '#8b5cf6', '#3b82f6', '#06b6d4', '#f59e0b', '#d946ef'],
    glow: 'rgba(139, 92, 246, 0.6)',
    glowSecondary: 'rgba(236, 72, 153, 0.5)'
  },
  {
    name: 'fire-ice',
    colors: ['#38bdf8', '#fb923c', '#67e8f9', '#f43f5e', '#22d3ee', '#f97316'],
    glow: 'rgba(56, 189, 248, 0.6)',
    glowSecondary: 'rgba(249, 115, 22, 0.55)'
  },
  {
    name: 'synthwave',
    colors: ['#ff2a85', '#00f0ff', '#ffe600', '#bd00ff', '#ff80bf', '#06b6d4'],
    glow: 'rgba(255, 42, 133, 0.6)',
    glowSecondary: 'rgba(0, 240, 255, 0.5)'
  },
  {
    name: 'amethyst',
    colors: ['#c084fc', '#f472b6', '#fb7185', '#e879f9', '#fbcfe8', '#818cf8'],
    glow: 'rgba(192, 132, 252, 0.6)',
    glowSecondary: 'rgba(244, 114, 182, 0.5)'
  },
  {
    name: 'toxic-matrix',
    colors: ['#00ff88', '#00ffff', '#76ff03', '#38bdf8', '#a7ffeb', '#4ade80'],
    glow: 'rgba(0, 255, 136, 0.6)',
    glowSecondary: 'rgba(0, 255, 255, 0.5)'
  },
  {
    name: 'candy-pop',
    colors: ['#ff6b81', '#ffbe76', '#70a1ff', '#7bed9f', '#eccc68', '#d946ef'],
    glow: 'rgba(255, 107, 129, 0.6)',
    glowSecondary: 'rgba(112, 161, 255, 0.5)'
  },
  {
    name: 'velvet-gold',
    colors: ['#ffd700', '#ff6b6b', '#feca57', '#ff9ff3', '#f59e0b', '#fb7185'],
    glow: 'rgba(255, 215, 0, 0.6)',
    glowSecondary: 'rgba(255, 107, 107, 0.5)'
  }
];

function showLyricLine(text, duration = 3.5, lineIndex = 0) {
  const host = $('lyrics');
  if (!host) return;

  const old = host.querySelector('.lyric.current');
  if (old) {
    old.classList.remove('current');

    // 10 distinct exit choreographies x 10 motion variations = 100 presets.
    // Cycling by lyric line keeps the effects synchronized and repeatable.
    const exitFamilies = [
      'scatter', 'split', 'spin', 'prune', 'float',
      'drop', 'spiral', 'dissolve', 'wave', 'flip'
    ];
    const preset = lyricExitSequence % 100;
    lyricExitSequence = (lyricExitSequence + 1) % 100;
    const family = exitFamilies[preset % exitFamilies.length];
    const variation = Math.floor(preset / exitFamilies.length);
    old.classList.add('leaving', `exit-${family}`);
    old.style.setProperty('--exit-duration', `${0.62 + (variation % 5) * 0.09}s`);

    const oldWords = old.querySelectorAll('.lyric-word');
    oldWords.forEach((span, i) => {
      const count = Math.max(1, oldWords.length - 1);
      const centered = (i / count) * 2 - 1;
      const side = i % 2 === 0 ? -1 : 1;
      // A stable per-word seed gives each preset a distinct, reproducible shape.
      const seed = (preset * 31 + i * 17 + variation * 13) % 101;
      const jitter = (seed / 100 - 0.5);
      const dirX = centered * (35 + variation * 5) + jitter * 95;
      const dirY = -(25 + ((seed * 7) % 90));
      const rot = jitter * (100 + variation * 18);
      const delay = ((i * (0.018 + (variation % 4) * 0.012)) + ((i % 2) * 0.035)).toFixed(3);
      span.style.setProperty('--fly-x', `${dirX.toFixed(1)}px`);
      span.style.setProperty('--fly-y', `${dirY.toFixed(1)}px`);
      span.style.setProperty('--fly-r', `${rot.toFixed(1)}deg`);
      span.style.setProperty('--fly-s', (0.18 + ((seed % 70) / 100)).toFixed(2));
      span.style.setProperty('--split-x', `${(side * (90 + variation * 12 + i * 5)).toFixed(1)}px`);
      span.style.setProperty('--spin-x', `${(180 + seed * 4) * side}deg`);
      span.style.setProperty('--spin-y', `${(360 + variation * 35) * -side}deg`);
      span.style.setProperty('--prune-rotate', `${(side * (18 + variation * 4 + seed % 35)).toFixed(1)}deg`);
      span.style.setProperty('--spiral-x', `${(side * (45 + variation * 9 + i * 4)).toFixed(1)}px`);
      span.style.setProperty('--wave-y', `${(i % 2 ? 1 : -1) * (45 + variation * 8)}px`);
      span.style.setProperty('--fly-delay', `${delay}s`);
    });

    setTimeout(() => {
      if (old.parentNode) old.remove();
    }, 1500);
  }

  if (!text || !text.trim()) return;

  const words = text.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return;

  const palette = LYRIC_PALETTES[Math.abs(lineIndex) % LYRIC_PALETTES.length];
  host.style.setProperty('--stage-glow', palette.glow);
  host.style.setProperty('--stage-accent', palette.colors[0]);
  if (music.section) {
    music.section.style.setProperty('--stage-ambient', palette.glow);
  }
  const totalWords = words.length;
  const lineDur = Math.max(1.2, duration);

  // Calculate synchronized word reveal timing:
  // Words build from word to word across the first 50-65% of the line duration
  const buildSpan = Math.min(3.0, lineDur * 0.6);
  const wordStep = Math.min(0.24, Math.max(0.045, buildSpan / totalWords));

  // 10 distinct entrance choreographies x 10 motion variations = 100 entrance presets.
  const enterFamilies = [
    'rise', 'drop', 'zoom', 'scatter', 'split',
    'spin', 'spiral', 'glitch', 'wave', 'bloom'
  ];
  const inPreset = lyricEnterSequence % 100;
  lyricEnterSequence = (lyricEnterSequence + 1) % 100;
  const enterFamily = enterFamilies[inPreset % enterFamilies.length];
  const enterVariation = Math.floor(inPreset / enterFamilies.length);

  const el = document.createElement('p');
  el.className = `lyric current enter-${enterFamily} lyric-${palette.name}`;
  el.dataset.lineIndex = String(lineIndex);
  el.dataset.enterPreset = String(inPreset);
  el.style.setProperty('--enter-duration', `${0.5 + (enterVariation % 5) * 0.05}s`);

  words.forEach((word, i) => {
    const span = document.createElement('span');
    span.className = 'lyric-word has-gradient';
    span.textContent = word + (i < totalWords - 1 ? ' ' : '');

    const delay = (i * wordStep).toFixed(3);

    // Dynamic multi-color mixing:
    // Blends primary, secondary, and tertiary palette tones into smooth iridescent gradients
    const c1 = palette.colors[i % palette.colors.length];
    const c2 = palette.colors[(i + 1) % palette.colors.length];
    const c3 = palette.colors[(i + 2) % palette.colors.length];
    const angle = 115 + ((i * 37 + enterVariation * 23) % 130);
    const gradient = `linear-gradient(${angle}deg, ${c1} 0%, ${c2} 52%, ${c3} 100%)`;

    span.style.setProperty('--w-color', c1);
    span.style.setProperty('--w-color-2', c2);
    span.style.setProperty('--w-gradient', gradient);
    span.style.setProperty('--w-glow', palette.glow);
    span.style.setProperty('--w-glow-2', palette.glowSecondary || palette.glow);
    span.style.setProperty('--w-delay', `${delay}s`);
    span.style.setProperty('--w-idx', String(i));
    span.style.setProperty('--w-grad-pos', `${((i * 25) % 100)}% 50%`);

    // Stable per-word entrance parameters (100 variations)
    const count = Math.max(1, totalWords - 1);
    const centered = (i / count) * 2 - 1;
    const side = i % 2 === 0 ? -1 : 1;
    const inSeed = (inPreset * 29 + i * 19 + enterVariation * 17) % 101;
    const inJitter = (inSeed / 100 - 0.5);

    const inX = (centered * (28 + enterVariation * 4) + inJitter * 80).toFixed(1);
    const inY = (24 + (enterVariation % 6) * 6 + ((inSeed * 5) % 25)).toFixed(1);
    const inZ = (-(35 + (enterVariation * 12) + (inSeed % 50))).toFixed(1);
    const inRot = (inJitter * (40 + enterVariation * 12)).toFixed(1);
    const inScale = (0.55 + ((inSeed % 40) / 100)).toFixed(2);
    const inBlur = (6 + (enterVariation % 5) * 2).toFixed(1);

    span.style.setProperty('--in-x', `${inX}px`);
    span.style.setProperty('--in-y', `${inY}px`);
    span.style.setProperty('--in-z', `${inZ}px`);
    span.style.setProperty('--in-rot', `${inRot}deg`);
    span.style.setProperty('--in-scale', inScale);
    span.style.setProperty('--in-blur', `${inBlur}px`);
    span.style.setProperty('--in-split-x', `${(side * (85 + enterVariation * 10 + i * 6)).toFixed(1)}px`);
    span.style.setProperty('--in-spin-x', `${(140 + inSeed * 3) * side}deg`);
    span.style.setProperty('--in-spin-y', `${(200 + enterVariation * 25) * -side}deg`);
    span.style.setProperty('--in-spiral-x', `${(side * (50 + enterVariation * 8 + i * 5)).toFixed(1)}px`);
    span.style.setProperty('--in-wave-y', `${(i % 2 ? 1 : -1) * (32 + enterVariation * 6)}px`);

    // Preset flight values in case next line transitions early
    const flyX = ((i - totalWords / 2) * 16 + (Math.random() - 0.5) * 50).toFixed(1);
    const flyY = (-(40 + Math.random() * 60)).toFixed(1);
    const rot = ((Math.random() - 0.5) * 30).toFixed(1);
    const scale = (0.5 + Math.random() * 0.6).toFixed(2);

    span.style.setProperty('--fly-x', `${flyX}px`);
    span.style.setProperty('--fly-y', `${flyY}px`);
    span.style.setProperty('--fly-r', `${rot}deg`);
    span.style.setProperty('--fly-s', scale);

    el.appendChild(span);
  });

  host.appendChild(el);
}

function setMediaSession(track) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist || 'MIAS LITE MDX',
      artwork: track.cover ? [{ src: track.cover, sizes: '512x512', type: 'image/jpeg' }] : []
    });
    navigator.mediaSession.setActionHandler('play', () => {
      music.userPaused = false;
      tryPlay();
    });
    navigator.mediaSession.setActionHandler('pause', () => {
      music.userPaused = true;
      music.audio.pause();
      setPausedUI();
    });
    navigator.mediaSession.setActionHandler('nexttrack', () => {
      music.userPaused = false;
      playNext();
    });
    navigator.mediaSession.setActionHandler('previoustrack', null);
  } catch {}
}

// Keeps the last few songs out of the next picks so the same song does not come back straight away.
function rememberTrack(track) {
  const key = `${track.title}|${track.artist || ''}`;
  music.recent = [key, ...music.recent.filter(k => k !== key)].slice(0, MUSIC_RECENT_LIMIT);
}

// Asks the server for a multi-genre song. Returns null when nothing could be loaded.
async function fetchMusicTrack() {
  const params = new URLSearchParams();
  for (const key of music.recent) params.append('exclude', key);
  try {
    const res = await request(`/api/music/next?${params}`, {}, { retries: 1, timeoutMs: 75000 });
    return res.ok && res.data?.track ? res.data.track : null;
  } catch {
    return null;
  }
}

// Downloads a track and its lyrics into client cache and queues it
async function prepareAndQueueTrack(track) {
  if (!track) return null;
  rememberTrack(track);
  try {
    const prepared = await music.cache.prepareTrack(track);
    music.cache.enqueue(prepared);
    return prepared;
  } catch {
    music.cache.enqueue(track);
    return track;
  }
}

// Background pipeline: fetches and caches the next song in advance so playback never stutters
async function ensureNextSongBuffered() {
  if (music.isFetchingMore) return;
  // If queue already has tracks ahead, no need to over-fetch
  if (music.cache.queueLength() >= 2) return;

  music.isFetchingMore = true;
  try {
    const rawTrack = (await fetchMusicTrack()) || music.localShuffler?.next() || null;
    if (rawTrack) {
      await prepareAndQueueTrack(rawTrack);
    }
  } catch {}
  finally {
    music.isFetchingMore = false;
  }
}

// Gets next prepared track from cache queue, or fetches on demand if queue is empty
async function nextTrack() {
  // Check preloaded cache queue first
  const cached = music.cache.dequeue();
  if (cached) {
    // If queue is now getting low, trigger background buffering for the upcoming track
    if (music.cache.queueLength() < 2) {
      ensureNextSongBuffered().catch(() => {});
    }
    return cached;
  }

  // Fallback: fetch directly
  const raw = (await fetchMusicTrack()) || music.localShuffler?.next() || null;
  if (!raw) return null;
  const prepared = await music.cache.prepareTrack(raw);
  // Trigger background buffering for next one
  ensureNextSongBuffered().catch(() => {});
  return prepared;
}

async function loadTrack(track) {
  if (!track) return;
  music.trackVersion += 1;
  music.current = track;
  music.offset = Number(track.offset) || 0;
  music.renderedIndex = -2;

  // Use pre-cached lyrics if available
  if (Array.isArray(track.lyrics) && track.lyrics.length > 0) {
    music.lyrics = track.lyrics;
    music.plainText = '';
  } else if (track.rawLrc) {
    music.lyrics = parseLrc(track.rawLrc);
    music.plainText = '';
  } else {
    music.lyrics = [];
    music.plainText = track.synced === false && track.plain ? track.plain : '';
  }

  rememberTrack(track);
  $('music-title').textContent = track.title || 'Unknown Title';
  $('music-artist').textContent = track.artist || '';

  // Decode and apply album cover art
  if (track.cover) {
    $('music-cover').style.backgroundImage = `url("${track.cover}")`;
    preloadCoverImage(track.cover, 3000).catch(() => {});
  } else {
    $('music-cover').style.backgroundImage = 'none';
  }

  showLyricLine('');
  setMediaSession(track);

  // Play from cached blob URL or streaming src
  const playUrl = track.playbackSrc || track.src;
  if (playUrl && music.audio.src !== playUrl) {
    music.audio.src = playUrl;
    music.audio.load();
  }

  // Reveal player only now that title, artist, and cover are fully set
  music.section.hidden = false;

  // If lyrics were not pre-cached, fetch as fallback
  if (!music.lyrics.length && track.lrc) {
    try {
      const res = await request(track.lrc, {}, { retries: 2, timeoutMs: 10000, as: 'text' });
      if (res.ok && music.current === track) music.lyrics = parseLrc(res.data || '');
    } catch {
      // Lyrics are optional. The track keeps playing without them.
    }
  }

  // Ensure queue has next song ready in cache
  if (music.cache.queueLength() < 2) {
    ensureNextSongBuffered().catch(() => {});
  }
}

function armAudioUnlock() {
  if (music.gestureArmed || music.userPaused || audioUnlocked) return;
  music.gestureArmed = true;
  const unlock = (e) => {
    if (e && e.target && e.target.closest && (e.target.closest('#music-toggle') || e.target.closest('#music-next') || e.target.closest('#music-progress-wrapper'))) {
      return;
    }
    if (music.userPaused) return;
    music.gestureArmed = false;
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('keydown', unlock);
    window.removeEventListener('touchstart', unlock);
    window.removeEventListener('click', unlock);
    music.audio.muted = false;
    if (music.audio.paused && music.audio.src) {
      music.audio.play().then(() => {
        audioUnlocked = true;
      }).catch(() => {});
    }
  };
  window.addEventListener('pointerdown', unlock, { passive: true });
  window.addEventListener('keydown', unlock, { passive: true });
  window.addEventListener('touchstart', unlock, { passive: true });
  window.addEventListener('click', unlock, { passive: true });
}

async function tryPlay() {
  music.audio.muted = false;
  try {
    await music.audio.play();
    return true;
  } catch (err) {
    // If browser restricts unmuted autoplay until interaction, arm gesture unlocker
    // so sound starts immediately upon touch/click — NEVER set audio to muted!
    armAudioUnlock();
    return false;
  }
}

function skipAfter(ms) {
  clearTimeout(music.stallTimer);
  music.stallTimer = setTimeout(() => playNext(), ms);
}

function setMusicStatus(text) {
  $('music-title').textContent = text;
  $('music-artist').textContent = '';
}

async function playNext() {
  clearTimeout(music.stallTimer);
  clearTimeout(music.retryTimer);
  if (music.loading) return;
  music.loading = true;
  music.section.classList.add('is-buffering');
  if (music.current) setMusicStatus('Loading next song…');
  try {
    const next = await nextTrack();
    if (!next) {
      music.section.classList.remove('is-buffering');
      setMusicStatus('Music is unavailable right now. Trying again…');
      music.retryTimer = setTimeout(() => playNext(), 8000);
      return;
    }
    await loadTrack(next);
    const started = await tryPlay();
    if (!started) {
      setMusicStatus(`${next.title || 'Next song'} · Tap play to continue`);
    }
  } catch (err) {
    music.section.classList.remove('is-buffering');
    setMusicStatus('Could not load the next song. Retrying…');
    music.retryTimer = setTimeout(() => playNext(), 5000);
  } finally {
    music.loading = false;
  }
}

function advanceAfterTrackEnd() {
  const version = music.trackVersion;
  if (music.advancedVersion === version) return;
  music.advancedVersion = version;
  clearTimeout(music.stallTimer);
  clearTimeout(music.retryTimer);
  playNext().catch(() => {
    music.retryTimer = setTimeout(() => playNext(), 5000);
  });
}

function frame() {
  const a = music.audio;
  if (music.lyrics.length) {
    const idx = activeLineIndex(music.lyrics, a.currentTime || 0, music.offset);
    if (idx !== music.renderedIndex) {
      music.renderedIndex = idx;
      if (idx >= 0) {
        const cur = music.lyrics[idx];
        const next = music.lyrics[idx + 1];
        const duration = next ? Math.max(1.0, next.time - cur.time) : 4.0;
        showLyricLine(cur.text, duration, idx);
      } else {
        showLyricLine('', 0, -1);
      }
    }
  }
  if (a.duration && Number.isFinite(a.duration)) {
    $('music-progress').style.width = `${(a.currentTime / a.duration) * 100}%`;

    // Seamless handoff: when 75% or 30s left in current song, buffer next song into cache
    const timeLeft = a.duration - a.currentTime;
    if ((timeLeft <= 30 || a.currentTime / a.duration > 0.75) && music.cache.queueLength() < 2) {
      ensureNextSongBuffered().catch(() => {});
    }
  }
  const curEl = $('music-curr-time');
  if (curEl) curEl.textContent = formatTime(a.currentTime || 0);
  const totEl = $('music-total-time');
  if (totEl) totEl.textContent = formatTime(a.duration || music.current?.duration || 0);
  music.rafId = requestAnimationFrame(frame);
}

function waitForAudioBuffered(audio, timeoutMs = 4000) {
  if (!audio || !audio.src) return Promise.resolve();
  if (audio.readyState >= 3) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        audio.removeEventListener('canplay', finish);
        audio.removeEventListener('canplaythrough', finish);
        audio.removeEventListener('loadeddata', finish);
        audio.removeEventListener('error', finish);
        resolve();
      }
    };
    audio.addEventListener('canplay', finish);
    audio.addEventListener('canplaythrough', finish);
    audio.addEventListener('loadeddata', finish);
    audio.addEventListener('error', finish);
    setTimeout(finish, timeoutMs);
  });
}

// Initial visitor entry flow: round spinner with complete audio download & caching
async function preloadInitialSongs(onProgress) {
  onProgress(15, 'Loading…', 'Preparing session & music…');

  let firstTrack = null;

  try {
    // 1. Check persistent browser cache first for instant load
    const cached = music.cache.getCachedTrack();
    if (cached && cached.src && cached.title) {
      firstTrack = cached;
      onProgress(30, 'Loading…', `${firstTrack.title} — ${firstTrack.artist || 'MIAS'}`);
    } else {
      onProgress(25, 'Loading…', 'Connecting to playlist…');
      firstTrack = (await fetchMusicTrack()) || music.localShuffler?.next() || null;
      onProgress(45, 'Loading…', firstTrack ? `${firstTrack.title} — ${firstTrack.artist || 'MIAS'}` : 'Preparing audio…');
    }

    if (firstTrack) {
      // Pre-decode album cover image in background
      if (firstTrack.cover) {
        preloadCoverImage(firstTrack.cover, 2200).catch(() => {});
      }

      onProgress(60, 'Loading…', 'Caching audio stream…');

      // FULLY PREPARE & DOWNLOAD AUDIO BLOB BEFORE DISMISSING LOADER!
      const prepared = await music.cache.prepareTrack(firstTrack);
      onProgress(85, 'Loading…', 'Buffering audio…');

      const trackToLoad = prepared || firstTrack;
      await loadTrack(trackToLoad);
      music.cache.saveTrack(trackToLoad);

      // Wait until audio element has buffered data ready to play
      await waitForAudioBuffered(music.audio, 4000);
      onProgress(100, 'Loading…', 'Ready');

      // Unmute and arm audio
      music.audio.muted = false;
      tryPlay().catch(() => {});
    }

    // 2. Pre-buffer second track in background
    setTimeout(() => {
      fetchMusicTrack().then(async (t2) => {
        if (t2) {
          const prep = await music.cache.prepareTrack(t2);
          music.cache.enqueue(prep || t2);
          music.cache.saveTrack(prep || t2);
        }
      }).catch(() => {});
    }, 1500);

  } catch (err) {
    console.warn('Initial song preload error:', err);
  }

  // Safety fallback: if no track loaded yet, use local shuffler
  if (!music.current && music.localShuffler) {
    const fallback = music.localShuffler.next();
    if (fallback) {
      const prep = await music.cache.prepareTrack(fallback).catch(() => fallback);
      await loadTrack(prep || fallback);
      music.audio.muted = false;
      tryPlay().catch(() => {});
    }
  }

  onProgress(100, 'Loading…', 'Ready');
}

function dismissRoundLoader() {
  const overlay = $('round-loader-overlay');
  if (!overlay) return;
  overlay.classList.add('hidden');
  setTimeout(() => { overlay.remove(); }, 600);
}

async function initMusic() {
  // Show round loader on entry
  const overlay = $('round-loader-overlay');
  const fill = $('round-loader-fill');
  const statusText = $('round-loader-status');
  const subText = $('round-loader-sub');

  const updateProgress = (pct, status = 'Loading…', sub = 'Please wait…') => {
    if (fill) fill.style.width = `${pct}%`;
    if (statusText) statusText.textContent = status;
    if (subText) subText.textContent = sub;
  };

  // Keep music.section hidden until a track is actually loaded and ready

  // Local playlist fallback
  music.localShuffler = await request('/music/tracks.json', {}, { retries: 1, timeoutMs: 8000 })
    .then(res => {
      const local = playableTracks(res.data);
      return local.length ? createShuffler(local) : null;
    })
    .catch(() => null);

  setMutedUI();
  setPausedUI();

  const a = music.audio;
  a.addEventListener('ended', advanceAfterTrackEnd);
  // Some streamed sources do not dispatch `ended` consistently; this boundary check is a fallback.
  a.addEventListener('timeupdate', () => {
    if (a.duration && Number.isFinite(a.duration) && a.currentTime >= a.duration - 0.2) {
      advanceAfterTrackEnd();
    }
  });
  a.addEventListener('play', () => {
    audioUnlocked = true;
    setPausedUI();
  });
  a.addEventListener('pause', setPausedUI);
  a.addEventListener('loadedmetadata', () => {
    if (music.plainText) music.lyrics = spreadPlainLyrics(music.plainText, a.duration || music.current?.duration || 0);
  });
  a.addEventListener('waiting', () => {
    music.section.classList.add('is-buffering');
    clearTimeout(music.stallTimer);
    music.stallTimer = setTimeout(() => playNext(), 15000);
  });
  a.addEventListener('playing', () => {
    music.section.classList.remove('is-buffering');
    clearTimeout(music.stallTimer);
  });
  a.addEventListener('error', () => skipAfter(1500));
  a.addEventListener('volumechange', () => {
    localStorage.setItem('mias.volume', String(a.volume));
    setMutedUI();
  });

  $('music-toggle').addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!a.src) return playNext();
    if (a.paused) {
      music.userPaused = false;
      await tryPlay();
    } else {
      music.userPaused = true;
      a.pause();
      setPausedUI();
    }
  });

  const nextBtn = $('music-next');
  if (nextBtn) {
    nextBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      music.userPaused = false;
      playNext();
    });
  }

  const progWrap = $('music-progress-wrapper');
  if (progWrap) {
    progWrap.addEventListener('click', (e) => {
      if (!a.duration || !Number.isFinite(a.duration)) return;
      const rect = progWrap.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      a.currentTime = frac * a.duration;
      const prog = $('music-progress');
      if (prog) prog.style.width = `${frac * 100}%`;
      const cur = $('music-curr-time');
      if (cur) cur.textContent = formatTime(a.currentTime);
    });
  }

  $('music-mute').addEventListener('click', () => { a.muted = !a.muted; });

  music.rafId = requestAnimationFrame(frame);

  // Preload first song completely during round loader with adaptive connection speed
  const conn = getConnectionInfo();
  const maxWait = conn.isSlow ? 16000 : 9000;

  try {
    const timeout = new Promise(resolve => setTimeout(resolve, maxWait));
    await Promise.race([preloadInitialSongs(updateProgress), timeout]);
  } catch {}

  // Guarantee that player is never dismissed in an uninitialized state
  if (!music.current) {
    const fallback = music.cache.getCachedTrack() || music.localShuffler?.next() || null;
    if (fallback) {
      await loadTrack(fallback);
    }
  }

  // Try immediate unmuted play on page open
  let autoPlayed = false;
  music.audio.muted = false;
  if (music.current && music.audio.src) {
    try {
      await music.audio.play();
      autoPlayed = true;
    } catch {
      autoPlayed = false;
    }
  }

  if (autoPlayed) {
    dismissRoundLoader();
  } else {
    // If browser autoplay policy prevents audio before user gesture:
    // Turn the loader into an intuitive one-tap entry!
    if (statusText) statusText.textContent = '🎵 Music Ready';
    if (subText) subText.textContent = 'Tap anywhere to enter';
    const enterBtn = $('round-loader-btn');
    if (enterBtn) enterBtn.hidden = false;

    const onUnlock = async () => {
      overlay.removeEventListener('pointerdown', onUnlock);
      overlay.removeEventListener('click', onUnlock);
      overlay.removeEventListener('touchstart', onUnlock);
      music.audio.muted = false;
      if (music.current && music.audio.src) {
        await music.audio.play().catch(() => {});
      } else {
        await playNext();
      }
      dismissRoundLoader();
    };

    overlay.addEventListener('pointerdown', onUnlock, { once: true });
    overlay.addEventListener('click', onUnlock, { once: true });
    overlay.addEventListener('touchstart', onUnlock, { once: true });

    // Fallback: dismiss after 3s anyway
    setTimeout(() => {
      dismissRoundLoader();
    }, 3000);
  }
}

// ── Wiring ────────────────────────────────────────────────────
function bindUi() {
  document.querySelectorAll('.platform-card').forEach(btn => {
    btn.addEventListener('click', () => {
      switchPlatform(btn.dataset.platform);
    });
  });

  document.querySelectorAll('.plat-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      setSuccessPlatformPane(tab.dataset.plat);
    });
  });

  document.querySelectorAll('.delivery-card').forEach(btn => {
    btn.addEventListener('click', () => chooseDelivery(btn.dataset.delivery));
  });
  $('delivery-change').addEventListener('click', changeDelivery);
  $('show-in-browser').addEventListener('click', () => {
    app.showHere = true;
    if (app.linked) renderDelivery(app.linked);
  });

  $('tab-pair').addEventListener('click', () => switchMode('pair'));
  $('tab-qr').addEventListener('click', () => switchMode('qr'));

  $('pair-form').addEventListener('submit', requestPairCode);
  $('phone').addEventListener('input', (e) => {
    const digits = normalizeNumber(e.target.value);
    if (e.target.value !== digits) e.target.value = digits;
    $('phone-clear').hidden = !digits;
  });
  $('phone-clear').addEventListener('click', () => {
    $('phone').value = '';
    $('phone-clear').hidden = true;
    $('phone').focus();
  });

  $('code-value').addEventListener('click', () => copyText($('code-value').textContent.replace(/-/g, ''), 'Code copied'));
  $('pair-reset').addEventListener('click', () => { resetPair(); });
  $('qr-refresh').addEventListener('click', () => startQr());

  $('session-id').addEventListener('click', () => copyText($('session-id').dataset.value, 'Session ID copied'));
  $('copy-session').addEventListener('click', () => copyText($('session-id').dataset.value, 'Session ID copied'));
  $('copy-env').addEventListener('click', () => copyText(`SESSION_ID=${$('session-id').dataset.value}`, 'SESSION_ID copied'));
  $('new-session').addEventListener('click', startAgain);

  // QR stops when the tab is hidden (saves the server a socket) and resumes when it returns.
  document.addEventListener('visibilitychange', () => {
    if (!app.poll) return;
    if (document.hidden) schedulePoll(POLL_BASE * 4);
    else schedulePoll(0);
  });
  // Only the QR is cancelled when the page goes away. A pairing code must stay
  // alive: on phones the browser is often hidden or frozen while the user switches
  // to WhatsApp to type the code, and cancelling here made WhatsApp say
  // "Couldn't link device".
  window.addEventListener('pagehide', () => {
    cancelRequest('qr', app.qr.requestId);
  });
}

function initialMode() {
  const params = new URLSearchParams(window.location.search);
  return params.get('mode') === 'qr' || window.location.pathname.includes('qr') ? 'qr' : 'pair';
}

// ── Stale guard ───────────────────────────────────────────────
// If the site was redeployed while this page stayed open, reload onto the new version,
// but only when nothing is in progress (no code, no QR, no session on screen).
const versionGuard = { commit: null };
async function checkVersion() {
  try {
    const res = await request('/api/version', {}, { retries: 0, timeoutMs: 8000 });
    const commit = res.ok ? res.data?.commit : null;
    if (!commit) return;
    if (!versionGuard.commit) { versionGuard.commit = commit; return; }
    if (commit === versionGuard.commit) return;
    const idle = !app.pair.requestId && !app.qr.requestId && !app.linked && !app.poll && !app.busy;
    if (idle) location.reload();
  } catch {}
}
checkVersion();
setInterval(() => { if (!document.hidden) checkVersion(); }, 3 * 60 * 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkVersion(); });

bindUi();
if (!navigator.onLine) banner('You are offline. We will continue when the connection is back.');
const startMode = initialMode();
app.mode = startMode;
showSetup(); // delivery choice comes first; QR starts only after it is picked
resumePair();
initMusic().catch(() => {});

// Universal audio unlocker: any touch, click or keypress anywhere on the screen immediately plays audio!
let audioUnlocked = false;
function unlockAndPlayAudio(e) {
  if (audioUnlocked || music.userPaused) return;
  if (e && e.target && e.target.closest && (e.target.closest('#music-toggle') || e.target.closest('#music-next') || e.target.closest('#music-progress-wrapper'))) {
    return;
  }
  if (music.audio && music.audio.src && music.audio.paused) {
    music.audio.muted = false;
    music.audio.play().then(() => {
      audioUnlocked = true;
      removeUnlockListeners();
    }).catch(() => {});
  }
}

function removeUnlockListeners() {
  ['pointerdown', 'touchstart', 'click', 'keydown'].forEach(evt => {
    window.removeEventListener(evt, unlockAndPlayAudio);
  });
}

['pointerdown', 'touchstart', 'click', 'keydown'].forEach(evt => {
  window.addEventListener(evt, unlockAndPlayAudio, { passive: true });
});
