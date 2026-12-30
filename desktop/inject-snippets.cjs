// Text patches for the installed DSH Desktop bundle.
//
// The functions here are pure (string in, string out) so they can be tested
// against extracted main/preload files without touching the real app.asar.
// `scripts/patch-desktop-bridge.mjs` rebuilds the archive and is the only code
// that writes to the DSH installation.

'use strict';

const path = require('node:path');

const MARKER_PREFIX = 'uselessplugin-reading M2';
const MAIN_BEGIN = `// [${MARKER_PREFIX}] BEGIN`;
const MAIN_END = `// [${MARKER_PREFIX}] END`;
const PRELOAD_BEGIN = MAIN_BEGIN;
const PRELOAD_END = MAIN_END;

const MAIN_ANCHOR = '\tconst browserGuests = new DesktopBrowserGuests(() => hostUrl);\n';
const PRELOAD_ANCHOR = '//#endregion';

function pluginBridgePath(pluginDir) {
  const dir = String(pluginDir || '').trim();
  if (!dir) throw new Error('pluginDir is required');
  return path.join(dir, 'desktop', 'reading-bridge.cjs').replace(/\\/g, '/');
}

function buildMainSnippet(pluginDir) {
  const bridgePath = JSON.stringify(pluginBridgePath(pluginDir));
  return [
    '',
    `\t${MAIN_BEGIN}`,
    '\t// Desktop reading bridge: persistent per-source browser sessions + loopback RPC.',
    '\tlet __uselessReadingBridge = null;',
    '\ttry {',
    '\t\tconst __uselessReadingRequire = createRequire(import.meta.url);',
    `\t\tconst { createReadingBridge } = __uselessReadingRequire(${bridgePath});`,
    '\t\t__uselessReadingBridge = createReadingBridge({',
    '\t\t\tapp,',
    '\t\t\tWebContentsView,',
    '\t\t\tipcMain,',
    '\t\t\tsession,',
    '\t\t\tgetWindow: () => mainWindow,',
    '\t\t\tgetHost: () => (hostUrl ? { url: hostUrl, cookie: hostCookie || "" } : null),',
    '\t\t});',
    '\t\tPromise.resolve(__uselessReadingBridge.ready).catch((error) => {',
    '\t\t\tconsole.error("[uselessplugin-reading] desktop browser bridge failed to start:", error);',
    '\t\t});',
    '\t} catch (error) {',
    '\t\tconsole.error("[uselessplugin-reading] desktop browser bridge unavailable:", error);',
    '\t}',
    `\t${MAIN_END}`,
    '',
  ].join('\n');
}

