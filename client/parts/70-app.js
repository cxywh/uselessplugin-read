// ---- root application: shell, navigation, shelf/progress orchestration, DSH slot wiring ----
var STYLE_ID = 'uselessplugin-reading-styles';
if (typeof document !== 'undefined') {
  var styleEl = document.getElementById(STYLE_ID);
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = STYLE_ID;
    document.head.appendChild(styleEl);
  }
  if (styleEl.textContent !== CSS) styleEl.textContent = CSS;
}

var RLG_TABS = [
  { key: 'shelf', label: '书架', icon: 'shelf' },
  { key: 'search', label: '搜索', icon: 'search' },
  { key: 'assistant', label: '助手', icon: 'spark' },
  { key: 'share', label: '分享台', icon: 'share' },
  { key: 'sources', label: '书源', icon: 'source' },
  { key: 'settings', label: '设置', icon: 'settings' },
];

var RLG_APPEARANCE_VARS = {
  bg: '--rlg-bg', panel: '--rlg-panel', panel2: '--rlg-panel-2',
  line: '--rlg-line', lineStrong: '--rlg-line-strong',
  text: '--rlg-text', text2: '--rlg-text-2', text3: '--rlg-text-3',
  accent: '--rlg-accent', onAccent: '--rlg-on-accent',
  success: '--rlg-success', warn: '--rlg-warn', danger: '--rlg-danger',
};
var RLG_HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function appearanceStyleFromBoot(boot) {
  var raw = boot && boot.settings && boot.settings.appearance;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  var style = {};
  var any = false;
  Object.keys(RLG_APPEARANCE_VARS).forEach(function (key) {
    var value = raw[key];
    if (typeof value === 'string' && RLG_HEX_COLOR.test(value)) {
      style[RLG_APPEARANCE_VARS[key]] = value;
      any = true;
    }
  });
  return any ? style : null;
}

