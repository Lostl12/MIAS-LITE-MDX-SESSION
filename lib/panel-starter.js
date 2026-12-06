import zlib from 'zlib';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const TEMPLATE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'panel-starter-template.cjs');
const DEFAULT_BOT_REPO = 'https://github.com/precious125588/MIAS-LITE-MDX.git';
let cachedTemplate = null;
function starterTemplate() {
  cachedTemplate ??= fs.readFileSync(TEMPLATE_PATH, 'utf8');
  return cachedTemplate;
}

function makeCrcTable() {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = ((c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1));
    }
    table[i] = c >>> 0;
  }
  return table;
}

const crcTable = makeCrcTable();

function crc32(buf) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ buf[i]) & 0xFF];
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

/**
 * Creates a valid ZIP archive Buffer in pure Node.js (zero dependencies)
 * @param {Array<{name: string, content: string|Buffer}>} files
 * @returns {Buffer}
 */
export function createZipBuffer(files) {
  const localHeaders = [];
  const centralHeaders = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf-8');
    const rawData = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, 'utf-8');
    const compressed = zlib.deflateRawSync(rawData);
    const uncompressedSize = rawData.length;
    const compressedSize = compressed.length;
    const crc = crc32(rawData);

    // Local file header (30 bytes + name)
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0); // signature
    local.writeUInt16LE(20, 4);         // version needed (2.0)
    local.writeUInt16LE(0, 6);          // flags
    local.writeUInt16LE(8, 8);          // compression (8 = deflate)
    local.writeUInt16LE(0, 10);         // time
    local.writeUInt16LE(0x21, 12);      // date (1980-01-01)
    local.writeUInt32LE(crc, 14);       // crc-32
    local.writeUInt32LE(compressedSize, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localHeaders.push(local, compressed);

    // Central directory header (46 bytes + name)
    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);       // version made by
    central.writeUInt16LE(20, 6);       // version needed
    central.writeUInt16LE(0, 8);        // flags
    central.writeUInt16LE(8, 10);       // compression
    central.writeUInt16LE(0, 12);       // time
    central.writeUInt16LE(0x21, 14);    // date (1980-01-01)
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressedSize, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);       // extra field length
    central.writeUInt16LE(0, 32);       // file comment length
    central.writeUInt16LE(0, 34);       // disk number start
    central.writeUInt16LE(0, 36);       // internal file attributes
    central.writeUInt32LE(0, 38);       // external file attributes
    central.writeUInt32LE(offset, 42);  // relative offset of local header
    nameBuf.copy(central, 46);

    centralHeaders.push(central);
    offset += local.length + compressed.length;
  }

  const centralDirSize = centralHeaders.reduce((acc, h) => acc + h.length, 0);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(files.length, 8);
  endRecord.writeUInt16LE(files.length, 10);
  endRecord.writeUInt32LE(centralDirSize, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localHeaders, ...centralHeaders, endRecord]);
}

/**
 * Builds the auto-clone panel index.js script prefilled with SESSION_ID.
 * The script lives in panel-starter-template.cjs.
 */
export function buildPanelIndexScript(sessionId, botRepo = DEFAULT_BOT_REPO) {
  const esc = (v) => String(v || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/[\r\n]/g, '');
  return starterTemplate()
    .split('__MIAS_SESSION_ID__').join(esc(sessionId))
    .split('__MIAS_REPO_URL__').join(esc(botRepo));
}

/**
 * package.json shipped next to index.js. Pterodactyl Node.js eggs run
 * `npm install` when it exists, which puts TypeScript 5 in the server folder.
 * Their locked startup command runs every file through ts-node, and ts-node
 * crashes with "reading 'fileExists'" when it can only find TypeScript 7.
 */
export function buildPanelPackageJson() {
  return JSON.stringify({
    name: 'mias-lite-mdx-panel',
    version: '1.0.0',
    private: true,
    description: 'MIAS LITE MDX panel starter. Start file: index.js',
    type: 'commonjs',
    main: 'index.js',
    scripts: { start: 'node index.js' },
    dependencies: { typescript: '5.9.3' },
    engines: { node: '>=20' }
  }, null, 2) + '\n';
}

/** Makes ts-node only strip types (no type checking) on panels that use it. */
export function buildPanelTsconfig() {
  return JSON.stringify({
    'ts-node': { transpileOnly: true },
    compilerOptions: {
      module: 'commonjs',
      target: 'es2022',
      allowJs: false,
      skipLibCheck: true,
      esModuleInterop: true
    },
    exclude: ['bot', 'node_modules']
  }, null, 2) + '\n';
}

export const PANEL_README = `MIAS LITE MDX - PANEL SETUP
===========================

1. Upload MIAS-LITE-MDX-panel.zip to your panel's Files page.
2. Tap the zip -> Unarchive (it gives index.js, package.json, tsconfig.json).
3. Startup tab: set MAIN FILE (startup file) to index.js
   Docker image: Node 20 or newer.
4. Press START.

The starter downloads the bot, writes your SESSION_ID, installs everything and
starts the bot. The first start takes a few minutes while packages install.

VPS: run  npm install && node index.js  in this folder.
`;

/**
 * Generates the complete zip file Buffer for Panel deployment
 * @param {string} sessionId
 * @param {string} botRepo
 * @returns {Buffer}
 */
export function generatePanelZip(sessionId, botRepo = DEFAULT_BOT_REPO) {
  return createZipBuffer([
    { name: 'index.js', content: buildPanelIndexScript(sessionId, botRepo) },
    { name: 'package.json', content: buildPanelPackageJson() },
    { name: 'tsconfig.json', content: buildPanelTsconfig() }
  ]);
}
