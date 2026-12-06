// Companion decryption notices (Bad MAC / Failed to decrypt) are counted and
// summarised once a minute instead of being hidden, so a broken session shows up in logs.
let decryptNoticesSinceLog = 0;
const originalStderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = function (chunk, encoding, callback) {
  const str = typeof chunk === 'string' ? chunk : chunk?.toString() || '';
  if (str.includes('Failed to decrypt message') || str.includes('Bad MAC')) {
    decryptNoticesSinceLog++;
    if (typeof callback === 'function') callback();
    return true;
  }
  return originalStderrWrite(chunk, encoding, callback);
};
setInterval(() => {
  if (!decryptNoticesSinceLog) return;
  originalStderrWrite(`[MIAS-SESSION] ${decryptNoticesSinceLog} decryption notice(s) (Bad MAC / Failed to decrypt) in the last minute\n`);
  decryptNoticesSinceLog = 0;
}, 60000).unref();

import 'dotenv/config';
import { getNextTrack } from './lib/music-sources.js';
import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import QRCode from 'qrcode';
import { patchBaileys } from './scripts/patch-baileys.js';
import {
  generateShortSessionId,
  saveSession,
  getSession,
  deleteSession,
  listSessions
} from './sessionStore.js';
import { classifyDisconnect, backoffDelay } from './lib/connection-policy.js';
import { pairingBrowser, SESSION_BROWSER_TAG, applyPairingIdentityDefault } from './lib/pairing-browser.js';
import { companionSyncDecision } from './lib/companion-sync.js';
import { generatePanelZip, buildPanelIndexScript } from './lib/panel-starter.js';
import {
  normalizeDeliveryTarget,
  normalizePlatform,
  postLinkSyncDecision,
  buildDmPayloads,
  RAILWAY_DEPLOY_URL,
  HEROKU_DEPLOY_URL
} from './lib/delivery.js';
import { createMusicProxy } from './lib/music-proxy.js';
import { createStaleGuard } from './lib/stale-guard.js';
import { createKeepAlive } from './lib/keep-alive.js';

// Link with the web identity so both WhatsApp and WhatsApp Business phones accept the code.
applyPairingIdentityDefault();

// Apply Baileys protocol patches once at startup (not per socket)
try {
  patchBaileys();
} catch (e) {
  console.warn('[MIAS-SESSION] Baileys patch startup note:', e.message);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const musicProxy = createMusicProxy();
const PORT = process.env.PORT || 3000;
const TEMP_AUTH_ROOT = process.env.AUTH_STORE_DIR
  ? path.resolve(process.env.AUTH_STORE_DIR)
  : path.join(__dirname, 'temp_auth');

fs.mkdirSync(TEMP_AUTH_ROOT, { recursive: true });

// ── Tunables ────────────────────────────────────────────────────
const PAIR_DEADLINE_MS = 3 * 60 * 1000;   // hard cap for one pairing attempt
const QR_DEADLINE_MS = 3 * 60 * 1000;     // hard cap for one QR attempt
const QR_IDLE_MS = 60 * 1000;             // QR is cancelled if the page stops polling
const LINK_GRACE_MS = 45 * 1000;          // after registration, wait this long for a socket to open
const RESULT_TTL_MS = 10 * 60 * 1000;     // finished results stay readable for this long
const QR_FIRST_WAIT_MS = 20 * 1000;
const SOCKET_READY_MS = 25 * 1000;
const MAX_ACTIVE = 40;
const FALLBACK_WA_VERSION = [2, 3000, 1054821409];
let cachedWaVersion = null;
let lastVersionFetchTime = 0;

async function resolveWaVersion(B) {
  const now = Date.now();
  if (cachedWaVersion && now - lastVersionFetchTime < 30 * 60 * 1000) {
    return cachedWaVersion;
  }
  if (typeof B.fetchLatestWaWebVersion === 'function') {
    try {
      const live = await withTimeout(B.fetchLatestWaWebVersion({}), 6000, null);
      if (Array.isArray(live?.version) && live.version.length === 3) {
        cachedWaVersion = live.version;
        lastVersionFetchTime = now;
        return cachedWaVersion;
      }
    } catch {}
  }
  if (typeof B.fetchLatestBaileysVersion === 'function') {
    try {
      const bVer = await withTimeout(B.fetchLatestBaileysVersion(), 4000, null);
      if (Array.isArray(bVer?.version) && bVer.version.length === 3) {
        cachedWaVersion = bVer.version;
        lastVersionFetchTime = now;
        return cachedWaVersion;
      }
    } catch {}
  }
  return FALLBACK_WA_VERSION;
}

app.disable('x-powered-by');
app.use(cors());
app.use(express.json({ limit: '32kb' }));
app.use(express.urlencoded({ extended: true }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.path.startsWith('/api/') || req.path.startsWith('/session/')) {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
});
// Pages and scripts are revalidated on every load (cheap 304s via ETag), so phones never
// keep running an old app.js after a redeploy.
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (/\.(html|js|css)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
  }
}));

