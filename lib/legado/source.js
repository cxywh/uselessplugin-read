// Legado book-source normalization, capability analysis, HTTP pipeline and the
// four reading stages (search, info, toc, content). All network traffic and JS
// execution stays on the Host and goes through the shared guarded fetcher/runtime.
import { load } from 'cheerio';
import { ErrorCode, ReadingError, errorFromUnknown } from '../errors.js';
import { sourceCategories } from '../source-categories.js';
import { evalString, selectList, resolveUrl, ruleInternals } from './rules.js';
import { runLegadoJs } from './runtime.js';
import { sha256, shortHash, nowIso, isHttpUrl, bookIdFor, encodeBookRef, cleanText, safeJsonParse } from '../util.js';

const KNOWN_API = new Set([
  'java.ajax', 'java.ajaxAll', 'java.ajaxTestAll', 'java.connect', 'java.get', 'java.post', 'java.head',
  'java.getStrResponse', 'java.getCookie', 'java.setCookie', 'java.clearCookie',
  'java.getResponse', 'java.cacheFile',
  'java.md5Encode', 'java.md5Encode16', 'java.base64Encode', 'java.base64Decode',
  'java.hexEncodeToString', 'java.hexDecodeToString', 'java.strToBytes', 'java.bytesToStr',
  'java.base64DecodeToByteArray', 'java.hexDecodeToByteArray',
  'java.log', 'java.htmlFormat',
  'java.put', 'java.timeFormat', 'java.timeFormatUTC', 'java.encodeURI', 'java.toURL', 'java.toNumChapter', 'java.ruleUrl',
  'java.getWebViewUA', 'java.getUserAgent', 'java.androidId', 'java.randomUUID', 'java.t2s', 'java.s2t',
  'java.createSymmetricCrypto', 'java.digestHex', 'java.digestBase64Str', 'java.HMacHex', 'java.HMacBase64',
  'java.aesDecodeToByteArray', 'java.aesDecodeToString', 'java.aesBase64DecodeToString',
  'java.aesBase64DecodeToByteArray', 'java.aesEncodeToBase64String', 'java.aesEncodeToByteArray',
  'java.aesDecodeArgsBase64Str', 'java.aesEncodeArgsBase64Str',
  'java.desDecodeToString', 'java.desBase64DecodeToString', 'java.desEncodeToString', 'java.desEncodeToBase64String',
  'java.tripleDESDecodeStr', 'java.tripleDESEncodeBase64Str', 'java.tripleDESDecodeArgsBase64Str', 'java.tripleDESEncodeArgsBase64Str',
  'java.getString', 'java.getStringList', 'java.getElements', 'java.getElement', 'java.setContent',
  'java.toast', 'java.longToast', 'java.openUrl', 'java.openBrowser', 'java.open',
  'java.copyText', 'java.openVideoPlayer', 'java.searchBook', 'java.reLoginView', 'java.upLoginData',
  'java.refreshExplore', 'java.refreshBookInfo', 'java.refreshBookToc', 'java.refreshContent', 'java.reUiView',
  'java.refreshTocUrl', 'java.refreshBook', 'java.importScript', 'java.getReadBookConfig', 'java.getThemeConfig',
  'java.getReadBookConfigMap', 'java.getThemeConfigMap', 'java.readBookConfig',
  'java.refreshBookUrl', 'java.refreshToc', 'java.initUrl', 'java.getVerificationCode', 'java.showPhoto',
  'java.webViewGetOverrideUrl', 'java.headerMap', 'java.url', 'java.StrResponse', 'java.lang', 'java.util', 'java.io',
  'host.connect', 'host.get', 'host.post',
  'host.base64Decode', 'host.base64Encode', 'host.getHeaderMap', 'host.headerMap',
  'host.getThemeConfig', 'host.lock', 'host.open', 'host.reLoginView', 'host.refreshContent',
  'host.refreshExplore', 'host.refreshBookInfo', 'host.refreshBookToc', 'host.searchBook',
  'host.showBrowser', 'host.toast', 'host.upLoginData', 'host.getVerificationCode', 'host.showPhoto',
  'host.refreshBookUrl', 'host.refreshToc', 'host.initUrl', 'host.getReadBookConfigMap', 'host.getThemeConfigMap',
  'host.webViewGetOverrideUrl',
  'cookie.getCookie', 'cookie.setCookie', 'cookie.removeCookie', 'cookie.getKey', 'cookie.setWebCookie',
  'cache.get', 'cache.put', 'cache.delete', 'cache.getFromMemory', 'cache.putMemory', 'cache.deleteMemory',
  'cache.getFile', 'cache.putFile', 'cache.deleteFile', 'cache.remove', 'store.get', 'store.put', 'store.delete', 'store.remove',
  'store.getFromMemory', 'store.putMemory', 'store.deleteMemory',
  'source.getVariable', 'source.setVariable', 'source.putVariable', 'source.putConcurrent', 'source.getJava',
  'source.getKey', 'source.key', 'source.get', 'source.put',
  'source.getHeaderMap', 'source.getLoginHeader', 'source.getLoginHeaderMap',
  'source.putLoginHeader', 'source.removeLoginHeader',
  'source.getLoginInfo', 'source.getLoginInfoMap', 'source.putLoginInfo', 'source.removeLoginInfo',
  'source.refreshExplore', 'source.refreshJSLib', 'source.refreshBookInfo',
  'source.refreshBookToc', 'source.refreshContent', 'source.refreshTocUrl',
  'source.bookSourceName', 'source.bookSourceUrl', 'source.bookSourceGroup', 'source.bookSourceComment',
  'source.bookSourceType', 'source.lastUpdateTime', 'source.enabled', 'source.customOrder', 'source.loginUrl', 'source.header',
]);
const PACKAGE_API_PREFIXES = [
  'Packages.javax.crypto.Cipher',
  'Packages.javax.crypto.spec.SecretKeySpec',
  'Packages.javax.crypto.spec.IvParameterSpec',
  'Packages.javax.crypto.spec.GCMParameterSpec',
  'Packages.java.lang.String',
  'Packages.java.lang.StringBuilder',
  'Packages.java.lang.StringBuffer',
  'Packages.java.lang.System',
  'Packages.java.lang.Thread',
  'Packages.java.lang.Integer',
  'Packages.java.lang.Long',
  'Packages.java.lang.Double',
  'Packages.java.lang.Boolean',
  'Packages.java.lang.Math',
  'Packages.java.util.Base64',
  'Packages.java.util.HashMap',
  'Packages.java.util.ArrayList',
  'Packages.java.util.Arrays',
  'Packages.java.util.Collections',
  'Packages.java.util.Objects',
  'Packages.java.security.MessageDigest',
  'Packages.java.security.SecureRandom',
  'Packages.java.security.KeyFactory',
  'Packages.java.security.Signature',
  'Packages.java.security.Key',
  'Packages.java.security.PrivateKey',
  'Packages.java.security.PublicKey',
  'Packages.java.security.spec.PKCS8EncodedKeySpec',
  'Packages.java.security.spec.PKCS1EncodedKeySpec',
  'Packages.java.security.spec.X509EncodedKeySpec',
  'Packages.java.net.URLDecoder',
  'Packages.java.net.URLEncoder',
  'Packages.java.net.URL',
  'Packages.java.net.URLConnection',
  'Packages.java.net.StrResponse',
  'Packages.java.net.Socket',
  'Packages.java.net.InetSocketAddress',
  'Packages.java.nio.ByteBuffer',
  'Packages.java.nio.charset.StandardCharsets',
  'Packages.javax.crypto.Mac',
  'Packages.javax.crypto.SecretKeySpec',
  'Packages.okhttp3.OkHttpClient',
  'Packages.okhttp3.OkHttpClient.Builder',
  'Packages.okhttp3.Request',
  'Packages.okhttp3.Request.Builder',
  'Packages.okhttp3.RequestBody',
  'Packages.okhttp3.RequestBody',
  'Packages.okhttp3.FormBody',
  'Packages.okhttp3.FormBody.Builder',
  'Packages.okhttp3.Headers',
  'Packages.okhttp3.Headers.Builder',
  'Packages.okhttp3.HttpUrl',
  'Packages.okhttp3.Call',
  'Packages.okhttp3.Response',
  'Packages.okhttp3.ResponseBody',
  'Packages.okhttp3.MediaType',
  'Packages.okhttp3.internal.Util',
  'Packages.okhttp3.internal.Platform',
  'Packages.org.jsoup.Jsoup',
  'Packages.org.jsoup.nodes.Document',
  'Packages.org.jsoup.nodes.Element',
  'Packages.org.jsoup.nodes.TextNode',
  'Packages.org.jsoup.select.Elements',
  'Packages.android.util.Base64',
  'Packages.java.io.InputStream',
  'Packages.java.io.ByteArrayInputStream',
  'Packages.java.io.ByteArrayOutputStream',
  'Packages.java.io.BufferedReader',
  'Packages.java.io.InputStreamReader',
  'Packages.java.util.concurrent',
  'Packages.java.util.concurrent.TimeoutCancellationException',
  'Packages.java.util.concurrent.TimeUnit',
  'Packages.java.util.UUID',
  'Packages.java.util.zip.Inflater',
  'Packages.java.util.zip.Deflater',
  'Packages.android.text.TextUtils',
  'Packages.android.webkit.CookieManager',
  'Packages.cn.hutool.crypto.digest.DigestUtil',
  'Packages.io.legado.app.help.http.StrResponse',
  'Packages.io.legato.kazusa.utils.TimeoutCancellationException',
  'Packages.java.security.interfaces',
  'Packages.java.security.spec',
  'Packages.android.graphics',
];
const PACKAGE_API_ROOTS = [
  'Packages.java', 'Packages.java.lang', 'Packages.java.util', 'Packages.javax.crypto', 'Packages.javax.crypto.spec',
  'Packages.java.security', 'Packages.java.net', 'Packages.java.nio', 'Packages.android.util', 'Packages.android.webkit',
  'Packages.java.io', 'Packages.okhttp3', 'Packages.org.jsoup', 'Packages.javax',
  'Packages.io.legado.app.help.http.StrResponse',
  'Packages.io.legato.kazusa.utils.TimeoutCancellationException',
  'Packages.java.security.interfaces', 'Packages.java.security.spec', 'Packages.android.graphics',
];
function normalizePackageApi(raw) {
  const chain = String(raw || '');
  for (const prefix of PACKAGE_API_PREFIXES) {
    if (chain === prefix || chain.startsWith(`${prefix}.`)) return prefix;
  }
  // Group everything under the same unknown class (e.g. Packages.com.foo.Bar.method -> Packages.com.foo.Bar).
  const knownPackages = ['javax.crypto.spec', 'javax.crypto', 'java.lang', 'java.util', 'java.security', 'java.net', 'java.nio', 'android.util', 'android.webkit', 'java.io', 'org.json', 'okhttp3.internal'];
  for (const pkg of knownPackages) {
    const start = `Packages.${pkg}.`;
    if (chain.startsWith(start)) {
      const rest = chain.slice(start.length);
      return `${start}${rest.split('.')[0]}`;
    }
  }
  return chain;
}
function isSupportedPackageApi(api) {
  return PACKAGE_API_PREFIXES.includes(api) || PACKAGE_API_ROOTS.includes(api);
}
const BROWSER_APIS = new Set([
  'java.startBrowser', 'java.startBrowserAwait', 'java.webView', 'java.webview',
  'java.showBrowser', 'java.webViewGetOverrideUrl', 'webView',
]);
const UI_APIS = new Set([
  'java.longToast', 'java.openUrl', 'java.toast', 'java.openBrowser', 'java.open',
  'java.copyText', 'java.openVideoPlayer', 'java.searchBook', 'java.reLoginView', 'java.upLoginData',
  'java.refreshExplore', 'java.refreshBookInfo', 'java.refreshBookToc', 'java.refreshContent',
  'java.refreshTocUrl', 'java.refreshBook', 'java.reUiView', 'java.getReadBookConfig', 'java.getThemeConfig',
  'java.getReadBookConfigMap', 'java.getThemeConfigMap', 'java.refreshBookUrl', 'java.refreshToc', 'java.initUrl',
  'java.getVerificationCode', 'java.showPhoto',
  'source.refreshExplore', 'source.refreshJSLib', 'source.refreshBookInfo',
  'source.refreshBookToc', 'source.refreshContent', 'source.refreshTocUrl',
]);

