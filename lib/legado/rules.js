// Legado rule evaluator: default Jsoup-style chains, CSS mode, JSONPath subset,
// JavaScript snippets (isolated worker), regex post-processing, and || / && / %% combinators.
import { load } from 'cheerio';
import { ErrorCode, ReadingError } from '../errors.js';
import { runLegadoJs } from './runtime.js';

const ATTR_TOKENS = new Set([
  'text', 'textNodes', 'ownText', 'html', 'all', 'href', 'src', 'title', 'alt', 'content', 'value',
  'data-src', 'data-original', 'data-url', 'data-id', 'data-cover', 'data-name', 'poster', 'datetime',
]);

function text(value) {
  return value === undefined || value === null ? '' : String(value);
}

function isBlank(value) {
  return value === undefined || value === null || value === '' || (typeof value === 'string' && value.trim() === '');
}

function valueToText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item) => valueToText(item)).filter((item) => item !== '').join('\n');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function renderPath(path, env) {
  if (!path) return '';
  const raw = String(path).trim();
  const vars = env && typeof env.env === 'object' && env.env ? env.env : {};
  const replace = (match, key) => {
    const k = key.trim();
    if (Object.prototype.hasOwnProperty.call(vars, k)) return vars[k] === undefined || vars[k] === null ? '' : String(vars[k]);
    if (Object.prototype.hasOwnProperty.call(env, k) && typeof env[k] !== 'object') return String(env[k] ?? '');
    return match;
  };
  let out = raw.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, replace);
  // Legado URL templates also use {{key}} / {{page}}; support common global forms.
  out = out.replace(/\{\{\s*(key|searchKey)\s*\}\}/g, (_m, k) => text(vars[k]));
  out = out.replace(/\{\{\s*(page|searchPage)\s*\}\}/g, (_m, k) => text(vars[k]));
  return out;
}

export function resolveUrl(url, baseUrl) {
  const raw = text(url).trim();
  if (!raw) return '';
  try { return new URL(raw, baseUrl || undefined).toString(); } catch { return raw; }
}

// ---------- operator scanning ----------
function findOperator(textValue, stopAtJs = true) {
  let quote = '';
  let depth = 0;
  let op = '';
  let pos = -1;
  for (let i = 0; i < textValue.length; i++) {
    const ch = textValue[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) continue;
    if (stopAtJs && (textValue.startsWith('@js:', i) || textValue.startsWith('<js>', i))) {
      // JS code is opaque for rule combinators; keep scanning for earlier operators only.
      break;
    }
    const two = textValue.slice(i, i + 2);
    if (two === '||' || two === '&&' || two === '%%') {
      if (!op) { op = two; pos = i; }
    }
  }
  return op ? { op, pos } : null;
}

function splitByOperator(textValue, op) {
  const parts = [];
  let start = 0;
  let quote = '';
  let depth = 0;
  for (let i = 0; i < textValue.length; i++) {
    const ch = textValue[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) continue;
    if (textValue.startsWith('@js:', i) || textValue.startsWith('<js>', i)) break;
    if (textValue.startsWith(op, i)) {
      parts.push(textValue.slice(start, i));
      i += op.length - 1;
      start = i + 1;
    }
  }
  parts.push(textValue.slice(start));
  return parts;
}