// requestId -> tracker
const activePairings = new Map();

// ── Small helpers ───────────────────────────────────────────────
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function withTimeout(promise, ms, fallback) {
  return Promise.race([promise, new Promise(resolve => setTimeout(() => resolve(fallback), ms))]);
}

function removeDirSync(dir) {
  try {
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function cleanupSocket(sock) {
  if (!sock) return;
  try {
    if (sock.ev && typeof sock.ev.removeAllListeners === 'function') sock.ev.removeAllListeners();
    if (typeof sock.end === 'function') {
      sock.end(undefined);
    } else if (sock.ws && typeof sock.ws.close === 'function') {
      sock.ws.close();
    }
  } catch {}
}

function digitsOf(jid) {
  return String(jid || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

function activeCount() {
  let n = 0;
  for (const t of activePairings.values()) if (!t.finishedAt) n++;
  return n;
}

function log(t, msg) {
  console.log(`[MIAS-SESSION] ${t.tag} ${msg}`);
}

let baileysModulePromise = null;
function loadBaileys() {
  baileysModulePromise ??= import('@whiskeysockets/baileys');
  return baileysModulePromise;
}

// ── Tracker lifecycle ───────────────────────────────────────────
function createTracker(type, number = '') {
  const requestId = `${type === 'qr' ? 'qr' : 'req'}_${Date.now()}_${crypto.randomBytes(18).toString('hex')}`;
  const authDir = path.join(TEMP_AUTH_ROOT, requestId);
  fs.mkdirSync(authDir, { recursive: true });
  const now = Date.now();
  return {
    requestId,
    tag: `[${requestId.slice(-6)}]`,
    type,
    number,
    authDir,
    status: 'initializing',
    code: null,
    qr: null,
    qrExpiresAt: 0,
    error: null,
    sessionId: null,
    selfContainedSessionId: null,
    shortSessionId: null,
    user: null,
    dmDelivered: false,
    dmStatus: 'pending',
    deliveryTarget: 'dm',
    platform: 'panel',
    lastHistoryAt: 0,
    recentSyncComplete: false,
    sock: null,
    state: null,
    saveCreds: null,
    createdAt: now,
    lastPolledAt: now,
    deadlineAt: now + (type === 'qr' ? QR_DEADLINE_MS : PAIR_DEADLINE_MS),
    registeredAt: 0,
    finishedAt: 0,
    pairingReady: false,
    wsOpenedAt: 0,
    finalizing: false,
    closed: false,
    reconnects: 0,
    restarts: 0,
    reconnectTimer: null,
    linkGraceTimer: null,
    syncTimer: null,
    syncStartedAt: 0,
    syncReady: false,
    // Pairing-code bookkeeping: the raw 8-char code is re-registered on every new
    // socket so the code on screen keeps working if the connection drops before
    // the phone approves it.
    rawCode: null,
    codeSock: null,
    codeConfirmed: false,
    socketGen: 0
  };
}

function setStatus(t, status) {
  if (t.status === status) return;
  t.status = status;
  log(t, `status → ${status}`);
}

function teardown(t) {
  t.closed = true;
  clearTimeout(t.reconnectTimer);
  clearTimeout(t.linkGraceTimer);
  clearInterval(t.syncTimer);
  t.syncTimer = null;
  if (t.sock) {
    cleanupSocket(t.sock);
    t.sock = null;
  }
  const cleanupDelayMs = t.status === 'linked' ? RESULT_TTL_MS : 5000;
  setTimeout(() => removeDirSync(t.authDir), cleanupDelayMs).unref?.();
}

function failTracker(t, message) {
  if (t.finishedAt) return;
  t.status = 'failed';
  t.error = message;
  t.finishedAt = Date.now();
  log(t, `failed: ${message}`);
  teardown(t);
}

function cancelTracker(t, { force = false } = {}) {
  if (t.finishedAt) return;
  if (!force && t.registeredAt) {
    log(t, 'cancel ignored: the phone already approved this link, finishing it');
    return;
  }
  t.status = 'cancelled';
  t.finishedAt = Date.now();
  log(t, 'cancelled by client');
  teardown(t);
}

// One sweeper handles deadlines, abandoned QR requests and old results.
setInterval(() => {
  const now = Date.now();
  for (const [id, t] of activePairings) {
    if (t.finishedAt) {
      if (now - t.finishedAt > RESULT_TTL_MS) activePairings.delete(id);
      continue;
    }
    if (now > t.deadlineAt) {
      failTracker(t, 'This took too long. Start again to get a fresh code or QR.');
    } else if (t.type === 'qr' && !t.registeredAt && now - t.lastPolledAt > QR_IDLE_MS) {
      cancelTracker(t);
    }
  }
}, 5000).unref();

// ── Socket lifecycle ────────────────────────────────────────────
async function launchSocket(t) {
  if (t.closed || t.finishedAt) return null;

  // Only one socket per tracker may exist. Two sockets sharing the same keys make
  // WhatsApp drop one of them, which shows up as "Couldn't link device".
  const gen = ++t.socketGen;
  clearTimeout(t.reconnectTimer);
  t.reconnectTimer = null;

  const B = await loadBaileys();
  const { state, saveCreds } = await B.useMultiFileAuthState(t.authDir);
  if (t.state?.creds) {
    Object.assign(state.creds, t.state.creds);
  }
  const version = await resolveWaVersion(B);

  const browser = pairingBrowser(B.Browsers);
  const silent = (await import('pino')).default({ level: 'silent' });

  // A newer launch (or a cancel) happened while we were loading; let it win.
  if (gen !== t.socketGen || t.closed || t.finishedAt) return null;
  if (t.sock) {
    cleanupSocket(t.sock);
    t.sock = null;
  }
  t.pairingReady = false;
  t.wsOpenedAt = 0;

  const sock = B.default({
    version,
    auth: {
      creds: state.creds,
      keys: B.makeCacheableSignalKeyStore(state.keys, silent)
    },
    printQRInTerminal: false,
    logger: silent,
    browser,
    // Pairing-code mode: keep the first link ref alive for the whole attempt so
    // Baileys does not end the socket with "QR refs attempts ended" (408) while
    // the user is still typing the code on their phone.
    ...(t.type === 'pair' ? { qrTimeout: PAIR_DEADLINE_MS } : {}),
    syncFullHistory: false,
    markOnlineOnConnect: true,
    fireInitQueries: true,
    generateHighQualityLinkPreview: false,
    getMessage: async () => undefined,
    shouldIgnoreJid: (jid) => Boolean(jid && (jid.endsWith('@broadcast') || jid.endsWith('@newsletter'))),
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    keepAliveIntervalMs: 25000,
    retryRequestDelayMs: 2000
  });

  t.sock = sock;
  t.state = state;
  t.saveCreds = saveCreds;

  // WhatsApp acknowledges a pairing code with a link_code_companion_reg
  // notification, and sends it again (stage primary_hello) once the phone enters it.
  try {
    sock.ws?.on?.('CB:notification,type:link_code_companion_reg', (node) => {
      if (t.sock !== sock || t.finishedAt) return;
      const reg = Array.isArray(node?.content) ? node.content.find(c => c?.tag === 'link_code_companion_reg') : null;
      if (reg?.attrs?.stage === 'primary_hello') {
        log(t, 'phone entered the code, linking');
        if (!t.registeredAt) setStatus(t, 'linking');
      } else if (!t.codeConfirmed) {
        t.codeConfirmed = true;
        log(t, 'WhatsApp accepted the pairing code');
      }
    });
  } catch {}

  sock.ev.process(async (events) => {
    try {
      if (t.finishedAt) return;

    if (events['creds.update']) {
      const update = events['creds.update'];
      if (update && state.creds) {
        Object.assign(state.creds, update);
      }
      if (update && t.state?.creds) {
        Object.assign(t.state.creds, update);
      }
      try {
        await saveCreds();
      } catch (err) {
        log(t, `creds save warning: ${err.message}`);
      }
      // The device is registered as soon as the phone accepts the link or pair-success arrives
      if (state.creds?.registered && !t.registeredAt && !t.finishedAt) {
        t.registeredAt = Date.now();
        setStatus(t, 'linking');
        log(t, 'device registered, completing pairing handshake');
        clearTimeout(t.linkGraceTimer);
        t.linkGraceTimer = setTimeout(() => finalize(t, 'grace'), LINK_GRACE_MS);
      }
    }

    if (t.sock !== sock) return;

    if (events['connection.update']) {
      await onConnectionUpdate(t, sock, events['connection.update']);
    }
    } catch (err) {
      log(t, `event processing warning: ${err?.message || err}`);
    }
  });

  return sock;
}

async function onConnectionUpdate(t, sock, { connection, lastDisconnect, qr, isNewLogin }) {
  if (t.sock !== sock || t.finishedAt) return;

  if (isNewLogin) {
    log(t, 'pair-success received (new login)');
    if (t.state?.creds) t.state.creds.registered = true;
    if (!t.registeredAt && !t.finishedAt) {
      t.registeredAt = Date.now();
      setStatus(t, 'linking');
    }
  }

  if (connection === 'connecting' || sock.ws?.isOpen || sock.ws?.socket?.readyState === 1) {
    if (!t.wsOpenedAt && (sock.ws?.isOpen || sock.ws?.socket?.readyState === 1)) {
      t.wsOpenedAt = Date.now();
    }
  }

  if (qr) {
    t.pairingReady = true;
    if (t.type === 'qr') {
      await setQr(t, qr);
    } else if (t.rawCode && t.codeSock !== sock && !t.registeredAt && !t.state?.creds?.registered) {
      // The socket was replaced after the code was shown. Register the same code on
      // the new socket so the code the user is typing stays valid.
      t.codeSock = sock;
      t.codeConfirmed = false;
      sock.requestPairingCode(t.number, t.rawCode)
        .then(() => log(t, 'pairing code re-registered on the new connection'))
        .catch(err => log(t, `could not re-register pairing code: ${err.message}`));
    }
  }

  if (connection === 'open') {
    t.wsOpenedAt = t.wsOpenedAt || Date.now();
    t.pairingReady = true;
    clearTimeout(t.linkGraceTimer);
    t.linkGraceTimer = null;
    if (t.state?.creds?.registered) {
      log(t, 'socket open');
      startCompanionSync(t, sock);
    }
    return;
  }

  if (connection === 'close') {
    t.wsOpenedAt = 0;
    t.pairingReady = false;
    await onClose(t, sock, lastDisconnect);
  }
}

// Keep the socket open until WhatsApp finishes sending the companion's keys and history.
function startCompanionSync(t, sock) {
  if (t.syncTimer || t.finishedAt) return;
  t.syncStartedAt = Date.now();
  t.syncReady = false;
  log(t, 'waiting for WhatsApp to finish companion sync');
  const markReady = () => { t.syncReady = true; };
  sock.ev.once?.('messaging-history.set', markReady);
  sock.ev.once?.('chats.set', markReady);
  sock.ev.once?.('contacts.set', markReady);
  sock.ev.on?.('messaging-history.set', (data) => {
    t.lastHistoryAt = Date.now();
    if (Number(data?.progress) >= 100) t.recentSyncComplete = true;
  });
  sock.ev.on?.('messaging-history.status', (st) => {
    t.lastHistoryAt = Date.now();
    if (st && (st.status === 'complete' || st.status === 'paused') && Number(st.syncType) === 3) {
      t.recentSyncComplete = true;
    }
  });
  t.syncTimer = setInterval(() => {
    if (t.finishedAt || t.sock !== sock) {
      clearInterval(t.syncTimer);
      t.syncTimer = null;
      return;
    }
    const elapsedMs = Date.now() - t.syncStartedAt;
    if (companionSyncDecision({ elapsedMs, ready: t.syncReady }) === 'wait') return;
    clearInterval(t.syncTimer);
    t.syncTimer = null;
    const reason = t.syncReady ? 'synced' : 'sync-timeout';
    log(t, `companion sync ${reason} after ${Math.round(elapsedMs / 1000)}s`);
    finalize(t, reason);
  }, 500);
}

async function setQr(t, qr) {
  try {
    t.qr = await QRCode.toDataURL(qr, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 320,
      color: { dark: '#000000', light: '#ffffff' }
    });
    t.qrExpiresAt = Date.now() + 20 * 1000;
    if (t.status === 'initializing' || t.status === 'awaiting_scan') setStatus(t, 'awaiting_scan');
  } catch (err) {
    log(t, `QR render failed: ${err.message}`);
  }
}

async function onClose(t, sock, lastDisconnect) {
  if (t.sock !== sock || t.finishedAt) return;
  clearInterval(t.syncTimer);
  t.syncTimer = null;

  const code = lastDisconnect?.error?.output?.statusCode ?? lastDisconnect?.error?.statusCode;
  try {
    await t.saveCreds?.();
  } catch {}

  cleanupSocket(sock);
  t.sock = null;

  const isRegistered = Boolean(t.state?.creds?.registered || t.registeredAt);
  const decision = classifyDisconnect(code, { reconnects: t.reconnects, restarts: t.restarts, registered: isRegistered });
  log(t, `socket closed (${code ?? 'no code'}) → ${decision.action}`);

  if (decision.action === 'fail') {
    failTracker(t, decision.message);
    return;
  }

  if (Number(code) === 515) {
    t.restarts++;
    setStatus(t, 'linking');
    scheduleRetry(t, 0);
  } else {
    t.reconnects++;
    scheduleRetry(t, decision.delayMs ?? 1000);
  }
}

function scheduleRetry(t, delayMs) {
  clearTimeout(t.reconnectTimer);
  if (delayMs === 0) {
    t.reconnectTimer = null;
    if (!t.finishedAt) {
      launchSocket(t).catch((err) => {
        log(t, `instant reconnect failed: ${err.message}`);
        if (t.restarts >= 6) {
          failTracker(t, 'WhatsApp restarted pairing too many times.');
        } else {
          t.restarts++;
          scheduleRetry(t, 500);
        }
      });
    }
    return;
  }
  t.reconnectTimer = setTimeout(async () => {
    t.reconnectTimer = null;
    if (t.finishedAt) return;
    try {
      await launchSocket(t);
    } catch (err) {
      log(t, `reconnect failed to start: ${err.message}`);
      if (t.reconnects >= 12) {
        failTracker(t, 'Could not reach WhatsApp. Check your network and try again.');
        return;
      }
      t.reconnects++;
      scheduleRetry(t, backoffDelay(t.reconnects));
    }
  }, delayMs);
}

async function waitForSocket(t, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (t.finishedAt || t.closed) throw new Error(t.error || 'Pairing was cancelled.');
    const sock = t.sock;
    if (sock) {
      const wsOpen = sock.ws?.isOpen === true || sock.ws?.readyState === 1 || sock.ws?.socket?.readyState === 1;
      // WhatsApp only accepts a pairing code after it has accepted our registration,
      // which it signals by sending the link refs (the 'qr' event). A code requested
      // earlier is silently ignored by the server and the phone then says
      // "Couldn't link device", so there is no time-based shortcut here.
      if (wsOpen && t.pairingReady) return sock;
    }
    await sleep(200);
  }
  throw new Error('WhatsApp did not respond in time. Check your connection and try again.');
}

async function requestPairingCodeWithRetry(t, number) {
  let lastErr = null;
  const ATTEMPTS = 2;
  const ATTEMPT_TIMEOUT_MS = 20000;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (t.finishedAt || t.closed) throw new Error(t.error || 'Pairing was cancelled.');
    try {
      if (!t.sock && !t.reconnectTimer) await launchSocket(t);
      const sock = await waitForSocket(t, ATTEMPT_TIMEOUT_MS);
      t.codeSock = sock;
      t.codeConfirmed = false;
      const code = await sock.requestPairingCode(number);
      t.rawCode = String(code);
      // Give WhatsApp a moment to acknowledge the code (logged for diagnostics).
      const ackStart = Date.now();
      while (!t.codeConfirmed && Date.now() - ackStart < 4000 && t.sock === sock) await sleep(150);
      if (!t.codeConfirmed) log(t, 'no acknowledgement for the pairing code yet; it will be re-registered if the socket reconnects');
      return code;
    } catch (err) {
      lastErr = err;
      log(t, `pairing code attempt ${attempt} failed: ${err.message}`);
      if (attempt < ATTEMPTS && !t.closed && !t.finishedAt) {
        if (t.sock) {
          cleanupSocket(t.sock);
          t.sock = null;
        }
        clearTimeout(t.reconnectTimer);
        t.reconnectTimer = null;
        await sleep(1500);
      }
    }
  }
  throw lastErr || new Error('Could not create a pairing code.');
}

// Finalizes the session once the device is registered. Safe to call from several paths.
async function finalize(t, reason) {
  if (t.finishedAt || t.finalizing) return false;
  const creds = t.state?.creds;
  if (!creds?.registered) return false;

  t.finalizing = true;
  try {
    await t.saveCreds?.();
    const credsObj = JSON.parse(JSON.stringify(creds));
    credsObj.registered = true;
    credsObj.miasBrowser = SESSION_BROWSER_TAG;
    if (t.sock?.user?.id) credsObj.me = { ...(credsObj.me || {}), ...t.sock.user };
    if (!credsObj.me?.id) throw new Error('linked account id is missing');
    // pair-success gives the account a device-qualified id (number:device@s.whatsapp.net).
    // Without it WhatsApp never confirmed the link and the session would not log in.
    if (!/:\d+@/.test(String(credsObj.me.id))) throw new Error('WhatsApp has not confirmed the link yet');

    const number = t.number || digitsOf(credsObj.me.id);
    const shortSessionId = generateShortSessionId('MIAS_LITE_MDX~');
    const saved = saveSession(shortSessionId, credsObj, number);
    if (!saved.ok) throw new Error(saved.error || 'could not persist session');

    const selfContained = `MIAS_LITE_MDX~${Buffer.from(JSON.stringify(credsObj)).toString('base64')}`;
    Object.assign(t, {
      sessionId: selfContained,
      selfContainedSessionId: selfContained,
      shortSessionId,
      number,
      user: { id: credsObj.me.id, name: credsObj.me.name || credsObj.me.notify || '' }
    });

    clearTimeout(t.linkGraceTimer);
    clearTimeout(t.reconnectTimer);
    t.finishedAt = Date.now();
    setStatus(t, 'linked');
    log(t, `✅ linked (${reason}) ${shortSessionId}`);

    const sock = t.sock;
    const delivery = t.deliveryTarget === 'dm'
      ? deliverDm(t, sock)
      : Promise.resolve(null);
    if (t.deliveryTarget !== 'dm') {
      t.dmStatus = 'skipped';
      log(t, 'delivery target is browser, not sending to WhatsApp DM');
    }
    delivery
      .then(async (ok) => {
        if (ok === null) return;
        t.dmDelivered = ok;
        t.dmStatus = ok ? 'sent' : 'failed';
        if (ok && t.state?.creds) {
          try {
            await t.saveCreds?.();
            const updatedCreds = JSON.parse(JSON.stringify(t.state.creds));
            updatedCreds.registered = true;
            updatedCreds.miasBrowser = SESSION_BROWSER_TAG;
            if (t.sock?.user?.id) updatedCreds.me = { ...(updatedCreds.me || {}), ...t.sock.user };
            saveSession(shortSessionId, updatedCreds, number);
            const updatedSelf = `MIAS_LITE_MDX~${Buffer.from(JSON.stringify(updatedCreds)).toString('base64')}`;
            t.sessionId = updatedSelf;
            t.selfContainedSessionId = updatedSelf;
          } catch (e) {
            log(t, `post-DM creds refresh warning: ${e.message}`);
          }
        }
      })
      .catch(() => {
        if (t.dmStatus === 'pending') t.dmStatus = 'failed';
      })
      .finally(async () => {
        await waitForPostLinkSync(t, sock);
        teardown(t);
      });
    return true;
  } catch (err) {
    t.finalizing = false;
    log(t, `finalize failed (${reason}): ${err.message}`);
    if (reason === 'grace') {
      failTracker(t, /not confirmed/.test(err.message)
        ? "WhatsApp didn't finish linking. Get a new code and try again."
        : 'WhatsApp linked, but the session could not be saved. Please try again.');
    }
    return false;
  }
}

// Waits (bounded) for the phone to finish the initial sync to this companion.
async function waitForPostLinkSync(t, sock) {
  const startedAt = Date.now();
  for (;;) {
    if (t.closed || !sock || t.sock !== sock) return;
    if (sock.ws?.isClosed || sock.ws?.isClosing) {
      log(t, 'post-link socket closed (likely the deployed bot took over the session)');
      return;
    }
    const now = Date.now();
    const decision = postLinkSyncDecision({
      elapsedMs: now - startedAt,
      recentComplete: t.recentSyncComplete,
      msSinceLastHistory: t.lastHistoryAt ? now - t.lastHistoryAt : null
    });
    if (decision === 'close') {
      log(t, `post-link sync window closed after ${Math.round((now - startedAt) / 1000)}s (recent ${t.recentSyncComplete ? 'complete' : 'not confirmed'})`);
      return;
    }
    await sleep(1000);
  }
}

async function deliverDm(t, sock) {
  if (!sock?.user?.id) return false;
  const targetJid = `${digitsOf(sock.user.id)}@s.whatsapp.net`;
  const sessionToken = t.selfContainedSessionId || t.sessionId;
  const payloads = buildDmPayloads(t.platform, sessionToken);

  let sent = 0;
  for (let attempt = 1; attempt <= 3 && sent < payloads.length; attempt++) {
    try {
      while (sent < payloads.length) {
        await sock.sendMessage(targetJid, payloads[sent]);
        sent++;
      }
      log(t, `${normalizePlatform(t.platform)} delivery sent to WhatsApp DM ${targetJid}`);
      return true;
    } catch (err) {
      log(t, `DM attempt ${attempt} failed: ${err.message}`);
      await sleep(1500 * attempt);
    }
  }
  return false;
}

// ── Public responses ────────────────────────────────────────────
function trackerResponse(t) {
  if (t.status === 'linked') {
    const activeSession = t.selfContainedSessionId || t.sessionId || t.shortSessionId || '';
    return {
      ok: true,
      linked: true,
      status: 'linked',
      sessionId: t.sessionId,
      selfContainedSessionId: t.selfContainedSessionId,
      shortSessionId: t.shortSessionId,
      number: t.number || '',
      deliveryTarget: t.deliveryTarget,
      dmDelivered: t.dmDelivered,
      dmStatus: t.dmStatus,
      user: t.user,
      platform: normalizePlatform(t.platform),
      panelFileUrl: `/api/panel/file?sessionId=${encodeURIComponent(activeSession)}`,
      panelZipUrl: `/api/panel/download?sessionId=${encodeURIComponent(activeSession)}`,
      railwayDeployUrl: RAILWAY_DEPLOY_URL,
      herokuDeployUrl: HEROKU_DEPLOY_URL,
      message: 'Linked successfully! Your session ID is ready.'
    };
  }
  if (t.status === 'failed' || t.status === 'cancelled') {
    return {
      ok: false,
      linked: false,
      failed: true,
      status: t.status,
      error: t.error || 'Pairing stopped. Please start again.'
    };
  }
  return {
    ok: true,
    linked: false,
    status: t.status,
    code: t.code,
    qr: t.qr,
    qrExpiresAt: t.qrExpiresAt || null,
    expiresAt: t.deadlineAt,
    deliveryTarget: t.deliveryTarget,
    platform: normalizePlatform(t.platform)
  };
}

// ═══════════════════════════════════════════════════════════════
// PAGE ROUTES
// ═══════════════════════════════════════════════════════════════
app.get(['/', '/pair', '/qr', '/qr-page'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ═══════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════
// MUSIC PROXY (CORS-friendly stream for client-side blob caching)
// ═══════════════════════════════════════════════════════════════
app.get('/api/music/proxy', musicProxy);

// MUSIC (random sad songs, resolved from Prexzy and NexRay with fallbacks)
// ═══════════════════════════════════════════════════════════════
app.get('/api/music/next', async (req, res) => {
  const exclude = [].concat(req.query.exclude || [])
    .slice(0, 20)
    .map(value => String(value).slice(0, 200));
  try {
    const track = await getNextTrack({ exclude });
    res.json({ ok: true, track });
  } catch (err) {
    console.warn('[music] no track available:', err.message);
    res.status(503).json({ ok: false, error: 'Music is unavailable right now. We will try again shortly.' });
  }
});

// ═══════════════════════════════════════════════════════════════
// HEALTH
// ═══════════════════════════════════════════════════════════════
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'MIAS LITE MDX Official Session Generator',
    status: 'operational',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    activePairings: activeCount(),
    storedSessions: listSessions().length,
    version: staleGuard.status()
  });
});

