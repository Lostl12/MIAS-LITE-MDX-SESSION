import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SESSIONS_DIR = process.env.SESSION_STORE_DIR
  ? path.resolve(process.env.SESSION_STORE_DIR)
  : path.join(__dirname, 'sessions');
if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

export function generateShortSessionId(prefix = 'MIAS_LITE_MDX~') {
  // Compact, high-entropy short session identifier (10 random base62 characters)
  const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz';
  const bytes = crypto.randomBytes(10);
  let id = '';
  for (let i = 0; i < 10; i++) {
    id += chars[bytes[i] % chars.length];
  }
  return `${prefix}${id}`;
}

export function saveSession(sessionId, credsData, phoneNumber = '') {
  try {
    // If sessionId is very long (base64), use a sha256 hash as the file key
    const fileKey = sessionId.length > 50
      ? `hash_${crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 32)}`
      : sessionId.replace(/[^a-zA-Z0-9_\-~]/g, '_');

    const filePath = path.join(SESSIONS_DIR, `${fileKey}.json`);
    let createdAt = new Date().toISOString();
    try {
      if (fs.existsSync(filePath)) {
        const previous = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (previous.createdAt) createdAt = previous.createdAt;
      }
    } catch {}
    const payload = {
      sessionId,
      phoneNumber: String(phoneNumber || '').replace(/[^0-9]/g, ''),
      createdAt,
      creds: credsData
    };
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
    return { ok: true, sessionId, filePath };
  } catch (err) {
    console.error(`[sessionStore] Failed to save session:`, err.message);
    return { ok: false, error: err.message };
  }
}

export function getSession(sessionId) {
  try {
    if (!sessionId) return null;
    const cleanId = String(sessionId).trim();

    // 1. Direct base64 decode if the session ID carries creds inline
    // Supports any prefix format: MIAS_LITE_MDX~, JUST_X~, MIAS~, or raw base64
    let base64Candidate = cleanId;
    if (cleanId.includes('~')) {
      base64Candidate = cleanId.slice(cleanId.indexOf('~') + 1);
    } else if (/^[A-Za-z0-9_\-]+[~_:-]/i.test(cleanId)) {
      base64Candidate = cleanId.replace(/^[A-Za-z0-9_\-]+[~_:-]/i, '');
    }

    try {
      let norm = base64Candidate.trim().replace(/^["']+|["']+$/g, '').replace(/-/g, '+').replace(/_/g, '/');
      const pad = norm.length % 4;
      if (pad) norm += '='.repeat(4 - pad);
      const decoded = Buffer.from(norm, 'base64').toString('utf8');
      if (decoded.includes('{') && decoded.includes('}')) {
        const parsed = JSON.parse(decoded);
        const creds = parsed.creds || parsed;
        if (creds && (creds.noiseKey || creds.me || creds.registrationId || creds.signedIdentityKey)) {
          return {
            sessionId: cleanId,
            phoneNumber: creds.me?.id ? String(creds.me.id).split('@')[0].split(':')[0].replace(/[^0-9]/g, '') : '',
            createdAt: new Date().toISOString(),
            creds
          };
        }
      }
    } catch {}

    // 2. Check by direct fileKey or hash in local session storage
    const fileKey = cleanId.length > 50
      ? `hash_${crypto.createHash('sha256').update(cleanId).digest('hex').slice(0, 32)}`
      : cleanId.replace(/[^a-zA-Z0-9_\-~]/g, '_');

    const filePath = path.join(SESSIONS_DIR, `${fileKey}.json`);
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }

    // Fallback: search all files in SESSIONS_DIR
    const files = fs.readdirSync(SESSIONS_DIR);
    for (const f of files) {
      if (f.endsWith('.json')) {
        try {
          const item = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8'));
          if (item.sessionId === cleanId) return item;
        } catch {}
      }
    }

    return null;
  } catch (err) {
    console.error(`[sessionStore] Failed to read session ${sessionId}:`, err.message);
    return null;
  }
}

export function deleteSession(sessionId) {
  try {
    if (!sessionId) return false;
    const cleanId = String(sessionId).trim();
    const fileKey = cleanId.length > 50
      ? `hash_${crypto.createHash('sha256').update(cleanId).digest('hex').slice(0, 32)}`
      : cleanId.replace(/[^a-zA-Z0-9_\-~]/g, '_');

    const filePath = path.join(SESSIONS_DIR, `${fileKey}.json`);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
    return false;
  } catch (err) {
    return false;
  }
}

export function listSessions() {
  try {
    const files = fs.readdirSync(SESSIONS_DIR);
    return files
      .filter(f => f.endsWith('.json'))
      .map(f => {
        try {
          const content = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8'));
          return {
            sessionId: content.sessionId,
            phoneNumber: content.phoneNumber,
            createdAt: content.createdAt
          };
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}
