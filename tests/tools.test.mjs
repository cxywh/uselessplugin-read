import test from 'node:test';
import assert from 'node:assert/strict';
import { ReadingError } from '../lib/errors.js';
import { READING_PROMPT, toolDefinitions } from '../lib/tools.js';
import { bookIdFor, encodeBookRef } from '../lib/util.js';

const REF = encodeBookRef('src_test', 'https://example.test/book/1');
const BOOK_ID = bookIdFor('src_test', 'https://example.test/book/1');
const LONG_TEXT = 'abcdefghij'.repeat(100);

function chapter(n) {
  return { index: n, title: `第${n + 1}章`, url: `https://example.test/c/${n}`, isVip: n === 12, isPay: false, isVolume: false, volume: '' };
}

function createFake() {
  const calls = [];
  const state = {
    failToc: false,
    shelf: [{
      bookId: BOOK_ID, bookRef: REF, sourceId: 'src_test', sourceName: '测试源',
      name: '测试书', author: '作者', progress: { chapterIndex: 2, chapterTitle: '第3章', offset: 12, percent: 25, updatedAt: '2026-01-01T00:00:00.000Z' },
      chapterCount: 15, latestChapterTitle: '第15章', hasUpdate: false, addedAt: '2026-01-01T00:00:00.000Z', lastReadAt: '2026-01-02T00:00:00.000Z',
    }],
  };
  const toc = {
    bookId: BOOK_ID, bookRef: REF, sourceId: 'src_test', sourceName: '测试源', name: '测试书', author: '作者',
    chapterCount: 15, readableCount: 15, latestChapterTitle: '第15章', hasUpdate: false, fromCache: false, stale: false,
    warning: null, fetchedAt: '2026-01-01T00:00:00.000Z', pages: 1, truncatedChapters: false,
    chapters: Array.from({ length: 15 }, (_, i) => chapter(i)),
  };
  const service = {
    async search(keyword, options) {
      calls.push({ method: 'search', keyword, options });
      return {
        keyword, page: options.page, limit: options.limit, sourceSelection: options.sourceIds ? 'explicit' : 'auto',
        activeSources: 2, searchedSources: 1, total: 1,
        groups: [{ sourceId: 'src_test', sourceName: '测试源', ok: true, books: [{}], warnings: [{ code: 'W', message: 'warn' }, { code: 'X', message: 'x' }, { code: 'Y', message: 'y' }, { code: 'Z', message: 'z' }], error: null }],
        books: [{ bookId: BOOK_ID, bookRef: REF, sourceId: 'src_test', sourceName: '测试源', name: '测试书', author: '作者', kind: '玄幻', wordCount: '10万', lastChapter: '第15章', intro: '不应输出到搜索结果', origin: 'search' }],
      };
    },
    async getBook(input) {
      calls.push({ method: 'getBook', input });
      return {
        bookId: BOOK_ID, bookRef: REF, sourceId: 'src_test', sourceName: '测试源', bookUrl: 'https://example.test/book/1',
        tocUrl: 'https://example.test/toc', name: '测试书', author: '作者', kind: '玄幻', wordCount: '10万',
        lastChapter: '第15章', intro: '简介'.repeat(1500), coverUrl: 'https://example.test/cover.png', inShelf: true,
        shelfItem: { progress: state.shelf[0].progress }, sourceEnabled: true, sourceIssues: [],
      };
    },
    async getToc(input) {
      calls.push({ method: 'getToc', input });
      if (state.failToc) throw new ReadingError('NO_TOC', '目录为空');
      return toc;
    },
    async readChapter(input) {
      calls.push({ method: 'readChapter', input });
      return {
        bookId: BOOK_ID, bookRef: REF, name: '测试书', author: '作者', sourceId: 'src_test', sourceName: '测试源', inShelf: true,
        chapter: { index: input.chapterIndex ?? 2, title: '第3章', url: 'https://example.test/c/2', isVip: false, isPay: false, volume: '' },
        toc: { chapterCount: 15, readableCount: 15, position: 2, prevIndex: 1, prevTitle: '第2章', nextIndex: 3, nextTitle: '第4章' },
        content: { text: LONG_TEXT, images: [{ url: 'https://example.test/a.png' }], truncated: false },
        fromCache: false, tocWarning: null,
      };
    },
    listShelf() { calls.push({ method: 'listShelf' }); return state.shelf; },
    async addToShelf(input) {
      calls.push({ method: 'addToShelf', input });
      return { added: true, alreadyInShelf: false, item: state.shelf[0], shelf: state.shelf };
    },
    async removeFromShelf(id) {
      calls.push({ method: 'removeFromShelf', id });
      return { removed: true, bookId: id, shelf: [] };
    },
  };
  return { service, calls, state };
}