// Lightweight endpoint the keep-alive pinger (or UptimeRobot / cron-job.org) hits.
app.get(['/api/ping', '/ping', '/healthz'], (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, alive: true, timestamp: new Date().toISOString(), uptimeSeconds: Math.floor(process.uptime()), keepAlive: keepAlive.status() });
});

// Which commit is live, and whether the deploy branch has moved ahead of it.
app.get('/api/version', (req, res) => {
  res.json({ ok: true, ...staleGuard.status() });
});

// ═══════════════════════════════════════════════════════════════
// SESSION LOOKUP API
// ═══════════════════════════════════════════════════════════════
app.get(['/session/:id', '/api/session/:id'], (req, res) => {
  const sessionData = getSession(req.params.id);
  if (!sessionData || !sessionData.creds) {
    return res.status(404).json({
      ok: false,
      error: 'Session not found or expired. Please generate a fresh session.'
    });
  }
  return res.json({
    ok: true,
    sessionId: sessionData.sessionId,
    phoneNumber: sessionData.phoneNumber,
    createdAt: sessionData.createdAt,
    creds: sessionData.creds
  });
});

app.delete('/api/session/:id', (req, res) => {
  const sessionId = req.params.id;
  if (deleteSession(sessionId)) {
    return res.json({ ok: true, message: `Session ${sessionId} revoked and erased.` });
  }
  return res.status(404).json({ ok: false, error: 'Session not found.' });
});

