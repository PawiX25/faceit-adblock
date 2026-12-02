'use strict';
/*
 * FACEIT AdBlock - removes ads from the FACEIT desktop client (Windows).
 *
 * `install` prepends one line to the client's main.js inside
 * %LOCALAPPDATA%\FACEIT\app-<version>\resources\app.asar:
 *
 *   try{require(<app.asar>\..\..\..\..\FACEIT-AdBlock\adblock.js).init(__dirname)}catch(e){}
 *
 * so every start of the client loads %LOCALAPPDATA%\FACEIT-AdBlock\adblock.js, which
 *  1. cancels requests to ad hosts inside the client only (session.webRequest). faceit.com
 *     treats the failed IMA SDK load as "ad blocker detected" and renders no ad components;
 *  2. adds fallback CSS on faceit.com pages for any ad slot that still shows up;
 *  3. patches newer client versions that Squirrel installs next to the running one, so the
 *     patch survives updates.
 *
 * The archive is patched in place: the new main.js is appended to the end of the file and
 * the header is rewritten with exactly the same length, so every other file keeps its bytes
 * and offsets. This also works while FACEIT has the archive open (Electron opens it with
 * write sharing; only rename/delete are blocked). The original header is saved next to the
 * archive and `uninstall` writes it back.
 *
 * CLI (system Node, or FACEIT's Electron with ELECTRON_RUN_AS_NODE=1):
 *   node adblock.js status | install | uninstall
 */

const path = require('path');
const crypto = require('crypto');
// Inside Electron, `fs` treats .asar files as directories; `original-fs` sees the raw bytes.
const fs = process.versions.electron ? require('original-fs') : require('fs');

const MARK = 'FACEIT-AdBlock';
const HOOK = 'try{require(require("path").join(__dirname,"..","..","..","..","FACEIT-AdBlock","adblock.js")).init(__dirname)}catch(e){}/*' + MARK + '*/;';
const BACKUP_SUFFIX = '.adblock-backup.json';
const LOG_FILE = path.join(__dirname, 'adblock.log');
const FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');
const FUSE_ASAR_INTEGRITY = 4; // index of EnableEmbeddedAsarIntegrityValidation in the fuse wire

// Ad serving, header bidding and ad-recovery hosts used by faceit.com.
// `*://*.example.com/*` matches example.com and all of its subdomains.
const BLOCKED_DOMAINS = [
  // Google ad stack (display + IMA video)
  'doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'googletagservices.com',
  'imasdk.googleapis.com', '2mdn.net', 'adtrafficquality.google',
  // Publift Fuse, Blockthrough (ad recovery), Confiant, server-side prebid, Primis video
  'fuseplatform.net', 'btloader.com', 'confiant-integrations.net', 'ay.delivery',
  'primis.tech', 'primis-amp.tech',
  // Prebid bidders and user sync
  'amazon-adsystem.com', 'rubiconproject.com', 'criteo.com', 'criteo.net', 'openx.net', 'openxcdn.net',
  'adform.net', 'smartadserver.com', 'lijit.com', 'creativecdn.com', 'adsafeprotected.com',
  'crwdcntrl.net', 'ingage.tech', 'aswpsdkeu.com', 'pubmatic.com', 'adnxs.com', 'casalemedia.com',
  '3lift.com', 'teads.tv', 'sharethrough.com', 'yieldmo.com', 'media.net', 'id5-sync.com',
  'onetag-sys.com', 'sonobi.com', 'adsrvr.org', 'bidswitch.net', '33across.com', 'seedtag.com',
  'richaudience.com', 'improvedigital.com', '360yield.com', 'smilewanted.com', 'moatads.com',
  'doubleverify.com', 'connectid.analytics.yahoo.com',
];
const URL_PATTERNS = BLOCKED_DOMAINS.map(d => `*://*.${d}/*`);

// Fallback only: with the ad stack blocked, faceit.com does not render these at all.
const CSS = `
[data-fuse], .fuse-slot, [id^="google_ads_iframe"], iframe[title="Advertisement"],
[class*="style__AdsBillboard"], [class*="style__Ads-"],
[class*="_adPlacementWrapper"], [class*="_removeAdsSlot"],
a[href*="cp=ad_placement"],
[draggable="true"]:has([class*="_removeAdsSlot"]),
[draggable="true"]:has(iframe[title="Advertisement"]) { display: none !important; }
`;

function log(...args) {
  try {
    const text = args.map(x => (x instanceof Error ? x.message : String(x))).join(' ');
    const line = `[${new Date().toISOString()}] ${text}\n`;
    let size = 0;
    try { size = fs.statSync(LOG_FILE).size; } catch {}
    if (size > 256 * 1024) fs.writeFileSync(LOG_FILE, line); else fs.appendFileSync(LOG_FILE, line);
  } catch {}
}

