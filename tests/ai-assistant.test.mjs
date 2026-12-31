import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ReadingService } from '../lib/service.js';
import { createApiHandler } from '../lib/api.js';
import { AI_TOOL_NAMES, aiStatus, validateAiMessages } from '../lib/ai.js';
import { normalizeAppearance } from '../lib/evolution.js';
import { listenSafe } from './safe-listen.mjs';

async function startApi(service) {
  const server = http.createServer(createApiHandler(service));
  await listenSafe(server);
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function jsonRequest(base, method, route, body) {
  const response = await fetch(`${base}/reading/api${route}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json();
  return { status: response.status, payload };
}

test('chapter annotations persist through the API and validate their input', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reading-ann-'));
  let service = new ReadingService({ dataDir, desktopBridge: false });
  await service.init();
  const { server, base } = await startApi(service);
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await service.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  const created = await jsonRequest(base, 'POST', '/annotations', {
    bookId: 'bk_ann', chapterIndex: 2, chapterTitle: '第二章',
    quote: '选中的原文', note: '我的想法', color: 'green',
    startParagraph: 1, startOffset: 2, endParagraph: 1, endOffset: 6,
  });
  assert.equal(created.status, 200);
  const annotation = created.payload.annotation;
  assert.equal(annotation.bookId, 'bk_ann');
  assert.equal(annotation.chapterTitle, '第二章');
  assert.equal(annotation.color, 'green');
  assert.equal(annotation.note, '我的想法');

  const listed = await jsonRequest(base, 'GET', '/annotations?bookId=bk_ann&chapterIndex=2');
  assert.equal(listed.status, 200);
  assert.equal(listed.payload.annotations.length, 1);
  assert.equal(listed.payload.annotations[0].id, annotation.id);
  const otherChapter = await jsonRequest(base, 'GET', '/annotations?bookId=bk_ann&chapterIndex=3');
  assert.equal(otherChapter.payload.annotations.length, 0);

  const updated = await jsonRequest(base, 'PATCH', '/annotations', {
    id: annotation.id, note: '修改后的想法', color: 'purple',
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.payload.annotation.note, '修改后的想法');
  assert.equal(updated.payload.annotation.color, 'purple');

  const badColor = await jsonRequest(base, 'PATCH', '/annotations', { id: annotation.id, color: 'black' });
  assert.equal(badColor.status, 400);
  assert.equal(badColor.payload.error.code, 'BAD_REQUEST');
  const emptyQuote = await jsonRequest(base, 'POST', '/annotations', {
    bookId: 'bk_ann', chapterIndex: 0, quote: '   ', startParagraph: 0, startOffset: 0, endParagraph: 0, endOffset: 1,
  });
  assert.equal(emptyQuote.status, 400);

  await service.close();
  await new Promise((resolve) => server.close(resolve));
  service = new ReadingService({ dataDir, desktopBridge: false });
  await service.init();
  const afterRestart = service.listAnnotations({ bookId: 'bk_ann', chapterIndex: 2 });
  assert.equal(afterRestart.length, 1);
  assert.equal(afterRestart[0].note, '修改后的想法');
  await service.deleteAnnotation(annotation.id);
  assert.equal(service.listAnnotations({ bookId: 'bk_ann' }).length, 0);
});

test('AI message validation rejects empty, oversized and unsupported roles', () => {
  assert.throws(() => validateAiMessages([]), /非空/);
  assert.throws(() => validateAiMessages([{ role: 'system', content: 'x' }]), /user\/assistant/);
  assert.throws(() => validateAiMessages([{ role: 'user', content: 'x'.repeat(6001) }]), /过长/);
  assert.deepEqual(validateAiMessages([{ role: 'user', content: ' 你好 ' }]), [{ role: 'user', content: '你好' }]);
});

test('reading assistant is unavailable without a resolved default model', () => {
  assert.equal(aiStatus(null).available, false);
  assert.equal(aiStatus({ llm: {} }).available, false);
  assert.deepEqual(aiStatus(null).tools, [...AI_TOOL_NAMES]);
  assert.deepEqual([...AI_TOOL_NAMES], [
    'reading_search', 'reading_book', 'reading_shelf', 'reading_annotations',
    'reading_theme', 'reading_plugin_dev', 'reading_toolsmith', 'reading_share',
  ]);
});

function fakeRuntime(onRound) {
  const rounds = [];
  return {
    rounds,
    runtime: {
      agentDefaultModel: { currentSelection: () => ({ provider: 'test-provider', model: 'reader-test' }) },
      llm: {
        async prepareCall(config) {
          const round = rounds.length;
          rounds.push({ config, options: null });
          return {
            config: { ...config },
            stream(options) {
              rounds[round].options = options;
              return onRound(round, options);
            },
          };
        },
      },
    },
  };
}

async function* chunks(list) {
  for (const item of list) yield item;
}

test('AI assistant runs a private tool loop and can create an annotation through reading_annotations', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reading-ai-'));
  const service = new ReadingService({ dataDir, desktopBridge: false });
  await service.init();
  t.after(async () => {
    await service.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const { runtime, rounds } = fakeRuntime((round, options) => {
    if (round === 0) {
      assert.equal(options.provider, 'test-provider');
      assert.equal(options.model, 'reader-test');
      assert.match(options.system, /只能使用本次请求提供的插件阅读工具/);
      assert.deepEqual(options.tools.map((tool) => tool.name), [...AI_TOOL_NAMES]);
      return chunks([
        { type: 'text-delta', text: '我先添加一条批注。' },
        { type: 'block-end', index: 0, block: { type: 'text', text: '我先添加一条批注。' } },
        {
          type: 'block-end', index: 1, block: {
            type: 'tool-call', id: 'call_1', name: 'reading_annotations',
            arguments: JSON.stringify({
              action: 'create', bookId: 'bk_ai', chapterIndex: 1, chapterTitle: '第一章',
              quote: '某段原文', note: 'AI 批注', color: 'blue',
              startParagraph: 0, startOffset: 0, endParagraph: 0, endOffset: 4,
            }),
          },
        },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]);
    }
    const toolMessage = options.messages.at(-1);
    assert.equal(toolMessage.role, 'tool');
    assert.equal(toolMessage.toolCallId, 'call_1');
    assert.equal(toolMessage.isError, false);
    assert.equal(options.messages.at(-2).content.some((block) => block.type === 'tool-call' && block.id === 'call_1'), true);
    return chunks([
      { type: 'text-delta', text: '已添加批注。' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '已添加批注。' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]);
  });
  service.setAiRuntime(runtime);
  assert.equal(service.aiStatus().available, true);
  assert.equal(service.aiStatus().model.provider, 'test-provider');

  const events = [];
  const result = await service.aiChat({
    messages: [{ role: 'user', content: '在第一章加一条批注' }],
    context: { book: { bookId: 'bk_ai', name: '测试书' } },
  }, { onEvent: (event) => events.push(event) });
  assert.equal(result.type, 'done');
  assert.equal(result.text, '已添加批注。');
  assert.equal(rounds.length, 2);
  assert.equal(events.filter((event) => event.type === 'delta').map((event) => event.text).join(''), '我先添加一条批注。已添加批注。');
  assert.deepEqual(events.filter((event) => event.type === 'tool'), [
    { type: 'tool', id: 'call_1', name: 'reading_annotations', status: 'running' },
    { type: 'tool', id: 'call_1', name: 'reading_annotations', status: 'done' },
  ]);
  const annotations = service.listAnnotations({ bookId: 'bk_ai', chapterIndex: 1 });
  assert.equal(annotations.length, 1);
  assert.equal(annotations[0].note, 'AI 批注');
  assert.equal(annotations[0].color, 'blue');
  assert.equal(annotations[0].chapterTitle, '第一章');
});

test('AI assistant rejects tools outside the plugin allow-list and streams over the HTTP API', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reading-ai-http-'));
  const service = new ReadingService({ dataDir, desktopBridge: false });
  await service.init();
  const { server, base } = await startApi(service);
  t.after(async () => {
    await service.close();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  const unavailable = await jsonRequest(base, 'POST', '/ai/chat', { messages: [{ role: 'user', content: '你好' }] });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.payload.error.code, 'AI_UNAVAILABLE');

  const { runtime, rounds } = fakeRuntime((round, options) => {
    if (round === 0) {
      return chunks([
        {
          type: 'block-end', index: 0, block: {
            type: 'tool-call', id: 'call_bad', name: 'workspace_read_file',
            arguments: JSON.stringify({ path: 'secret.txt' }),
          },
        },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]);
    }
    assert.equal(options.messages.at(-1).role, 'tool');
    assert.equal(options.messages.at(-1).isError, true);
    assert.match(options.messages.at(-1).content[0].text, /只能使用插件提供的阅读工具/);
    return chunks([
      { type: 'text-delta', text: '我只能使用插件内的阅读工具。' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '我只能使用插件内的阅读工具。' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]);
  });
  service.setAiRuntime(runtime);
  const status = await jsonRequest(base, 'GET', '/ai/status');
  assert.equal(status.payload.available, true);
  assert.equal(status.payload.model.model, 'reader-test');
  const response = await fetch(`${base}/reading/api/ai/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
    body: JSON.stringify({ messages: [{ role: 'user', content: '读取工作区文件' }] }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /ndjson/);
  const events = (await response.text()).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).text, '我只能使用插件内的阅读工具。');
  assert.equal(events.some((event) => event.type === 'tool' && event.name === 'workspace_read_file'), true);
  assert.equal(rounds.length, 2);
});