// ═══════════════════════════════════════════════════════════════
// PAIRING CODE
// ═══════════════════════════════════════════════════════════════
app.post('/api/pair/request', async (req, res) => {
  const cleanNumber = String(req.body?.number || '').replace(/[^0-9]/g, '');
  if (cleanNumber.length < 9 || cleanNumber.length > 15) {
    return res.status(400).json({
      ok: false,
      error: 'Enter your number with country code and no + or spaces, for example 2348012345678.'
    });
  }
  if (activeCount() >= MAX_ACTIVE) {
    return res.status(503).json({ ok: false, error: 'Too many links in progress. Please try again in a minute.' });
  }

  // A new code for a number replaces any unfinished one. Parallel code requests
  // for the same number make WhatsApp reject all of them.
  for (const other of activePairings.values()) {
    if (other.type === 'pair' && other.number === cleanNumber && !other.finishedAt && !other.registeredAt) {
      cancelTracker(other);
    }
  }

  const t = createTracker('pair', cleanNumber);
  t.platform = normalizePlatform(req.body?.platform);
  t.deliveryTarget = normalizeDeliveryTarget(req.body?.deliveryTarget);
  activePairings.set(t.requestId, t);

  try {
    await launchSocket(t);
    const code = await requestPairingCodeWithRetry(t, cleanNumber);
    if (t.finishedAt) throw new Error(t.error || 'Pairing was cancelled.');

    const formatted = String(code).match(/.{1,4}/g)?.join('-') || String(code);
    t.code = formatted;
    setStatus(t, 'awaiting_approval');
    return res.json({
      ok: true,
      requestId: t.requestId,
      code: formatted,
      deliveryTarget: t.deliveryTarget,
      platform: t.platform,
      expiresAt: t.deadlineAt
    });
  } catch (err) {
    log(t, `pairing request failed: ${err.message}`);
    failTracker(t, `Could not create a code: ${err.message}`);
    const userMessage = err.message && !err.message.includes('Could not create a pairing code')
      ? err.message
      : 'WhatsApp did not return a code. Check the number and try again.';
    return res.status(400).json({
      ok: false,
      error: userMessage
    });
  }
});

