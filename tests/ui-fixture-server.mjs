import http from 'node:http';

const PORT = Number(process.env.READING_UI_FIXTURE_PORT || 8765);

function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
}

const chapters = [
  {
    title: '第一章 启程',
    paragraphs: [
      '夜色落在书页上，故事从一行安静的文字开始。',
      '星海测试录是一本专门用于验证阅读插件全链路的本地测试书，不包含任何真实站点内容。',
      '搜索、详情、目录、正文、加入书架与阅读进度保存都会通过这一本书完成一次端到端检查。',
      ...Array.from({ length: 14 }, (_value, index) => `这是第一章的第 ${index + 4} 段测试正文。阅读器应当把这些段落清晰地排版出来，并在滚动时记录当前阅读位置。为了验证滚动进度，这一段会略微加长：窗外的风翻过屋檐，桌上的灯安静地亮着，文字一行一行铺开，读者只需向下滚动即可继续。`),
      '第一章结束。',
    ],
  },
  {
    title: '第二章 风暴',
    paragraphs: [
      '风暴章节的正文，同样足够长，不会触发任何登录或付费访问限制。',
      '第二段用来确认切换章节之后阅读器会重新加载正文并更新目录高亮。',
      '第二章结束。',
    ],
  },
  {
    title: '第三章 归来',
    paragraphs: [
      '第三章的正文已经安全抵达，阅读器可以继续显示下一段旅程。',
      '这一章用于确认“下一章”按钮、章节切换和关闭阅读器后的进度保存。',
      '第三章结束。',
    ],
  },
];

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (html) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  };
  if (url.pathname === '/search') {
    return send(page('搜索', `<ul class="results">
      <li class="book"><h3><a href="/book/1">星海测试录</a></h3><span class="author">测试作者</span><span class="kind">玄幻</span><p class="intro">一部用于验证 DSH 阅读插件的本地测试书。</p></li>
      <li class="book"><h3><a href="/book/2">长夜测试集</a></h3><span class="author">另一位作者</span><span class="kind">都市</span><p class="intro">第二本测试书，用来验证多结果切换。</p></li>
    </ul>`));
  }
  if (url.pathname === '/book/1') {
    return send(page('星海测试录', `<div id="info"><h1>星海测试录</h1><span class="author">测试作者</span><span class="kind">玄幻</span><p id="intro">一部用于验证 DSH 阅读插件全链路的本地测试书，包含搜索、详情、目录、阅读和书架进度。</p><p id="last">第三章 归来</p><a class="toc" href="/toc/1">查看目录</a></div>`));
  }
  if (url.pathname === '/book/2') {
    return send(page('长夜测试集', `<div id="info"><h1>长夜测试集</h1><span class="author">另一位作者</span><span class="kind">都市</span><p id="intro">第二本本地测试书。</p><p id="last">第二章 收束</p><a class="toc" href="/toc/2">查看目录</a></div>`));
  }
  if (url.pathname === '/toc/1') {
    return send(page('目录', `<ul id="toc">${chapters.map((c, i) => `<li class="chapter"><a href="/chapter/${i + 1}">${c.title}</a></li>`).join('')}</ul>`));
  }
  if (url.pathname === '/toc/2') {
    return send(page('目录', `<ul id="toc"><li class="chapter"><a href="/chapter/2">长夜第一章</a></li><li class="chapter"><a href="/chapter/3">长夜第二章</a></li></ul>`));
  }
  const chapterMatch = url.pathname.match(/^\/chapter\/(\d+)$/);
  if (chapterMatch) {
    const index = Math.max(0, Math.min(chapters.length - 1, Number(chapterMatch[1]) - 1));
    const chapter = chapters[index];
    return send(page(chapter.title, `<h1>${chapter.title}</h1><div id="content">${chapter.paragraphs.map((p) => `<p>${p}</p>`).join('')}</div><a class="next" href="/chapter/${Math.min(chapters.length, index + 2)}">下一章</a>`));
  }
  if (url.pathname === '/source.json') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify([source]));
  }
  res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
  res.end(page('404', 'not found'));
});

const source = {
  bookSourceName: 'DSH 本地验证源',
  bookSourceUrl: `http://127.0.0.1:${PORT}/`,
  bookSourceGroup: '本地测试',
  bookSourceType: 0,
  enabled: true,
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
  },
};

server.listen(PORT, '127.0.0.1', () => {
  console.log(`READING_UI_FIXTURE http://127.0.0.1:${PORT}`);
});
