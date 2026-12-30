#!/usr/bin/env node
// Patch / restore the installed DSH Desktop bundle for the M2 reading bridge.
//
// Usage:
//   node scripts/patch-desktop-bridge.mjs status [--resources DIR]
//   node scripts/patch-desktop-bridge.mjs build  [--resources DIR] [--out FILE]
//   node scripts/patch-desktop-bridge.mjs apply  [--resources DIR]
//   node scripts/patch-desktop-bridge.mjs restore [--resources DIR]
//
// `build` never touches the installed archive: it writes app.asar.reading-new.
// `apply` makes a backup, builds the new archive, validates it, then atomically
// attempts to rename it into place.  If DSH Desktop is holding app.asar open,
// the rename fails safely and the archive can be moved into place after exit.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import * as asar from '@electron/asar';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');
const snippets = require('../desktop/inject-snippets.cjs');

const DEFAULT_RESOURCES = process.env.DSH_RESOURCES_DIR || '';
const STATE_FILE = path.join(pluginDir, 'desktop', 'patch-state.json');
const BACKUP_SUFFIX = '.reading-backup';
const NEW_SUFFIX = '.reading-new';

function parseArgs(argv) {
  const args = { command: argv[0] || 'status', resources: DEFAULT_RESOURCES, out: '' };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--resources') { args.resources = path.resolve(argv[++i] || ''); continue; }
    if (argv[i] === '--out') { args.out = path.resolve(argv[++i] || ''); continue; }
    throw new Error(`Unknown argument: ${argv[i]}`);
  }
  if (!args.resources) {
    throw new Error('Missing --resources <DSH resources directory> (or set DSH_RESOURCES_DIR)');
  }
  return args;
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
    while (true) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!read) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

function sha256Buffer(buffer) { return crypto.createHash('sha256').update(buffer).digest('hex'); }

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(temp, file);
}

function readHeader(archivePath) {
  const raw = asar.getRawHeader(archivePath);
  return { header: raw.header || raw, headerSize: Number(raw.headerSize), dataStart: 8 + Number(raw.headerSize) };
}

// @electron/asar's extractFile uses path.dirname(), which produces backslashes
// on Windows and makes nested POSIX archive paths unfindable.  Read the packed
// bytes directly from the header offsets for validation instead.
function readPackedEntry(archivePath, raw, relative) {
  let node = raw.header;
  for (const part of relative.split('/')) {
    if (!node || !node.files || !Object.hasOwn(node.files, part)) throw new Error(`Archive entry missing: ${relative}`);
    node = node.files[part];
  }
  if (node.files || typeof node.link === 'string') throw new Error(`Not a regular file in archive: ${relative}`);
  if (node.unpacked || node.offset === undefined) throw new Error(`Entry is unpacked and has no archive offset: ${relative}`);
  const size = Number(node.size) || 0;
  const buffer = Buffer.alloc(size);
  const fd = fs.openSync(archivePath, 'r');
  try {
    let done = 0;
    while (done < size) {
      const n = fs.readSync(fd, buffer, done, size - done, raw.dataStart + Number(node.offset) + done);
      if (!n) throw new Error(`Unexpected end of archive while reading ${relative}`);
      done += n;
    }
  } finally { fs.closeSync(fd); }
  return buffer;
}

function collectHeaderStats(header) {
  const stats = { files: 0, directories: 0, unpackedFiles: 0, links: 0, packedBytes: 0, unpackedBytes: 0 };
  const visit = (dir, parentUnpacked) => {
    for (const entry of Object.values(dir.files || {})) {
      const effectiveUnpacked = Boolean(parentUnpacked || entry.unpacked);
      if (entry.files) {
        stats.directories += 1;
        visit(entry, effectiveUnpacked);
      } else if (typeof entry.link === 'string') {
        stats.links += 1;
      } else {
        stats.files += 1;
        if (effectiveUnpacked) { stats.unpackedFiles += 1; stats.unpackedBytes += Number(entry.size) || 0; }
        else stats.packedBytes += Number(entry.size) || 0;
      }
    }
  };
  visit(header, false);
  return stats;
}

function sameStats(a, b) {
  return a.files === b.files && a.directories === b.directories && a.unpackedFiles === b.unpackedFiles && a.links === b.links && a.packedBytes === b.packedBytes && a.unpackedBytes === b.unpackedBytes;
}

