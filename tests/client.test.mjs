import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'client', 'client.js'), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));

function loadClient() {
  let definition = null;
  let appended = null;
  const styleNode = { id: '', textContent: '' };
  const document = {
    getElementById() { return null; },
    createElement() { return { id: '', textContent: '' }; },
    head: { appendChild(node) { appended = node; } },
  };
  const React = {
    createElement(type, props) { return { type, props: props || {} }; },
    useState() { return [undefined, () => {}]; },
    useEffect() {},
    useRef() { return { current: null }; },
    useMemo(fn) { return fn(); },
    useCallback(fn) { return fn; },
  };
  const window = { __ModuleLoader__: { load(def) { definition = def; } } };
  vm.runInNewContext(source, { window, document, console, setTimeout, clearTimeout });
  assert.ok(definition, 'module definition captured');
  assert.equal(definition.id, 'uselessplugin-reading');
  const module = definition.factory((name) => {
    if (name === 'react') return React;
    throw new Error('unexpected require: ' + name);
  });
  return { module, appended, document, React, styleNode };
}

test('client bundle loads, injects scoped CSS and exposes DSH slot entries', () => {
  const { module, appended, document } = loadClient();
  assert.ok(appended, 'style element appended');
  assert.equal(appended.id, 'uselessplugin-reading-styles');
  assert.match(appended.textContent, /\.rlg-root/);
  assert.match(appended.textContent, /\.rlg-hidden\s*\{\s*display:\s*none\s*!important;/);
  assert.match(appended.textContent, /\.rlg-category-picker-list/);
  assert.match(source, /按分类搜索/);
  assert.match(source, /结束搜索/);
  assert.deepEqual(plain(module.inject), ['slots']);

  const calls = [];
  const ctx = {
    slots: {
      inject(name, fn) { calls.push(name); const off = fn(); assert.equal(typeof off, 'function'); },
      register(meta, component) { calls.push({ meta, component }); return () => {}; },
    },
  };
  module.apply(ctx);
  const regs = calls.filter((entry) => typeof entry === 'object');
  assert.equal(calls[0], 'main');
  assert.equal(calls[2], 'sidebar.panellist');
  assert.equal(regs.length, 2);
  assert.equal(regs[0].meta.name, 'main');
  assert.equal(regs[0].meta.key, 'uselessplugin-reading');
  assert.equal(regs[1].meta.name, 'sidebar.panellist');
  assert.equal(regs[1].meta.id, 'uselessplugin-reading');
  assert.equal(regs[1].meta.label, '阅读');
  const icon = regs[1].component({ size: 16, active: true });
  assert.equal(icon.props.role, 'img');
  assert.equal(icon.props['aria-label'], '阅读');
});

test('client bundle exposes request-shaping helpers used by every view', () => {
  const { module } = loadClient();
  const p = module.__protocol;
  assert.equal(p.panelId, 'uselessplugin-reading');
  assert.deepEqual(plain(p.bookRequest({ bookRef: 'ref-1', bookId: 'id-1', sourceId: 's1', bookUrl: 'https://x/b' })), { bookRef: 'ref-1' });
  assert.deepEqual(plain(p.bookRequest({ bookId: 'id-1' })), { bookId: 'id-1' });
  assert.deepEqual(plain(p.bookRequest({ bookId: 'id-1', sourceId: 's1', bookUrl: 'https://x/b' })), { sourceId: 's1', bookUrl: 'https://x/b' });
  assert.deepEqual(plain(p.bookRequest({ sourceId: 's1' })), {});
  const add = p.shelfAddRequest({ sourceId: 's1', bookUrl: 'https://x/b', name: '书', author: '作者', junk: 'ignored' });
  assert.deepEqual(plain(add), { sourceId: 's1', bookUrl: 'https://x/b', snapshot: { sourceId: 's1', bookUrl: 'https://x/b', name: '书', author: '作者' } });
  assert.equal(p.snapshotOf({ name: 'A', empty: '', coverUrl: null }).name, 'A');
  assert.equal(p.clampPercent('not-a-number'), 0);
  assert.equal(p.clampPercent(150), 100);
  assert.equal(p.clampPercent(-3), 0);
});

test('bundle contains no optional-chaining or JSX syntax and keeps the module wrapper', () => {
  assert.match(source, /window\.__ModuleLoader__\.load\(\{/);
  assert.doesNotMatch(source, /<\/style>|<\/script>/i);
  assert.doesNotMatch(source, /\?\./);
});

test('share plaza: copied room info is searchable and rooms sort by publish time, likes and comments', () => {
  const { module } = loadClient();
  const share = module.__share;
  assert.ok(share, 'share helpers exported');
  const rooms = [
    { id: 'aa11', title: '甲文章', summary: '简介一', likeCount: 2, commentCount: 5, publishedAt: '2026-01-01T00:00:00Z' },
    { id: 'bb22', title: '乙文章', summary: '简介二', likeCount: 9, commentCount: 1, publishedAt: '2026-01-03T00:00:00Z' },
    { id: 'cc33', title: '丙文章', summary: '简介三', likeCount: 2, commentCount: 9, publishedAt: '2026-01-02T00:00:00Z' },
  ];
  const info = share.roomInfoText(rooms[1]);
  assert.match(info, /《乙文章》/);
  assert.match(info, /房间号：bb22/);
  assert.equal(share.roomForSourceDoc([{ id: 'room-1', sourceDocId: 'doc-1' }], 'doc-1').id, 'room-1');
  assert.equal(share.roomForSourceDoc([{ id: 'room-1', sourceDocId: 'doc-1' }], 'doc-2'), null);
  assert.equal(share.roomForSourceDoc(null, 'doc-1'), null);
  assert.match(source, /同一篇文档只能对应一个房间/);
  assert.match(source, /不能重复新建/);
  assert.equal(share.parseDiscoverQuery(info).id, 'bb22');
  assert.deepEqual(plain(share.filterDiscoverRooms(rooms, info).map((r) => r.id)), ['bb22']);
  assert.deepEqual(plain(share.filterDiscoverRooms(rooms, '《甲文章》\n在 DSH「无用插件-阅读」→「分享台」→「广场」内阅读。').map((r) => r.id)), ['aa11']);
  assert.deepEqual(plain(share.filterDiscoverRooms(rooms, '简介三').map((r) => r.id)), ['cc33']);
  assert.deepEqual(plain(share.filterDiscoverRooms(rooms, 'cc33').map((r) => r.id)), ['cc33']);
  assert.deepEqual(plain(share.filterDiscoverRooms(rooms, '').length), 3);
  assert.deepEqual(plain(share.sortDiscoverRooms(rooms, 'published').map((r) => r.id)), ['bb22', 'cc33', 'aa11']);
  assert.deepEqual(plain(share.sortDiscoverRooms(rooms, 'oldest').map((r) => r.id)), ['aa11', 'cc33', 'bb22']);
  assert.deepEqual(plain(share.sortDiscoverRooms(rooms, 'likes').map((r) => r.id)), ['bb22', 'cc33', 'aa11']);
  assert.deepEqual(plain(share.sortDiscoverRooms(rooms, 'comments').map((r) => r.id)), ['cc33', 'aa11', 'bb22']);
  assert.deepEqual(rooms.map((r) => r.id), ['aa11', 'bb22', 'cc33'], 'sorting does not mutate source list');
  assert.match(source, /var DISCOVER_AUTO_REFRESH_MS = 20000;/);
  assert.match(source, /setInterval\(function \(\) \{/);
  assert.match(source, /搜索房间标题、摘要或房间号/);
});
