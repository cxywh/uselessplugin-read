// Tests for the share suite: sanitizer, room store, loopback share server,
// and the /reading/api/share/* routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function findPluginRoot() {
  let dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  for (let i = 0; i < 10; i += 1) {
    if (dir.endsWith('uselessplugin-reading')) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('plugin root not found');
}

const pluginRoot = findPluginRoot();

async function loadLib(modulePath) {
  const mod = await import(`${require('url').pathToFileURL(path.join(pluginRoot, modulePath)).href}?t=${Date.now()}-${Math.random()}`);
  return mod;
}

async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'rlg-share-'));
}

// The service-level suite opens undici fetch connections to the loopback share
// server. Destroy the pooled global dispatcher at suite end, or Node v24's
// force-exit teardown trips libuv's async.c assertion (same root cause as
// desktop-bridge.test.mjs, see its after hook).
test.after(async () => {
  const { getGlobalDispatcher } = await import('undici');
  await getGlobalDispatcher().destroy();
});

// ---- sanitizer ----
{
  const { sanitizeRoomHtml, htmlToText } = await loadLib('lib/share/sanitize.js');

  test('sanitize keeps typography tags and text', () => {
    const html = '<p>你好 <strong>世界</strong></p><blockquote>引用</blockquote>';
    assert.equal(sanitizeRoomHtml(html), html);
  });

  test('sanitize strips scripts, event handlers and dangerous urls', () => {
    const dirty = '<p onclick="alert(1)">a<script>alert(2)</script>b</p>'
      + '<a href="javascript:alert(3)">x</a>'
      + '<img src="javascript:alert(4)"><img src="data:text/html;base64,xx">'
      + '<iframe src="https://evil.example"></iframe>'
      + '<style>body{background:url(https://evil.example)}</style>';
    const clean = sanitizeRoomHtml(dirty);
    assert.equal(clean, '<p>a b</p><a>x</a><img/><img/> ');
  });

  test('sanitize keeps safe links with rel/target and safe img src', () => {
    const clean = sanitizeRoomHtml('<a href="https://example.com/a">link</a><img src="https://example.com/a.png" alt="pic">');
    assert.match(clean, /href="https:\/\/example\.com\/a" rel="noopener noreferrer nofollow" target="_blank"/);
    assert.match(clean, /src="https:\/\/example\.com\/a\.png"/);
  });

  test('sanitize whitelists only typography style properties', () => {
    const clean = sanitizeRoomHtml('<p style="color:#333; position:fixed; background:url(x)">t</p>');
    assert.equal(clean, '<p style="color: #333">t</p>');
  });

  test('sanitize closes unclosed tags and drops stray closers', () => {
    assert.equal(sanitizeRoomHtml('<p>abc'), '<p>abc</p>');
    assert.equal(sanitizeRoomHtml('</p>x'), 'x');
    assert.equal(sanitizeRoomHtml('<b>1<i>2</b>3'), '<b>1<i>2</i></b>3');
  });

  test('htmlToText extracts readable text with line breaks', () => {
    assert.equal(htmlToText('<h2>标题</h2><p>第一段</p><p>第二段</p>'), '标题\n第一段\n第二段');
  });

  test('textToRoomHtml renders headings, paragraphs, lists and quotes', async () => {
    const { textToRoomHtml } = await loadLib('lib/share/sanitize.js');
    const source = [
      '# 大标题',
      '',
      '第一段第一行',
      '第一段第二行',
      '',
      '- 苹果',
      '- 香蕉',
      '',
      '1. 甲',
      '2. 乙',
      '',
      '> 引用一',
      '> 引用二',
      '',
      '脚本 <script>alert(1)</script> 与粗体 <b>x</b>',
    ].join('\n');
    assert.equal(
      textToRoomHtml(source),
      '<h2>大标题</h2><p>第一段第一行<br>第一段第二行</p>'
        + '<ul><li>苹果</li><li>香蕉</li></ul><ol><li>甲</li><li>乙</li></ol>'
        + '<blockquote>引用一<br>引用二</blockquote>'
        + '<p>脚本 &lt;script&gt;alert(1)&lt;/script&gt; 与粗体 &lt;b&gt;x&lt;/b&gt;</p>',
    );
    assert.equal(textToRoomHtml(''), '');
    assert.equal(textToRoomHtml('### 小标题\n\n普通段落'), '<h4>小标题</h4><p>普通段落</p>');
  });
}