// The patched archive intentionally differs in packed/unpacked byte counts because
// main.js, preload-app.cjs and three stale unpacked sizes are updated.  For reuse
// we compare the immutable shape (entry counts) and verify the backup identity.
function sameStructure(a, b) {
  return a.files === b.files && a.directories === b.directories && a.unpackedFiles === b.unpackedFiles && a.links === b.links;
}

function archiveState(resources) {
  const archive = path.join(resources, 'app.asar');
  const backup = archive + BACKUP_SUFFIX;
  const result = { resources, archive, backup, exists: fs.existsSync(archive), backupExists: fs.existsSync(backup), patched: false, markers: {}, archiveBytes: null, backupBytes: null, archiveSha256: null, backupSha256: null, state: readJson(STATE_FILE) };
  if (result.exists) {
    result.archiveBytes = fs.statSync(archive).size;
    result.archiveSha256 = sha256File(archive);
    try {
      const mainText = asar.extractFile(archive, 'lib/main.js').toString('utf8');
      const preloadText = asar.extractFile(archive, 'lib/preload-app.cjs').toString('utf8');
      result.markers.main = snippets.hasMainPatch(mainText);
      result.markers.preload = snippets.hasPreloadPatch(preloadText);
      result.patched = Boolean(result.markers.main && result.markers.preload);
    } catch (error) {
      result.markers.error = String(error?.message || error);
    }
  }
  if (result.backupExists) {
    result.backupBytes = fs.statSync(backup).size;
    result.backupSha256 = sha256File(backup);
  }
  return result;
}

function countAsarEntries(header) {
  let files = 0, dirs = 0;
  const visit = (node) => {
    for (const entry of Object.values(node.files || {})) {
      if (entry.files) { dirs += 1; visit(entry); } else files += 1;
    }
  };
  visit(header);
  return { files, dirs };
}