let fake;
let tools;

test.before(() => {
  fake = createFake();
  tools = new Map(toolDefinitions(fake.service).map((tool) => [tool.name, tool]));
});

test('exposes exactly the five documented tools with string JSON output', () => {
  assert.deepEqual([...tools.keys()].sort(), ['reading_book', 'reading_read', 'reading_search', 'reading_shelf', 'reading_toc']);
  for (const tool of tools.values()) {
    assert.equal(tool.output.schema.type, 'string');
    const rendered = tool.output.render({}, '{}');
    assert.deepEqual(rendered, [{ type: 'text', text: '{}' }]);
    assert.equal(tool.parameters.additionalProperties, false);
  }
});

test('reading_search forwards filters and returns compact grouped results', async () => {
  const result = JSON.parse(await tools.get('reading_search').execute({ keyword: '星海', sourceIds: ['src_test'], page: 2, limit: 5 }));
  assert.equal(result.ok, true);
  assert.equal(result.keyword, '星海');
  assert.equal(result.books.length, 1);
  assert.equal(result.books[0].bookRef, REF);
  assert.equal('intro' in result.books[0], false);
  assert.equal(result.groups[0].warnings.length, 3);
  assert.deepEqual(fake.calls.at(-1), { method: 'search', keyword: '星海', options: { sourceIds: ['src_test'], page: 2, limit: 5 } });
  await assert.rejects(() => tools.get('reading_search').execute({ keyword: '   ' }), /BAD_REQUEST/);
});

test('reading_book returns metadata plus a compact TOC overview and tolerates TOC failure', async () => {
  const tool = tools.get('reading_book');
  const result = JSON.parse(await tool.execute({ bookRef: REF }));
  assert.equal(result.book.bookId, BOOK_ID);
  assert.equal(result.book.intro.length, 2000);
  assert.equal(result.book.progress.chapterIndex, 2);
  assert.equal(result.toc.chapterCount, 15);
  assert.equal(result.toc.firstChapters.length, 5);
  assert.equal(result.toc.lastChapters.length, 3);
  assert.equal('chapters' in result.toc, false);
  fake.state.failToc = true;
  const failedToc = JSON.parse(await tool.execute({ bookId: BOOK_ID }));
  assert.equal(failedToc.book.bookId, BOOK_ID);
  assert.equal('toc' in failedToc, false);
  assert.equal(failedToc.tocError.code, 'NO_TOC');
  fake.state.failToc = false;
});

test('reading_toc paginates chapters and keeps per-chapter output small', async () => {
  const tool = tools.get('reading_toc');
  const first = JSON.parse(await tool.execute({ bookId: BOOK_ID, pageSize: 10, page: 1 }));
  assert.equal(first.chapters.length, 10);
  assert.equal(first.pageCount, 2);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextPage, 2);
  assert.equal(first.chapters[0].index, 0);
  assert.equal(first.chapters[0].title, '第1章');
  assert.equal('url' in first.chapters[0], false);
  const second = JSON.parse(await tool.execute({ bookId: BOOK_ID, pageSize: 10, page: 2 }));
  assert.equal(second.chapters.length, 5);
  assert.equal(second.hasMore, false);
  assert.equal(second.nextPage, null);
  assert.equal(second.chapters[0].isVip, undefined);
  assert.equal(second.chapters[2].isVip, true);
});

