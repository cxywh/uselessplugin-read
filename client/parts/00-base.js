'use strict';
// ---- immutable module identity & API helpers (shared by every view) ----
var API = '/reading/api';
var PANEL_ID = 'uselessplugin-reading';
var useState = React.useState;
var useEffect = React.useEffect;
var useRef = React.useRef;
var useMemo = React.useMemo;
var useCallback = React.useCallback;
var h = React.createElement;

function cx() {
  var out = [];
  for (var i = 0; i < arguments.length; i++) if (arguments[i]) out.push(arguments[i]);
  return out.join(' ');
}

async function api(method, path, body, opts) {
  var init = { method: method, credentials: 'same-origin', headers: { Accept: 'application/json' } };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  if (opts && opts.signal) init.signal = opts.signal;
  if (opts && opts.keepalive) init.keepalive = true;
  var res;
  try {
    res = await fetch(API + path, init);
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    var netErr = new Error('无法连接阅读服务：' + ((err && err.message) || '网络错误'));
    netErr.code = 'NETWORK';
    throw netErr;
  }
  var textBody = '';
  var data = null;
  try {
    textBody = await res.text();
    data = textBody ? JSON.parse(textBody) : null;
  } catch (parseError) { /* non-JSON error body */ }
  if (!res.ok || !data || data.ok === false) {
    var info = (data && data.error) || {};
    var fallback = res.status === 401 ? 'DSH 会话可能已失效，请刷新页面后重试' : ('请求失败（HTTP ' + res.status + '）');
    var error = new Error(info.message || fallback);
    error.code = info.code || ('HTTP_' + res.status);
    error.details = info.details || null;
    error.status = res.status;
    throw error;
  }
  return data;
}

function errorText(err) {
  if (!err) return '未知错误';
  return String(err.message || err).replace(/^Error:\s*/, '');
}

function bookKey(book) {
  if (!book) return '';
  return String(book.bookRef || book.bookId || ((book.sourceId || '') + '|' + (book.bookUrl || '')));
}

function hasText(value) {
  return typeof value === 'string' && value.length > 0;
}

// Works for search hits, shelf snapshots, /book details and /read responses.
function bookRequest(book) {
  var b = book || {};
  var out = {};
  if (hasText(b.bookRef)) out.bookRef = b.bookRef;
  else if (hasText(b.bookId) && !hasText(b.bookUrl)) out.bookId = b.bookId;
  else if (hasText(b.sourceId) && hasText(b.bookUrl)) { out.sourceId = b.sourceId; out.bookUrl = b.bookUrl; }
  else if (hasText(b.bookId)) out.bookId = b.bookId;
  return out;
}

function snapshotOf(book) {
  var b = book || {};
  var snap = {};
  var keys = ['sourceId', 'sourceName', 'sourceType', 'bookId', 'bookRef', 'bookUrl', 'tocUrl', 'name', 'author', 'kind', 'wordCount', 'lastChapter', 'intro', 'coverUrl'];
  for (var i = 0; i < keys.length; i++) {
    if (b[keys[i]] !== undefined && b[keys[i]] !== null && b[keys[i]] !== '') snap[keys[i]] = b[keys[i]];
  }
  return snap;
}

function shelfAddRequest(book) {
  var body = bookRequest(book);
  var snap = snapshotOf(book);
  if (Object.keys(snap).length) body.snapshot = snap;
  return body;
}