async function buildPatchedArchive(resources, outFile) {
  const archive = path.join(resources, 'app.asar');
  if (!fs.existsSync(archive)) throw new Error(`DSH app.asar not found: ${archive}`);
  const originalRaw = readHeader(archive);
  const { header, headerSize, dataStart } = originalRaw;
  const originalMain = asar.extractFile(archive, 'lib/main.js');
  const originalPreload = asar.extractFile(archive, 'lib/preload-app.cjs');
  if (snippets.hasMainPatch(originalMain.toString('utf8')) || snippets.hasPreloadPatch(originalPreload.toString('utf8'))) {
    throw new Error('app.asar is already patched. Use "restore" first to rebuild from the original archive.');
  }
  const patchedMain = snippets.patchMain(originalMain.toString('utf8'), pluginDir);
  const patchedPreload = snippets.patchPreload(originalPreload.toString('utf8'));
  const modified = new Map([
    ['lib/main.js', Buffer.from(patchedMain.text, 'utf8')],
    ['lib/preload-app.cjs', Buffer.from(patchedPreload.text, 'utf8')],
  ]);
  const originalStats = collectHeaderStats(header);
  // The installed app.asar.unpacked directory is authoritative for unpacked
  // file bytes.  In this DSH build a few native files on disk are newer/larger
  // than the sizes recorded in the old archive header (Electron reads the
  // disk, not the header, for unpacked entries).  Rebuild them from disk and
  // validate against the resulting header instead of preserving stale sizes.
  const expectedStats = { ...originalStats };
  expectedStats.packedBytes = originalStats.packedBytes
    + (modified.get('lib/main.js').length - originalMain.length)
    + (modified.get('lib/preload-app.cjs').length - originalPreload.length);
  let unpackedActualBytes = 0;
  let unpackedAdjusted = 0;
  const unpackedRoot = `${archive}.unpacked`;
  const streams = [];
  const expected = new Map(); // path -> modified buffer / original marker
  let seen = 0;

  const walk = (dir, prefix, parentUnpacked) => {
    for (const [name, entry] of Object.entries(dir.files || {})) {
      const relative = prefix ? `${prefix}/${name}` : name;
      if (relative.split('/').some((part) => part === '..' || part === '.' || part === '')) throw new Error(`Unsafe archive entry path: ${relative}`);
      const effectiveUnpacked = Boolean(parentUnpacked || entry.unpacked);
      if (entry.files) {
        streams.push({ type: 'directory', path: relative, unpacked: effectiveUnpacked });
        walk(entry, relative, effectiveUnpacked);
        continue;
      }
      if (typeof entry.link === 'string') {
        streams.push({ type: 'link', path: relative, unpacked: effectiveUnpacked, symlink: entry.link, streamGenerator: () => Readable.from([]), stat: { size: 0, mode: 0o120777 } });
        expected.set(relative, { link: entry.link });
        continue;
      }
      const size = Number(entry.size) || 0;
      const stat = { size, mode: entry.executable ? 0o100755 : 0o100644 };
      let streamGenerator;
      if (modified.has(relative)) {
        if (effectiveUnpacked) throw new Error(`Cannot patch an unpacked entry in place: ${relative}`);
        const buffer = modified.get(relative);
        // createPackageFromStreams copies stat.size bytes from each stream;
        // the patched buffers are larger than the original entries, so their
        // headers must advertise the new size or the tail would be truncated.
        stat.size = buffer.length;
        streamGenerator = () => Readable.from(buffer);
        expected.set(relative, { sha256: sha256Buffer(buffer), size: buffer.length });
      } else if (effectiveUnpacked) {
        const diskPath = path.join(unpackedRoot, ...relative.split('/'));
        if (!fs.existsSync(diskPath)) throw new Error(`Unpacked file missing from backup archive: ${relative}`);
        const diskSize = fs.statSync(diskPath).size;
        if (diskSize !== size) {
          unpackedAdjusted += 1;
          console.warn(`[build] using on-disk size for unpacked ${relative}: header ${size}, disk ${diskSize}`);
        }
        stat.size = diskSize;
        unpackedActualBytes += diskSize;
        streamGenerator = () => fs.createReadStream(diskPath);
        expected.set(relative, { unpacked: true, size: diskSize });
      } else if (size === 0) {
        streamGenerator = () => Readable.from([]);
        expected.set(relative, { size: 0 });
      } else {
        const start = dataStart + Number(entry.offset);
        const end = start + size - 1;
        if (!Number.isFinite(start) || !Number.isFinite(end) || end >= fs.statSync(archive).size) throw new Error(`Packed file range is out of bounds: ${relative}`);
        streamGenerator = () => fs.createReadStream(archive, { start, end });
        expected.set(relative, { packed: true, size });
      }
      streams.push({ type: 'file', path: relative, unpacked: effectiveUnpacked, streamGenerator, stat });
      seen += 1;
    }
  };
  walk(header, '', false);
  if (seen !== originalStats.files) throw new Error(`Entry count mismatch while walking archive: ${seen} vs ${originalStats.files}`);
  expectedStats.unpackedBytes = unpackedActualBytes;
  if (unpackedAdjusted > 0) console.warn(`[build] ${unpackedAdjusted} unpacked file(s) differed from stale header sizes; total unpacked bytes ${originalStats.unpackedBytes} -> ${unpackedActualBytes}`);
  if (modified.size !== 2) throw new Error('Expected to patch exactly two files');

  if (outFile && path.resolve(outFile) !== path.join(resources, 'app.asar')) {
    // custom output path is only used for diagnostics; the normal path is handled by apply()
  }
  const tempOut = outFile || (archive + NEW_SUFFIX);
  fs.rmSync(tempOut, { force: true });
  fs.rmSync(tempOut + '.unpacked', { recursive: true, force: true });
  console.log(`[build] rebuilding ${streams.length} entries (${originalStats.files} files, ${originalStats.unpackedFiles} unpacked) -> ${tempOut}`);
  const startedAt = Date.now();
  await asar.createPackageFromStreams(tempOut, streams);
  console.log(`[build] archive written in ${((Date.now() - startedAt) / 1000).toFixed(1)}s, size=${fs.statSync(tempOut).size}`);

  // Validate the rebuilt archive thoroughly.
  const newRaw = readHeader(tempOut);
  const newStats = collectHeaderStats(newRaw.header);
  if (!sameStats(expectedStats, newStats)) throw new Error(`Header stats changed: ${JSON.stringify(expectedStats)} -> ${JSON.stringify(newStats)}`);
  const newMain = asar.extractFile(tempOut, 'lib/main.js').toString('utf8');
  const newPreload = asar.extractFile(tempOut, 'lib/preload-app.cjs').toString('utf8');
  if (newMain !== patchedMain.text || !snippets.hasMainPatch(newMain)) throw new Error('Rebuilt main.js does not match patched text');
  if (newPreload !== patchedPreload.text || !snippets.hasPreloadPatch(newPreload)) throw new Error('Rebuilt preload-app.cjs does not match patched text');
  if (newMain.includes(snippets.MAIN_BEGIN) && newMain.split(snippets.MAIN_BEGIN).length !== 2) throw new Error('main.js marker duplicated');
  if (newPreload.includes(snippets.PRELOAD_BEGIN) && newPreload.split(snippets.PRELOAD_BEGIN).length !== 2) throw new Error('preload marker duplicated');

  // Compare a spread of untouched packed entries byte-for-byte: package.json
  // plus one packed file from each top-level directory (and top-level files).
  const samples = new Set(['package.json']);
  const findFirstPacked = (node, prefix, parentUnpacked) => {
    for (const [name, entry] of Object.entries(node.files || {})) {
      const rel = prefix ? `${prefix}/${name}` : name;
      const effectiveUnpacked = Boolean(parentUnpacked || entry.unpacked);
      if (entry.files) {
        const found = findFirstPacked(entry, rel, effectiveUnpacked);
        if (found) return found;
      } else if (typeof entry.link !== 'string' && !effectiveUnpacked && !modified.has(rel) && (Number(entry.size) || 0) > 0) {
        return rel;
      }
    }
    return '';
  };
  for (const [name, entry] of Object.entries(header.files || {})) {
    if (samples.size >= 8) break;
    if (name === 'package.json') continue;
    const effectiveUnpacked = Boolean(entry.unpacked);
    if (entry.files) {
      const rel = findFirstPacked(entry, name, effectiveUnpacked);
      if (rel) samples.add(rel);
    } else if (typeof entry.link !== 'string' && !effectiveUnpacked && (Number(entry.size) || 0) > 0) {
      samples.add(name);
    }
  }
  let compared = 0;
  for (const rel of samples) {
    const a = readPackedEntry(archive, originalRaw, rel);
    const b = readPackedEntry(tempOut, newRaw, rel);
    if (sha256Buffer(a) !== sha256Buffer(b)) throw new Error(`Rebuilt entry differs from original: ${rel}`);
    compared += 1;
  }
  console.log(`[build] validation passed (${compared} untouched entries compared byte-for-byte)`);

  const newUnpacked = tempOut + '.unpacked';
  if (fs.existsSync(newUnpacked)) fs.rmSync(newUnpacked, { recursive: true, force: true });
  if (!outFile) {
    // keep the single output archive; drop asar's temporary unpacked copy (the
    // installed app.asar.unpacked directory remains untouched)
  }
  return { output: tempOut, mainSha256: sha256Buffer(Buffer.from(newMain, 'utf8')), preloadSha256: sha256Buffer(Buffer.from(newPreload, 'utf8')), originalStats, outputSha256: sha256File(tempOut), outputBytes: fs.statSync(tempOut).size };
}