app.get('/api/pair/status/:requestId', (req, res) => {
  const t = activePairings.get(req.params.requestId);
  if (!t) {
    return res.status(404).json({ ok: false, expired: true, error: 'This code expired. Get a new one.' });
  }
  t.lastPolledAt = Date.now();
  return res.json(trackerResponse(t));
});

app.delete('/api/pair/:requestId', (req, res) => {
  const t = activePairings.get(req.params.requestId);
  if (t) cancelTracker(t);
  res.json({ ok: true });
});

// ═══════════════════════════════════════════════════════════════
// QR CODE
// ═══════════════════════════════════════════════════════════════
app.get('/api/qr/request', async (req, res) => {
  if (activeCount() >= MAX_ACTIVE) {
    return res.status(503).json({ ok: false, error: 'Too many links in progress. Please try again in a minute.' });
  }

  const t = createTracker('qr');
  t.platform = normalizePlatform(req.query?.platform || req.body?.platform);
  t.deliveryTarget = normalizeDeliveryTarget(req.query?.deliveryTarget || req.body?.deliveryTarget);
  activePairings.set(t.requestId, t);

  try {
    await launchSocket(t);
    const start = Date.now();
    while (!t.qr && !t.finishedAt && Date.now() - start < QR_FIRST_WAIT_MS) {
      await sleep(200);
    }

    if (!t.qr) {
      failTracker(t, 'QR code generation timed out. Please try again.');
      return res.status(504).json({ ok: false, error: t.error });
    }

    return res.json({
      ok: true,
      requestId: t.requestId,
      deliveryTarget: t.deliveryTarget,
      platform: t.platform,
      qr: t.qr,
      qrExpiresAt: t.qrExpiresAt
    });
  } catch (err) {
    failTracker(t, `QR setup failed: ${err.message}`);
    return res.status(500).json({ ok: false, error: 'Could not create a QR code. Please try again.' });
  }
});

