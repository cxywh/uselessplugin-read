var READER_THEMES = [
  { key: 'paper', label: '纸白' },
  { key: 'sepia', label: '羊皮纸' },
  { key: 'green', label: '护眼绿' },
  { key: 'dark', label: '夜间' },
];
var READER_LINE_OPTIONS = [1.45, 1.6, 1.75, 1.9, 2.05, 2.2, 2.4, 2.6];
var ANNOTATION_PALETTE = [
  { key: 'yellow', label: '黄色', css: '#facc15' },
  { key: 'green', label: '绿色', css: '#4ade80' },
  { key: 'blue', label: '蓝色', css: '#60a5fa' },
  { key: 'pink', label: '粉色', css: '#f472b6' },
  { key: 'purple', label: '紫色', css: '#a78bfa' },
];

function annotationSlice(paragraphs, startParagraph, startOffset, endParagraph, endOffset) {
  if (!Array.isArray(paragraphs) || startParagraph < 0 || endParagraph >= paragraphs.length || endParagraph < startParagraph) return '';
  if (startParagraph === endParagraph) return String(paragraphs[startParagraph] || '').slice(startOffset, endOffset);
  var parts = [String(paragraphs[startParagraph] || '').slice(startOffset)];
  for (var i = startParagraph + 1; i < endParagraph; i += 1) parts.push(String(paragraphs[i] || ''));
  parts.push(String(paragraphs[endParagraph] || '').slice(0, endOffset));
  return parts.join('\n');
}

function sortAnnotations(list) {
  return (Array.isArray(list) ? list.slice() : []).sort(function (a, b) {
    var sp = (Number(a && a.startParagraph) || 0) - (Number(b && b.startParagraph) || 0);
    if (sp !== 0) return sp;
    var so = (Number(a && a.startOffset) || 0) - (Number(b && b.startOffset) || 0);
    if (so !== 0) return so;
    return String((a && a.createdAt) || '').localeCompare(String((b && b.createdAt) || ''));
  });
}

function annotationForInterval(ann, paragraphIndex, paragraphLength) {
  var startParagraph = Number(ann && ann.startParagraph);
  var endParagraph = Number(ann && ann.endParagraph);
  if (!Number.isFinite(startParagraph) || !Number.isFinite(endParagraph)) return null;
  if (paragraphIndex < startParagraph || paragraphIndex > endParagraph) return null;
  var a = paragraphIndex === startParagraph ? Math.max(0, Math.min(paragraphLength, Number(ann.startOffset) || 0)) : 0;
  var b = paragraphIndex === endParagraph ? Math.max(0, Math.min(paragraphLength, Number(ann.endOffset) || 0)) : paragraphLength;
  if (b <= a) return null;
  return { a: a, b: b };
}