function App() {
  var bootState = useState(null);
  var boot = bootState[0];
  var setBoot = bootState[1];
  var loadingState = useState(true);
  var loading = loadingState[0];
  var setLoading = loadingState[1];
  var bootErrorState = useState('');
  var bootError = bootErrorState[0];
  var setBootError = bootErrorState[1];
  var tabState = useState('shelf');
  var tab = tabState[0];
  var setTab = tabState[1];
  var toastState = useState(null);
  var toast = toastState[0];
  var setToast = toastState[1];
  var detailBookState = useState(null);
  var detailBook = detailBookState[0];
  var setDetailBook = detailBookState[1];
  var detailKeyState = useState('');
  var detailKey = detailKeyState[0];
  var setDetailKey = detailKeyState[1];
  var readerState = useState(null);
  var reader = readerState[0];
  var setReader = readerState[1];
  var searchSeedState = useState({ keyword: '', sourceIds: [], categories: [], nonce: 0 });
  var searchSeed = searchSeedState[0];
  var setSearchSeed = searchSeedState[1];

  var aliveRef = useRef(false);
  var toastTimerRef = useRef(null);
  var initialTabRef = useRef(null);
  var detailSeqRef = useRef(0);
  var searchSeqRef = useRef(0);
  var bootRef = useRef(null);
  bootRef.current = boot;

  function notify(text, kind) {
    if (!text) return;
    setToast({ text: String(text), kind: kind || 'info' });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(function () {
      if (aliveRef.current) setToast(null);
    }, 3800);
  }

  async function loadBoot() {
    setLoading(true);
    setBootError('');
    try {
      var data = await api('GET', '/bootstrap');
      if (!aliveRef.current) return;
      setBoot(data);
      if (initialTabRef.current === null) {
        var sources = data.sources || [];
        initialTabRef.current = sources.length ? 'shelf' : 'sources';
        setTab(initialTabRef.current);
      }
    } catch (err) {
      if (aliveRef.current) setBootError(errorText(err));
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }

  useEffect(function () {
    aliveRef.current = true;
    loadBoot();
    return function () {
      aliveRef.current = false;
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  async function refreshBoot() {
    var data = await api('GET', '/bootstrap');
    if (!aliveRef.current) return data;
    setBoot(data);
    setBootError('');
    return data;
  }

  function onBootstrap(data) {
    if (data && typeof data === 'object') setBoot(data);
  }

  async function handleAddToShelf(book) {
    try {
      var res = await api('POST', '/shelf/add', shelfAddRequest(book || {}));
      if (aliveRef.current) {
        setBoot(function (prev) {
          if (!prev) return prev;
          var copy = Object.assign({}, prev);
          copy.shelf = res.shelf || prev.shelf;
          if (res.currentBookId !== undefined) copy.currentBookId = res.currentBookId;
          return copy;
        });
        notify(res.alreadyInShelf ? '这本书已经在书架中。' : '已加入书架：' + ((res.item && res.item.name) || (book && book.name) || ''), 'success');
      }
      return res;
    } catch (err) {
      if (aliveRef.current) notify('加入书架失败：' + errorText(err), 'error');
      throw err;
    }
  }

  async function handleRemoveFromShelf(bookId) {
    try {
      var res = await api('POST', '/shelf/remove', { bookId: bookId });
      if (aliveRef.current) {
        setBoot(function (prev) {
          if (!prev) return prev;
          var copy = Object.assign({}, prev);
          copy.shelf = res.shelf || prev.shelf;
          if (res.currentBookId !== undefined) copy.currentBookId = res.currentBookId;
          else if (copy.currentBookId === bookId) copy.currentBookId = '';
          return copy;
        });
        notify('已移出书架。', 'success');
      }
      return res;
    } catch (err) {
      if (aliveRef.current) notify('移出书架失败：' + errorText(err), 'error');
      throw err;
    }
  }

  async function handleSaveProgress(bookId, patch, opts) {
    var request = Object.assign({ bookId: bookId }, patch || {});
    var res = await api('POST', '/progress', request, opts && opts.keepalive ? { keepalive: true } : undefined);
    if (aliveRef.current) {
      setBoot(function (prev) {
        if (!prev) return prev;
        var copy = Object.assign({}, prev);
        copy.shelf = res.shelf || prev.shelf;
        if (res.currentBookId) copy.currentBookId = res.currentBookId;
        return copy;
      });
    }
    return res;
  }

  function switchTab(next) {
    setDetailBook(null);
    setDetailKey('');
    setTab(next);
  }

  function openDetail(book) {
    if (!book) return;
    detailSeqRef.current += 1;
    setDetailBook(book);
    setDetailKey('detail-' + detailSeqRef.current);
  }

  function closeDetail() {
    setDetailBook(null);
    setDetailKey('');
  }

  function goSearch(seed) {
    var s = seed && typeof seed === 'object' ? seed : {};
    searchSeqRef.current += 1;
    setSearchSeed({
      keyword: typeof s.keyword === 'string' ? s.keyword : '',
      sourceIds: Array.isArray(s.sourceIds) ? s.sourceIds.slice() : [],
      categories: Array.isArray(s.categories) ? s.categories.slice() : [],
      nonce: searchSeqRef.current,
    });
    switchTab('search');
  }

  function openReader(book, chapterIndex) {
    if (!book) return;
    setReader({ book: book, chapterIndex: typeof chapterIndex === 'number' && isFinite(chapterIndex) ? chapterIndex : undefined });
  }

  function closeReader() {
    setReader(null);
  }

  if (!boot) {
    return h('div', { className: 'rlg-root' },
      h('div', { className: 'rlg-boot' },
        h('div', { className: 'rlg-boot-card' },
          h('div', { className: 'rlg-logo' }, h(Icon, { name: 'book', size: 18 })),
          h('div', { className: 'rlg-title' }, loading ? '正在打开阅读空间…' : '阅读空间暂时打不开'),
          loading ? h(Spinner, { large: true }) : null,
          loading
            ? h('div', { className: 'rlg-subtitle' }, '正在读取本地书源、书架与阅读进度')
            : h(ErrorBanner, { title: '加载失败', message: bootError || '未知错误', onRetry: loadBoot }),
          !loading ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', onClick: loadBoot }, h(Icon, { name: 'refresh', size: 14 }), '重试') : null
        )
      )
    );
  }

  var desktop = boot.desktop || {};
  var shelfCount = (boot.shelf || []).length;
  var sourceCount = (boot.sources || []).length;

  var top = h('div', { className: 'rlg-top' },
    h('div', { className: 'rlg-brand' },
      h('div', { className: 'rlg-logo' }, h(Icon, { name: 'book', size: 18 })),
      h('div', { className: 'rlg-brandtext' },
        h('div', { className: 'rlg-title' }, '阅读'),
        h('div', { className: 'rlg-subtitle' }, 'Legado 书源 · DSH 原生阅读工作台')
      )
    ),
    h('div', { className: 'rlg-tabs', role: 'tablist', 'aria-label': '阅读工作区' },
      RLG_TABS.map(function (item) {
        var active = !detailKey && tab === item.key;
        var count = item.key === 'shelf' ? shelfCount : item.key === 'sources' ? sourceCount : 0;
        return h('button', {
          key: item.key, type: 'button', role: 'tab', 'aria-selected': active,
          className: cx('rlg-tab', active && 'active'),
          onClick: function () { switchTab(item.key); },
        },
          h(Icon, { name: item.icon, size: 14 }),
          h('span', null, item.label),
          count > 0 ? h('span', { className: 'rlg-tab-count' }, String(count)) : null
        );
      })
    ),
    h('div', { className: 'rlg-top-right' },
      h('span', { className: 'rlg-chip' + (desktop.enabled ? ' rlg-chip-ok' : ''), title: desktop.message || (desktop.available ? '桌面内嵌浏览器桥状态' : '请在 DSH Desktop 中使用内嵌浏览器桥') },
        h(Icon, { name: 'desktop', size: 12 }),
        desktop.enabled ? '桌面桥已启用' : '桌面桥未启用'
      )
    )
  );

  var shelfView = h(ShelfView, {
    boot: boot,
    notify: notify,
    onRefresh: refreshBoot,
    onGoSearch: function (seed) { goSearch(seed); },
    onGoSources: function () { switchTab('sources'); },
    onOpenDetail: openDetail,
    onReader: openReader,
    onRemoveFromShelf: handleRemoveFromShelf,
  });
  var searchView = h(SearchView, {
    boot: boot,
    seed: searchSeed,
    notify: notify,
    onGoSources: function () { switchTab('sources'); },
    onOpenDetail: openDetail,
    onAddToShelf: handleAddToShelf,
  });
  var sourcesView = h(SourcesView, {
    boot: boot,
    notify: notify,
    onRefresh: refreshBoot,
    onBootstrap: onBootstrap,
    onGoSearch: function (seed) { goSearch(seed); },
  });
  var settingsView = h(SettingsView, {
    boot: boot,
    notify: notify,
    onBootstrap: onBootstrap,
  });
  var assistantView = h(AssistantView, {
    boot: boot,
    reader: reader,
    notify: notify,
    onRefreshBoot: refreshBoot,
  });
  var shareView = h(ShareView, {
    boot: boot,
    active: tab === 'share',
    notify: notify,
    onRefreshBoot: refreshBoot,
  });

  var body = h('div', { className: cx('rlg-body', tab === 'assistant' && 'rlg-body-assistant', detailKey && 'rlg-hidden') },
    h('div', { className: cx('rlg-tabpane', tab !== 'shelf' && 'rlg-hidden'), role: 'tabpanel', 'aria-label': '书架' }, shelfView),
    h('div', { className: cx('rlg-tabpane', tab !== 'search' && 'rlg-hidden'), role: 'tabpanel', 'aria-label': '搜索' }, searchView),
    h('div', { className: cx('rlg-tabpane rlg-tabpane-assistant', tab !== 'assistant' && 'rlg-hidden'), role: 'tabpanel', 'aria-label': '阅读助手' }, assistantView),
    h('div', { className: cx('rlg-tabpane', tab !== 'share' && 'rlg-hidden'), role: 'tabpanel', 'aria-label': '分享台' }, shareView),
    h('div', { className: cx('rlg-tabpane', tab !== 'sources' && 'rlg-hidden'), role: 'tabpanel', 'aria-label': '书源' }, sourcesView),
    h('div', { className: cx('rlg-tabpane', tab !== 'settings' && 'rlg-hidden'), role: 'tabpanel', 'aria-label': '设置' }, settingsView)
  );

  var detail = detailKey ? h(DetailView, {
    key: detailKey,
    boot: boot,
    book: detailBook || {},
    notify: notify,
    onBack: closeDetail,
    onReader: openReader,
    onAddToShelf: handleAddToShelf,
    onRemoveFromShelf: handleRemoveFromShelf,
  }) : null;

  var readerLayer = reader ? h('div', { className: 'rlg-reader-layer' },
    h(ReaderView, {
      key: 'reader-' + (bookKey(reader.book) || 'book'),
      boot: boot,
      book: reader.book,
      startChapterIndex: reader.chapterIndex,
      notify: notify,
      onClose: closeReader,
      onAddToShelf: handleAddToShelf,
      onSaveProgress: handleSaveProgress,
    })
  ) : null;

  return h('div', { className: 'rlg-root', style: appearanceStyleFromBoot(boot) },
    top,
    body,
    detail,
    readerLayer,
    h(Toast, { toast: toast }),
    h(ReadingBridgeLayer, { notify: notify, onSessionChanged: refreshBoot })
  );
}

function ReadingPanelIcon(props) {
  var size = (props && props.size) || 16;
  var active = !!(props && props.active);
  return h('span', {
    role: 'img',
    'aria-label': '阅读',
    title: '阅读 · Legado 书源',
    style: {
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      width: size + 'px', height: size + 'px',
      color: active ? 'var(--dsw-alias-brand-primary, #2f6fed)' : 'currentColor',
      flex: 'none',
    },
  }, h(Icon, { name: 'book', size: size }));
}

exports.inject = ['slots'];
exports.__protocol = {
  bookRequest: bookRequest,
  snapshotOf: snapshotOf,
  shelfAddRequest: shelfAddRequest,
  clampPercent: clampPercent,
  panelId: PANEL_ID,
};
exports.__share = {
  roomForSourceDoc: roomForSourceDoc,
  roomInfoText: roomInfoText,
  parseDiscoverQuery: parseDiscoverQuery,
  filterDiscoverRooms: filterDiscoverRooms,
  sortDiscoverRooms: sortDiscoverRooms,
};
exports.apply = function apply(ctx) {
  ctx.slots.inject('main', function () {
    return ctx.slots.register({ name: 'main', key: PANEL_ID }, App);
  });
  ctx.slots.inject('sidebar.panellist', function () {
    return ctx.slots.register({
      name: 'sidebar.panellist',
      id: PANEL_ID,
      order: 20,
      label: '阅读',
    }, ReadingPanelIcon);
  });
};