function coverSrc(book) {
  var b = book || {};
  var url = b.coverUrl || '';
  if (!/^https?:\/\//i.test(url)) return '';
  return API + '/image?url=' + encodeURIComponent(url) + '&sourceId=' + encodeURIComponent(b.sourceId || '');
}

function clampPercent(value) {
  var n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

function formatPercent(value) {
  var p = clampPercent(value);
  if (p > 0 && p < 1) return '<1%';
  return Math.round(p) + '%';
}

function formatWhen(iso) {
  if (!iso) return '';
  var d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  var diff = Date.now() - d.getTime();
  if (diff >= 0 && diff < 60000) return '刚刚';
  if (diff >= 0 && diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
  if (diff >= 0 && diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
  if (diff >= 0 && diff < 7 * 86400000) return Math.floor(diff / 86400000) + ' 天前';
  var y = d.getFullYear();
  var nowY = new Date().getFullYear();
  return (y === nowY ? '' : y + '年') + (d.getMonth() + 1) + '月' + d.getDate() + '日';
}

function prettyHost(url) {
  var s = String(url || '');
  try {
    var u = new URL(s);
    var p = u.pathname && u.pathname !== '/' ? u.pathname : '';
    return u.hostname + p;
  } catch (e) {
    return s;
  }
}

function firstReadableIndex(chapters) {
  if (!Array.isArray(chapters)) return null;
  for (var i = 0; i < chapters.length; i++) if (chapters[i] && !chapters[i].isVolume) return chapters[i].index;
  return null;
}

// ---- icons (inline SVG, no external assets) ----
var ICON_PATHS = {
  book: ['M4 19.5A2.5 2.5 0 0 1 6.5 17H20', 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z'],
  search: ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M21 21l-4.35-4.35'],
  shelf: ['M4 4h4v16H4z', 'M10 4h4v16h-4z', 'M16.5 5.2l3.2-0.8 3.6 15.4-3.2 0.8z'],
  source: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M2 12h20', 'M12 2a15.3 15.3 0 0 1 0 20 15.3 15.3 0 0 1 0-20z'],
  settings: ['M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z', 'M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.2a1.7 1.7 0 0 0-1.5 1z'],
  plus: ['M12 5v14M5 12h14'],
  refresh: ['M21 12a9 9 0 1 1-2.6-6.4', 'M21 3v6h-6'],
  back: ['M15 18l-6-6 6-6'],
  close: ['M18 6L6 18M6 6l12 12'],
  list: ['M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01'],
  alert: ['M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z', 'M12 9v4M12 17h.01'],
  trash: ['M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6'],
  download: ['M12 3v12M7 10l5 5 5-5M5 21h14'],
  upload: ['M12 21V9M7 14l5-5 5 5M5 3h14'],
  check: ['M20 6L9 17l-5-5'],
  chevron: ['M9 18l6-6-6-6'],
  desktop: ['M3 4h18v12H3zM8 20h8M12 16v4'],
  file: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6'],
  image: ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 'M8.5 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'M21 15l-5-5L5 21'],
  play: ['M8 5v14l11-7z'],
  link: ['M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71', 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'],
  note: ['M4 4h16v16H4z', 'M8 9h8M8 13h8M8 17h5'],
  spark: ['M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z', 'M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9z'],
  share: ['M18 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z', 'M6 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z', 'M18 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z', 'M8.2 10.8l7.6-4.1M8.2 13.2l7.6 4.1'],
  stop: ['M6 6h12v12H6z'],
};

function Icon(props) {
  var paths = ICON_PATHS[props.name] || [];
  var size = props.size || 16;
  return h('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: props.strokeWidth || 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
    style: { display: 'block', flex: 'none' },
  }, paths.map(function (d, i) { return h('path', { key: i, d: d }); }));
}

function Spinner(props) {
  return h('span', { className: cx('rlg-spinner', props && props.large && 'rlg-spinner-lg'), 'aria-hidden': 'true' });
}

function Badge(props) {
  return h('span', { className: cx('rlg-badge', props.tone && ('rlg-badge-' + props.tone)), title: props.title || undefined }, props.children);
}

function ErrorBanner(props) {
  return h('div', { className: 'rlg-banner rlg-banner-error', role: 'alert' },
    h('span', { className: 'rlg-banner-icon' }, h(Icon, { name: 'alert', size: 15 })),
    h('div', { className: 'rlg-grow' }, props.title ? h('strong', null, props.title + '：') : null, h('span', { className: 'rlg-break' }, props.message || '发生错误')),
    props.onRetry ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', onClick: props.onRetry }, '重试') : null,
    props.onDismiss ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', onClick: props.onDismiss, 'aria-label': '关闭提示' }, '关闭') : null
  );
}

function EmptyState(props) {
  return h('div', { className: 'rlg-empty' },
    h('div', { className: 'rlg-empty-icon' }, h(Icon, { name: props.icon || 'book', size: 28 })),
    h('h3', null, props.title),
    props.text ? h('p', null, props.text) : null,
    props.children ? h('div', { className: 'rlg-empty-actions' }, props.children) : null
  );
}

function BookCover(props) {
  var book = props.book || {};
  var src = coverSrc(book);
  var failedState = useState(false);
  var failed = failedState[0];
  var setFailed = failedState[1];
  useEffect(function () { setFailed(false); }, [src]);
  var initial = String(book.name || '书').trim().slice(0, 1) || '书';
  return h('div', {
    className: cx('rlg-cover', props.size === 'sm' && 'rlg-cover-sm', props.size === 'lg' && 'rlg-cover-lg', props.className),
    onClick: props.onClick || undefined, style: props.onClick ? { cursor: 'pointer' } : undefined,
    'aria-hidden': props.onClick ? undefined : 'true',
  },
    h('span', { className: 'rlg-cover-fallback' }, initial),
    src && !failed ? h('img', { src: src, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onError: function () { setFailed(true); } }) : null
  );
}

function ProgressBar(props) {
  var p = clampPercent(props.percent);
  return h('div', { className: 'rlg-progress' },
    h('div', { className: 'rlg-progress-bar' }, h('span', { style: { width: p + '%' } })),
    h('span', { className: 'rlg-progress-text' }, props.label || formatPercent(p))
  );
}

function Toast(props) {
  if (!props.toast) return null;
  return h('div', { className: cx('rlg-toast', props.toast.kind === 'error' && 'rlg-toast-error', props.toast.kind === 'success' && 'rlg-toast-success'), role: 'status', 'aria-live': 'polite' }, props.toast.text);
}