const TEXT = (value) => String(value ?? '');
const HAS_JS = /(^|<js>|@js:|\bjs:)/i;
const HOST_WEB_JS = /^(?:@js:|<js>|js:)/i;

function isHostWebJs(rule) {
  return HOST_WEB_JS.test(TEXT(rule).trim());
}

function hasDeclarativeWebJs(rule) {
  const text = TEXT(rule).trim();
  return Boolean(text) && !HOST_WEB_JS.test(text);
}

function hasRuleText(value) {
  const text = TEXT(value).trim();
  return Boolean(text) && !/^(?:""|''|null|undefined)$/i.test(text);
}

function cleanSingle(value) {
  return cleanText(value).replace(/\n+/g, ' / ');
}

function collectStrings(value, out = [], depth = 0) {
  if (depth > 8 || value === null || value === undefined) return out;
  if (typeof value === 'string') { out.push(value); return out; }
  if (typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return out;
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === 'rawJson') continue;
    collectStrings(item, out, depth + 1);
  }
  return out;
}

function parseObjectField(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return { ...value };
  if (typeof value === 'string') {
    const raw = value.trim();
    if (!raw) return {};
    const parsed = safeJsonParse(raw, null);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ...parsed };
    // Legacy "key=value&key=value" search/book rule strings.
    if (/^[A-Za-z_$][\w$]*=/.test(raw)) {
      const out = {};
      const parts = raw.split(/[&\n]/);
      for (const part of parts) {
        const idx = part.indexOf('=');
        if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
      }
      return out;
    }
    return { __raw: raw };
  }
  return {};
}

function parseHeaderField(header) {
  if (!header) return {};
  let parsed = header;
  if (typeof header === 'string') {
    const raw = header.trim();
    if (!raw) return {};
    parsed = safeJsonParse(raw, null);
    if (!parsed) return {};
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if (parsed.headers && typeof parsed.headers === 'object' && !Array.isArray(parsed.headers) && Object.keys(parsed).length === 1) {
      parsed = parsed.headers;
    }
    const out = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!/^[A-Za-z0-9_!#$%&'*+.^`|~-]+$/.test(key)) continue;
      if (['host', 'content-length', 'connection', 'transfer-encoding', 'upgrade'].includes(key.toLowerCase())) continue;
      if (value === undefined || value === null) continue;
      out[key] = String(value);
    }
    return out;
  }
  return {};
}

export function sourceHasScript(sourceOrRaw) {
  const joined = collectStrings(sourceOrRaw).join('\n');
  return /<js>|@js:/i.test(joined);
}