test('client bundle includes reader annotations and the plugin-private assistant', async () => {
  const bundle = await fs.readFile(new URL('../client/client.js', import.meta.url), 'utf8');
  for (const marker of ['rlg-ann-editor', 'rlg-ann-highlight', 'rlg-assistant', '/ai/chat', '/ai/status', '/annotations', 'renderAnnotationEditor', 'AssistantView', '仅供娱乐', 'https://github.com/rimvoid/legado']) {
    assert.equal(bundle.includes(marker), true, `client bundle missing ${marker}`);
  }
});

test('plugin appearance tokens normalize, persist and are served through the API', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reading-appearance-'));
  const service = new ReadingService({ dataDir, desktopBridge: false });
  await service.init();
  const { server, base } = await startApi(service);
  t.after(async () => {
    await service.close();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  assert.throws(() => normalizeAppearance({ accent: 'red' }), /颜色/);
  assert.throws(() => normalizeAppearance({ unknown: '#ffffff' }), /未知/);
  const appearance = await service.updateAppearance({ accent: '#0f766e', bg: '#f0fdfa' });
  assert.equal(appearance.accent, '#0f766e');
  assert.equal(appearance.bg, '#f0fdfa');
  assert.equal(appearance.onAccent, '#ffffff');
  assert.equal(service.evolutionState().appearance.bg, '#f0fdfa');
  assert.equal(service.listEvolvedTools().length, 0);

  const got = await jsonRequest(base, 'GET', '/appearance');
  assert.equal(got.status, 200);
  assert.equal(got.payload.appearance.accent, '#0f766e');
  const patched = await jsonRequest(base, 'PATCH', '/appearance', { appearance: { accent: '#b45309' } });
  assert.equal(patched.status, 200);
  assert.equal(patched.payload.appearance.accent, '#b45309');
  assert.equal(patched.payload.appearance.bg, '#f0fdfa');
  assert.equal(patched.payload.bootstrap.settings.appearance.accent, '#b45309');
  const bad = await jsonRequest(base, 'PATCH', '/appearance', { appearance: { accent: 'orange' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.payload.error.code, 'BAD_REQUEST');
  const reset = await jsonRequest(base, 'PATCH', '/appearance', { reset: true });
  assert.equal(reset.status, 200);
  assert.deepEqual(reset.payload.appearance, {});
});

test('AI assistant creates and calls a sandboxed custom tool that changes plugin appearance', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reading-ai-evolve-'));
  const service = new ReadingService({ dataDir, desktopBridge: false });
  await service.init();
  t.after(async () => {
    await service.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const code = [
    "var color = input.ambient === 'teal' ? '#0f766e' : '#b45309';",
    'return { result: { appliedColor: color }, effects: [{ type: "appearance.set", patch: { accent: color } }] };',
  ].join('\n');
  const { runtime, rounds } = fakeRuntime((round, options) => {
    if (round === 0) {
      assert.equal(options.tools.some((tool) => tool.name === 'reading_custom_warm_theme'), false);
      return chunks([
        {
          type: 'block-end', index: 0, block: {
            type: 'tool-call', id: 'call_create', name: 'reading_toolsmith',
            arguments: JSON.stringify({
              action: 'create', name: 'reading_custom_warm_theme',
              description: '把插件强调色调成琥珀或青绿，用于演示插件内自定义工具。',
              parameters: {
                type: 'object',
                properties: { ambient: { type: 'string', enum: ['amber', 'teal'], description: '配色方向' } },
                required: ['ambient'],
              },
              code,
            }),
          },
        },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]);
    }
    if (round === 1) {
      assert.equal(options.tools.some((tool) => tool.name === 'reading_custom_warm_theme'), true);
      assert.equal(options.messages.at(-1).isError, false);
      return chunks([
        {
          type: 'block-end', index: 0, block: {
            type: 'tool-call', id: 'call_theme', name: 'reading_theme',
            arguments: JSON.stringify({ action: 'get' }),
          },
        },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]);
    }
    if (round === 2) {
      assert.equal(options.messages.at(-1).isError, false);
      assert.match(options.messages.at(-1).content[0].text, /appearance/);
      return chunks([
        {
          type: 'block-end', index: 0, block: {
            type: 'tool-call', id: 'call_custom', name: 'reading_custom_warm_theme',
            arguments: JSON.stringify({ ambient: 'teal' }),
          },
        },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]);
    }
    assert.equal(options.messages.at(-1).isError, false);
    assert.match(options.messages.at(-1).content[0].text, /appliedColor/);
    return chunks([
      { type: 'text-delta', text: '已用插件内自定义工具把强调色调成青绿。' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '已用插件内自定义工具把强调色调成青绿。' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]);
  });
  service.setAiRuntime(runtime);
  const events = [];
  const result = await service.aiChat(
    { messages: [{ role: 'user', content: '把插件主题改成青绿色' }] },
    { onEvent: (event) => events.push(event) },
  );
  assert.equal(result.type, 'done');
  assert.equal(rounds.length, 4);
  assert.equal(service.getAppearance().accent, '#0f766e');
  assert.equal(service.getAppearance().onAccent, '#ffffff');
  assert.equal(service.listEvolvedTools().length, 1);
  assert.equal(service.listEvolvedTools()[0].name, 'reading_custom_warm_theme');
  assert.equal(service.aiStatus().tools.includes('reading_custom_warm_theme'), true);
  assert.equal(events.filter((event) => event.type === 'ui' && event.action === 'refresh').length, 1);
  assert.equal(events.at(-1).type, 'done');
});

test('AI assistant drafts, publishes and manages share rooms through reading_share', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reading-ai-share-'));
  const service = new ReadingService({ dataDir, desktopBridge: false, shareSettings: { autoStart: false } });
  await service.init();
  t.after(async () => {
    await service.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const { runtime, rounds } = fakeRuntime((round, options) => {
    if (round === 0) {
      assert.equal(options.tools.some((tool) => tool.name === 'reading_share'), true);
      return chunks([
        {
          type: 'block-end', index: 0, block: {
            type: 'tool-call', id: 'call_draft', name: 'reading_share',
            arguments: JSON.stringify({
              action: 'create', title: '夜航书摘', summary: '三段夜读笔记',
              body: '<h2>引子</h2><p>第一段文字。</p><script>alert(1)</script>',
            }),
          },
        },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]);
    }
    if (round === 1) {
      assert.equal(options.messages.at(-1).isError, false);
      assert.match(options.messages.at(-1).content[0].text, /draft/);
      return chunks([
        {
          type: 'block-end', index: 0, block: {
            type: 'tool-call', id: 'call_pub', name: 'reading_share',
            arguments: JSON.stringify({ action: 'publish', id: JSON.parse(options.messages.at(-1).content[0].text).room.id }),
          },
        },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]);
    }
    assert.equal(options.messages.at(-1).isError, false);
    assert.match(options.messages.at(-1).content[0].text, /published/);
    return chunks([
      { type: 'text-delta', text: '已发布到分享台。' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '已发布到分享台。' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]);
  });
  service.setAiRuntime(runtime);
  const result = await service.aiChat({ messages: [{ role: 'user', content: '写一篇夜读笔记发到分享台' }] });
  assert.equal(result.type, 'done');
  assert.equal(rounds.length, 3);
  const rooms = service.shareRoomList();
  assert.equal(rooms.length, 1);
  const room = rooms[0];
  assert.equal(room.status, 'published');
  assert.equal(room.title, '夜航书摘');
  assert.equal(room.body.includes('<script>'), false);
  assert.equal(room.body.includes('第一段文字'), true);
  assert.equal(room.publishedRev, 1);
});

test('plugin dev evolver edits only plugin source, snapshots and rolls back, and runs build/check', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'reading-evo-root-'));
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reading-evo-data-'));
  await fs.mkdir(path.join(root, 'client', 'parts'), { recursive: true });
  await fs.mkdir(path.join(root, 'scripts'), { recursive: true });
  await fs.mkdir(path.join(root, 'tests'), { recursive: true });
  await fs.mkdir(path.join(root, 'docs'), { recursive: true });
  await fs.writeFile(path.join(root, 'client', 'parts', 'sample.js'), "var color = 'blue';\n");
  await fs.writeFile(path.join(root, 'scripts', 'build-client.mjs'), "import fs from 'node:fs'; const src = fs.readFileSync('client/parts/sample.js','utf8'); fs.writeFileSync('client/client.js', src); console.log('built');\n");
  await fs.writeFile(path.join(root, 'tests', 'sample.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('sample', () => assert.equal(1, 1));\n");
  await fs.writeFile(path.join(root, 'README.md'), '# sample\n');
  const service = new ReadingService({ dataDir, pluginRoot: root, desktopBridge: false });
  await service.init();
  t.after(async () => {
    await service.close();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  const info = await service.evolver.inspect();
  assert.equal(info.ok, true);
  assert.equal(info.files.includes('client/parts/sample.js'), true);
  const listing = await service.evolver.listFilesAction();
  assert.equal(listing.files.find((file) => file.path === 'client/parts/sample.js').writable, true);
  assert.equal(listing.files.find((file) => file.path === 'README.md').writable, true);
  await assert.rejects(() => service.evolver.writeFile({ path: 'package.json', content: '{}' }), /只允许访问|不允许修改/);
  await assert.rejects(() => service.evolver.writeFile({ path: '../outside.js', content: 'x' }), /离开插件目录/);
  await assert.rejects(() => service.evolver.writeFile({ path: 'client/client.js', content: 'x' }), /构建产物/);

  const edit = await service.evolver.replaceInFile({
    path: 'client/parts/sample.js', find: "color = 'blue'", replace: "color = 'green'",
  });
  assert.equal(edit.ok, true);
  assert.equal(edit.changed, true);
  assert.equal(edit.scope, 'client');
  assert.equal(edit.requiresPageReload, true);
  assert.match(edit.snapshotId, /^s_/);
  assert.equal((await fs.readFile(path.join(root, 'client', 'parts', 'sample.js'), 'utf8')).includes('green'), true);
  const history = await service.evolver.history();
  assert.equal(history.snapshots.length, 1);
  const rolled = await service.evolver.rollback({ snapshotId: edit.snapshotId });
  assert.equal(rolled.ok, true);
  assert.equal((await fs.readFile(path.join(root, 'client', 'parts', 'sample.js'), 'utf8')).includes('blue'), true);

  const written = await service.evolver.writeFile({
    path: 'docs/notes.md', content: '插件源码受控编辑测试\n',
  });
  assert.equal(written.ok, true);
  assert.equal(written.scope, 'docs');
  assert.equal((await service.evolver.readFile({ path: 'docs/notes.md' })).content.includes('受控编辑测试'), true);

  const checked = await service.evolver.check();
  assert.equal(checked.ok, true);
  assert.equal(checked.build.ok, true);
  assert.equal(checked.test.ok, true);
});
