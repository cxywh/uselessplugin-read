// Local fixture for the M2 desktop bridge test.  The book pages require a
// session cookie created by a manual login form, and chapter text is rendered
// by an in-page script; both can only be obtained through the embedded browser.
import http from 'node:http';

const PORT = Number(process.env.READING_M2_FIXTURE_PORT || 8766);
const COOKIE = 'rlg_session=bridge-ok';
const PASSWORD = 'dsh-reader';

function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
}

function hasSession(req) {
  return String(req.headers.cookie || '').split(';').map((x) => x.trim()).includes(COOKIE);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

const chapterScript = (paragraphs) => `<h1>第一章 登录之后</h1><div id="content"></div>
<script>
  (function () {
    var paragraphs = ${JSON.stringify(paragraphs)};
    var host = document.getElementById('content');
    for (var i = 0; i < paragraphs.length; i++) {
      var p = document.createElement('p');
      p.textContent = paragraphs[i];
      host.appendChild(p);
    }
  })();
</script>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (status, html) => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); };
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: true, fixture: 'reading-m2', port: PORT }));
  }
  if (url.pathname === '/login') {
    if (req.method === 'POST') {
      const body = new URLSearchParams(await readBody(req));
      if (body.get('password') === PASSWORD) {
        res.writeHead(302, { location: '/account', 'set-cookie': `${COOKIE}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400` });
        return res.end();
      }
      return send(401, page('登录失败', '<h1 id="login-title">登录失败</h1><p id="login-error">密码不正确，请重试。</p><form method="post" action="/login"><input id="password" name="password" type="password" autocomplete="current-password"><button id="login-btn" type="submit">登录</button></form>'));
    }
    return send(200, page('阅读桥接 · 登录', '<h1 id="login-title">阅读桥接测试站</h1><p>请手动登录后继续阅读。</p><form method="post" action="/login"><label for="password">测试密码</label><input id="password" name="password" type="password" autocomplete="current-password"><button id="login-btn" type="submit">登录</button></form>'));
  }
  if (url.pathname === '/account') {
    if (!hasSession(req)) return send(401, page('请登录', '<h1>请先登录</h1>'));
    return send(200, page('已登录', '<h1 id="account-title">已登录</h1><p id="account-text">会话已建立，可以返回阅读面板导入登录会话。</p>'));
  }
  if (url.pathname === '/source.json') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify([source]));
  }
  if (url.pathname === '/search') {
    if (!hasSession(req)) return send(401, page('需要登录', '<h1>需要登录后搜索</h1>'));
    return send(200, page('搜索', `<ul class="results"><li class="book"><h3><a href="/book/1">星海桥接录</a></h3><span class="author">桥接作者</span><span class="kind">奇幻</span><p class="intro">一部通过内嵌浏览器会话读取的本地测试书。</p></li></ul>`));
  }
  if (url.pathname === '/book/1') {
    if (!hasSession(req)) return send(401, page('需要登录', '<h1>需要登录后查看详情</h1>'));
    return send(200, page('星海桥接录', '<div id="info"><h1>星海桥接录</h1><span class="author">桥接作者</span><span class="kind">奇幻</span><p id="intro">一部通过内嵌浏览器会话读取的本地测试书，正文由页面脚本在浏览器中渲染。</p><p id="last">第一章 登录之后</p><a class="toc" href="/toc/1">查看目录</a></div>'));
  }
  if (url.pathname === '/toc/1') {
    if (!hasSession(req)) return send(401, page('需要登录', '<h1>需要登录后查看目录</h1>'));
    return send(200, page('目录', '<ul id="toc"><li class="chapter"><a href="/chapter/1">第一章 登录之后</a></li><li class="chapter"><a href="/chapter/2">第二章 会话之中</a></li></ul>'));
  }
  if (url.pathname === '/chapter/1') {
    if (!hasSession(req)) return send(401, page('需要登录', '<h1>需要登录后阅读</h1>'));
    return send(200, page('第一章 登录之后', chapterScript([
      '窗外的雨敲着玻璃，星海桥接录的第一章从登录之后开始。',
      '这些段落并非由服务端直接写在 HTML 中，而是由嵌入浏览器的页面脚本动态生成，用于确认 WebView 规则确实在真实页面上下文中执行。',
      '内嵌浏览器将登录后的页面交给书源规则，规则再提取正文，用户可以在 DSH 的阅读面板里继续阅读。',
    ])));
  }
  if (url.pathname === '/chapter/2') {
    if (!hasSession(req)) return send(401, page('需要登录', '<h1>需要登录后阅读</h1>'));
    return send(200, page('第二章 会话之中', chapterScript([
      '第二章仍旧需要同一份登录会话。',
      '切换章节时，桌面桥会再次用该书源的持久分区加载页面。',
    ])));
  }
  send(404, page('404', '<h1>not found</h1>'));
});

const source = {
  bookSourceName: 'DSH 桥接验证源',
  bookSourceUrl: `http://127.0.0.1:${PORT}/`,
  bookSourceGroup: '本地测试',
  bookSourceType: 0,
  enabled: true,
  loginUrl: '/login',
  searchUrl: '/search?q={{key}}&p={{page}}',
  ruleSearch: {
    bookList: 'li.book',
    name: 'h3@text',
    author: 'span.author@text',
    bookUrl: 'a@href',
    kind: 'span.kind@text',
    intro: 'p.intro@text',
  },
  ruleBookInfo: {
    name: 'h1@text',
    author: 'span.author@text',
    kind: 'span.kind@text',
    intro: '#intro@text',
    lastChapter: '#last@text',
    tocUrl: 'a.toc@href',
  },
  ruleToc: {
    chapterList: 'ul#toc li.chapter',
    chapterName: 'a@text',
    chapterUrl: 'a@href',
  },
  ruleContent: {
    content: '#content@html',
    webJs: 'document.documentElement.outerHTML',
    webViewDelayTime: 150,
  },
};

server.listen(PORT, '127.0.0.1', () => {
  console.log(`READING_M2_FIXTURE http://127.0.0.1:${PORT}`);
});