// ---- rooms store ----
{
  const { ShareRooms } = await loadLib('lib/share/rooms.js');

  test('room store: create, update, publish, offline, access code lifecycle', async () => {
    const dir = await tmpDir();
    const rooms = await new ShareRooms(dir).init();

    const room = await rooms.createRoom({ title: '测试房间', body: '<p>正文<script>bad()</script></p>', access: { mode: 'public' } });
    assert.equal(room.status, 'draft');
    assert.equal(room.slug, '测试房间');
    assert.ok(!room.body.includes('script'), 'draft body is sanitized');
    assert.ok(room.excerpt.includes('正文'));

    // Drafts never appear as published.
    assert.deepEqual(rooms.listPublished(), []);
    assert.equal(rooms.getPublished(room.id), null);

    const updated = await rooms.updateRoom(room.id, { body: '<p>第二稿</p>', title: '改名' });
    assert.equal(updated.draftRev, 2);
    assert.equal(updated.slug, '改名');

    const published = await rooms.publishRoom(room.id);
    assert.equal(published.status, 'published');
    assert.equal(rooms.listPublished().length, 1);
    assert.equal(rooms.getPublished(room.id).html, '<p>第二稿</p>');
    assert.ok(rooms.checkAccess(room.id, ''));

    // Editing the draft afterwards does not touch the snapshot.
    await rooms.updateRoom(room.id, { body: '<p>第三稿</p>' });
    assert.equal(rooms.getPublished(room.id).html, '<p>第二稿</p>');
    await rooms.publishRoom(room.id);
    assert.equal(rooms.getPublished(room.id).html, '<p>第三稿</p>');

    // Access code mode.
    await rooms.publishRoom(room.id, { access: { mode: 'code', code: 'open-sesame', hint: '芝麻' } });
    assert.ok(rooms.hasAccessCode(room.id));
    assert.equal(rooms.accessHint(room.id), '芝麻');
    assert.ok(!rooms.checkAccess(room.id, ''));
    assert.ok(!rooms.checkAccess(room.id, 'wrong'));
    assert.ok(rooms.checkAccess(room.id, 'open-sesame'));

    const offline = await rooms.setRoomStatus(room.id, 'offline');
    assert.equal(offline.status, 'offline');
    assert.deepEqual(rooms.listPublished(), []);

    assert.ok(await rooms.removeRoom(room.id));
    assert.equal(rooms.get(room.id), null);

    // Empty publish is rejected with a stable error code.
    const empty = await rooms.createRoom({ title: '空', body: '' });
    await assert.rejects(() => rooms.publishRoom(empty.id), (e) => e.code === 'SHARE_EMPTY_ROOM');

    await fs.rm(dir, { recursive: true, force: true });
  });

  test('room store persists across restarts and keeps drafts private', async () => {
    const dir = await tmpDir();
    const first = await new ShareRooms(dir).init();
    const room = await first.createRoom({ title: '持久化', body: '<p>存下来</p>' });
    await first.publishRoom(room.id);

    const second = await new ShareRooms(dir).init();
    assert.equal(second.get(room.id).status, 'published');
    assert.equal(second.getPublished(room.id).title, '持久化');
    assert.equal(second.listPublished().length, 1);

    // Corrupt file falls back to an empty list instead of crashing.
    await fs.writeFile(path.join(dir, 'share', 'rooms.json'), '{oops', 'utf8');
    const third = await new ShareRooms(dir).init();
    assert.deepEqual(third.listAll(), []);

    await fs.rm(dir, { recursive: true, force: true });
  });
}

// ---- docs store ("创作") ----
{
  const { ShareDocs } = await loadLib('lib/share/docs.js');

  test('doc store: free-writing create/update/list/persist/remove', async () => {
    const dir = await tmpDir();
    const docs = await new ShareDocs(dir).init();

    const empty = await docs.createDoc();
    assert.equal(empty.title, '未命名文档');
    assert.equal(empty.chars, 0);
    assert.equal(empty.text, '');

    const created = await docs.createDoc({ text: '# 我的第一篇\n\n今天天气很好。\n第二行' });
    assert.equal(created.title, '我的第一篇');
    assert.equal(created.chars, '# 我的第一篇\n\n今天天气很好。\n第二行'.length);
    assert.ok(created.excerpt.includes('今天天气很好'));
    assert.equal(created.text, '# 我的第一篇\n\n今天天气很好。\n第二行');

    // List view omits the heavy text body.
    const list = docs.list();
    assert.equal(list.length, 2);
    const listed = list.find((d) => d.id === created.id);
    assert.ok(listed);
    assert.equal(listed.text, undefined);
    assert.ok(!('text' in listed));

    const updated = await docs.updateDoc(created.id, { text: '改过的开头\n\n新正文' });
    assert.equal(updated.title, '改过的开头');
    assert.equal(updated.text, '改过的开头\n\n新正文');
    assert.equal(docs.get(created.id).text, '改过的开头\n\n新正文');
    assert.equal(await docs.updateDoc('nope', { text: 'x' }), null);

    // Persistence across restarts.
    const reopened = await new ShareDocs(dir).init();
    assert.equal(reopened.get(created.id).text, '改过的开头\n\n新正文');
    assert.equal(reopened.list().length, 2);

    assert.equal(await reopened.removeDoc(created.id), true);
    assert.equal(await reopened.removeDoc(created.id), false);
    assert.equal(reopened.get(created.id), null);

    // Corrupt file falls back to an empty list instead of crashing.
    await fs.writeFile(path.join(dir, 'share', 'docs.json'), '{oops', 'utf8');
    const third = await new ShareDocs(dir).init();
    assert.deepEqual(third.list(), []);
    const renamed = await fs.readdir(path.join(dir, 'share'));
    assert.ok(renamed.some((name) => name.startsWith('docs.json.corrupt-')));

    await fs.rm(dir, { recursive: true, force: true });
  });
}

