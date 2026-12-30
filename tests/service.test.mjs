import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ReadingService } from '../lib/service.js';
import { createApiHandler } from '../lib/api.js';
import { HttpFetcher } from '../lib/net.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex');
const AUDIO = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

let site;
let siteBase;
let tmp;
let service;
let apiServer;
let apiBase;
let network;

function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
}

function startServer(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}

function makeSource(base) {
  return {
    bookSourceName: '本地测试源',
    bookSourceUrl: `${base}/`,
    bookSourceGroup: '测试',
    enabled: true,
    searchUrl: '/search?q={{key}}&p={{page}}',
    ruleSearch: {
      bookList: 'li.book', name: 'h3@text', author: 'span.author@text', bookUrl: 'a@href',
      coverUrl: 'img@src', kind: 'span.kind@text', intro: 'p.intro@text',
    },
    ruleBookInfo: { tocUrl: 'a.toc@href', intro: '#intro@text', coverUrl: 'img.cover@src', lastChapter: '#last@text' },
    ruleToc: { chapterList: 'ul#toc li.chapter', chapterName: 'a@text', chapterUrl: 'a@href', nextTocUrl: 'a.next@href' },
    ruleContent: {
      content: '#content@html', subContent: '#after@html', nextContentUrl: 'a.next@href',
      replaceRegex: '##这里有广告内容，不要显示。##',
    },
  };
}

function altSource(base) {
  return {
    bookSourceName: '旁路测试源', bookSourceUrl: `${base}/alt`, bookSourceGroup: '测试',
    searchUrl: '/alt-search?q={{key}}',
    ruleSearch: { bookList: 'div.alt-item', name: 'a.alt-name@text', author: 'span.alt-author@text', bookUrl: 'a.alt-name@href' },
  };
}

function scriptSource(base, altered = false) {
  return {
    ...makeSource(base),
    bookSourceName: '脚本测试源',
    bookSourceUrl: `${base}/script-source`,
    searchUrl: altered ? '@js:result = "/search?p=" + page + "&q=" + key;' : '@js:result = "/search?q=" + key + "&p=" + page;',
  };
}

function sourceFixture(base) {
  return makeSource(base);
}

function streamSource(base, pathname, name) {
  return {
    ...makeSource(base),
    bookSourceName: name,
    bookSourceUrl: `${base}/stream-${pathname.replace(/\W/g, '')}`,
    searchUrl: `${pathname}?q={{key}}`,
  };
}

function audioSource(base) {
  return {
    bookSourceName: '音频测试源',
    bookSourceUrl: `${base}/audio-source`,
    bookSourceGroup: '音乐',
    bookSourceType: 1,
    enabled: true,
    searchUrl: '/audio-search?q={{key}}',
    ruleSearch: {
      bookList: 'div.audio-item', name: 'a.name@text', author: 'span.author@text', bookUrl: 'a.name@href',
    },
    ruleBookInfo: { tocUrl: 'a.toc@href' },
    ruleToc: { chapterList: 'ul#audio-toc li.chapter', chapterName: 'a@text', chapterUrl: 'a@href' },
    ruleContent: { content: '#audio-content@html' },
  };
}