/* ------------------------------- asar format ------------------------------ */
// [uint32 4][uint32 headerSize] then a pickle of headerSize bytes:
// [uint32 payloadSize][int32 jsonLength][json][padding to 4 bytes]; file data follows.

function readExact(fd, length, position) {
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const n = fs.readSync(fd, buf, done, length - done, position + done);
    if (n === 0) throw new Error('unexpected end of file');
    done += n;
  }
  return buf;
}

function parseHeader(raw) {
  if (raw.length < 16 || raw.readUInt32LE(0) !== 4) throw new Error('not an asar archive');
  const headerSize = raw.readUInt32LE(4);
  const jsonLength = raw.readInt32LE(12);
  if (raw.length !== 8 + headerSize || jsonLength <= 0 || jsonLength > headerSize - 8) throw new Error('corrupt asar header');
  return { raw, header: JSON.parse(raw.toString('utf8', 16, 16 + jsonLength)), dataStart: 8 + headerSize, capacity: headerSize - 8 };
}

function readHeader(fd) {
  return parseHeader(readExact(fd, 8 + readExact(fd, 8, 0).readUInt32LE(4), 0));
}

function findEntry(header, relPath) {
  let node = header;
  for (const part of relPath.split('/').filter(Boolean)) {
    node = node && node.files && node.files[part];
  }
  return node && !node.files ? node : null;
}

function readEntry(fd, h, entry, limit = entry.size) {
  if (entry.unpacked) throw new Error('entry is not stored inside the archive');
  return readExact(fd, Math.min(limit, entry.size), h.dataStart + Number(entry.offset));
}

// End of the packed file data; a shorter file is still being written.
function dataEnd(header) {
  let end = 0;
  (function walk(node) {
    for (const child of Object.values(node.files || {})) {
      if (child.files) walk(child);
      else if (!child.unpacked && !child.link) end = Math.max(end, Number(child.offset) + child.size);
    }
  })(header);
  return end;
}

// The app's entry script, as Electron resolves package.json "main".
function mainPath(fd, h) {
  let main = 'index.js';
  const pkg = findEntry(h.header, 'package.json');
  if (pkg) {
    try { main = JSON.parse(readEntry(fd, h, pkg).toString('utf8')).main || main; } catch {}
  }
  main = path.posix.normalize(main.replace(/\\/g, '/')).replace(/^\.\//, '');
  for (const candidate of [main, main + '.js', main + '/index.js']) {
    if (findEntry(h.header, candidate)) return candidate;
  }
  throw new Error(`entry script ${main} not found in the archive`);
}

// Same layout as @electron/asar: hashes of full 4 MiB blocks plus one for the remainder.
function integrity(data) {
  const blockSize = 4 * 1024 * 1024;
  const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
  const blocks = [];
  let i = 0;
  for (; i + blockSize <= data.length; i += blockSize) blocks.push(sha256(data.subarray(i, i + blockSize)));
  blocks.push(sha256(data.subarray(i)));
  return { algorithm: 'SHA256', hash: sha256(data), blockSize, blocks };
}

/* ------------------------------ Electron fuses ----------------------------- */

function fuseWire(exe) {
  const fd = fs.openSync(exe, 'r');
  try {
    const chunk = Buffer.alloc(16 * 1024 * 1024);
    const overlap = FUSE_SENTINEL.length - 1;
    let carry = Buffer.alloc(0);
    for (let pos = 0; ;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
      if (n === 0) return null;
      const buf = Buffer.concat([carry, chunk.subarray(0, n)]);
      const i = buf.indexOf(FUSE_SENTINEL);
      if (i >= 0) {
        const at = pos - carry.length + i + FUSE_SENTINEL.length;
        const length = readExact(fd, 2, at)[1];
        return readExact(fd, length, at + 2).toString('latin1');
      }
      carry = buf.subarray(buf.length - overlap);
      pos += n;
    }
  } finally {
    fs.closeSync(fd);
  }
}

// With embedded asar integrity validation on, Electron refuses to start from a modified
// archive, so never patch such a build.
function assertPatchable(exe) {
  const wire = fuseWire(exe);
  if (wire === null) throw new Error(`no Electron fuses found in ${exe}`);
  if (wire[FUSE_ASAR_INTEGRITY] !== '0') throw new Error('this FACEIT build validates app.asar integrity; patching it would break the client');
}

/* ------------------------------ patch / restore ---------------------------- */

function isPatched(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const h = readHeader(fd);
    return readEntry(fd, h, findEntry(h.header, mainPath(fd, h)), 1024).includes(MARK);
  } finally {
    fs.closeSync(fd);
  }
}