// ---- share server ----
{
  const { ShareRooms } = await loadLib('lib/share/rooms.js');
  const { ShareServer } = await loadLib('lib/share/server.js');

  async function startWithRooms(setup) {
    const dir = await tmpDir();
    const rooms = await new ShareRooms(dir).init();
    await setup(rooms);
    const server = await new ShareServer({ rooms, port: 0 }).start();
    return { server, rooms, cleanup: async () => { await server.stop(); await fs.rm(dir, { recursive: true, force: true }); } };
  }

  test('share server is health-only: no public browser pages, rooms or drafts', async () => {
    let publicId = '';
    const { server, cleanup } = await startWithRooms(async (rooms) => {
      await rooms.createRoom({ title: '草稿房', body: '<p>不可见</p>' });
      const pub = await rooms.createRoom({ title: '公开房', body: '<p>可见正文</p>' });
      const published = await rooms.publishRoom(pub.id);
      publicId = published.id;
      const off = await rooms.createRoom({ title: '下线房', body: '<p>已下线</p>' });
      await rooms.publishRoom(off.id);
      await rooms.setRoomStatus(off.id, 'offline');
    });
    try {
      const base = server.baseUrl;
      const health = await (await fetch(`${base}/health`)).text();
      assert.equal(health, 'ok');
      const indexRes = await fetch(`${base}/`);
      assert.equal(indexRes.status, 403);
      const index = await indexRes.text();
      assert.match(index, /仅限 DSH 插件内访问/);
      assert.ok(!index.includes('公开房') && !index.includes('草稿房') && !index.includes('下线房'));
      const pageRes = await fetch(`${base}/room/${publicId}`);
      assert.equal(pageRes.status, 403);
      const page = await pageRes.text();
      assert.match(page, /仅限 DSH 插件内访问/);
      assert.ok(!page.includes('可见正文'));
      assert.equal((await fetch(`${base}/room/nonexistent`)).status, 403);
      const post = await fetch(`${base}/`, { method: 'POST', body: 'x=1' });
      assert.equal(post.status, 405);
      const put = await fetch(`${base}/room/abc`, { method: 'DELETE' });
      assert.equal(put.status, 405);
    } finally { await cleanup(); }
  });

  test('share server never serves coded rooms or code forms publicly', async () => {
    let codedId = '';
    const { server, cleanup } = await startWithRooms(async (rooms) => {
      const room = await rooms.createRoom({ title: '密码房', body: '<p>秘密</p>', access: { mode: 'code', code: 'letmein', hint: '提示' } });
      const published = await rooms.publishRoom(room.id);
      codedId = published.id;
    });
    try {
      const base = server.baseUrl;

      const lockedRes = await fetch(`${base}/room/${codedId}`);
      assert.equal(lockedRes.status, 403);
      const locked = await lockedRes.text();
      assert.ok(!locked.includes('秘密') && !locked.includes('提示') && !locked.includes('密码房'));
      assert.ok(!/访问码|进入房间/.test(locked));

      const post = await fetch(`${base}/room/${codedId}`, { method: 'POST', body: 'code=letmein' });
      assert.equal(post.status, 405);

      // Even a correct ?code= in the URL only gets the static notice.
      const withCode = await fetch(`${base}/room/${codedId}?code=letmein`);
      assert.equal(withCode.status, 403);
      const body = await withCode.text();
      assert.ok(!body.includes('秘密'));
      assert.match(body, /仅限 DSH 插件内访问/);
    } finally { await cleanup(); }
  });
}