test.before(async () => {
  site = await startServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (body, type = 'text/html; charset=utf-8', status = 200) => { res.writeHead(status, { 'content-type': type }); res.end(body); };
    if (url.pathname === '/slow-stream') {
      setTimeout(() => send(page('慢速搜索', '<ul class="result"><li class="book"><h3><a href="/book/1">慢速星海</a></h3><span class="author">慢速作者</span><img class="cover" src="/cover/1.png"></li></ul>')), 400);
      return;
    }
    if (url.pathname === '/fast-stream') {
      return send(page('快速搜索', '<ul class="result"><li class="book"><h3><a href="/book/2">快速星海</a></h3><span class="author">快速作者</span><img class="cover" src="/cover/1.png"></li></ul>'));
    }
    if (url.pathname === '/empty-stream') {
      return send(page('空搜索', '<ul class="result"></ul>'));
    }
    if (url.pathname === '/search') {
      const pg = url.searchParams.get('p') || '1';
      if (pg !== '1') return send(page('搜索2', '<ul class="result"><li class="book"><h3><a href="/book/3">第三页书</a></h3><span class="author">作者三</span><img class="cover" src="/cover/1.png"></li></ul>'));
      return send(page('搜索', `<ul class="result">
        <li class="book"><h3><a href="/book/1">星海测试</a></h3><span class="author">测试作者</span><img class="cover" src="/cover/1.png"><span class="kind">玄幻</span><p class="intro">简介一</p></li>
        <li class="book"><h3><a href="/book/2">星海测试</a></h3><span class="author">测试作者</span><img class="cover" src="/cover/1.png"><span class="kind">玄幻</span><p class="intro">简介二</p></li>
      </ul>`));
    }
    if (url.pathname === '/alt-search') {
      return send(page('旁路搜索', '<div class="alt-item"><a class="alt-name" href="/book/2">星海测试</a><span class="alt-author">旁路作者</span></div>'));
    }
    if (url.pathname === '/book/1') {
      return send(page('星海测试', '<div id="info"><a class="toc" href="/toc/1?page=1">目录</a><img class="cover" src="/cover/1.png"><p id="intro">一本测试书</p><p id="last">第二章 风暴</p></div>'));
    }
    if (url.pathname === '/book/2') {
      return send(page('星海测试二', '<div id="info"><a class="toc" href="/toc/2">目录</a><img class="cover" src="/cover/1.png"><p id="intro">第二本测试书</p><p id="last">第三章 终章</p></div>'));
    }
    if (url.pathname === '/toc/1') {
      if ((url.searchParams.get('page') || '1') === '1') {
        return send(page('目录1', `<ul id="toc"><li class="chapter"><a href="/chapter/1">第一章 启程</a></li><li class="chapter"><a href="/chapter/2">第二章 风暴</a></li></ul><a class="next" href="/toc/1?page=2">下一页</a>`));
      }
      return send(page('目录2', '<ul id="toc"><li class="chapter"><a href="/chapter/3">第三章 归来</a></li></ul>'));
    }
    if (url.pathname === '/toc/2') {
      return send(page('目录二', '<ul id="toc"><li class="chapter"><a href="/chapter/2">第一章</a></li><li class="chapter"><a href="/chapter/3">第二章</a></li></ul>'));
    }
    if (url.pathname === '/chapter/1') {
      return send(page('第一章', `<div id="content"><p>正文开始。</p><p>这里有广告内容，不要显示。</p><script>alert(1)</script><p>第一段。</p><p>第二段。</p><a class="next" href="/chapter/2">下一章</a></div><div id="after">补充说明。</div>`));
    }
    if (url.pathname === '/chapter/2') {
      return send(page('第二章', '<div id="content"><p>风暴章节正文，足够长，不是登录页。</p><p>这是第二章的第二段。</p></div>'));
    }
    if (url.pathname === '/chapter/3') {
      return send(page('第三章', '<div id="content"><p>第三章正文内容。</p></div>'));
    }
    if (url.pathname === '/audio-search') {
      return send(page('音频搜索', '<div class="audio-item"><a class="name" href="/audio-book/1">星海音频</a><span class="author">声优</span></div>'));
    }
    if (url.pathname === '/audio-book/1') {
      return send(page('星海音频', '<div id="audio-info"><a class="toc" href="/audio-toc/1">目录</a></div>'));
    }
    if (url.pathname === '/audio-toc/1') {
      return send(page('音频目录', '<ul id="audio-toc"><li class="chapter"><a href="/audio-chapter/1">第1集 声临其境</a></li><li class="chapter"><a href="/audio-chapter/2">第2集 终章</a></li></ul>'));
    }
    if (url.pathname === '/audio-chapter/1') {
      return send(page('第1集', '<div id="audio-content"><p>音频节目简介。</p><audio controls src="/media/audio.mp3"></audio></div>'));
    }
    if (url.pathname === '/media/audio.mp3') {
      const rangeHeader = String(req.headers.range || '');
      const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
      if (match) {
        const start = Number(match[1]);
        const end = match[2] ? Math.min(Number(match[2]), AUDIO.length - 1) : AUDIO.length - 1;
        if (start <= end && start < AUDIO.length) {
          res.writeHead(206, {
            'content-type': 'audio/mpeg', 'content-length': end - start + 1,
            'content-range': `bytes ${start}-${end}/${AUDIO.length}`, 'accept-ranges': 'bytes',
          });
          return res.end(AUDIO.subarray(start, end + 1));
        }
      }
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': AUDIO.length, 'accept-ranges': 'bytes' });
      return res.end(AUDIO);
    }
    if (url.pathname === '/cover/1.png') return send(PNG, 'image/png');
    if (url.pathname === '/source.json') return send(JSON.stringify({ bookSources: [sourceFixture(siteBase)] }), 'application/json; charset=utf-8');
    if (url.pathname === '/source-html') return send(page('Just a moment', '<div class="challenge-platform">请完成人机验证后继续访问</div>'));
    return send(page('404', 'not found'), 'text/html; charset=utf-8', 404);
  });
  siteBase = `http://127.0.0.1:${site.address().port}`;
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'reading-service-test-'));
  network = new HttpFetcher({ allowPrivateHosts: true, requestTimeoutMs: 5000, maxConcurrentRequests: 4 });
  service = new ReadingService({ dataDir: path.join(tmp, 'data'), network });
  await service.init();
  await service.updateSettings({ allowPrivateHosts: true, searchTimeoutMs: 5000 });
  apiServer = await startServer(createApiHandler(service));
  apiBase = `http://127.0.0.1:${apiServer.address().port}`;
});

