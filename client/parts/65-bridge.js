// ---- DSH Desktop reading bridge: user-driven login, session import and WebView overlay ----
// The native WebContentsView is owned by the DSH Desktop main process.  This
// module only draws the surrounding chrome and reports the rectangle where the
// native view should sit.  All rendering inside that rectangle is a separate
// browser process with a persistent, per-source session partition.

var RLG_BRIDGE_ID = 'dshDesktopReading';

function nativeReadingBridge() {
  try {
    var api = typeof window !== 'undefined' ? window[RLG_BRIDGE_ID] : null;
    if (!api || api.protocolVersion !== 1) return null;
    if (typeof api.open !== 'function' || typeof api.getState !== 'function' || typeof api.onEvent !== 'function') return null;
    return api;
  } catch (err) { return null; }
}

function readingBridgeStateOf(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.state && typeof result.state === 'object') return result.state;
  if (Object.prototype.hasOwnProperty.call(result, 'active') && Object.prototype.hasOwnProperty.call(result, 'ready')) return result;
  return null;
}

function readingBridgeFailure(result, fallback) {
  var err = result && result.error;
  var text = (err && err.message) || fallback || '桌面浏览器桥操作失败';
  var code = err && err.code ? String(err.code) : '';
  return { code: code, message: text };
}