function analyzeCapabilities(source) {
  const strings = collectStrings({
    searchUrl: source.searchUrl, exploreUrl: source.exploreUrl, jsLib: source.jsLib,
    loginUrl: source.loginUrl, rules: source.rules, loginUi: source.loginUi, loginCheckJs: source.loginCheckJs,
  });
  const joined = strings.join('\n');
  const usesJs = /<js>|@js:/i.test(joined) || /\bjsLib\b/.test(joined) && Boolean(source.jsLib);
  const apis = new Set();
  const globalRoots = new Set(['java', 'host', 'cookie', 'cache', 'store', 'source']);
  for (const text of strings) {
    // A local variable such as `var cache = JSON.parse(...)` shadows the host
    // helper of the same name. Do not report its properties as missing APIs.
    const shadowed = new Set();
    for (const decl of text.matchAll(/\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)/g)) {
      if (globalRoots.has(decl[1])) shadowed.add(decl[1]);
    }
    for (const match of text.matchAll(/(?<![\w.])(java|host|cookie|cache|store|source)\.[A-Za-z_$][\w$]*/g)) {
      if (shadowed.has(match[1])) continue;
      apis.add(match[0]);
    }
    if (/Packages\s*\./.test(text)) {
      for (const match of text.matchAll(/Packages\.[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g)) {
        // Normalize chains like Packages.javax.crypto.Cipher to a stable capability label.
        apis.add(normalizePackageApi(match[0]));
      }
    }
  }
  if (/\bwebView\b/i.test(joined)) apis.add('webView');
  const browserApis = [...apis].filter((api) => BROWSER_APIS.has(api) || /startBrowser/i.test(api));
  // ruleContent.webJs is a page script evaluated inside the embedded browser,
  // unless it is explicitly a host-side transform (@js:/<js>/js:).  Such a
  // source must be routed through the desktop bridge for its reading stages.
  const declarativeWebJs = hasDeclarativeWebJs(source.rules?.content?.webJs)
    || /(?:^|[\s,{])["']?webView["']?\s*[:=]\s*true\b/i.test(joined);
  const needsBrowser = browserApis.length > 0 || /useWebView\s*[:=]\s*true/i.test(joined) || declarativeWebJs;
  const needsLogin = Boolean(source.loginUrl || source.loginCheckJs) || /登录后|登录才能|请登录|未登录/.test(joined);
  const uiApis = [...apis].filter((api) => UI_APIS.has(api)).sort();
  const missingApis = new Set();
  for (const api of apis) {
    if (api.startsWith('Packages.')) {
      if (!isSupportedPackageApi(api)) missingApis.add(api);
      continue;
    }
    if (BROWSER_APIS.has(api) || /startBrowser/i.test(api)) continue;
    if (!KNOWN_API.has(api)) missingApis.add(api);
  }
  if (/Packages\s*\./.test(joined) || /\bjava\.(?:lang|util|io)\b/.test(joined)) {
    // Packages.* is a limited compatibility surface; unsupported classes fail at runtime.
    if (apis.size === 0) missingApis.add('Packages.*');
  }
  const missingSearchRules = [];
  const missingReadRules = [];
  if (!hasRuleText(source.searchUrl)) missingSearchRules.push('搜索地址 searchUrl');
  if (!hasRuleText(source.rules.search.bookList)) missingSearchRules.push('搜索列表 ruleSearch.bookList');
  if (!hasRuleText(source.rules.toc.chapterList)) missingReadRules.push('目录列表 ruleToc.chapterList');
  if (!hasRuleText(source.rules.content.content)) missingReadRules.push('正文 ruleContent.content');
  const missingRules = [...missingSearchRules, ...missingReadRules];
  const hasAnyReadingRule = Boolean(
    hasRuleText(source.rules.search.bookList) || hasRuleText(source.rules.bookInfo.name)
    || hasRuleText(source.rules.toc.chapterList) || hasRuleText(source.rules.content.content)
  );
  const navMention = /startBrowser|openUrl|longToast|legado:\/\//i.test(joined);
  const hasExplore = hasRuleText(source.exploreUrl);
  // Discovery/explore sources often carry a JS searchUrl that only renders a
  // navigation menu. They are valid sources, just not searchable/readable.
  const navigationOnly = !hasAnyReadingRule && (hasExplore || navMention);
  const nonText = Number(source.sourceType || 0) !== 0;
  const searchable = hasRuleText(source.searchUrl) && hasRuleText(source.rules.search.bookList);
  const readable = hasRuleText(source.rules.toc.chapterList) && hasRuleText(source.rules.content.content);
  // Missing read rules is only a defect for text sources that are not purely
  // navigation collections. Missing search rules alone usually means the
  // source is browsed via exploreUrl; expose that separately without calling
  // the whole source "incomplete".
  const incomplete = !nonText && !navigationOnly && missingReadRules.length > 0;
  const searchUnavailable = !nonText && !navigationOnly && !searchable;
  return {
    runtime: usesJs ? 'script' : 'declarative',
    scriptApis: [...apis].sort(),
    missingApis: [...missingApis].sort(),
    browserApis,
    uiApis,
    needsBrowser,
    needsLogin,
    navigationOnly,
    nonText,
    missingRules: missingRules,
    missingSearchRules,
    missingReadRules,
    incomplete,
    searchUnavailable,
    searchable,
    readable,
    hasExplore,
  };
}

export function normalizeSource(raw, { now = nowIso(), existing = null } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ReadingError(ErrorCode.INVALID_SOURCE, '书源必须是 JSON 对象');
  }
  const sourceUrl = TEXT(raw.bookSourceUrl).trim();
  if (!sourceUrl) throw new ReadingError(ErrorCode.INVALID_SOURCE, '书源缺少 bookSourceUrl');
  if (sourceUrl.length > 4096) throw new ReadingError(ErrorCode.INVALID_SOURCE, 'bookSourceUrl 过长');
  const sourceName = cleanSingle(raw.bookSourceName) || sourceUrl.slice(0, 80);
  if (sourceName.length > 200) throw new ReadingError(ErrorCode.INVALID_SOURCE, 'bookSourceName 过长');
  const id = 'src_' + shortHash(sourceUrl, 16);
  const search = parseObjectField(raw.ruleSearch);
  const bookInfo = parseObjectField(raw.ruleBookInfo);
  const toc = parseObjectField(raw.ruleToc);
  const content = parseObjectField(raw.ruleContent);
  let canonical;
  try { canonical = JSON.stringify(raw); } catch { throw new ReadingError(ErrorCode.INVALID_SOURCE, '书源包含无法序列化的内容'); }
  if (canonical.length > 4 * 1024 * 1024) throw new ReadingError(ErrorCode.INVALID_SOURCE, '单个书源超过 4 MB 上限');
  const scriptHash = sha256(canonical);
  const sourceType = Number(raw.bookSourceType || 0);
  const next = {
    id,
    sourceUrl,
    sourceName,
    sourceGroup: cleanSingle(raw.bookSourceGroup),
    sourceType: Number.isFinite(sourceType) ? sourceType : 0,
    enabled: existing ? existing.enabled !== false : true,
    rawJson: raw,
    rawText: canonical,
    searchUrl: TEXT(raw.searchUrl),
    exploreUrl: TEXT(raw.exploreUrl),
    header: raw.header ?? '',
    headers: parseHeaderField(raw.header),
    jsLib: TEXT(raw.jsLib),
    loginUrl: TEXT(raw.loginUrl),
    loginCheckJs: TEXT(raw.loginCheckJs),
    coverDecodeJs: TEXT(raw.coverDecodeJs),
    concurrentRate: TEXT(raw.concurrentRate),
    bookUrlPattern: TEXT(raw.bookUrlPattern),
    rules: { search, bookInfo, toc, content },
    scriptHash,
    scriptTrusted: Boolean(existing && existing.scriptTrusted && existing.trustedHash === scriptHash),
    trustedHash: existing && existing.scriptTrusted && existing.trustedHash === scriptHash ? existing.trustedHash : '',
    trustedAt: existing && existing.scriptTrusted && existing.trustedHash === scriptHash ? existing.trustedAt || now : null,
    importedAt: existing?.importedAt || now,
    updatedAt: now,
    lastTestAt: null,
    lastTestResult: null,
    browserSession: existing?.browserSession || null,
  };
  next.capabilities = analyzeCapabilities(next);
  if (existing && existing.scriptHash === scriptHash && existing.lastTestResult) {
    next.lastTestAt = existing.lastTestAt || null;
    next.lastTestResult = existing.lastTestResult;
  }
  return next;
}

export function describeSource(source, settings = {}) {
  // Recompute capabilities so sources imported before an engine upgrade pick
  // up newly recognised WebView rules without a manual re-import.
  const caps = analyzeCapabilities(source);
  const bridgeEnabled = Boolean(settings?.browserBridge?.enabled);
  const issues = [];
  if (caps.navigationOnly) issues.push({ code: 'NAVIGATION_ONLY', label: '仅导航聚合，不含可搜索阅读规则' });
  if (caps.incomplete) issues.push({ code: 'INCOMPLETE', label: `规则不完整：${caps.missingRules.join('、')}` });
  if (caps.searchUnavailable) issues.push({ code: 'SEARCH_UNAVAILABLE', label: `未配置搜索：${caps.missingSearchRules.join('、')}` });
  if (!isSourceTrusted(source)) {
    issues.push({ code: 'SCRIPT_TRUST_REQUIRED', label: '包含脚本，未信任时仅可用于搜索（阅读、详情、目录与书架需先审阅并信任）' });
  }
  if (caps.needsBrowser && !bridgeEnabled) issues.push({ code: 'BROWSER_NEEDED', label: '依赖 WebView/浏览器能力（桌面桥未启用）' });
  if (caps.missingApis.length) issues.push({ code: 'SCRIPT_UNSUPPORTED', label: `缺少脚本 API：${caps.missingApis.slice(0, 8).join('、')}${caps.missingApis.length > 8 ? ' 等' : ''}` });
  if (caps.needsLogin) issues.push({ code: 'LOGIN_INFO', label: '书源声明了登录地址，部分内容可能需要登录' });
  if (source.scriptTrusted && source.trustedHash === source.scriptHash && sourceHasScript(source)) issues.unshift({ code: 'TRUSTED', label: '脚本已信任（可搜索与阅读，沙箱执行仍受限）' });
  return {
    id: source.id,
    sourceUrl: source.sourceUrl,
    sourceName: source.sourceName,
    sourceGroup: source.sourceGroup,
    categories: sourceCategories(source),
    sourceType: source.sourceType,
    enabled: source.enabled !== false,
    runtime: caps.runtime,
    scriptHash: source.scriptHash,
    scriptTrusted: Boolean(source.scriptTrusted && source.trustedHash === source.scriptHash),
    trustedAt: source.trustedAt,
    loginUrl: extractBrowserLoginUrl(source.loginUrl, source.sourceUrl),
    browserSession: source.browserSession || null,
    needsTrust: !isSourceTrusted(source),
    capabilities: caps,
    issues,
    lastTestAt: source.lastTestAt,
    lastTestResult: source.lastTestResult,
    importedAt: source.importedAt,
    updatedAt: source.updatedAt,
    ruleCount: Object.values(source.rules || {}).reduce((n, obj) => n + Object.values(obj || {}).filter((x) => TEXT(x).trim()).length, 0),
  };
}

// Some Legado sources put the actual browser-login step inside a JS function
// (for example `function webLogin() { java.startBrowserAwait("https://…") }`)
// in the loginUrl field. The desktop bridge can only navigate to a URL, so use
// the explicit browser URL when the field is script code instead of passing
// the whole function body to the URL validator.
export function extractBrowserLoginUrl(rawLoginUrl, sourceUrl = '') {
  const raw = TEXT(rawLoginUrl).trim();
  if (!raw) return '';
  if (!/\b(?:startBrowserAwait|startBrowser|openUrl|openLogin)\s*\(/.test(raw)) return raw;
  const pattern = /\b(?:startBrowserAwait|startBrowser|openUrl|openLogin)\s*\(\s*(['"])([^'"]+)\1/g;
  let match;
  while ((match = pattern.exec(raw))) {
    const candidate = match[2].trim();
    if (!candidate) continue;
    try { return new URL(candidate, sourceUrl || undefined).toString(); } catch { return candidate; }
  }
  return raw;
}

export function sourceUsesWebView(source) {
  return analyzeCapabilities(source).needsBrowser;
}

function sourceMeta(source) {
  return {
    id: source.id,
    name: source.sourceName,
    url: source.sourceUrl,
    group: source.sourceGroup,
    type: source.sourceType,
    comment: source.rawJson?.bookSourceComment || '',
    header: source.header || '',
    lastUpdateTime: Number(source.rawJson?.lastUpdateTime) || 0,
    enabled: source.enabled !== false,
    customOrder: Number(source.rawJson?.customOrder) || 0,
    loginUrl: source.loginUrl || '',
    loginUi: source.rawJson?.loginUi || '',
  };
}

export function isSourceTrusted(source) {
  return !sourceHasScript(source) || Boolean(source.scriptTrusted && source.trustedHash === source.scriptHash);
}

export function ensureSourceTrusted(source) {
  if (!isSourceTrusted(source)) {
    throw new ReadingError(
      ErrorCode.SCRIPT_TRUST_REQUIRED,
      `书源“${source.sourceName}”包含尚未信任的脚本；未信任脚本源仅支持搜索，不能用于查看详情、目录、正文、加入书架或刷新内容。请先在书源管理中审阅并信任该版本的脚本`,
    );
  }
}

function stageError(error, source, stage) {
  const err = errorFromUnknown(error);
  if (!err.details || typeof err.details !== 'object') err.details = {};
  if (!err.details.stage) err.details.stage = stage;
  if (!err.details.sourceName) err.details.sourceName = source?.sourceName || '';
  if (err.details.sourceId === undefined) err.details.sourceId = source?.id || '';
  return err;
}

function normalizeScriptError(error) {
  if (error instanceof ReadingError && error.code === ErrorCode.SCRIPT_UNSUPPORTED && /startBrowser|WebView|浏览器/i.test(error.message)) {
    return new ReadingError(ErrorCode.BROWSER_NEEDED, `${error.message}。该能力需要内嵌浏览器会话，当前未启用或桌面桥不可用。`);
  }
  return error;
}

function stripJsLib(lib) {
  let text = TEXT(lib).trim();
  if (!text) return '';
  text = text.replace(/^<js>/i, '').replace(/<\/js>\s*$/i, '').replace(/^@js:/i, '').replace(/^js:/i, '');
  return text.trim();
}

function rateIntervalMs(source) {
  const raw = TEXT(source.concurrentRate).trim();
  if (!raw) return 0;
  const m = raw.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  if (!m) return 0;
  const count = Math.max(1, Number(m[1]));
  const windowMs = Math.max(0, Number(m[2]));
  return Math.min(30000, Math.round(windowMs / count));
}

// Public helper used by the service to create/load per-operation source state.
export async function createSourceState(source, store) {
  const cache = await store.getKv(source.id, 'reading-cache', {});
  const storeArea = await store.getKv(source.id, 'reading-store', {});
  return {
    jar: store.getCookieJar(source.id),
    vars: store.getSourceVars(source.id),
    cache: cache && typeof cache === 'object' ? { ...cache } : {},
    store: storeArea && typeof storeArea === 'object' ? { ...storeArea } : {},
    dirty: false,
  };
}

async function persistState(source, state, store) {
  await Promise.all([
    store.setCookieJar(source.id, state.jar || []),
    store.setSourceVars(source.id, state.vars || {}),
    store.setKv(source.id, 'reading-cache', state.cache || {}),
    store.setKv(source.id, 'reading-store', state.store || {}),
  ]);
  state.dirty = false;
}

async function writeSourceScript(source, state, ctx, code, { input = null, env = {}, baseUrl = '', stage = 'script', returnMeta = false } = {}) {
  // Untrusted scripts may run only for search, where their output is treated
  // as untrusted search data and the service blocks reading from that source.
  if (!(ctx?.allowUntrustedScript === true && stage === 'search')) ensureSourceTrusted(source);
  const lib = stripJsLib(source.jsLib);
  const fullCode = lib ? `${lib}\n;\n${code}` : code;
  let result;
  try {
    result = await runLegadoJs({
      code: fullCode,
      input,
      baseUrl: baseUrl || (isHttpUrl(source.sourceUrl) ? source.sourceUrl : ''),
      env: env || {},
      source: sourceMeta(source),
      jar: state.jar || [],
      vars: state.vars || {},
      storage: { cache: state.cache || {}, store: state.store || {} },
      network: {
        allowPrivateHosts: Boolean(ctx.settings?.allowPrivateHosts),
        requestTimeoutMs: Math.max(1000, Math.min(Number(ctx.settings?.requestTimeoutMs) || 20000, 20000)),
        maxBytes: 8 * 1024 * 1024,
      },
      sourceId: source.id,
      timeoutMs: Math.max(1000, Math.min(Number(ctx.scriptTimeoutMs) || 6000, 20000)),
    });
  } catch (error) {
    throw normalizeScriptError(error);
  }
  state.jar = Array.isArray(result.jar) ? result.jar : state.jar;
  state.vars = result.vars && typeof result.vars === 'object' ? result.vars : state.vars;
  state.cache = result.storage?.cache && typeof result.storage.cache === 'object' ? result.storage.cache : state.cache;
  state.store = result.storage?.store && typeof result.storage.store === 'object' ? result.storage.store : state.store;
  await persistState(source, state, ctx.store);
  return returnMeta ? result : result.value;
}

function makeRuleOptions(source, state, ctx, baseUrl, env, stage) {
  const mergedEnv = { ...(ctx.env || {}), ...(env || {}) };
  return {
    baseUrl: baseUrl || (isHttpUrl(source.sourceUrl) ? source.sourceUrl : ''),
    env: mergedEnv,
    source: sourceMeta(source),
    state,
    jar: state.jar,
    vars: state.vars,
    storage: { cache: state.cache, store: state.store },
    network: {
      allowPrivateHosts: Boolean(ctx.settings?.allowPrivateHosts),
      requestTimeoutMs: Math.max(1000, Math.min(Number(ctx.settings?.requestTimeoutMs) || 20000, 20000)),
      maxBytes: 8 * 1024 * 1024,
    },
    sourceId: source.id,
    timeoutMs: Math.max(1000, Math.min(Number(ctx.scriptTimeoutMs) || 6000, 20000)),
    executeScript: async (code, opts = {}) => writeSourceScript(source, state, ctx, code, {
      input: opts.input,
      env: { ...mergedEnv, ...(opts.env || {}) },
      baseUrl: opts.baseUrl || baseUrl || (isHttpUrl(source.sourceUrl) ? source.sourceUrl : ''),
      stage,
    }),
  };
}

function resolveMaybe(raw, base) {
  const value = TEXT(raw).trim();
  if (!value) return '';
  if (isHttpUrl(value)) return value;
  if (value.startsWith('//')) {
    if (isHttpUrl(base)) return resolveUrl(value, base);
    return `https:${value}`;
  }
  try {
    const resolved = resolveUrl(value, isHttpUrl(base) ? base : (isHttpUrl(base) ? base : undefined));
    return isHttpUrl(resolved) ? resolved : '';
  } catch {
    return '';
  }
}

function prepareRequestUrl(raw, base) {
  const value = TEXT(raw).trim();
  if (!value) throw new ReadingError(ErrorCode.RULE_MISSING, '请求地址为空');
  // Legado 扩展书源会用 data: URL 在脚本与规则之间传递本地请求描述
  // （例如七猫聚合的 `data:;base64,...,{"type":"qma"}`），不经过网络。
  if (/^data:/i.test(value)) return value;
  if (isHttpUrl(value)) return value;
  if (!isHttpUrl(base)) {
    // Book-source URLs are sometimes pseudo names; only relative URLs need a real base.
    throw new ReadingError(ErrorCode.INVALID_URL, `无法解析相对地址：${value.slice(0, 160)}`);
  }
  const resolved = resolveUrl(value, base);
  if (!isHttpUrl(resolved)) throw new ReadingError(ErrorCode.INVALID_URL, `仅支持 http/https 地址：${value.slice(0, 160)}`);
  return resolved;
}

async function renderRequestTemplate(source, state, ctx, template, vars, stage) {
  let out = template;
  for (let round = 0; round < 20; round++) {
    const jsBlock = /<js>([\s\S]*?)<\/js>/i.exec(out);
    if (jsBlock) {
      const value = await writeSourceScript(source, state, ctx, jsBlock[1], {
        input: null, env: vars, baseUrl: isHttpUrl(source.sourceUrl) ? source.sourceUrl : '', stage,
      });
      const replacement = value === undefined || value === null ? '' : (typeof value === 'object' ? JSON.stringify(value) : String(value));
      out = out.slice(0, jsBlock.index) + replacement + out.slice(jsBlock.index + jsBlock[0].length);
      continue;
    }
    const match = /\{\{([\s\S]*?)\}\}/.exec(out);
    if (!match) break;
    const expr = match[1].trim();
    let replacement = '';
    if (Object.prototype.hasOwnProperty.call(vars, expr)) {
      const raw = vars[expr];
      replacement = (expr === 'key' || expr === 'searchKey') ? encodeURIComponent(String(raw ?? '')) : String(raw ?? '');
    } else {
      const value = await writeSourceScript(source, state, ctx, expr, {
        input: null, env: vars, baseUrl: isHttpUrl(source.sourceUrl) ? source.sourceUrl : '', stage,
      });
      replacement = value === undefined || value === null ? '' : (typeof value === 'object' ? JSON.stringify(value) : String(value));
    }
    out = out.slice(0, match.index) + replacement + out.slice(match.index + match[0].length);
  }
  return out;
}

function parseInlineUrlOptions(value) {
  const raw = TEXT(value).trim();
  const idx = raw.lastIndexOf(',{');
  if (idx > 0) {
    const suffix = raw.slice(idx + 1).trim();
    const parsed = safeJsonParse(suffix, null);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { url: raw.slice(0, idx).trim(), options: parsed };
    }
  }
  return { url: raw, options: {} };
}

function normalizeRequests(result, fallbackOptions = {}, baseFallback = '') {
  const out = [];
  const push = (item) => {
    if (item === undefined || item === null) return;
    if (Array.isArray(item)) { for (const entry of item) push(entry); return; }
    let spec;
    if (typeof item === 'string') {
      const inline = parseInlineUrlOptions(item);
      spec = { ...fallbackOptions, ...inline.options, url: inline.url };
    } else if (typeof item === 'object') {
      const inline = typeof item.url === 'string' ? parseInlineUrlOptions(item.url) : { url: '', options: {} };
      spec = { ...fallbackOptions, ...inline.options, ...item, url: inline.url || item.url || item.href || '' };
    } else return;
    const finalUrl = TEXT(spec.url).trim();
    if (!finalUrl) return;
    const rawHeaders = spec.headers || spec.header || {};
    const headers = {};
    if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
      for (const [key, value] of Object.entries(rawHeaders)) {
        if (value !== undefined && value !== null && /^[A-Za-z0-9_!#$%&'*+.^`|~-]+$/.test(key)) headers[key] = String(value);
      }
    }
    const method = TEXT(spec.method || 'GET').toUpperCase();
    let body = spec.body;
    if (body !== undefined && body !== null && typeof body !== 'string') body = typeof body === 'object' ? JSON.stringify(body) : String(body);
    out.push({
      url: finalUrl,
      method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(method) ? method : 'GET',
      headers,
      body,
      charset: TEXT(spec.charset || ''),
      retry: Math.max(0, Math.min(Number(spec.retry) || 0, 2)),
      js: TEXT(spec.js || ''),
      webView: Boolean(spec.webView || spec.useWebView || (TEXT(spec.webJs || '').trim() && !isHostWebJs(spec.webJs))),
      webJs: isHostWebJs(spec.webJs) ? '' : TEXT(spec.webJs || ''),
      webViewDelayTime: Math.max(0, Math.min(Number(spec.webViewDelayTime) || 0, 5000)),
      baseFallback: baseFallback || '',
    });
  };
  push(result);
  return out.slice(0, 8);
}

async function buildRequestSpecs(source, state, ctx, templateValue, vars, stage) {
  const raw = TEXT(templateValue).trim();
  if (!raw) throw new ReadingError(ErrorCode.RULE_MISSING, '书源没有配置请求地址');
  let result;
  // A single <js>...</js> block is a whole script. Mixed content such as
  // "<js>cookie.removeCookie(...)</js>\n/search/..." is a URL template instead.
  const singleJsBlock = /^<js>((?:(?!<\/js>)[\s\S])*)<\/js>$/i.test(raw);
  const jsLike = singleJsBlock || /^@js:/i.test(raw) || /^js:/i.test(raw);
  if (jsLike) {
    let code = raw;
    if (/^<js>/i.test(code)) code = code.replace(/^<js>/i, '').replace(/<\/js>\s*$/i, '');
    else code = code.replace(/^@?js:/i, '');
    result = await writeSourceScript(source, state, ctx, code, {
      input: null, env: vars, baseUrl: isHttpUrl(source.sourceUrl) ? source.sourceUrl : '', stage,
    });
    if (result === undefined || result === null || result === '') {
      throw new ReadingError(ErrorCode.EMPTY_CONTENT, `书源 ${stage} 脚本没有返回请求地址`);
    }
  } else {
    const rendered = await renderRequestTemplate(source, state, ctx, raw, vars, stage);
    const inline = parseInlineUrlOptions(rendered);
    result = inline.options && Object.keys(inline.options).length ? { ...inline.options, url: inline.url } : rendered;
  }
  const specs = normalizeRequests(result, {}, isHttpUrl(source.sourceUrl) ? source.sourceUrl : '');
  if (!specs.length) throw new ReadingError(ErrorCode.INVALID_URL, `书源 ${stage} 未生成有效请求地址`);
  const base = isHttpUrl(source.sourceUrl) ? source.sourceUrl : '';
  for (const spec of specs) spec.url = prepareRequestUrl(spec.url, base);
  return specs;
}

// Build one request from a stage URL while preserving Legado's inline request
// options such as `url,{"webView":true,"headers":{...}}`.  Browser rendering
// must be requested by the stage's URL/rule, not inferred from an unrelated
// login script (a source may use the embedded browser only for login while
// its search/book/toc endpoints are plain JSON APIs).
function stageRequestSpec(rawUrl, bases) {
  const inline = parseInlineUrlOptions(TEXT(rawUrl).trim());
  let resolved = '';
  for (const base of bases || []) {
    try { resolved = prepareRequestUrl(inline.url, isHttpUrl(base) ? base : ''); break; } catch { /* try the next base */ }
  }
  if (!resolved) throw new ReadingError(ErrorCode.INVALID_URL, `无法解析请求地址：${TEXT(inline.url).slice(0, 160)}`);
  const merged = inline.options && Object.keys(inline.options).length ? { ...inline.options, url: resolved } : { url: resolved };
  const specs = normalizeRequests([merged], {}, (bases || []).find(isHttpUrl) || '');
  if (!specs.length) throw new ReadingError(ErrorCode.INVALID_URL, `无法生成请求：${TEXT(inline.url).slice(0, 160)}`);
  return specs[0];
}

async function requestWithRetry(source, state, ctx, spec, stage) {
  if (/^data:/i.test(spec.url)) {
    const dataUrl = /^data:([^,]*),([\s\S]*)$/i.exec(spec.url);
    if (!dataUrl) throw new ReadingError(ErrorCode.INVALID_URL, '无法解析书源返回的 data: 地址');
    let body;
    try {
      body = /;base64/i.test(dataUrl[1])
        ? Buffer.from(dataUrl[2], 'base64').toString('utf8')
        : decodeURIComponent(dataUrl[2]);
    } catch {
      throw new ReadingError(ErrorCode.INVALID_URL, '无法解析书源返回的 data: 内容');
    }
    return { status: 200, url: spec.url, body, headers: {}, fromDataUrl: true };
  }
  if (spec.webView) {
    if (typeof ctx.browserFetch !== 'function') {
      throw new ReadingError(ErrorCode.BROWSER_NEEDED, '该书源请求需要内嵌浏览器会话（WebView），当前桌面桥未启用或不可用');
    }
    try {
      const headers = { ...source.headers, ...spec.headers };
      return await ctx.browserFetch({ ...spec, headers }, source, { stage, signal: ctx.signal });
    } catch (error) {
      throw stageError(normalizeScriptError(error), source, stage);
    }
  }
  const headers = { ...source.headers, ...spec.headers };
  if (spec.js) {
    const jsResult = await writeSourceScript(source, state, ctx, spec.js, {
      input: null,
      env: { url: spec.url },
      baseUrl: spec.url,
      stage,
      returnMeta: true,
    });
    const jsValue = jsResult?.value;
    if (jsResult?.headers && typeof jsResult.headers === 'object' && !Array.isArray(jsResult.headers)) {
      for (const [key, value] of Object.entries(jsResult.headers)) {
        if (/^[A-Za-z0-9_!#$%&'*+.^`|~-]+$/.test(key) && value !== undefined && value !== null) headers[key] = String(value);
      }
    }
    let nextUrl = '';
    if (typeof jsValue === 'string') nextUrl = jsValue.trim();
    else if (jsValue && typeof jsValue === 'object') {
      if (typeof jsValue.url === 'string') nextUrl = jsValue.url.trim();
      if (jsValue.headers && typeof jsValue.headers === 'object' && !Array.isArray(jsValue.headers)) {
        for (const [key, value] of Object.entries(jsValue.headers)) {
          if (/^[A-Za-z0-9_!#$%&'*+.^`|~-]+$/.test(key) && value !== undefined && value !== null) headers[key] = String(value);
        }
      }
    }
    if (nextUrl && isHttpUrl(nextUrl)) spec.url = nextUrl;
  }
  let lastError;
  for (let attempt = 0; attempt <= spec.retry; attempt++) {
    try {
      const jar = Array.isArray(state.jar) ? state.jar : [];
      const response = await ctx.network.request(spec.url, {
        method: spec.method,
        headers,
        body: spec.body,
        charset: spec.charset,
        timeoutMs: ctx.requestTimeoutMs || ctx.settings?.requestTimeoutMs || 20000,
        sourceId: source.id,
        jar,
        onJarChange: async (nextJar) => {
          state.jar = nextJar;
          await ctx.store.setCookieJar(source.id, nextJar);
        },
        maxBytes: ctx.maxBytes || 8 * 1024 * 1024,
        signal: ctx.signal,
        minIntervalMs: rateIntervalMs(source),
        sourceConcurrency: 4,
      });
      if (response.status === 401) throw new ReadingError(ErrorCode.LOGIN_REQUIRED, '站点要求登录（HTTP 401）');
      if (response.status === 403) {
        const hint = /cloudflare|challenge|captcha|verify|人机|验证/i.test(response.body || '')
          ? '（可能需要浏览器验证；请在浏览器完成验证后重试，或下载书源 JSON 手动导入）' : '';
        throw new ReadingError(ErrorCode.HTTP_ERROR, `站点拒绝访问（HTTP 403）${hint}`);
      }
      if (response.status === 402) throw new ReadingError(ErrorCode.NOT_ENTITLED, '站点要求购买或订阅（HTTP 402）');
      if (!response.ok && response.status !== 304) throw new ReadingError(ErrorCode.HTTP_ERROR, `站点返回 HTTP ${response.status}`);
      return { url: response.url || spec.url, body: response.body || '', headers: response.headers || {}, status: response.status };
    } catch (error) {
      const err = errorFromUnknown(error);
      lastError = err;
      if ([ErrorCode.BLOCKED_ADDRESS, ErrorCode.BROWSER_NEEDED, ErrorCode.LOGIN_REQUIRED, ErrorCode.NOT_ENTITLED, ErrorCode.SCRIPT_TRUST_REQUIRED, ErrorCode.SCRIPT_UNSUPPORTED].includes(err.code)) {
        throw stageError(err, source, stage);
      }
      if (attempt >= spec.retry) break;
    }
  }
  throw stageError(lastError, source, stage);
}

function makeOpContext(store, network, settings, extra = {}) {
  return {
    store, network, settings: settings || {},
    requestTimeoutMs: Math.max(1000, Math.min(Number(settings?.requestTimeoutMs) || 20000, 20000)),
    scriptTimeoutMs: Math.max(1000, Math.min(Number(extra.scriptTimeoutMs) || 6000, 20000)),
    ...extra,
  };
}

async function fieldValue(item, rule, options, fallback = '') {
  const rawRule = TEXT(rule).trim();
  if (!rawRule) return fallback;
  let value;
  try {
    value = await evalString(item, rawRule, options);
  } catch (error) {
    throw error;
  }
  const textValue = cleanSingle(value);
  return textValue || fallback;
}

async function fieldValueSafe(item, rule, options, fallback = '', onWarning = null, warnings = []) {
  try {
    return await fieldValue(item, rule, options, fallback);
  } catch (error) {
    if (error?.code === ErrorCode.SCRIPT_TRUST_REQUIRED) throw error;
    const err = errorFromUnknown(error);
    const message = `可选字段规则失败（已忽略）：${err.message}`;
    warnings.push({ code: err.code, message });
    onWarning?.({ code: err.code, message });
    return fallback;
  }
}

export async function searchSource(source, store, network, settings, keyword, { page = 1, signal, onWarning, maxResults = 40, browserFetch = null, allowUntrustedScript = false } = {}) {
  const stage = 'search';
  try {
    const key = String(keyword ?? '').trim();
    if (!key) throw new ReadingError(ErrorCode.BAD_REQUEST, '搜索关键词不能为空');
    if (source.enabled === false) throw new ReadingError(ErrorCode.SOURCE_DISABLED, `书源“${source.sourceName}”已禁用`);
    const caps = analyzeCapabilities(source);
    if (caps.navigationOnly) throw new ReadingError(ErrorCode.SOURCE_NAV_ONLY, '这是导航聚合条目，没有可搜索阅读的书源规则');
    if (!TEXT(source.searchUrl).trim()) throw new ReadingError(ErrorCode.RULE_MISSING, '书源缺少 searchUrl');
    const searchRule = source.rules?.search || {};
    if (!TEXT(searchRule.bookList).trim()) throw new ReadingError(ErrorCode.RULE_MISSING, '书源缺少 ruleSearch.bookList');
    const state = await createSourceState(source, store);
    const ctx = makeOpContext(store, network, settings, { signal, browserFetch, allowUntrustedScript: allowUntrustedScript === true });
    const vars = { key, searchKey: key, page: String(page), searchPage: String(page) };
    const searchTemplate = source.searchUrl;
    const specs = await buildRequestSpecs(source, state, ctx, searchTemplate, vars, stage);
    const books = [];
    const seen = new Set();
    for (const spec of specs) {
      if (books.length >= maxResults) break;
      const response = await requestWithRetry(source, state, ctx, spec, stage);
      // data: requests are local script descriptors, not a real page base.
      // Resolve relative result URLs against the source's own site URL.
      const responseBase = isHttpUrl(response.url) ? response.url : (isHttpUrl(source.sourceUrl) ? source.sourceUrl : '');
      const ruleOpts = makeRuleOptions(source, state, ctx, responseBase, vars, stage);
      const listRule = TEXT(searchRule.bookList).trim();
      const items = await selectList(response.body, listRule, ruleOpts);
      if (!items.length) {
        onWarning?.({ code: ErrorCode.NO_RESULTS, message: '搜索页没有匹配到书籍列表（可能改版或无结果）' });
      }
      for (const item of items) {
        if (books.length >= maxResults) break;
        const name = await fieldValue(item, searchRule.name, ruleOpts);
        const author = await fieldValueSafe(item, searchRule.author, ruleOpts, '', onWarning);
        const rawBookUrl = await fieldValue(item, searchRule.bookUrl, ruleOpts);
        const bookUrl = resolveMaybe(rawBookUrl, responseBase);
        if (!name && !rawBookUrl) continue;
        if (!bookUrl) {
          onWarning?.({ code: ErrorCode.INVALID_URL, message: `忽略缺少有效 bookUrl 的搜索结果：${name || '未命名'}` });
          continue;
        }
        const dedupe = `${name}\n${author}\n${bookUrl}`;
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        let coverUrl = await fieldValueSafe(item, searchRule.coverUrl, ruleOpts, '', onWarning);
        coverUrl = resolveMaybe(coverUrl, responseBase);
        if (coverUrl && source.coverDecodeJs) {
          try {
            const decoded = await writeSourceScript(source, state, ctx, source.coverDecodeJs, {
              input: coverUrl, env: vars, baseUrl: response.url, stage,
            });
            if (typeof decoded === 'string' && decoded.trim()) coverUrl = resolveMaybe(decoded.trim(), response.url) || coverUrl;
          } catch (error) {
            if (error?.code === ErrorCode.SCRIPT_TRUST_REQUIRED) throw error;
            onWarning?.({ code: error?.code || ErrorCode.SCRIPT_ERROR, message: '封面地址解码失败，已保留原始封面' });
          }
        }
        books.push({
          sourceId: source.id,
          sourceName: source.sourceName,
          sourceType: Number(source.sourceType || 0) || 0,
          bookUrl,
          bookRef: encodeBookRef(source.id, bookUrl),
          name: name || bookUrl.slice(0, 80),
          author,
          kind: await fieldValueSafe(item, searchRule.kind, ruleOpts, '', onWarning),
          wordCount: await fieldValueSafe(item, searchRule.wordCount, ruleOpts, '', onWarning),
          lastChapter: await fieldValueSafe(item, searchRule.lastChapter, ruleOpts, '', onWarning),
          intro: await fieldValueSafe(item, searchRule.intro, ruleOpts, '', onWarning),
          coverUrl,
          origin: response.url,
        });
      }
    }
    return { books, state };
  } catch (error) {
    throw stageError(error, source, stage);
  }
}

export async function getBookInfo(source, store, network, settings, bookUrl, fallback = {}, { signal, browserFetch = null } = {}) {
  const stage = 'bookInfo';
  try {
    if (source.enabled === false) throw new ReadingError(ErrorCode.SOURCE_DISABLED, `书源“${source.sourceName}”已禁用`);
    ensureSourceTrusted(source);
    const sourceType = Number(source.sourceType || 0) || 0;
    const fallbackInfo = () => ({
      sourceId: source.id, sourceName: source.sourceName, sourceType, bookUrl, bookRef: encodeBookRef(source.id, bookUrl),
      name: fallback.name || bookUrl.slice(0, 80), author: fallback.author || '', kind: fallback.kind || '',
      wordCount: fallback.wordCount || '', lastChapter: fallback.lastChapter || '', intro: fallback.intro || '',
      coverUrl: fallback.coverUrl || '', tocUrl: resolveMaybe(fallback.tocUrl || '', source.sourceUrl) || bookUrl,
      fetchedAt: nowIso(),
    });
    // Download/file sources often have no separate detail or TOC page: the
    // search item already carries everything needed to open the source page.
    if (sourceType === 3) return fallbackInfo();
    const requestSpec = stageRequestSpec(bookUrl, [isHttpUrl(source.sourceUrl) ? source.sourceUrl : '']);
    const url = requestSpec.url;
    const state = await createSourceState(source, store);
    const ctx = makeOpContext(store, network, settings, { signal, browserFetch });
    let response;
    try {
      response = await requestWithRetry(source, state, ctx, requestSpec, stage);
    } catch (error) {
      if (sourceType !== 0 && !signal?.aborted) return fallbackInfo();
      throw error;
    }
    const ruleOpts = makeRuleOptions(source, state, ctx, response.url, {}, stage);
    let page = response.body;
    const rule = source.rules?.bookInfo || {};
    if (TEXT(rule.init).trim()) {
      const initValue = await evalString(page, TEXT(rule.init), ruleOpts);
      if (typeof initValue === 'string' && initValue.trim()) page = initValue;
    }
    const pageOpts = makeRuleOptions(source, state, ctx, response.url, {}, stage);
    let documentTitle = '';
    try { documentTitle = cleanSingle(load(page)('title').first().text()); } catch { documentTitle = ''; }
    const name = await fieldValue(page, rule.name, pageOpts, fallback.name || documentTitle || '');
    const author = await fieldValue(page, rule.author, pageOpts, fallback.author || '');
    const kind = await fieldValueSafe(page, rule.kind, pageOpts, fallback.kind || '');
    const wordCount = await fieldValueSafe(page, rule.wordCount, pageOpts, fallback.wordCount || '');
    const lastChapter = await fieldValueSafe(page, rule.lastChapter, pageOpts, fallback.lastChapter || '');
    const intro = await fieldValueSafe(page, rule.intro, pageOpts, fallback.intro || '');
    let coverUrl = await fieldValueSafe(page, rule.coverUrl, pageOpts, fallback.coverUrl || '');
    coverUrl = resolveMaybe(coverUrl, response.url) || fallback.coverUrl || '';
    const rawTocUrl = await fieldValueSafe(page, rule.tocUrl, pageOpts, '');
    const tocUrl = resolveMaybe(rawTocUrl, response.url) || resolveMaybe(fallback.tocUrl || '', response.url) || url;
    return {
      sourceId: source.id, sourceName: source.sourceName, sourceType, bookUrl: url, bookRef: encodeBookRef(source.id, url),
      name: name || fallback.name || documentTitle || url.slice(0, 80), author, kind, wordCount, lastChapter, intro, coverUrl, tocUrl,
      fetchedAt: nowIso(),
    };
  } catch (error) {
    throw stageError(error, source, stage);
  }
}

function isTruthyFlag(value) {
  const t = TEXT(value).trim().toLowerCase();
  return ['true', '1', 'yes', 'y', '是', 'vip', '付费', '订阅', '锁定', 'lock'].includes(t);
}

function uniqueUrls(value, base) {
  const out = [];
  const seen = new Set();
  const raw = TEXT(value).trim();
  if (!raw) return out;
  for (const token of raw.split(/[\s,]+/)) {
    const resolved = resolveMaybe(token, base);
    if (resolved && !seen.has(resolved)) { seen.add(resolved); out.push(resolved); }
  }
  return out;
}

export async function getToc(source, store, network, settings, book, { signal, maxPages = 20, browserFetch = null } = {}) {
  const stage = 'toc';
  try {
    if (source.enabled === false) throw new ReadingError(ErrorCode.SOURCE_DISABLED, `书源“${source.sourceName}”已禁用`);
    ensureSourceTrusted(source);
    const rule = source.rules?.toc || {};
    if (!TEXT(rule.chapterList).trim()) throw new ReadingError(ErrorCode.NO_TOC, '书源缺少目录列表规则（ruleToc.chapterList）');
    if (!TEXT(rule.chapterName).trim() || !TEXT(rule.chapterUrl).trim()) throw new ReadingError(ErrorCode.NO_TOC, '书源缺少章节名称或地址规则');
    const state = await createSourceState(source, store);
    const ctx = makeOpContext(store, network, settings, { signal, browserFetch });
    const tocBase = [book.bookUrl, isHttpUrl(source.sourceUrl) ? source.sourceUrl : ''];
    const initialSpec = stageRequestSpec(book.tocUrl || book.bookUrl || '', tocBase);
    const initialUrl = initialSpec.url;
    const queue = [initialUrl];
    const visited = new Set();
    const chapters = [];
    const chapterUrlSet = new Set();
    let pages = 0;
    while (queue.length) {
      const tocUrl = queue.shift();
      if (visited.has(tocUrl)) continue;
      if (pages >= maxPages) throw new ReadingError(ErrorCode.PARSE_ERROR, `目录分页超过上限（${maxPages} 页），已停止以避免无限抓取`);
      visited.add(tocUrl);
      pages++;
      const tocSpec = stageRequestSpec(tocUrl, tocBase);
      const response = await requestWithRetry(source, state, ctx, tocSpec, stage);
      const ruleOpts = makeRuleOptions(source, state, ctx, response.url, {}, stage);
      const items = await selectList(response.body, TEXT(rule.chapterList), ruleOpts);
      for (const item of items) {
        const title = await fieldValue(item, rule.chapterName, ruleOpts);
        const rawUrl = await fieldValue(item, rule.chapterUrl, ruleOpts);
        // Audio/video sources (and some single-page sources) expose a single
        // chapter whose list item has no href; the chapter's content lives on
        // the TOC/landing page itself, so use that page as the chapter URL.
        const chapterUrl = resolveMaybe(rawUrl, response.url) || (title ? response.url : '');
        if (!chapterUrl) continue;
        if (chapterUrlSet.has(chapterUrl)) continue;
        if (!title && chapterUrlSet.size > 0) continue;
        chapterUrlSet.add(chapterUrl);
        const isVip = isTruthyFlag(await fieldValueSafe(item, rule.isVip, ruleOpts, ''));
        const isVolume = isTruthyFlag(await fieldValueSafe(item, rule.isVolume, ruleOpts, ''));
        const volume = await fieldValueSafe(item, rule.volume, ruleOpts, '') || (isVolume ? title : '');
        chapters.push({
          index: chapters.length,
          title: title || `第 ${chapters.length + 1} 章`,
          url: chapterUrl,
          volume,
          isVip: isVip || undefined,
          isPay: isTruthyFlag(await fieldValueSafe(item, rule.isPay, ruleOpts, '')) || undefined,
          isVolume: isVolume || undefined,
        });
      }
      if (TEXT(rule.nextTocUrl).trim()) {
        const nextRaw = await evalString(response.body, TEXT(rule.nextTocUrl), ruleOpts);
        for (const nextUrl of uniqueUrls(nextRaw, response.url)) {
          if (!visited.has(nextUrl) && !queue.includes(nextUrl)) queue.push(nextUrl);
        }
      }
    }
    if (!chapters.length) throw new ReadingError(ErrorCode.NO_TOC, '目录页没有解析到任何章节');
    return { tocUrl: initialUrl, pages, chapters, fetchedAt: nowIso() };
  } catch (error) {
    throw stageError(error, source, stage);
  }
}

function sanitizeContentHtml(html, baseUrl, options = {}) {
  const raw = TEXT(html);
  const images = [];
  const media = [];
  const sourceType = Number(options.sourceType || 0) || 0;
  function addMedia(type, value, title = '') {
    const resolved = resolveMaybe(value, baseUrl);
    if (!resolved || !isHttpUrl(resolved) || resolved.length > 8192) return;
    if (media.some((m) => m.url === resolved && m.type === type)) return;
    media.push({ type, url: resolved, ...(title ? { title } : {}) });
  }
  function finalize(paragraphs) {
    // Audio/image/video sources frequently return a bare URL (for example
    // `result = audioUrl` from a JS content rule) or a real media URL in the
    // extracted text. Move such URLs into typed media entries instead of
    // treating them as a paragraph to read.
    if (sourceType !== 1 && sourceType !== 2 && sourceType !== 4) {
      return { paragraphs, images, media, text: paragraphs.join('\n') };
    }
    const kept = [];
    for (const p of paragraphs) {
      const value = TEXT(p).trim();
      const absolute = isHttpUrl(value);
      const relativeCandidate = !absolute && !/\s/.test(value) && (
        /^\/\/[^/\s]+/.test(value)
        || /^(?:\/|\.{1,2}\/)[^\s]+$/.test(value)
        || /^[A-Za-z0-9._~%-]+\.(?:mp3|m4a|aac|wav|ogg|flac|mp4|m4v|webm|mov|mkv|m3u8|jpg|jpeg|png|gif|webp|bmp|avif)(?:[?#][^\s]*)?$/i.test(value)
      );
      const resolved = absolute ? value : (relativeCandidate ? resolveMaybe(value, baseUrl) : '');
      if (value && value.length <= 4096 && resolved && isHttpUrl(resolved)) {
        if (sourceType === 2) {
          if (!images.some((x) => x.url === resolved)) images.push({ url: resolved, alt: '' });
          continue;
        }
        addMedia(sourceType === 1 ? 'audio' : 'video', resolved, '');
        continue;
      }
      kept.push(p);
    }
    return { paragraphs: kept, images, media, text: kept.join('\n') };
  }
  if (!raw.trim()) return { paragraphs: [], images, media, text: '' };
  let $;
  try {
    $ = load(raw, { decodeEntities: true });
  } catch {
    const plain = cleanText(raw, { keepNewlines: true });
    return finalize(plain ? plain.split(/\n+/).map((p) => p.trim()).filter(Boolean) : []);
  }
  $('script, style, noscript, iframe, frame, form, input, button, select, textarea, object, embed, svg, canvas, link, meta, base').remove();
  $('img').each((_i, node) => {
    const $img = $(node);
    const src = $img.attr('data-src') || $img.attr('data-original') || $img.attr('src') || $img.attr('data-url') || '';
    let resolved = '';
    const value = TEXT(src).trim();
    if (/^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(value) && value.length <= 300000) resolved = value.replace(/\s+/g, '');
    else resolved = resolveMaybe(value, baseUrl);
    if (resolved) images.push({ url: resolved, alt: cleanText($img.attr('alt') || '') });
    $img.remove();
  });
  $('audio, video').each((_i, node) => {
    const $el = $(node);
    const kind = String(node.tagName || '').toLowerCase() === 'audio' ? 'audio' : 'video';
    const title = cleanText($el.attr('title') || '');
    const src = $el.attr('src') || $el.attr('data-src') || $el.attr('data-url') || '';
    if (src) addMedia(kind, src, title);
    $el.find('source').each((_j, child) => {
      const $source = $(child);
      const mime = TEXT($source.attr('type') || '').toLowerCase();
      const childKind = mime.startsWith('audio/') ? 'audio' : (mime.startsWith('video/') ? 'video' : kind);
      const childSrc = $source.attr('src') || $source.attr('data-src') || $source.attr('data-url') || '';
      if (childSrc) addMedia(childKind, childSrc, title);
    });
    $el.remove();
  });
  $('source').each((_i, node) => {
    const $source = $(node);
    const mime = TEXT($source.attr('type') || '').toLowerCase();
    const src = $source.attr('src') || $source.attr('data-src') || $source.attr('data-url') || '';
    if (!src) return;
    const kind = mime.startsWith('audio/') ? 'audio' : 'video';
    addMedia(kind, src, '');
  });
  $('source').remove();
  for (const el of $('*').toArray()) {
    for (const attr of Object.keys(el.attribs || {})) {
      if (/^on/i.test(attr) || attr.toLowerCase() === 'style' || attr.toLowerCase() === 'srcdoc') $(el).removeAttr(attr);
    }
  }
  $('br').replaceWith('\n');
  $('p, div, section, article, h1, h2, h3, h4, h5, h6, li, blockquote, pre, tr').each((_i, node) => {
    $(node).append('\n');
  });
  const plain = $('body').length ? $('body').text() : $.root().text();
  const normalized = plain.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/[\u200B-\u200D\uFEFF]/g, '');
  const paragraphs = [];
  for (const line of normalized.split('\n')) {
    const trimmed = cleanText(line);
    if (!trimmed) continue;
    if (paragraphs.length && paragraphs[paragraphs.length - 1] === trimmed) continue;
    paragraphs.push(trimmed);
  }
  // If markup had no block boundaries and produced one very long line, keep it as one paragraph.
  return finalize(paragraphs);
}

// A number of video sources (including sources declared as text sources)
// render the player from a `player_aaaa = {...}` config or embed the stream in
// page scripts instead of exposing it through a content rule.  Extract only
// obvious video URLs here; callers use this when their rule produced no media.
function extractPageVideoUrls(html, baseUrl) {
  const raw = TEXT(html);
  const found = [];
  function add(value) {
    let candidate = TEXT(value).trim();
    if (!candidate) return;
    if (candidate.indexOf('\\') >= 0) {
      try { candidate = JSON.parse(`"${candidate.replace(/"/g, '\\"')}"`); }
      catch { candidate = candidate.replace(/\\\//g, '/'); }
    }
    const resolved = resolveMaybe(candidate, baseUrl);
    if (!resolved || !isHttpUrl(resolved)) return;
    if (!/\.(?:m3u8|mp4|webm|mov)(?:[?#]|$)/i.test(resolved)) return;
    if (!found.includes(resolved)) found.push(resolved);
  }
  const configMatch = raw.match(/player_aaaa\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/i);
  if (configMatch) {
    try {
      const config = JSON.parse(configMatch[1]);
      for (const key of ['url', 'url_next']) if (config && config[key]) add(config[key]);
    } catch { /* fall back to scanning the page source below */ }
  }
  const mediaPattern = /(?:https?:)?(?:\\\/\\\/|\/\/)[^"'\s<>]+?\.(?:m3u8|mp4|webm|mov)(?:\?[^"'\s<>]*)?/gi;
  for (const match of raw.matchAll(mediaPattern)) {
    if (found.length >= 12) break;
    add(match[0]);
  }
  return found;
}

const LOGIN_PATTERNS = [
  /请先?登录(?:后|才能|再)?(?:阅读|查看|继续)/, /登录后(?:阅读|可见|查看|继续)/, /您?(?:尚未|未)登录/, /请登录(?:后|以)/,
  /登录(?:成功)?后(?:才能|即可|继续)/, /sign\s*in\s+to\s+(?:continue|read)/i,
];
const PAY_PATTERNS = [
  /(?:请|需要)(?:购买|订阅|付费|解锁)(?:本章|后|才能)/, /本章(?:节)?(?:为|是)?(?:付费|VIP|VIP章节|VIP付费|订阅)/i,
  /(?:余额|书币|点券)不足/, /购买本章/, /订阅(?:本章|后阅读)/, /paywall|subscribe\s+to\s+(?:continue|read)/i,
];
const CAPTCHA_PATTERN = /captcha|验证码|人机验证|安全验证|cloudflare|just a moment|challenge-platform/i;

function detectAccessGate(body, response, chapter, extractedText) {
  const short = cleanText(extractedText).length < 160;
  const titleMatch = String(body || '').match(/<title[^>]*>([\s\S]{0,300}?)<\/title>/i);
  const title = cleanText(titleMatch?.[1] || '');
  const snippet = cleanText(body).slice(0, 6000);
  const text = `${title}\n${snippet}`;
  if (response?.status === 401) return new ReadingError(ErrorCode.LOGIN_REQUIRED, '章节要求登录（HTTP 401）');
  if (response?.status === 402) return new ReadingError(ErrorCode.NOT_ENTITLED, '章节要求购买或订阅（HTTP 402）');
  if (LOGIN_PATTERNS.some((re) => re.test(text)) && short) return new ReadingError(ErrorCode.LOGIN_REQUIRED, '章节需要登录后才能读取，请在书源会话中手动登录后重试');
  if (PAY_PATTERNS.some((re) => re.test(text)) && short) return new ReadingError(ErrorCode.NOT_ENTITLED, '章节为付费/订阅内容，当前会话没有阅读权限');
  if (CAPTCHA_PATTERN.test(text) && short) return new ReadingError(ErrorCode.LOCKED_CHAPTER, '页面似乎要求人机验证，请在内嵌浏览器中手动完成后再试');
  if (chapter?.isVip && short) return new ReadingError(ErrorCode.LOCKED_CHAPTER, '目录标记本章为 VIP/付费，当前只得到很少内容，已停止（不尝试绕过）');
  return null;
}

function applyContentReplacements(html, rule) {
  let out = TEXT(html);
  const spec = TEXT(rule.replaceRegex).trim();
  if (spec) {
    try {
      const parts = spec.split('##');
      let regex;
      if (spec.startsWith('##')) {
        regex = { pattern: parts[1] ?? '', replacement: parts[2] ?? '', replaceFirst: spec.endsWith('##') && parts.length > 3 };
      } else if (parts.length >= 3) {
        regex = { pattern: parts[1] ?? '', replacement: parts[2] ?? '', replaceFirst: spec.endsWith('##') && parts.length > 3 };
      } else if (parts.length === 2) {
        regex = { pattern: parts[0], replacement: parts[1], replaceFirst: false };
      }
      if (regex) out = ruleInternals.applyRegex(out, regex, regex.replaceFirst);
    } catch { /* invalid cleaning regex is ignored; content still shown */ }
  }
  return out;
}

export async function getChapterContent(source, store, network, settings, { book, chapter }, { signal, maxPages = 20, maxChars = 500000, browserFetch = null } = {}) {
  const stage = 'content';
  try {
    if (source.enabled === false) throw new ReadingError(ErrorCode.SOURCE_DISABLED, `书源“${source.sourceName}”已禁用`);
    ensureSourceTrusted(source);
    const rule = source.rules?.content || {};
    const contentRule = TEXT(rule.content || rule.__raw).trim();
    const webJsRule = TEXT(rule.webJs).trim();
    const hostWebJs = isHostWebJs(webJsRule);
    if (!contentRule) {
      if (webJsRule) throw new ReadingError(ErrorCode.BROWSER_NEEDED, '该书源正文依赖 WebView 脚本（ruleContent.webJs），需要内嵌浏览器会话');
      throw new ReadingError(ErrorCode.RULE_MISSING, '书源缺少正文规则（ruleContent.content）');
    }
    const contentBase = [book.bookUrl, isHttpUrl(source.sourceUrl) ? source.sourceUrl : ''];
    const initialSpec = stageRequestSpec(chapter.url || '', contentBase);
    const initialUrl = initialSpec.url;
    // Declarative ruleContent.webJs is executed in the source's embedded
    // browser.  Host transforms (@js:/<js>/js:) keep running in QuickJS below.
    const state = await createSourceState(source, store);
    const ctx = makeOpContext(store, network, settings, { signal, browserFetch });
    const contentEnv = {
      book: {
        bookId: book.bookId || '', name: book.name || '', author: book.author || '',
        bookUrl: book.bookUrl || '', coverUrl: book.coverUrl || '', intro: book.intro || '',
      },
      title: chapter.title || '',
    };
    const queue = [initialUrl];
    const visited = new Set();
    const paragraphs = [];
    const images = [];
    const media = [];
    let pages = 0;
    let totalChars = 0;
    while (queue.length) {
      const pageUrl = queue.shift();
      if (visited.has(pageUrl)) continue;
      if (pages >= maxPages) throw new ReadingError(ErrorCode.PARSE_ERROR, `正文分页超过上限（${maxPages} 页），已停止以避免无限抓取`);
      visited.add(pageUrl);
      pages++;
      const pageSpec = stageRequestSpec(pageUrl, contentBase);
      if (hasDeclarativeWebJs(webJsRule)) {
        pageSpec.webView = true;
        pageSpec.webJs = TEXT(webJsRule);
        pageSpec.webViewDelayTime = Math.max(0, Math.min(Number(rule.webViewDelayTime) || 0, 5000));
      }
      const response = await requestWithRetry(source, state, ctx, pageSpec, stage);
      const ruleOpts = makeRuleOptions(source, state, ctx, response.url, contentEnv, stage);
      let pageBody = response.body;
      if (webJsRule && hostWebJs) {
        // Host-side JS transform is allowed only for explicit @js:/<js>/js: webJs values.
        const code = webJsRule.replace(/^@?js:/i, '').replace(/^<js>/i, '').replace(/<\/js>\s*$/i, '');
        const transformed = await writeSourceScript(source, state, ctx, code, {
          input: pageBody, env: contentEnv, baseUrl: response.url, stage,
        });
        if (typeof transformed === 'string' && transformed.trim()) pageBody = transformed;
      }
      let extracted = TEXT(await evalString(pageBody, contentRule, ruleOpts));
      if (TEXT(rule.subContent).trim()) {
        const sub = TEXT(await evalString(pageBody, TEXT(rule.subContent), ruleOpts)).trim();
        if (sub) extracted = `${extracted}\n${sub}`;
      }
      extracted = applyContentReplacements(extracted, rule);
      const sanitized = sanitizeContentHtml(extracted, response.url, { sourceType: source.sourceType });
      if (!sanitized.media.length && (Number(source.sourceType) === 4 || /player_aaaa\s*=/.test(pageBody) || /<video\b/i.test(pageBody))) {
        for (const videoUrl of extractPageVideoUrls(pageBody, response.url)) {
          if (!sanitized.media.some((item) => item.url === videoUrl && item.type === 'video')) {
            sanitized.media.push({ type: 'video', url: videoUrl, ...(chapter.title ? { title: chapter.title } : {}) });
          }
        }
        if (sanitized.media.length && sanitized.paragraphs.length === 1 && /^请刷新/.test(sanitized.paragraphs[0])) sanitized.paragraphs = [];
        if (sanitized.media.length && sanitized.paragraphs.length === 1 && /^其实\.\.\./.test(sanitized.paragraphs[0])) sanitized.paragraphs = [];
        sanitized.text = sanitized.paragraphs.join('\n');
      }
      const hasMedia = sanitized.media.length > 0;
      if (!sanitized.text && !sanitized.images.length && !hasMedia) {
        const gate = detectAccessGate(pageBody, response, chapter, sanitized.text);
        if (gate) throw gate;
        if (pages === 1) throw new ReadingError(ErrorCode.EMPTY_CONTENT, '正文规则没有提取到内容（可能页面改版、规则不匹配或需要登录）');
      } else if (!hasMedia) {
        const gate = detectAccessGate(pageBody, response, chapter, sanitized.text);
        if (gate) throw gate;
      }
      for (const p of sanitized.paragraphs) {
        if (paragraphs.length && paragraphs[paragraphs.length - 1] === p) continue;
        if (totalChars + p.length > maxChars) {
          paragraphs.push('（正文超过大小上限，已截断）');
          break;
        }
        paragraphs.push(p);
        totalChars += p.length;
      }
      for (const img of sanitized.images) {
        if (!images.some((x) => x.url === img.url)) images.push(img);
      }
      for (const item of sanitized.media) {
        if (!media.some((x) => x.url === item.url && x.type === item.type)) media.push(item);
      }
      if (TEXT(rule.nextContentUrl).trim()) {
        const nextRaw = await evalString(pageBody, TEXT(rule.nextContentUrl), ruleOpts);
        for (const nextUrl of uniqueUrls(nextRaw, response.url)) {
          if (!visited.has(nextUrl) && !queue.includes(nextUrl)) queue.push(nextUrl);
        }
      }
      if (totalChars >= maxChars) break;
    }
    if (!paragraphs.length && !images.length && !media.length) throw new ReadingError(ErrorCode.EMPTY_CONTENT, '章节没有可展示或播放的内容');
    const text = paragraphs.join('\n');
    return {
      sourceId: source.id, bookId: book.bookId, chapterIndex: chapter.index,
      title: chapter.title || '', paragraphs, images, media, text,
      charCount: text.length, truncated: totalChars >= maxChars, pages,
      fetchedAt: nowIso(),
    };
  } catch (error) {
    throw stageError(error, source, stage);
  }
}

// Helpers exposed for the service/tests that don't need the full pipeline.
export { makeOpContext, makeRuleOptions, analyzeCapabilities, sanitizeContentHtml };