app.get('/api/qr/status/:requestId', (req, res) => {
  const t = activePairings.get(req.params.requestId);
  if (!t) {
    return res.status(404).json({ ok: false, expired: true, error: 'This QR code expired. Get a new one.' });
  }
  t.lastPolledAt = Date.now();
  return res.json(trackerResponse(t));
});

app.delete('/api/qr/:requestId', (req, res) => {
  const t = activePairings.get(req.params.requestId);
  if (t) cancelTracker(t);
  res.json({ ok: true });
});

// ═══════════════════════════════════════════════════════════════
// PANEL STARTER ZIP DOWNLOAD
// ═══════════════════════════════════════════════════════════════
app.get(['/api/panel/file', '/api/panel/file/:sessionId'], (req, res) => {
  const rawSession = req.params.sessionId || req.query.sessionId || req.query.session || '';
  if (!rawSession) {
    return res.status(400).json({ ok: false, error: 'Session ID is required to generate index.js.' });
  }

  try {
    const fileContent = buildPanelIndexScript(rawSession);
    const fileBuf = Buffer.from(fileContent, 'utf-8');
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="index.js"');
    res.setHeader('Content-Length', fileBuf.length);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    return res.end(fileBuf);
  } catch (err) {
    console.error('[PANEL FILE DOWNLOAD ERROR]', err.message);
    return res.status(500).json({ ok: false, error: 'Could not generate index.js file.' });
  }
});