var ReadingBridge = (function () {
  var snapshot = {
    open: false, opening: false, closing: false, native: false, busy: '',
    source: null, target: 'login', browser: null, error: '', notice: '',
    sessionTick: 0, eventSeq: 0, lastEvent: null,
  };
  var listeners = [];
  var nativeBound = false;

  function getState() { return snapshot; }

  function put(patch) {
    snapshot = Object.assign({}, snapshot, patch || {});
    var list = listeners.slice();
    for (var i = 0; i < list.length; i++) {
      try { list[i](snapshot); } catch (err) { /* a listener must not break the bridge */ }
    }
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return function () {};
    listeners.push(listener);
    return function () {
      var index = listeners.indexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    };
  }

  function onNativeEvent(payload) {
    if (!payload || typeof payload !== 'object') return;
    var nextState = readingBridgeStateOf(payload);
    var type = String(payload.type || '');
    var patch = {
      eventSeq: snapshot.eventSeq + 1,
      lastEvent: {
        type: type, reason: String(payload.reason || ''), sourceId: String(payload.sourceId || ''),
        cookieCount: Number(payload.cookieCount) || 0,
      },
    };
    if (nextState) patch.browser = nextState;
    if (type === 'crashed' && snapshot.open) {
      patch.error = '内嵌浏览器页面异常退出（' + (payload.reason || 'unknown') + '），请重试。';
    } else if (type === 'closed' && snapshot.open && !snapshot.closing && snapshot.busy !== 'close') {
      patch.browser = nextState || { ready: true, active: null };
      if (patch.browser && patch.browser.active) { /* a new source took over */ }
      else patch.error = '内嵌浏览器已关闭' + (payload.reason && payload.reason !== 'user' ? '（' + payload.reason + '）' : '') + '，可重新打开。';
    } else if (type === 'open' || type === 'navigated') {
      if (!snapshot.opening) patch.error = '';
    } else if (type === 'session-imported') {
      patch.notice = '已导入 ' + (Number(payload.cookieCount) || 0) + ' 个登录 Cookie。';
    }
    put(patch);
  }

  function bindNative(api) {
    if (nativeBound) return;
    nativeBound = true;
    try {
      api.onEvent(function (payload) { onNativeEvent(payload); });
    } catch (err) { /* older preload without event support still works via explicit state refreshes */ }
  }

  async function refreshState() {
    var api = nativeReadingBridge();
    if (!api || typeof api.getState !== 'function') return null;
    try {
      var res = await api.getState();
      if (!res || !res.ok) return null;
      var next = readingBridgeStateOf(res);
      if (next) put({ browser: next });
      return next;
    } catch (err) { return null; }
  }

  async function open(source, target) {
    var src = source && typeof source === 'object' ? {
      id: String(source.id || source.sourceId || ''),
      sourceName: String(source.sourceName || '书源'),
      sourceUrl: String(source.sourceUrl || ''),
      loginUrl: String(source.loginUrl || ''),
      browserSession: source.browserSession || null,
    } : null;
    var t = target === 'source' ? 'source' : 'login';
    if (!src || !src.id) { put({ open: true, opening: false, native: false, source: null, target: t, browser: null, error: '缺少书源信息，无法打开内嵌浏览器。', notice: '' }); return; }
    var api = nativeReadingBridge();
    if (!api) {
      put({
        open: true, opening: false, closing: false, native: false, busy: '', source: src, target: t, browser: null,
        error: '未连接到 DSH Desktop 内嵌浏览器桥。请确认插件设置里的“启用桌面浏览器桥”已开启；如果 DSH 刚自动更新或重新安装，需要完全退出并重新打开 DSH Desktop，让阅读桥重新加载后再登录。',
        notice: '',
      });
      return;
    }
    bindNative(api);
    put({ open: true, opening: true, closing: false, native: true, busy: '', source: src, target: t, browser: null, error: '', notice: '' });
    try {
      var res = await api.open({ sourceId: src.id, target: t });
      if (!res || !res.ok) throw readingBridgeFailure(res, '无法打开内嵌浏览器。');
      var next = readingBridgeStateOf(res);
      if (!next || !next.active) throw { code: 'BRIDGE_ERROR', message: '内嵌浏览器没有返回活动页面，请检查桌面桥是否已正确加载。' };
      put({ opening: false, browser: next });
    } catch (err) {
      var fail = err && err.message ? { code: String(err.code || ''), message: String(err.message) } : { code: '', message: String(err || '无法打开内嵌浏览器') };
      put({ opening: false, openingFailed: true, error: fail.message });
    }
  }

  function retry() {
    var src = snapshot.source;
    if (!src) return;
    open(src, snapshot.target);
  }

  async function close() {
    if (!snapshot.open) return true;
    var api = nativeReadingBridge();
    if (!api) { put({ open: false, opening: false, closing: false, error: '', notice: '', source: null, browser: null }); return true; }
    put({ closing: true, busy: 'close', error: '' });
    try {
      var res = await api.close();
      if (!res || !res.ok) throw readingBridgeFailure(res, '关闭内嵌浏览器失败。');
      put({ open: false, opening: false, closing: false, busy: '', source: null, browser: null, error: '', notice: '' });
      return true;
    } catch (err) {
      put({ closing: false, busy: '', error: (err && err.message) || '关闭内嵌浏览器失败。' });
      return false;
    }
  }

  async function control(action) {
    var api = nativeReadingBridge();
    if (!api || !snapshot.open) return;
    put({ busy: action });
    try {
      var res = await api.control(action);
      if (!res || !res.ok) throw readingBridgeFailure(res, '浏览器操作失败。');
      var next = readingBridgeStateOf(res);
      put({ busy: '', browser: next || snapshot.browser });
    } catch (err) {
      put({ busy: '', error: (err && err.message) || '浏览器操作失败。' });
    }
  }

  async function importSession() {
    var api = nativeReadingBridge();
    var src = snapshot.source;
    if (!api || !src) return;
    if (!snapshot.browser || !snapshot.browser.active) { put({ error: '请先在书源页面完成登录，再导入会话。' }); return; }
    put({ busy: 'import', error: '', notice: '' });
    try {
      var res = await api.importSession(src.id);
      if (!res || !res.ok) throw readingBridgeFailure(res, '导入登录会话失败。');
      var nextSource = Object.assign({}, src, {
        browserSession: res.session || (res.source && res.source.browserSession) || { importedAt: new Date().toISOString(), importedBy: 'user', cookieCount: res.cookieCount || 0 },
      });
      put({
        busy: '', source: nextSource, notice: '已导入 ' + (Number(res.cookieCount) || 0) + ' 个登录 Cookie，后续搜索和阅读会使用该会话。',
        sessionTick: snapshot.sessionTick + 1,
      });
    } catch (err) {
      put({ busy: '', error: (err && err.message) || '导入登录会话失败。' });
    }
  }

  function sessionCleared() {
    var src = snapshot.source;
    put({ notice: '已清除该书源的登录会话与浏览器存储。', source: src ? Object.assign({}, src, { browserSession: null }) : src });
  }

  return {
    getState: getState, subscribe: subscribe, open: open, retry: retry, close: close,
    control: control, importSession: importSession, refreshState: refreshState, sessionCleared: sessionCleared,
  };
})();