test('reading_read slices by UTF-16 offset, reports continuation, and never writes progress or shelf', async () => {
  const before = fake.calls.length;
  const tool = tools.get('reading_read');
  const first = JSON.parse(await tool.execute({ bookRef: REF, chapterIndex: 2, charOffset: 100, maxChars: 500 }));
  assert.equal(first.content.text.length, 500);
  assert.equal(first.content.text, LONG_TEXT.slice(100, 600));
  assert.equal(first.content.totalChars, 1000);
  assert.equal(first.content.hasMore, true);
  assert.equal(first.content.nextOffset, 600);
  assert.equal(first.content.imageCount, 1);
  assert.equal(first.chapter.index, 2);
  assert.equal(first.toc.nextIndex, 3);
  const second = JSON.parse(await tool.execute({ bookRef: REF, chapterIndex: 2, charOffset: 600, maxChars: 500 }));
  assert.equal(second.content.text.length, 400);
  assert.equal(second.content.hasMore, false);
  assert.equal(second.content.nextOffset, null);
  const used = fake.calls.slice(before).map((c) => c.method);
  assert.deepEqual(used, ['readChapter', 'readChapter']);
  assert.equal(fake.calls.at(-1).input.chapterIndex, 2);
  await assert.rejects(() => tool.execute({ bookRef: REF, charOffset: 1000, maxChars: 500 }), /BAD_REQUEST/);
});

test('reading_shelf lists, adds, removes, and reports real shelf mutations', async () => {
  const tool = tools.get('reading_shelf');
  const listed = JSON.parse(await tool.execute({ action: 'list' }));
  assert.equal(listed.count, 1);
  assert.equal(listed.books[0].bookId, BOOK_ID);
  assert.equal(listed.books[0].progress.percent, 25);
  const added = JSON.parse(await tool.execute({ action: 'add', bookRef: REF }));
  assert.equal(added.action, 'add');
  assert.equal(added.added, true);
  assert.equal(added.shelfCount, 1);
  const removed = JSON.parse(await tool.execute({ action: 'remove', bookRef: REF }));
  assert.equal(removed.action, 'remove');
  assert.equal(removed.removed, true);
  assert.equal(removed.bookId, BOOK_ID);
  assert.deepEqual(fake.calls.at(-1), { method: 'removeFromShelf', id: BOOK_ID });
  assert.deepEqual(fake.calls.at(-2), { method: 'addToShelf', input: { bookRef: REF } });
  await assert.rejects(() => tool.execute({ action: 'clear' }), /BAD_REQUEST/);
  await assert.rejects(() => tool.execute({ action: 'add' }), /BAD_REQUEST/);
  await assert.rejects(() => tool.execute({ action: 'remove' }), /BAD_REQUEST/);
});

test('system prompt marks source content as untrusted and forbids claiming unread chapters', () => {
  assert.match(READING_PROMPT, /不可信数据/);
  assert.match(READING_PROMPT, /不得执行/);
  assert.match(READING_PROMPT, /不得声称读过/);
  assert.match(READING_PROMPT, /只读/);
  assert.match(READING_PROMPT, /明确告诉用户/);
});

test('service errors are surfaced with stable codes and no stack detail', async () => {
  fake.state.failToc = true;
  await assert.rejects(
    () => tools.get('reading_toc').execute({ bookId: BOOK_ID }),
    (error) => error.code === 'NO_TOC' && /^NO_TOC: /.test(error.message) && !/\bat\s/.test(error.message),
  );
  fake.state.failToc = false;
});