function splitChain(rule) {
  const parts = [];
  let start = 0;
  let quote = '';
  let depth = 0;
  for (let i = 0; i < rule.length; i++) {
    const ch = rule[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[') { depth++; continue; }
    if (ch === ')' || ch === ']') { depth = Math.max(0, depth - 1); continue; }
    if (ch === '@' && depth === 0) {
      if (rule.startsWith('@js:', i) || rule.startsWith('@json:', i) || rule.startsWith('@css:', i) || rule.startsWith('@CSS:', i) || rule.startsWith('@JSON:', i) || rule.startsWith('@JS:', i)) {
        // Mode switches inside a chain: keep the rest as one stage.
        parts.push(rule.slice(start, i));
        parts.push(rule.slice(i));
        start = rule.length;
        break;
      }
      parts.push(rule.slice(start, i));
      start = i + 1;
    }
  }
  if (start < rule.length) parts.push(rule.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part !== '');
}

// ---------- regex suffix ----------
function splitRegexTail(rule) {
  const idx = rule.indexOf('##');
  if (idx < 0) return { base: rule, regex: null };
  const parts = rule.split('##');
  return {
    base: parts[0].trim(),
    regex: { pattern: parts[1] ?? '', replacement: parts[2] ?? '', replaceFirst: parts.length > 3 },
  };
}

function normalizeJavaRegex(pattern) {
  let source = String(pattern ?? '');
  let flags = 'g';
  const m = source.match(/^\(\?([a-zA-Z]+)\)/);
  if (m) {
    source = source.slice(m[0].length);
    for (const flag of m[1]) {
      if (flag === 'i' || flag === 'm' || flag === 's' || flag === 'u') {
        if (!flags.includes(flag)) flags += flag;
      }
    }
  }
  return { source, flags };
}

function applyRegex(value, regex, replaceFirst = false) {
  const input = text(value);
  if (!regex || !regex.pattern) return input;
  try {
    const { source, flags } = normalizeJavaRegex(regex.pattern);
    const actualFlags = regex.replaceFirst ? flags.replace('g', '') : flags;
    const re = new RegExp(source, actualFlags);
    const replacement = String(regex.replacement ?? '').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
    return input.replace(re, replacement);
  } catch (error) {
    throw new ReadingError(ErrorCode.PARSE_ERROR, `正则规则无效：${error?.message || error}`);
  }
}

// ---------- JSONPath subset ----------
function stripQuotes(value) {
  const s = String(value ?? '').trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    try { return JSON.parse(s.startsWith('"') ? s : `"${s.slice(1, -1).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`); } catch { return s.slice(1, -1); }
  }
  return s;
}

function parseJsonPath(path) {
  let raw = String(path ?? '').trim();
  if (raw.startsWith('@json:')) raw = raw.slice(6).trim();
  if (raw.startsWith('@JSON:')) raw = raw.slice(6).trim();
  if (!raw) return [];
  if (raw.startsWith('$')) raw = raw.slice(1);
  else if (raw.startsWith('@')) raw = raw.slice(1);
  const steps = [];
  let i = 0;
  while (i < raw.length) {
    if (raw.startsWith('..', i)) {
      i += 2;
      if (raw[i] === '*') { steps.push({ type: 'recursive' }); i++; continue; }
      if (raw[i] === '[') {
        const end = findClosingBracket(raw, i);
        const content = raw.slice(i + 1, end).trim();
        if (content === '*') steps.push({ type: 'recursive' });
        else steps.push({ type: 'recursive', key: stripQuotes(content) });
        i = end + 1;
        continue;
      }
      let start = i;
      while (i < raw.length && raw[i] !== '.' && raw[i] !== '[') i++;
      const key = raw.slice(start, i).trim();
      if (key) steps.push({ type: 'recursive', key });
      continue;
    }
    if (raw[i] === '.') {
      i++;
      if (raw[i] === '*') { steps.push({ type: 'wildcard' }); i++; continue; }
      let start = i;
      while (i < raw.length && raw[i] !== '.' && raw[i] !== '[') i++;
      const key = raw.slice(start, i).trim();
      if (key) steps.push({ type: 'child', key });
      continue;
    }
    if (raw[i] === '[') {
      const end = findClosingBracket(raw, i);
      const content = raw.slice(i + 1, end).trim();
      i = end + 1;
      if (content === '*') { steps.push({ type: 'wildcard' }); continue; }
      if (content.startsWith('?')) { steps.push({ type: 'filter', expr: content.slice(1).trim().replace(/^\((.*)\)$/, '$1') }); continue; }
      if (/^-?\d+$/.test(content)) { steps.push({ type: 'index', index: Number(content) }); continue; }
      if (/^[^,]+:[^,]*$/.test(content) && !content.includes("'") && !content.includes('"')) {
        const [startRaw, endRaw, stepRaw] = content.split(':');
        const toInt = (v) => v === undefined || String(v).trim() === '' ? null : Number(v);
        steps.push({ type: 'slice', start: toInt(startRaw), end: toInt(endRaw), step: toInt(stepRaw) ?? 1 });
        continue;
      }
      const union = splitTopLevelComma(content).map((part) => stripQuotes(part));
      steps.push({ type: 'union', keys: union });
      continue;
    }
    let start = i;
    while (i < raw.length && raw[i] !== '.' && raw[i] !== '[') i++;
    const key = raw.slice(start, i).trim();
    if (key) steps.push({ type: 'child', key });
  }
  return steps;
}

function findClosingBracket(raw, open) {
  let depth = 0;
  let quote = '';
  for (let i = open; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[') depth++;
    else if (ch === ']') { depth--; if (depth === 0) return i; }
  }
  return raw.length - 1;
}

function splitTopLevelComma(input) {
  const parts = [];
  let start = 0, quote = '', depth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) { parts.push(input.slice(start, i)); start = i + 1; }
  }
  parts.push(input.slice(start));
  return parts;
}

function getAllDescendants(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) { out.push(item); getAllDescendants(item, out); }
  } else if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) { out.push(value[key]); getAllDescendants(value[key], out); }
  }
  return out;
}

function collectRecursive(value, key, out) {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (key === undefined) out.push(item);
      else if (item && typeof item === 'object' && !Array.isArray(item) && Object.prototype.hasOwnProperty.call(item, key)) out.push(item[key]);
      collectRecursive(item, key, out);
    }
  } else if (value && typeof value === 'object') {
    for (const k of Object.keys(value)) {
      const child = value[k];
      if (key !== undefined && k === key) out.push(child);
      collectRecursive(child, key, out);
    }
  }
}

function getPathValue(item, pathExpr) {
  let raw = String(pathExpr ?? '').trim();
  if (raw.startsWith('@')) raw = raw.slice(1);
  if (raw.startsWith('.')) raw = raw.slice(1);
  if (!raw) return item;
  const pieces = raw.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let current = item;
  for (const piece of pieces) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current) && /^-?\d+$/.test(piece)) current = current[Number(piece)];
    else if (typeof current === 'object') current = current[piece];
    else return undefined;
  }
  return current;
}

function splitLogical(expr, op) {
  const parts = [];
  let start = 0, quote = '', depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (depth === 0 && expr.startsWith(op, i)) { parts.push(expr.slice(start, i)); i++; start = i + 1; }
  }
  parts.push(expr.slice(start));
  return parts;
}

