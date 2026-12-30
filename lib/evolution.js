// Controlled self-evolution for the private reading assistant: plugin-owned
// theme tokens, sandboxed custom tools, and source snapshots/build/test helpers.
// Nothing here can reach outside the plugin checkout or the plugin data dir.

import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { newQuickJSWASMModule } from 'quickjs-emscripten';
import { ErrorCode, ReadingError } from './errors.js';

export const APPEARANCE_FIELDS = Object.freeze([
  'accent', 'onAccent', 'bg', 'panel', 'panel2', 'text', 'text2', 'text3',
  'line', 'lineStrong', 'success', 'warn', 'danger',
]);

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const TOOL_NAME = /^reading_custom_[a-z][a-z0-9_]{1,32}$/;
const PARAM_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/;
const MAX_TOOLS = 12;
const MAX_TOOL_CODE = 20000;
const MAX_FILE_BYTES = 400000;
const BUILD_TIMEOUT_MS = 90000;
const TEST_TIMEOUT_MS = 180000;
const TOOL_TIMEOUT_MS = 800;
const MAX_SNAPSHOTS = 40;
const READABLE_PREFIXES = ['client/', 'lib/', 'tests/', 'docs/'];
const WRITABLE_PREFIXES = ['client/', 'lib/', 'tests/', 'docs/'];

let quickJsPromise = null;
function getQuickJS() {
  if (!quickJsPromise) quickJsPromise = newQuickJSWASMModule();
  return quickJsPromise;
}

function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value, max = 1000) {
  return String(value ?? '').replace(/\u0000/g, '').slice(0, max);
}

function safeJson(value) {
  const raw = JSON.stringify(value === undefined ? null : value);
  return String(raw).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function rgbFromHex(hex) {
  let s = String(hex || '').replace('#', '');
  if (s.length === 3 || s.length === 4) s = s.slice(0, 3).split('').map((c) => c + c).join('');
  if (s.length === 8) s = s.slice(0, 6);
  if (!/^[0-9a-fA-F]{6}$/.test(s)) return null;
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
}

function contrastFor(hex) {
  const rgb = rgbFromHex(hex);
  if (!rgb) return '#ffffff';
  const lin = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  return luminance > 0.48 ? '#0b1220' : '#ffffff';
}

export function normalizeAppearance(raw, { base = {}, replace = false } = {}) {
  if (!plainObject(raw)) throw new ReadingError(ErrorCode.BAD_REQUEST, 'appearance 必须是对象');
  for (const key of Object.keys(raw)) {
    if (!APPEARANCE_FIELDS.includes(key)) throw new ReadingError(ErrorCode.BAD_REQUEST, `未知的外观字段：${key}`);
  }
  const out = replace ? {} : { ...(plainObject(base) ? base : {}) };
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (value === null || value === '') {
      delete out[key];
      continue;
    }
    if (typeof value !== 'string' || value.length > 32 || !HEX_COLOR.test(value.trim())) {
      throw new ReadingError(ErrorCode.BAD_REQUEST, `外观 ${key} 必须是 #RGB、#RRGGBB 等十六进制颜色`);
    }
    out[key] = value.trim().toLowerCase();
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'accent') && !Object.prototype.hasOwnProperty.call(raw, 'onAccent')) {
    if (out.accent) out.onAccent = contrastFor(out.accent);
    else delete out.onAccent;
  }
  return out;
}

export function validateReaderPatch(raw) {
  if (!plainObject(raw)) throw new ReadingError(ErrorCode.BAD_REQUEST, 'settings 补丁必须是对象');
  const out = {};
  for (const key of Object.keys(raw)) {
    if (!['theme', 'fontPx', 'lineHeight'].includes(key)) {
      throw new ReadingError(ErrorCode.BAD_REQUEST, `自定义工具只能调整阅读偏好：theme/fontPx/lineHeight`);
    }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'theme')) {
    if (!['paper', 'sepia', 'green', 'dark'].includes(raw.theme)) {
      throw new ReadingError(ErrorCode.BAD_REQUEST, '未知的阅读主题');
    }
    out.theme = raw.theme;
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'fontPx')) {
    const n = Number(raw.fontPx);
    if (!Number.isFinite(n)) throw new ReadingError(ErrorCode.BAD_REQUEST, 'fontPx 必须是数字');
    out.fontPx = Math.max(14, Math.min(34, Math.trunc(n)));
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'lineHeight')) {
    const n = Number(raw.lineHeight);
    if (!Number.isFinite(n)) throw new ReadingError(ErrorCode.BAD_REQUEST, 'lineHeight 必须是数字');
    out.lineHeight = Math.max(1.4, Math.min(2.6, Math.round(n * 100) / 100));
  }
  return out;
}