function ReaderView(props) {
  var boot = props.boot || {};
  var bootSettings = boot.settings || {};
  var book = props.book || {};
  var startIndex = (typeof props.startChapterIndex === 'number' && isFinite(props.startChapterIndex)) ? props.startChapterIndex : undefined;
  var notify = props.notify;

  var dataState = useState(null);
  var data = dataState[0];
  var setData = dataState[1];
  var loadingState = useState(true);
  var loading = loadingState[0];
  var setLoading = loadingState[1];
  var errorState = useState('');
  var error = errorState[0];
  var setError = errorState[1];
  var themeState = useState(READER_THEMES.some(function (t) { return t.key === bootSettings.theme; }) ? bootSettings.theme : 'paper');
  var theme = themeState[0];
  var setTheme = themeState[1];
  var fontState = useState(Number(bootSettings.fontPx) || 19);
  var fontPx = fontState[0];
  var setFontPx = fontState[1];
  var lineState = useState(Number(bootSettings.lineHeight) || 1.9);
  var lineHeight = lineState[0];
  var setLineHeight = lineState[1];
  var scrollInfoState = useState({ percent: 0, ratio: 0, offset: 0 });
  var scrollInfo = scrollInfoState[0];
  var setScrollInfo = scrollInfoState[1];
  var tocOpenState = useState(false);
  var tocOpen = tocOpenState[0];
  var setTocOpen = tocOpenState[1];
  var tocDataState = useState(null);
  var tocData = tocDataState[0];
  var setTocData = tocDataState[1];
  var tocLoadingState = useState(false);
  var tocLoading = tocLoadingState[0];
  var setTocLoading = tocLoadingState[1];
  var tocErrorState = useState('');
  var tocError = tocErrorState[0];
  var setTocError = tocErrorState[1];
  var tocFilterState = useState('');
  var tocFilter = tocFilterState[0];
  var setTocFilter = tocFilterState[1];
  var tocVisibleState = useState(160);
  var tocVisible = tocVisibleState[0];
  var setTocVisible = tocVisibleState[1];
  var addBusyState = useState(false);
  var addBusy = addBusyState[0];
  var setAddBusy = addBusyState[1];
  var closingState = useState(false);
  var closing = closingState[0];
  var setClosing = closingState[1];
  var saveErrorState = useState('');
  var saveError = saveErrorState[0];
  var setSaveError = saveErrorState[1];
  var annotationsState = useState([]);
  var annotations = annotationsState[0] || [];
  var setAnnotations = annotationsState[1];
  var selectionState = useState(null);
  var annotationSelection = selectionState[0];
  var setAnnotationSelection = selectionState[1];
  var annotationDraftState = useState(null);
  var annotationDraft = annotationDraftState[0];
  var setAnnotationDraft = annotationDraftState[1];
  var annotationSavingState = useState(false);
  var annotationSaving = annotationSavingState[0];
  var setAnnotationSaving = annotationSavingState[1];
  var annotationErrorState = useState('');
  var annotationError = annotationErrorState[0];
  var setAnnotationError = annotationErrorState[1];
  var annotationsOpenState = useState(false);
  var annotationsOpen = annotationsOpenState[0];
  var setAnnotationsOpen = annotationsOpenState[1];

  var surfaceRef = useRef(null);
  var readerRef = useRef(null);
  var mountedRef = useRef(false);
  var closedRef = useRef(false);
  var closingRef = useRef(false);
  var loadingRef = useRef(false);
  var dataRef = useRef(null);
  var inShelfRef = useRef(false);
  var onSaveRef = useRef(props.onSaveProgress);
  var onCloseRef = useRef(props.onClose);
  var tocOpenRef = useRef(false);
  var requestCloseRef = useRef(null);
  var loadSeqRef = useRef(0);
  var tocSeqRef = useRef(0);
  var failedTargetRef = useRef(startIndex);
  var firstIndexRef = useRef(startIndex);
  var initialRestoreRef = useRef(false);
  var initialOffsetRef = useRef(0);
  var restoreOffsetRef = useRef(0);
  var lastMetricsRef = useRef({ offset: 0, ratio: 0, percent: 0 });
  var saveTimerRef = useRef(null);
  var scrollRafRef = useRef(null);
  var saveChainRef = useRef(Promise.resolve());
  var tocLoadingRef = useRef(false);
  var annLoadSeqRef = useRef(0);
  var annotationDraftRef = useRef(null);
  var annotationsOpenRef = useRef(false);
  var selectionRef = useRef(null);

  onSaveRef.current = props.onSaveProgress;
  onCloseRef.current = props.onClose;
  tocOpenRef.current = tocOpen;
  annotationDraftRef.current = annotationDraft;
  annotationsOpenRef.current = annotationsOpen;
  selectionRef.current = annotationSelection;
  dataRef.current = data;

  var annotationBookId = data && data.bookId ? String(data.bookId) : '';
  var annotationChapterIndex = data && Number.isFinite(Number(data.chapterIndex)) ? Number(data.chapterIndex) : -1;

  function findShelfItem(bookObj, sourceHint) {
    var shelf = boot.shelf || [];
    var b = bookObj || {};
    var hint = sourceHint || {};
    var id = b.bookId || hint.bookId || '';
    var ref = b.bookRef || hint.bookRef || '';
    for (var i = 0; i < shelf.length; i++) {
      if (id && shelf[i].bookId === id) return shelf[i];
      if (ref && shelf[i].bookRef === ref) return shelf[i];
    }
    return null;
  }
  var shelfItem = findShelfItem(data, book);
  var inShelf = Boolean(shelfItem);
  inShelfRef.current = inShelf;

  var resolvedToc = tocData || (data && data.toc && Array.isArray(data.toc.chapters) ? data.toc : null);
  var tocChapters = (resolvedToc && Array.isArray(resolvedToc.chapters)) ? resolvedToc.chapters : [];
  var filteredToc = useMemo(function () {
    var q = tocFilter.trim().toLowerCase();
    if (!q) return tocChapters;
    return tocChapters.filter(function (c) { return String(c.title || '').toLowerCase().indexOf(q) >= 0; });
  }, [tocChapters, tocFilter]);
  var shownToc = filteredToc.slice(0, tocVisible);

  function getShelfProgressHint() {
    var item = findShelfItem(null, book);
    return item && item.progress ? item.progress : null;
  }

  function scrollMetrics(dataObj, el) {
    var maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    var offset = Math.max(0, Math.round(el.scrollTop));
    var ratio;
    if (maxScroll <= 1) ratio = 1;
    else ratio = Math.max(0, Math.min(1, el.scrollTop / maxScroll));
    var position = Number.isFinite(dataObj && dataObj.toc && dataObj.toc.position) && dataObj.toc.position >= 0 ? dataObj.toc.position : 0;
    var readable = Math.max(1, (dataObj && dataObj.toc && Number(dataObj.toc.readableCount)) || 1);
    var percent = Math.round(Math.max(0, Math.min(100, ((position + ratio) / readable) * 100)) * 100) / 100;
    return { offset: offset, ratio: ratio, percent: percent, position: position, readable: readable };
  }

  function buildProgressPayload(requireShelf) {
    var d = dataRef.current;
    if (!d || !d.bookId) return null;
    if (requireShelf && !inShelfRef.current) return null;
    var m = lastMetricsRef.current || { offset: 0, percent: 0 };
    if (surfaceRef.current) m = scrollMetrics(d, surfaceRef.current);
    return {
      bookId: d.bookId,
      patch: {
        chapterIndex: d.chapterIndex,
        chapterTitle: d.chapterTitle,
        chapterUrl: (d.chapter && d.chapter.url) || '',
        offset: m.offset,
        percent: m.percent,
      },
    };
  }

  function enqueueSave(bookId, patch, opts) {
    saveChainRef.current = saveChainRef.current.then(async function () {
      try {
        if (typeof onSaveRef.current === 'function') await onSaveRef.current(bookId, patch, opts || {});
        if (mountedRef.current) setSaveError('');
      } catch (err) {
        if (mountedRef.current) setSaveError(errorText(err));
      }
    });
    return saveChainRef.current;
  }

  function queueCurrentSave(requireShelf, opts) {
    var payload = buildProgressPayload(requireShelf !== false);
    if (!payload) return Promise.resolve();
    return enqueueSave(payload.bookId, payload.patch, opts || {});
  }

  function clearSaveTimer() {
    if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = null; }
  }

  function scheduleSave() {
    if (!inShelfRef.current || !dataRef.current) return;
    clearSaveTimer();
    saveTimerRef.current = setTimeout(function () {
      saveTimerRef.current = null;
      queueCurrentSave(true, { keepalive: false });
    }, 800);
  }

  function refreshScrollState(shouldSchedule) {
    var d = dataRef.current;
    var el = surfaceRef.current;
    if (!d || !el) return null;
    var m = scrollMetrics(d, el);
    lastMetricsRef.current = m;
    setScrollInfo({ percent: m.percent, ratio: m.ratio, offset: m.offset });
    if (shouldSchedule) scheduleSave();
    return m;
  }

  function handleScroll() {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(function () {
      scrollRafRef.current = null;
      if (!mountedRef.current) return;
      if (selectionRef.current) clearAnnotationSelection();
      refreshScrollState(true);
    });
  }

  async function loadReaderToc() {
    if (tocLoadingRef.current) return;
    var d = dataRef.current || book;
    var request = bookRequest(d);
    if (!request.bookRef && !request.bookId && !request.bookUrl) {
      setTocError('缺少书籍定位信息，无法加载目录。');
      return;
    }
    var seq = ++tocSeqRef.current;
    tocLoadingRef.current = true;
    setTocLoading(true);
    setTocError('');
    try {
      var res = await api('POST', '/toc', request);
      if (!mountedRef.current || seq !== tocSeqRef.current) return;
      setTocData(res.toc);
      setTocVisible(160);
    } catch (err) {
      if (!mountedRef.current || seq !== tocSeqRef.current) return;
      setTocError(errorText(err));
    }
    if (mountedRef.current && seq === tocSeqRef.current) {
      tocLoadingRef.current = false;
      setTocLoading(false);
    }
  }

  function openToc() {
    if (closing || closingRef.current || loadingRef.current || !dataRef.current) return;
    setAnnotationsOpen(false);
    setTocOpen(true);
    if (!tocData && !tocLoadingRef.current) loadReaderToc();
  }

  function closeToc() { setTocOpen(false); }

  async function openChapter(index, options) {
    var opts = options || {};
    if (loadingRef.current || closingRef.current) return;
    loadingRef.current = true;
    if (opts.fromUser) {
      clearSaveTimer();
      await queueCurrentSave(true, { keepalive: false });
    }
    if (!mountedRef.current || closingRef.current) {
      loadingRef.current = false;
      return;
    }
    var seq = ++loadSeqRef.current;
    var target = (typeof index === 'number' && isFinite(index)) ? index : null;
    if (target !== null) failedTargetRef.current = target;
    setLoading(true);
    setError('');
    var base = dataRef.current && dataRef.current.bookId ? bookRequest(dataRef.current) : bookRequest(book);
    if (!base.bookRef && !base.bookId && !base.bookUrl) {
      loadingRef.current = false;
      setLoading(false);
      setError('缺少书籍定位信息，请返回重新选择书籍。');
      return;
    }
    if (opts.initial && !base.snapshot && Object.keys(snapshotOf(book)).length) {
      base.snapshot = snapshotOf(book);
    }
    if (target !== null) base.chapterIndex = target;
    try {
      var res = await api('POST', '/read', base);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      var restore = 0;
      if (opts.restore) {
        var saved = opts.restoreOffset;
        if (saved === undefined || saved === null) {
          var p = res.progress || getShelfProgressHint();
          if (p && p.chapterIndex === res.chapterIndex) saved = p.offset;
        }
        restore = Math.max(0, Number(saved) || 0);
      }
      restoreOffsetRef.current = restore;
      lastMetricsRef.current = { offset: restore, ratio: 0, percent: 0 };
      failedTargetRef.current = res.chapterIndex;
      loadingRef.current = false;
      setError('');
      setSaveError('');
      clearNativeSelection();
      setData(res);
      setLoading(false);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      loadingRef.current = false;
      if (target === null) failedTargetRef.current = dataRef.current ? dataRef.current.chapterIndex : null;
      setError(errorText(err));
      setLoading(false);
    }
  }

  function retryLoad() {
    var target = failedTargetRef.current;
    openChapter(target === null || target === undefined ? undefined : target, {
      fromUser: false,
      restore: !dataRef.current && initialRestoreRef.current,
      restoreOffset: !dataRef.current ? initialOffsetRef.current : undefined,
    });
  }

  async function handleAdd() {
    if (addBusy) return;
    setAddBusy(true);
    try {
      await props.onAddToShelf(data || book);
      if (dataRef.current) {
        var payload = buildProgressPayload(false);
        if (payload) await enqueueSave(payload.bookId, payload.patch, { keepalive: false });
      }
    } catch (err) { /* App shows the toast */ }
    if (mountedRef.current) setAddBusy(false);
  }

  async function requestClose() {
    if (closedRef.current || closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    clearSaveTimer();
    if (loadingRef.current) {
      loadSeqRef.current += 1;
      loadingRef.current = false;
    }
    if (dataRef.current) {
      var payload = buildProgressPayload(true);
      if (payload) await enqueueSave(payload.bookId, payload.patch, { keepalive: true });
    }
    closedRef.current = true;
    if (typeof onCloseRef.current === 'function') onCloseRef.current();
  }
  requestCloseRef.current = requestClose;

  useEffect(function () {
    mountedRef.current = true;
    var saved = getShelfProgressHint();
    var restore = false;
    var offset = 0;
    if (saved) {
      if (firstIndexRef.current === undefined || firstIndexRef.current === saved.chapterIndex) {
        restore = true;
        offset = Math.max(0, Number(saved.offset) || 0);
      }
    }
    initialRestoreRef.current = restore;
    initialOffsetRef.current = offset;
    openChapter(firstIndexRef.current, { initial: true, restore: restore, restoreOffset: offset });

    function onKey(ev) {
      if (ev.key !== 'Escape' || ev.defaultPrevented) return;
      if (annotationDraftRef.current) { setAnnotationDraft(null); }
      else if (annotationsOpenRef.current) { setAnnotationsOpen(false); }
      else if (selectionRef.current) { clearAnnotationSelection(); }
      else if (tocOpenRef.current) { setTocOpen(false); }
      else if (typeof requestCloseRef.current === 'function') requestCloseRef.current();
    }
    window.addEventListener('keydown', onKey);
    return function () {
      mountedRef.current = false;
      window.removeEventListener('keydown', onKey);
      loadSeqRef.current += 1;
      tocSeqRef.current += 1;
      loadingRef.current = false;
      tocLoadingRef.current = false;
      clearSaveTimer();
      if (scrollRafRef.current !== null) { cancelAnimationFrame(scrollRafRef.current); scrollRafRef.current = null; }
    };
  }, []);

  useEffect(function () {
    if (!data || !surfaceRef.current) return;
    var el = surfaceRef.current;
    var maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    var target = Math.min(restoreOffsetRef.current || 0, maxScroll);
    el.scrollTop = target;
    var m = scrollMetrics(data, el);
    lastMetricsRef.current = m;
    setScrollInfo({ percent: m.percent, ratio: m.ratio, offset: m.offset });
    scheduleSave();
  }, [data]);

  useEffect(function () {
    if (!data) return;
    refreshScrollState(false);
  }, [fontPx, lineHeight]);

  useEffect(function () {
    return function () {
      if (mountedRef.current || closedRef.current) return;
      if (!inShelfRef.current || !dataRef.current) return;
      var payload = buildProgressPayload(true);
      if (payload && typeof onSaveRef.current === 'function') {
        try { Promise.resolve(onSaveRef.current(payload.bookId, payload.patch, { keepalive: true })).catch(function () {}); } catch (e) { /* ignore */ }
      }
    };
  }, []);

  useEffect(function () {
    var seq = ++annLoadSeqRef.current;
    var alive = true;
    if (!annotationBookId || annotationChapterIndex < 0) {
      setAnnotations([]);
      return function () { alive = false; };
    }
    api('GET', '/annotations?bookId=' + encodeURIComponent(annotationBookId) + '&chapterIndex=' + String(annotationChapterIndex))
      .then(function (res) {
        if (!alive || seq !== annLoadSeqRef.current) return;
        setAnnotations(sortAnnotations(res && res.annotations));
      })
      .catch(function (err) {
        if (!alive || seq !== annLoadSeqRef.current) return;
        setAnnotationError(errorText(err));
      });
    return function () { alive = false; };
  }, [annotationBookId, annotationChapterIndex]);

  useEffect(function () {
    setAnnotationSelection(null);
    selectionRef.current = null;
    setAnnotationDraft(null);
    annotationDraftRef.current = null;
    setAnnotationsOpen(false);
    setAnnotationError('');
    clearNativeSelection();
  }, [annotationBookId, annotationChapterIndex]);

  function clearNativeSelection() {
    try {
      var sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
      if (sel && sel.removeAllRanges) sel.removeAllRanges();
    } catch (err) { /* ignore */ }
  }

  function clearAnnotationSelection() {
    selectionRef.current = null;
    setAnnotationSelection(null);
    clearNativeSelection();
  }

  function annotationEligibleFor(dataObj) {
    if (!dataObj) return false;
    if (Number(dataObj.sourceType || 0) !== 0) return false;
    var c = dataObj.content;
    if (!c) return false;
    if (Array.isArray(c.media) && c.media.length > 0) return false;
    return Array.isArray(c.paragraphs) && c.paragraphs.length > 0;
  }

  function locateParagraphElement(node) {
    if (!node) return null;
    var el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || typeof el.closest !== 'function') return null;
    var p = el.closest('p[data-para-index]');
    if (!p || !surfaceRef.current || !surfaceRef.current.contains(p)) return null;
    return p;
  }

  function captureAnnotationSelection() {
    var d = dataRef.current;
    if (!d || loadingRef.current || closingRef.current || annotationDraftRef.current) return;
    if (!annotationEligibleFor(d)) return;
    var list = d.content && Array.isArray(d.content.paragraphs) ? d.content.paragraphs : [];
    var sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
    if (!sel || !sel.rangeCount) { clearAnnotationSelection(); return; }
    var range = sel.getRangeAt(0);
    if (!range || range.collapsed) { clearAnnotationSelection(); return; }
    var startEl = locateParagraphElement(range.startContainer);
    var endEl = locateParagraphElement(range.endContainer);
    if (!startEl || !endEl) { clearAnnotationSelection(); return; }
    var startParagraph = Number(startEl.getAttribute('data-para-index'));
    var endParagraph = Number(endEl.getAttribute('data-para-index'));
    if (!Number.isFinite(startParagraph) || !Number.isFinite(endParagraph) || endParagraph < startParagraph) {
      clearAnnotationSelection();
      return;
    }
    var startProbe = document.createRange();
    startProbe.selectNodeContents(startEl);
    startProbe.setEnd(range.startContainer, range.startOffset);
    var startOffset = startProbe.toString().length;
    var endProbe = document.createRange();
    endProbe.selectNodeContents(endEl);
    endProbe.setEnd(range.endContainer, range.endOffset);
    var endOffset = endProbe.toString().length;
    if (startParagraph === endParagraph && endOffset <= startOffset) { clearAnnotationSelection(); return; }
    var quote = annotationSlice(list, startParagraph, startOffset, endParagraph, endOffset);
    if (!String(quote || '').trim()) { clearAnnotationSelection(); return; }
    var rootRect = readerRef.current ? readerRef.current.getBoundingClientRect() : { left: 0, top: 0, width: 1100, height: 700 };
    var rect = range.getBoundingClientRect();
    if ((!rect || (rect.width === 0 && rect.height === 0)) && sel.rangeCount) rect = range.getBoundingClientRect();
    var half = Math.min(160, Math.max(70, rootRect.width / 2 - 8));
    var left = rect.left + rect.width / 2 - rootRect.left;
    left = Math.max(half, Math.min(rootRect.width - half, left));
    var top = rect.top - rootRect.top - 52;
    if (top < 8) top = rect.bottom - rootRect.top + 10;
    var payload = {
      startParagraph: startParagraph,
      startOffset: startOffset,
      endParagraph: endParagraph,
      endOffset: endOffset,
      quote: quote.slice(0, 2000),
      left: left,
      top: top,
    };
    selectionRef.current = payload;
    setAnnotationSelection(payload);
  }

  function handleArticleMouseUp(ev) {
    var target = ev && ev.target;
    if (target && typeof target.closest === 'function' && target.closest('.rlg-ann-highlight')) return;
    window.setTimeout(captureAnnotationSelection, 0);
  }

  function handleArticleKeyUp(ev) {
    if (ev && (ev.shiftKey || ev.key === 'Shift')) window.setTimeout(captureAnnotationSelection, 0);
  }

  function openCreateAnnotationDraft() {
    if (!annotationSelection || annotationSaving) return;
    var draft = {
      mode: 'create',
      annotationId: '',
      color: 'yellow',
      note: '',
      quote: annotationSelection.quote,
      startParagraph: annotationSelection.startParagraph,
      startOffset: annotationSelection.startOffset,
      endParagraph: annotationSelection.endParagraph,
      endOffset: annotationSelection.endOffset,
    };
    clearAnnotationSelection();
    setAnnotationError('');
    setAnnotationDraft(draft);
  }

  function openEditAnnotation(ann) {
    if (!ann || annotationSaving) return;
    clearAnnotationSelection();
    setAnnotationError('');
    setAnnotationsOpen(false);
    setAnnotationDraft({
      mode: 'edit',
      annotationId: ann.id,
      color: ann.color || 'yellow',
      note: ann.note || '',
      quote: ann.quote || '',
      startParagraph: Number(ann.startParagraph) || 0,
      startOffset: Number(ann.startOffset) || 0,
      endParagraph: Number(ann.endParagraph) || 0,
      endOffset: Number(ann.endOffset) || 0,
    });
  }

  async function applySelectionColor(colorKey) {
    if (!annotationSelection || annotationSaving || !dataRef.current) return;
    var d = dataRef.current;
    setAnnotationSaving(true);
    setAnnotationError('');
    try {
      var res = await api('POST', '/annotations', {
        bookId: d.bookId,
        chapterIndex: d.chapterIndex,
        chapterTitle: d.chapterTitle || '',
        quote: annotationSelection.quote,
        note: '',
        color: colorKey,
        startParagraph: annotationSelection.startParagraph,
        startOffset: annotationSelection.startOffset,
        endParagraph: annotationSelection.endParagraph,
        endOffset: annotationSelection.endOffset,
      });
      if (mountedRef.current && res && res.annotation) {
        setAnnotations(function (prev) { return sortAnnotations((prev || []).concat([res.annotation])); });
        clearAnnotationSelection();
        notify('已填充底色。', 'success');
      }
    } catch (err) {
      if (mountedRef.current) setAnnotationError(errorText(err));
    } finally {
      if (mountedRef.current) setAnnotationSaving(false);
    }
  }

  async function saveAnnotationDraft() {
    var draft = annotationDraftRef.current;
    var d = dataRef.current;
    if (!draft || !d || annotationSaving) return;
    if (String(draft.note || '').length > 4000) {
      setAnnotationError('批注最多 4000 个字。');
      return;
    }
    setAnnotationSaving(true);
    setAnnotationError('');
    try {
      var res;
      if (draft.mode === 'edit') {
        res = await api('PATCH', '/annotations', { id: draft.annotationId, note: draft.note || '', color: draft.color || 'yellow' });
      } else {
        res = await api('POST', '/annotations', {
          bookId: d.bookId,
          chapterIndex: d.chapterIndex,
          chapterTitle: d.chapterTitle || '',
          quote: draft.quote,
          note: draft.note || '',
          color: draft.color || 'yellow',
          startParagraph: draft.startParagraph,
          startOffset: draft.startOffset,
          endParagraph: draft.endParagraph,
          endOffset: draft.endOffset,
        });
      }
      if (!mountedRef.current) return;
      if (res && res.annotation) {
        setAnnotations(function (prev) {
          var next = (prev || []).filter(function (item) { return item.id !== res.annotation.id; });
          next.push(res.annotation);
          return sortAnnotations(next);
        });
      }
      setAnnotationDraft(null);
      annotationDraftRef.current = null;
      notify(draft.mode === 'edit' ? '批注已更新。' : '批注已保存。', 'success');
    } catch (err) {
      if (mountedRef.current) setAnnotationError(errorText(err));
    } finally {
      if (mountedRef.current) setAnnotationSaving(false);
    }
  }

  async function deleteAnnotationDraft() {
    var draft = annotationDraftRef.current;
    var d = dataRef.current;
    if (!draft || draft.mode !== 'edit' || !draft.annotationId || annotationSaving || !d) return;
    setAnnotationSaving(true);
    setAnnotationError('');
    try {
      await api('DELETE', '/annotations', { id: draft.annotationId });
      if (!mountedRef.current) return;
      setAnnotations(function (prev) {
        return (prev || []).filter(function (item) { return item.id !== draft.annotationId; });
      });
      setAnnotationDraft(null);
      annotationDraftRef.current = null;
      notify('批注已删除。', 'success');
    } catch (err) {
      if (mountedRef.current) setAnnotationError(errorText(err));
    } finally {
      if (mountedRef.current) setAnnotationSaving(false);
    }
  }

  function renderAnnotatedParagraph(paragraphText, paragraphIndex) {
    var text = String(paragraphText || '');
    var local = [];
    for (var ai = 0; ai < annotations.length; ai += 1) {
      var bounds = annotationForInterval(annotations[ai], paragraphIndex, text.length);
      if (bounds) local.push({ annotation: annotations[ai], a: bounds.a, b: bounds.b });
    }
    if (!local.length || !text.length) return text;
    var points = [0, text.length];
    for (var li = 0; li < local.length; li += 1) {
      points.push(local[li].a);
      points.push(local[li].b);
    }
    points = points.filter(function (v, idx, arr) { return v >= 0 && v <= text.length && arr.indexOf(v) === idx; }).sort(function (a, b) { return a - b; });
    var segments = [];
    for (var pi = 0; pi < points.length - 1; pi += 1) {
      var from = points[pi];
      var to = points[pi + 1];
      if (to <= from) continue;
      var active = local.filter(function (item) { return item.a <= from && item.b >= to; });
      if (active.length) {
        var top = active[active.length - 1];
        (function (ann) {
          segments.push(h('mark', {
            key: 'ann-' + paragraphIndex + '-' + from + '-' + to,
            className: 'rlg-ann-highlight rlg-ann-' + (ann.color || 'yellow'),
            'data-annotation-id': ann.id,
            title: ann.note ? ('批注：' + ann.note) : '点击编辑批注',
            onClick: function (ev) { ev.stopPropagation(); openEditAnnotation(ann); },
          }, text.slice(from, to)));
        })(top.annotation);
      } else {
        segments.push(text.slice(from, to));
      }
    }
    return segments;
  }

  var annotationsAllowed = annotationEligibleFor(data);
  var currentChapterIndex = data ? data.chapterIndex : null;
  var themeKnown = READER_THEMES.some(function (t) { return t.key === theme; });
  var lineOptions = READER_LINE_OPTIONS.slice();
  if (lineOptions.indexOf(lineHeight) < 0) lineOptions.push(lineHeight);
  lineOptions.sort(function (a, b) { return a - b; });
  var content = data && data.content ? data.content : null;
  var paragraphs = content && Array.isArray(content.paragraphs) ? content.paragraphs : [];
  var images = content && Array.isArray(content.images) ? content.images : [];
  var media = content && Array.isArray(content.media) ? content.media : [];
  var tocPosition = data && data.toc && Number.isFinite(data.toc.position) && data.toc.position >= 0 ? data.toc.position : 0;
  var readableCount = data && data.toc && data.toc.readableCount ? data.toc.readableCount : 0;
  var canReadContent = paragraphs.length > 0 || images.length > 0 || media.length > 0;

  function renderBar() {
    return h('div', { className: 'rlg-reader-bar' },
      h('div', { className: 'rlg-reader-bar-left' },
        h('button', { type: 'button', className: 'rlg-rbtn', onClick: requestClose, disabled: closing, title: '关闭阅读器（Esc）' }, closing ? h(Spinner) : h(Icon, { name: 'back', size: 15 }), '返回')
      ),
      h('div', { className: 'rlg-reader-bar-center' },
        h('div', { className: 'rlg-reader-book' }, (data && data.name) || book.name || '阅读'),
        h('div', { className: 'rlg-reader-chapter' }, data ? (data.chapterTitle || '未命名章节') : (error ? '加载失败' : '正在打开…'))
      ),
      h('div', { className: 'rlg-reader-bar-right' },
        annotationsAllowed ? h('button', { type: 'button', className: 'rlg-rbtn', onClick: function () { setTocOpen(false); setAnnotationsOpen(true); }, disabled: closing || loading || !data, title: '本章批注' }, h(Icon, { name: 'note', size: 15 }), '批注' + (annotations.length ? ' ' + annotations.length : '')) : null,
        h('button', { type: 'button', className: 'rlg-rbtn', onClick: openToc, disabled: closing || loading || !data, title: '目录' }, h(Icon, { name: 'list', size: 15 }), '目录'),
        h('button', { type: 'button', className: 'rlg-rbtn', onClick: requestClose, disabled: closing, title: '关闭阅读器' }, h(Icon, { name: 'close', size: 15 }), '关闭')
      )
    );
  }

  function renderTocDrawer() {
    if (!tocOpen) return null;
    return h(React.Fragment, null,
      h('div', { className: 'rlg-reader-drawer-backdrop', onClick: closeToc }),
      h('div', { className: 'rlg-reader-drawer', role: 'dialog', 'aria-label': '章节目录', onClick: function (ev) { ev.stopPropagation(); } },
        h('div', { className: 'rlg-reader-drawer-head' },
          h('div', { className: 'rlg-reader-drawer-title' }, '目录' + (tocChapters.length ? ' · ' + tocChapters.length + ' 项' : '')),
          h('button', { type: 'button', className: 'rlg-rbtn rlg-rbtn-sm rlg-rbtn-icon', onClick: closeToc, title: '关闭目录', 'aria-label': '关闭目录' }, h(Icon, { name: 'close', size: 15 }))
        ),
        h('div', { className: 'rlg-reader-drawer-body' },
          tocLoading ? h('div', { className: 'rlg-reader-loading' }, h(Spinner, { large: true }), h('div', null, '正在加载目录…')) : null,
          !tocLoading && tocError ? h('div', { className: 'rlg-reader-banner rlg-reader-banner-warn' },
            h('span', null, '目录加载失败：' + tocError),
            h('button', { type: 'button', className: 'rlg-rbtn rlg-rbtn-sm', onClick: loadReaderToc }, '重试')
          ) : null,
          !tocLoading && !tocError ? h(React.Fragment, null,
            h('input', { className: 'rlg-input', type: 'search', placeholder: '筛选章节标题…', value: tocFilter, 'aria-label': '筛选章节', onChange: function (ev) { setTocFilter(ev.target.value); setTocVisible(160); } }),
            filteredToc.length === 0 ? h('div', { className: 'rlg-reader-banner' }, '没有匹配的章节。') : h(React.Fragment, null,
              h('div', { className: 'rlg-drawer-toc' },
                shownToc.map(function (ch, i) {
                  var isVolume = Boolean(ch.isVolume);
                  var isCurrent = !isVolume && ch.index === currentChapterIndex;
                  return h('button', {
                    key: (ch.url || '') + ':' + ch.index + ':' + i, type: 'button',
                    className: 'rlg-toc-item' + (isCurrent ? ' current' : ''),
                    disabled: isVolume || closing,
                    onClick: function () { closeToc(); if (!isCurrent) openChapter(ch.index, { fromUser: true }); },
                    title: isVolume ? '分卷标题' : ('阅读：' + ch.title)
                  },
                    h('span', { className: 'rlg-toc-idx' }, isVolume ? '卷' : ('#' + (ch.index + 1))),
                    h('span', { className: 'rlg-toc-title' }, ch.title || '未命名章节'),
                    isCurrent ? h('span', { className: 'rlg-badge rlg-badge-amber' }, '当前') : null,
                    ch.isVip || ch.isPay ? h('span', { className: 'rlg-badge rlg-badge-amber' }, ch.isPay ? '付费' : 'VIP') : null
                  );
                })
              ),
              filteredToc.length > shownToc.length ? h('button', { type: 'button', className: 'rlg-rbtn rlg-rbtn-sm', onClick: function () { setTocVisible(tocVisible + 200); } }, '显示更多（剩余 ' + (filteredToc.length - shownToc.length) + ' 项）') : null
            )
          ) : null
        )
      )
    );
  }

  function updateAnnotationDraft(patch) {
    setAnnotationDraft(function (prev) {
      return prev ? Object.assign({}, prev, patch) : prev;
    });
  }

  function renderAnnotationToolbar() {
    if (!annotationSelection || !annotationsAllowed || annotationDraft || loading || closing) return null;
    return h('div', {
      className: 'rlg-ann-toolbar', role: 'toolbar', 'aria-label': '为选中文字添加批注',
      style: { left: annotationSelection.left + 'px', top: annotationSelection.top + 'px' },
      onMouseDown: function (ev) { ev.preventDefault(); ev.stopPropagation(); },
      onClick: function (ev) { ev.stopPropagation(); },
    },
      h('span', { className: 'rlg-ann-toolbar-label' }, annotationSaving ? '保存中…' : '底色'),
      ANNOTATION_PALETTE.map(function (item) {
        return h('button', {
          key: item.key, type: 'button', className: 'rlg-ann-dot rlg-ann-dot-' + item.key,
          title: '填充底色：' + item.label, 'aria-label': '填充底色：' + item.label,
          disabled: annotationSaving, onClick: function () { applySelectionColor(item.key); },
        });
      }),
      h('span', { className: 'rlg-ann-toolbar-sep' }),
      h('button', {
        type: 'button', className: 'rlg-ann-toolbtn', disabled: annotationSaving,
        title: '为选中的文字写批注', onClick: openCreateAnnotationDraft,
      }, h(Icon, { name: 'note', size: 13 }), '批注')
    );
  }

  function renderAnnotationEditor() {
    if (!annotationDraft) return null;
    var isEdit = annotationDraft.mode === 'edit';
    return h('div', {
      className: 'rlg-ann-editor-backdrop',
      onClick: function () { if (!annotationSaving) setAnnotationDraft(null); },
    },
      h('div', {
        className: 'rlg-ann-editor', role: 'dialog', 'aria-modal': 'true', 'aria-label': isEdit ? '编辑批注' : '添加批注',
        onClick: function (ev) { ev.stopPropagation(); },
      },
        h('div', { className: 'rlg-ann-editor-head' },
          h('div', { className: 'rlg-ann-editor-title' }, h(Icon, { name: 'note', size: 15 }), isEdit ? '编辑批注' : '添加批注'),
          h('button', {
            type: 'button', className: 'rlg-rbtn rlg-rbtn-sm rlg-rbtn-icon', title: '关闭（Esc）', 'aria-label': '关闭批注编辑器',
            disabled: annotationSaving, onClick: function () { setAnnotationDraft(null); },
          }, h(Icon, { name: 'close', size: 14 }))
        ),
        h('div', { className: 'rlg-ann-editor-quote' }, annotationDraft.quote || ''),
        annotationError ? h('div', { className: 'rlg-ann-editor-error' }, h(Icon, { name: 'alert', size: 14 }), h('span', null, annotationError)) : null,
        h('div', { className: 'rlg-ann-editor-label' }, '底色'),
        h('div', { className: 'rlg-ann-editor-colors' }, ANNOTATION_PALETTE.map(function (item) {
          var active = (annotationDraft.color || 'yellow') === item.key;
          return h('button', {
            key: item.key, type: 'button', className: 'rlg-ann-color-option' + (active ? ' active' : ''),
            title: item.label, 'aria-label': '底色：' + item.label, 'aria-pressed': active,
            disabled: annotationSaving, onClick: function () { updateAnnotationDraft({ color: item.key }); },
          }, h('span', { className: 'rlg-ann-dot rlg-ann-dot-' + item.key }), h('span', null, item.label));
        })),
        h('div', { className: 'rlg-ann-editor-label' }, '批注内容', h('span', { className: 'rlg-ann-editor-count' }, String(annotationDraft.note || '').length + ' / 4000')),
        h('textarea', {
          className: 'rlg-input rlg-ann-editor-textarea', rows: 5, maxLength: 4000,
          placeholder: '写下你的想法、摘录或疑问…（可留空，仅保留底色）',
          value: annotationDraft.note || '', disabled: annotationSaving,
          onChange: function (ev) { updateAnnotationDraft({ note: ev.target.value }); },
        }),
        h('div', { className: 'rlg-ann-editor-actions' },
          isEdit ? h('button', {
            type: 'button', className: 'rlg-rbtn rlg-ann-delete', disabled: annotationSaving,
            onClick: deleteAnnotationDraft, title: '删除这条批注',
          }, h(Icon, { name: 'trash', size: 13 }), '删除') : h('span', { className: 'rlg-ann-editor-hint' }, '保存后会立即标记正文'),
          h('div', { className: 'rlg-ann-editor-actions-right' },
            h('button', { type: 'button', className: 'rlg-rbtn', disabled: annotationSaving, onClick: function () { setAnnotationDraft(null); } }, '取消'),
            h('button', {
              type: 'button', className: 'rlg-rbtn rlg-rbtn-primary', disabled: annotationSaving,
              onClick: saveAnnotationDraft,
            }, annotationSaving ? h(Spinner) : h(Icon, { name: 'check', size: 13 }), annotationSaving ? '保存中…' : '保存批注')
          )
        )
      )
    );
  }

  function renderAnnotationDrawer() {
    if (!annotationsOpen) return null;
    return h(React.Fragment, null,
      h('div', { className: 'rlg-reader-drawer-backdrop', onClick: function () { setAnnotationsOpen(false); } }),
      h('div', {
        className: 'rlg-reader-drawer rlg-ann-drawer', role: 'dialog', 'aria-label': '本章批注',
        onClick: function (ev) { ev.stopPropagation(); },
      },
        h('div', { className: 'rlg-reader-drawer-head' },
          h('div', { className: 'rlg-reader-drawer-title' }, '本章批注' + (annotations.length ? ' · ' + annotations.length + ' 条' : '')),
          h('button', {
            type: 'button', className: 'rlg-rbtn rlg-rbtn-sm rlg-rbtn-icon', title: '关闭批注列表', 'aria-label': '关闭批注列表',
            onClick: function () { setAnnotationsOpen(false); },
          }, h(Icon, { name: 'close', size: 15 }))
        ),
        h('div', { className: 'rlg-reader-drawer-body' },
          h('div', { className: 'rlg-ann-drawer-tip' }, h(Icon, { name: 'note', size: 14 }), h('span', null, '在正文中选中一段文字，可填充底色或写批注；点击已有底色可编辑。')),
          annotationError ? h('div', { className: 'rlg-ann-editor-error' }, h(Icon, { name: 'alert', size: 14 }), h('span', null, annotationError)) : null,
          annotations.length === 0 ? h('div', { className: 'rlg-ann-empty' },
            h(Icon, { name: 'note', size: 24 }),
            h('div', null, '这一章还没有批注'),
            h('span', null, '选中正文中的文字即可开始。')
          ) : h('div', { className: 'rlg-ann-list' }, annotations.map(function (ann) {
            return h('button', {
              key: ann.id, type: 'button', className: 'rlg-ann-row',
              title: '点击编辑这条批注', onClick: function () { openEditAnnotation(ann); },
            },
              h('span', { className: 'rlg-ann-dot rlg-ann-dot-' + (ann.color || 'yellow') }),
              h('span', { className: 'rlg-ann-row-text' },
                h('span', { className: 'rlg-ann-row-quote' }, ann.quote || ''),
                h('span', { className: 'rlg-ann-row-note' + (ann.note ? '' : ' is-empty') }, ann.note || '仅填充底色，未填写批注'),
              ),
              h(Icon, { name: 'chevron', size: 14 })
            );
          }))
        )
      )
    );
  }

  if (!data && loading) {
    return h('div', { className: 'rlg-reader', 'data-theme': theme },
      renderBar(),
      h('div', { className: 'rlg-reader-loading' }, h(Spinner, { large: true }), h('div', null, '正在打开《' + (book.name || '这本书') + '》…'))
    );
  }

  if (!data && error) {
    return h('div', { className: 'rlg-reader', 'data-theme': theme },
      renderBar(),
      h('div', { className: 'rlg-reader-error' },
        h(Icon, { name: 'alert', size: 22 }),
        h('h3', null, '无法打开这一章'),
        h('p', { style: { lineHeight: 1.7, color: 'var(--rd-muted)' } }, error),
        h('div', { className: 'rlg-actions' },
          h('button', { type: 'button', className: 'rlg-rbtn rlg-rbtn-primary', onClick: retryLoad }, h(Icon, { name: 'refresh', size: 14 }), '重试'),
          h('button', { type: 'button', className: 'rlg-rbtn', onClick: requestClose }, '返回')
        )
      )
    );
  }

  if (!data) return null;

  return h('div', { className: 'rlg-reader', ref: readerRef, 'data-theme': theme, style: themeKnown ? undefined : undefined },
    renderBar(),
    h('div', { className: 'rlg-reader-toolrow' },
      h('div', { className: 'rlg-reader-tool-group' },
        h('span', null, '主题'),
        READER_THEMES.map(function (t) {
          return h('button', {
            key: t.key, type: 'button', className: 'rlg-reader-swatch' + (theme === t.key ? ' active' : ''),
            'data-swatch': t.key, title: t.label, 'aria-label': '主题：' + t.label, 'aria-pressed': theme === t.key,
            onClick: function () { setTheme(t.key); },
          });
        })
      ),
      h('div', { className: 'rlg-reader-tool-group' },
        h('span', null, '字号'),
        h('button', { type: 'button', className: 'rlg-rbtn rlg-rbtn-sm rlg-rbtn-icon', title: '减小字号', 'aria-label': '减小字号', disabled: fontPx <= 14, onClick: function () { setFontPx(Math.max(14, fontPx - 1)); } }, 'A-'),
        h('span', { style: { minWidth: '38px', textAlign: 'center', fontVariantNumeric: 'tabular-nums' } }, fontPx + 'px'),
        h('button', { type: 'button', className: 'rlg-rbtn rlg-rbtn-sm rlg-rbtn-icon', title: '增大字号', 'aria-label': '增大字号', disabled: fontPx >= 34, onClick: function () { setFontPx(Math.min(34, fontPx + 1)); } }, 'A+')
      ),
      h('div', { className: 'rlg-reader-tool-group' },
        h('span', null, '行距'),
        h('select', { value: lineHeight, 'aria-label': '行距', onChange: function (ev) { setLineHeight(Number(ev.target.value)); } },
          lineOptions.map(function (v) { return h('option', { key: v, value: v }, v.toFixed(2)); })
        )
      )
    ),
    h('div', { className: 'rlg-reader-surface', ref: surfaceRef, onScroll: handleScroll, tabIndex: 0, 'aria-label': '正文' },
      h('div', { className: 'rlg-reader-inner' },
        !inShelf ? h('div', { className: 'rlg-reader-banner rlg-reader-banner-warn' },
          h('span', null, h('strong', null, '这本书还没有加入书架'), '，当前阅读进度不会自动保存。'),
          h('button', { type: 'button', className: 'rlg-rbtn rlg-rbtn-primary rlg-rbtn-sm', disabled: addBusy || closing, onClick: handleAdd }, addBusy ? h(Spinner) : h(Icon, { name: 'plus', size: 13 }), addBusy ? '正在加入…' : '加入书架')
        ) : null,
        data.tocWarning ? h('div', { className: 'rlg-reader-banner rlg-reader-banner-warn' }, h('span', null, '目录提示：' + data.tocWarning)) : null,
        loading ? h('div', { className: 'rlg-reader-banner' }, h(Spinner), h('span', null, '正在加载目标章节…')) : null,
        error ? h('div', { className: 'rlg-reader-banner rlg-reader-banner-warn' },
          h('span', null, '章节加载失败：' + error),
          h('button', { type: 'button', className: 'rlg-rbtn rlg-rbtn-sm', onClick: retryLoad }, '重试')
        ) : null,
        saveError ? h('div', { className: 'rlg-reader-banner rlg-reader-banner-warn' }, h('span', null, '进度保存失败：' + saveError + '。阅读不受影响，下次翻页或滚动会重试。')) : null,
        annotationsAllowed && annotationError && !annotationDraft ? h('div', { className: 'rlg-reader-banner rlg-reader-banner-warn' }, h('span', null, '批注：' + annotationError)) : null,
        h('div', { className: 'rlg-reader-chapterhead', style: { fontSize: Math.min(28, fontPx + 4) + 'px' } },
          h('h1', { className: 'rlg-reader-chtitle' }, data.chapterTitle || '未命名章节'),
          h('div', { className: 'rlg-reader-meta' },
            h('span', null, data.sourceName || ''),
            data.author ? h(React.Fragment, null, h('span', { className: 'rlg-reader-meta-dot' }, '·'), h('span', null, data.author)) : null,
            h('span', { className: 'rlg-reader-meta-dot' }, '·'),
            h('span', null, data.fromCache ? '来自缓存' : '实时获取'),
            content && Number(content.pages) > 1 ? h(React.Fragment, null, h('span', { className: 'rlg-reader-meta-dot' }, '·'), h('span', null, '分 ' + content.pages + ' 页抓取')) : null
          )
        ),
        h('div', {
          className: 'rlg-reader-article', style: { fontSize: fontPx + 'px', lineHeight: String(lineHeight) },
          onMouseUp: handleArticleMouseUp, onKeyUp: handleArticleKeyUp,
        },
          canReadContent ? h(React.Fragment, null,
            media.map(function (item, i) {
              if (!item || !item.url) return null;
              var kind = item.type === 'audio' ? 'audio' : 'video';
              var src = item.proxyUrl || item.url;
              var label = kind === 'audio' ? ('音频 ' + (i + 1)) : ('视频 ' + (i + 1));
              return h('div', { key: 'media-' + i, className: 'rlg-reader-media' },
                h('div', { className: 'rlg-reader-media-head' },
                  h('span', { className: 'rlg-reader-media-label' }, (item.title ? item.title + ' · ' : '') + label),
                  h('a', { href: item.url, target: '_blank', rel: 'noopener noreferrer' }, '在新窗口打开')
                ),
                h(kind, {
                  controls: true, preload: 'metadata', playsInline: kind === 'video', src: src,
                  style: { width: '100%', maxHeight: '70vh', borderRadius: '6px', background: '#000' },
                }, '当前浏览器不支持该媒体格式。'),
                h('div', { className: 'rlg-reader-media-tip' }, kind === 'video'
                  ? '若视频无法播放（例如 m3u8 视频流），可点击“在新窗口打开”使用系统播放器。'
                  : '音频加载可能需要几秒；若无法播放，可点击“在新窗口打开”。')
              );
            }),
            paragraphs.map(function (p, i) { return h('p', { key: 'p' + i, 'data-para-index': i }, renderAnnotatedParagraph(p, i)); }),
            images.map(function (img, i) {
              var src = img.proxyUrl || img.url || '';
              if (!src) return null;
              return h('figure', { key: 'img' + i, className: 'rlg-reader-figure' },
                h('img', { src: src, alt: img.alt || ('插图 ' + (i + 1)), loading: 'lazy', referrerPolicy: 'no-referrer' }),
                img.alt ? h('figcaption', null, img.alt) : null
              );
            })
          ) : h('p', { style: { textIndent: '0', color: 'var(--rd-muted)' } }, '本章没有可读正文或可播放的媒体。可能是书源规则未匹配到内容，或该章需要登录/浏览器。')
        ),
        content && content.truncated ? h('div', { className: 'rlg-reader-banner rlg-reader-banner-warn', style: { marginTop: '24px' } }, h('span', null, '正文较长，已按上限截断显示。')) : null,
        h('div', { className: 'rlg-reader-foot' },
          h('button', { type: 'button', className: 'rlg-rbtn', disabled: loading || closing || data.toc.prevIndex === null || data.toc.prevIndex === undefined, onClick: function () { openChapter(data.toc.prevIndex, { fromUser: true }); }, title: data.toc.prevTitle || '上一章' }, h(Icon, { name: 'back', size: 14 }), '上一章'),
          h('div', { className: 'rlg-reader-position' }, '全书 ' + formatPercent(scrollInfo.percent) + ' · 本章 ' + Math.round(scrollInfo.ratio * 100) + '% · ' + (readableCount ? ('第 ' + (tocPosition + 1) + ' / ' + readableCount + ' 章') : '')),
          h('button', { type: 'button', className: 'rlg-rbtn rlg-rbtn-primary', disabled: loading || closing || data.toc.nextIndex === null || data.toc.nextIndex === undefined, onClick: function () { openChapter(data.toc.nextIndex, { fromUser: true }); }, title: data.toc.nextTitle || '下一章' }, '下一章', h(Icon, { name: 'chevron', size: 14 }))
        )
      )
    ),
    renderTocDrawer(),
    renderAnnotationDrawer(),
    renderAnnotationToolbar(),
    renderAnnotationEditor()
  );
}