function evalFilter(expr, item) {
  const src = String(expr ?? '').trim();
  if (src.includes('||')) return splitLogical(src, '||').some((part) => evalFilter(part, item));
  if (src.includes('&&')) return splitLogical(src, '&&').every((part) => evalFilter(part, item));
  const unwrapped = src.startsWith('(') && src.endsWith(')') ? src.slice(1, -1).trim() : src;
  const m = unwrapped.match(/^(@(?:\.?[^=!<>~]*?)?)\s*(==|!=|>=|<=|>|<|=~)\s*([\s\S]+)$/);
  if (!m) {
    const value = getPathValue(item, unwrapped);
    return Boolean(value);
  }
  const left = getPathValue(item, m[1]);
  const op = m[2];
  const rightRaw = m[3].trim();
  if (op === '=~') {
    const rm = rightRaw.match(/^\/(.*)\/([a-z]*)$/);
    if (!rm) return false;
    try { return new RegExp(rm[1], rm[2]).test(text(left)); } catch { return false; }
  }
  let right;
  if ((rightRaw.startsWith("'") && rightRaw.endsWith("'")) || (rightRaw.startsWith('"') && rightRaw.endsWith('"'))) right = stripQuotes(rightRaw);
  else if (rightRaw === 'true') right = true;
  else if (rightRaw === 'false') right = false;
  else if (rightRaw === 'null') right = null;
  else if (/^-?\d+(\.\d+)?$/.test(rightRaw)) right = Number(rightRaw);
  else right = getPathValue(item, rightRaw);
  switch (op) {
    case '==': return left == right || (left !== undefined && right !== undefined && String(left) === String(right));
    case '!=': return !(left == right || (left !== undefined && right !== undefined && String(left) === String(right)));
    case '>': return Number(left) > Number(right);
    case '<': return Number(left) < Number(right);
    case '>=': return Number(left) >= Number(right);
    case '<=': return Number(left) <= Number(right);
    default: return false;
  }
}

function jsonQuery(input, path) {
  let root = input;
  if (typeof root === 'string') {
    try { root = JSON.parse(root); } catch { return undefined; }
  }
  const steps = parseJsonPath(path);
  let current = [root];
  for (const step of steps) {
    const next = [];
    for (const item of current) {
      if (step.type === 'child') {
        if (item && typeof item === 'object') next.push(item[step.key]);
      } else if (step.type === 'wildcard') {
        if (Array.isArray(item)) next.push(...item);
        else if (item && typeof item === 'object') next.push(...Object.values(item));
      } else if (step.type === 'recursive') {
        collectRecursive(item, step.key, next);
      } else if (step.type === 'index') {
        if (Array.isArray(item)) {
          const idx = step.index < 0 ? item.length + step.index : step.index;
          if (idx >= 0 && idx < item.length) next.push(item[idx]);
        }
      } else if (step.type === 'slice') {
        if (Array.isArray(item)) {
          const len = item.length;
          let start = step.start === null ? 0 : step.start < 0 ? len + step.start : step.start;
          let end = step.end === null ? len : step.end < 0 ? len + step.end : step.end;
          const st = step.step || 1;
          if (st > 0) for (let k = Math.max(0, start); k < Math.min(len, end); k += st) next.push(item[k]);
          else for (let k = Math.min(len - 1, start); k > Math.max(-1, end); k += st) next.push(item[k]);
        }
      } else if (step.type === 'union') {
        for (const key of step.keys) {
          if (Array.isArray(item) && /^-?\d+$/.test(key)) {
            const idx = Number(key) < 0 ? item.length + Number(key) : Number(key);
            if (idx >= 0 && idx < item.length) next.push(item[idx]);
          } else if (item && typeof item === 'object') next.push(item[key]);
        }
      } else if (step.type === 'filter') {
        const candidates = Array.isArray(item) ? item : (item && typeof item === 'object' ? Object.values(item) : []);
        for (const candidate of candidates) if (evalFilter(step.expr, candidate)) next.push(candidate);
      }
    }
    current = next;
  }
  if (current.length === 0) return undefined;
  if (current.length === 1 && (steps.length === 0 || steps[steps.length - 1].type === 'index' || steps[steps.length - 1].type === 'child')) return current[0];
  return current;
}

// ---------- HTML selection ----------
const ROOT_ID = '__reading_root__';

function loadFragment(html) {
  const input = text(html);
  if (/^\s*(?:<!doctype|<html|<head|<body)/i.test(input)) {
    const $ = load(input);
    return { $, roots: $.root().children().toArray() };
  }
  const $ = load(`<div id="${ROOT_ID}">${input}</div>`);
  return { $, roots: $(`#${ROOT_ID}`).children().toArray() };
}

function cssEscape(value) {
  return String(value).replace(/([^\w-])/g, '\\$1');
}

function parseIndexSpec(stage) {
  let base = stage;
  let spec = null;
  const bracket = base.match(/^(.*?)\[([!]?[\d\s,:\-]+)\]$/);
  if (bracket) {
    let content = bracket[2].trim();
    const exclude = content.startsWith('!');
    if (exclude) content = content.slice(1);
    spec = { exclude, tokens: content.split(',').map((t) => t.trim()).filter(Boolean) };
    base = bracket[1].trim();
  } else {
    const dot = base.match(/^(.*?)\.(-?\d+)$/);
    if (dot) {
      spec = { exclude: false, tokens: [dot[2]] };
      base = dot[1].trim();
    }
  }
  return { base, spec };
}

function indexListFor(token, len) {
  if (token.includes(':')) {
    const raw = token.split(':').map((v) => v.trim());
    let start = raw[0] === '' ? 0 : Number(raw[0]);
    let end = raw[1] === undefined || raw[1] === '' ? len - 1 : Number(raw[1]);
    const step = raw[2] === undefined || raw[2] === '' ? 1 : Number(raw[2]);
    if (Number.isNaN(start) || Number.isNaN(end) || !step) return [];
    if (start < 0) start += len;
    if (end < 0) end += len;
    start = Math.max(0, Math.min(len - 1, start));
    end = Math.max(0, Math.min(len - 1, end));
    const out = [];
    if (step > 0) for (let k = start; k <= end; k += step) out.push(k);
    else for (let k = start; k >= end; k += step) out.push(k);
    return out;
  }
  let idx = Number(token);
  if (!Number.isFinite(idx)) return [];
  if (idx < 0) idx += len;
  return idx >= 0 && idx < len ? [idx] : [];
}