function normalizeToolParameters(raw) {
  if (raw === undefined || raw === null) raw = { type: 'object', properties: {} };
  if (!plainObject(raw)) throw new ReadingError(ErrorCode.BAD_REQUEST, 'parameters 必须是 JSON Schema 对象');
  if (raw.type && raw.type !== 'object') throw new ReadingError(ErrorCode.BAD_REQUEST, 'parameters.type 必须是 object');
  const props = raw.properties === undefined ? {} : raw.properties;
  if (!plainObject(props)) throw new ReadingError(ErrorCode.BAD_REQUEST, 'parameters.properties 必须是对象');
  const names = Object.keys(props);
  if (names.length > 16) throw new ReadingError(ErrorCode.BAD_REQUEST, '自定义工具最多 16 个参数');
  const outProps = {};
  for (const name of names) {
    if (!PARAM_NAME.test(name)) throw new ReadingError(ErrorCode.BAD_REQUEST, `参数名不合法：${name}`);
    const p = props[name];
    if (!plainObject(p) || !['string', 'integer', 'number', 'boolean'].includes(p.type)) {
      throw new ReadingError(ErrorCode.BAD_REQUEST, `参数 ${name} 仅支持 string/integer/number/boolean`);
    }
    const item = { type: p.type };
    if (p.description !== undefined) item.description = text(p.description, 300);
    if (p.type === 'string') {
      if (p.minLength !== undefined) item.minLength = Math.max(0, Math.min(100000, Math.trunc(Number(p.minLength) || 0)));
      if (p.maxLength !== undefined) item.maxLength = Math.max(1, Math.min(100000, Math.trunc(Number(p.maxLength) || 1000)));
    }
    if (p.type === 'integer' || p.type === 'number') {
      if (p.minimum !== undefined && Number.isFinite(Number(p.minimum))) item.minimum = Number(p.minimum);
      if (p.maximum !== undefined && Number.isFinite(Number(p.maximum))) item.maximum = Number(p.maximum);
    }
    if (Array.isArray(p.enum)) {
      const allowed = p.enum.filter((v) => ['string', 'number', 'boolean'].includes(typeof v)).slice(0, 40);
      if (allowed.length) item.enum = allowed;
    }
    outProps[name] = item;
  }
  const required = Array.isArray(raw.required) ? raw.required.filter((n) => typeof n === 'string' && outProps[n]) : [];
  return { type: 'object', properties: outProps, ...(required.length ? { required } : {}), additionalProperties: false };
}

