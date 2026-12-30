function issueTone(code) {
  if (code === 'TRUSTED') return 'green';
  if (code === 'SCRIPT_TRUST_REQUIRED' || code === 'BROWSER_NEEDED' || code === 'LOGIN_INFO') return 'amber';
  if (code === 'SCRIPT_UNSUPPORTED' || code === 'NON_TEXT' || code === 'NAVIGATION_ONLY' || code === 'INCOMPLETE') return 'red';
  return 'gray';
}

function sourceNeedsAttention(s) {
  return s.needsTrust || (s.issues || []).some(function (issue) {
    return issue.code !== 'LOGIN_INFO' && issue.code !== 'TRUSTED' && issue.code !== 'SEARCH_UNAVAILABLE';
  });
}

function importModeSelect(props) {
  return h('select', { className: 'rlg-select', style: { width: '148px', flex: 'none' }, value: props.value, 'aria-label': '已存在书源的处理方式', onChange: function (ev) { props.onChange(ev.target.value); } },
    h('option', { value: 'skip' }, '跳过已存在'),
    h('option', { value: 'overwrite' }, '覆盖并更新')
  );
}

function SourcesView(props) {
  var boot = props.boot;
  var sources = boot.sources || [];
  var notify = props.notify;
  var refresh = props.onRefresh;
  var importOpenState = useState(sources.length === 0);
  var importOpen = importOpenState[0];
  var setImportOpen = importOpenState[1];
  var tabState = useState('url');
  var importTab = tabState[0];
  var setImportTab = tabState[1];
  var modeState = useState('skip');
  var mode = modeState[0];
  var setMode = modeState[1];
  var urlState = useState('');
  var urlInput = urlState[0];
  var setUrlInput = urlState[1];
  var pasteState = useState('');
  var pasteText = pasteState[0];
  var setPasteText = pasteState[1];
  var importingState = useState(false);
  var importing = importingState[0];
  var setImporting = importingState[1];
  var importErrorState = useState('');
  var importError = importErrorState[0];
  var setImportError = importErrorState[1];
  var importResultState = useState(null);
  var importResult = importResultState[0];
  var setImportResult = importResultState[1];
  var filterState = useState('all');
  var filter = filterState[0];
  var setFilter = filterState[1];
  var searchState = useState('');
  var search = searchState[0];
  var setSearch = searchState[1];
  var groupFilterState = useState('');
  var groupFilter = groupFilterState[0];
  var setGroupFilter = groupFilterState[1];
  var busyIdState = useState('');
  var busyId = busyIdState[0];
  var setBusyId = busyIdState[1];
  var testingIdState = useState('');
  var testingId = testingIdState[0];
  var setTestingId = testingIdState[1];
  var sheetIdState = useState('');
  var sheetId = sheetIdState[0];
  var setSheetId = sheetIdState[1];

  async function doRefresh() {
    try { await refresh(); } catch (err) { notify(errorText(err), 'error'); }
  }

  async function runImport(kind, payload, label) {
    if (importing) return;
    setImportError('');
    setImportResult(null);
    if (kind === 'url' && !/^https?:\/\//i.test(urlInput.trim())) {
      setImportError('请输入以 http:// 或 https:// 开头的书源 JSON 链接。');
      return;
    }
    if (kind === 'paste' && !pasteText.trim()) {
      setImportError('请先粘贴书源 JSON 文本。');
      return;
    }
    setImporting(true);
    try {
      var data;
      if (kind === 'url') data = await api('POST', '/sources/import-url', { url: urlInput.trim(), mode: mode });
      else data = await api('POST', '/sources/import', { payload: kind === 'paste' ? pasteText : payload, sourceLabel: label || '', mode: mode });
      setImportResult(data);
      if (kind === 'paste') setPasteText('');
      await doRefresh();
      if (data.failed > 0) notify('导入完成：新增 ' + data.added + '、更新 ' + data.updated + '、跳过 ' + data.skipped + '、失败 ' + data.failed + '。', 'error');
      else notify('导入完成：新增 ' + data.added + '、更新 ' + data.updated + '、跳过 ' + data.skipped + '。', 'success');
    } catch (err) {
      setImportError(errorText(err));
    }
    setImporting(false);
  }

  async function onFileChange(ev) {
    var file = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (!file) return;
    var maxBytes = boot.limits && boot.limits.maxImportBytes ? boot.limits.maxImportBytes : 4 * 1024 * 1024;
    if (file.size > maxBytes) {
      setImportResult(null);
      setImportError('文件大小 ' + (file.size / 1024 / 1024).toFixed(1) + ' MB，超过导入上限 ' + (maxBytes / 1024 / 1024).toFixed(1) + ' MB。');
      return;
    }
    setImportError('');
    var text;
    try { text = await file.text(); } catch (err) { setImportError('读取文件失败：' + errorText(err)); return; }
    await runImport('file', text, file.name);
  }

  async function toggleEnabled(source) {
    setBusyId(source.id);
    try {
      var data = await api('PATCH', '/source', { id: source.id, enabled: !source.enabled });
      props.onBootstrap(data.bootstrap);
      notify((!source.enabled ? '已启用：' : '已停用：') + source.sourceName, 'success');
    } catch (err) { notify(errorText(err), 'error'); }
    setBusyId('');
  }

  async function testSource(source) {
    if (testingId) return;
    setTestingId(source.id);
    try {
      var keyword = (source.lastTestResult && source.lastTestResult.keyword) || '我';
      var data = await api('POST', '/source/test', { id: source.id, keyword: keyword });
      props.onBootstrap(data.bootstrap);
      var r = data.result;
      if (r.ok) notify('测试通过：“' + source.sourceName + '”搜索“' + r.keyword + '”返回 ' + r.count + ' 条结果。' + (r.readRestricted ? '（未信任脚本源，仅可搜索，阅读前需审阅并信任）' : ''), 'success');
      else notify('测试失败：“' + source.sourceName + '” · ' + ((r.error && r.error.message) || '没有返回结果'), 'error');
    } catch (err) { notify('测试失败：' + errorText(err), 'error'); }
    setTestingId('');
  }

  var counts = {
    all: sources.length,
    enabled: sources.filter(function (s) { return s.enabled; }).length,
    attention: sources.filter(sourceNeedsAttention).length,
    disabled: sources.filter(function (s) { return !s.enabled; }).length,
  };
  function categoriesOf(s) {
    return Array.isArray(s.categories) && s.categories.length ? s.categories : ['未分类'];
  }
  var categoryCounts = Object.create(null);
  sources.forEach(function (s) {
    categoriesOf(s).forEach(function (name) { categoryCounts[name] = (categoryCounts[name] || 0) + 1; });
  });
  var categoryOptions = Object.keys(categoryCounts).sort(function (a, b) {
    if (categoryCounts[b] !== categoryCounts[a]) return categoryCounts[b] - categoryCounts[a];
    return a.localeCompare(b, 'zh-CN');
  });
  var q = search.trim().toLowerCase();
  var filtered = sources.filter(function (s) {
    if (filter === 'enabled' && !s.enabled) return false;
    if (filter === 'disabled' && s.enabled) return false;
    if (filter === 'attention' && !sourceNeedsAttention(s)) return false;
    if (groupFilter && categoriesOf(s).indexOf(groupFilter) < 0) return false;
    if (q) {
      var hay = ((s.sourceName || '') + ' ' + (s.sourceUrl || '') + ' ' + (s.sourceGroup || '') + ' ' + categoriesOf(s).join(' ')).toLowerCase();
      if (hay.indexOf(q) < 0) return false;
    }
    return true;
  });
  var filterLabels = [['all', '全部'], ['enabled', '已启用'], ['attention', '需处理'], ['disabled', '已停用']];

  function renderImportResult() {
    if (!importResult) return null;
    var failedRows = (importResult.results || []).filter(function (r) { return !r.ok; });
    return h('div', { className: 'rlg-import-result' },
      h('div', { className: 'rlg-statgrid' },
        h('div', { className: 'rlg-stat' }, h('b', null, importResult.total || 0), h('span', null, '读取')),
        h('div', { className: 'rlg-stat' }, h('b', { className: 'rlg-text-ok' }, importResult.added || 0), h('span', null, '新增')),
        h('div', { className: 'rlg-stat' }, h('b', null, importResult.updated || 0), h('span', null, '更新')),
        h('div', { className: 'rlg-stat' }, h('b', null, importResult.skipped || 0), h('span', null, '跳过')),
        h('div', { className: 'rlg-stat' }, h('b', { className: importResult.failed ? 'rlg-text-danger' : '' }, importResult.failed || 0), h('span', null, '失败'))
      ),
      importResult.failed ? h('div', { className: 'rlg-banner rlg-banner-warn' },
        h('div', { className: 'rlg-grow' },
          h('strong', null, '部分书源未导入：'),
          failedRows.map(function (r, i) { return h('div', { key: i, className: 'rlg-break' }, '#' + ((r.index || 0) + 1) + ' ' + (r.sourceName ? '“' + r.sourceName + '” ' : '') + ((r.error && r.error.message) || '未知错误')); })
        )
      ) : null,
      (!importResult.failed && importResult.total > 0) ? h('div', { className: 'rlg-banner rlg-banner-ok' }, h('div', null, '全部 ' + importResult.total + ' 个书源处理完成。请检查下方书源列表；包含脚本或依赖浏览器的书源会标出需要处理的事项。')) : null
    );
  }

  return h('div', { className: 'rlg-view' },
    h('div', { className: 'rlg-view-head' },
      h('div', null,
        h('h2', { className: 'rlg-view-title' }, '书源'),
        h('div', { className: 'rlg-view-sub' }, '导入 Legado JSON 书源并管理启用、信任与测试。搜索会调用已启用书源中的脚本；未信任脚本源仅允许用于搜索并展示结果，不能查看详情、阅读或加入书架。阅读前请审阅并信任当前版本。')
      ),
      h('div', { className: 'rlg-actions' },
        h('button', { type: 'button', className: cx('rlg-btn', importOpen ? '' : 'rlg-btn-primary'), onClick: function () { setImportOpen(!importOpen); } }, h(Icon, { name: importOpen ? 'close' : 'upload', size: 14 }), importOpen ? '收起导入面板' : '导入书源')
      )
    ),
    importOpen ? h('div', { className: 'rlg-import-panel' },
      h('div', { className: 'rlg-import-head' },
        h('div', null,
          h('div', { className: 'rlg-section-title' }, h(Icon, { name: 'upload', size: 15 }), '导入 Legado 书源'),
          h('div', { className: 'rlg-field-hint', style: { marginTop: '3px' } }, '支持标准书源 JSON 数组、单个书源对象，或带 sources 字段的包装对象；同一 bookSourceUrl 会更新到同一书源。')
        )
      ),
      h('div', { className: 'rlg-import-tabs', role: 'tablist', 'aria-label': '导入方式' },
        [['url', '通过链接'], ['file', '选择文件'], ['paste', '粘贴 JSON']].map(function (item) {
          return h('button', { key: item[0], type: 'button', role: 'tab', 'aria-selected': importTab === item[0], className: cx('rlg-import-tab', importTab === item[0] && 'active'), onClick: function () { setImportTab(item[0]); setImportError(''); } }, item[1]);
        })
      ),
      importTab === 'url' ? h('div', { className: 'rlg-import-grid' },
        h('input', { className: 'rlg-input', type: 'url', value: urlInput, placeholder: 'https://…/book-source.json', 'aria-label': '书源 JSON 链接', onChange: function (ev) { setUrlInput(ev.target.value); }, onKeyDown: function (ev) { if (ev.key === 'Enter') { ev.preventDefault(); runImport('url'); } } }),
        importModeSelect({ value: mode, onChange: setMode }),
        h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', disabled: importing, onClick: function () { runImport('url'); } }, importing ? h(Spinner) : h(Icon, { name: 'download', size: 14 }), importing ? '导入中…' : '导入链接')
      ) : null,
      importTab === 'url' ? h('div', { className: 'rlg-field-hint' }, 'DSH 会直接请求该链接并校验返回的书源 JSON。若链接返回 Cloudflare/人机验证页面而无法下载，本插件不会绕过验证：请在浏览器中完成验证后下载 JSON 文件，再用“选择文件”或“粘贴 JSON”。') : null,
      importTab === 'file' ? h('div', { className: 'rlg-import-grid' },
        h('label', { className: cx('rlg-btn', 'rlg-btn-primary'), style: importing ? { opacity: 0.55, pointerEvents: 'none' } : undefined },
          importing ? h(Spinner) : h(Icon, { name: 'file', size: 14 }),
          importing ? '读取并导入中…' : '选择书源 JSON 文件',
          h('input', { type: 'file', accept: '.json,.txt,application/json,text/plain', style: { display: 'none' }, disabled: importing, onChange: onFileChange })
        ),
        importModeSelect({ value: mode, onChange: setMode })
      ) : null,
      importTab === 'file' ? h('div', { className: 'rlg-field-hint' }, '文件只在浏览器内读取内容，然后提交给本机 DSH 阅读服务，不会上传到其他服务器。') : null,
      importTab === 'paste' ? h('div', { className: 'rlg-field' },
        h('textarea', { className: 'rlg-textarea', value: pasteText, placeholder: '[{"bookSourceUrl":"https://…","bookSourceName":"…","ruleSearch":{…}}]', 'aria-label': '粘贴书源 JSON', onChange: function (ev) { setPasteText(ev.target.value); } }),
        h('div', { className: 'rlg-row', style: { justifyContent: 'space-between' } },
          importModeSelect({ value: mode, onChange: setMode }),
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', disabled: importing, onClick: function () { runImport('paste'); } }, importing ? h(Spinner) : h(Icon, { name: 'upload', size: 14 }), importing ? '导入中…' : '导入粘贴内容')
        )
      ) : null,
      importError ? h(ErrorBanner, { message: importError, onDismiss: function () { setImportError(''); } }) : null,
      renderImportResult()
    ) : null,
    sources.length ? h('div', { className: 'rlg-source-toolbar' },
      h('div', { className: 'rlg-row', role: 'group', 'aria-label': '筛选书源' },
        filterLabels.map(function (item) {
          return h('button', { key: item[0], type: 'button', className: cx('rlg-chip-toggle', filter === item[0] && 'active'), 'aria-pressed': filter === item[0], onClick: function () { setFilter(item[0]); } },
            item[1], h('span', { className: 'rlg-text-faint' }, counts[item[0]])
          );
        })
      ),
      h('div', { className: 'rlg-grow' }),
      h('span', { className: 'rlg-text-faint' }, '显示 ' + filtered.length + ' / ' + sources.length),
      h('select', { className: 'rlg-select rlg-source-category-select', value: groupFilter, 'aria-label': '按分类筛选书源', onChange: function (ev) { setGroupFilter(ev.target.value); } },
        h('option', { value: '' }, '全部分类（' + sources.length + '）'),
        categoryOptions.map(function (name) {
          return h('option', { key: name, value: name }, name + '（' + categoryCounts[name] + '）');
        })
      ),
      h('input', { className: 'rlg-input', type: 'search', value: search, placeholder: '筛选书名 / 地址 / 分类…', 'aria-label': '筛选书源', onChange: function (ev) { setSearch(ev.target.value); } }),
      h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', onClick: function (ev) { ev.preventDefault(); props.onGoSearch && props.onGoSearch(groupFilter ? { categories: [groupFilter] } : undefined); } }, h(Icon, { name: 'search', size: 13 }), '去搜索')
    ) : null,
    !sources.length ? (!importOpen ? h('div', { className: 'rlg-panel' },
      h(EmptyState, { icon: 'source', title: '还没有书源', text: '导入 Legado 格式的书源 JSON 后，就可以按来源搜索书籍、查看详情目录并阅读正文。' },
        h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', onClick: function () { setImportOpen(true); } }, h(Icon, { name: 'upload', size: 14 }), '导入书源')
      )
    ) : null) : null,
    sources.length && filtered.length ? h('div', { className: 'rlg-source-list' },
      filtered.map(function (s) {
        var caps = s.capabilities || {};
        var testing = testingId === s.id;
        var busy = busyId === s.id;
        var last = s.lastTestResult;
        return h('div', { key: s.id, className: 'rlg-sourcecard' },
          h('div', { className: 'rlg-sourcecard-head' },
            h('div', { className: 'rlg-grow' },
              h('div', { className: 'rlg-sourcecard-title' }, s.sourceName),
              h('div', { className: 'rlg-sourcecard-meta' },
                categoriesOf(s).slice(0, 4).map(function (name) {
                  return h(Badge, { key: 'cat-' + name, tone: groupFilter === name ? 'blue' : 'gray', title: '书源分类' }, name);
                }),
                categoriesOf(s).length > 4 ? h('span', { className: 'rlg-text-faint', style: { fontSize: '11px' } }, '+' + (categoriesOf(s).length - 4)) : null,
                h(Badge, { tone: s.runtime === 'script' ? 'amber' : 'gray' }, s.runtime === 'script' ? '脚本' : '声明式'),
                s.runtime === 'script' && s.scriptTrusted ? h(Badge, { tone: 'green' }, '脚本已信任') : null,
                s.runtime === 'script' && s.needsTrust ? h(Badge, { tone: 'amber' }, '待审阅信任') : null,
                caps.searchable ? h(Badge, { tone: 'green' }, '可搜索') : null,
                caps.readable ? h(Badge, { tone: 'green' }, '可阅读') : null,
                caps.needsBrowser ? h(Badge, { tone: 'amber' }, '依赖桌面浏览器桥') : null
              )
            ),
            h('label', { className: 'rlg-switch', title: s.enabled ? '点击停用该书源' : '点击启用该书源' },
              h('input', { type: 'checkbox', checked: Boolean(s.enabled), disabled: busy, onChange: function () { toggleEnabled(s); } }),
              h('span', { className: 'rlg-switch-track' }),
              h('span', null, busy ? '保存中…' : (s.enabled ? '已启用' : '已停用'))
            )
          ),
          h('div', { className: 'rlg-sourcecard-url', title: s.sourceUrl }, s.sourceUrl),
          (s.issues || []).length ? h('div', { className: 'rlg-sourcecard-issues' },
            s.issues.slice(0, 6).map(function (issue, i) { return h('span', { key: i, className: 'rlg-badge rlg-badge-' + issueTone(issue.code), title: issue.code }, issue.label); }),
            s.issues.length > 6 ? h('span', { className: 'rlg-text-faint' }, '另有 ' + (s.issues.length - 6) + ' 项') : null
          ) : null,
          last ? h('div', { className: 'rlg-sourcecard-test', style: { color: last.ok ? 'var(--rlg-success)' : 'var(--rlg-danger)' } },
            last.ok
              ? ('上次测试成功 · 搜索“' + last.keyword + '”返回 ' + last.count + ' 条' + (last.readRestricted ? '（未信任脚本 · 仅搜索）' : '') + (last.sample && last.sample.length ? '，例如：' + last.sample.slice(0, 3).map(function (b) { return b.name; }).join('、') : ''))
              : ('上次测试失败 · ' + ((last.error && last.error.message) || '没有返回结果')),
            s.lastTestAt ? h('span', { className: 'rlg-text-faint' }, ' · ' + formatWhen(s.lastTestAt)) : null
          ) : null,
          h('div', { className: 'rlg-sourcecard-actions' },
            h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', onClick: function () { setSheetId(s.id); } }, h(Icon, { name: 'settings', size: 13 }), '管理 / 审阅'),
            h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: testing || !s.enabled, title: !s.enabled ? '请先启用该书源' : (s.needsTrust ? '运行搜索测试（未信任脚本仅用于搜索，不会解锁阅读）' : '用关键词测试搜索规则'), onClick: function () { testSource(s); } }, testing ? h(Spinner) : h(Icon, { name: 'refresh', size: 13 }), testing ? '测试中…' : '测试')
          )
        );
      })
    ) : null,
    sources.length && !filtered.length ? h('div', { className: 'rlg-panel' },
      h(EmptyState, { icon: 'search', title: '没有符合条件的书源', text: '调整筛选条件或清空搜索框。' },
        h('button', { type: 'button', className: 'rlg-btn', onClick: function () { setFilter('all'); setSearch(''); setGroupFilter(''); } }, '清除筛选')
      )
    ) : null,
    sheetId ? h(SourceSheet, {
      sourceId: sheetId, onClose: function () { setSheetId(''); }, notify: notify, refresh: refresh,
      onBootstrap: props.onBootstrap,
    }) : null
  );
}