function applyIndexSpec(list, spec) {
  if (!spec) return list;
  const indexes = [];
  for (const token of spec.tokens) {
    const expanded = indexListFor(token, list.length);
    if (spec.exclude) {
      for (const idx of expanded) { const at = indexes.indexOf(idx); if (at >= 0) indexes.splice(at, 1); }
    } else indexes.push(...expanded);
  }
  const seen = new Set();
  const out = [];
  for (const idx of indexes) {
    if (seen.has(idx) || idx < 0 || idx >= list.length) continue;
    seen.add(idx);
    out.push(list[idx]);
  }
  return out;
}

function containsOwnText(node, value, $) {
  const own = $(node).clone().children().remove().end().text();
  return own.includes(value);
}

function selectStageNodes($, roots, stage) {
  const { base: rawBase, spec } = parseIndexSpec(stage);
  const base = rawBase.trim();
  let candidates = [];
  if (!base) {
    for (const root of roots) candidates.push(...$(root).children().toArray());
  } else if (base === 'children') {
    for (const root of roots) candidates.push(...$(root).children().toArray());
  } else if (base.startsWith('children.')) {
    const rest = base.slice('children.'.length);
    for (const root of roots) candidates.push(...applySimpleSelector($, $(root).children().toArray(), rest));
  } else {
    for (const root of roots) {
      const found = applySimpleSelector($, [root], base);
      candidates.push(...found);
    }
  }
  candidates = [...new Set(candidates)];
  return applyIndexSpec(candidates, spec);
}

function applySimpleSelector($, roots, selector) {
  const out = [];
  const s = selector.trim();
  if (!s) return roots;
  try {
    if (s.startsWith('class.')) {
      const cls = s.slice(6).trim();
      const css = `.${cssEscape(cls)}`;
      for (const root of roots) {
        if ($(root).is(css)) out.push(root);
        out.push(...$(root).find(css).toArray());
      }
      return out;
    }
    if (s.startsWith('tag.')) {
      const tag = s.slice(4).trim();
      for (const root of roots) {
        if ($(root).is(tag)) out.push(root);
        out.push(...$(root).find(tag).toArray());
      }
      return out;
    }
    if (s.startsWith('id.')) {
      const id = s.slice(3).trim();
      const css = `[id="${id.replace(/"/g, '\\"')}"]`;
      for (const root of roots) {
        if ($(root).is(css)) out.push(root);
        out.push(...$(root).find(css).toArray());
      }
      return out;
    }
    if (s.startsWith('text.')) {
      const needle = s.slice(5);
      for (const root of roots) {
        const all = [root, ...$(root).find('*').toArray()];
        for (const node of all) if (containsOwnText(node, needle, $)) out.push(node);
      }
      return out;
    }
    for (const root of roots) {
      if ($(root).is(s)) out.push(root);
      out.push(...$(root).find(s).toArray());
    }
  } catch (error) {
    throw new ReadingError(ErrorCode.PARSE_ERROR, `HTML 选择器无效：${selector}（${error?.message || error}）`);
  }
  return [...new Set(out)];
}

function attrValue($, node, attr, baseUrl) {
  let name = attr;
  let abs = false;
  if (name.startsWith('abs:')) { abs = true; name = name.slice(4); }
  const value = $(node).attr(name);
  if (value === undefined || value === null) return '';
  return abs ? resolveUrl(value, baseUrl) : String(value);
}

function extractFromNodes($, nodes, extractor, baseUrl) {
  const token = String(extractor || '').trim();
  if (!token) return '';
  const results = [];
  if (token === 'text') {
    for (const node of nodes) {
      const value = $(node).text().replace(/\s+/g, ' ').trim();
      if (value) results.push(value);
    }
  } else if (token === 'ownText') {
    for (const node of nodes) {
      const value = $(node).clone().children().remove().end().text().replace(/\s+/g, ' ').trim();
      if (value) results.push(value);
    }
  } else if (token === 'textNodes') {
    for (const node of nodes) {
      const lines = [];
      for (const child of $(node).contents().toArray()) {
        if (child.type === 'text') {
          const value = String(child.data || '').trim();
          if (value) lines.push(value);
        }
      }
      if (lines.length) results.push(lines.join('\n'));
    }
  } else if (token === 'html') {
    for (const node of nodes) {
      const clone = $(node).clone();
      clone.find('script,style').remove();
      const value = $.html(clone);
      if (value) results.push(value);
    }
  } else if (token === 'all') {
    for (const node of nodes) {
      const value = $.html(node);
      if (value) results.push(value);
    }
  } else {
    const seen = new Set();
    for (const node of nodes) {
      const value = attrValue($, node, token, baseUrl);
      if (!value || !value.trim() || seen.has(value)) continue;
      seen.add(value);
      results.push(value);
    }
  }
  return results.join('\n');
}

function selectHtmlStringNodes(html, stages) {
  let current = [text(html)];
  let lastDollar = null;
  let lastNodes = [];
  for (const stage of stages) {
    const nextHtml = [];
    const stageNodes = [];
    let stageDollar = null;
    for (const fragment of current) {
      const { $, roots } = loadFragment(fragment);
      const nodes = selectStageNodes($, roots, stage);
      stageDollar = $;
      stageNodes.push(...nodes);
      for (const node of nodes) nextHtml.push($.html(node));
    }
    current = nextHtml;
    lastDollar = stageDollar;
    lastNodes = stageNodes;
    if (!current.length) break;
  }
  return { $: lastDollar, nodes: lastNodes };
}

