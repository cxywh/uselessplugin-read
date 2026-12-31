// Share sanitize: whitelist-based HTML cleaning for room content.
// Everything a reader will see goes through this, whether written by the user,
// by the AI assistant, or pasted from anywhere else. Imported on both the
// publish path (share server) and the draft path (rooms store), so a draft can
// never hold live markup either.

const ALLOWED_TAGS = new Set([
  'p', 'br', 'hr', 'span', 'div',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'blockquote', 'pre', 'code',
  'ul', 'ol', 'li',
  'strong', 'b', 'em', 'i', 'u', 's', 'del', 'mark', 'small', 'sub', 'sup',
  'a', 'img',
  'table', 'thead', 'tbody', 'tr', 'th', 'td',
]);

// Raw-text elements: everything until the matching close tag is code/data,
// never prose. Dropped together with their contents.
const DROP_WITH_CONTENT = new Set(['script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'title', 'textarea']);

const VOID_TAGS = new Set(['br', 'hr', 'img']);

// Style properties that survive sanitization (typography only).
const STYLE_ALLOW = [
  'text-align', 'text-indent', 'font-weight', 'font-style', 'text-decoration',
  'color', 'background-color', 'border-color',
];

function sanitizeStyle(raw) {
  if (!raw) return '';
  const out = [];
  for (const decl of String(raw).split(';')) {
    const idx = decl.indexOf(':');
    if (idx <= 0) continue;
    const prop = decl.slice(0, idx).trim().toLowerCase();
    const value = decl.slice(idx + 1).trim();
    if (!prop || !value) continue;
    if (!STYLE_ALLOW.includes(prop)) continue;
    // Reject anything that smells like a URL or function in style values.
    if (/url\s*\(|expression|@import|javascript:/i.test(value)) continue;
    if (!/^[#0-9a-zA-Z%,.\s()-]+$/.test(value)) continue;
    out.push(`${prop}: ${value}`);
  }
  return out.join('; ');
}

function sanitizeUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  // Relative anchors are fine; only dangerous schemes need to go.
  if (/^(javascript|data|vbscript|file|blob):/i.test(value)) return '';
  return value;
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// Minimal HTML tokenizer good enough for user prose: tags, comments, and text.
// Not a general parser — malformed input degrades to escaped text, which is
// the safe direction.
function tokenize(html) {
  const tokens = [];
  let i = 0;
  const len = html.length;
  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt < 0) { tokens.push({ type: 'text', value: html.slice(i) }); break; }
    if (lt > i) tokens.push({ type: 'text', value: html.slice(i, lt) });
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt);
      i = end < 0 ? len : end + 1;
      continue;
    }
    const tagMatch = /^<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^>"'])*)(\/?)>/.exec(html.slice(lt));
    if (!tagMatch) {
      tokens.push({ type: 'text', value: '&lt;' });
      i = lt + 1;
      continue;
    }
    const [, close, rawName, rawAttrs, selfClose] = tagMatch;
    i = lt + tagMatch[0].length;
    tokens.push({ type: 'tag', close: close === '/', name: rawName.toLowerCase(), attrs: rawAttrs || '', selfClose: selfClose === '/' });
  }
  return tokens;
}

function parseAttrs(raw) {
  const attrs = {};
  const re = /([a-zA-Z_:][a-zA-Z0-9_:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = re.exec(raw))) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

// Returns sanitized HTML string. Input may be anything; output is safe to embed.
export function sanitizeRoomHtml(input) {
  const tokens = tokenize(String(input ?? ''));
  const out = [];
  const stack = [];
  let skipUntilName = null; // when set: inside a dropped raw-text element
  for (const token of tokens) {
    if (skipUntilName) {
      if (token.type === 'tag' && token.close && token.name === skipUntilName) skipUntilName = null;
      continue;
    }
    if (token.type === 'text') { out.push(escapeHtml(token.value)); continue; }
    const { close, name, attrs, selfClose } = token;
    if (!ALLOWED_TAGS.has(name)) {
      if (!close && DROP_WITH_CONTENT.has(name)) skipUntilName = name;
      if (!close && DROP_WITH_CONTENT.has(name) && out.length && !/\s$/.test(out[out.length - 1])) out.push(' ');
      continue;
    }
    if (close) {
      // Close the nearest matching open tag, dropping anything unclosed above it.
      const idx = stack.lastIndexOf(name);
      if (idx >= 0) {
        for (let k = stack.length - 1; k >= idx; k -= 1) {
          out.push(`</${stack[k]}>`);
          stack.pop();
        }
      }
      continue;
    }
    if (VOID_TAGS.has(name) || selfClose) {
      out.push(renderVoid(name, attrs));
      continue;
    }
    stack.push(name);
    out.push(renderOpen(name, attrs));
  }
  while (stack.length) out.push(`</${stack.pop()}>`);
  return out.join('');
}

function renderOpen(name, rawAttrs) {
  const attrs = parseAttrs(rawAttrs);
  const parts = [`<${name}`];
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'style') {
      const style = sanitizeStyle(value);
      if (style) parts.push(` style="${escapeHtml(style)}"`);
      continue;
    }
    if (name === 'a' && key === 'href') {
      const url = sanitizeUrl(value);
      if (url) parts.push(` href="${escapeHtml(url)}" rel="noopener noreferrer nofollow" target="_blank"`);
      continue;
    }
    if (name === 'img' && key === 'src') {
      const url = sanitizeUrl(value);
      if (url) parts.push(` src="${escapeHtml(url)}" alt="${escapeHtml(String(attrs.alt || ''))}" loading="lazy"`);
      continue;
    }
    if (name === 'img' && key === 'alt') {
      parts.push(` alt="${escapeHtml(value)}"`);
      continue;
    }
  }
  parts.push('>');
  return parts.join('');
}