function validateToolArgs(schema, args) {
  if (!plainObject(args)) throw new ReadingError(ErrorCode.BAD_REQUEST, 'args 必须是 JSON 对象');
  const props = schema.properties || {};
  for (const key of Object.keys(args)) {
    if (!Object.prototype.hasOwnProperty.call(props, key)) {
      throw new ReadingError(ErrorCode.BAD_REQUEST, `工具不接受参数 ${key}`);
    }
  }
  for (const key of schema.required || []) {
    if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] === undefined || args[key] === null) {
      throw new ReadingError(ErrorCode.BAD_REQUEST, `缺少必填参数 ${key}`);
    }
  }
  for (const [key, def] of Object.entries(props)) {
    if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] === undefined) continue;
    const value = args[key];
    if (def.type === 'string') {
      if (typeof value !== 'string') throw new ReadingError(ErrorCode.BAD_REQUEST, `参数 ${key} 必须是字符串`);
      if (def.minLength !== undefined && value.length < def.minLength) throw new ReadingError(ErrorCode.BAD_REQUEST, `参数 ${key} 过短`);
      if (def.maxLength !== undefined && value.length > def.maxLength) throw new ReadingError(ErrorCode.BAD_REQUEST, `参数 ${key} 过长`);
    } else if (def.type === 'integer') {
      if (!Number.isInteger(value)) throw new ReadingError(ErrorCode.BAD_REQUEST, `参数 ${key} 必须是整数`);
      if (def.minimum !== undefined && value < def.minimum) throw new ReadingError(ErrorCode.BAD_REQUEST, `参数 ${key} 过小`);
      if (def.maximum !== undefined && value > def.maximum) throw new ReadingError(ErrorCode.BAD_REQUEST, `参数 ${key} 过大`);
    } else if (def.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new ReadingError(ErrorCode.BAD_REQUEST, `参数 ${key} 必须是数字`);
      if (def.minimum !== undefined && value < def.minimum) throw new ReadingError(ErrorCode.BAD_REQUEST, `参数 ${key} 过小`);
      if (def.maximum !== undefined && value > def.maximum) throw new ReadingError(ErrorCode.BAD_REQUEST, `参数 ${key} 过大`);
    } else if (def.type === 'boolean' && typeof value !== 'boolean') {
      throw new ReadingError(ErrorCode.BAD_REQUEST, `参数 ${key} 必须是布尔值`);
    }
    if (Array.isArray(def.enum) && !def.enum.includes(value)) {
      throw new ReadingError(ErrorCode.BAD_REQUEST, `参数 ${key} 不在允许值中`);
    }
  }
  return args;
}

async function evaluateToolCode(code, input, state) {
  const QuickJS = await getQuickJS();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(8 * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  runtime.setInterruptHandler(() => Date.now() > deadline);
  const deadline = Date.now() + TOOL_TIMEOUT_MS;
  const context = runtime.newContext();
  try {
    const source = `(function(){ "use strict"; var input = ${safeJson(input)}; var state = ${safeJson(state)};\n${code}\n})()`;
    const result = context.evalCode(source);
    if (result.error) {
      let detail = '未知错误';
      try {
        const err = context.dump(result.error);
        detail = text(err && (err.message || err.name) || detail, 500);
      } catch { /* ignore */ }
      result.error.dispose();
      throw new ReadingError(ErrorCode.BAD_REQUEST, `自定义工具执行失败：${detail}`);
    }
    try {
      return context.dump(result.value);
    } finally {
      result.value.dispose();
    }
  } finally {
    context.dispose();
    runtime.dispose();
  }
}

async function validateToolCodeSyntax(code) {
  const QuickJS = await getQuickJS();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(4 * 1024 * 1024);
  const context = runtime.newContext();
  try {
    const result = context.evalCode(`typeof (function(input, state) { "use strict";\n${code}\n})`);
    if (result.error) {
      let detail = '语法错误';
      try {
        const err = context.dump(result.error);
        detail = text(err && (err.message || err.name) || detail, 500);
      } catch { /* ignore */ }
      result.error.dispose();
      throw new ReadingError(ErrorCode.BAD_REQUEST, `自定义工具代码无法编译：${detail}`);
    }
    const type = context.dump(result.value);
    result.value.dispose();
    if (type !== 'function') throw new ReadingError(ErrorCode.BAD_REQUEST, '自定义工具代码无法编译');
  } finally {
    context.dispose();
    runtime.dispose();
  }
}

function runProcess(command, args, { cwd, timeoutMs, env }) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let child;
    try {
      child = spawn(command, args, {
        cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }
    let output = '';
    let timedOut = false;
    const push = (chunk) => {
      output += chunk.toString('utf8');
      if (output.length > 240000) output = output.slice(-160000);
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        ok: code === 0 && !timedOut,
        exitCode: code === null ? -1 : code,
        signal: signal || '',
        timedOut,
        durationMs: Date.now() - started,
        output: output.length > 14000 ? `…${output.slice(-14000)}` : output,
      });
    });
  });
}

