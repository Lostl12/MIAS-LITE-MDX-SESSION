import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function patchBaileys() {
  const possiblePaths = [
    path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys'),
    path.join(process.cwd(), 'node_modules', '@whiskeysockets', 'baileys')
  ];

  let baileysDir = possiblePaths.find(p => fs.existsSync(p));
  if (!baileysDir) {
    console.warn('[PATCH-BAILEYS] node_modules/@whiskeysockets/baileys not found. Skipping patch.');
    return false;
  }

  let patchedCount = 0;

  // 1. Patch messages-recv.js (prevent premature parsing before phone enters pairing code)
  const recvPath = path.join(baileysDir, 'lib', 'Socket', 'messages-recv.js');
  if (fs.existsSync(recvPath)) {
    let content = fs.readFileSync(recvPath, 'utf8');
    if (!content.includes('primary_hello')) {
      const target = "const linkCodeCompanionReg = getBinaryNodeChild(node, 'link_code_companion_reg');";
      const replacement = `const linkCodeCompanionReg = getBinaryNodeChild(node, 'link_code_companion_reg');
                if (linkCodeCompanionReg?.attrs?.stage !== 'primary_hello') {
                    break;
                }`;
      if (content.includes(target)) {
        content = content.replace(target, replacement);
        fs.writeFileSync(recvPath, content, 'utf8');
        console.log('[PATCH-BAILEYS] ✅ Successfully patched messages-recv.js (stage check)');
        patchedCount++;
      }
    } else {
      console.log('[PATCH-BAILEYS] ℹ️ messages-recv.js already has stage check.');
      patchedCount++;
    }
  }

  // 2. Patch socket.js (fix nonce to 0x00 and ensure registration node on pairing reconnect)
  const socketPath = path.join(baileysDir, 'lib', 'Socket', 'socket.js');
  if (fs.existsSync(socketPath)) {
    let content = fs.readFileSync(socketPath, 'utf8');
    let changed = false;

    // Fix nonce: content: '0' -> content: Buffer.alloc(1)
    if (content.includes("tag: 'link_code_pairing_nonce'") && content.includes("content: '0'")) {
      content = content.replace(
        /tag:\s*'link_code_pairing_nonce',\s*attrs:\s*\{\},\s*content:\s*'0'/g,
        "tag: 'link_code_pairing_nonce', attrs: {}, content: Buffer.alloc(1)"
      );
      changed = true;
      console.log('[PATCH-BAILEYS] ✅ Successfully patched socket.js (link_code_pairing_nonce null byte)');
    }

    // Fix registration check on reconnect
    if (!content.includes('creds.pairingCode && !creds.registered')) {
      content = content.replace(
        'if (!creds.me) {',
        'if (!creds.me || (Boolean(creds.pairingCode) && !creds.registered)) {'
      );
      changed = true;
      console.log('[PATCH-BAILEYS] ✅ Successfully patched socket.js (registration node on reconnect)');
    }

    if (changed) {
      fs.writeFileSync(socketPath, content, 'utf8');
      patchedCount++;
    } else {
      console.log('[PATCH-BAILEYS] ℹ️ socket.js already patched or no changes needed.');
      patchedCount++;
    }
  }

  // 3. Patch validate-connection.js (registered = true in configureSuccessfulPairing)
  const valPath = path.join(baileysDir, 'lib', 'Utils', 'validate-connection.js');
  if (fs.existsSync(valPath)) {
    let content = fs.readFileSync(valPath, 'utf8');
    if (!content.includes('registered: true')) {
      const target = 'platform: platformNode?.attrs.name';
      if (content.includes(target)) {
        content = content.replace(
          target,
          'platform: platformNode?.attrs.name,\n        registered: true'
        );
        fs.writeFileSync(valPath, content, 'utf8');
        console.log('[PATCH-BAILEYS] ✅ Successfully patched validate-connection.js (registered: true)');
        patchedCount++;
      }
    } else {
      console.log('[PATCH-BAILEYS] ℹ️ validate-connection.js already has registered: true.');
      patchedCount++;
    }
  }

  // 4. Android companion: lets pairing codes link while the device registers as
  //    ANDROID_PHONE, which personal WhatsApp needs to deliver view-once media.
  try {
    const require = createRequire(import.meta.url);
    const { patchBaileysDir } = require('./android-companion-patch.cjs');
    const results = patchBaileysDir(baileysDir);
    const ok = results.every((r) => r.status === 'patched' || r.status === 'already');
    console.log(`[PATCH-BAILEYS] ${ok ? '✅' : '⚠️'} Android companion patch: ${results.map((r) => r.status).join(', ')}`);
    if (ok) patchedCount++;
  } catch (err) {
    console.warn('[PATCH-BAILEYS] ⚠️ Android companion patch failed:', err.message);
  }

  return patchedCount > 0;
}

if (process.argv[1] && process.argv[1].endsWith('patch-baileys.js')) {
  patchBaileys();
}
