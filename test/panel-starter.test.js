import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'zlib';
import { generatePanelZip, buildPanelIndexScript, buildPanelPackageJson, buildPanelTsconfig } from '../lib/panel-starter.js';

test('buildPanelIndexScript injects session id and bot repo', () => {
  const script = buildPanelIndexScript('MIAS_LITE_MDX~my_special_token');
  assert.ok(script.includes("const SESSION_ID = 'MIAS_LITE_MDX~my_special_token';"));
  assert.ok(script.includes("https://github.com/precious125588/MIAS-LITE-MDX.git"));
  assert.ok(script.includes("'git'"));
  assert.ok(script.includes("'clone'"));
  assert.ok(script.includes("'npm'"));
  assert.ok(script.includes("'start'"));
});

test('generatePanelZip ships index.js with package.json and tsconfig.json for ts-node panels', () => {
  const zip = generatePanelZip('MIAS_LITE_MDX~test_credentials_string');
  assert.ok(Buffer.isBuffer(zip));
  assert.ok(zip.length > 500);

  // Validate ZIP header signature (PK\x03\x04)
  assert.equal(zip.readUInt32LE(0), 0x04034b50);

  const str = zip.toString('binary');
  assert.ok(str.includes('index.js'));
  assert.ok(str.includes('package.json'));
  assert.ok(str.includes('tsconfig.json'));
});

test('panel package.json pins TypeScript 5 so ts-node does not crash on TypeScript 7', () => {
  const pkg = JSON.parse(buildPanelPackageJson());
  assert.equal(pkg.main, 'index.js');
  assert.equal(pkg.type, 'commonjs');
  assert.match(pkg.dependencies.typescript, /^5\./);
  const ts = JSON.parse(buildPanelTsconfig());
  assert.equal(ts['ts-node'].transpileOnly, true);
});

test('panel starter uses the panel port and never runs the bot through ts-node', () => {
  const script = buildPanelIndexScript('MIAS_LITE_MDX~port_test');
  assert.ok(script.includes('process.env.SERVER_PORT'));
  assert.ok(script.includes('cleanNodeOptions'));
  assert.ok(script.includes('codeload.github.com'));
});

test('panel zip files can be decompressed and read without corruption', () => {
  const sampleToken = 'MIAS_LITE_MDX~token_with_symbols_+/==';
  const zip = generatePanelZip(sampleToken);

  // Read local file header 1
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  const nameLen = zip.readUInt16LE(26);
  const extraLen = zip.readUInt16LE(28);
  const compSize = zip.readUInt32LE(18);
  const dataStart = 30 + nameLen + extraLen;
  const compressedData = zip.subarray(dataStart, dataStart + compSize);

  const decompressed = zlib.inflateRawSync(compressedData).toString('utf-8');
  assert.ok(decompressed.includes(sampleToken));
});


test('panel starter installs a complete dependency tree once before bot startup', () => {
  const script = buildPanelIndexScript('MIAS_LITE_MDX~install_test');
  assert.ok(script.includes("'scripts/robust-install.sh'"));
  assert.ok(script.includes('complete locked dependency tree'));
  assert.ok(!script.includes('Installing \${mod.spec}'));
  assert.ok(!script.includes("'--no-package-lock'"));
  assert.ok(!script.includes("'BOT_MEMORY_LIMIT_MB'"));
});
