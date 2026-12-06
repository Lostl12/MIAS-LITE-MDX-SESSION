import { generatePanelZip } from './panel-starter.js';

export const PANEL_ZIP_NAME = 'MIAS-LITE-MDX-panel.zip';
export const PANEL_STEPS = '*MIAS LITE MDX · Panel*\n\n1. Upload this zip to your panel Files\n2. Tap it → Unarchive\n3. Startup → Main file: index.js\n4. Press START';

const DELIVERY_TARGETS = new Set(['dm', 'browser']);
const PLATFORMS = new Set(['panel', 'railway', 'heroku']);
export const RAILWAY_DEPLOY_URL = 'https://railway.com/new';
export const HEROKU_DEPLOY_URL = 'https://dashboard.heroku.com/new?template=https://github.com/precious125588/MIAS-LITE-MDX';

// Where the finished session goes: the user's WhatsApp DM or only this browser page.
export function normalizeDeliveryTarget(value) {
  const v = String(value || '').toLowerCase().trim();
  return DELIVERY_TARGETS.has(v) ? v : 'dm';
}

export function normalizePlatform(value) {
  const v = String(value || '').toLowerCase().trim();
  return PLATFORMS.has(v) ? v : 'panel';
}

// Keep the linked socket alive after the session is ready so the phone can finish
// pushing the initial history/app-state sync. Closing it early leaves the phone on
// "Syncing" for the next device that uses the session.
export const POST_LINK_MIN_MS = 45_000;
export const POST_LINK_IDLE_MS = 20_000;
export const POST_LINK_NO_HISTORY_MS = 60_000;
export const POST_LINK_MAX_MS = 180_000;

export function postLinkSyncDecision({ elapsedMs, recentComplete, msSinceLastHistory }) {
  if (elapsedMs >= POST_LINK_MAX_MS) return 'close';
  if (elapsedMs < POST_LINK_MIN_MS) return 'wait';
  if (recentComplete) return 'close';
  if (msSinceLastHistory == null) return elapsedMs >= POST_LINK_NO_HISTORY_MS ? 'close' : 'wait';
  return msSinceLastHistory >= POST_LINK_IDLE_MS ? 'close' : 'wait';
}

// What goes to the DM depends on the deployment the user picked.
export function buildDmPayloads(platform, sessionToken) {
  const plat = normalizePlatform(platform);
  if (plat === 'panel') {
    return [{
      document: generatePanelZip(sessionToken),
      mimetype: 'application/zip',
      fileName: PANEL_ZIP_NAME,
      caption: PANEL_STEPS
    }];
  }
  const isRailway = plat === 'railway';
  const steps = isRailway
    ? `*MIAS LITE MDX · Railway*\n\n1. Open ${RAILWAY_DEPLOY_URL}\n2. Deploy the MIAS-LITE-MDX repo\n3. Add variable SESSION_ID = the session above\n4. Deploy`
    : `*MIAS LITE MDX · Heroku*\n\n1. Open ${HEROKU_DEPLOY_URL}\n2. Paste the session above into SESSION_ID\n3. Click Deploy App`;
  return [{ text: sessionToken }, { text: steps }];
}