function renderVoid(name, rawAttrs) {
  return renderOpen(name, rawAttrs).replace(/>$/, '/>');
}

// Plain-text (Word-like) document body -> safe HTML for a published room.
// Line-oriented minimal conventions keep the writing surface free-form:
//   "# 标题" -> h2, "## 小标题" -> h3, "> 引用" -> blockquote,
//   "- 项" -> unordered list, "1. 项" -> ordered list, blank line separates paragraphs.
export function textToRoomHtml(input) {
  const lines = String(input ?? '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let paragraph = [];
  let listType = '';
  let listItems = [];
  let quote = [];
  const flushParagraph = () => {
    if (!paragraph.length) return;
    out.push(`<p>${paragraph.map((l) => escapeHtml(l)).join('<br>')}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (!listType) return;
    out.push(`<${listType}>${listItems.join('')}</${listType}>`);
    listItems = [];
    listType = '';
  };
  const flushQuote = () => {
    if (!quote.length) return;
    out.push(`<blockquote>${quote.map((l) => escapeHtml(l)).join('<br>')}</blockquote>`);
    quote = [];
  };
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) {
      flushParagraph(); flushList(); flushQuote();
      continue;
    }
    const heading = /^(#{1,3})\s+(.+)$/.exec(line.trim());
    if (heading) {
      flushParagraph(); flushList(); flushQuote();
      const level = heading[1].length === 1 ? 'h2' : (heading[1].length === 2 ? 'h3' : 'h4');
      out.push(`<${level}>${escapeHtml(heading[2].trim())}</${level}>`);
      continue;
    }
    const trimmedLeft = line.replace(/^\s+/, '');
    const quoted = /^>\s?(.*)$/.exec(trimmedLeft);
    if (quoted) {
      flushParagraph(); flushList();
      quote.push(quoted[1]);
      continue;
    }
    const bullet = /^[-*+]\s+(.*)$/.exec(trimmedLeft);
    const ordered = /^\d+[.)]\s+(.*)$/.exec(trimmedLeft);
    if (bullet || ordered) {
      flushParagraph(); flushQuote();
      const type = bullet ? 'ul' : 'ol';
      if (listType && listType !== type) flushList();
      listType = type;
      listItems.push(`<li>${escapeHtml((bullet || ordered)[1])}</li>`);
      continue;
    }
    flushList(); flushQuote();
    paragraph.push(line.trim());
  }
  flushParagraph(); flushList(); flushQuote();
  return out.join('');
}

// Plain-text version used for excerpts, search, and AI tool output.
export function htmlToText(input) {
  const tokens = tokenize(String(input ?? ''));
  const out = [];
  for (const token of tokens) {
    if (token.type === 'text') out.push(token.value);
    else if (!token.close && (token.name === 'p' || token.name === 'br' || token.name === 'li' || /^h[1-6]$/.test(token.name) || token.name === 'tr' || token.name === 'blockquote')) {
      out.push('\n');
    } else if (token.close && (token.name === 'p' || /^h[1-6]$/.test(token.name) || token.name === 'li' || token.name === 'tr' || token.name === 'blockquote' || token.name === 'div')) {
      out.push('\n');
    }
  }
  return out.join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}
