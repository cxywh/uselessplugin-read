var SOURCE_TYPE_NAMES = { 0: '文本', 1: '音频', 2: '图片', 3: '文件/下载', 4: '视频' };
function sourceTypeOf(book) {
  var n = Number(book && book.sourceType);
  return isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}
function sourceTypeName(type) {
  return SOURCE_TYPE_NAMES[type] || '文本';
}

function DetailView(props) {
  var boot = props.boot;
  var notify = props.notify;
  var seedBook = props.book || {};
  var detailState = useState(null);
  var detail = detailState[0];
  var setDetail = detailState[1];
  var loadingState = useState(true);
  var loading = loadingState[0];
  var setLoading = loadingState[1];
  var errorState = useState('');
  var error = errorState[0];
  var setError = errorState[1];
  var tocState = useState(null);
  var toc = tocState[0];
  var setToc = tocState[1];
  var tocLoadingState = useState(false);
  var tocLoading = tocLoadingState[0];
  var setTocLoading = tocLoadingState[1];
  var tocErrorState = useState('');
  var tocError = tocErrorState[0];
  var setTocError = tocErrorState[1];
  var introOpenState = useState(false);
  var introOpen = introOpenState[0];
  var setIntroOpen = introOpenState[1];
  var filterState = useState('');
  var filterText = filterState[0];
  var setFilterText = filterState[1];
  var visibleState = useState(120);
  var visible = visibleState[0];
  var setVisible = visibleState[1];
  var addBusyState = useState(false);
  var addBusy = addBusyState[0];
  var setAddBusy = addBusyState[1];
  var removeBusyState = useState(false);
  var removeBusy = removeBusyState[0];
  var setRemoveBusy = removeBusyState[1];
  var confirmRemoveState = useState(false);
  var confirmRemove = confirmRemoveState[0];
  var setConfirmRemove = confirmRemoveState[1];
  var mountedRef = useRef(true);
  var loadSeqRef = useRef(0);
  var tocSeqRef = useRef(0);

  async function loadToc(refresh, explicitBook) {
    var sourceBook = explicitBook || detail || seedBook;
    var request = bookRequest(sourceBook);
    if (!request.bookRef && !request.bookId && !request.bookUrl) {
      if (!mountedRef.current) return false;
      setTocLoading(false);
      setTocError('缺少书籍定位信息，无法加载目录。');
      return false;
    }
    if (refresh) request.refresh = true;
    var seq = ++tocSeqRef.current;
    if (!mountedRef.current) return false;
    setTocLoading(true);
    setTocError('');
    var ok = false;
    try {
      var data = await api('POST', '/toc', request);
      if (!mountedRef.current || seq !== tocSeqRef.current) return false;
      setToc(data.toc);
      setVisible(120);
      ok = true;
    } catch (err) {
      if (!mountedRef.current || seq !== tocSeqRef.current) return false;
      setTocError(errorText(err));
      ok = false;
    }
    if (mountedRef.current && seq === tocSeqRef.current) setTocLoading(false);
    return ok;
  }

  async function loadAll() {
    var seq = ++loadSeqRef.current;
    tocSeqRef.current += 1;
    if (!mountedRef.current) return;
    setLoading(true);
    setError('');
    setToc(null);
    setTocError('');
    setTocLoading(false);
    setConfirmRemove(false);
    var request = bookRequest(seedBook);
    var snap = snapshotOf(seedBook);
    if (Object.keys(snap).length) request.snapshot = snap;
    if (!request.bookRef && !request.bookId && !request.bookUrl) {
      setLoading(false);
      setError('缺少书籍定位信息，请返回重新选择书籍。');
      return;
    }
    try {
      var data = await api('POST', '/book', request);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setDetail(data.book);
      setLoading(false);
      if (sourceTypeOf(data.book) === 3) {
        setToc(null);
        setTocError('');
        setTocLoading(false);
      } else {
        loadToc(false, data.book);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setError(errorText(err));
      setLoading(false);
    }
  }

  useEffect(function () {
    mountedRef.current = true;
    loadAll();
    return function () {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      tocSeqRef.current += 1;
    };
  }, []);

  async function handleRefreshToc() {
    try {
      var ok = await loadToc(true, detail || seedBook);
      if (mountedRef.current) {
        if (ok) notify('目录已刷新。', 'success');
        else notify('目录刷新失败，请稍后重试。', 'error');
      }
    } catch (err) {
      if (mountedRef.current) notify(errorText(err), 'error');
    }
  }

  async function handleAdd() {
    if (addBusy) return;
    setAddBusy(true);
    try {
      await props.onAddToShelf(detail || seedBook);
    } catch (err) { /* App shows the toast */ }
    if (mountedRef.current) setAddBusy(false);
  }

  async function handleRemove() {
    if (removeBusy || !shelfItem) return;
    setRemoveBusy(true);
    try {
      await props.onRemoveFromShelf(shelfItem.bookId);
      if (mountedRef.current) setConfirmRemove(false);
    } catch (err) { /* App shows the toast */ }
    if (mountedRef.current) setRemoveBusy(false);
  }

  function handleRead(chapterIndex) {
    if (!canRead) return;
    props.onReader(detail || seedBook, chapterIndex);
  }

  var shelf = boot.shelf || [];
  var currentBook = detail || seedBook;
  var keyBook = bookKey(currentBook) || bookKey(seedBook);
  var shelfItem = null;
  if (detail && detail.bookId) {
    for (var si = 0; si < shelf.length; si++) if (shelf[si].bookId === detail.bookId) { shelfItem = shelf[si]; break; }
  }
  if (!shelfItem && detail && detail.bookRef) {
    for (var sj = 0; sj < shelf.length; sj++) if (shelf[sj].bookRef === detail.bookRef) { shelfItem = shelf[sj]; break; }
  }
  if (!shelfItem) {
    for (var sk = 0; sk < shelf.length; sk++) {
      if (keyBook && shelf[sk].bookId === keyBook) { shelfItem = shelf[sk]; break; }
      if (seedBook.bookRef && shelf[sk].bookRef === seedBook.bookRef) { shelfItem = shelf[sk]; break; }
    }
  }
  var inShelf = Boolean(shelfItem);
  var sourceType = sourceTypeOf(currentBook);
  var isDownload = sourceType === 3;
  var chapters = (toc && Array.isArray(toc.chapters)) ? toc.chapters : [];
  var readableCount = toc ? (toc.readableCount !== undefined ? toc.readableCount : chapters.filter(function (c) { return !c.isVolume; }).length) : 0;
  var canRead = Boolean(detail) && Boolean(toc) && readableCount > 0 && !isDownload;
  var progress = shelfItem && shelfItem.progress ? shelfItem.progress : null;
  var readLabel;
  if (progress && progress.chapterTitle) readLabel = '继续阅读';
  else if (inShelf) readLabel = '开始阅读';
  else readLabel = '开始阅读';
  var mediaReadLabel;
  if (tocLoading) mediaReadLabel = '目录加载中…';
  else if (sourceType === 1) mediaReadLabel = readableCount > 0 ? '开始收听' : '暂无可播放章节';
  else if (sourceType === 2) mediaReadLabel = readableCount > 0 ? '查看图集' : '暂无图片章节';
  else if (sourceType === 4) mediaReadLabel = readableCount > 0 ? '播放视频' : '暂无可播放章节';
  else if (progress && progress.chapterTitle) mediaReadLabel = readLabel;
  else mediaReadLabel = readableCount > 0 ? '开始阅读' : '暂无可读章节';
  var issues = (detail && Array.isArray(detail.sourceIssues)) ? detail.sourceIssues.filter(function (it) { return it && it.code !== 'TRUSTED'; }) : [];
  var sourceDisabled = detail && detail.sourceEnabled === false;
  var intro = typeof currentBook.intro === 'string' ? currentBook.intro : '';
  var introLong = intro.length > 180;

  var filtered = useMemo(function () {
    var q = filterText.trim().toLowerCase();
    if (!q) return chapters;
    return chapters.filter(function (c) { return String(c.title || '').toLowerCase().indexOf(q) >= 0; });
  }, [chapters, filterText]);
  var shown = filtered.slice(0, visible);

  if (loading) {
    return h('div', { className: 'rlg-detail' },
      h('div', { className: 'rlg-detail-top' },
        h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', onClick: props.onBack }, h(Icon, { name: 'back', size: 14 }), '返回')
      ),
      h('div', { className: 'rlg-detail-wrap' },
        h('div', { className: 'rlg-detail-inner' },
          h('div', { className: 'rlg-panel' },
            h('div', { className: 'rlg-empty' }, h(Spinner, { large: true }), h('h3', null, '正在获取书籍详情…'), h('p', null, seedBook.name ? ('《' + seedBook.name + '》') : '正在读取书源返回的信息'))
          )
        )
      )
    );
  }

  if (error) {
    return h('div', { className: 'rlg-detail' },
      h('div', { className: 'rlg-detail-top' },
        h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', onClick: props.onBack }, h(Icon, { name: 'back', size: 14 }), '返回')
      ),
      h('div', { className: 'rlg-detail-wrap' },
        h('div', { className: 'rlg-detail-inner' },
          h(ErrorBanner, { title: '无法获取书籍详情', message: error, onRetry: loadAll }),
          h('div', { className: 'rlg-note' }, '可能是书源暂时不可用、书源规则不兼容，或这本书需要登录/浏览器。可返回重试，或到“书源管理”查看该书的来源状态。')
        )
      )
    );
  }

  return h('div', { className: 'rlg-detail' },
    h('div', { className: 'rlg-detail-top' },
      h('div', { className: 'rlg-row', style: { justifyContent: 'space-between' } },
        h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', onClick: props.onBack }, h(Icon, { name: 'back', size: 14 }), '返回'),
        h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', onClick: loadAll, title: '重新获取详情与目录' }, h(Icon, { name: 'refresh', size: 13 }), '刷新详情')
      )
    ),
    h('div', { className: 'rlg-detail-wrap' },
      h('div', { className: 'rlg-detail-inner' },
        h('div', { className: 'rlg-detail-hero' },
          h(BookCover, { book: currentBook, size: 'lg' }),
          h('div', { className: 'rlg-detail-info' },
            h('div', { className: 'rlg-detail-name' }, currentBook.name || '未命名'),
            h('div', { className: 'rlg-detail-author' }, currentBook.author ? ('作者：' + currentBook.author) : '作者未知'),
            h('div', { className: 'rlg-detail-meta' },
              currentBook.kind ? h(Badge, { tone: 'gray' }, currentBook.kind) : null,
              currentBook.wordCount ? h(Badge, { tone: 'gray' }, currentBook.wordCount) : null,
              currentBook.sourceName ? h(Badge, { tone: 'blue', title: '来源书源' }, currentBook.sourceName) : null,
              sourceType !== 0 ? h(Badge, { tone: 'blue', title: '书源内容类型' }, sourceTypeName(sourceType) + '书源') : null,
              inShelf ? h(Badge, { tone: 'green' }, '已在书架') : null,
              sourceDisabled ? h(Badge, { tone: 'amber' }, '书源已停用') : null
            ),
            currentBook.lastChapter ? h('div', { className: 'rlg-text-faint' }, '最新：' + currentBook.lastChapter) : null,
            intro ? h('div', { className: 'rlg-detail-intro' + (introOpen ? ' rlg-detail-intro-open' : '') }, intro) : null,
            introLong ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', style: { alignSelf: 'flex-start', marginTop: '-2px' }, onClick: function () { setIntroOpen(!introOpen); }, 'aria-expanded': introOpen }, introOpen ? '收起简介' : '展开简介') : null,
            progress && progress.chapterTitle ? h('div', { style: { marginTop: '4px', maxWidth: '360px' } }, h(ProgressBar, { percent: progress.percent, label: '读到 ' + progress.chapterTitle + ' · ' + formatPercent(progress.percent) })) : null,
            h('div', { className: 'rlg-detail-actions' },
              isDownload ? h('a', { className: 'rlg-btn rlg-btn-primary', href: detail.bookUrl, target: '_blank', rel: 'noopener noreferrer', title: '在默认浏览器中打开书源的下载/详情页面' }, h(Icon, { name: 'download', size: 14 }), '打开下载页面')
                : h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', disabled: !canRead, onClick: function () { handleRead(); }, title: canRead ? undefined : (tocError ? '目录加载失败，请先重试目录' : (tocLoading ? '目录加载中' : '没有可阅读章节')) },
                  h(Icon, { name: sourceType === 1 ? 'play' : (sourceType === 2 ? 'image' : (sourceType === 4 ? 'play' : 'book')), size: 14 }), mediaReadLabel
                ),
              inShelf ? (
                confirmRemove
                  ? h(React.Fragment, null,
                    h('button', { type: 'button', className: 'rlg-btn rlg-btn-danger', disabled: removeBusy, onClick: handleRemove }, removeBusy ? h(Spinner) : h(Icon, { name: 'trash', size: 14 }), '确认移出书架'),
                    h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost', disabled: removeBusy, onClick: function () { setConfirmRemove(false); } }, '取消')
                  )
                  : h('button', { type: 'button', className: 'rlg-btn', onClick: function () { setConfirmRemove(true); } }, h(Icon, { name: 'trash', size: 14 }), '移出书架')
              ) : h('button', { type: 'button', className: 'rlg-btn', disabled: addBusy, onClick: handleAdd }, addBusy ? h(Spinner) : h(Icon, { name: 'plus', size: 14 }), addBusy ? '正在加入…' : '加入书架')
            )
          )
        ),
        sourceDisabled ? h('div', { className: 'rlg-banner rlg-banner-warn' },
          h('span', { className: 'rlg-banner-icon' }, h(Icon, { name: 'alert', size: 15 })),
          h('div', { className: 'rlg-grow' }, h('strong', null, '来源书源已停用：'), '仍可查看已保存的书籍信息，但刷新详情、目录或正文可能失败。可在“书源管理”中重新启用该来源。')
        ) : null,
        issues.length ? h('div', { className: 'rlg-banner rlg-banner-warn' },
          h('span', { className: 'rlg-banner-icon' }, h(Icon, { name: 'alert', size: 15 })),
          h('div', { className: 'rlg-grow' }, h('strong', null, '书源兼容性提示：'), issues.map(function (it) { return it.label || it.code; }).join('；'), '。部分能力可能受限，具体可在“书源管理”中查看。')
        ) : null,
        h('div', { className: 'rlg-panel' },
          h('div', { className: 'rlg-panel-head' },
            h('div', { className: 'rlg-panel-title' }, h(Icon, { name: 'list', size: 15 }), '目录',
              isDownload ? h('span', { className: 'rlg-badge rlg-badge-gray' }, '下载型') : null,
              toc ? h('span', { className: 'rlg-badge rlg-badge-gray' }, readableCount + ' 章') : null,
              toc && toc.fromCache ? h('span', { className: 'rlg-badge rlg-badge-gray', title: '来自本地目录缓存' }, '缓存') : null,
              toc && toc.hasUpdate ? h('span', { className: 'rlg-badge rlg-badge-amber' }, '有更新') : null
            ),
            h('div', { className: 'rlg-actions' },
              toc && toc.latestChapterTitle ? h('span', { className: 'rlg-text-faint', title: toc.latestChapterTitle, style: { maxWidth: '300px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, '最新：' + toc.latestChapterTitle) : null,
              !isDownload ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', disabled: tocLoading, onClick: handleRefreshToc }, tocLoading ? h(Spinner) : h(Icon, { name: 'refresh', size: 13 }), tocLoading ? '刷新中…' : '刷新目录') : null
            )
          ),
          h('div', { className: 'rlg-panel-body' },
            isDownload ? h('div', { className: 'rlg-empty' },
              h('div', { className: 'rlg-empty-icon' }, h(Icon, { name: 'download', size: 28 })),
              h('h3', null, '文件/下载型书源'),
              h('p', null, '这类书源通常指向网盘或文件下载页面，没有在线阅读目录。请点击上方“打开下载页面”查看资源。')
            ) : tocLoading ? h('div', { className: 'rlg-empty' }, h(Spinner, { large: true }), h('h3', null, '正在加载目录…'), h('p', null, '目录可能来自缓存，也可能需要联网从书源获取。')) : null,
            !isDownload && !tocLoading && tocError ? h(ErrorBanner, { title: '目录加载失败', message: tocError, onRetry: function () { loadToc(false, detail || seedBook); } }) : null,
            !isDownload && !tocLoading && !tocError && toc && toc.warning ? h('div', { className: 'rlg-banner rlg-banner-warn' }, h('span', { className: 'rlg-banner-icon' }, h(Icon, { name: 'alert', size: 15 })), h('div', { className: 'rlg-grow' }, toc.warning)) : null,
            !isDownload && !tocLoading && !tocError && toc && chapters.length === 0 ? h(EmptyState, { icon: 'list', title: '目录为空', text: '书源没有返回章节目录，可能规则不适用于这本书，或需要在书源管理中测试书源。' }) : null,
            !isDownload && !tocLoading && !tocError && toc && chapters.length > 0 ? h(React.Fragment, null,
              h('div', { className: 'rlg-toc-filter' },
                h('input', { className: 'rlg-input', type: 'search', placeholder: '筛选章节标题…', value: filterText, 'aria-label': '筛选章节', onChange: function (ev) { setFilterText(ev.target.value); setVisible(120); } }),
                filterText.trim() ? h('span', { className: 'rlg-text-faint' }, '匹配 ' + filtered.length + ' / ' + chapters.length + ' 项') : null
              ),
              filtered.length === 0 ? h('div', { className: 'rlg-note' }, '没有匹配“' + filterText.trim() + '”的章节。') : h(React.Fragment, null,
                h('div', { className: 'rlg-toc-list', role: 'list' },
                  shown.map(function (ch, i) {
                    var isVolume = Boolean(ch.isVolume);
                    return h('button', {
                      key: (ch.url || '') + ':' + ch.index + ':' + i, type: 'button', role: 'listitem',
                      className: 'rlg-toc-item', disabled: isVolume,
                      onClick: function () { if (!isVolume) handleRead(ch.index); },
                      title: isVolume ? '分卷标题' : ('阅读：' + ch.title)
                    },
                      h('span', { className: 'rlg-toc-idx' }, isVolume ? '卷' : ('#' + (ch.index + 1))),
                      h('span', { className: 'rlg-toc-title' }, ch.title || '未命名章节'),
                      ch.isVip || ch.isPay ? h('span', { className: 'rlg-badge rlg-badge-amber' }, ch.isPay ? '付费' : 'VIP') : null
                    );
                  })
                ),
                filtered.length > shown.length ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm rlg-toc-more', onClick: function () { setVisible(visible + 200); } }, '显示更多（剩余 ' + (filtered.length - shown.length) + ' 章）') : null,
                shown.length === filtered.length ? h('div', { className: 'rlg-text-faint', style: { textAlign: 'center' } }, '目录已全部显示 · 共 ' + filtered.length + ' 项') : null
              ),
              toc.truncatedChapters ? h('div', { className: 'rlg-note' }, '目录章节数超过单次响应上限，仅显示前 ' + chapters.length + ' 项；Agent 读取目录时同样受此上限约束。') : null
            ) : null
          )
        )
      )
    )
  );
}