function splitCssExtractor(rule) {
  let quote = '', depth = 0, lastAt = -1;
  for (let i = 0; i < rule.length; i++) {
    const ch = rule[i];
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === '@' && depth === 0) lastAt = i;
  }
  if (lastAt < 0) return { selector: rule.trim(), extractor: 'text' };
  return { selector: rule.slice(0, lastAt).trim(), extractor: rule.slice(lastAt + 1).trim() || 'text' };
}

function selectCssNodes(html, selector) {
  const { $, roots } = loadFragment(html);
  const nodes = [];
  try {
    if (roots.length) {
      if ($(roots).filter(selector).length) nodes.push(...$(roots).filter(selector).toArray());
      nodes.push(...$(roots).find(selector).toArray());
    }
  } catch (error) {
    throw new ReadingError(ErrorCode.PARSE_ERROR, `CSS 选择器无效：${selector}（${error?.message || error}）`);
  }
  return { $, nodes: [...new Set(nodes)] };
}

function htmlSelectResultText(html, rule, baseUrl) {
  const { selector, extractor } = splitCssExtractor(rule);
  const { $, nodes } = selectCssNodes(html, selector);
  return extractFromNodes($, nodes, extractor, baseUrl);
}

// ---------- JS ----------
function extractJsCode(rule) {
  const raw = String(rule ?? '').trim();
  if (raw.startsWith('<js>')) {
    const end = raw.lastIndexOf('</js>');
    return end > 4 ? raw.slice(4, end) : raw.slice(4);
  }
  if (/^@js:/i.test(raw)) return raw.slice(4);
  if (/^js:/i.test(raw)) return raw.slice(3);
  return raw;
}

function leadingJsBlock(rule) {
  const match = /^<js>([\s\S]*?)<\/js>([\s\S]*)$/i.exec(String(rule ?? '').trim());
  if (!match) return null;
  return { code: `<js>${match[1]}</js>`, rest: match[2].trim() };
}

// Some imported sources use Legado `{{rule}}` value placeholders inside `@js:`
// blocks (for example `{"book_id":{{$.book_id}}}`). Legado readers interpolate
// such placeholders before evaluating the JS. Keep the generated literal valid
// both for object values and inside an existing JS string literal.
function isInsideJsString(code, index) {
  let quote = '';
  for (let i = 0; i < index; i++) {
    const ch = code[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    }
  }
  return Boolean(quote);
}

