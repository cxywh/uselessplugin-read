import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ReadingStore } from '../lib/store.js';
import { HttpFetcher } from '../lib/net.js';
import {
  normalizeSource, describeSource, searchSource, getBookInfo, getToc, getChapterContent, sanitizeContentHtml,
} from '../lib/legado/source.js';
import { runLegadoJs } from '../lib/legado/runtime.js';
import { listenSafe } from './safe-listen.mjs';
import { desFallback } from '../lib/legado/des-fallback.js';
import { evalString } from '../lib/legado/rules.js';
import { decodeBookRef } from '../lib/util.js';

let server;
let base;
let store;
let network;
let tmp;

function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
}

test.before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (html, type = 'text/html; charset=utf-8') => { res.writeHead(200, { 'content-type': type }); res.end(html); };
    if (url.pathname === '/search') {
      return send(page('搜索', `<ul class="result"><li class="book"><h3><a href="/book/1">星海测试</a></h3><span class="author">测试作者</span><img class="cover" src="/img/1.jpg"><span class="kind">玄幻</span><p class="intro">简介一</p></li></ul>`));
    }
    if (url.pathname === '/search-js') {
      return send(page('搜索JS', `<div class="item"><a class="name" href="/book/1">星海测试</a><i class="author">测试作者</i></div>`), 'application/json');
    }
    if (url.pathname === '/json-search') {
      return send(JSON.stringify({
        data: { books: [{ id: '1', title: 'JSON 结果', author: '接口作者', kind: '都市', intro: 'JSON 搜索简介' }] },
      }), 'application/json; charset=utf-8');
    }
    if (url.pathname === '/cache-file.txt') {
      return send('缓存文件正文内容', 'text/plain; charset=utf-8');
    }
    if (url.pathname === '/echo-headers') {
      return send(JSON.stringify(req.headers), 'application/json; charset=utf-8');
    }
    if (url.pathname === '/echo-body') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => send(`${req.method}:${Buffer.concat(chunks).toString('utf8')}`, 'text/plain; charset=utf-8'));
      return;
    }
    if (url.pathname === '/audio-song') {
      return send(page('歌曲', '<h1 class="track-title">屋顶</h1><div class="tit">屋顶</div>'));
    }
    if (url.pathname === '/video-play') {
      const config = JSON.stringify({
        url: 'https://cdn.example.com/video/movie.m3u8',
        url_next: 'https://cdn.example.com/video/movie2.m3u8',
      }).replace(/\//g, '\\/');
      return send(page('视频', `<script>var player_aaaa = ${config};</script>`));
    }
    if (url.pathname === '/zip-data') {
      const compressed = zlib.deflateRawSync(Buffer.from('解压成功：七猫正文', 'utf8'));
      return send(compressed.toString('base64'), 'text/plain; charset=utf-8');
    }
    if (url.pathname === '/book/1') {
      return send(page('星海测试', `<div id="info"><a class="toc" href="/toc/1?page=1">目录</a><img class="cover" src="/cover/1.png"><p id="intro">一本测试书</p><p id="last">第二章 风暴</p></div>`));
    }
    if (url.pathname === '/toc/1') {
      const p = url.searchParams.get('page');
      if (p === '1') {
        return send(page('目录1', `<ul id="toc"><li class="chapter"><a href="/chapter/1">第一章 启程</a></li><li class="chapter"><a href="/chapter/2">第二章 风暴</a></li></ul><a class="next" href="/toc/1?page=2">下一页</a>`));
      }
      return send(page('目录2', `<ul id="toc"><li class="chapter"><a href="/chapter/3">第三章 归来</a></li></ul>`));
    }
    if (url.pathname === '/chapter/1') {
      return send(page('第一章', `<div id="content"><p>正文开始。</p><p>这里有广告内容，不要显示。</p><script>alert(1)</script><p>第一段。</p><p>第二段。</p><a class="next" href="/chapter/2">下一章</a></div><div id="after">补充说明。</div>`));
    }
    if (url.pathname === '/chapter/2') {
      return send(page('第二章', `<div id="content"><p>风暴章节正文，足够长，不是登录页。</p></div>`));
    }
    if (url.pathname === '/chapter/3') {
      return send(page('第三章', `<div id="content"><p>请输入以下验证码以继续访问，此页面仅用于测试访问限制。</p></div>`));
    }
    res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page('404', 'not found'));
  });
  await listenSafe(server);
  base = `http://127.0.0.1:${server.address().port}`;
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'reading-test-'));
  store = await new ReadingStore(tmp).init();
  network = new HttpFetcher({ allowPrivateHosts: true, requestTimeoutMs: 5000, maxConcurrentRequests: 4 });
});

test.after(async () => {
  network?.close();
  await new Promise((resolve) => server?.close(resolve));
  await fs.rm(tmp, { recursive: true, force: true });
});

function rawSource(extra = {}) {
  return {
    bookSourceName: '本地测试源',
    bookSourceUrl: `${base}/`,
    bookSourceGroup: '测试',
    enabled: true,
    searchUrl: '/search?q={{key}}&p={{page}}',
    ruleSearch: {
      bookList: 'li.book',
      name: 'h3@text',
      author: 'span.author@text',
      bookUrl: 'a@href',
      coverUrl: 'img@src',
      kind: 'span.kind@text',
      intro: 'p.intro@text',
    },
    ruleBookInfo: {
      tocUrl: 'a.toc@href',
      intro: '#intro@text',
      coverUrl: 'img.cover@src',
      lastChapter: '#last@text',
    },
    ruleToc: {
      chapterList: 'ul#toc li.chapter',
      chapterName: 'a@text',
      chapterUrl: 'a@href',
      nextTocUrl: 'a.next@href',
    },
    ruleContent: {
      content: '#content@html',
      subContent: '#after@html',
      nextContentUrl: 'a.next@href',
      replaceRegex: '##这里有广告内容，不要显示。##',
    },
    ...extra,
  };
}

test('QuickJS sandbox exposes Legado helpers and reaches async host HTTP', async () => {
  const result = await runLegadoJs({
    code: `
      var r = java.ajax('${base}/search-js');
      result = 'ok:' + r.length;
    `,
    input: '', env: {}, baseUrl: base, network, store, source: { id: 'test', name: 'test' }, settings: { requestTimeoutMs: 5000 },
  });
  assert.match(result.value, /^ok:\d+$/);
  const top = await runLegadoJs({ code: `result = await Promise.resolve(8);`, input: '', env: {} });
  assert.equal(top.value, 8);
  const blocked = await runLegadoJs({ code: `result = String(typeof process) + ':' + String(typeof require) + ':' + String(typeof fetch);`, input: '', env: {} });
  // `fetch` is a deliberately provided synchronous helper; Node APIs stay unreachable.
  assert.equal(blocked.value, 'undefined:undefined:function');
  const awaited = await runLegadoJs({
    code: `var r = await java.ajax('${base}/search-js'); result = 'await:' + r.length;`,
    input: '', env: {}, baseUrl: base, network,
  });
  assert.match(awaited.value, /^await:\d+$/);
});