test.after(async () => {
  try { await service?.close(); } catch { /* ignore */ }
  await new Promise((resolve) => { try { apiServer.close(resolve); } catch { resolve(); } });
  await new Promise((resolve) => { try { site.close(resolve); } catch { resolve(); } });
  await fs.rm(tmp, { recursive: true, force: true });
});

async function api(pathname, { method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(`${apiBase}/reading/api${pathname}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const type = response.headers.get('content-type') || '';
  const data = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer());
  return { status: response.status, data, headers: response.headers };
}

let sourceId;
let altId;
let bookRef;
let bookId;
let bookSnapshot;
const scriptIds = [];

test('import sources through the API and bootstrap state', async () => {
  const res = await api('/sources/import', { method: 'POST', body: { payload: { bookSources: [makeSource(siteBase), altSource(siteBase)] }, sourceLabel: 'fixture' } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.ok, true);
  assert.equal(res.data.added, 2);
  assert.equal(res.data.total, 2);
  assert.equal(res.data.skipped, 0);
  assert.equal(res.data.failed, 0);
  sourceId = res.data.results[0].sourceId;
  altId = res.data.results[1].sourceId;
  assert.match(sourceId, /^src_[0-9a-f]{16}$/);
  assert.equal(res.data.sources.length, 2);
  const boot = await api('/bootstrap');
  assert.equal(boot.status, 200);
  assert.equal(boot.data.sources.length, 2);
  assert.equal(boot.data.settings.allowPrivateHosts, true);
  assert.equal(boot.data.desktop.available, false);
  assert.deepEqual(boot.data.shelf, []);
  assert.equal(boot.data.currentBookId, '');
});

test('search aggregates multiple sources and handles explicit selection', async () => {
  const res = await api('/search', { method: 'POST', body: { keyword: '星海' } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.sourceSelection, 'auto');
  assert.equal(res.data.searchedSources, 2);
  assert.equal(res.data.total, 3);
  const first = res.data.groups.find((g) => g.sourceId === sourceId);
  assert.equal(first.ok, true);
  assert.equal(first.books.length, 2);
  assert.equal(first.books[0].bookUrl, `${siteBase}/book/1`);
  assert.equal(first.books[0].coverUrl, `${siteBase}/cover/1.png`);
  assert.equal(first.books[0].author, '测试作者');
  assert.match(first.books[0].bookRef, /^br1\./);
  const onlyAlt = await api('/search', { method: 'POST', body: { keyword: '星海', sourceIds: [altId] } });
  assert.equal(onlyAlt.status, 200);
  assert.equal(onlyAlt.data.sourceSelection, 'explicit');
  assert.equal(onlyAlt.data.total, 1);
  assert.equal(onlyAlt.data.books[0].bookUrl, `${siteBase}/book/2`);
  const page2 = await api('/search', { method: 'POST', body: { keyword: '星海', sourceIds: [sourceId], page: 2 } });
  assert.equal(page2.status, 200);
  assert.equal(page2.data.books.length, 1);
  assert.equal(page2.data.books[0].name, '第三页书');
  bookRef = first.books[0].bookRef;
  bookSnapshot = first.books[0];
});

test('book details, shelf, TOC, reading, progress and refresh work end to end', async () => {
  const book = await api('/book', { method: 'POST', body: { bookRef, snapshot: bookSnapshot } });
  assert.equal(book.status, 200, JSON.stringify(book.data));
  assert.equal(book.data.book.name, '星海测试');
  assert.equal(book.data.book.author, '测试作者');
  assert.equal(book.data.book.intro, '一本测试书');
  assert.equal(book.data.book.inShelf, false);
  assert.equal(book.data.book.tocUrl, `${siteBase}/toc/1?page=1`);

  const added = await api('/shelf/add', { method: 'POST', body: { bookRef, snapshot: bookSnapshot } });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  assert.equal(added.data.added, true);
  assert.equal(added.data.shelf.length, 1);
  bookId = added.data.item.bookId;
  const again = await api('/shelf/add', { method: 'POST', body: { bookRef, snapshot: bookSnapshot } });
  assert.equal(again.data.added, false);
  assert.equal(again.data.alreadyInShelf, true);

  const toc1 = await api('/toc', { method: 'POST', body: { bookRef } });
  assert.equal(toc1.status, 200, JSON.stringify(toc1.data));
  assert.equal(toc1.data.toc.chapters.length, 3);
  assert.equal(toc1.data.toc.fromCache, false);
  assert.deepEqual(toc1.data.toc.chapters.map((c) => c.title), ['第一章 启程', '第二章 风暴', '第三章 归来']);
  const toc2 = await api('/toc', { method: 'POST', body: { bookRef } });
  assert.equal(toc2.data.toc.fromCache, true);

  const read1 = await api('/read', { method: 'POST', body: { bookRef, chapterIndex: 0 } });
  assert.equal(read1.status, 200, JSON.stringify(read1.data));
  assert.equal(read1.data.chapterIndex, 0);
  assert.equal(read1.data.content.text.includes('广告内容'), false);
  assert.match(read1.data.content.text, /正文开始/);
  assert.match(read1.data.content.text, /第一段/);
  assert.match(read1.data.content.text, /补充说明/);
  assert.equal(read1.data.fromCache, false);
  assert.equal(read1.data.toc.nextIndex, 1);
  assert.equal(read1.data.progress, null);

  const readAgain = await api('/read', { method: 'POST', body: { bookRef, chapterIndex: 0 } });
  assert.equal(readAgain.data.fromCache, true);

  const progress = await api('/progress', { method: 'POST', body: { bookId, chapterIndex: 1, chapterTitle: '第二章 风暴', chapterUrl: `${siteBase}/chapter/2`, percent: 50, offset: 120 } });
  assert.equal(progress.status, 200, JSON.stringify(progress.data));
  assert.equal(progress.data.item.progress.chapterIndex, 1);
  assert.equal(progress.data.item.progress.offset, 120);
  assert.equal(progress.data.currentBookId, bookId);
  const boot = await api('/bootstrap');
  assert.equal(boot.data.currentBookId, bookId);
  assert.equal(boot.data.shelf[0].progress.chapterTitle, '第二章 风暴');

  const resume = await api('/read', { method: 'POST', body: {} });
  assert.equal(resume.status, 200, JSON.stringify(resume.data));
  assert.equal(resume.data.chapterIndex, 1);
  assert.match(resume.data.content.text, /风暴章节正文/);
  assert.equal(resume.data.progress.chapterIndex, 1);
  assert.equal(resume.data.inShelf, true);

  const refreshed = await api('/shelf/refresh', { method: 'POST', body: { bookId } });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.data));
  assert.equal(refreshed.data.toc.chapterCount, 3);
  assert.equal(refreshed.data.item.latestChapterTitle, '第三章 归来');
  assert.equal(refreshed.data.item.chapterCount, 3);

  const detail = await api(`/source?id=${sourceId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.source.ruleSummary.search.bookList, 'li.book');
  const raw = await api(`/source/raw?id=${sourceId}`);
  assert.equal(raw.status, 200);
  assert.match(raw.data.rawText, /bookSourceName/);
});

test('images are proxied safely and unsafe image responses are rejected', async () => {
  const ok = await api(`/image?url=${encodeURIComponent(`${siteBase}/cover/1.png`)}&sourceId=${sourceId}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/png');
  assert.equal(ok.data.subarray(0, 4).toString('hex'), '89504e47');
  const bad = await api(`/image?url=${encodeURIComponent(`${siteBase}/search`)}&sourceId=${sourceId}`);
  assert.equal(bad.status, 400);
  assert.equal(bad.data.error.code, 'PARSE_ERROR');
  const badUrl = await api(`/image?url=${encodeURIComponent('javascript:alert(1)')}`);
  assert.equal(badUrl.status, 400);
  assert.equal(badUrl.data.error.code, 'INVALID_URL');
});

test('script sources require explicit trust; overwriting changed scripts resets trust', async () => {
  const first = await api('/sources/import', { method: 'POST', body: { payload: [scriptSource(siteBase)] } });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.added, 1);
  const id = first.data.results[0].sourceId;
  scriptIds.push(id);
  let boot = await api('/bootstrap');
  let src = boot.data.sources.find((s) => s.id === id);
  assert.equal(src.needsTrust, true);
  assert.ok(src.issues.some((i) => i.code === 'SCRIPT_TRUST_REQUIRED'));

  const testBefore = await api('/source/test', { method: 'POST', body: { id, keyword: '星海' } });
  assert.equal(testBefore.status, 200, JSON.stringify(testBefore.data));
  assert.equal(testBefore.data.result.ok, true);
  assert.equal(testBefore.data.result.count, 2);
  assert.equal(testBefore.data.result.readRestricted, true);
  assert.ok(testBefore.data.source.lastTestAt);

  const blocked = await api('/search', { method: 'POST', body: { keyword: '星海', sourceIds: [id] } });
  assert.equal(blocked.status, 200);
  assert.equal(blocked.data.groups[0].ok, true);
  assert.equal(blocked.data.groups[0].scriptTrusted, false);
  assert.equal(blocked.data.groups[0].readRestricted, true);
  assert.equal(blocked.data.groups[0].books.length, 2);
  assert.equal(blocked.data.groups[0].books[0].readRestricted, true);
  const restrictedBook = blocked.data.groups[0].books[0];
  const readBlocked = await api('/book', { method: 'POST', body: { bookRef: restrictedBook.bookRef, snapshot: restrictedBook } });
  assert.equal(readBlocked.status, 403);
  assert.equal(readBlocked.data.error.code, 'SCRIPT_TRUST_REQUIRED');
  const addBlocked = await api('/shelf/add', { method: 'POST', body: { bookRef: restrictedBook.bookRef, snapshot: restrictedBook } });
  assert.equal(addBlocked.status, 403);
  assert.equal(addBlocked.data.error.code, 'SCRIPT_TRUST_REQUIRED');

  const trusted = await api('/source/trust', { method: 'POST', body: { id, trusted: true } });
  assert.equal(trusted.status, 200, JSON.stringify(trusted.data));
  assert.equal(trusted.data.source.needsTrust, false);
  assert.equal(trusted.data.bootstrap.sources.find((s) => s.id === id).needsTrust, false);
  const allowed = await api('/search', { method: 'POST', body: { keyword: '星海', sourceIds: [id] } });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.data.groups[0].ok, true);
  assert.equal(allowed.data.groups[0].scriptTrusted, true);
  assert.equal(allowed.data.groups[0].readRestricted, false);
  assert.equal(allowed.data.groups[0].books[0].readRestricted, false);
  assert.equal(allowed.data.total, 2);

  const skipped = await api('/sources/import', { method: 'POST', body: { payload: [scriptSource(siteBase, true)] } });
  assert.equal(skipped.status, 200);
  assert.equal(skipped.data.skipped, 1);
  assert.equal(skipped.data.added, 0);
  const changed = await api('/sources/import', { method: 'POST', body: { payload: [scriptSource(siteBase, true)], mode: 'overwrite' } });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  assert.equal(changed.data.updated, 1);
  src = changed.data.sources.find((s) => s.id === id);
  assert.equal(src.needsTrust, true);
  boot = await api('/bootstrap');
  assert.equal(boot.data.sources.find((s) => s.id === id).needsTrust, true);

  const retest = await api('/source/test', { method: 'POST', body: { id, keyword: '星海' } });
  assert.equal(retest.data.result.ok, true);
  assert.equal(retest.data.result.count, 2);
  assert.equal(retest.data.result.readRestricted, true);
});

test('automatic search uses all searchable sources beyond the old limit and marks untrusted script results', async () => {
  const extra = Array.from({ length: 10 }, (_, i) => ({
    ...makeSource(siteBase),
    bookSourceName: `批量测试源${i}`,
    bookSourceUrl: `${siteBase}/many-${i}`,
  }));
  const imported = await api('/sources/import', { method: 'POST', body: { payload: extra } });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.equal(imported.data.added, 10);
  await service.updateSettings({ maxSearchSources: 1, maxConcurrentRequests: 4 });

  const res = await api('/search', { method: 'POST', body: { keyword: '星海' } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.sourceSelection, 'auto');
  assert.equal(res.data.activeSources, 13);
  assert.equal(res.data.searchedSources, 13);
  assert.equal(res.data.total, 25);
  const scriptGroup = res.data.groups.find((g) => g.sourceId === scriptIds[0]);
  assert.equal(scriptGroup.ok, true);
  assert.equal(scriptGroup.scriptTrusted, false);
  assert.equal(scriptGroup.readRestricted, true);
  assert.equal(scriptGroup.books.length, 2);
  assert.equal(scriptGroup.books[0].readRestricted, true);
  assert.equal(res.data.books.find((b) => b.sourceId === scriptIds[0]).sourceReadRestricted, true);
  const explicit = await api('/search', { method: 'POST', body: { keyword: '星海', sourceIds: [res.data.groups.find((g) => g.sourceName === '批量测试源9').sourceId] } });
  assert.equal(explicit.status, 200, JSON.stringify(explicit.data));
  assert.equal(explicit.data.sourceSelection, 'explicit');
  assert.equal(explicit.data.searchedSources, 1);
  assert.equal(explicit.data.total, 2);
});

test('search stream emits partial groups before slow sources finish and reports empty sources', async () => {
  const imported = await api('/sources/import', {
    method: 'POST',
    body: { payload: [
      streamSource(siteBase, '/fast-stream', '快速流式源'),
      streamSource(siteBase, '/slow-stream', '慢速流式源'),
      streamSource(siteBase, '/empty-stream', '空结果流式源'),
    ] },
  });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.equal(imported.data.added, 3);
  const ids = imported.data.results.map((r) => r.sourceId);

  const bad = await fetch(`${apiBase}/reading/api/search/stream`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
  });
  assert.equal(bad.status, 400);
  const badData = await bad.json();
  assert.equal(badData.error.code, 'BAD_REQUEST');

  const response = await fetch(`${apiBase}/reading/api/search/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
    body: JSON.stringify({ keyword: '星海', sourceIds: [ids[1], ids[0], ids[2]] }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /application\/x-ndjson/);
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events = [];
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (line.trim()) events.push({ event: JSON.parse(line), at: Date.now() });
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) events.push({ event: JSON.parse(buffer), at: Date.now() });

  assert.equal(events[0].event.type, 'start');
  assert.equal(events[0].event.searchedSources, 3);
  assert.equal(events[events.length - 1].event.type, 'done');
  const groups = events.filter((x) => x.event.type === 'group');
  const done = events.find((x) => x.event.type === 'done');
  assert.equal(groups.length, 3);
  const fast = groups.find((x) => x.event.group.sourceName === '快速流式源');
  const slow = groups.find((x) => x.event.group.sourceName === '慢速流式源');
  const empty = groups.find((x) => x.event.group.sourceName === '空结果流式源');
  assert.ok(fast && slow && empty);
  assert.equal(fast.event.group.books.length, 1);
  assert.equal(empty.event.group.ok, true);
  assert.equal(empty.event.group.books.length, 0);
  assert.equal(groups[groups.length - 1].event.group.sourceName, '慢速流式源');
  assert.ok(fast.at + 150 < done.at, 'fast source group should arrive before the 400ms slow source finishes');
  assert.equal(done.event.result.searchedSources, 3);
  assert.equal(done.event.result.total, 2);
  assert.deepEqual(done.event.result.groups.map((g) => g.sourceName), ['慢速流式源', '快速流式源', '空结果流式源']);
});

test('source groups are merged into categories and category search covers every matching source', async () => {
  const imported = await api('/sources/import', {
    method: 'POST',
    body: { payload: [
      { ...makeSource(siteBase), bookSourceName: '分类源甲', bookSourceUrl: `${siteBase}/cat-a`, bookSourceGroup: '玄幻 都市' },
      { ...altSource(siteBase), bookSourceName: '分类源乙', bookSourceUrl: `${siteBase}/cat-b`, bookSourceGroup: '都市,科幻' },
      { ...makeSource(siteBase), bookSourceName: '分类源丙', bookSourceUrl: `${siteBase}/cat-c`, bookSourceGroup: '玄幻' },
    ] },
  });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.equal(imported.data.added, 3);
  const ids = imported.data.results.map((r) => r.sourceId);

  const boot = await api('/bootstrap');
  const byId = new Map(boot.data.sources.map((s) => [s.id, s]));
  assert.deepEqual([...byId.get(ids[0]).categories].sort(), ['玄幻', '都市'].sort());
  assert.deepEqual([...byId.get(ids[1]).categories].sort(), ['科幻', '都市'].sort());
  assert.deepEqual(byId.get(ids[2]).categories, ['玄幻']);

  const single = await api('/search', { method: 'POST', body: { keyword: '星海', categories: ['科幻'] } });
  assert.equal(single.status, 200, JSON.stringify(single.data));
  assert.equal(single.data.sourceSelection, 'category');
  assert.deepEqual(single.data.categories, ['科幻']);
  assert.equal(single.data.searchedSources, 1);
  assert.equal(single.data.groups.length, 1);
  assert.equal(single.data.groups[0].sourceName, '分类源乙');
  assert.equal(single.data.groups[0].sourceId, ids[1]);
  assert.equal(single.data.total, 1);

  const response = await fetch(`${apiBase}/reading/api/search/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
    body: JSON.stringify({ keyword: '星海', categories: ['玄幻', '科幻'] }),
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events = [];
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) if (line.trim()) events.push(JSON.parse(line));
  }
  buffer += decoder.decode();
  if (buffer.trim()) events.push(JSON.parse(buffer));
  assert.equal(events[0].type, 'start');
  assert.equal(events[0].sourceSelection, 'category');
  assert.deepEqual(events[0].categories, ['玄幻', '科幻']);
  assert.equal(events[0].searchedSources, 3);
  const done = events.find((e) => e.type === 'done');
  assert.ok(done);
  assert.equal(done.result.sourceSelection, 'category');
  assert.deepEqual([...done.result.categories].sort(), ['玄幻', '科幻'].sort());
  assert.equal(done.result.searchedSources, 3);
  assert.equal(done.result.total, 5);
  assert.deepEqual(done.result.groups.map((g) => g.sourceId).sort(), ids.slice().sort());
});

test('a running stream search can be aborted while the service stays usable', async () => {
  const imported = await api('/sources/import', {
    method: 'POST',
    body: { payload: [
      streamSource(siteBase, '/slow-stream', '可中止慢速源'),
      streamSource(siteBase, '/fast-stream', '可中止快速源'),
    ] },
  });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  const slowId = imported.data.results[0].sourceId;
  const fastId = imported.data.results[1].sourceId;
  const prepared = await service.prepareSearch('星海', { sourceIds: [slowId] });
  const controller = new AbortController();
  const events = [];
  const started = Date.now();
  const running = service.runSearch(prepared, (event) => events.push(event), controller.signal);
  setTimeout(() => controller.abort(), 60);
  const result = await running;
  assert.equal(result.aborted, true);
  assert.ok(Date.now() - started < 350, 'abort should finish without waiting for the 400ms slow source');
  assert.equal(events[0].type, 'start');
  assert.ok(!events.some((e) => e.type === 'done'), 'aborted run must not emit a done event');
  const quick = await api('/search', { method: 'POST', body: { keyword: '星海', sourceIds: [fastId] } });
  assert.equal(quick.status, 200, JSON.stringify(quick.data));
  assert.equal(quick.data.total, 1);
});

test('non-text audio sources search, read media and proxy byte ranges', async () => {
  const imported = await api('/sources/import', { method: 'POST', body: { payload: [audioSource(siteBase)] } });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.equal(imported.data.added, 1);
  const audioId = imported.data.results[0].sourceId;
  const boot = await api('/bootstrap');
  const listed = boot.data.sources.find((s) => s.id === audioId);
  assert.equal(listed.capabilities.nonText, true);
  assert.equal(listed.capabilities.searchable, true);
  assert.equal(listed.issues.some((issue) => issue.code === 'NON_TEXT'), false);
  const prepared = await service.prepareSearch('星海音频', {});
  assert.ok(prepared.selected.some((s) => s.id === audioId), 'audio sources must remain in automatic search');

  const searched = await api('/search', { method: 'POST', body: { keyword: '星海音频', sourceIds: [audioId] } });
  assert.equal(searched.status, 200, JSON.stringify(searched.data));
  assert.equal(searched.data.total, 1);
  const group = searched.data.groups.find((g) => g.sourceId === audioId);
  assert.equal(group.sourceType, 1);
  assert.equal(group.books[0].sourceType, 1);
  assert.equal(group.books[0].name, '星海音频');
  const bookRef = group.books[0].bookRef;

  const detail = await api('/book', { method: 'POST', body: { bookRef, snapshot: group.books[0] } });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.book.sourceType, 1);
  assert.equal(detail.data.book.tocUrl, `${siteBase}/audio-toc/1`);

  const toc = await api('/toc', { method: 'POST', body: { bookRef } });
  assert.equal(toc.status, 200, JSON.stringify(toc.data));
  assert.equal(toc.data.toc.chapters.length, 2);

  const read = await api('/read', { method: 'POST', body: { bookRef, chapterIndex: 0 } });
  assert.equal(read.status, 200, JSON.stringify(read.data));
  assert.equal(read.data.sourceType, 1);
  assert.match(read.data.content.text, /音频节目简介/);
  assert.equal(read.data.content.media.length, 1);
  assert.equal(read.data.content.media[0].type, 'audio');
  assert.equal(read.data.content.media[0].url, `${siteBase}/media/audio.mp3`);
  assert.match(read.data.content.media[0].proxyUrl, /^\/reading\/api\/media\?/);

  const proxied = await fetch(`${apiBase}${read.data.content.media[0].proxyUrl}`, { headers: { range: 'bytes=0-99' } });
  assert.equal(proxied.status, 206);
  assert.equal(proxied.headers.get('content-type'), 'audio/mpeg');
  assert.equal(proxied.headers.get('accept-ranges'), 'bytes');
  assert.equal(proxied.headers.get('content-range'), 'bytes 0-99/256');
  const bytes = Buffer.from(await proxied.arrayBuffer());
  assert.equal(bytes.length, 100);
  assert.equal(bytes[0], 0);
  assert.equal(bytes[99], 99);
});

test('source import URL, export, validation and CSRF guards', async () => {
  const challenge = await api('/sources/import-url', { method: 'POST', body: { url: `${siteBase}/source-html` } });
  assert.equal(challenge.status, 400);
  assert.equal(challenge.data.error.code, 'INVALID_SOURCE');
  assert.match(challenge.data.error.message, /验证/);
  const viaUrl = await api('/sources/import-url', { method: 'POST', body: { url: `${siteBase}/source.json` } });
  assert.equal(viaUrl.status, 200, JSON.stringify(viaUrl.data));
  assert.equal(viaUrl.data.skipped, 1);

  const exported = await api('/sources/export');
  assert.equal(exported.status, 200);
  assert.ok(exported.data.sources.length >= 3);
  assert.ok(exported.data.exportedAt);

  const missingKeyword = await api('/search', { method: 'POST', body: {} });
  assert.equal(missingKeyword.status, 400);
  assert.equal(missingKeyword.data.error.code, 'BAD_REQUEST');
  const wrongMethod = await api('/toc');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
  const badRef = await api('/book', { method: 'POST', body: { bookRef: 'not-a-ref' } });
  assert.equal(badRef.status, 400);
  const missingToc = await api('/toc', { method: 'POST', body: { bookRef, chapterIndex: 999 } });
  assert.equal(missingToc.status, 200); // extra irrelevant fields are ignored by /toc
  const badIndex = await api('/read', { method: 'POST', body: { bookRef, chapterIndex: 99 } });
  assert.equal(badIndex.status, 404);

  const crossOrigin = await api('/settings', { method: 'PATCH', body: { fontPx: 22 }, headers: { origin: 'http://evil.example' } });
  assert.equal(crossOrigin.status, 400);
  assert.equal(crossOrigin.data.error.code, 'BAD_REQUEST');
  const crossSite = await api('/settings', { method: 'PATCH', body: { fontPx: 22 }, headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(crossSite.status, 400);

  const badBridge = await api('/settings', { method: 'PATCH', body: { browserBridge: { enabled: true } } });
  assert.equal(badBridge.status, 503);
  assert.equal(badBridge.data.error.code, 'BROWSER_UNAVAILABLE');

  const settings = await api('/settings', { method: 'PATCH', body: { fontPx: 21, lineHeight: 2, theme: 'sepia', contentCacheMaxEntries: 50 } });
  assert.equal(settings.status, 200, JSON.stringify(settings.data));
  assert.equal(settings.data.settings.fontPx, 21);
  assert.equal(settings.data.settings.lineHeight, 2);
  assert.equal(settings.data.settings.theme, 'sepia');
  assert.equal(settings.data.bootstrap.settings.fontPx, 21);
  const invalidTheme = await api('/settings', { method: 'PATCH', body: { theme: 'neon' } });
  assert.equal(invalidTheme.status, 400);
});

test('source lifecycle protects shelf bindings, cleans session and updates settings', async () => {
  const delBound = await api('/source', { method: 'DELETE', body: { id: sourceId } });
  assert.equal(delBound.status, 409);
  assert.equal(delBound.data.error.code, 'CONFLICT');
  assert.equal(delBound.data.error.details.books.length, 1);

  const update = await api('/source', { method: 'PATCH', body: { id: altId, enabled: false, sourceGroup: '归档' } });
  assert.equal(update.status, 200, JSON.stringify(update.data));
  assert.equal(update.data.source.enabled, false);
  assert.equal(update.data.source.sourceGroup, '归档');

  const cleared = await api('/source/clear-cookies', { method: 'POST', body: { id: sourceId } });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.cleared, true);

  const removed = await api('/shelf/remove', { method: 'POST', body: { bookId } });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.removed, true);
  assert.deepEqual(removed.data.shelf, []);
  const boot = await api('/bootstrap');
  assert.equal(boot.data.currentBookId, '');

  const del = await api('/source', { method: 'DELETE', body: { id: sourceId } });
  assert.equal(del.status, 200, JSON.stringify(del.data));
  assert.equal(del.data.deleted, true);
  assert.equal(del.data.sourceId, sourceId);
  const after = await api('/bootstrap');
  assert.equal(after.data.sources.some((s) => s.id === sourceId), false);
  const noSource = await api('/source', { method: 'GET' });
  assert.equal(noSource.status, 400);
  const unknown = await api('/source?id=src_unknown');
  assert.equal(unknown.status, 404);
});

test('session state survives a service restart', async () => {
  const dataDir = path.join(tmp, 'data');
  const second = new ReadingService({ dataDir });
  await second.init();
  assert.equal(second.store.sources.length >= 2, true);
  assert.equal(second.store.sources.some((s) => s.id === sourceId), false);
  assert.equal(second.store.sources.find((s) => s.id === altId).enabled, false);
  await second.close();
});
