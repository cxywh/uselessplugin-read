function ShelfView(props) {
  var boot = props.boot;
  var shelf = boot.shelf || [];
  var confirmState = useState('');
  var confirmId = confirmState[0];
  var setConfirmId = confirmState[1];
  var busyState = useState('');
  var busyId = busyState[0];
  var setBusyId = busyState[1];
  var refreshingState = useState(false);
  var refreshing = refreshingState[0];
  var setRefreshing = refreshingState[1];

  var current = null;
  if (boot.currentBookId) {
    for (var i = 0; i < shelf.length; i++) if (shelf[i].bookId === boot.currentBookId) { current = shelf[i]; break; }
  }
  if (!current && shelf.length) current = shelf[0];

  async function handleRefresh() {
    setRefreshing(true);
    try { await props.onRefresh(); } catch (e) { if (props.notify) props.notify('刷新失败：' + errorText(e), 'error'); }
    setRefreshing(false);
  }

  async function handleRemove(bookId) {
    setBusyId(bookId);
    try {
      await props.onRemoveFromShelf(bookId);
      setConfirmId('');
    } catch (e) { /* App shows the toast */ }
    setBusyId('');
  }

  if (!shelf.length) {
    return h('div', { className: 'rlg-view' },
      h('div', { className: 'rlg-view-head' },
        h('div', null,
          h('h2', { className: 'rlg-view-title' }, '我的书架'),
          h('div', { className: 'rlg-view-sub' }, '书架里的书会保存章节与阅读进度，Agent 也能直接读取。')
        ),
        h('div', { className: 'rlg-actions' },
          h('button', { type: 'button', className: 'rlg-btn', onClick: handleRefresh, disabled: refreshing }, refreshing ? h(Spinner) : h(Icon, { name: 'refresh', size: 14 }), '刷新')
        )
      ),
      h('div', { className: 'rlg-panel' },
        h(EmptyState, {
          icon: 'shelf', title: '书架还是空的',
          text: boot.sources && boot.sources.length
            ? '去搜索一本书，读到喜欢的加入书架；也可以直接让 Agent 搜索并加入书架。'
            : '先导入 Legado 书源，然后搜索书籍、开始阅读并加入书架。',
        },
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', onClick: props.onGoSearch }, h(Icon, { name: 'search', size: 14 }), '搜索书籍'),
          h('button', { type: 'button', className: 'rlg-btn', onClick: props.onGoSources }, h(Icon, { name: 'upload', size: 14 }), boot.sources && boot.sources.length ? '管理书源' : '导入书源')
        )
      )
    );
  }

  var currentProgress = current.progress && current.progress.chapterTitle ? current.progress.chapterTitle : (current.latestChapterTitle || current.lastChapter || '尚未开始阅读');
  var currentPct = current.progress ? clampPercent(current.progress.percent) : 0;

  return h('div', { className: 'rlg-view' },
    h('div', { className: 'rlg-view-head' },
      h('div', null,
        h('h2', { className: 'rlg-view-title' }, '我的书架'),
        h('div', { className: 'rlg-view-sub' }, '共 ' + shelf.length + ' 本 · 阅读进度保存在本机 DSH 数据目录')
      ),
      h('div', { className: 'rlg-actions' },
        h('button', { type: 'button', className: 'rlg-btn', onClick: props.onGoSearch }, h(Icon, { name: 'search', size: 14 }), '搜索新书'),
        h('button', { type: 'button', className: 'rlg-btn', onClick: handleRefresh, disabled: refreshing }, refreshing ? h(Spinner) : h(Icon, { name: 'refresh', size: 14 }), '刷新')
      )
    ),
    current ? h('div', { className: 'rlg-shelf-hero' },
      h('div', { className: 'rlg-shelf-hero-main' },
        h(BookCover, { book: current, size: 'sm', onClick: function () { props.onOpenDetail(current); } }),
        h('div', { className: 'rlg-shelf-hero-text' },
          h('div', { className: 'rlg-shelf-hero-label' }, '继续阅读'),
          h('div', { className: 'rlg-shelf-hero-title' }, current.name),
          h('div', { className: 'rlg-shelf-hero-meta' }, current.author ? current.author + ' · ' : '', currentProgress, currentPct > 0 ? ' · ' + formatPercent(currentPct) : ''),
          h('div', { style: { marginTop: '8px', maxWidth: '320px' } }, h(ProgressBar, { percent: currentPct }))
        )
      ),
      h('div', { className: 'rlg-actions' },
        h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', onClick: function () { props.onReader(current, current.progress && current.progress.chapterIndex !== undefined ? current.progress.chapterIndex : undefined); } },
          h(Icon, { name: 'book', size: 14 }), currentProgress === '尚未开始阅读' ? '开始阅读' : '继续阅读'),
        h('button', { type: 'button', className: 'rlg-btn', onClick: function () { props.onOpenDetail(current); } }, '书籍详情')
      )
    ) : null,
    h('div', { className: 'rlg-shelf-grid' },
      shelf.map(function (item) {
        var pct = item.progress ? clampPercent(item.progress.percent) : 0;
        var started = Boolean(item.progress && item.progress.chapterTitle);
        var isCurrent = current && current.bookId === item.bookId;
        var confirm = confirmId === item.bookId;
        var busy = busyId === item.bookId;
        return h('div', { key: item.bookId, className: cx('rlg-bookcard', isCurrent && 'rlg-bookcard-current') },
          h('div', { className: 'rlg-bookcard-main', onClick: function () { props.onOpenDetail(item); }, role: 'button', tabIndex: 0, onKeyDown: function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); props.onOpenDetail(item); } }, 'aria-label': '查看《' + item.name + '》详情' },
            h(BookCover, { book: item }),
            h('div', { className: 'rlg-bookcard-info' },
              h('div', { className: 'rlg-bookcard-title rlg-clamp-2' }, item.name || '未命名'),
              h('div', { className: 'rlg-bookcard-author' }, item.author || '佚名'),
              h('div', { className: 'rlg-bookcard-meta' },
                item.sourceName ? h('span', { className: 'rlg-badge rlg-badge-gray', title: item.sourceName }, item.sourceName) : null,
                item.hasUpdate ? h('span', { className: 'rlg-badge rlg-badge-amber' }, '有更新') : null,
                isCurrent ? h('span', { className: 'rlg-badge rlg-badge-blue' }, '在读') : null
              ),
              h('div', { className: 'rlg-text-faint rlg-clamp-2', style: { marginTop: '2px' } },
                started ? ('读到：' + item.progress.chapterTitle) : (item.latestChapterTitle ? ('最新：' + item.latestChapterTitle) : (item.lastChapter ? ('最新：' + item.lastChapter) : '尚未开始阅读'))
              ),
              h('div', { className: 'rlg-bookcard-progress' }, h(ProgressBar, { percent: pct, label: pct > 0 ? formatPercent(pct) : (started ? '刚开始' : '未读') }))
            )
          ),
          h('div', { className: 'rlg-bookcard-actions' },
            confirm ? h(React.Fragment, null,
              h('button', { type: 'button', className: 'rlg-btn rlg-btn-danger rlg-btn-sm', disabled: busy, onClick: function () { handleRemove(item.bookId); } }, busy ? h(Spinner) : h(Icon, { name: 'trash', size: 13 }), '确认移出'),
              h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', disabled: busy, onClick: function () { setConfirmId(''); } }, '取消')
            ) : h(React.Fragment, null,
              h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary rlg-btn-sm', onClick: function () { props.onReader(item, item.progress && item.progress.chapterIndex !== undefined ? item.progress.chapterIndex : undefined); } }, h(Icon, { name: 'book', size: 13 }), started ? '继续阅读' : '开始阅读'),
              h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', onClick: function () { props.onOpenDetail(item); } }, '详情'),
              h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', style: { marginLeft: 'auto' }, onClick: function () { setConfirmId(item.bookId); }, title: '移出书架（不会删除书源）' }, h(Icon, { name: 'trash', size: 13 }), '移出')
            )
          )
        );
      })
    )
  );
}