test('QuickJS compatibility helpers cover common source script APIs', async () => {
  const code = [
    "java.put('k', 'v1');",
    'var out = {};',
    "out.putGet = java.get('k');",
    "out.fallback = java.get('missing', 'fallback');",
    "source.put('sk', 'sv');",
    "out.sourceGet = source.get('sk');",
    'out.key = source.getKey();',
    'out.keyProp = source.key;',
    'out.name = source.bookSourceName;',
    'out.comment = source.bookSourceComment;',
    'out.localTime = java.timeFormat(0);',
    'out.utc = java.timeFormatUTC(0);',
    "out.uri = java.encodeURI('a b&c');",
    "out.json = java.getString('$.x', '{\"x\":\"y\"}');",
    "out.list = java.getStringList('@@.list@li@a@text', '<ul class=\"list\"><li><a>A</a></li><li><a>B</a></li></ul>');",
    "java.setContent('<div class=\"n\"><a href=\"/x\">书名</a></div>');",
    "out.contentText = java.getString('@@@a@text');",
    "out.contentHref = java.getString('@@@a@href');",
    "var els = java.getElements('.item', '<div class=\"item\" data-id=\"3\"><a>Y</a></div><div class=\"item\" data-id=\"4\"><a>Z</a></div>');",
    'out.elsLength = els.length;',
    "out.attr = els[0].attr('data-id');",
    'out.elText = els[0].text();',
    "out.elSelect = els[0].select('a').text();",
    'out.elArray = els.toArray().length;',
    "out.elLast = els.last().attr('data-id');",
    'out.elEq = els.eq(1).text();',
    "java.toast('hello'); java.longToast('world'); java.openUrl('https://example.invalid/');",
    'result = out;',
  ].join('\n');
  const result = await runLegadoJs({
    code,
    input: '',
    env: {},
    baseUrl: 'http://localhost/',
    network,
    store,
    source: {
      id: 'test', name: '测试源', url: 'https://example.com/source', group: '测试组', type: 0, comment: '备注说明',
    },
    settings: { requestTimeoutMs: 5000 },
  });
  const out = result.value;
  assert.equal(out.putGet, 'v1');
  assert.equal(out.fallback, 'fallback');
  assert.equal(out.sourceGet, 'sv');
  assert.equal(out.key, 'https://example.com/source');
  assert.equal(out.keyProp, 'https://example.com/source');
  assert.equal(out.name, '测试源');
  assert.equal(out.comment, '备注说明');
  assert.match(out.localTime, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(out.utc, '1970-01-01 00:00:00');
  assert.equal(out.uri, 'a%20b%26c');
  assert.equal(out.json, 'y');
  assert.deepEqual(out.list, ['A', 'B']);
  assert.equal(out.contentText, '书名');
  assert.equal(out.contentHref, '/x');
  assert.equal(out.elsLength, 2);
  assert.equal(out.attr, '3');
  assert.equal(out.elText, 'Y');
  assert.equal(out.elSelect, 'Y');
  assert.equal(out.elArray, 2);
  assert.equal(out.elLast, '4');
  assert.equal(out.elEq, 'Z');
});

test('QuickJS compatibility layer covers login, crypto, URL, Packages and Chinese conversion helpers', async () => {
  const code = [
    'var out = {};',
    "out.md5 = java.digestHex('abc');",
    "out.hmac = java.HMacHex('data', 'HmacSHA256', 'key');",
    "var sym = java.createSymmetricCrypto('AES/CBC/PKCS5Padding', '0123456789abcdef', '1234567890abcdef');",
    "var encrypted = sym.encryptBase64('hello-世界');",
    'out.sym = sym.decryptStr(encrypted);',
    "out.legacyAes = java.aesDecodeToString(encrypted, '0123456789abcdef', 'AES/CBC/PKCS5Padding', '1234567890abcdef');",
    "var key = new Packages.javax.crypto.spec.SecretKeySpec('0123456789abcdef', 'AES');",
    "var iv = new Packages.javax.crypto.spec.IvParameterSpec('1234567890abcdef');",
    "var cipher = Packages.javax.crypto.Cipher.getInstance('AES/CBC/PKCS5Padding');",
    "cipher.init(1, key, iv);",
    "var cipherBytes = cipher.doFinal('java-cipher');",
    "var decipher = Packages.javax.crypto.Cipher.getInstance('AES/CBC/PKCS5Padding');",
    'decipher.init(2, key, iv);',
    "out.javaCipher = String(new Packages.java.lang.String(decipher.doFinal(cipherBytes), 'UTF-8'));",
    "out.javaString = String(new Packages.java.lang.String(java.base64DecodeToByteArray(java.base64Encode('hello')), 'UTF-8'));",
    'out.javaBase64 = Packages.java.util.Base64.getEncoder().encodeToString([104, 105]);',
    "out.url = java.toURL('https://example.com/a?x=1&x=2').searchParams.get('x');",
    "out.urlOrigin = java.toURL('/path', 'https://example.com:8443/a').origin;",
    "out.num = java.toNumChapter('第一百二十三章');",
    "out.t2s = java.t2s('漢字測試');",
    "out.s2t = java.s2t('汉字测试');",
    'out.device = java.androidId();',
    'out.uuid = java.randomUUID();',
    'out.javaUuid = String(Packages.java.util.UUID.randomUUID());',
    "out.hutool = Packages.cn.hutool.crypto.digest.DigestUtil.md5Hex('abc');",
    `out.cacheFile = java.cacheFile('${base}/cache-file.txt', 60);`,
    'out.reUiView = java.reUiView(false);',
    `out.getResponseStatus = java.getResponse('${base}/search-js').code();`,
    'out.lastBody = String(java.getResponse().body()).slice(0, 15);',
    "var zd = Packages.java.util.Base64.getDecoder().decode(java.ajax('" + base + "/zip-data'));",
    'var inf = new Packages.java.util.zip.Inflater(true);',
    'inf.setInput(zd, 0, zd.length);',
    'var zout = Packages.java.util.Arrays.copyOf(zd, 4096);',
    'var zn = inf.inflate(zout);',
    'inf.end();',
    "out.zipText = String(new Packages.java.lang.String(zout, 0, zn, 'UTF-8'));",
    'var ztrim = Packages.java.util.Arrays.copyOf(zout, zn);',
    "out.zipText2 = String(new Packages.java.lang.String(ztrim, 'UTF-8'));",
    'var baos = new Packages.java.io.ByteArrayOutputStream(); baos.write([104, 105]); out.baos = String(baos);',
    "out.empty = String(Packages.android.text.TextUtils.isEmpty(''));",
    `out.http = String(java.get('${base}/search-js').body()).slice(0, 15);`,
    "source.putLoginHeader(JSON.stringify({ Cookie: 'sid=abc', 'User-Agent': 'login-ua' }));",
    "out.loginHeader = source.getLoginHeaderMap().get('Cookie');",
    "out.headerMap = source.getHeaderMap().get('User-Agent');",
    "var info = source.getLoginInfoMap(); info.put('账号', 'user-1'); info.saveNow();",
    "out.loginInfo = source.getLoginInfoMap().get('账号');",
    "out.loginKeys = source.getLoginInfoMap().keySet().join(',');",
    "source.setVariable('{\"a\":1}');",
    'out.sourceVariable = source.getVariable();',
    "cache.putMemory('mem', 'v'); out.memory = cache.getFromMemory('mem');",
    'out.loginCookieCount = java.getCookie("https://example.com/source").split(";").length;',
    'result = out;',
  ].join('\n');
  const result = await runLegadoJs({
    code,
    input: '',
    env: {},
    baseUrl: base,
    network,
    source: {
      id: 'compat', name: '兼容测试', url: 'https://example.com/source', header: '{"User-Agent":"base-ua"}',
      loginUi: '[{"name":"账号","type":"text","default":"guest"}]',
    },
    sourceId: 'compat',
    settings: { requestTimeoutMs: 5000 },
    timeoutMs: 15000,
  });
  const out = result.value;
  assert.equal(out.md5, '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(out.hmac, '5031fe3d989c6d1537a013fa6e739da23463fdaec3b70137d828e36ace221bd0');
  assert.equal(out.sym, 'hello-世界');
  assert.equal(out.legacyAes, 'hello-世界');
  assert.equal(out.javaCipher, 'java-cipher');
  assert.equal(out.javaString, 'hello');
  assert.equal(out.javaBase64, 'aGk=');
  assert.equal(out.url, '1');
  assert.equal(out.urlOrigin, 'https://example.com:8443');
  assert.equal(out.num, '第123章');
  assert.equal(out.t2s, '汉字测试');
  assert.equal(out.s2t, '漢字測試');
  assert.equal(out.device.length, 16);
  assert.match(out.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.match(out.javaUuid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(out.hutool, '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(out.cacheFile, '缓存文件正文内容');
  assert.equal(out.reUiView, null);
  assert.equal(out.getResponseStatus, 200);
  assert.equal(out.lastBody, '<!doctype html>');
  assert.equal(out.zipText, '解压成功：七猫正文');
  assert.equal(out.zipText2, '解压成功：七猫正文');
  assert.equal(out.baos, 'hi');
  assert.equal(out.empty, 'true');
  assert.equal(out.http.length, 15);
  assert.equal(out.loginHeader, 'sid=abc');
  assert.equal(out.headerMap, 'login-ua');
  assert.equal(out.loginInfo, 'user-1');
  assert.equal(out.loginKeys, '账号');
  assert.equal(out.sourceVariable, '{"a":1}');
  assert.equal(out.memory, 'v');
  assert.equal(out.loginCookieCount, 1);
});

test('QuickJS compatibility layer exposes reader host helpers, webkit cookies and store memory', async () => {
  const code = [
    'var out = {};',
    "out.hostB64 = host.base64Decode(host.base64Encode('番茄'));",
    'out.theme = host.getThemeConfig();',
    "host.open('login', 'http', null);",
    'host.reLoginView(false); host.refreshContent(); host.refreshExplore();',
    "host.showBrowser('/x', '<p>x</p>', '', null);",
    'out.lockRan = 0; host.lock("k", function() { out.lockRan = 1; }, 1000);',
    "out.headerUA = host.getHeaderMap().get('User-Agent');",
    "host.headerMap.put('X-Host-Test', 'host-ok');",
    `out.echo = JSON.parse(java.get('${base}/echo-headers').body())['x-host-test'];`,
    `out.inline = JSON.parse(host.connect('${base}/echo-headers,' + JSON.stringify({ method: 'GET', headers: { 'X-Inline-Test': 'inline-ok' } })).body())['x-inline-test'];`,
    "store.putMemory('m', 'v1'); out.mem = store.getFromMemory('m'); store.deleteMemory('m'); out.memGone = store.getFromMemory('m') === undefined;",
    "cache.put('ttl-exp', 'gone', 0.05); sleep(120); out.ttlExpired = cache.get('ttl-exp', 'fallback');",
    "cache.put('ttl-keep', 'kept', 10); out.ttlKeep = cache.get('ttl-keep');",
    "cookie.setCookie('https://example.com/', 'sid=xyz');",
    "out.cookieMgr = Packages.android.webkit.CookieManager.getInstance().getCookie('https://example.com/');",
    "out.cookieHas = out.cookieMgr.indexOf('sid=xyz') >= 0;",
    'result = out;',
  ].join('\n');
  const result = await runLegadoJs({
    code,
    input: '',
    env: {},
    baseUrl: base,
    network,
    source: {
      id: 'host-compat', name: '宿主兼容测试', url: 'https://example.com/source',
      header: '{"User-Agent":"base-ua"}',
    },
    sourceId: 'host-compat',
    settings: { requestTimeoutMs: 5000 },
    timeoutMs: 15000,
  });
  const out = result.value;
  assert.equal(out.hostB64, '番茄');
  assert.equal(out.theme, '{}');
  assert.equal(out.lockRan, 1);
  assert.equal(out.headerUA, 'base-ua');
  assert.equal(out.echo, 'host-ok');
  assert.equal(out.inline, 'inline-ok');
  assert.equal(out.mem, 'v1');
  assert.equal(out.memGone, true);
  assert.equal(out.ttlExpired, 'fallback');
  assert.equal(out.ttlKeep, 'kept');
  assert.equal(out.cookieHas, true);
});

test('QuickJS compatibility layer covers Java networking, clearCookie and ruleUrl', async () => {
  const code = [
    'var out = {};',
    'out.ruleUrl = java.ruleUrl;',
    "cookie.setCookie('https://example.com/', 'sid=abc');",
    "out.cookieBefore = java.getCookie('https://example.com/');",
    "java.clearCookie('https://example.com/');",
    "out.cookieAfter = java.getCookie('https://example.com/');",
    'var parsedBase = new Packages.java.net.URL(baseUrl);',
    'out.protocol = parsedBase.getProtocol();',
    'out.port = parsedBase.getPort();',
    'out.defaultPort = parsedBase.getDefaultPort();',
    "var conn = new Packages.java.net.URL(baseUrl + '/echo-headers?x=1').openConnection();",
    "conn.setRequestMethod('GET');",
    'conn.setConnectTimeout(3000); conn.setReadTimeout(3000);',
    "conn.setRequestProperty('X-URL-Test', 'url-ok');",
    'out.connCode = conn.getResponseCode();',
    "var br = new Packages.java.io.BufferedReader(new Packages.java.io.InputStreamReader(conn.getInputStream(), 'UTF-8'));",
    'var line, body = "";',
    'while ((line = br.readLine()) !== null) body += line;',
    'br.close(); conn.disconnect();',
    "out.connEcho = JSON.parse(body)['x-url-test'];",
    "var post = new Packages.java.net.URL(baseUrl + '/echo-body').openConnection();",
    "post.setRequestMethod('POST'); post.setDoOutput(true);",
    'var os = post.getOutputStream();',
    "var bytes = new Packages.java.lang.String('hello-java-net').getBytes('UTF-8');",
    'os.write(bytes, 0, bytes.length); os.flush(); os.close();',
    'out.postCode = post.getResponseCode();',
    "var pbr = new Packages.java.io.BufferedReader(new Packages.java.io.InputStreamReader(post.getInputStream(), 'UTF-8'));",
    'var pline, pbody = "";',
    'while ((pline = pbr.readLine()) !== null) pbody += pline;',
    'pbr.close(); post.disconnect();',
    'out.postBody = pbody;',
    'var sock = new Packages.java.net.Socket();',
    'sock.connect(new Packages.java.net.InetSocketAddress(parsedBase.getHost(), parsedBase.getPort()), 2000);',
    'out.socketConnected = sock.isConnected();',
    'sock.close();',
    'var imp = new JavaImporter(Packages.java.net, Packages.java.util.concurrent);',
    "with (imp) { out.importedURL = String(new URL(baseUrl + '/echo-headers').getHost()); }",
    'result = out;',
  ].join('\n');
  const result = await runLegadoJs({
    code,
    input: '',
    env: {},
    baseUrl: base,
    network,
    source: { id: 'net-compat', name: '网络兼容测试', url: 'https://example.com/source' },
    sourceId: 'net-compat',
    settings: { requestTimeoutMs: 5000 },
    timeoutMs: 15000,
  });
  const out = result.value;
  assert.equal(out.ruleUrl, base);
  assert.match(out.cookieBefore, /sid=abc/);
  assert.equal(out.cookieAfter, '');
  assert.equal(out.protocol, 'http');
  assert.equal(out.port, Number(new URL(base).port));
  assert.equal(out.defaultPort, 80);
  assert.equal(out.connCode, 200);
  assert.equal(out.connEcho, 'url-ok');
  assert.equal(out.postCode, 200);
  assert.equal(out.postBody, 'POST:hello-java-net');
  assert.equal(out.socketConnected, true);
  assert.equal(out.importedURL, '127.0.0.1');
});

test('QuickJS compatibility layer covers Java crypto, OkHttp, Jsoup and fork packages', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
  const priv = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const code = [
    'var out = {};',
    'var kf = Packages.java.security.KeyFactory.getInstance("RSA");',
    `var privKey = kf.generatePrivate(new Packages.java.security.spec.PKCS8EncodedKeySpec(java.base64DecodeToByteArray(${JSON.stringify(priv)})));`,
    `var pubKey = kf.generatePublic(new Packages.java.security.spec.X509EncodedKeySpec(java.base64DecodeToByteArray(${JSON.stringify(pub)})));`,
    'var signer = Packages.java.security.Signature.getInstance("SHA256withRSA");',
    'signer.initSign(privKey);',
    'signer.update(new Packages.java.lang.String("hello-rsa").getBytes("UTF-8"));',
    'var sig = signer.sign();',
    'var verifier = Packages.java.security.Signature.getInstance("SHA256withRSA");',
    'verifier.initVerify(pubKey); verifier.update("hello-rsa");',
    'out.verifyRsa = verifier.verify(sig);',
    'var mac = Packages.javax.crypto.Mac.getInstance("HmacSHA256");',
    'mac.init(new Packages.javax.crypto.spec.SecretKeySpec("key", "HmacSHA256"));',
    'out.mac = mac.doFinalBase64("data");',
    'var client = new Packages.okhttp3.OkHttpClient();',
    `var req = new Packages.okhttp3.Request.Builder().url(${JSON.stringify(`${base}/echo-headers`)}).header("X-Ok", "ok").build();`,
    'var resp = client.newCall(req).execute();',
    'out.okCode = resp.code;',
    'out.okEcho = JSON.parse(resp.body().string())["x-ok"];',
    'var form = new Packages.okhttp3.FormBody.Builder().add("a", "b").build();',
    `var post = new Packages.okhttp3.Request.Builder().url(${JSON.stringify(`${base}/echo-body`)}).post(form).build();`,
    'out.okPost = client.newCall(post).execute().body().string();',
    'var doc = Packages.org.jsoup.Jsoup.parse("<div class=\\"item\\"><a class=\\"name\\" href=\\"/x\\">星海</a></div>");',
    'var picked = doc.select("div.item a.name");',
    'out.jsoupText = picked.text(); out.jsoupHref = picked.attr("href");',
    'var imp = new JavaImporter(Packages.java.security.spec);',
    'with (imp) { out.impSpec = typeof PKCS8EncodedKeySpec; }',
    'var sr = Packages.io.legado.app.help.http.StrResponse("https://example.com", "fork-body");',
    'out.strResp = sr.code + ":" + sr.string();',
    'var png = [137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,3,0,0,0,2];',
    'var bmp = Packages.android.graphics.BitmapFactory.decodeByteArray(png);',
    'out.bmp = bmp.getWidth() + "x" + bmp.getHeight();',
    'result = out;',
  ].join('\n');
  const result = await runLegadoJs({
    code,
    input: '',
    env: {},
    baseUrl: base,
    network,
    source: { id: 'crypto-compat', name: '高级兼容测试', url: 'https://example.com/source' },
    sourceId: 'crypto-compat',
    settings: { requestTimeoutMs: 5000 },
    timeoutMs: 15000,
  });
  const out = result.value;
  assert.equal(out.verifyRsa, true);
  assert.equal(out.mac, crypto.createHmac('sha256', 'key').update('data').digest('base64'));
  assert.equal(out.okCode, 200);
  assert.equal(out.okEcho, 'ok');
  assert.equal(out.okPost, 'POST:a=b');
  assert.equal(out.jsoupText, '星海');
  assert.equal(out.jsoupHref, '/x');
  assert.equal(out.impSpec, 'function');
  assert.equal(out.strResp, '200:fork-body');
  assert.equal(out.bmp, '3x2');
});

test('normalizeSource analyzes trust and capabilities', () => {
  const source = normalizeSource({ ...rawSource(), searchUrl: '@js:result = "/search?q=" + key;' });
  assert.match(source.id, /^src_[0-9a-f]{16}$/);
  assert.equal(source.capabilities.searchable, true);
  assert.equal(source.capabilities.readable, true);
  const analysis = describeSource(source, {});
  assert.ok(analysis.issues.some((issue) => issue.code === 'SCRIPT_TRUST_REQUIRED'));
  assert.equal(analysis.enabled, true);
  const jsLess = normalizeSource({ ...rawSource(), bookSourceUrl: `${base}/v2`, ruleBookInfo: {} });
  assert.equal(jsLess.scriptTrusted, false);
});

test('capability analysis separates navigation, search-only gaps and genuine incompleteness', () => {
  const audio = normalizeSource(rawSource({
    bookSourceUrl: `${base}/cap-audio`, bookSourceType: 3, ruleToc: {}, ruleContent: {},
  }));
  assert.equal(audio.capabilities.nonText, true);
  assert.equal(audio.capabilities.incomplete, false);
  assert.equal(describeSource(audio, {}).issues.some((issue) => issue.code === 'INCOMPLETE'), false);

  const navigation = normalizeSource(rawSource({
    bookSourceUrl: `${base}/cap-nav`,
    exploreUrl: '[{"title":"分类","url":"/"}]',
    searchUrl: '@js:java.toast("菜单"); result = "";',
    ruleSearch: {}, ruleBookInfo: {}, ruleToc: {}, ruleContent: {},
  }));
  assert.equal(navigation.capabilities.navigationOnly, true);
  assert.equal(navigation.capabilities.incomplete, false);
  assert.equal(describeSource(navigation, {}).issues.some((issue) => issue.code === 'INCOMPLETE'), false);

  const browseOnly = normalizeSource(rawSource({
    bookSourceUrl: `${base}/cap-browse`, searchUrl: '""', ruleSearch: {},
  }));
  assert.equal(browseOnly.capabilities.searchable, false);
  assert.equal(browseOnly.capabilities.readable, true);
  assert.equal(browseOnly.capabilities.incomplete, false);
  assert.equal(browseOnly.capabilities.searchUnavailable, true);
  const browseIssues = describeSource(browseOnly, {}).issues;
  assert.equal(browseIssues.some((issue) => issue.code === 'INCOMPLETE'), false);
  assert.ok(browseIssues.some((issue) => issue.code === 'SEARCH_UNAVAILABLE'));

  const missingContent = normalizeSource(rawSource({
    bookSourceUrl: `${base}/cap-incomplete`, ruleContent: {},
  }));
  assert.equal(missingContent.capabilities.searchable, true);
  assert.equal(missingContent.capabilities.readable, false);
  assert.equal(missingContent.capabilities.incomplete, true);
  assert.deepEqual(missingContent.capabilities.missingReadRules, ['正文 ruleContent.content']);
  assert.ok(describeSource(missingContent, {}).issues.some((issue) => issue.code === 'INCOMPLETE'));

  const supportedApis = normalizeSource(rawSource({
    bookSourceUrl: `${base}/cap-apis`,
    searchUrl: `@js: java.toast('x'); java.openUrl('https://example.invalid'); java.put('k','v'); result = '/search?q=' + java.getString('$.key', '{"key":"x"}') + '&n=' + java.getStringList('@@@a@text', '<a>x</a>').length + '&id=' + java.getElements('a', '<a data-id="1">y</a>')[0].attr('data-id') + '&src=' + source.getKey() + '&name=' + source.bookSourceName + '&c=' + source.bookSourceComment;`,
    ruleSearch: {
      bookList: 'li.book',
      name: '<js>result = source.getKey() + "|" + source.bookSourceComment;</js>',
      author: 'span.author@text', bookUrl: 'a@href',
    },
  }));
  assert.deepEqual(supportedApis.capabilities.missingApis, []);
  assert.deepEqual(supportedApis.capabilities.uiApis, ['java.openUrl', 'java.toast']);
});

test('capability analysis recognizes compatibility APIs and does not double-count Packages classes', () => {
  const source = normalizeSource(rawSource({
    bookSourceUrl: `${base}/cap-compat`,
    header: '{"User-Agent":"UA"}',
    searchUrl: `@js: java.digestHex('a', 'SHA-256'); java.refreshExplore(); java.reUiView(false); java.getResponse(); java.cacheFile('/x.txt', 60); java.toURL('/x'); source.getLoginInfoMap(); source.putLoginHeader('{}'); java.createSymmetricCrypto('AES/CBC/PKCS5Padding', 'k', 'v'); var s = new Packages.java.lang.String('x', 'UTF-8'); var c = Packages.javax.crypto.Cipher.getInstance('AES'); var z = new Packages.java.util.zip.Inflater(true); var x = new Packages.com.example.Thing(); result = '/search?q=' + java.t2s('漢');`,
    ruleSearch: {
      name: "@js: String(Packages.java.util.UUID.randomUUID()); Packages.cn.hutool.crypto.digest.DigestUtil.md5Hex('x'); new Packages.java.io.ByteArrayOutputStream(); Packages.android.text.TextUtils.isEmpty('');",
    },
  }));
  assert.deepEqual(source.capabilities.missingApis, ['Packages.com.example.Thing']);
  assert.ok(source.capabilities.uiApis.includes('java.refreshExplore'));
  assert.ok(source.capabilities.uiApis.includes('java.reUiView'));
  assert.ok(source.capabilities.scriptApis.includes('Packages.java.lang.String'));
  assert.ok(source.capabilities.scriptApis.includes('Packages.javax.crypto.Cipher'));
  assert.ok(source.capabilities.scriptApis.includes('Packages.java.util.zip.Inflater'));
  assert.equal(source.capabilities.scriptApis.includes('java.lang'), false);
});

test('capability analysis recognizes reader host helpers and Android CookieManager', () => {
  const source = normalizeSource(rawSource({
    bookSourceUrl: `${base}/cap-host`,
    searchUrl: `@js: host.base64Decode(host.base64Encode('x')); host.getHeaderMap(); host.headerMap; host.getThemeConfig(); host.lock('k', function(){}); host.open('login'); host.reLoginView(false); host.refreshContent(); host.refreshExplore(); host.searchBook('k','u'); host.showBrowser('/x'); host.toast('m'); host.upLoginData({}); store.getFromMemory('k'); store.putMemory('k','v'); store.deleteMemory('k'); Packages.android.webkit.CookieManager.getInstance().getCookie('https://example.com'); result = '/search?q=x';`,
  }));
  assert.deepEqual(source.capabilities.missingApis, []);
  assert.ok(source.capabilities.scriptApis.includes('Packages.android.webkit.CookieManager'));
  assert.ok(source.capabilities.scriptApis.includes('host.headerMap'));
  assert.ok(source.capabilities.scriptApis.includes('store.putMemory'));
});

test('capability analysis recognizes java.net helpers and ignores a local cache variable', () => {
  const source = normalizeSource(rawSource({
    bookSourceUrl: `${base}/cap-net`,
    searchUrl: "@js: java.clearCookie('https://example.com/'); var ru = java.ruleUrl; var u = new Packages.java.net.URL('https://example.com'); var s = new Packages.java.net.Socket(); var a = new Packages.java.net.InetSocketAddress('example.com', 443); var r = new Packages.java.io.BufferedReader(new Packages.java.io.InputStreamReader(null, 'UTF-8')); var imp = new JavaImporter(Packages.java.net, Packages.java.util.concurrent); var local = {}; var cache = JSON.parse('{}'); cache.dev_id = 'x'; result = '/search?q=' + key;",
  }));
  assert.deepEqual(source.capabilities.missingApis, []);
  assert.ok(source.capabilities.scriptApis.includes('Packages.java.net.URL'));
  assert.ok(source.capabilities.scriptApis.includes('Packages.java.net.Socket'));
  assert.ok(source.capabilities.scriptApis.includes('Packages.java.net.InetSocketAddress'));
  assert.ok(source.capabilities.scriptApis.includes('Packages.java.io.BufferedReader'));
  assert.equal(source.capabilities.scriptApis.includes('cache.dev_id'), false);
});

test('describeSource resolves a browser login URL from a Legado webLogin script', () => {
  const source = normalizeSource(rawSource({
    bookSourceUrl: 'https://fanqienovel.com',
    loginUrl: 'function login() { java.toast("筛选已保存"); }\nfunction webLogin() { java.startBrowserAwait("https://fanqienovel.com/main/writer/login", "登录番茄账号"); }',
  }));
  const detail = describeSource(source, {});
  assert.equal(detail.loginUrl, 'https://fanqienovel.com/main/writer/login');
  assert.match(source.loginUrl, /webLogin/);
  assert.equal(describeSource(normalizeSource(rawSource({ loginUrl: '/login' })), {}).loginUrl, '/login');
});

test('non-text sources are no longer labelled incomplete for lacking text reading rules', () => {
  const audio = normalizeSource(rawSource({
    bookSourceUrl: `${base}/cap-audio-readable`, bookSourceType: 1,
  }));
  const detail = describeSource(audio, {});
  assert.equal(detail.capabilities.nonText, true);
  assert.equal(detail.issues.some((issue) => issue.code === 'NON_TEXT'), false);
});

test('content sanitizer extracts audio, video and bare media URLs without reading them as text', () => {
  const html = '<div><p>试听内容</p><audio controls src="/audio/episode.mp3"></audio><video src="https://cdn.example.com/clip.mp4"></video><img src="/img/cover.jpg"><a href="/download/file.zip">文件下载</a></div>';
  const audio = sanitizeContentHtml(html, 'https://example.com/chapters/1/', { sourceType: 1 });
  assert.equal(audio.media.length, 2);
  assert.deepEqual(audio.media.map((item) => item.type), ['audio', 'video']);
  assert.equal(audio.media[0].url, 'https://example.com/audio/episode.mp3');
  assert.equal(audio.media[1].url, 'https://cdn.example.com/clip.mp4');
  assert.equal(audio.images.length, 1);
  assert.equal(audio.images[0].url, 'https://example.com/img/cover.jpg');
  assert.match(audio.paragraphs.join(''), /试听内容/);

  const bare = sanitizeContentHtml('<p>https://cdn.example.com/podcast/episode.mp3</p>', 'https://example.com/', { sourceType: 1 });
  assert.equal(bare.media.length, 1);
  assert.equal(bare.media[0].type, 'audio');
  assert.equal(bare.media[0].url, 'https://cdn.example.com/podcast/episode.mp3');
  assert.equal(bare.paragraphs.join(''), '');

  const directVideo = sanitizeContentHtml('https://cdn.example.com/video/stream.mp4', 'https://example.com/', { sourceType: 4 });
  assert.equal(directVideo.media.length, 1);
  assert.equal(directVideo.media[0].type, 'video');
  assert.equal(directVideo.media[0].url, 'https://cdn.example.com/video/stream.mp4');
});

test('audio sources keep a chapter when the list item has no href and unwrap bare media URLs', async () => {
  const raw = rawSource({
    bookSourceUrl: `${base}/audio-song`,
    bookSourceType: 1,
    ruleToc: { chapterList: 'class.tit', chapterName: 'text', chapterUrl: 'href' },
    ruleContent: { content: `@js:result = "${base}/media/song.mp3";` },
  });
  const source = normalizeSource(raw);
  const trusted = { ...source, scriptTrusted: true, trustedHash: source.scriptHash, trustedAt: new Date().toISOString() };
  const book = {
    id: 'bk_audio', sourceId: source.id, title: '屋顶', author: '', name: '屋顶',
    bookUrl: `${base}/audio-song`, tocUrl: `${base}/audio-song`,
  };
  const toc = await getToc(trusted, store, network, store.getSettings(), book);
  assert.equal(toc.chapters.length, 1);
  assert.equal(toc.chapters[0].url, `${base}/audio-song`);
  const chapter = await getChapterContent(trusted, store, network, store.getSettings(), { book, chapter: toc.chapters[0] });
  assert.equal(chapter.text, '');
  assert.equal(chapter.media.length, 1);
  assert.equal(chapter.media[0].type, 'audio');
  assert.equal(chapter.media[0].url, `${base}/media/song.mp3`);
});

test('video player configs are extracted and content JS receives book and title', async () => {
  const raw = rawSource({
    bookSourceUrl: `${base}/video-play`,
    bookSourceType: 0,
    ruleContent: { content: '@js:result = "请刷新查看内容 " + book.name + " " + title;' },
  });
  const source = normalizeSource(raw);
  const trusted = { ...source, scriptTrusted: true, trustedHash: source.scriptHash, trustedAt: new Date().toISOString() };
  const book = {
    id: 'bk_video', sourceId: source.id, title: '测试片', author: '', name: '测试片',
    bookUrl: `${base}/video-play`, tocUrl: `${base}/video-play`,
  };
  const chapter = await getChapterContent(trusted, store, network, store.getSettings(), {
    book, chapter: { index: 0, title: 'HD', url: `${base}/video-play` },
  });
  assert.equal(chapter.text, '');
  assert.deepEqual(chapter.media.map((item) => [item.type, item.url]), [
    ['video', 'https://cdn.example.com/video/movie.m3u8'],
    ['video', 'https://cdn.example.com/video/movie2.m3u8'],
  ]);
});

test('escaped Base64 input is decoded before crypto helpers run', async () => {
  const decoded = await runLegadoJs({
    code: String.raw`
      var raw = Packages.java.util.Base64.getDecoder().decode('\\u002b\\/8=');
      var text = Packages.java.util.Base64.getDecoder().decodeToString('YStiL2M=');
      result = raw.join(',') + '|' + text;
    `,
    input: '', env: {}, baseUrl: `${base}/`,
    network: { request: async () => { throw new Error('network disabled'); } },
    source: rawSource(), sourceId: 'src-base64', settings: { requestTimeoutMs: 5000 }, timeoutMs: 5000,
  });
  assert.equal(decoded.value, '251,255|a+b/c');
});

test('login-only browser sources keep plain HTTP for search, detail, toc and content', async () => {
  const source = normalizeSource(rawSource({
    bookSourceUrl: `${base}/login-only`,
    loginUrl: 'function webLogin() { java.startBrowserAwait("https://fanqienovel.com/main/writer/login", "登录"); }',
    searchUrl: '/json-search?q={{key}}',
    ruleSearch: {
      bookList: '$.data.books[*]',
      name: '$.title',
      author: '$.author',
      bookUrl: 'https://example.com/book/{{$.id}}',
      kind: '$.kind',
      intro: '$.intro',
    },
    ruleBookInfo: {
      name: 'h1@text',
      intro: '#intro@text',
      tocUrl: 'a.toc@href',
    },
  }));
  const trusted = { ...source, scriptTrusted: true, trustedHash: source.scriptHash, trustedAt: new Date().toISOString() };
  await store.upsertSource(trusted);
  assert.equal(describeSource(trusted, { browserBridge: { enabled: true } }).capabilities.needsBrowser, true);
  let browserCalls = 0;
  const browserFetch = async () => { browserCalls++; throw new Error('无浏览器请求应使用普通 HTTP'); };
  const found = await searchSource(trusted, store, network, store.getSettings(), '星海', { browserFetch });
  assert.equal(found.books.length, 1);
  assert.equal(found.books[0].name, 'JSON 结果');
  assert.equal(found.books[0].author, '接口作者');
  assert.equal(browserCalls, 0);
  const info = await getBookInfo(trusted, store, network, store.getSettings(), `${base}/book/1`, found.books[0], { browserFetch });
  assert.equal(info.name, 'JSON 结果');
  assert.equal(info.intro, '一本测试书');
  const book = { id: 'bk_json', sourceId: trusted.id, title: info.name, author: info.author, bookUrl: info.bookUrl, tocUrl: info.tocUrl, ...info };
  const toc = await getToc(trusted, store, network, store.getSettings(), book, { browserFetch });
  assert.equal(toc.chapters.length, 3);
  const chapter = await getChapterContent(trusted, store, network, store.getSettings(), { book, chapter: toc.chapters[0] }, { browserFetch });
  assert.match(chapter.text, /正文开始/);
  assert.equal(browserCalls, 0);
});

test('source metadata passes comments and keys to trusted scripts during search', async () => {
  const raw = rawSource({
    bookSourceUrl: `${base}/meta-source`,
    bookSourceComment: '元数据备注',
    ruleSearch: {
      bookList: 'li.book',
      name: '<js>result = source.getKey() + "|" + source.bookSourceComment + "|" + key;</js>',
      author: 'span.author@text', bookUrl: 'a@href',
    },
  });
  const source = normalizeSource(raw);
  const trusted = { ...source, scriptTrusted: true, trustedHash: source.scriptHash, trustedAt: new Date().toISOString() };
  await store.upsertSource(trusted);
  const found = await searchSource(trusted, store, network, store.getSettings(), '星海', {});
  assert.equal(found.books.length, 1);
  assert.equal(found.books[0].name, `${base}/meta-source|元数据备注|星海`);
});

test('search, detail, toc and content pipeline work together', async () => {
  const source = normalizeSource(rawSource());
  await store.upsertSource(source);
  const found = await searchSource(source, store, network, store.getSettings(), '星海', {});
  assert.equal(found.books.length, 1);
  const item = found.books[0];
  assert.equal(item.name, '星海测试');
  assert.equal(item.author, '测试作者');
  assert.equal(item.bookUrl, `${base}/book/1`);
  assert.equal(item.coverUrl, `${base}/img/1.jpg`);
  const { sourceId, bookUrl } = decodeBookRef(item.bookRef);
  assert.equal(sourceId, source.id);
  const info = await getBookInfo(source, store, network, store.getSettings(), bookUrl, found.books[0]);
  assert.equal(info.name, '星海测试');
  assert.equal(info.intro, '一本测试书');
  assert.equal(info.tocUrl, `${base}/toc/1?page=1`);
  const book = { id: 'bk_test', sourceId: source.id, title: info.name, author: info.author, bookUrl, tocUrl: info.tocUrl, ...info };
  const toc = await getToc(source, store, network, store.getSettings(), book);
  assert.equal(toc.chapters.length, 3);
  assert.deepEqual(toc.chapters.map((c) => c.title), ['第一章 启程', '第二章 风暴', '第三章 归来']);
  const chapter = await getChapterContent(source, store, network, store.getSettings(), { book, chapter: toc.chapters[0] });
  assert.match(chapter.text, /正文开始/);
  assert.match(chapter.text, /第一段/);
  assert.match(chapter.text, /补充说明/);
  assert.doesNotMatch(chapter.text, /广告内容/);
  assert.doesNotMatch(chapter.text, /alert/);
  assert.deepEqual(chapter.images, []);
  await assert.rejects(
    getChapterContent(source, store, network, { ...store.getSettings() }, { book, chapter: toc.chapters[2] }),
    (error) => error.code === 'LOCKED_CHAPTER' || error.code === 'LOGIN_REQUIRED' || error.code === 'EMPTY_CONTENT' || error.code === 'NOT_ENTITLED',
  );
});

test('JS searchUrl runs untrusted only in explicit search-only mode; reading still requires trust', async () => {
  const source = normalizeSource(rawSource({
    bookSourceUrl: `${base}/js`,
    searchUrl: '@js:result = "/search-js?q=" + encodeURIComponent(key);',
    ruleSearch: { bookList: 'div.item', name: 'a.name@text', author: 'i.author@text', bookUrl: 'a.name@href' },
  }));
  await store.upsertSource(source);
  await assert.rejects(searchSource(source, store, network, store.getSettings(), '星海', {}), (error) => error.code === 'SCRIPT_TRUST_REQUIRED');
  const searchOnly = await searchSource(source, store, network, store.getSettings(), '星海', { allowUntrustedScript: true });
  assert.equal(searchOnly.books.length, 1);
  assert.equal(searchOnly.books[0].name, '星海测试');
  await assert.rejects(
    getBookInfo(source, store, network, store.getSettings(), searchOnly.books[0].bookUrl, searchOnly.books[0]),
    (error) => error.code === 'SCRIPT_TRUST_REQUIRED',
  );
  const trusted = { ...source, scriptTrusted: true, trustedHash: source.scriptHash, trustedAt: new Date().toISOString() };
  await store.upsertSource(trusted);
  const found = await searchSource(trusted, store, network, store.getSettings(), '星海', {});
  assert.equal(found.books.length, 1);
  assert.equal(found.books[0].name, '星海测试');
  const info = await getBookInfo(trusted, store, network, store.getSettings(), found.books[0].bookUrl, found.books[0]);
  assert.equal(info.name, '星海测试');
});

test('fetch guard blocks loopback when private hosts are not allowed', async () => {
  const guarded = new HttpFetcher({ allowPrivateHosts: false, requestTimeoutMs: 3000 });
  try {
    await assert.rejects(guarded.request(`${base}/search`), (error) => error.code === 'BLOCKED_ADDRESS');
  } finally {
    await guarded.close();
  }
});

test('QuickJS keeps completion values and helper this bindings at top level', async () => {
  const nested = await runLegadoJs({
    code: `
      function helper(x) { return x + 1; }
      function useHost() { var hostBindings = this; return hostBindings.java.md5Encode('x'); }
      helper(2) + '|' + useHost();
    `,
    input: '', env: {}, baseUrl: base, network,
  });
  const md5 = crypto.createHash('md5').update('x').digest('hex');
  assert.equal(nested.value, `3|${md5}`);
});

test('inline templates support statements, Legado selectors and book references', async () => {
  const state = {
    executeScript: async (code, opts) => {
      const out = await runLegadoJs({
        code, input: opts.input, env: opts.env || {}, baseUrl: opts.baseUrl || base, network,
        source: { id: 'template-test', name: '模板测试', url: `${base}/` },
      });
      return out.value;
    },
  };
  const html = '<a href="/chapter/123/0/">书</a>';
  assert.equal(await evalString(html, '{{@@a.0@href##chapter##book}}##\\/0\\/', state), '/book/123');
  assert.equal(await evalString('', "{{ var t = 'url'; t = t + '-ok'; t }}", state), 'url-ok');
  assert.equal(
    await evalString({ kind: '玄幻' }, 'https://example.com/book?resourceId={{book.kind}}', state),
    'https://example.com/book?resourceId=玄幻',
  );
});

test('request URL templates run mixed JS blocks and statement interpolations', async () => {
  const source = normalizeSource(rawSource({
    bookSourceUrl: `${base}/mixed-url`,
    searchUrl: `<js>var marker = 'ok'; cookie.removeCookie('${base}');</js>\n/search?q={{key}}&p={{ var current = page; current }}`,
  }));
  const found = await searchSource(source, store, network, store.getSettings(), '星海', { allowUntrustedScript: true });
  assert.equal(found.books.length, 1);
  assert.equal(found.books[0].name, '星海测试');
});

test('scripted data URLs and @js templates drive a local search response', async () => {
  const source = normalizeSource(rawSource({
    bookSourceUrl: `${base}/data-search`,
    searchUrl: `@js:"data:;base64," + java.base64Encode(JSON.stringify({ books: [{ title: '本地数据源', author: '数据作者', url: '/book/1' }] })) + ',{"type":"test"}'`,
    ruleSearch: {
      bookList: '@js:JSON.parse(result).books',
      name: 'title',
      author: 'author',
      bookUrl: 'url',
    },
  }));
  const found = await searchSource(source, store, network, store.getSettings(), '任意', { allowUntrustedScript: true });
  assert.equal(found.books.length, 1);
  assert.equal(found.books[0].name, '本地数据源');
  assert.equal(found.books[0].author, '数据作者');
  const state = {
    executeScript: async (code, opts) => {
      const out = await runLegadoJs({
        code, input: opts.input, env: opts.env || {}, baseUrl: opts.baseUrl || base, network,
        source: { id: 'template-test', name: '模板测试', url: `${base}/` },
      });
      return out.value;
    },
  };
  assert.equal(
    await evalString({ kind: '玄幻' }, '@js:"https://example.com/book?kind={{book.kind}}"', state),
    'https://example.com/book?kind=玄幻',
  );
});

test('js blocks can chain into a following rule and legacy DES works', async () => {
  const state = {
    executeScript: async (code, opts) => {
      const out = await runLegadoJs({
        code, input: opts.input, env: opts.env || {}, baseUrl: opts.baseUrl || base, network,
        source: { id: 'chain-test', name: '链式规则', url: `${base}/` },
      });
      return out.value;
    },
  };
  const parsed = await evalString('', '<js>result = { data: { list: [{ name: "甲" }, { name: "乙" }] } }</js>\n$.data.list[*].name', state);
  assert.equal(parsed, '甲\n乙');
  const des = await runLegadoJs({
    code: `var enc = java.desEncodeToBase64String('des-ok', '12345678', 'DES/ECB/PKCS5Padding'); java.desDecodeToString(String(enc), '12345678', 'DES/ECB/PKCS5Padding');`,
    input: '', env: {}, baseUrl: base, network,
  });
  assert.equal(des.value, 'des-ok');
  const desKey = Buffer.concat([Buffer.from('133457799BBCDFF1', 'hex'), Buffer.from('133457799BBCDFF1', 'hex'), Buffer.from('133457799BBCDFF1', 'hex')]);
  const vector = desFallback({
    key: desKey, iv: null, mode: 'ecb', decrypt: false,
    input: Buffer.from('0123456789ABCDEF', 'hex'), padding: 'nopadding',
  });
  assert.equal(vector.toString('hex').toUpperCase(), '85E813540F0AB405');
});