async function renderJsMustache(code, input, options) {
  if (!code.includes('{{')) return code;
  const env = options.env || {};
  const re = /\{\{([\s\S]*?)\}\}/g;
  let out = '';
  let last = 0;
  let match;
  while ((match = re.exec(code))) {
    out += code.slice(last, match.index);
    const expr = match[1].trim();
    let value;
    let resolved = true;
    if (/^\$(?:\.|\[)/.test(expr)) value = jsonQuery(input, expr);
    else if (/^[A-Za-z_$][\w$]*$/.test(expr) && Object.prototype.hasOwnProperty.call(env, expr)) value = env[expr];
    else {
      try { value = await executeJs(expr, input, options); } catch { resolved = false; }
    }
    if (!resolved) { out += match[0]; last = re.lastIndex; continue; }
    if (isInsideJsString(code, match.index)) {
      const text = value === undefined || value === null ? '' : (typeof value === 'object' ? JSON.stringify(value) : String(value));
      out += text.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
    } else {
      out += value === undefined ? 'null' : (typeof value === 'string' || typeof value === 'object' ? JSON.stringify(value) : String(value));
    }
    last = re.lastIndex;
  }
  return out + code.slice(last);
}

async function executeJs(rule, input, options) {
  const code = await renderJsMustache(extractJsCode(rule), input, options);
  // Legado exposes the current list item as `book` in JS/template rules. Set it
  // as a global property through env (not a lexical var) so scripts that later
  // declare their own `book` binding are unaffected.
  const jsEnv = { ...(options.env || {}) };
  if (input !== null && typeof input === 'object') jsEnv.book = input;
  if (typeof options.executeScript === 'function') {
    return await options.executeScript(code, {
      input,
      env: jsEnv,
      baseUrl: options.baseUrl || '',
    });
  }
  const state = options.state || {};
  if (!state.jar) state.jar = Array.isArray(options.jar) ? options.jar : [];
  if (!state.vars) state.vars = options.vars && typeof options.vars === 'object' ? { ...options.vars } : {};
  if (!state.storage) state.storage = options.storage || { cache: {}, store: {} };
  const result = await runLegadoJs({
    code, input, baseUrl: options.baseUrl || '', env: jsEnv, source: options.source || {},
    timeoutMs: options.timeoutMs || 6000, jar: state.jar, vars: state.vars, storage: state.storage,
    network: options.network || {}, sourceId: options.sourceId || '',
  });
  state.jar = result.jar || state.jar;
  state.vars = result.vars || state.vars;
  state.storage = result.storage || state.storage;
  if (typeof options.persistState === 'function') await options.persistState(state);
  return result.value;
}

// ---------- simple evaluators ----------
async function renderInlineTemplates(rule, input, options) {
  let output = '';
  let last = 0;
  const re = /\{\{([\s\S]*?)\}\}/g;
  let match;
  while ((match = re.exec(rule))) {
    output += rule.slice(last, match.index);
    const expr = match[1].trim();
    // JSONPath interpolation (for example bookUrl: "...?bookId={{$.book_id}}")
    // is evaluated against the current list item, not as JavaScript where `$`
    // is undefined. Search URL templates also use direct env names {{key}}.
    const env = options.env || {};
    if (/^\$(?:\.|\[)/.test(expr)) {
      const value = jsonQuery(input, expr);
      output += value === undefined || value === null ? '' : (typeof value === 'object' ? JSON.stringify(value) : String(value));
    } else if (/^[A-Za-z_$][\w$]*$/.test(expr) && Object.prototype.hasOwnProperty.call(env, expr)) {
      output += text(env[expr]);
    } else if (expr.startsWith('@@')) {
      // Some sources put a Legado default-mode selector rule inside {{...}}
      // (for example bookUrl "{{@@a.0@href##chapter##book}}##\\/0\\/").
      output += valueToText(await evalString(input, expr, options));
    } else {
      // Evaluate the raw expression/statements as a script so both completion
      // values and multi-statement templates (assignments, cookie cleanup) work.
      const value = await executeJs(expr, input, options);
      output += value === undefined || value === null ? '' : (typeof value === 'object' ? JSON.stringify(value) : String(value));
    }
    last = re.lastIndex;
  }
  output += rule.slice(last);
  return output;
}

function renderedTemplateIsFinal(raw, rendered) {
  const value = rendered.trim();
  if (!value) return true;
  if (/^(?:https?:)?\/\//i.test(value) || value.startsWith('/')) return true;
  const rawTrimmed = raw.trim();
  if (!rawTrimmed.startsWith('{{')) return false;
  // A rule that begins with {{...}} and has only literal text (plus an optional
  // ##regex tail) after it is a value template, not an HTML selector chain.
  const withoutTemplates = rawTrimmed.replace(/\{\{[\s\S]*?\}\}/g, '').trim();
  if (/(?:<js>|<\/js>|@js:|@css:|@json:|\|\||&&|%%)/i.test(withoutTemplates)) return false;
  if (withoutTemplates.includes('@')) return false;
  return true;
}

async function evaluateSimpleString(input, rule, options) {
  const raw = String(rule ?? '').trim();
  if (!raw) return valueToText(input);
  // JavaScript rule (whole rule).
  if (raw.startsWith('<js>')) {
    const block = leadingJsBlock(raw);
    if (block && block.rest) {
      const value = await executeJs(block.code, input, options);
      return evaluateSimpleString(value, block.rest, options);
    }
    return valueToText(await executeJs(raw, input, options));
  }
  if (/^@?js:/i.test(raw)) {
    return valueToText(await executeJs(raw, input, options));
  }
  if (raw.includes('{{')) {
    const rendered = await renderInlineTemplates(raw, input, options);
    if (rendered !== raw) {
      if (renderedTemplateIsFinal(raw, rendered)) {
        const { base: renderedBase, regex } = splitRegexTail(rendered.trim());
        return applyRegex(renderedBase, regex);
      }
      return evaluateSimpleString(input, rendered, options);
    }
  }
  const cssMatch = raw.match(/^@css:([\s\S]*)$/i);
  if (cssMatch) return htmlSelectResultText(input, cssMatch[1].trim(), options.baseUrl);
  const jsonMatch = raw.match(/^@json:([\s\S]*)$/i);
  const isJsonRule = Boolean(jsonMatch) || raw.startsWith('$') || (typeof input !== 'string' && input !== null && typeof input === 'object');
  if (isJsonRule) {
    const path = jsonMatch ? jsonMatch[1].trim() : raw;
    return valueToText(jsonQuery(input, path));
  }
  if (raw.startsWith('/')) {
    throw new ReadingError(ErrorCode.SCRIPT_UNSUPPORTED, '当前版本暂不支持 XPath 规则；请改用 Legado 默认规则、CSS、JSONPath 或 JS 规则');
  }
  // Default (Jsoup-like) HTML chain with final extractor.
  const stages = splitChain(raw.replace(/^@@/, ''));
  if (!stages.length) return '';
  // A mode switch inside a chain (e.g. tag.a@href@js:result.replace(...)).
  const switchIndex = stages.findIndex((stage) => /^@?(?:js:|<js>|json:|css:)/i.test(stage));
  if (switchIndex >= 0) {
    const prefixRule = stages.slice(0, switchIndex).join('@');
    const suffixRule = stages.slice(switchIndex).join('@');
    const prefix = prefixRule ? await evaluateSimpleString(input, prefixRule, options) : valueToText(input);
    return evaluateSimpleString(prefix, suffixRule, options);
  }
  const html = typeof input === 'string' ? input : input === null || input === undefined ? '' : (typeof input === 'object' ? JSON.stringify(input) : String(input));
  if (stages.length === 1) {
    const only = stages[0];
    const lower = only.toLowerCase();
    const attrLike = ATTR_TOKENS.has(only) || lower.startsWith('abs:') || lower.startsWith('data-') || lower.startsWith('aria-') || /^[a-zA-Z_][\w-]*$/.test(only) && /(?:href|src|url|id|class|title|alt|content|poster|code)/i.test(only);
    if (attrLike) {
      const { $, roots } = loadFragment(html);
      return extractFromNodes($, roots, only, options.baseUrl);
    }
    // Single selector is tolerated as "text of selected elements".
    const { $, roots } = loadFragment(html);
    const nodes = selectStageNodes($, roots, only);
    return extractFromNodes($, nodes, 'text', options.baseUrl);
  }
  const extractor = stages[stages.length - 1];
  const selectorStages = stages.slice(0, -1);
  const { $, nodes } = selectHtmlStringNodes(html, selectorStages);
  return extractFromNodes($, nodes, extractor, options.baseUrl);
}

function combineResults(results, op) {
  if (op === '&&') return results.map((r) => valueToText(r)).filter((r) => r !== '').join('\n');
  if (op === '%%') {
    const lists = results.map((r) => Array.isArray(r) ? r : String(r ?? '').split('\n'));
    const max = Math.max(0, ...lists.map((l) => l.length));
    const out = [];
    for (let i = 0; i < max; i++) for (const list of lists) if (i < list.length && !isBlank(list[i])) out.push(list[i]);
    return out.join('\n');
  }
  return results.map((r) => valueToText(r)).find((r) => r !== '') ?? '';
}

function applyRegexList(items, regex) {
  if (!regex) return items;
  return items.map((item) => applyRegex(item, regex));
}

// ---------- public API ----------
export async function evalString(input, rule, options = {}) {
  const raw = String(rule ?? '').trim();
  if (!raw) return valueToText(input);
  // Whole-rule JS may contain arbitrary && / || characters; never split it.
  if (raw.startsWith('<js>')) {
    const block = leadingJsBlock(raw);
    if (block && block.rest) {
      const value = await executeJs(block.code, input, options);
      return evalString(value, block.rest, options);
    }
    return valueToText(await executeJs(raw, input, options));
  }
  if (/^@?js:/i.test(raw)) {
    return valueToText(await executeJs(raw, input, options));
  }
  if (raw.includes('{{')) {
    const rendered = await renderInlineTemplates(raw, input, options);
    if (rendered !== raw) {
      if (renderedTemplateIsFinal(raw, rendered)) {
        const { base: renderedBase, regex } = splitRegexTail(rendered.trim());
        return applyRegex(renderedBase, regex);
      }
      return evalString(input, rendered, options);
    }
  }
  const { base, regex } = splitRegexTail(raw);
  if (!base) {
    // Rule of the form ##regex##replacement applies directly to the input.
    return applyRegex(valueToText(input), regex);
  }
  const found = findOperator(base);
  if (found) {
    const parts = splitByOperator(base, found.op).map((p) => p.trim()).filter(Boolean);
    if (found.op === '||') {
      for (const part of parts) {
        const value = await evaluateSimpleString(input, part, options);
        if (!isBlank(value)) return applyRegex(value, regex);
      }
      return '';
    }
    const results = [];
    for (const part of parts) results.push(await evaluateSimpleString(input, part, options));
    return applyRegex(combineResults(results, found.op), regex);
  }
  return applyRegex(await evaluateSimpleString(input, base, options), regex);
}

export async function selectList(input, rule, options = {}) {
  const raw = String(rule ?? '').trim();
  if (!raw) return [];
  if (raw.startsWith('<js>')) {
    const block = leadingJsBlock(raw);
    if (block && block.rest) {
      const value = await executeJs(block.code, input, options);
      return selectList(value, block.rest, options);
    }
    const value = await executeJs(raw, input, options);
    if (Array.isArray(value)) return value;
    if (value === undefined || value === null || value === '') return [];
    return [value];
  }
  if (/^@?js:/i.test(raw)) {
    const value = await executeJs(raw, input, options);
    if (Array.isArray(value)) return value;
    if (value === undefined || value === null || value === '') return [];
    return [value];
  }
  if (raw.includes('{{')) {
    const rendered = await renderInlineTemplates(raw, input, options);
    if (rendered !== raw) return selectList(input, rendered, options);
  }
  const { base, regex } = splitRegexTail(raw);
  if (!base) return [];
  const found = findOperator(base);
  const evalPart = async (part) => {
    const trimmed = part.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('<js>') || /^@?js:/i.test(trimmed)) {
      const value = await executeJs(trimmed, input, options);
      if (Array.isArray(value)) return value;
      if (value === undefined || value === null || value === '') return [];
      return [value];
    }
    const cssMatch = trimmed.match(/^@css:([\s\S]*)$/i);
    if (cssMatch) {
      const { selector } = splitCssExtractor(cssMatch[1].trim());
      const { $, nodes } = selectCssNodes(input, selector);
      return nodes.map((node) => $.html(node));
    }
    const jsonMatch = trimmed.match(/^@json:([\s\S]*)$/i);
    if (jsonMatch || trimmed.startsWith('$') || (typeof input !== 'string' && input !== null && typeof input === 'object')) {
      const path = jsonMatch ? jsonMatch[1].trim() : trimmed;
      const result = jsonQuery(input, path);
      if (result === undefined || result === null) return [];
      if (Array.isArray(result)) return result;
      return [result];
    }
    if (trimmed.startsWith('/')) {
      throw new ReadingError(ErrorCode.SCRIPT_UNSUPPORTED, '当前版本暂不支持 XPath 规则；请改用 Legado 默认规则、CSS、JSONPath 或 JS 规则');
    }
    const html = typeof input === 'string' ? input : valueToText(input);
    const stages = splitChain(trimmed.replace(/^@@/, ''));
    if (!stages.length) return [];
    // Mode switch inside a list chain: evaluate the prefix and delegate.
    const switchIndex = stages.findIndex((stage) => /^@?(?:js:|<js>|json:|css:)/i.test(stage));
    if (switchIndex > 0) {
      const prefixRule = stages.slice(0, switchIndex).join('@');
      const suffixRule = stages.slice(switchIndex).join('@');
      if (switchIndex === stages.length - 1) {
        const prefix = await evaluateSimpleString(input, prefixRule, options);
        return evalPart(suffixRule.startsWith('@') || suffixRule.startsWith('<') ? suffixRule : `@${suffixRule}`).then((items) => applyRegexList(items.flatMap((item) => Array.isArray(item) ? item : [item]), regex));
      }
    }
    const { $, nodes } = selectHtmlStringNodes(html, stages);
    return nodes.map((node) => $.html(node));
  };
  if (!found) {
    const items = await evalPart(base);
    return applyRegexList(items, regex);
  }
  const parts = splitByOperator(base, found.op).map((p) => p.trim()).filter(Boolean);
  if (found.op === '||') {
    for (const part of parts) {
      const items = await evalPart(part);
      if (items.length) return applyRegexList(items, regex);
    }
    return [];
  }
  const lists = [];
  for (const part of parts) lists.push(await evalPart(part));
  if (found.op === '&&') return applyRegexList(lists.flat(), regex);
  const max = Math.max(0, ...lists.map((l) => l.length));
  const merged = [];
  for (let i = 0; i < max; i++) for (const list of lists) if (i < list.length) merged.push(list[i]);
  return applyRegexList(merged, regex);
}

function isExtractorToken(token) {
  const t = String(token ?? '').trim();
  const lower = t.toLowerCase();
  return ATTR_TOKENS.has(t) || t.startsWith('abs:') || lower.startsWith('data-') || lower.startsWith('aria-')
    || /^[a-zA-Z_][\w-]*$/.test(t) && /(?:href|src|url|id|class|title|alt|content|poster|code)/i.test(t);
}

// Legado's java.getStringList accepts a final @text/@href-style extractor.
// selectList intentionally leaves the last stage as a selector, so handle that
// syntax here without changing selectList's bookmark/catalog semantics.
export async function selectStrings(input, rule, options = {}) {
  const raw = String(rule ?? '').trim();
  if (!raw) return [];
  if (raw.startsWith('<js>') || /^@?js:/i.test(raw)) {
    const value = await executeJs(raw, input, options);
    if (Array.isArray(value)) return value.map(valueToText);
    if (value === undefined || value === null || value === '') return [];
    return [valueToText(value)];
  }
  if (raw.includes('{{')) {
    const rendered = await renderInlineTemplates(raw, input, options);
    if (rendered !== raw) return selectStrings(input, rendered, options);
  }
  const { base, regex } = splitRegexTail(raw);
  if (!base) return [];
  if (!findOperator(base) && !base.startsWith('$') && !/^@?(?:json|css):/i.test(base)) {
    const stages = splitChain(base.replace(/^@@/, ''));
    if (stages.length >= 2 && isExtractorToken(stages[stages.length - 1])) {
      const prefix = stages.slice(0, -1).join('@');
      const extractor = stages[stages.length - 1];
      const nodes = await selectList(input, prefix, options);
      const out = [];
      for (const node of nodes) {
        const value = await evalString(node, extractor, options);
        if (value !== '') out.push(value);
      }
      return regex ? applyRegexList(out, regex) : out;
    }
  }
  const items = await selectList(input, base, options);
  const out = items.map((item) => valueToText(item)).filter((value) => value !== '');
  return regex ? applyRegexList(out, regex) : out;
}

function elementSummary($, node) {
  const attrs = {};
  const rawAttrs = node?.attribs || node?.attributes || {};
  for (const [key, value] of Object.entries(rawAttrs)) {
    if (typeof value === 'string' || typeof value === 'number') attrs[String(key).toLowerCase()] = String(value);
  }
  return {
    html: $.html(node),
    text: $(node).text().replace(/\s+/g, ' ').trim(),
    attrs,
  };
}

// Return lightweight Jsoup-like element records for the QuickJS compatibility
// shim. Selection happens on the original DOM nodes so table-row fragments keep
// their attributes and text.
export async function selectElements(input, rule, options = {}) {
  const raw = String(rule ?? '').trim();
  if (!raw) return [];
  if (raw.startsWith('<js>') || /^@?js:/i.test(raw)) {
    const value = await executeJs(raw, input, options);
    const items = Array.isArray(value) ? value : (value === undefined || value === null || value === '' ? [] : [value]);
    return items.map((item) => {
      const html = typeof item === 'string' ? item : valueToText(item);
      return { html, text: typeof item === 'string' ? '' : valueToText(item), attrs: {} };
    });
  }
  if (raw.includes('{{')) {
    const rendered = await renderInlineTemplates(raw, input, options);
    if (rendered !== raw) return selectElements(input, rendered, options);
  }
  const cssMatch = raw.match(/^@css:([\s\S]*)$/i);
  if (cssMatch) {
    const { selector } = splitCssExtractor(cssMatch[1].trim());
    const { $, nodes } = selectCssNodes(input, selector);
    return nodes.map((node) => elementSummary($, node));
  }
  if (raw.startsWith('/')) {
    throw new ReadingError(ErrorCode.SCRIPT_UNSUPPORTED, '当前版本暂不支持 XPath 规则；请改用 Legado 默认规则、CSS、JSONPath 或 JS 规则');
  }
  const stages = splitChain(raw.replace(/^@@/, ''));
  if (!stages.length) return [];
  const html = typeof input === 'string' ? input : valueToText(input);
  const { $, nodes } = selectHtmlStringNodes(html, stages);
  return nodes.map((node) => elementSummary($, node));
}

export const ruleInternals = { parseJsonPath, jsonQuery, splitChain, splitRegexTail, applyRegex, renderPath };