// ---- /reading/api/share/* routes via ReadingService ----
{
  const { ReadingService } = await loadLib('lib/service.js');
  const { createApiHandler } = await loadLib('lib/api.js');

  test('share routes create, publish and list rooms through the service', async () => {
    const dir = await tmpDir();
    const service = new ReadingService({ dataDir: dir, desktopBridge: false });
    const handler = createApiHandler(service);
    const call = async (method, url, body) => {
      const req = new (require('stream').Readable)({ read() {} });
      req.method = method;
      req.url = url;
      req.headers = { host: 'localhost' };
      const chunks = [];
      const res = {
        headersSent: false, writableEnded: false, destroyed: false,
        writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
        end(payload) { if (payload) chunks.push(Buffer.from(payload)); this.writableEnded = true; },
        write() { return true; },
        on() { return this; }, once() { return this; }, emit() { return true; },
        body: () => JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
      };
      if (body !== undefined) req.push(JSON.stringify(body));
      req.push(null);
      await handler(req, res);
      return { status: res.status, json: res.body() };
    };
    try {
      const created = await call('POST', '/reading/api/share/rooms', { title: '服务层房间', body: '<p>hello</p>' });
      assert.equal(created.status, 200);
      const id = created.json.room.id;
      assert.equal((await call('GET', '/reading/api/share/rooms')).json.rooms.length, 1);

      const published = await call('POST', '/reading/api/share/room/publish', { id });
      assert.equal(published.json.room.status, 'published');
      assert.equal(published.json.share.roomCount, 1);
      assert.ok(published.json.share.baseUrl.startsWith('http://127.0.0.1:'));

      const patched = await call('PATCH', '/reading/api/share/room', { id, body: '<p>更新正文</p>' });
      assert.equal(patched.json.room.draftRev, 2);

      const got = await call('GET', `/reading/api/share/room?id=${id}`);
      assert.equal(got.json.room.status, 'published');

      const offline = await call('POST', '/reading/api/share/room/offline', { id });
      assert.equal(offline.json.room.status, 'offline');

      const removed = await call('DELETE', '/reading/api/share/room', { id });
      assert.equal(removed.json.removed, true);
      assert.equal((await call('GET', '/reading/api/share/rooms')).json.rooms.length, 0);

      const missing = await call('GET', '/reading/api/share/room?id=zzz');
      assert.equal(missing.status, 404);
    } finally {
      await service.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('share routes: docs are free-writing storage and rooms publish from docs', async () => {
    const dir = await tmpDir();
    const service = new ReadingService({ dataDir: dir, desktopBridge: false });
    const handler = createApiHandler(service);
    const call = async (method, url, body) => {
      const req = new (require('stream').Readable)({ read() {} });
      req.method = method;
      req.url = url;
      req.headers = { host: 'localhost' };
      const chunks = [];
      const res = {
        headersSent: false, writableEnded: false, destroyed: false,
        writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
        end(payload) { if (payload) chunks.push(Buffer.from(payload)); this.writableEnded = true; },
        write() { return true; },
        on() { return this; }, once() { return this; }, emit() { return true; },
        body: () => JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
      };
      if (body !== undefined) req.push(JSON.stringify(body));
      req.push(null);
      await handler(req, res);
      return { status: res.status, json: res.body() };
    };
    try {
      // Create a doc with no title/summary requirements.
      const created = await call('POST', '/reading/api/share/docs', { text: '随手写的第一行\n\n还没想好标题' });
      assert.equal(created.status, 200);
      const doc = created.json.doc;
      assert.equal(doc.title, '随手写的第一行');
      assert.equal(created.json.share.docCount, 1);

      const list = await call('GET', '/reading/api/share/docs');
      assert.equal(list.json.docs.length, 1);
      assert.equal(list.json.docs[0].text, undefined);
      const got = await call('GET', `/reading/api/share/doc?id=${doc.id}`);
      assert.equal(got.json.doc.text, '随手写的第一行\n\n还没想好标题');

      // Editor autosave goes through PATCH /share/doc?id=...
      const saved = await call('PATCH', `/reading/api/share/doc?id=${doc.id}`, { text: '## 新标题\n\n更新后的正文\n\n- 要点一' });
      assert.equal(saved.status, 200);
      assert.equal(saved.json.doc.title, '新标题');
      assert.equal(saved.json.doc.text, '## 新标题\n\n更新后的正文\n\n- 要点一');

      // Publish from the doc: body is generated and snapshot stored.
      const roomRes = await call('POST', '/reading/api/share/rooms', {
        docId: doc.id, title: '', summary: '摘要', access: { mode: 'public' }, publish: true,
      });
      assert.equal(roomRes.status, 200);
      const room = roomRes.json.room;
      assert.equal(room.status, 'published');
      assert.equal(room.sourceDocId, doc.id);
      assert.equal(room.title, '新标题');
      assert.equal(service.shareRooms.getPublished(room.id).html, '<h3>新标题</h3><p>更新后的正文</p><ul><li>要点一</li></ul>');

      // The same source document cannot be turned into a second room, whether
      // the attempt publishes immediately or tries to create a draft.
      const duplicatePublish = await call('POST', '/reading/api/share/rooms', { docId: doc.id, publish: true });
      assert.equal(duplicatePublish.status, 409);
      assert.equal(duplicatePublish.json.error.code, 'CONFLICT');
      assert.match(duplicatePublish.json.error.message, new RegExp(room.id));
      assert.match(duplicatePublish.json.error.message, /同步文档/);
      assert.equal(duplicatePublish.json.error.details.roomId, room.id);
      const duplicateDraft = await call('POST', '/reading/api/share/rooms', { docId: doc.id, publish: false });
      assert.equal(duplicateDraft.status, 409);
      assert.equal(duplicateDraft.json.error.code, 'CONFLICT');
      assert.equal(service.shareRoomList().length, 1);

      // Attaching the same source document to another existing room is also rejected.
      const manual = (await call('POST', '/reading/api/share/rooms', { title: '手动房间', body: '<p>手动内容</p>' })).json.room;
      const relink = await call('PATCH', `/reading/api/share/room?id=${manual.id}`, { docId: doc.id });
      assert.equal(relink.status, 409);
      assert.equal(relink.json.error.code, 'CONFLICT');
      assert.equal(service.shareRooms.get(manual.id).sourceDocId, null);
      assert.equal((await call('DELETE', `/reading/api/share/room?id=${manual.id}`)).status, 200);

      // Editing the doc afterwards leaves the snapshot alone until re-publish.
      await call('PATCH', `/reading/api/share/doc?id=${doc.id}`, { text: '第二稿正文' });
      assert.equal(service.shareRooms.getPublished(room.id).html, '<h3>新标题</h3><p>更新后的正文</p><ul><li>要点一</li></ul>');
      const synced = await call('PATCH', `/reading/api/share/room?id=${room.id}`, { docId: doc.id });
      assert.equal(synced.status, 200);
      assert.equal(synced.json.room.status, 'published');
      assert.equal(synced.json.room.draftRev, 2);
      assert.equal(service.shareRooms.getPublished(room.id).html, '<h3>新标题</h3><p>更新后的正文</p><ul><li>要点一</li></ul>');
      await call('POST', '/reading/api/share/room/publish', { id: room.id });
      assert.equal(service.shareRooms.getPublished(room.id).html, '<p>第二稿正文</p>');

      // Unknown doc references are rejected.
      assert.equal((await call('POST', '/reading/api/share/rooms', { docId: 'missing', publish: true })).status, 404);
      assert.equal((await call('PATCH', `/reading/api/share/room?id=${room.id}`, { docId: 'missing' })).status, 404);

      // Empty docs cannot be published immediately.
      const emptyDoc = (await call('POST', '/reading/api/share/docs', { text: '' })).json.doc;
      const emptyPublish = await call('POST', '/reading/api/share/rooms', { docId: emptyDoc.id, publish: true });
      assert.equal(emptyPublish.status, 400);
      assert.equal(emptyPublish.json.error.code, 'BAD_REQUEST');

      // Draft creation from an empty doc is allowed (it just stays a draft).
      const draft = await call('POST', '/reading/api/share/rooms', { docId: emptyDoc.id });
      assert.equal(draft.status, 200);
      assert.equal(draft.json.room.status, 'draft');

      // Delete docs.
      const removedDoc = await call('DELETE', `/reading/api/share/doc?id=${doc.id}`);
      assert.equal(removedDoc.status, 200);
      assert.equal(removedDoc.json.removed, true);
      assert.equal((await call('GET', `/reading/api/share/doc?id=${doc.id}`)).status, 404);
      assert.equal((await call('DELETE', `/reading/api/share/doc?id=${doc.id}`)).status, 404);
      // Deleting the source doc does not delete the published room.
      assert.equal(service.shareRooms.getPublished(room.id).title, '新标题');
      assert.equal((await call('GET', '/reading/api/share/status')).json.share.docCount, 1);
    } finally {
      await service.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}