app.get(['/api/panel/download', '/api/panel/download/:sessionId'], (req, res) => {
  const rawSession = req.params.sessionId || req.query.sessionId || req.query.session || '';
  if (!rawSession) {
    return res.status(400).json({ ok: false, error: 'Session ID is required to generate the starter file.' });
  }

  if (req.query.format === 'file') {
    try {
      const fileContent = buildPanelIndexScript(rawSession);
      const fileBuf = Buffer.from(fileContent, 'utf-8');
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="index.js"');
      res.setHeader('Content-Length', fileBuf.length);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      return res.end(fileBuf);
    } catch (err) {
      return res.status(500).json({ ok: false, error: 'Could not generate index.js file.' });
    }
  }

  try {
    const zipBuf = generatePanelZip(rawSession);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="MIAS-LITE-MDX-panel.zip"');
    res.setHeader('Content-Length', zipBuf.length);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    return res.end(zipBuf);
  } catch (err) {
    console.error('[PANEL ZIP DOWNLOAD ERROR]', err.message);
    return res.status(500).json({ ok: false, error: 'Could not generate panel zip.' });
  }
});

// ═══════════════════════════════════════════════════════════════
// START
// ═══════════════════════════════════════════════════════════════
process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED REJECTION]', reason?.message || reason);
});
process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION]', err?.message || err);
});

// Keeps the live site on the newest commit; only redeploys while no pairing is running.
const staleGuard = createStaleGuard({ cwd: __dirname, isIdle: () => activeCount() === 0 });

// Pings our own public URL so free hosts like Render don't put the site to sleep.
const keepAlive = createKeepAlive();

app.listen(PORT, async () => {
  console.log(`[MIAS-SESSION] Session generator online on port ${PORT}`);
  staleGuard.start();
  keepAlive.start();
  try {
    const B = await loadBaileys();
    resolveWaVersion(B).catch(() => {});
  } catch {}
});