export class EvolutionManager {
  constructor({ pluginRoot, dataDir }) {
    if (!pluginRoot || !dataDir) throw new Error('EvolutionManager requires pluginRoot and dataDir');
    this.root = path.resolve(pluginRoot);
    this.dataDir = path.resolve(dataDir);
    this.evoDir = path.join(this.dataDir, 'evolution');
    this.toolsFile = path.join(this.evoDir, 'tools.json');
    this.snapshotsDir = path.join(this.evoDir, 'snapshots');
    this.snapshotIndexFile = path.join(this.evoDir, 'snapshots.json');
    this.tools = [];
    this.snapshotIndex = [];
    this.initialized = false;
    this._initPromise = null;
    this._chain = Promise.resolve();
  }

  async init() {
    if (this.initialized) return this;
    if (!this._initPromise) {
      this._initPromise = (async () => {
        await fs.mkdir(this.snapshotsDir, { recursive: true });
        let loadedTools = [];
        try { loadedTools = JSON.parse(await fs.readFile(this.toolsFile, 'utf8')); } catch { loadedTools = []; }
        this.tools = (Array.isArray(loadedTools) ? loadedTools : []).filter((tool) => (
          plainObject(tool) && TOOL_NAME.test(String(tool.name || '')) && typeof tool.code === 'string'
        )).map((tool) => ({
          name: tool.name,
          description: text(tool.description, 1000),
          parameters: normalizeToolParameters(tool.parameters),
          code: tool.code,
          version: Math.max(1, Number(tool.version) || 1),
          createdAt: tool.createdAt || '',
          updatedAt: tool.updatedAt || '',
        })).slice(0, MAX_TOOLS);
        let index = [];
        try { index = JSON.parse(await fs.readFile(this.snapshotIndexFile, 'utf8')); } catch { index = []; }
        this.snapshotIndex = Array.isArray(index) ? index.slice(-MAX_SNAPSHOTS) : [];
        this.initialized = true;
        return this;
      })().catch((error) => { this._initPromise = null; throw error; });
    }
    return this._initPromise;
  }

  _serial(fn) {
    const next = this._chain.then(fn, fn);
    this._chain = next.catch(() => {});
    return next;
  }