function finalizeBuild(resources, built, backupInfo) {
  const archive = path.join(resources, 'app.asar');
  const backup = archive + BACKUP_SUFFIX;
  const tempOut = built.output;
  let replaced = false;
  let replaceError = '';
  try {
    fs.renameSync(tempOut, archive);
    replaced = true;
  } catch (error) {
    replaceError = String(error?.message || error);
  }
  if (replaced) {
    const state = {
      schemaVersion: 1,
      pluginDir,
      resourcesDir: resources,
      archive,
      backup,
      originalSha256: backupInfo.originalSha256,
      originalBytes: backupInfo.originalBytes,
      patchedSha256: built.outputSha256,
      patchedBytes: built.outputBytes,
      mainSha256: built.mainSha256,
      preloadSha256: built.preloadSha256,
      appliedAt: new Date().toISOString(),
      note: 'DSH Desktop must be restarted to load the patched main.js and preload-app.cjs.',
    };
    writeJson(STATE_FILE, state);
    console.log(`[apply] app.asar replaced. Backup: ${backup}`);
  } else {
    console.error(`[apply] Could not replace app.asar while DSH Desktop is running: ${replaceError}`);
    console.error(`[apply] Patched archive left at: ${tempOut}`);
    console.error('[apply] Close DSH Desktop completely, then rerun "node scripts/patch-desktop-bridge.mjs apply".');
    process.exitCode = 2;
  }
  return replaced;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const resources = args.resources;
  const archive = path.join(resources, 'app.asar');
  const backup = archive + BACKUP_SUFFIX;
  const tempOut = archive + NEW_SUFFIX;

  if (args.command === 'status') {
    console.log(JSON.stringify(archiveState(resources), null, 2));
    return;
  }
  if (args.command === 'restore') {
    if (!fs.existsSync(backup)) throw new Error(`Backup not found: ${backup}`);
    if (!fs.existsSync(archive)) throw new Error(`Installed archive not found: ${archive}`);
    // Rename-over-existing is atomic on POSIX and fails cleanly on a locked
    // Windows archive, so the running app can never see a half-written file.
    try {
      fs.copyFileSync(backup, tempOut);
      fs.renameSync(tempOut, archive);
    } catch (error) {
      try { fs.rmSync(tempOut, { force: true }); } catch { /* ignore */ }
      throw new Error(`Could not restore app.asar (close DSH Desktop and retry): ${error?.message || error}`);
    }
    if (fs.existsSync(STATE_FILE)) fs.rmSync(STATE_FILE, { force: true });
    console.log('[restore] original app.asar restored from backup.');
    return;
  }
  if (args.command === 'build') {
    const built = await buildPatchedArchive(resources, args.out || '');
    if (args.out) console.log(JSON.stringify(built, null, 2));
    return;
  }
  if (args.command === 'apply') {
    const state = archiveState(resources);
    if (!state.exists) throw new Error(`Installed archive not found: ${archive}`);
    if (state.patched) {
      console.log('[apply] app.asar is already patched.');
      console.log(JSON.stringify(state, null, 2));
      return;
    }
    if (fs.existsSync(tempOut)) {
      // A previous apply was interrupted after building. Validate and use it.
      const raw = readHeader(tempOut);
      const mainText = asar.extractFile(tempOut, 'lib/main.js').toString('utf8');
      const preloadText = asar.extractFile(tempOut, 'lib/preload-app.cjs').toString('utf8');
      const originalStats = collectHeaderStats(readHeader(archive).header);
      const tempStats = collectHeaderStats(raw.header);
      const backupIdentityOk = !fs.existsSync(backup) || sha256File(backup) === state.archiveSha256;
      if (snippets.hasMainPatch(mainText) && snippets.hasPreloadPatch(preloadText) && sameStructure(originalStats, tempStats) && backupIdentityOk) {
        console.log('[apply] reusing previously built patched archive');
        const backupInfo = { originalSha256: fs.existsSync(backup) ? sha256File(backup) : state.archiveSha256, originalBytes: fs.existsSync(backup) ? fs.statSync(backup).size : state.archiveBytes };
        if (!fs.existsSync(backup)) fs.copyFileSync(archive, backup);
        const built = { output: tempOut, mainSha256: sha256Buffer(Buffer.from(mainText, 'utf8')), preloadSha256: sha256Buffer(Buffer.from(preloadText, 'utf8')), originalStats, outputSha256: sha256File(tempOut), outputBytes: fs.statSync(tempOut).size };
        finalizeBuild(resources, built, backupInfo);
        return;
      }
      fs.rmSync(tempOut, { force: true });
    }
    if (!fs.existsSync(backup)) {
      console.log(`[apply] backing up ${archive} -> ${backup}`);
      fs.copyFileSync(archive, backup);
      if (sha256File(backup) !== state.archiveSha256) {
        fs.rmSync(backup, { force: true });
        throw new Error('Backup verification failed; original archive untouched.');
      }
    } else {
      console.log('[apply] using existing backup');
    }
    const built = await buildPatchedArchive(resources, '');
    const backupInfo = { originalSha256: sha256File(backup), originalBytes: fs.statSync(backup).size };
    finalizeBuild(resources, built, backupInfo);
    return;
  }
  throw new Error(`Unknown command: ${args.command}`);
}

main().catch((error) => {
  console.error(`[error] ${error?.stack || error}`);
  process.exitCode = 1;
});
