'use strict';
/**
 * android-companion-patch.cjs
 *
 * Makes Baileys link as an ANDROID companion that WhatsApp still accepts with a
 * pairing code, so personal WhatsApp keeps delivering view-once media to the bot.
 *
 * Why: since WhatsApp's November 2026 change, personal accounts stop sending
 * view-once media to web/browser-class linked devices (Baileys issue #2930).
 * Linking as Android (DeviceProps.platformType = ANDROID_PHONE) restores it, but
 * the stock Android preset sends companion_platform_id=9 / "Android (13)" in the
 * pairing-code request, which WhatsApp rejects with "Couldn't link device".
 *
 * What this patch changes (only when browser[1] === 'Android'):
 *  1. Pairing code + QR: companion platform id -> Chrome (1),
 *     companion_platform_display -> "Chrome (Mac OS)"  (the only values WhatsApp
 *     accepts in the pairing-code request; see Baileys PR #2393 / #2559).
 *  2. Registration and every later login use the SAME Android UserAgent. An earlier
 *     version registered with the MACOS UserAgent and then logged in as Android
 *     (including the restart right after the phone approves the code). WhatsApp
 *     treats that identity switch as a conflict and drops the new device, which is
 *     what made most links end in "Couldn't link device". The device is registered
 *     as ANDROID_PHONE, so it shows as "Android" and receives view-once media.
 *  3. WA_ANDROID_UA=macos switches registration AND logins to the MACOS UserAgent
 *     together (never one without the other). The pairing site sets this by default
 *     (lib/pairing-browser.js): an ANDROID UserAgent ties the new device to normal
 *     WhatsApp, so WhatsApp Business phones reject it with "Use the same app on both
 *     devices", while the web UserAgent is accepted by both apps.
 *
 * Idempotent: every edit is guarded by a marker and re-running is a no-op.
 */
const fs = require('fs');
const path = require('path');

const MARK = '__MIAS_ANDROID_COMPANION__';

function edit(file, steps, log) {
  if (!fs.existsSync(file)) return { file, status: 'missing' };
  let code = fs.readFileSync(file, 'utf8');
  if (code.includes(MARK)) return { file, status: 'already' };
  for (const [name, from, to] of steps) {
    if (typeof from === 'string' ? !code.includes(from) : !from.test(code)) {
      log(`[android-companion] pattern "${name}" not found in ${file}; left unpatched`);
      return { file, status: 'pattern_missing', step: name };
    }
    code = code.replace(from, to);
  }
  fs.writeFileSync(file, `/* ${MARK} */\n` + code, 'utf8');
  return { file, status: 'patched' };
}

// A short-lived version of this script made logins use the MACOS UserAgent.
// Put any Baileys copy it patched back on the Android login identity (idempotent).
const MACOS_LOGIN_UA = "String(process.env.WA_ANDROID_UA || '').toLowerCase() !== 'android'";
const ANDROID_LOGIN_UA = "String(process.env.WA_ANDROID_UA || '').toLowerCase() === 'macos'";

function restoreAndroidLogin(dir, log = console.log) {
  const file = path.join(dir, 'lib', 'Utils', 'validate-connection.js');
  if (!fs.existsSync(file)) return { file, status: 'missing' };
  const code = fs.readFileSync(file, 'utf8');
  if (!code.includes(MARK) || !code.includes(MACOS_LOGIN_UA)) return { file, status: 'already' };
  fs.writeFileSync(file, code.split(MACOS_LOGIN_UA).join(ANDROID_LOGIN_UA), 'utf8');
  log('[android-companion] logins restored to the Android identity: ' + file);
  return { file, status: 'patched' };
}

// Older versions of this script registered the device with the MACOS UserAgent while
// logins used Android. Put already-patched Baileys copies on one identity (idempotent).
const MIXED_REGISTRATION = 'getClientPayload({ ...config, __miasRegistration: true })';

function alignRegistrationIdentity(dir, log = console.log) {
  const file = path.join(dir, 'lib', 'Utils', 'validate-connection.js');
  if (!fs.existsSync(file)) return { file, status: 'missing' };
  const code = fs.readFileSync(file, 'utf8');
  if (!code.includes(MIXED_REGISTRATION)) return { file, status: 'already' };
  fs.writeFileSync(file, code.split(MIXED_REGISTRATION).join('getClientPayload(config)'), 'utf8');
  log('[android-companion] registration now uses the same identity as logins: ' + file);
  return { file, status: 'patched' };
}