function ReadingBridgeLayer(props) {
  var snapState = useState(ReadingBridge.getState());
  var snap = snapState[0];
  var setSnap = snapState[1];
  var clearConfirmState = useState(false);
  var confirmClear = clearConfirmState[0];
  var setConfirmClear = clearConfirmState[1];
  var clearingState = useState(false);
  var clearing = clearingState[0];
  var setClearing = clearingState[1];
  var slotRef = useRef(null);
  var shellRef = useRef(null);
  var boundsKeyRef = useRef('');
  var notifyRef = useRef(props.notify);
  notifyRef.current = props.notify;
  var sessionSeenRef = useRef(0);
  var bootCallbackRef = useRef(props.onSessionChanged);
  bootCallbackRef.current = props.onSessionChanged;

  useEffect(function () {
    var mounted = true;
    var off = ReadingBridge.subscribe(function (next) { if (mounted) setSnap(next); });
    return function () { mounted = false; off(); };
  }, []);

  // If the panel itself goes away while the login browser is open, remove the
  // native view as well.  (The controller is module-scoped and survives this
  // component instance.)
  useEffect(function () {
    return function () { if (ReadingBridge.getState().open) ReadingBridge.close(); };
  }, []);

  useEffect(function () { if (!snap.open) setConfirmClear(false); }, [snap.open, snap.source && snap.source.id]);
  useEffect(function () { setConfirmClear(false); }, [snap.target, snap.source && snap.source.id]);

  useEffect(function () {
    if (!snap.open) return undefined;
    function onKey(ev) {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      if (confirmClear) setConfirmClear(false);
      else ReadingBridge.close();
    }
    window.addEventListener('keydown', onKey);
    return function () { window.removeEventListener('keydown', onKey); };
  }, [snap.open, confirmClear]);

  useEffect(function () {
    var tick = snap.sessionTick;
    if (!tick || tick === sessionSeenRef.current) return;
    sessionSeenRef.current = tick;
    if (snap.notice && notifyRef.current) notifyRef.current(snap.notice, 'success');
    if (bootCallbackRef.current) bootCallbackRef.current();
  }, [snap.sessionTick]);

  // Tell the main process where the native WebContentsView should sit.  The
  // rect is measured in DSH renderer CSS pixels, which match Electron DIPs at
  // the default zoom.  Keep the surrounding modal chrome outside this rect so
  // native content never covers the buttons.
  useEffect(function () {
    if (!snap.open) return undefined;
    var api = nativeReadingBridge();
    var el = slotRef.current;
    if (!api || typeof api.setBounds !== 'function' || !el) return undefined;
    var raf = 0;
    function push() {
      if (!slotRef.current) return;
      var r = slotRef.current.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return;
      var next = {
        x: Math.max(0, Math.round(r.left)), y: Math.max(0, Math.round(r.top)),
        width: Math.max(0, Math.floor(r.width)), height: Math.max(0, Math.floor(r.height)),
      };
      var key = next.x + ',' + next.y + ',' + next.width + ',' + next.height;
      if (key === boundsKeyRef.current) return;
      boundsKeyRef.current = key;
      try { api.setBounds(next); } catch (err) { /* bridge was removed */ }
    }
    function schedule() {
      if (raf) return;
      raf = requestAnimationFrame(function () { raf = 0; push(); });
    }
    schedule();
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    var ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(schedule);
      ro.observe(el);
      if (shellRef.current) ro.observe(shellRef.current);
    }
    var timer = window.setInterval(push, 900);
    return function () {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      if (ro) ro.disconnect();
      window.clearInterval(timer);
    };
  }, [snap.open, snap.target, snap.browser && snap.browser.active ? snap.browser.active.sourceId : '']);

  if (!snap.open) return null;

  var source = snap.source || {};
  var browser = snap.browser || {};
  var active = browser.active || null;
  var unavailable = !snap.native;
  var opening = snap.opening || (!active && !unavailable && !snap.error);
  var busy = snap.busy || '';
  var activeSourceName = (active && active.sourceName) || source.sourceName || '书源';
  var url = (active && active.url) || (snap.target === 'source' ? source.sourceUrl : (source.loginUrl || source.sourceUrl)) || '';
  var isLoginTarget = snap.target !== 'source';
  var pageLoading = Boolean(active && active.loading);
  var savedSession = source.browserSession || null;
  var toolbarDisabled = !active || opening || Boolean(busy);

  function runClear() {
    if (clearing) return;
    setClearing(true);
    api('POST', '/source/clear-cookies', { id: source.id }).then(function () {
      ReadingBridge.sessionCleared();
      if (props.notify) props.notify('已清除该书源的登录会话与浏览器存储。', 'success');
      if (bootCallbackRef.current) bootCallbackRef.current();
      setClearing(false);
      setConfirmClear(false);
      return ReadingBridge.close();
    }).catch(function (err) {
      setClearing(false);
      setConfirmClear(false);
      if (props.notify) props.notify('清除会话失败：' + errorText(err), 'error');
    });
  }

  var placeholder;
  if (active) {
    placeholder = h('div', { className: 'rlg-bridge-native-note' }, '内嵌浏览器正在该区域显示。');
  } else if (unavailable) {
    placeholder = h('div', { className: 'rlg-bridge-empty' },
      h('div', { className: 'rlg-bridge-empty-icon' }, h(Icon, { name: 'desktop', size: 30 })),
      h('div', { className: 'rlg-bridge-empty-title' }, '桌面阅读桥尚未连接到当前 DSH 窗口'),
      h('div', { className: 'rlg-bridge-empty-text' }, snap.error || '请确认正在使用 DSH Desktop 且设置中的“启用桌面浏览器桥”已开启；若 DSH 刚更新过，请完全退出并重新打开 DSH 后重试。'),
      h('div', { className: 'rlg-bridge-empty-actions' },
        h('button', { type: 'button', className: 'rlg-btn', onClick: function () { ReadingBridge.close(); } }, '关闭')
      )
    );
  } else if (opening) {
    placeholder = h('div', { className: 'rlg-bridge-empty' },
      h(Spinner, { large: true }),
      h('div', { className: 'rlg-bridge-empty-title' }, '正在打开书源页面…'),
      h('div', { className: 'rlg-bridge-empty-text' }, isLoginTarget ? '登录页会在下方内嵌浏览器中加载；请在页面里手动完成登录。' : '正在加载书源主页，用于依赖 WebView 的规则浏览。')
    );
  } else {
    placeholder = h('div', { className: 'rlg-bridge-empty' },
      h('div', { className: 'rlg-bridge-empty-icon' }, h(Icon, { name: 'alert', size: 30 })),
      h('div', { className: 'rlg-bridge-empty-title' }, '内嵌浏览器没有打开'),
      h('div', { className: 'rlg-bridge-empty-text' }, snap.error || '页面可能加载失败或尚未准备好。请重试，或先关闭弹层检查桌面桥状态。'),
      h('div', { className: 'rlg-bridge-empty-actions' },
        source.id ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', onClick: function () { ReadingBridge.retry(); } }, h(Icon, { name: 'refresh', size: 14 }), '重试打开') : null,
        h('button', { type: 'button', className: 'rlg-btn', onClick: function () { ReadingBridge.close(); } }, '关闭')
      )
    );
  }

  return h('div', { className: 'rlg-bridge-backdrop', role: 'presentation' },
    h('section', { ref: shellRef, className: 'rlg-bridge-shell', role: 'dialog', 'aria-modal': 'true', 'aria-label': '书源内嵌浏览器' },
      h('div', { className: 'rlg-bridge-head' },
        h('div', { className: 'rlg-bridge-headicon' }, h(Icon, { name: 'desktop', size: 19 })),
        h('div', { className: 'rlg-grow' },
          h('div', { className: 'rlg-bridge-title' }, '内嵌浏览器 · ' + activeSourceName),
          h('div', { className: 'rlg-bridge-url', title: url }, url || '书源地址将在页面加载后显示'),
          h('div', { className: 'rlg-bridge-sub' },
            h(Badge, { tone: isLoginTarget ? 'amber' : 'gray' }, isLoginTarget ? '登录 / 会话导入' : 'WebView 网页浏览'),
            savedSession ? h(Badge, { tone: 'green' }, '已保存浏览器会话 · ' + (savedSession.cookieCount || 0) + ' 个 Cookie') : null,
            active && active.title ? h('span', { className: 'rlg-bridge-title-small' }, active.title) : null
          )
        ),
        h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-icon', 'aria-label': '关闭内嵌浏览器', disabled: Boolean(busy || clearing), onClick: function () { ReadingBridge.close(); } }, h(Icon, { name: 'close', size: 18 }))
      ),
      h('div', { className: 'rlg-bridge-toolbar' },
        h('div', { className: 'rlg-bridge-nav' },
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: toolbarDisabled || !active.canGoBack, title: '后退', onClick: function () { ReadingBridge.control('back'); } }, h(Icon, { name: 'back', size: 14 }), '后退'),
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: toolbarDisabled || !active.canGoForward, title: '前进', onClick: function () { ReadingBridge.control('forward'); } }, h(Icon, { name: 'chevron', size: 14 }), '前进'),
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: toolbarDisabled, title: '刷新页面', onClick: function () { ReadingBridge.control('reload'); } }, h(Icon, { name: 'refresh', size: 14 }), '刷新'),
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: toolbarDisabled || !pageLoading, title: '停止加载', onClick: function () { ReadingBridge.control('stop'); } }, '停止')
        ),
        h('div', { className: 'rlg-bridge-status' },
          pageLoading || busy === 'reload' || busy === 'back' || busy === 'forward' ? h(Spinner) : h('span', { className: 'rlg-bridge-dot' + (active ? ' rlg-bridge-dot-on' : '') }),
          h('span', null, busy === 'import' ? '正在导入登录会话…' : busy === 'close' ? '正在关闭…' : pageLoading ? '页面加载中…' : active ? '页面已加载' : opening ? '正在打开…' : '未连接')
        )
      ),
      h('div', { className: 'rlg-bridge-slot', ref: slotRef }, placeholder),
      h('div', { className: 'rlg-bridge-foot' },
        h('div', { className: 'rlg-bridge-messages' },
          snap.error ? h('div', { className: 'rlg-banner rlg-banner-warn', role: 'alert' }, h('div', { className: 'rlg-grow' }, snap.error)) : null,
          snap.notice ? h('div', { className: 'rlg-banner rlg-banner-ok', role: 'status' }, h('div', { className: 'rlg-grow' }, snap.notice)) : null,
          h('div', { className: 'rlg-bridge-hint' }, '请在页面中手动登录。登录由你完成；DSH 只负责打开页面和在你点击“导入登录会话”后保存 Cookie。插件不会读取账号、密码或验证码，也不会绕过付费内容或人机验证。')
        ),
        h('div', { className: 'rlg-bridge-actions' },
          confirmClear
            ? h(React.Fragment, null,
                h('button', { type: 'button', className: 'rlg-btn rlg-btn-danger rlg-btn-sm', disabled: clearing || Boolean(busy), onClick: runClear }, clearing ? h(Spinner) : h(Icon, { name: 'trash', size: 13 }), clearing ? '清除中…' : '确认清除会话'),
                h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: clearing, onClick: function () { setConfirmClear(false); } }, '取消')
              )
            : h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: !active || clearing || Boolean(busy), title: '清除该书源保存的 Cookie、浏览器变量与内嵌浏览器存储', onClick: function () { setConfirmClear(true); } }, h(Icon, { name: 'trash', size: 13 }), '清除会话'),
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', disabled: !active || Boolean(busy) || clearing || opening, title: '先在页面中完成登录，再点击这里保存会话', onClick: function () { ReadingBridge.importSession(); } }, busy === 'import' ? h(Spinner) : h(Icon, { name: 'check', size: 14 }), busy === 'import' ? '正在导入…' : '已完成登录，导入会话'),
          h('button', { type: 'button', className: 'rlg-btn', disabled: Boolean(busy) || clearing, onClick: function () { ReadingBridge.close(); } }, '关闭')
        )
      )
    )
  );
}