function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

// Returns true when the archive was patched, false when it already was.
function patchAsar(file, { exe = path.resolve(file, '..', '..', 'FACEIT.exe') } = {}) {
  const fd = fs.openSync(file, 'r+');
  try {
    const h = readHeader(fd);
    const size = fs.fstatSync(fd).size;
    if (size < h.dataStart + dataEnd(h.header)) throw new Error('archive is incomplete (still being installed?)');
    const main = mainPath(fd, h);
    const entry = findEntry(h.header, main);
    const original = readEntry(fd, h, entry);
    if (original.subarray(0, 1024).includes(MARK)) return false;
    assertPatchable(exe);

    // Save the untouched header first; `uninstall` writes it back.
    writeFileAtomic(file + BACKUP_SUFFIX, JSON.stringify({ size, main, header: h.raw.toString('base64') }));

    const code = Buffer.concat([Buffer.from(HOOK, 'utf8'), original]);
    entry.offset = String(size - h.dataStart);
    entry.size = code.length;
    entry.integrity = integrity(code);
    let json = Buffer.from(JSON.stringify(h.header), 'utf8');
    if (json.length > h.capacity) {
      // No room for the longer entry. Integrity data is unused when validation is off (checked above).
      delete entry.integrity;
      json = Buffer.from(JSON.stringify(h.header), 'utf8');
      if (json.length > h.capacity) throw new Error('no room in the asar header');
    }
    // Same header size, so all data offsets stay valid. JSON is padded with spaces.
    const header = Buffer.from(h.raw);
    const jsonLength = Math.max(json.length, h.raw.readInt32LE(12));
    header.fill(0, 16);
    header.fill(0x20, 16, 16 + jsonLength);
    json.copy(header, 16);
    header.writeInt32LE(jsonLength, 12);

    fs.writeSync(fd, code, 0, code.length, size); // 1. append the new main.js
    fs.fsyncSync(fd);
    fs.writeSync(fd, header, 0, header.length, 0); // 2. switch the header over to it
    fs.fsyncSync(fd);

    const check = readHeader(fd);
    if (!readEntry(fd, check, findEntry(check.header, main)).equals(code)) {
      fs.writeSync(fd, h.raw, 0, h.raw.length, 0);
      fs.fsyncSync(fd);
      throw new Error('verification failed, original header restored');
    }
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

// Returns true when the original header was restored.
function unpatchAsar(file) {
  const backupFile = file + BACKUP_SUFFIX;
  if (!fs.existsSync(backupFile)) return false;
  const backup = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
  const original = parseHeader(Buffer.from(backup.header, 'base64'));
  const fd = fs.openSync(file, 'r+');
  try {
    if (readHeader(fd).raw.length !== original.raw.length) throw new Error('backup does not belong to this archive');
    const main = readEntry(fd, original, findEntry(original.header, backup.main), 1024);
    if (main.includes(MARK)) throw new Error('backup is not an original header');
    fs.writeSync(fd, original.raw, 0, original.raw.length, 0);
    fs.fsyncSync(fd);
    try { fs.ftruncateSync(fd, backup.size); } catch {} // drop the appended copy when the file is not in use
  } finally {
    fs.closeSync(fd);
  }
  fs.unlinkSync(backupFile);
  return true;
}

/* ------------------------------ client versions ---------------------------- */

function compareVersions(a, b) {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d;
  }
  return 0;
}

function appDirs(root) {
  return fs.readdirSync(root)
    .filter(name => /^app-\d+(\.\d+)*$/.test(name))
    .map(name => ({ ver: name.slice(4), asar: path.join(root, name, 'resources', 'app.asar') }))
    .filter(x => fs.existsSync(x.asar))
    .sort((x, y) => compareVersions(x.ver, y.ver));
}

// Patch every installed version newer than the running one.
function propagate(root, currentVer) {
  try {
    for (const x of appDirs(root)) {
      if (compareVersions(x.ver, currentVer) <= 0) continue;
      try {
        if (patchAsar(x.asar)) log('patched FACEIT', x.ver);
      } catch (err) {
        log('could not patch FACEIT', x.ver + ':', err);
      }
    }
  } catch (err) {
    log('update check failed:', err);
  }
}

/* ------------------------------- in the client ----------------------------- */

let started = false;

function init(asarDir) {
  if (started) return;
  started = true;
  let electron;
  try { electron = require('electron'); } catch { return; }
  const { app, session } = electron;
  if (!app || typeof app.on !== 'function') return;
  // Errors must never escape: FACEIT reports uncaught exceptions to its Sentry.
  const guarded = fn => (...args) => { try { return fn(...args); } catch (err) { log(err); } };

  // 1. Network blocking. Electron keeps one onBeforeRequest listener per session;
  //    FACEIT itself does not register one (checked in 2.11.3).
  let blocked = 0;
  const sessions = new WeakSet();
  const block = guarded(ses => {
    if (!ses || sessions.has(ses)) return;
    sessions.add(ses);
    ses.webRequest.onBeforeRequest({ urls: URL_PATTERNS }, (_details, callback) => {
      blocked++;
      callback({ cancel: true });
    });
  });
  app.on('session-created', block);
  app.on('ready', guarded(() => block(session.defaultSession)));

  // 2. Fallback CSS on faceit.com.
  app.on('web-contents-created', guarded((_event, contents) => {
    contents.on('dom-ready', guarded(() => {
      let hostname = '';
      try { hostname = new URL(contents.getURL()).hostname; } catch {}
      if (/(^|\.)faceit\.com$/i.test(hostname)) contents.insertCSS(CSS, { cssOrigin: 'user' }).catch(() => {});
    }));
  }));

  // 3. Keep the patch across updates. Squirrel writes app-<new> while this version runs and
  //    then asks it to quit (second-instance + --squirrel-updated): patch on change and on quit.
  const root = path.resolve(asarDir, '..', '..', '..');
  const current = path.basename(path.resolve(asarDir, '..', '..')).slice(4);
  const update = guarded(() => propagate(root, current));
  let timer = null;
  try {
    fs.watch(root, { recursive: true }, (_event, name) => {
      if (name && /^app-/i.test(String(name))) {
        clearTimeout(timer);
        timer = setTimeout(update, 1500);
      }
    });
  } catch (err) {
    log('cannot watch for updates:', err);
  }
  setTimeout(update, 10 * 1000);
  setInterval(update, 20 * 60 * 1000);
  app.on('will-quit', guarded(() => {
    update();
    log(`FACEIT ${current} closed, ${blocked} ad requests blocked`);
  }));
  log(`FACEIT ${current} started with ad blocking`);
}

module.exports = { init, patchAsar, unpatchAsar, isPatched, appDirs, propagate, fuseWire, BLOCKED_DOMAINS };

/* ----------------------------------- CLI ----------------------------------- */

function cli(command) {
  if (!process.env.LOCALAPPDATA) throw new Error('LOCALAPPDATA is not set');
  const root = path.join(process.env.LOCALAPPDATA, 'FACEIT');
  const installDir = path.join(process.env.LOCALAPPDATA, 'FACEIT-AdBlock');
  const dirs = fs.existsSync(root) ? appDirs(root) : [];
  if (!dirs.length) throw new Error(`FACEIT client not found in ${root}`);
  const newest = dirs[dirs.length - 1];

  switch (command) {
    case 'status':
      for (const x of dirs) {
        let state;
        try { state = isPatched(x.asar) ? 'ad blocking ON' : 'original'; } catch (err) { state = 'unreadable: ' + err.message; }
        console.log(`FACEIT ${x.ver.padEnd(10)} ${state}`);
      }
      return 0;
    case 'install': {
      if (path.resolve(__dirname).toLowerCase() !== path.resolve(installDir).toLowerCase()) {
        fs.mkdirSync(installDir, { recursive: true });
        for (const name of ['adblock.js', 'install.cmd', 'uninstall.cmd', 'README.md', 'LICENSE']) {
          if (fs.existsSync(path.join(__dirname, name))) fs.copyFileSync(path.join(__dirname, name), path.join(installDir, name));
        }
        console.log(`Installed to ${installDir}`);
      }
      const patched = patchAsar(newest.asar);
      console.log(patched ? `FACEIT ${newest.ver}: ad blocking installed (restart FACEIT to apply)` : `FACEIT ${newest.ver}: already installed`);
      return 0;
    }
    case 'uninstall': {
      let restored = 0;
      for (const x of dirs) if (unpatchAsar(x.asar)) { restored++; console.log(`FACEIT ${x.ver}: original restored`); }
      if (!restored) console.log('Nothing to restore.');
      return 0;
    }
    default:
      console.log('usage: node adblock.js status | install | uninstall');
      return 1;
  }
}

if (require.main === module) {
  try {
    process.exitCode = cli(process.argv[2] || 'status');
  } catch (err) {
    console.error('Error: ' + (err && err.message ? err.message : err));
    process.exitCode = 1;
  }
}
