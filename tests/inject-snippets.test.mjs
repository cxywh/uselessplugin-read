import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const snippets = require('../desktop/inject-snippets.cjs');
const PLUGIN_DIR = path.resolve(import.meta.dirname, '..');

test('patchMain injects once and is idempotent using the exact DSH anchor', () => {
  const sample = 'function boot() {\n\tlet hostUrl;\n\tlet hostCookie;\n\tconst browserGuests = new DesktopBrowserGuests(() => hostUrl);\n\tlet injections = [];\n}\n';
  const first = snippets.patchMain(sample, 'D:/Example/Plugin');
  assert.equal(first.changed, true);
  assert.equal(snippets.hasMainPatch(first.text), true);
  assert.equal(first.text.split(snippets.MAIN_BEGIN).length, 2);
  assert.match(first.text, /createReadingBridge/);
  assert.match(first.text, /getWindow: \(\) => mainWindow/);
  assert.match(first.text, /getHost: \(\) => \(hostUrl \? \{ url: hostUrl, cookie: hostCookie \|\| "" \} : null\)/);
  assert.ok(first.text.indexOf(snippets.MAIN_BEGIN) > first.text.indexOf('DesktopBrowserGuests'));
  assert.ok(first.text.indexOf(snippets.MAIN_END) < first.text.indexOf('let injections'));
  const second = snippets.patchMain(first.text, 'D:/Example/Plugin');
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text);
  assert.throws(() => snippets.patchMain('no anchor here', 'D:/Example/Plugin'), /anchor not found/);
  assert.throws(() => snippets.patchMain('\tconst browserGuests = new DesktopBrowserGuests(() => hostUrl);\n\tconst browserGuests = new DesktopBrowserGuests(() => hostUrl);\n', 'D:/Example/Plugin'), /not unique/);
});

test('patchPreload appends the isolated-world bridge API and is idempotent', () => {
  const sample = 'let electron = require("electron");\nelectron.contextBridge.exposeInMainWorld("dshDesktop", { protocolVersion: 1 });\nconst location = { protocol: `dsh-app:`, hostname: "app" };\n';
  const first = snippets.patchPreload(sample, { forTesting: true });
  assert.equal(first.changed, true);
  assert.equal(snippets.hasPreloadPatch(first.text), true);
  assert.equal(first.text.split(snippets.PRELOAD_BEGIN).length, 2);
  assert.match(first.text, /exposeInMainWorld\("dshDesktopReading"/);
  assert.match(first.text, /process\.isMainFrame/);
  assert.match(first.text, /dsh-desktop:reading-\$\{name\}/);
  assert.match(first.text, /__readingChannel\("set-bounds"\)/);
  assert.match(first.text, /return \(\) => \{ try \{ __readingIpc\.off/);
  assert.ok(first.text.includes('// [uselessplugin-reading M2] BEGIN'), 'preload begin marker should be a single comment');
  const second = snippets.patchPreload(first.text, { forTesting: true });
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text);
  assert.throws(() => snippets.patchPreload('', { forTesting: true }), /empty/);
  assert.throws(() => snippets.patchPreload('const x = 1;'), /does not look like the expected bundle/);
});

test('patched synthetic main/preload bundles remain syntactically valid', () => {
  const mainText = [
    'function boot() {',
    '\tconst hostUrl = "";',
    '\tconst browserGuests = new DesktopBrowserGuests(() => hostUrl);',
    '\tlet injections = [];',
    '}',
    'boot();',
    '',
  ].join('\n');
  const preloadText = [
    'let electron = require("electron");',
    'electron.contextBridge.exposeInMainWorld("dshDesktop", { protocolVersion: 1 });',
    'const location = { protocol: `dsh-app:`, hostname: "app" };',
    'if (location.protocol === `dsh-app:`) { /* app page */ }',
    '',
  ].join('\n');
  const patchedMain = snippets.patchMain(mainText, PLUGIN_DIR.replace(/\\/g, '/'));
  const patchedPreload = snippets.patchPreload(preloadText);
  assert.equal(patchedMain.changed, true);
  assert.equal(patchedPreload.changed, true);
  assert.equal(patchedMain.text.split(snippets.MAIN_BEGIN).length, 2);
  assert.equal(patchedPreload.text.split(snippets.PRELOAD_BEGIN).length, 2);
  assert.ok(patchedPreload.text.startsWith(preloadText.replace(/\s*$/, '')));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlg-inject-'));
  try {
    const mainFile = path.join(dir, 'main.mjs');
    const preloadFile = path.join(dir, 'preload.cjs');
    fs.writeFileSync(mainFile, patchedMain.text, 'utf8');
    fs.writeFileSync(preloadFile, patchedPreload.text, 'utf8');
    const mainCheck = spawnSync(process.execPath, ['--check', mainFile], { encoding: 'utf8' });
    assert.equal(mainCheck.status, 0, mainCheck.stderr);
    const preloadCheck = spawnSync(process.execPath, ['--check', preloadFile], { encoding: 'utf8' });
    assert.equal(preloadCheck.status, 0, preloadCheck.stderr);
    // The injected runtime path must point at the plugin helper.
    const bridgePath = snippets.pluginBridgePath(PLUGIN_DIR);
    assert.ok(fs.existsSync(bridgePath.replace(/\//g, path.sep)));
    assert.ok(patchedMain.text.includes(JSON.stringify(bridgePath)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