  async _saveTools() {
    await fs.mkdir(this.evoDir, { recursive: true });
    const tmp = `${this.toolsFile}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.tools, null, 2), 'utf8');
    await fs.rename(tmp, this.toolsFile);
  }

  async _saveSnapshotIndex() {
    await fs.mkdir(this.evoDir, { recursive: true });
    const tmp = `${this.snapshotIndexFile}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.snapshotIndex, null, 2), 'utf8');
    await fs.rename(tmp, this.snapshotIndexFile);
  }

  _checkRel(rel, { write = false } = {}) {
    if (typeof rel !== 'string' || !rel.trim()) throw new ReadingError(ErrorCode.BAD_REQUEST, 'path 不能为空');
    const raw = rel.trim().replace(/\\/g, '/');
    if (raw.startsWith('/') || /^[a-zA-Z]:/.test(raw) || raw.includes('\0')) {
      throw new ReadingError(ErrorCode.BAD_REQUEST, '只能访问插件目录内的相对路径');
    }
    const norm = path.posix.normalize(raw.replace(/^\.\//, ''));
    if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || norm.includes('/../')) {
      throw new ReadingError(ErrorCode.BAD_REQUEST, '路径不能离开插件目录');
    }
    const readable = norm === 'README.md' || READABLE_PREFIXES.some((prefix) => norm.startsWith(prefix));
    if (!readable) throw new ReadingError(ErrorCode.BAD_REQUEST, '只允许访问插件自身的 client、lib、tests、docs 目录与 README.md');
    if (write) {
      const writable = WRITABLE_PREFIXES.some((prefix) => norm.startsWith(prefix));
      if (!writable) throw new ReadingError(ErrorCode.BAD_REQUEST, '该文件不允许修改');
      if (norm === 'client/client.js') throw new ReadingError(ErrorCode.BAD_REQUEST, 'client/client.js 是构建产物，请修改 client 源文件后运行 build');
      const extOk = norm.startsWith('client/') || norm.startsWith('lib/')
        ? /\.(js|css)$/.test(norm)
        : norm.startsWith('tests/') ? /\.(m?js)$/.test(norm) : /\.md$/.test(norm);
      if (!extOk) throw new ReadingError(ErrorCode.BAD_REQUEST, '不允许修改该类型的文件');
    }
    return norm;
  }

  async _absChecked(rel) {
    const abs = path.resolve(this.root, rel);
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) {
      throw new ReadingError(ErrorCode.BAD_REQUEST, '路径不能离开插件目录');
    }
    let cur = this.root;
    for (const segment of rel.split('/')) {
      cur = path.join(cur, segment);
      try {
        const stat = await fs.lstat(cur);
        if (stat.isSymbolicLink()) throw new ReadingError(ErrorCode.BAD_REQUEST, '不允许通过符号链接访问插件外部');
      } catch (error) {
        if (error && error.code === 'ENOENT') break;
        throw error;
      }
    }
    return abs;
  }

  getTools() {
    return this.tools.map((tool) => ({
      name: tool.name, description: tool.description, parameters: JSON.parse(JSON.stringify(tool.parameters)),
      version: tool.version, createdAt: tool.createdAt, updatedAt: tool.updatedAt,
    }));
  }

  toolSchemas() {
    return this.tools.map((tool) => ({
      name: tool.name, description: tool.description,
      parameters: JSON.parse(JSON.stringify(tool.parameters)),
    }));
  }

  async _snapshot(action, changes) {
    const id = `s_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const record = { id, at: new Date().toISOString(), action, changes };
    await fs.writeFile(path.join(this.snapshotsDir, `${id}.json`), JSON.stringify(record), 'utf8');
    this.snapshotIndex.push({ id, at: record.at, action, paths: changes.map((c) => c.path) });
    while (this.snapshotIndex.length > MAX_SNAPSHOTS) {
      const old = this.snapshotIndex.shift();
      try { await fs.rm(path.join(this.snapshotsDir, `${old.id}.json`), { force: true }); } catch { /* ignore */ }
    }
    await this._saveSnapshotIndex();
    return id;
  }

  async _readExisting(abs) {
    try { return await fs.readFile(abs, 'utf8'); } catch (error) {
      if (error && error.code === 'ENOENT') return null;
      throw error;
    }
  }

  _scope(rel) {
    if (rel.startsWith('client/')) return 'client';
    if (rel.startsWith('lib/')) return 'backend';
    if (rel.startsWith('tests/')) return 'tests';
    return 'docs';
  }

  async _writeUnlocked(rel, content, action) {
    const abs = await this._absChecked(rel);
    const before = await this._readExisting(abs);
    let snapshotId = '';
    if (before !== content) {
      snapshotId = await this._snapshot(action, [{ path: rel, before }]);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, content, 'utf8');
      await fs.rename(tmp, abs);
    }
    const scope = this._scope(rel);
    return {
      ok: true, path: rel, changed: before !== content,
      bytes: Buffer.byteLength(content, 'utf8'), lines: content ? content.split('\n').length : 0,
      snapshotId, scope,
      requiresPageReload: scope === 'client', requiresHostReload: scope === 'backend',
      note: scope === 'client' ? '前端源文件已修改；运行 build/check 后让用户刷新页面应用新界面。'
        : scope === 'backend' ? '后端源文件已修改；需在 DSH 重载插件后才会生效。'
          : scope === 'tests' ? '测试文件已修改；运行 test/check 验证。' : '文档已更新。',
    };
  }

  async listFiles({ write = false } = {}) {
    const out = [];
    const walk = async (dirRel, depth) => {
      if (depth > 5) return;
      const absDir = path.join(this.root, dirRel);
      let entries = [];
      try { entries = await fs.readdir(absDir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries.slice(0, 400)) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        const rel = `${dirRel}/${entry.name}`.replace(/\\/g, '/');
        if (entry.isDirectory()) await walk(rel, depth + 1);
        else if (entry.isFile()) {
          try {
            const stat = await fs.stat(path.join(absDir, entry.name));
            let writable = false;
            if (write) {
              try { this._checkRel(rel, { write: true }); writable = true; } catch { writable = false; }
            }
            out.push({ path: rel, bytes: stat.size, writable });
          } catch { /* ignore */ }
        }
      }
    };
    for (const prefix of ['client', 'lib', 'tests', 'docs']) await walk(prefix, 0);
    try {
      const stat = await fs.stat(path.join(this.root, 'README.md'));
      out.push({ path: 'README.md', bytes: stat.size, writable: !!write });
    } catch { /* ignore */ }
    out.sort((a, b) => a.path.localeCompare(b.path));
    return { ok: true, root: '插件源码目录', files: out.slice(0, 600), truncated: out.length > 600 };
  }

  async inspect() {
    const listing = await this.listFiles({ write: true });
    let builtBytes = 0;
    try { builtBytes = (await fs.stat(path.join(this.root, 'client/client.js'))).size; } catch { /* ignore */ }
    return {
      ok: true, root: '插件源码目录', allowed: [...WRITABLE_PREFIXES, 'README.md'],
      files: listing.files.filter((f) => /^(client\/parts|client\/styles\.css|lib\/|tests\/|docs\/|README)/.test(f.path))
        .map((f) => f.path).slice(0, 120),
      builtClientBytes: builtBytes, customTools: this.getTools().map((t) => ({ name: t.name, description: t.description, version: t.version })),
    };
  }

  async listFilesAction() {
    await this.init();
    return this._serial(() => this.listFiles({ write: true }));
  }

  async readFile(payload = {}) {
    await this.init();
    return this._serial(async () => {
      const rel = this._checkRel(payload.path);
      const abs = await this._absChecked(rel);
      const raw = await this._readExisting(abs);
      if (raw === null) throw new ReadingError(ErrorCode.NOT_FOUND, `文件不存在：${rel}`);
      const allLines = raw.split('\n');
      const totalLines = allLines.length;
      const startLine = Math.max(1, Math.min(totalLines, Math.trunc(Number(payload.startLine) || 1)));
      const requestedEnd = Math.trunc(Number(payload.endLine) || totalLines);
      const endLine = Math.max(startLine, Math.min(totalLines, requestedEnd));
      let content = allLines.slice(startLine - 1, endLine).join('\n');
      let truncated = false;
      if (content.length > 30000) { content = content.slice(0, 30000); truncated = true; }
      return {
        ok: true, path: rel, totalLines, startLine, endLine, truncated,
        ...(truncated ? { note: '内容已截断到 30000 字符，请用 startLine/endLine 分段读取' } : {}),
        content,
      };
    });
  }

  async writeFile(payload = {}) {
    await this.init();
    if (typeof payload.content !== 'string') throw new ReadingError(ErrorCode.BAD_REQUEST, 'content 必须是字符串');
    if (payload.content.length > MAX_FILE_BYTES) throw new ReadingError(ErrorCode.BAD_REQUEST, '文件内容过长');
    return this._serial(async () => {
      const rel = this._checkRel(payload.path, { write: true });
      return this._writeUnlocked(rel, payload.content, 'write_file');
    });
  }

  async replaceInFile(payload = {}) {
    await this.init();
    const find = payload.find;
    const replace = payload.replace;
    if (typeof find !== 'string' || !find.length) throw new ReadingError(ErrorCode.BAD_REQUEST, 'find 必须是非空字符串');
    if (typeof replace !== 'string') throw new ReadingError(ErrorCode.BAD_REQUEST, 'replace 必须是字符串');
    if (find.length > 8000 || replace.length > 20000) throw new ReadingError(ErrorCode.BAD_REQUEST, '替换片段过长');
    return this._serial(async () => {
      const rel = this._checkRel(payload.path, { write: true });
      const abs = await this._absChecked(rel);
      const before = await this._readExisting(abs);
      if (before === null) throw new ReadingError(ErrorCode.NOT_FOUND, `文件不存在：${rel}`);
      const parts = before.split(find);
      const count = parts.length - 1;
      if (count < 1) throw new ReadingError(ErrorCode.BAD_REQUEST, 'find 在文件中未找到');
      if (count > 1 && payload.all !== true) {
        throw new ReadingError(ErrorCode.BAD_REQUEST, `find 在文件中出现 ${count} 次；请提供更长的上下文或设置 all=true`);
      }
      const next = payload.all === true ? parts.join(replace) : parts[0] + replace + parts.slice(1).join(find);
      if (next.length > MAX_FILE_BYTES) throw new ReadingError(ErrorCode.BAD_REQUEST, '修改后的文件过长');
      const info = await this._writeUnlocked(rel, next, 'replace_in_file');
      return { ...info, replacements: payload.all === true ? count : 1 };
    });
  }

  async history() {
    await this.init();
    return this._serial(async () => ({ ok: true, snapshots: this.snapshotIndex.slice(-20).reverse() }));
  }

  async rollback(payload = {}) {
    await this.init();
    return this._serial(async () => {
      const latest = this.snapshotIndex[this.snapshotIndex.length - 1];
      const id = payload.snapshotId ? String(payload.snapshotId) : latest?.id;
      if (!id) throw new ReadingError(ErrorCode.NOT_FOUND, '没有可回滚的快照');
      const entry = this.snapshotIndex.find((item) => item.id === id);
      if (!entry) throw new ReadingError(ErrorCode.NOT_FOUND, '未找到该快照');
      let record;
      try { record = JSON.parse(await fs.readFile(path.join(this.snapshotsDir, `${id}.json`), 'utf8')); } catch {
        throw new ReadingError(ErrorCode.NOT_FOUND, '快照文件不存在');
      }
      const restored = [];
      for (const change of record.changes || []) {
        const rel = this._checkRel(change.path, { write: true });
        const abs = await this._absChecked(rel);
        if (change.before === null || change.before === undefined) await fs.rm(abs, { force: true });
        else await fs.writeFile(abs, change.before, 'utf8');
        restored.push(rel);
      }
      return { ok: true, snapshotId: id, restored, note: '源码已回滚；如涉及前端请重新 build 并刷新页面，如涉及后端请在 DSH 重载插件。' };
    });
  }

  async _runNode(args, timeoutMs, label) {
    const env = { ...process.env };
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
    try {
      const result = await runProcess(process.execPath, args, { cwd: this.root, timeoutMs, env });
      return { ...result, action: label, note: result.ok ? `${label} 通过。` : `${label} 未通过，请根据输出修改后重试。` };
    } catch (error) {
      return { ok: false, exitCode: -1, timedOut: false, durationMs: 0, action: label, output: text(error && error.message || error, 2000), note: `${label} 启动失败。` };
    }
  }

  async build() {
    await this.init();
    return this._serial(() => this._runNode(['scripts/build-client.mjs'], BUILD_TIMEOUT_MS, 'build'));
  }

  async test() {
    await this.init();
    return this._serial(async () => {
      let files = [];
      try {
        files = (await fs.readdir(path.join(this.root, 'tests'))).filter((f) => /\.test\.mjs$/.test(f)).sort()
          .map((f) => `tests/${f}`);
      } catch { files = []; }
      if (!files.length) return { ok: false, exitCode: -1, timedOut: false, durationMs: 0, action: 'test', output: '没有找到 tests/*.test.mjs', note: 'test 无法运行。' };
      return this._runNode(['--test', ...files], TEST_TIMEOUT_MS, 'test');
    });
  }

  async check() {
    await this.init();
    const build = await this.build();
    if (!build.ok) return { ok: false, action: 'check', build };
    const tests = await this.test();
    return { ok: Boolean(tests.ok), action: 'check', build, test: tests, note: tests.ok ? '构建与测试全部通过。' : '构建通过，但测试未通过；请根据 test 输出修复。' };
  }

  async createTool(payload = {}) {
    await this.init();
    const name = String(payload.name || '').trim();
    if (!TOOL_NAME.test(name)) throw new ReadingError(ErrorCode.BAD_REQUEST, '工具名必须匹配 reading_custom_[a-z][a-z0-9_]{1,32}');
    const description = text(payload.description, 1000).trim();
    if (description.length < 4) throw new ReadingError(ErrorCode.BAD_REQUEST, 'description 不能为空');
    const code = String(payload.code || '');
    if (!code.trim()) throw new ReadingError(ErrorCode.BAD_REQUEST, 'code 不能为空');
    if (code.length > MAX_TOOL_CODE) throw new ReadingError(ErrorCode.BAD_REQUEST, 'code 过长');
    const parameters = normalizeToolParameters(payload.parameters);
    await validateToolCodeSyntax(code);
    return this._serial(async () => {
      if (this.tools.some((t) => t.name === name)) throw new ReadingError(ErrorCode.BAD_REQUEST, '同名工具已存在，请使用 update');
      if (this.tools.length >= MAX_TOOLS) throw new ReadingError(ErrorCode.BAD_REQUEST, `最多保存 ${MAX_TOOLS} 个自定义工具`);
      const now = new Date().toISOString();
      this.tools.push({ name, description, parameters, code, version: 1, createdAt: now, updatedAt: now });
      await this._saveTools();
      return { ok: true, created: name, parameters, note: '自定义工具已保存；下一轮即可直接调用，也可用 reading_toolsmith action=call 立即调用。' };
    });
  }

  async updateTool(payload = {}) {
    await this.init();
    const name = String(payload.name || '').trim();
    if (!TOOL_NAME.test(name)) throw new ReadingError(ErrorCode.BAD_REQUEST, '工具名不合法');
    const code = payload.code === undefined ? null : String(payload.code || '');
    if (code !== null) {
      if (!code.trim()) throw new ReadingError(ErrorCode.BAD_REQUEST, 'code 不能为空');
      if (code.length > MAX_TOOL_CODE) throw new ReadingError(ErrorCode.BAD_REQUEST, 'code 过长');
      await validateToolCodeSyntax(code);
    }
    const description = payload.description === undefined ? null : text(payload.description, 1000).trim();
    const parameters = payload.parameters === undefined ? null : normalizeToolParameters(payload.parameters);
    return this._serial(async () => {
      const tool = this.tools.find((t) => t.name === name);
      if (!tool) throw new ReadingError(ErrorCode.NOT_FOUND, `未找到自定义工具 ${name}`);
      if (description !== null) tool.description = description;
      if (parameters !== null) tool.parameters = parameters;
      if (code !== null) tool.code = code;
      tool.version += 1;
      tool.updatedAt = new Date().toISOString();
      await this._saveTools();
      return { ok: true, updated: name, version: tool.version };
    });
  }

  async deleteTool(payload = {}) {
    await this.init();
    const name = String(payload.name || '').trim();
    return this._serial(async () => {
      const idx = this.tools.findIndex((t) => t.name === name);
      if (idx < 0) throw new ReadingError(ErrorCode.NOT_FOUND, `未找到自定义工具 ${name}`);
      this.tools.splice(idx, 1);
      await this._saveTools();
      return { ok: true, deleted: name };
    });
  }

  async callTool(name, rawArgs, service) {
    await this.init();
    const tool = this.tools.find((t) => t.name === name);
    if (!tool) throw new ReadingError(ErrorCode.BAD_REQUEST, `未找到自定义插件工具 ${name}`);
    const args = validateToolArgs(tool.parameters, plainObject(rawArgs) ? rawArgs : {});
    const state = service ? service.evolutionState() : {};
    const plan = await evaluateToolCode(tool.code, args, state);
    if (!plainObject(plan)) throw new ReadingError(ErrorCode.BAD_REQUEST, '自定义工具必须返回对象 { result, effects }');
    const effects = Array.isArray(plan.effects) ? plan.effects.slice(0, 12) : [];
    const applied = await service.applyEvolutionEffects(effects);
    return {
      ok: true, tool: name, result: plan.result === undefined ? null : plan.result,
      applied, appearance: service.evolutionState().appearance,
    };
  }
}