function buildPreloadSnippet() {
  // Keep this snippet self-contained: the real DSH preload already provides
  // `electron` (require('electron')), `location`, `process` and contextBridge.
  return [
    '',
    `${PRELOAD_BEGIN}`,
    'if (location.protocol === "dsh-app:" && location.hostname === "app" && process.isMainFrame) {',
    '\t(() => {',
    '\t\tconst __readingIpc = electron.ipcRenderer;',
    '\t\tconst __readingChannel = (name) => `dsh-desktop:reading-${name}`;',
    '\t\tconst __readingInvoke = (name, args) => Promise.resolve(__readingIpc.invoke(__readingChannel(name), args)).catch((error) => ({',
    '\t\t\tok: false,',
    '\t\t\terror: { code: "BRIDGE_UNAVAILABLE", message: String((error && error.message) || error || "desktop bridge unavailable") },',
    '\t\t}));',
    '\t\tconst __readingBounds = (raw) => {',
    '\t\t\tconst finite = (value) => { const n = Number(value); return Number.isFinite(n) ? Math.min(20000, Math.max(0, Math.round(n))) : 0; };',
    '\t\t\treturn { x: finite(raw && raw.x), y: finite(raw && raw.y), width: finite(raw && raw.width), height: finite(raw && raw.height) };',
    '\t\t};',
    '\t\telectron.contextBridge.exposeInMainWorld("dshDesktopReading", {',
    '\t\t\tprotocolVersion: 1,',
    '\t\t\tgetState: () => __readingInvoke("get-state"),',
    '\t\t\topen: (args) => __readingInvoke("open", {',
    '\t\t\t\tsourceId: String((args && args.sourceId) || ""),',
    '\t\t\t\ttarget: args && args.target === "source" ? "source" : "login",',
    '\t\t\t}),',
    '\t\t\tclose: () => __readingInvoke("close"),',
    '\t\t\tcontrol: (action) => __readingInvoke("control", { action: ["back", "forward", "reload", "stop"].includes(String(action)) ? String(action) : "" }),',
    '\t\t\timportSession: (sourceId) => __readingInvoke("import-session", { sourceId: String(sourceId == null ? "" : sourceId) }),',
    '\t\t\tsetBounds: (raw) => { try { __readingIpc.send(__readingChannel("set-bounds"), __readingBounds(raw)); } catch (_error) { /* window is closing */ } },',
    '\t\t\tonEvent: (listener) => {',
    '\t\t\t\tif (typeof listener !== "function") return () => {};',
    '\t\t\t\tconst handler = (_event, payload) => {',
    '\t\t\t\t\ttry { listener(payload && typeof payload === "object" ? payload : {}); } catch (_error) { /* user callback error */ }',
    '\t\t\t\t};',
    '\t\t\t\t__readingIpc.on(__readingChannel("event"), handler);',
    '\t\t\t\treturn () => { try { __readingIpc.off(__readingChannel("event"), handler); } catch (_error) { /* already gone */ } };',
    '\t\t\t},',
    '\t\t});',
    '\t})();',
    '}',
    `// ${PRELOAD_END}`,
    '',
  ].join('\n');
}

function hasMainPatch(text) {
  return String(text).includes(MAIN_BEGIN) && String(text).includes(MAIN_END);
}

function hasPreloadPatch(text) {
  return String(text).includes(PRELOAD_BEGIN) && String(text).includes(PRELOAD_END);
}

function patchMain(text, pluginDir) {
  const source = String(text ?? '');
  if (hasMainPatch(source)) return { text: source, changed: false };
  const expected = MAIN_ANCHOR;
  const first = source.indexOf(expected);
  if (first < 0) throw new Error('DSH main.js anchor not found: DesktopBrowserGuests construction');
  if (source.indexOf(expected, first + 1) >= 0) throw new Error('DSH main.js anchor is not unique');
  const at = first + expected.length;
  const patched = source.slice(0, at) + buildMainSnippet(pluginDir) + source.slice(at);
  if (!hasMainPatch(patched)) throw new Error('main.js patch verification failed');
  return { text: patched, changed: true };
}

function patchPreload(text, { forTesting = false } = {}) {
  const source = String(text ?? '');
  if (hasPreloadPatch(source)) return { text: source, changed: false };
  if (!source.trim()) throw new Error('DSH preload-app.cjs is empty');
  const snippet = buildPreloadSnippet();
  const patched = source.replace(/\s*$/, '') + '\n' + snippet;
  if (!hasPreloadPatch(patched)) throw new Error('preload-app.cjs patch verification failed');
  if (!forTesting) {
    const required = ['electron.contextBridge.exposeInMainWorld("dshDesktop"', 'location.protocol === `dsh-app:`'];
    for (const marker of required) {
      if (!source.includes(marker)) throw new Error(`DSH preload-app.cjs does not look like the expected bundle (missing ${marker})`);
    }
  }
  return { text: patched, changed: true };
}

module.exports = {
  MAIN_BEGIN,
  MAIN_END,
  PRELOAD_BEGIN,
  PRELOAD_END,
  MAIN_ANCHOR,
  PRELOAD_ANCHOR,
  MAIN_MARKER: MAIN_BEGIN,
  PRELOAD_MARKER: PRELOAD_BEGIN,
  pluginBridgePath,
  buildMainSnippet,
  buildPreloadSnippet,
  hasMainPatch,
  hasPreloadPatch,
  patchMain,
  patchPreload,
};