function patchBaileysDir(dir, log = console.log) {
  const results = [restoreAndroidLogin(dir, log)];

  // 1) Companion platform id used by the pairing-code request and the QR link.
  results.push(edit(path.join(dir, 'lib', 'Utils', 'companion-reg-client-utils.js'), [[
    'android-platform-id',
    'export const getCompanionWebClientType = ([os, browserName]) => {',
    `export const getCompanionWebClientType = ([os, browserName]) => {
    if (String(browserName || '').toLowerCase() === 'android') {
        return CompanionWebClientType.CHROME;
    }`
  ]], log));

  // 2) Display string in the pairing-code request.
  results.push(edit(path.join(dir, 'lib', 'Socket', 'socket.js'), [[
    'android-platform-display',
    /content:\s*`\$\{browser\[1\]\} \(\$\{browser\[0\]\}\)`/,
    "content: (String(browser[1] || '').toLowerCase() === 'android' ? 'Chrome (Mac OS)' : `${browser[1]} (${browser[0]})`)"
  ]], log));

  // 3) UserAgent: Android for registration and logins alike (MACOS for both with WA_ANDROID_UA=macos).
  results.push(edit(path.join(dir, 'lib', 'Utils', 'validate-connection.js'), [
    [
      'useragent-platform',
      /platform:\s*config\.browser\[1\]\.toLocaleLowerCase\(\)\.includes\('android'\)\s*\?\s*proto\.ClientPayload\.UserAgent\.Platform\.ANDROID\s*:\s*proto\.ClientPayload\.UserAgent\.Platform\.WEB,/,
      `platform: config.browser[1].toLocaleLowerCase().includes('android')
            ? ((config.__miasRegistration || String(process.env.WA_ANDROID_UA || '').toLowerCase() === 'macos')
                ? proto.ClientPayload.UserAgent.Platform.MACOS
                : proto.ClientPayload.UserAgent.Platform.ANDROID)
            : proto.ClientPayload.UserAgent.Platform.WEB,`
    ],
    [
      'webinfo',
      "if (!config.browser[1].toLocaleLowerCase().includes('android')) {\n        payload.webInfo = getWebInfo(config);",
      "if (!config.browser[1].toLocaleLowerCase().includes('android') || config.__miasRegistration || String(process.env.WA_ANDROID_UA || '').toLowerCase() === 'macos') {\n        payload.webInfo = getWebInfo(config);"
    ]
  ], log));

  results.push(alignRegistrationIdentity(dir, log));
  return results;
}

function candidateDirs(roots) {
  const out = [];
  for (const root of roots) {
    for (const rel of [
      ['node_modules', '@whiskeysockets', 'baileys'],
      ['node_modules', '@itsliaaa', 'baileys'],
      ['mias', 'node_modules', '@whiskeysockets', 'baileys'],
      ['mias', 'node_modules', '@itsliaaa', 'baileys']
    ]) {
      const dir = path.join(root, ...rel);
      if (fs.existsSync(path.join(dir, 'package.json')) && !out.includes(fs.realpathSync(dir))) {
        out.push(fs.realpathSync(dir));
      }
    }
  }
  return out;
}

function applyAndroidCompanionPatch(roots = [process.cwd()], log = console.log) {
  const dirs = candidateDirs(roots);
  const summary = [];
  for (const dir of dirs) {
    const res = patchBaileysDir(dir, log);
    const ok = res.every((r) => r.status === 'patched' || r.status === 'already');
    summary.push({ dir, ok, res });
    log(`[android-companion] ${ok ? 'ready' : 'INCOMPLETE'}: ${dir}`);
  }
  return summary;
}

module.exports = { applyAndroidCompanionPatch, patchBaileysDir, restoreAndroidLogin, alignRegistrationIdentity, MARK };

if (require.main === module) {
  const summary = applyAndroidCompanionPatch([path.resolve(__dirname, '..'), process.cwd()]);
  process.exit(summary.length && summary.every((s) => s.ok) ? 0 : 1);
}
