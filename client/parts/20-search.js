function SearchView(props) {
  var boot = props.boot;
  var seed = props.seed;
  var queryState = useState((seed && seed.keyword) || '');
  var query = queryState[0];
  var setQuery = queryState[1];
  var pickModeState = useState('auto');
  var pickMode = pickModeState[0];
  var setPickMode = pickModeState[1];
  var selectedState = useState(Array.isArray(seed && seed.sourceIds) ? seed.sourceIds.slice() : []);
  var selected = selectedState[0];
  var setSelected = selectedState[1];
  var selectedCategoriesState = useState(Array.isArray(seed && seed.categories) ? seed.categories.slice() : []);
  var selectedCategories = selectedCategoriesState[0];
  var setSelectedCategories = selectedCategoriesState[1];
  var resultsState = useState(null);
  var results = resultsState[0];
  var setResults = resultsState[1];
  var searchingState = useState(false);
  var searching = searchingState[0];
  var setSearching = searchingState[1];
  var errorState = useState('');
  var error = errorState[0];
  var setError = errorState[1];
  var addingState = useState('');
  var adding = addingState[0];
  var setAdding = addingState[1];
  var pageState = useState(1);
  var displayPage = pageState[0];
  var setDisplayPage = pageState[1];
  var collapsedState = useState({});
  var collapsed = collapsedState[0];
  var setCollapsed = collapsedState[1];
  var abortRef = useRef(null);
  var seqRef = useRef(0);
  var lastSeedRef = useRef(0);
  var resultsTopRef = useRef(null);

  var sources = (boot.sources || []).filter(function (s) {
    var c = s.capabilities || {};
    return s.enabled !== false && c.searchable && !c.navigationOnly;
  });
  function categoriesOf(source) {
    return Array.isArray(source.categories) && source.categories.length ? source.categories : ['未分类'];
  }
  var categoryCounts = Object.create(null);
  sources.forEach(function (s) {
    categoriesOf(s).forEach(function (name) {
      categoryCounts[name] = (categoryCounts[name] || 0) + 1;
    });
  });
  var categoryOptions = Object.keys(categoryCounts).sort(function (a, b) {
    if (categoryCounts[b] !== categoryCounts[a]) return categoryCounts[b] - categoryCounts[a];
    return a.localeCompare(b, 'zh-CN');
  });
  var validSelected = selected.filter(function (id) {
    return sources.some(function (s) { return s.id === id; });
  });
  var validSelectedCategories = selectedCategories.filter(function (name) {
    return categoryOptions.indexOf(name) >= 0;
  });
  var shelf = boot.shelf || [];

  function goToPage(page) {
    setDisplayPage(page);
    setTimeout(function () {
      var node = resultsTopRef.current;
      if (node && node.scrollIntoView) {
        try { node.scrollIntoView({ block: 'nearest' }); } catch (e) { /* ignore */ }
      }
    }, 0);
  }

  function toggleGroup(id) {
    setCollapsed(function (prev) {
      var next = Object.assign({}, prev);
      next[id] = !next[id];
      return next;
    });
  }

  function countCategorySources(cats) {
    if (!cats || !cats.length) return 0;
    return sources.filter(function (s) {
      var own = categoriesOf(s);
      for (var i = 0; i < cats.length; i++) {
        if (own.indexOf(cats[i]) >= 0) return true;
      }
      return false;
    }).length;
  }

  function currentSelection() {
    return {
      mode: pickMode,
      sourceIds: validSelected.slice(),
      categories: validSelectedCategories.slice(),
    };
  }

  function resetSelection() {
    setSelected([]);
    setSelectedCategories([]);
  }

  function stopSearch() {
    var controller = abortRef.current;
    if (!controller) return;
    try { controller.abort(); } catch (e) { /* ignore */ }
    setResults(function (prev) {
      if (!prev) return prev;
      return Object.assign({}, prev, { done: true, aborted: true });
    });
  }

  async function runSearch(keyword, selection, page) {
    var key = String(keyword === undefined ? query : keyword).trim();
    if (!key) {
      setError('请输入书名或作者关键词');
      setResults(null);
      return;
    }
    var mode = selection && selection.mode ? selection.mode : 'auto';
    var ids = mode === 'sources' && selection && Array.isArray(selection.sourceIds)
      ? selection.sourceIds.filter(function (id) { return sources.some(function (s) { return s.id === id; }); })
      : [];
    var cats = mode === 'category' && selection && Array.isArray(selection.categories)
      ? selection.categories.filter(function (name) { return categoryOptions.indexOf(name) >= 0; })
      : [];
    if (mode === 'sources' && !ids.length) {
      setError('请至少选择一个书源；也可以在“全部书源”或“按分类”下搜索。');
      return;
    }
    if (mode === 'category' && !cats.length) {
      setError('请至少选择一个书源分类。');
      return;
    }
    if (abortRef.current) { try { abortRef.current.abort(); } catch (e) { /* ignore */ } }
    var controller = new AbortController();
    abortRef.current = controller;
    var seq = ++seqRef.current;
    setSearching(true);
    setError('');
    setDisplayPage(1);
    setCollapsed({});
    var selectionLabel = ids.length ? 'explicit' : cats.length ? 'category' : 'auto';
    var expectedSources = ids.length ? ids.length : cats.length ? countCategorySources(cats) : sources.length;
    var initial = {
      keyword: key, page: 1, limit: 20,
      sourceSelection: selectionLabel, categories: cats,
      activeSources: boot.activeSources || 0,
      searchedSources: expectedSources,
      total: 0, completed: 0, groups: [], done: false, aborted: false,
    };
    setResults(initial);
    var body = { keyword: key, page: 1, limit: 20 };
    if (ids.length) body.sourceIds = ids;
    else if (cats.length) body.categories = cats;
    try {
      var res;
      try {
        res = await fetch(API + '/search/stream', {
          method: 'POST', credentials: 'same-origin',
          headers: { Accept: 'application/x-ndjson', 'Content-Type': 'application/json' },
          body: JSON.stringify(body), signal: controller.signal,
        });
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        var netErr = new Error('无法连接阅读服务：' + ((err && err.message) || '网络错误'));
        netErr.code = 'NETWORK';
        throw netErr;
      }
      if (!res.ok) {
        var info = {};
        try {
          var raw = await res.text();
          var parsed = raw ? JSON.parse(raw) : null;
          if (parsed && parsed.error) info = parsed.error;
        } catch (e) { /* ignore */ }
        var httpErr = new Error(info.message || ('请求失败（HTTP ' + res.status + '）'));
        httpErr.code = info.code || ('HTTP_' + res.status);
        throw httpErr;
      }
      var contentType = res.headers.get('content-type') || '';
      if (contentType.indexOf('application/x-ndjson') < 0) {
        var data = await res.json();
        if (seq !== seqRef.current) return;
        var fallbackGroups = Array.isArray(data.groups) ? data.groups : [];
        setResults(Object.assign({}, data, { groups: fallbackGroups, completed: fallbackGroups.length, done: true, aborted: false }));
        return;
      }
      if (!res.body || typeof res.body.getReader !== 'function') throw new Error('当前环境不支持流式搜索响应');
      var reader = res.body.getReader();
      var decoder = new TextDecoder();
      var buffer = '';
      var sawDone = false;

      function handleEvent(ev) {
        if (!ev || typeof ev !== 'object') return;
        if (ev.type === 'start') {
          setResults(function (prev) {
            if (!prev) return prev;
            return Object.assign({}, prev, {
              keyword: ev.keyword || prev.keyword,
              page: ev.page || prev.page,
              limit: ev.limit || prev.limit,
              sourceSelection: ev.sourceSelection || prev.sourceSelection,
              categories: Array.isArray(ev.categories) ? ev.categories : (prev.categories || []),
              activeSources: ev.activeSources !== undefined ? ev.activeSources : prev.activeSources,
              searchedSources: ev.searchedSources || prev.searchedSources,
              total: 0, completed: 0, groups: [], done: false, aborted: false,
            });
          });
        } else if (ev.type === 'group' && ev.group) {
          setResults(function (prev) {
            if (!prev) return prev;
            var groups = Array.isArray(prev.groups) ? prev.groups.slice() : [];
            var exists = false;
            for (var gi = 0; gi < groups.length; gi++) {
              if (groups[gi] && groups[gi].sourceId === ev.group.sourceId) { exists = true; break; }
            }
            if (!exists) groups.push(ev.group);
            return Object.assign({}, prev, {
              groups: groups,
              completed: typeof ev.completed === 'number' ? ev.completed : groups.length,
              total: typeof ev.total === 'number' ? ev.total : prev.total,
              searchedSources: ev.searchedSources || prev.searchedSources,
              done: false,
            });
          });
        } else if (ev.type === 'done' && ev.result) {
          sawDone = true;
          setResults(function (prev) {
            var merged = Object.assign({}, prev || {}, ev.result, { done: true, aborted: false });
            merged.groups = prev && Array.isArray(prev.groups) ? prev.groups : (Array.isArray(ev.result.groups) ? ev.result.groups : []);
            merged.completed = ev.result.searchedSources || merged.groups.length;
            merged.total = typeof ev.result.total === 'number' ? ev.result.total : merged.total;
            return merged;
          });
        } else if (ev.type === 'error') {
          sawDone = true;
          setError((ev.error && (ev.error.message || errorText(ev.error))) || '搜索失败');
          setResults(function (prev) { return prev ? Object.assign({}, prev, { done: true }) : prev; });
        }
      }

      function consumeLine(line) {
        var trimmed = line.trim();
        if (!trimmed) return;
        var ev;
        try { ev = JSON.parse(trimmed); } catch (e) { return; }
        handleEvent(ev);
      }

      while (true) {
        var chunk = await reader.read();
        if (seq !== seqRef.current) return;
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        var lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (var li = 0; li < lines.length; li++) consumeLine(lines[li]);
      }
      buffer += decoder.decode();
      if (buffer.trim()) consumeLine(buffer);
      if (seq !== seqRef.current) return;
      if (!sawDone) {
        setError('搜索连接提前结束，已显示已返回的部分结果');
        setResults(function (prev) { return prev ? Object.assign({}, prev, { done: true }) : prev; });
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        if (seq !== seqRef.current) return;
        setResults(function (prev) { return prev ? Object.assign({}, prev, { done: true, aborted: true }) : prev; });
        return;
      }
      if (seq !== seqRef.current) return;
      setError(errorText(err));
      setResults(function (prev) { return prev ? Object.assign({}, prev, { done: true }) : prev; });
    } finally {
      if (seq === seqRef.current) setSearching(false);
    }
  }

  useEffect(function () {
    if (!seed || !seed.nonce || seed.nonce === lastSeedRef.current) return;
    lastSeedRef.current = seed.nonce;
    var key = seed.keyword || '';
    var ids = Array.isArray(seed.sourceIds) ? seed.sourceIds.slice() : [];
    var cats = Array.isArray(seed.categories) ? seed.categories.slice() : [];
    var mode = cats.length ? 'category' : ids.length ? 'sources' : 'auto';
    setQuery(key);
    setSelected(ids);
    setSelectedCategories(cats);
    setPickMode(mode);
    if (key.trim()) runSearch(key, { mode: mode, sourceIds: ids, categories: cats }, 1);
  }, [seed && seed.nonce]);

  useEffect(function () {
    return function () {
      if (abortRef.current) { try { abortRef.current.abort(); } catch (e) { /* ignore */ } }
      seqRef.current += 1;
    };
  }, []);

  function onSubmit(ev) {
    ev.preventDefault();
    runSearch(query, currentSelection(), 1);
  }

  function toggleSource(id) {
    setSelected(function (prev) {
      if (prev.indexOf(id) >= 0) return prev.filter(function (x) { return x !== id; });
      return prev.concat([id]);
    });
  }

  function toggleCategory(name) {
    setSelectedCategories(function (prev) {
      if (prev.indexOf(name) >= 0) return prev.filter(function (x) { return x !== name; });
      return prev.concat([name]);
    });
  }

  function clearSelection() { setSelected([]); }
  function clearCategories() { setSelectedCategories([]); }

  async function addBook(book) {
    var key = bookKey(book);
    setAdding(key);
    try { await props.onAddToShelf(book); } catch (e) { /* App shows a toast */ }
    setAdding('');
  }

  function isInShelf(book) {
    for (var i = 0; i < shelf.length; i++) {
      if (shelf[i].bookId === book.bookId) return true;
      if (book.bookRef && shelf[i].bookRef === book.bookRef) return true;
    }
    return false;
  }

  function renderBook(book, group) {
    var key = bookKey(book);
    var inShelf = isInShelf(book);
    var busy = adding === key;
    var restricted = Boolean(book.readRestricted || (group && group.readRestricted));
    var restriction = (group && group.restriction) || book.restriction || '未信任脚本源仅返回搜索结果，不能查看详情、加入书架或阅读';
    return h('div', { key: key, className: 'rlg-bookrow' },
      h('div', { className: 'rlg-bookrow-cover', onClick: restricted ? undefined : function () { props.onOpenDetail(book); } },
        h(BookCover, { book: book, size: 'sm' })
      ),
      h('div', { className: 'rlg-bookrow-info' },
        h('div', { className: 'rlg-bookrow-title', role: 'button', tabIndex: restricted ? -1 : 0, onClick: restricted ? undefined : function () { props.onOpenDetail(book); }, onKeyDown: function (ev) { if (!restricted && ev.key === 'Enter') props.onOpenDetail(book); } }, book.name || '未命名'),
        h('div', { className: 'rlg-bookrow-meta' },
          book.author ? h('span', null, book.author) : null,
          book.kind ? h(Badge, null, book.kind) : null,
          book.wordCount ? h('span', null, String(book.wordCount)) : null,
          book.lastChapter ? h('span', { className: 'rlg-text-faint rlg-clamp-2', style: { maxWidth: '300px' } }, '最新：' + book.lastChapter) : null,
          restricted ? h(Badge, { tone: 'amber', title: restriction }, '未信任 · 仅搜索') : null
        ),
        book.intro ? h('div', { className: 'rlg-bookrow-intro rlg-clamp-2' }, book.intro) : null,
        h('div', { className: 'rlg-bookrow-actions' },
          restricted
            ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: true, title: restriction }, h(Icon, { name: 'alert', size: 13 }), '未信任脚本 · 仅可搜索（阅读前需先信任）')
            : h(React.Fragment, null,
              h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', onClick: function () { props.onOpenDetail(book); } }, '查看详情'),
              inShelf
                ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: true }, h(Icon, { name: 'check', size: 13 }), '已在书架')
                : h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary rlg-btn-sm', disabled: busy, onClick: function () { addBook(book); } }, busy ? h(Spinner) : h(Icon, { name: 'plus', size: 13 }), busy ? '加入中…' : '加入书架')
            )
        )
      )
    );
  }

  var allGroups = results && Array.isArray(results.groups) ? results.groups : [];
  var resultGroups = allGroups.filter(function (g) { return g && g.ok && Array.isArray(g.books) && g.books.length > 0; });
  var emptyGroups = allGroups.filter(function (g) { return !(g && g.ok && Array.isArray(g.books) && g.books.length > 0); });
  var PAGE_SIZE = 8;
  var totalPages = Math.max(1, Math.ceil(resultGroups.length / PAGE_SIZE));
  var currentPage = Math.min(Math.max(1, displayPage), totalPages);
  var pageStart = (currentPage - 1) * PAGE_SIZE;
  var pageGroups = resultGroups.slice(pageStart, pageStart + PAGE_SIZE);
  var completedSources = results ? (typeof results.completed === 'number' ? results.completed : allGroups.length) : 0;
  var searchedSources = results ? (results.searchedSources || 0) : 0;
  var totalBooks = results ? (results.total || 0) : 0;
  var searchDone = results ? Boolean(results.done) : false;
  var aborted = results ? Boolean(results.aborted) : false;
  var untrustedCount = sources.filter(function (s) { return s.needsTrust; }).length;
  var pickerSummary;
  if (pickMode === 'category') {
    pickerSummary = validSelectedCategories.length
      ? ('按分类搜索：' + validSelectedCategories.join('、') + '（' + countCategorySources(validSelectedCategories) + ' 个书源）')
      : '按分类搜索：尚未选择分类';
  } else if (pickMode === 'sources') {
    pickerSummary = validSelected.length
      ? ('按书源搜索：已指定 ' + validSelected.length + ' 个书源')
      : '按书源搜索：尚未选择书源';
  } else {
    pickerSummary = '全部书源：自动搜索 ' + sources.length + ' 个可搜索书源';
  }
  var hasSelection = validSelected.length > 0 || validSelectedCategories.length > 0;
  var resultSelectionLabel = '全部书源';
  if (results && results.sourceSelection === 'explicit') resultSelectionLabel = '指定书源';
  else if (results && results.sourceSelection === 'category') resultSelectionLabel = '按分类：' + (results.categories || []).join('、');
  function renderPagination(positionClass) {
    if (!resultGroups.length) return null;
    return h('div', { className: 'rlg-pagination ' + positionClass },
      h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: currentPage <= 1, onClick: function () { goToPage(currentPage - 1); } }, '上一页'),
      h('span', null, '第 ' + currentPage + ' / ' + totalPages + ' 页 · 每页最多 8 个有结果的源'),
      h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: currentPage >= totalPages, onClick: function () { goToPage(currentPage + 1); } }, '下一页')
    );
  }
  var paginationTop = renderPagination('rlg-pagination-top');
  var paginationBottom = renderPagination('rlg-pagination-bottom');
  var pickerContent;
  if (pickMode === 'category') {
    pickerContent = h('div', { className: 'rlg-category-picker' },
      h('div', { className: 'rlg-row', style: { justifyContent: 'space-between' } },
        h('div', { className: 'rlg-field-hint' }, categoryOptions.length
          ? '可多选分类（多个分类按“或”匹配）；搜索所选分类下全部已启用的可搜索书源，不限制书源数量。'
          : '当前没有可分类的书源。'),
        categoryOptions.length ? h('div', { className: 'rlg-row' },
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', onClick: function () { setSelectedCategories(categoryOptions.slice()); } }, '全选'),
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', onClick: function () { setSelectedCategories([]); } }, '清空')
        ) : null
      ),
      categoryOptions.length ? h('div', { className: 'rlg-category-picker-list' },
        categoryOptions.map(function (name) {
          var checked = validSelectedCategories.indexOf(name) >= 0;
          return h('label', { key: name, className: cx('rlg-chip-toggle', checked && 'active'), title: name + ' · ' + categoryCounts[name] + ' 个书源' },
            h('input', { type: 'checkbox', checked: checked, onChange: function () { toggleCategory(name); } }),
            h('span', { className: 'rlg-clamp-2' }, name),
            h('span', { className: 'rlg-text-faint', style: { fontSize: '11px' } }, categoryCounts[name])
          );
        })
      ) : null
    );
  } else if (pickMode === 'sources') {
    pickerContent = h('div', { className: 'rlg-source-picker' },
      h('div', { className: 'rlg-field-hint' }, '勾选一个或多个书源后点击“搜索”只在所选书源中查找。未信任的脚本书源也可以搜索，但只返回搜索结果；请先到“书源”页审阅并信任当前版本后再阅读、查看详情或加入书架。'),
      h('div', { className: 'rlg-source-picker-list' },
        sources.map(function (s) {
          var checked = validSelected.indexOf(s.id) >= 0;
          return h('label', { key: s.id, className: cx('rlg-chip-toggle', checked && 'active'), title: s.sourceName + (s.sourceUrl ? ' · ' + prettyHost(s.sourceUrl) : '') },
            h('input', { type: 'checkbox', checked: checked, onChange: function () { toggleSource(s.id); } }),
            h('span', { className: 'rlg-clamp-2' }, s.sourceName || '未命名书源'),
            s.runtime === 'script' ? h(Icon, { name: 'file', size: 12 }) : null,
            s.needsTrust ? h('span', { className: 'rlg-text-faint', style: { fontSize: '11px' } }, '未信任·仅搜索') : null
          );
        })
      )
    );
  } else {
    pickerContent = h('div', { className: 'rlg-source-picker' },
      h('div', { className: 'rlg-field-hint' }, '自动搜索全部 ' + sources.length + ' 个已启用且可搜索的书源（按可信度与兼容性优先级排序，不限制数量' + (untrustedCount ? '；其中 ' + untrustedCount + ' 个未信任脚本源仅用于搜索和展示结果' : '') + '）。')
    );
  }

  return h('div', { className: 'rlg-view' },
    h('div', { className: 'rlg-view-head' },
      h('div', null,
        h('h2', { className: 'rlg-view-title' }, '搜索书籍'),
        h('div', { className: 'rlg-view-sub' }, '搜索全部、按分类或指定书源查找；结果实时出现，可随时结束并保留已返回的结果。未信任脚本源只展示搜索结果，不能查看详情、加入书架或阅读。')
      )
    ),
    h('form', { className: 'rlg-searchbar', onSubmit: onSubmit, role: 'search' },
      h('input', {
        className: 'rlg-input', type: 'search', value: query, placeholder: '输入书名、作者或关键词…', 'aria-label': '搜索关键词',
        onChange: function (ev) { setQuery(ev.target.value); }, maxLength: 100, autoFocus: false,
      }),
      h('button', { type: 'submit', className: 'rlg-btn rlg-btn-primary', disabled: searching }, searching ? h(Spinner) : h(Icon, { name: 'search', size: 15 }), searching ? '搜索中…' : '搜索'),
      h('button', {
        type: 'button', className: 'rlg-btn rlg-btn-danger', disabled: !searching, onClick: stopSearch,
        title: searching ? '停止当前搜索，保留已经返回的结果' : '当前没有进行中的搜索',
      }, h(Icon, { name: 'close', size: 14 }), searching ? '结束搜索' : '已结束')
    ),
    sources.length ? h('details', { className: 'rlg-search-panel' },
      h('summary', null,
        h('span', null, pickerSummary),
        hasSelection ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', onClick: function (ev) { ev.preventDefault(); ev.stopPropagation(); resetSelection(); } }, '清空选择') : null
      ),
      h('div', { className: 'rlg-search-picker' },
        h('div', { className: 'rlg-import-tabs rlg-search-mode-tabs', role: 'tablist', 'aria-label': '搜索范围' },
          [['auto', '全部书源'], ['category', '按分类'], ['sources', '按书源']].map(function (item) {
            return h('button', {
              key: item[0], type: 'button', role: 'tab', 'aria-selected': pickMode === item[0],
              className: cx('rlg-import-tab', pickMode === item[0] && 'active'),
              onClick: function () { setPickMode(item[0]); setError(''); },
            }, item[1]);
          })
        ),
        pickerContent
      )
    ) : null,
    error ? h(ErrorBanner, { message: error, onRetry: query.trim() ? function () { runSearch(query, currentSelection(), 1); } : null }) : null,
    !sources.length && !results && !searching ? h('div', { className: 'rlg-panel' },
      h(EmptyState, { icon: 'source', title: '还没有可搜索的书源', text: '先导入 Legado 书源并启用。脚本书源在未信任时也可以参与搜索，但只会返回搜索结果；阅读前需要在“书源”页审阅并信任当前版本。' },
        h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', onClick: props.onGoSources }, h(Icon, { name: 'upload', size: 14 }), '去导入书源')
      )
    ) : null,
    !results && !searching && !error && sources.length ? h('div', { className: 'rlg-panel' },
      h(EmptyState, { icon: 'search', title: '开始找一本书', text: '输入关键词后按回车或点击“搜索”。可以在上方切换“全部书源 / 按分类 / 按书源”；结果会随书源返回实时出现并随时可停止，没有结果或失败的来源折叠在上方，每页展示 8 个有结果的来源。' })
    ) : null,
    searching && allGroups.length === 0 ? h('div', { className: 'rlg-panel', style: { padding: '42px 20px' } },
      h('div', { className: 'rlg-row', style: { justifyContent: 'center', color: 'var(--rlg-text-2)' } }, h(Spinner), h('span', null, '正在向书源查询，结果会实时出现，可随时点击“结束搜索”…' + (results && searchedSources ? '（已返回 ' + completedSources + ' / ' + searchedSources + ' 个书源）' : '')))
    ) : null,
    results ? h(React.Fragment, null,
      h('div', { className: 'rlg-search-summary', ref: resultsTopRef },
        h(Icon, { name: 'search', size: 14 }),
        h('span', null, '“' + results.keyword + '” · 已返回 ' + completedSources + (searchedSources ? ' / ' + searchedSources : '') + ' 个书源'),
        h('span', { className: 'rlg-badge rlg-badge-green' }, totalBooks + ' 本书'),
        h('span', { className: 'rlg-badge rlg-badge-blue' }, resultGroups.length + ' 个有结果'),
        emptyGroups.length ? h('span', { className: 'rlg-badge rlg-badge-gray' }, emptyGroups.length + ' 个无结果/失败') : null,
        h('span', { className: 'rlg-badge rlg-badge-gray', title: resultSelectionLabel }, resultSelectionLabel),
        aborted ? h('span', { className: 'rlg-badge rlg-badge-amber' }, '已手动结束') : null,
        searching ? h('span', { className: 'rlg-row' }, h(Spinner), h('span', null, '结果实时更新中…')) : null,
        !searching && searchDone ? h('span', { className: 'rlg-badge rlg-badge-gray' }, aborted ? '已保留当前结果' : '搜索完成') : null
      ),
      paginationTop,
      emptyGroups.length ? h('details', { className: 'rlg-search-panel rlg-noresult-panel' },
        h('summary', null, h('span', null, '无结果 / 搜索失败的书源（' + emptyGroups.length + '）')),
        h('div', { className: 'rlg-noresult-list' },
          emptyGroups.map(function (group) {
            var message = group.ok ? '' : ((group.error && (group.error.message || errorText(group.error))) || '搜索失败');
            var warnCount = (group.warnings || []).length;
            return h('div', { key: group.sourceId, className: 'rlg-noresult-row' },
              h('span', { className: 'rlg-noresult-name' }, group.sourceName),
              group.ok ? h('span', { className: 'rlg-badge rlg-badge-gray' }, '无匹配结果') : h('span', { className: 'rlg-badge rlg-badge-red' }, '搜索失败'),
              group.readRestricted ? h('span', { className: 'rlg-badge rlg-badge-amber' }, '未信任脚本 · 仅搜索') : null,
              warnCount ? h('span', { className: 'rlg-badge rlg-badge-amber' }, warnCount + ' 条警告') : null,
              message ? h('span', { className: 'rlg-noresult-msg' }, message) : null
            );
          })
        )
      ) : null,
      pageGroups.length ? h(React.Fragment, null, pageGroups.map(function (group) {
        var warnings = group.warnings || [];
        var isCollapsed = Boolean(collapsed[group.sourceId]);
        var restrictionBanner = group.readRestricted && group.ok && group.books.length
          ? h('div', { className: 'rlg-banner rlg-banner-warn', style: { margin: '8px 0' } },
            h('span', { className: 'rlg-banner-icon' }, h(Icon, { name: 'alert', size: 15 })),
            h('div', { className: 'rlg-grow' }, '此书源包含尚未信任的脚本：仅展示搜索结果，不能查看详情、加入书架或阅读。请先到“书源”页审阅并信任当前版本。')
          )
          : null;
        return h('section', { key: group.sourceId, className: cx('rlg-result-group', isCollapsed && 'rlg-result-group-collapsed'), 'aria-label': group.sourceName + ' 的搜索结果' },
          h('div', { className: 'rlg-result-group-head' },
            h('strong', null, group.sourceName),
            group.readRestricted ? h('span', { className: 'rlg-badge rlg-badge-amber' }, '未信任脚本 · 仅搜索') : null,
            group.ok
              ? h('span', { className: 'rlg-badge ' + (group.books.length ? 'rlg-badge-green' : 'rlg-badge-gray') }, group.books.length + ' 条')
              : h('span', { className: 'rlg-badge rlg-badge-red' }, '失败'),
            h('span', { className: 'rlg-text-faint' }, (group.durationMs || 0) + ' ms'),
            warnings.length ? h('span', { className: 'rlg-badge rlg-badge-amber' }, warnings.length + ' 条警告') : null,
            h('button', {
              type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm rlg-result-toggle',
              'aria-expanded': !isCollapsed, 'aria-controls': 'rlg-group-body-' + group.sourceId,
              onClick: function () { toggleGroup(group.sourceId); },
            },
              h('span', { style: { display: 'inline-flex', transform: isCollapsed ? 'rotate(0deg)' : 'rotate(90deg)', transition: 'transform 0.15s ease' } }, h(Icon, { name: 'chevron', size: 14 })),
              isCollapsed ? '展开' : '收起'
            )
          ),
          !isCollapsed ? h('div', { id: 'rlg-group-body-' + group.sourceId, className: 'rlg-result-group-body' },
            group.ok
              ? h(React.Fragment, null, restrictionBanner, group.books.map(function (book) { return renderBook(book, group); }))
              : h('div', { className: 'rlg-result-group-failed' }, h('div', { className: 'rlg-errorline' }, (group.error && (group.error.message || errorText(group.error))) || '该书源搜索失败')),
            warnings.length ? h('div', { className: 'rlg-result-group-warn' },
              warnings.map(function (w, i) { return h('div', { key: i }, '· ' + (w.message || w)); })
            ) : null
          ) : null
        );
      })) : (searchDone ? h('div', { className: 'rlg-panel' },
        h(EmptyState, {
          icon: 'search',
          title: aborted ? '搜索已结束，暂无结果' : '没有可展示的结果',
          text: aborted
            ? '你已经结束了搜索，已返回的书源暂未得到可展示的结果。可扩大搜索范围（如搜索全部分类）或换一个关键词后重试。'
            : '已返回的书源都没有匹配结果或搜索失败。可展开上方列表查看原因，或换一个关键词、调整搜索范围后重试。',
        })
      ) : null),
      paginationBottom
    ) : null
  );
}