function SourceSheet(props) {
  var sourceId = props.sourceId;
  var notify = props.notify;
  var detailState = useState(null);
  var detail = detailState[0];
  var setDetail = detailState[1];
  var loadingState = useState(true);
  var loading = loadingState[0];
  var setLoading = loadingState[1];
  var errorState = useState('');
  var error = errorState[0];
  var setError = errorState[1];
  var checkedState = useState(false);
  var trustChecked = checkedState[0];
  var setTrustChecked = checkedState[1];
  var trustingState = useState(false);
  var trusting = trustingState[0];
  var setTrusting = trustingState[1];
  var testKeywordState = useState('我');
  var testKeyword = testKeywordState[0];
  var setTestKeyword = testKeywordState[1];
  var testingState = useState(false);
  var testing = testingState[0];
  var setTesting = testingState[1];
  var testResultState = useState(null);
  var testResult = testResultState[0];
  var setTestResult = testResultState[1];
  var confirmDeleteState = useState(false);
  var confirmDelete = confirmDeleteState[0];
  var setConfirmDelete = confirmDeleteState[1];
  var deletingState = useState(false);
  var deleting = deletingState[0];
  var setDeleting = deletingState[1];
  var clearingState = useState(false);
  var clearing = clearingState[0];
  var setClearing = clearingState[1];
  var seqRef = useRef(0);
  var mountedRef = useRef(true);

  async function fetchDetail() {
    var seq = ++seqRef.current;
    setLoading(true);
    setError('');
    try {
      var data = await api('GET', '/source?id=' + encodeURIComponent(sourceId));
      if (!mountedRef.current || seq !== seqRef.current) return;
      setDetail(data.source);
    } catch (err) {
      if (!mountedRef.current || seq !== seqRef.current) return;
      setError(errorText(err));
    } finally {
      if (mountedRef.current && seq === seqRef.current) setLoading(false);
    }
  }

  useEffect(function () {
    mountedRef.current = true;
    setDetail(null);
    setTrustChecked(false);
    setTestResult(null);
    setConfirmDelete(false);
    fetchDetail();
    return function () { mountedRef.current = false; seqRef.current += 1; };
  }, [sourceId]);

  useEffect(function () {
    function onKey(ev) { if (ev.key === 'Escape' && !ReadingBridge.getState().open) props.onClose(); }
    window.addEventListener('keydown', onKey);
    return function () { window.removeEventListener('keydown', onKey); };
  }, [props.onClose]);

  async function setTrust(trusted) {
    setTrusting(true);
    try {
      var data = await api('POST', '/source/trust', { id: sourceId, trusted: trusted });
      props.onBootstrap(data.bootstrap);
      setTestResult(null);
      await fetchDetail();
      notify(trusted ? '已信任该书源当前版本的脚本。沙箱限制仍然生效。' : '已撤销该版本的脚本信任。', 'success');
    } catch (err) { notify(errorText(err), 'error'); }
    setTrusting(false);
  }

  async function runTest() {
    var kw = testKeyword.trim();
    if (!kw) { notify('请输入测试关键词。', 'error'); return; }
    setTesting(true);
    setTestResult(null);
    try {
      var data = await api('POST', '/source/test', { id: sourceId, keyword: kw });
      props.onBootstrap(data.bootstrap);
      setTestResult(data.result);
      await fetchDetail();
      if (data.result.ok) notify('测试通过：返回 ' + data.result.count + ' 条结果。' + (data.result.readRestricted ? '（未信任脚本源，仅可搜索）' : ''), 'success');
      else notify('测试失败：' + ((data.result.error && data.result.error.message) || '没有返回结果'), 'error');
    } catch (err) { notify('测试失败：' + errorText(err), 'error'); }
    setTesting(false);
  }

  function exportSource() {
    if (!detail) return;
    try {
      var blob = new Blob([detail.rawText], { type: 'application/json;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = (detail.sourceName || 'book-source').replace(/[\\/:*?"<>|]+/g, '_') + '.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
      notify('已导出该书源的原始 JSON。', 'success');
    } catch (err) { notify('导出失败：' + errorText(err), 'error'); }
  }

  async function deleteSource() {
    setDeleting(true);
    try {
      var data = await api('DELETE', '/source', { id: sourceId });
      props.onBootstrap(data.bootstrap);
      notify('已删除书源：' + (detail ? detail.sourceName : sourceId), 'success');
      props.onClose();
    } catch (err) {
      notify('无法删除书源：' + errorText(err), 'error');
      setConfirmDelete(false);
    }
    setDeleting(false);
  }

  async function clearSession() {
    setClearing(true);
    try {
      await api('POST', '/source/clear-cookies', { id: sourceId });
      notify('已清除该书源的 Cookies、脚本变量与桌面书源会话；书籍与阅读进度不受影响。', 'success');
      await fetchDetail();
    } catch (err) { notify('清除会话失败：' + errorText(err), 'error'); }
    setClearing(false);
  }

  function openBrowser(target) {
    if (!detail) return;
    ReadingBridge.open({
      id: detail.id, sourceName: detail.sourceName, sourceUrl: detail.sourceUrl, loginUrl: detail.loginUrl,
      browserSession: detail.browserSession,
    }, target);
  }

  var body;
  if (loading && !detail) body = h('div', { className: 'rlg-row', style: { justifyContent: 'center', padding: '40px 0', color: 'var(--rlg-text-2)' } }, h(Spinner), h('span', null, '正在加载书源详情…'));
  else if (error && !detail) body = h(ErrorBanner, { message: error, onRetry: fetchDetail });
  else if (!detail) body = null;
  else {
    var caps = detail.capabilities || {};
    var rs = detail.ruleSummary || {};
    var hasScript = detail.runtime === 'script';
    var trusted = Boolean(detail.scriptTrusted);
    var ruleKeys = function (obj) { return Object.keys(obj || {}).filter(function (k) { return obj[k] !== undefined && obj[k] !== null && String(obj[k]).trim() !== ''; }).length; };
    body = h(React.Fragment, null,
      error ? h(ErrorBanner, { message: error, onRetry: fetchDetail, onDismiss: function () { setError(''); } }) : null,
      h('div', { className: 'rlg-sheet-section' },
        h('div', { className: 'rlg-sheet-section-title' }, '基本信息'),
        h('div', { className: 'rlg-kv' },
          h('div', { className: 'rlg-kv-row' }, h('span', { className: 'rlg-kv-key' }, '来源地址'), h('span', { className: 'rlg-kv-val rlg-mono' }, detail.sourceUrl)),
          h('div', { className: 'rlg-kv-row' }, h('span', { className: 'rlg-kv-key' }, '分类'), h('span', { className: 'rlg-kv-val' }, (detail.categories && detail.categories.length ? detail.categories.join('、') : (detail.sourceGroup || '—')))),
          h('div', { className: 'rlg-kv-row' }, h('span', { className: 'rlg-kv-key' }, '运行方式'), h('span', { className: 'rlg-kv-val' }, hasScript ? '包含脚本（未信任时仅可搜索；阅读需信任，QuickJS 沙箱执行）' : '声明式规则（无需执行脚本）')),
          h('div', { className: 'rlg-kv-row' }, h('span', { className: 'rlg-kv-key' }, '脚本状态'), h('span', { className: 'rlg-kv-val' }, hasScript ? (trusted ? '已信任当前版本' : '未信任（仅可搜索，不能阅读）') : '不适用')),
          h('div', { className: 'rlg-kv-row' }, h('span', { className: 'rlg-kv-key' }, '能力'), h('span', { className: 'rlg-kv-val' }, [caps.searchable ? '可搜索' : '不可搜索', caps.readable ? '可阅读' : '不可阅读', caps.needsBrowser ? '需要桌面浏览器桥' : '无需浏览器桥'].join(' · '))),
          h('div', { className: 'rlg-kv-row' }, h('span', { className: 'rlg-kv-key' }, '规则数量'), h('span', { className: 'rlg-kv-val' }, (detail.ruleCount || 0) + ' 条')),
          h('div', { className: 'rlg-kv-row' }, h('span', { className: 'rlg-kv-key' }, '更新时间'), h('span', { className: 'rlg-kv-val' }, formatWhen(detail.updatedAt) || '—'))
        )
      ),
      (detail.issues || []).length ? h('div', { className: 'rlg-sheet-section' },
        h('div', { className: 'rlg-sheet-section-title' }, '需要注意'),
        h('div', { className: 'rlg-sourcecard-issues' },
          detail.issues.map(function (issue, i) { return h('span', { key: i, className: 'rlg-badge rlg-badge-' + issueTone(issue.code) }, issue.label); })
        ),
        caps.missingApis && caps.missingApis.length ? h('div', { className: 'rlg-field-hint' }, '未覆盖的脚本 API：' + caps.missingApis.join('、')) : null,
        caps.browserApis && caps.browserApis.length ? h('div', { className: 'rlg-field-hint' }, '浏览器相关调用：' + caps.browserApis.join('、')) : null
      ) : null,
      hasScript ? h('div', { className: 'rlg-sheet-section' },
        h('div', { className: 'rlg-sheet-section-title' }, '脚本审阅'),
        h('div', { className: 'rlg-banner rlg-banner-warn' },
          h('div', null, '脚本会在受限的 QuickJS 沙箱内执行，只能访问阅读服务和允许的网络/宿主 API。未信任脚本会自动参与搜索，但只返回搜索结果，不能用于查看详情、目录、正文、加入书架或刷新内容。请阅读下方原文，确认来源可信后再信任；脚本被修改后信任会自动失效。')
        ),
        h('div', { className: 'rlg-row' },
          h('span', { className: 'rlg-badge ' + (trusted ? 'rlg-badge-green' : 'rlg-badge-amber') }, trusted ? '当前版本已信任' : '当前版本未信任'),
          h('span', { className: 'rlg-text-faint rlg-mono', title: detail.scriptHash }, '哈希 ' + String(detail.scriptHash || '').slice(0, 12) + '…'),
          trusted && detail.trustedAt ? h('span', { className: 'rlg-text-faint' }, '信任于 ' + formatWhen(detail.trustedAt)) : null
        ),
        h('details', { className: 'rlg-raw-details', open: true },
          h('summary', null, '书源原始 JSON / 脚本（' + Math.max(1, Math.round((detail.rawText || '').length / 1024)) + ' KB）'),
          h('pre', { className: 'rlg-pre' }, detail.scriptPreview || detail.rawText || '')
        ),
        trusted
          ? h('div', { className: 'rlg-row' },
              h('button', { type: 'button', className: 'rlg-btn rlg-btn-danger rlg-btn-sm', disabled: trusting, onClick: function () { setTrust(false); } }, trusting ? h(Spinner) : h(Icon, { name: 'close', size: 13 }), '撤销信任')
            )
          : h(React.Fragment, null,
              h('label', { className: 'rlg-check' },
                h('input', { type: 'checkbox', checked: trustChecked, onChange: function (ev) { setTrustChecked(ev.target.checked); } }),
                h('span', null, '我已阅读并理解上面的书源脚本，信任当前版本（哈希 ' + String(detail.scriptHash || '').slice(0, 12) + '…）在沙箱内执行。')
              ),
              h('div', { className: 'rlg-row' },
                h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary rlg-btn-sm', disabled: !trustChecked || trusting, onClick: function () { setTrust(true); } }, trusting ? h(Spinner) : h(Icon, { name: 'check', size: 13 }), trusting ? '保存中…' : '信任当前版本')
              )
            )
      ) : null,
      h('div', { className: 'rlg-sheet-section' },
        h('div', { className: 'rlg-sheet-section-title' }, '测试搜索'),
        h('div', { className: 'rlg-row' },
          h('input', { className: 'rlg-input', style: { flex: '1 1 180px', width: 'auto' }, value: testKeyword, placeholder: '测试关键词，如：我', maxLength: 60, 'aria-label': '测试关键词', onChange: function (ev) { setTestKeyword(ev.target.value); }, onKeyDown: function (ev) { if (ev.key === 'Enter') { ev.preventDefault(); runTest(); } } }),
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', disabled: testing || !detail.enabled, title: !detail.enabled ? '书源已停用' : (hasScript && !trusted ? '运行搜索测试（未信任脚本仅用于搜索，不会解锁阅读）' : '运行搜索测试'), onClick: runTest }, testing ? h(Spinner) : h(Icon, { name: 'search', size: 14 }), testing ? '测试中…' : '运行测试')
        ),
        !detail.enabled ? h('div', { className: 'rlg-field-hint' }, '书源当前已停用，启用后才能测试或用于搜索/阅读。') : null,
        hasScript && !trusted ? h('div', { className: 'rlg-field-hint' }, '该书源包含尚未信任的脚本：搜索测试可以运行，但只会返回搜索结果；查看详情、目录、正文与加入书架仍需先在上方审阅并信任当前版本。') : null,
        testResult ? h('div', { className: 'rlg-sourcecard-test', style: { color: testResult.ok ? 'var(--rlg-success)' : 'var(--rlg-danger)' } },
          testResult.ok
            ? ('测试成功 · “' + testResult.keyword + '” 返回 ' + testResult.count + ' 条 · 耗时 ' + (testResult.durationMs || 0) + ' ms' + (testResult.readRestricted ? ' · 未信任脚本源，仅可搜索' : '') + (testResult.sample && testResult.sample.length ? ' · 示例：' + testResult.sample.slice(0, 4).map(function (b) { return b.name + (b.author ? '（' + b.author + '）' : ''); }).join('、') : ''))
            : ('测试失败 · ' + ((testResult.error && testResult.error.message) || '没有返回结果') + (testResult.durationMs ? ' · 耗时 ' + testResult.durationMs + ' ms' : ''))
        ) : null,
        detail.lastTestResult && !testResult ? h('div', { className: 'rlg-field-hint' }, '上次保存的测试结果：' + (detail.lastTestResult.ok ? '成功，返回 ' + detail.lastTestResult.count + ' 条' : '失败') + (detail.lastTestAt ? '（' + formatWhen(detail.lastTestAt) + '）' : '')) : null
      ),
      h('div', { className: 'rlg-sheet-section' },
        h('div', { className: 'rlg-sheet-section-title' }, '登录与桌面内嵌浏览器'),
        h('div', { className: 'rlg-bridge-entry' },
          h('div', { className: 'rlg-grow' },
            h('div', { className: 'rlg-field-hint' },
              (caps.needsBrowser ? '该书源的规则依赖 WebView 网页能力，将由 DSH Desktop 的持久浏览器分区加载。' : '如果书源需要登录才能搜索或阅读，可在内嵌浏览器中手动登录。') +
              '登录完成后点击弹层里的“已完成登录，导入会话”，插件才会读取该书源分区的 Cookie 供请求使用。插件不会读取账号、密码或验证码。'
            ),
            detail.browserSession ? h('div', { className: 'rlg-row', style: { marginTop: '5px' } },
              h(Badge, { tone: 'green' }, '已导入会话 · ' + (detail.browserSession.cookieCount || 0) + ' 个 Cookie'),
              detail.browserSession.importedAt ? h('span', { className: 'rlg-text-faint' }, '导入于 ' + formatWhen(detail.browserSession.importedAt)) : null,
              detail.browserSession.expiresAt ? h('span', { className: 'rlg-text-faint' }, '最早过期 ' + formatWhen(detail.browserSession.expiresAt)) : null
            ) : h('div', { className: 'rlg-field-hint' }, '当前还没有导入过登录会话。若页面提示需要登录，请先打开登录页。')
          ),
          h('div', { className: 'rlg-row', style: { justifyContent: 'flex-start' } },
            h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary rlg-btn-sm', onClick: function () { openBrowser('login'); } }, h(Icon, { name: 'desktop', size: 13 }), detail.loginUrl ? '登录此源' : '打开书源页'),
            detail.sourceUrl && detail.loginUrl ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', onClick: function () { openBrowser('source'); } }, '打开主页') : null
          ),
          nativeReadingBridge() ? null : h('div', { className: 'rlg-field-hint rlg-text-warn' }, '尚未检测到 DSH Desktop 内嵌浏览器桥：打开后只会显示说明。请确认已应用桌面桥补丁并重启 DSH Desktop。')
        )
      ),
      h('div', { className: 'rlg-sheet-section' },
        h('div', { className: 'rlg-sheet-section-title' }, '规则摘要'),
        h('div', { className: 'rlg-kv' },
          h('div', { className: 'rlg-kv-row' }, h('span', { className: 'rlg-kv-key' }, '搜索地址'), h('span', { className: 'rlg-kv-val rlg-mono rlg-break' }, rs.searchUrl || '—')),
          h('div', { className: 'rlg-kv-row' }, h('span', { className: 'rlg-kv-key' }, '发现地址'), h('span', { className: 'rlg-kv-val rlg-mono rlg-break' }, rs.exploreUrl || '—')),
          h('div', { className: 'rlg-kv-row' }, h('span', { className: 'rlg-kv-key' }, '搜索规则'), h('span', { className: 'rlg-kv-val' }, ruleKeys(rs.search) + ' 项')),
          h('div', { className: 'rlg-kv-row' }, h('span', { className: 'rlg-kv-key' }, '详情规则'), h('span', { className: 'rlg-kv-val' }, ruleKeys(rs.bookInfo) + ' 项')),
          h('div', { className: 'rlg-kv-row' }, h('span', { className: 'rlg-kv-key' }, '目录规则'), h('span', { className: 'rlg-kv-val' }, ruleKeys(rs.toc) + ' 项')),
          h('div', { className: 'rlg-kv-row' }, h('span', { className: 'rlg-kv-key' }, '正文规则'), h('span', { className: 'rlg-kv-val' }, ruleKeys(rs.content) + ' 项')),
          h('div', { className: 'rlg-kv-row' }, h('span', { className: 'rlg-kv-key' }, 'JS Lib'), h('span', { className: 'rlg-kv-val' }, (rs.jsLibLength || 0) + ' 字符'))
        ),
        h('details', { className: 'rlg-raw-details' },
          h('summary', null, '查看规则摘要 JSON'),
          h('pre', { className: 'rlg-pre' }, JSON.stringify(rs, null, 2))
        )
      ),
      h('div', { className: 'rlg-sheet-section' },
        h('div', { className: 'rlg-sheet-section-title' }, '导出与维护'),
        h('div', { className: 'rlg-row' },
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', onClick: exportSource }, h(Icon, { name: 'download', size: 13 }), '导出原始 JSON'),
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', onClick: function () { fetchDetail(); }, disabled: loading }, loading ? h(Spinner) : h(Icon, { name: 'refresh', size: 13 }), '刷新'),
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: clearing, onClick: clearSession }, clearing ? h(Spinner) : h(Icon, { name: 'trash', size: 13 }), clearing ? '清理中…' : '清除会话（Cookie / 变量）')
        )
      ),
      h('div', { className: 'rlg-sheet-section' },
        h('div', { className: 'rlg-danger-zone' },
          h('div', { className: 'rlg-danger-zone-title' }, '危险操作'),
          h('div', { className: 'rlg-field-hint' }, '删除书源不会自动移出书架中由它加入的书籍；若仍有书架书籍绑定该书源，服务会拒绝删除。删除后无法恢复该书的阅读来源，除非重新导入并信任脚本。'),
          confirmDelete
            ? h('div', { className: 'rlg-row' },
                h('button', { type: 'button', className: 'rlg-btn rlg-btn-danger rlg-btn-sm', disabled: deleting, onClick: deleteSource }, deleting ? h(Spinner) : h(Icon, { name: 'trash', size: 13 }), deleting ? '删除中…' : '确认删除该书源'),
                h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: deleting, onClick: function () { setConfirmDelete(false); } }, '取消')
              )
            : h('div', { className: 'rlg-row' },
                h('button', { type: 'button', className: 'rlg-btn rlg-btn-danger rlg-btn-sm', onClick: function () { setConfirmDelete(true); } }, h(Icon, { name: 'trash', size: 13 }), '删除书源…')
              )
        )
      )
    );
  }

  return h('div', { className: 'rlg-sheet-backdrop', role: 'presentation', onMouseDown: function (ev) { if (ev.target === ev.currentTarget) props.onClose(); } },
    h('aside', { className: 'rlg-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': '书源管理' },
      h('div', { className: 'rlg-sheet-head' },
        h('div', { className: 'rlg-grow' },
          h('div', { className: 'rlg-sheet-title' }, detail ? detail.sourceName : '书源管理'),
          h('div', { className: 'rlg-sheet-sub' }, detail ? (detail.sourceGroup ? detail.sourceGroup + ' · ' : '') + detail.sourceUrl : '正在加载…')
        ),
        h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-icon rlg-sheet-close', onClick: props.onClose, 'aria-label': '关闭书源管理' }, h(Icon, { name: 'close', size: 18 }))
      ),
      h('div', { className: 'rlg-sheet-body' }, body)
    )
  );
}
