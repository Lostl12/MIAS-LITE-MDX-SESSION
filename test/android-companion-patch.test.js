import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';

const require = createRequire(import.meta.url);
const { patchBaileysDir } = require('../scripts/android-companion-patch.cjs');
const installed = path.resolve('node_modules', '@whiskeysockets', 'baileys');
const hasBaileys = fs.existsSync(path.join(installed, 'package.json'));

test('android companion patch: pairing code is accepted, device registers as Android', { skip: !hasBaileys && 'baileys not installed' }, async () => {
  // Work on a copy so the test never depends on the startup patch having run.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-'));
  const copy = path.join(tmp, 'node_modules', '@whiskeysockets', 'baileys');
  fs.cpSync(installed, copy, { recursive: true, dereference: true });
  fs.symlinkSync(path.resolve('node_modules'), path.join(copy, 'node_modules'), 'dir');

  const first = patchBaileysDir(copy, () => {});
  assert.ok(first.every((r) => r.status === 'patched' || r.status === 'already'), JSON.stringify(first));
  const again = patchBaileysDir(copy, () => {});
  assert.ok(again.every((r) => r.status === 'already'), 'patch must be idempotent');

  const url = (p) => pathToFileURL(path.join(copy, p)).href;
  const { proto } = await import(url('WAProto/index.js'));
  const vc = await import(url('lib/Utils/validate-connection.js'));
  const crc = await import(url('lib/Utils/companion-reg-client-utils.js'));
  const { initAuthCreds } = await import(url('lib/Utils/auth-utils.js'));
  const socketSrc = fs.readFileSync(path.join(copy, 'lib/Socket/socket.js'), 'utf8');

  const browser = ['13', 'Android', ''];
  const cfg = { version: [2, 3000, 1], browser, countryCode: 'US', syncFullHistory: false };

  // Pairing-code request: only canonical web values are accepted by WhatsApp.
  assert.equal(crc.getCompanionPlatformId(browser), '1');
  assert.match(socketSrc, /'android' \? 'Chrome \(Mac OS\)'/);

  // Registration uses the same Android identity as every later login (a switch makes
  // WhatsApp drop the new device), and the device itself is ANDROID_PHONE.
  const reg = vc.generateRegistrationNode(initAuthCreds(), cfg);
  assert.equal(reg.userAgent.platform, proto.ClientPayload.UserAgent.Platform.ANDROID);
  assert.ok(!reg.webInfo);
  const props = proto.DeviceProps.decode(reg.devicePairingData.deviceProps);
  assert.equal(props.platformType, proto.DeviceProps.PlatformType.ANDROID_PHONE);

  // Normal login keeps the Android identity.
  const login = vc.generateLoginNode('2348000000000:5@s.whatsapp.net', cfg);
  assert.equal(login.userAgent.platform, proto.ClientPayload.UserAgent.Platform.ANDROID);

  // Other browsers are untouched.
  assert.equal(crc.getCompanionPlatformId(['Mac OS', 'Safari', '17']), '6');
  const chromeReg = vc.generateRegistrationNode(initAuthCreds(), { ...cfg, browser: ['Ubuntu', 'Chrome', '22'] });
  assert.equal(chromeReg.userAgent.platform, proto.ClientPayload.UserAgent.Platform.WEB);
});

test('android companion patch: copies switched to MACOS logins go back to Android', () => {
  const { restoreAndroidLogin, MARK } = require('../scripts/android-companion-patch.cjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-macos-'));
  const file = path.join(tmp, 'lib', 'Utils', 'validate-connection.js');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const macos = "String(process.env.WA_ANDROID_UA || '').toLowerCase() !== 'android'";
  fs.writeFileSync(file, `/* ${MARK} */\nconst a = ${macos};\nconst b = ${macos};\n`);
  assert.equal(restoreAndroidLogin(tmp, () => {}).status, 'patched');
  const code = fs.readFileSync(file, 'utf8');
  assert.ok(!code.includes(macos));
  assert.equal(code.split("toLowerCase() === 'macos'").length - 1, 2);
  assert.equal(restoreAndroidLogin(tmp, () => {}).status, 'already');
});

test('android companion patch: copies that registered as MACOS get the login identity', () => {
  const { alignRegistrationIdentity, MARK } = require('../scripts/android-companion-patch.cjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-reg-'));
  const file = path.join(tmp, 'lib', 'Utils', 'validate-connection.js');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `/* ${MARK} */\nconst registerPayload = {\n        ...getClientPayload({ ...config, __miasRegistration: true }),\n};\n`);
  assert.equal(alignRegistrationIdentity(tmp, () => {}).status, 'patched');
  const code = fs.readFileSync(file, 'utf8');
  assert.ok(!code.includes('__miasRegistration: true'));
  assert.ok(code.includes('...getClientPayload(config),'));
  assert.equal(alignRegistrationIdentity(tmp, () => {}).status, 'already');
});

test('pairing site links with the web identity so WhatsApp Business phones accept it', { skip: !hasBaileys && 'baileys not installed' }, async () => {
  const { applyPairingIdentityDefault } = await import('../lib/pairing-browser.js');
  const env = {};
  assert.equal(applyPairingIdentityDefault(env), 'macos');
  assert.equal(applyPairingIdentityDefault({ WA_ANDROID_UA: 'android' }), 'android');
  assert.equal(applyPairingIdentityDefault({ WA_ANDROID_UA: 'junk' }), 'macos');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-web-'));
  const copy = path.join(tmp, 'node_modules', '@whiskeysockets', 'baileys');
  fs.cpSync(installed, copy, { recursive: true, dereference: true });
  fs.symlinkSync(path.resolve('node_modules'), path.join(copy, 'node_modules'), 'dir');
  patchBaileysDir(copy, () => {});
  const url = (p) => pathToFileURL(path.join(copy, p)).href;
  const { proto } = await import(url('WAProto/index.js'));
  const vc = await import(url('lib/Utils/validate-connection.js'));
  const { initAuthCreds } = await import(url('lib/Utils/auth-utils.js'));
  const cfg = { version: [2, 3000, 1], browser: ['13', 'Android', ''], countryCode: 'US', syncFullHistory: false };

  const prev = process.env.WA_ANDROID_UA;
  process.env.WA_ANDROID_UA = 'macos';
  try {
    const reg = vc.generateRegistrationNode(initAuthCreds(), cfg);
    assert.equal(reg.userAgent.platform, proto.ClientPayload.UserAgent.Platform.MACOS);
    assert.ok(reg.webInfo, 'web identity needs webInfo');
    const props = proto.DeviceProps.decode(reg.devicePairingData.deviceProps);
    assert.equal(props.platformType, proto.DeviceProps.PlatformType.ANDROID_PHONE);
    const login = vc.generateLoginNode('2348000000000:5@s.whatsapp.net', cfg);
    assert.equal(login.userAgent.platform, proto.ClientPayload.UserAgent.Platform.MACOS);
  } finally {
    if (prev === undefined) delete process.env.WA_ANDROID_UA; else process.env.WA_ANDROID_UA = prev;
  }
});
