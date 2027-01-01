// ---- share board: docs = free writing ("创作"), rooms = published pages ("发布") ----
function shareStatusText(share) {
  if (!share) return '未启动';
  if (share.running) return '运行中 · 端口 ' + share.port;
  if (share.error) return '启动失败';
  return '未启动';
}

function shareDocTitle(doc) {
  if (doc && doc.title) return doc.title;
  return '未命名文档';
}

function roomForSourceDoc(rooms, docId) {
  var id = String(docId || '');
  if (!id) return null;
  var list = Array.isArray(rooms) ? rooms : [];
  for (var i = 0; i < list.length; i += 1) {
    if (list[i] && list[i].sourceDocId === id) return list[i];
  }
  return null;
}

function shareRemoteBaseUrl(share) {
  var remote = share && share.remote;
  if (!remote || !remote.enabled || !remote.baseUrl) return '';
  return String(remote.baseUrl).replace(/\/+$/, '');
}

function shareRemoteSuffix(share) {
  var remote = share && share.remote;
  if (!remote || !remote.enabled) return '';
  return remote.lastError ? '（VPS 中继同步失败：' + remote.lastError + '）' : '，已同步到 VPS 中继';
}

var DISCOVER_AUTO_REFRESH_MS = 20000;
var DISCOVER_SORT_OPTIONS = [
  { value: 'published', label: '最新发布' },
  { value: 'likes', label: '最多点赞' },
  { value: 'comments', label: '最多评论' },
  { value: 'oldest', label: '最早发布' },
];

function roomInfoText(room) {
  var title = String((room && room.title) || '（无标题）');
  var id = String((room && room.id) || '');
  return '《' + title + '》\n房间号：' + id + '\n在 DSH「无用插件-阅读」→「分享台」→「广场」搜索房间号或粘贴本房间信息即可阅读。';
}

function parseDiscoverQuery(raw) {
  var text = String(raw == null ? '' : raw).replace(/\r\n?/g, '\n').trim();
  if (!text) return { empty: true, raw: '', id: '', title: '', terms: [] };
  var idMatch = text.match(/(?:房间\s*(?:号|编号|id)|room\s*id)\s*[：:#]?\s*([A-Za-z0-9_-]{1,64})/i);
  var id = idMatch ? idMatch[1] : '';
  var titleMatch = text.match(/《([^》\n]{1,200})》/);
  var title = (!id && titleMatch) ? titleMatch[1].trim() : '';
  var terms = [];
  if (!id && !title) {
    terms = text.toLowerCase().split(/\s+/).filter(function (t) { return !!t; });
  }
  return { empty: false, raw: text, id: id, title: title, terms: terms };
}

function filterDiscoverRooms(rooms, raw) {
  var list = Array.isArray(rooms) ? rooms : [];
  var parsed = parseDiscoverQuery(raw);
  if (parsed.empty) return list.slice();
  var rawLower = parsed.raw.toLowerCase();
  return list.filter(function (room) {
    if (!room) return false;
    var id = String(room.id || '').toLowerCase();
    if (parsed.id) return id === parsed.id.toLowerCase();
    var hay = [room.title || '', room.summary || '', id].join('\n').toLowerCase();
    if (parsed.title) {
      if (hay.indexOf(parsed.title.toLowerCase()) >= 0) return true;
      return !!id && rawLower.indexOf(id) >= 0;
    }
    for (var i = 0; i < parsed.terms.length; i += 1) {
      if (hay.indexOf(parsed.terms[i]) < 0) return false;
    }
    return true;
  });
}

function discoverRoomTime(room) {
  var t = Date.parse((room && (room.publishedAt || room.updatedAt)) || '');
  return Number.isFinite(t) ? t : 0;
}

function discoverRoomCount(room, key) {
  var n = Number(room && room[key]);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function sortDiscoverRooms(rooms, sortKey) {
  var key = (sortKey === 'likes' || sortKey === 'comments' || sortKey === 'oldest') ? sortKey : 'published';
  var list = (Array.isArray(rooms) ? rooms : []).slice();
  var idOf = function (r) { return String((r && r.id) || ''); };
  list.sort(function (a, b) {
    var diff = 0;
    if (key === 'likes') {
      diff = discoverRoomCount(b, 'likeCount') - discoverRoomCount(a, 'likeCount');
      if (!diff) diff = discoverRoomCount(b, 'commentCount') - discoverRoomCount(a, 'commentCount');
    } else if (key === 'comments') {
      diff = discoverRoomCount(b, 'commentCount') - discoverRoomCount(a, 'commentCount');
      if (!diff) diff = discoverRoomCount(b, 'likeCount') - discoverRoomCount(a, 'likeCount');
    }
    if (!diff) {
      var ta = discoverRoomTime(a);
      var tb = discoverRoomTime(b);
      if (key === 'oldest') {
        if (ta && tb) diff = ta - tb;
        else if (ta && !tb) diff = -1;
        else if (!ta && tb) diff = 1;
      } else {
        diff = tb - ta;
      }
    }
    if (!diff) diff = idOf(b).localeCompare(idOf(a));
    return diff;
  });
  return list;
}

var SHARE_AI_SUGGESTIONS = [
  '帮我润色这篇文档，让文字更流畅',
  '把这篇文档改得更简洁，保留原意',
  '续写这篇文档，接上最后一段',
];

// AI 改稿对话：只对当前打开的文档读写，模型通过 reading_share 的 doc_get / doc_update 直接改文本。
function DocShareAiPanel(props) {
  var ensureSaved = props.ensureSaved || function () { return Promise.resolve(); };
  var onDocChanged = props.onDocChanged || function () {};
  var onBusyChange = props.onBusyChange || function () {};
  var notify = props.notify || function () {};
  var docId = props.docId;

  var stateMessages = useState([]);
  var messages = stateMessages[0] || [];
  var setMessages = stateMessages[1];
  var stateInput = useState('');
  var input = stateInput[0] || '';
  var setInput = stateInput[1];
  var stateBusy = useState(false);
  var busy = stateBusy[0];
  var setBusy = stateBusy[1];
  var stateError = useState('');
  var error = stateError[0];
  var setError = stateError[1];
  var stateStatus = useState(null);
  var status = stateStatus[0];
  var setStatus = stateStatus[1];
  var stateTool = useState('');
  var toolStatus = stateTool[0];
  var setToolStatus = stateTool[1];
  var stateChecking = useState(false);
  var checking = stateChecking[0];
  var setChecking = stateChecking[1];
  var aliveRef = useRef(false);
  var controllerRef = useRef(null);
  var listRef = useRef(null);
  var inputRef = useRef(null);

  function loadStatus() {
    setChecking(true);
    api('GET', '/ai/status').then(function (res) {
      if (aliveRef.current) { setStatus(res); setError(''); }
    }).catch(function (err) {
      if (aliveRef.current) setStatus({ available: false, message: errorText(err) });
    }).then(function () {
      if (aliveRef.current) setChecking(false);
    });
  }

  useEffect(function () {
    aliveRef.current = true;
    loadStatus();
    return function () {
      aliveRef.current = false;
      if (controllerRef.current) {
        try { controllerRef.current.abort(); } catch (err) { /* ignore */ }
      }
    };
  }, []);

  useEffect(function () {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [messages.length, toolStatus, busy]);

  function updateLastAssistant(text) {
    setMessages(function (prev) {
      var list = (prev || []).slice();
      for (var i = list.length - 1; i >= 0; i -= 1) {
        if (list[i].role === 'assistant') {
          list[i] = Object.assign({}, list[i], { content: text });
          break;
        }
      }
      return list;
    });
  }

  function stop() {
    if (controllerRef.current) {
      try { controllerRef.current.abort(); } catch (err) { /* ignore */ }
      controllerRef.current = null;
    }
    if (aliveRef.current) {
      setBusy(false);
      setToolStatus('');
      onBusyChange(false);
    }
  }

  async function send(overrideText) {
    var text = typeof overrideText === 'string' ? overrideText : input;
    text = String(text || '').trim();
    if (!text || busy || !docId) return;
    if (status && status.available === false) {
      setError(status.message || '阅读助手当前不可用');
      return;
    }
    try {
      await ensureSaved();
    } catch (err) {
      setError('文档保存失败，无法让 AI 修改：' + errorText(err));
      return;
    }
    var history = messages.filter(function (m) { return m.role === 'user' || m.role === 'assistant'; })
      .map(function (m) { return { role: m.role, content: m.content }; });
    history.push({ role: 'user', content: text });
    setMessages(function (prev) {
      var list = (prev || []).slice();
      list.push({ role: 'user', content: text });
      list.push({ role: 'assistant', content: '' });
      return list;
    });
    setInput('');
    setError('');
    setToolStatus('正在连接阅读助手…');
    setBusy(true);
    onBusyChange(true);
    var controller = new AbortController();
    controllerRef.current = controller;
    var assistantText = '';
    var finished = false;
    var docChanged = false;
    try {
      var response = await fetch(API + '/ai/chat', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify({
          messages: history,
          context: { doc: { id: docId, title: props.docTitle || '' } },
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        var detail = null;
        try { detail = await response.json(); } catch (err) { detail = null; }
        var msg = detail && detail.error && detail.error.message ? detail.error.message : ('请求失败（HTTP ' + response.status + '）');
        throw new Error(msg);
      }
      function handleEvent(event) {
        if (!event || !event.type) return;
        if (event.type === 'delta' && event.text) {
          assistantText += String(event.text);
          if (aliveRef.current) updateLastAssistant(assistantText);
        } else if (event.type === 'tool') {
          if (event.name === 'reading_share') docChanged = true;
          if (aliveRef.current) {
            var label = event.name === 'reading_share' ? '正在改写文档…' : (AI_TOOL_LABELS[event.name] || ('正在调用 ' + event.name + '…'));
            setToolStatus(event.status === 'running' ? label : (event.status === 'error' ? '工具没有成功完成' : '正在整理结果…'));
          }
        } else if (event.type === 'done') {
          finished = true;
          if (event.text && !assistantText) { assistantText = String(event.text); if (aliveRef.current) updateLastAssistant(assistantText); }
          if (aliveRef.current) setToolStatus('');
        } else if (event.type === 'error') {
          var em = event.error && event.error.message ? event.error.message : 'AI 助手调用失败';
          throw new Error(em);
        }
      }
      function consumeBuffer(flush) {
        var parts = readBuffer.split('\n');
        readBuffer = flush ? '' : (parts.pop() || '');
        for (var i = 0; i < parts.length; i += 1) {
          var line = parts[i].trim();
          if (!line) continue;
          var event;
          try { event = JSON.parse(line); } catch (err) { continue; }
          handleEvent(event);
        }
      }
      var readBuffer = '';
      if (response.body && typeof response.body.getReader === 'function') {
        var reader = response.body.getReader();
        var decoder = new TextDecoder('utf-8');
        while (true) {
          var chunk = await reader.read();
          if (chunk.done) break;
          readBuffer += decoder.decode(chunk.value, { stream: true });
          consumeBuffer(false);
        }
        readBuffer += decoder.decode();
        consumeBuffer(true);
      } else {
        var raw = await response.text();
        var lines = raw.split('\n');
        for (var li = 0; li < lines.length; li += 1) {
          if (!lines[li].trim()) continue;
          try { handleEvent(JSON.parse(lines[li])); } catch (err) { /* ignore malformed line */ }
        }
      }
      if (!finished && aliveRef.current) {
        if (!assistantText) updateLastAssistant('这次没有收到完整回复，请稍后重试。');
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        if (aliveRef.current && !assistantText) updateLastAssistant('已停止生成。');
      } else if (aliveRef.current) {
        var message = errorText(err);
        setError(message);
        if (!assistantText) updateLastAssistant('生成失败：' + message);
      }
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
      if (aliveRef.current) {
        setBusy(false);
        setToolStatus('');
      }
      onBusyChange(false);
      if (docChanged) {
        try { onDocChanged(); } catch (err) { /* ignore */ }
      }
      if (notify) { /* keep silent; doc reload shows result */ }
    }
  }

  function onKeyDown(event) {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      send();
    }
  }

  function newChat() {
    if (busy) stop();
    setMessages([]);
    setError('');
    setToolStatus('');
    setInput('');
    if (inputRef.current) inputRef.current.focus();
  }

  var available = !status || status.available !== false;
  var modelLabel = status && status.model ? (status.model.provider + ' / ' + status.model.model) : '';

  var messageNodes = messages.map(function (m, index) {
    var role = m.role === 'user' ? 'user' : 'assistant';
    var text = m.content || '';
    var emptyBusy = busy && role === 'assistant' && !text && index === messages.length - 1;
    return h('div', { key: 'ai-msg-' + index, className: 'rlg-doc-ai-msg ' + role },
      h('div', { className: 'rlg-doc-ai-bubble' },
        emptyBusy ? h('div', { className: 'rlg-doc-ai-thinking' }, h(Spinner, { size: 12 }), h('span', null, toolStatus || '正在思考…')) : h('div', { className: 'rlg-doc-ai-text' }, text),
        role === 'assistant' && !emptyBusy && busy && index === messages.length - 1 && toolStatus ? h('div', { className: 'rlg-doc-ai-toolstate' }, h(Spinner, { size: 12 }), h('span', null, toolStatus)) : null
      )
    );
  });

  return h('div', { className: 'rlg-doc-ai' },
    h('div', { className: 'rlg-doc-ai-head' },
      h('div', { className: 'rlg-doc-ai-title' }, h(Icon, { name: 'spark', size: 14 }), 'AI 改稿'),
      h('div', { className: 'rlg-doc-ai-actions' },
        modelLabel ? h('span', { className: 'rlg-doc-ai-model', title: '当前使用的 DSH 默认模型' }, modelLabel) : null,
        h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', onClick: loadStatus, disabled: checking, title: '重新检查阅读助手状态' }, checking ? '检查中…' : h(Icon, { name: 'refresh', size: 12 })),
        h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', onClick: newChat, title: '开始新的对话' }, '新对话')
      )
    ),
    status && status.available === false
      ? h('div', { className: 'rlg-doc-ai-notice' }, h(Icon, { name: 'alert', size: 13 }), h('span', null, status.message || '阅读助手当前不可用'))
      : null,
    h('div', { className: 'rlg-doc-ai-messages', ref: listRef },
      messages.length
        ? messageNodes
        : h('div', { className: 'rlg-doc-ai-empty' },
          h('div', { className: 'rlg-doc-ai-empty-title' }, '让 AI 直接改这篇文档'),
          h('div', { className: 'rlg-doc-ai-empty-desc' }, '说明你想怎么改（润色、续写、精简、改标题……），AI 会读取当前文档并直接改好保存。'),
          h('div', { className: 'rlg-doc-ai-suggest' }, SHARE_AI_SUGGESTIONS.map(function (s) {
            return h('button', { key: s, type: 'button', className: 'rlg-doc-ai-suggest-chip', disabled: busy || !available, onClick: function () { setInput(s); if (inputRef.current) inputRef.current.focus(); } }, s);
          }))
        )
    ),
    error ? h('div', { className: 'rlg-doc-ai-error' }, h(Icon, { name: 'alert', size: 13 }), h('span', null, error)) : null,
    h('div', { className: 'rlg-doc-ai-compose' },
      h('textarea', {
        ref: inputRef, className: 'rlg-input rlg-doc-ai-input', rows: 2,
        placeholder: available ? '告诉 AI 怎么改这篇文档…（Ctrl+Enter 发送）' : '阅读助手当前不可用',
        value: input, disabled: busy || !available,
        onChange: function (e) { setInput(e.target.value); }, onKeyDown: onKeyDown, maxLength: 4000,
      }),
      busy
        ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-danger rlg-btn-sm', onClick: stop }, h(Icon, { name: 'stop', size: 13 }), '停止')
        : h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary rlg-btn-sm', onClick: function () { send(); }, disabled: !available || !String(input || '').trim() }, h(Icon, { name: 'spark', size: 13 }), '发送')
    )
  );
}

function ShareView(props) {
  var notify = props.notify || function () {};
  var onRefreshBoot = props.onRefreshBoot || function () {};
  var isActive = props.active !== false;
  var initialState = {
    loading: true, error: '', share: null,
    docs: [], rooms: [],
    subTab: 'write',
    commentName: '',
    docId: '', docTitle: '', docText: '', docSavedText: '',
    docSaving: false, docBusy: false, aiOpen: true, docDeleting: false,
    publishOpen: false,
    pub: { docId: '', title: '', summary: '', accessMode: 'public', code: '', hint: '', immediate: true },
    roomEdit: null,
    discover: {
      loading: false, loaded: false, error: '', refreshError: '', refreshing: false,
      rooms: [], updatedAt: '', baseUrl: '', lastRefreshAt: 0, query: '', sort: 'published',
    },
    discoverRoom: null,
    busy: false,
  };
  var state = useState(initialState);
  var setState = state[1];
  var s = state[0];
  var stateRef = useRef(null);
  stateRef.current = s;
  var discoverInFlightRef = useRef(false);

  var openDoc = useCallback(function (id) {
    if (!id) {
      setState(function (p) { return { ...p, docId: '', docTitle: '', docText: '', docSavedText: '' }; });
      return;
    }
    setState(function (p) { return { ...p, docId: id, docBusy: false }; });
    api('GET', '/share/doc?id=' + encodeURIComponent(id)).then(function (payload) {
      var doc = payload.doc || null;
      if (!doc) return;
      setState(function (p) {
        if (p.docId !== id) return p;
        return { ...p, docId: doc.id, docTitle: doc.title || '', docText: doc.text || '', docSavedText: doc.text || '' };
      });
    }).catch(function (err) {
      notify(errorText(err), 'error');
    });
  }, []);

  var load = useCallback(function (opts) {
    var showSpinner = !opts || opts.showSpinner !== false;
    if (showSpinner) setState(function (p) { return { ...p, loading: true, error: '' }; });
    Promise.all([api('GET', '/share/docs'), api('GET', '/share/rooms')]).then(function (arr) {
      var docsPayload = arr[0] || {};
      var roomsPayload = arr[1] || {};
      var docs = docsPayload.docs || [];
      var currentId = stateRef.current ? stateRef.current.docId : '';
      var hasCurrent = docs.some(function (d) { return d.id === currentId; });
      var nextId = hasCurrent ? currentId : (docs.length ? docs[0].id : '');
      setState(function (p) {
        return {
          ...p, loading: false, error: '', docs: docs, rooms: roomsPayload.rooms || [],
          share: docsPayload.share || roomsPayload.share || p.share,
        };
      });
      if (nextId && nextId !== currentId) openDoc(nextId);
      else if (!nextId) setState(function (p) { return { ...p, docId: '', docTitle: '', docText: '', docSavedText: '' }; });
    }).catch(function (err) {
      setState(function (p) { return { ...p, loading: false, error: errorText(err) }; });
    });
  }, [openDoc]);

  useEffect(function () { load(); }, [load]);

  // ---- discover (public rooms published on the relay) ----
  var loadDiscover = useCallback(function (opts) {
    var silent = !!(opts && opts.silent);
    if (discoverInFlightRef.current) return Promise.resolve(null);
    discoverInFlightRef.current = true;
    setState(function (p) {
      var cur = p.discover || {};
      return {
        ...p,
        discover: silent
          ? { ...cur, refreshing: true, refreshError: '' }
          : { ...cur, loading: true, error: '', refreshError: '' },
      };
    });
    return api('GET', '/share/discover').then(function (payload) {
      setState(function (p) {
        var cur = p.discover || {};
        return {
          ...p,
          discover: {
            ...cur,
            loading: false, refreshing: false, loaded: true, error: '', refreshError: '',
            rooms: payload.rooms || [], updatedAt: payload.updatedAt || '', baseUrl: payload.baseUrl || '',
            lastRefreshAt: Date.now(),
          },
        };
      });
      return payload;
    }).catch(function (err) {
      var msg = errorText(err);
      setState(function (p) {
        var cur = p.discover || {};
        if (silent && (cur.rooms || []).length) {
          return { ...p, discover: { ...cur, loading: false, refreshing: false, refreshError: msg } };
        }
        return { ...p, discover: { ...cur, loading: false, refreshing: false, loaded: true, error: msg, refreshError: '' } };
      });
      return null;
    }).then(function (result) {
      discoverInFlightRef.current = false;
      return result;
    });
  }, []);

  // 广场打开时每 20 秒静默刷新一次，页面隐藏时暂停；切回广场/刷新标签时立即补刷新。
  useEffect(function () {
    if (!isActive || s.subTab !== 'discover' || s.discoverRoom) return undefined;
    var first = stateRef.current && stateRef.current.discover;
    if (first && first.loaded && !first.loading) loadDiscover({ silent: true });
    var timer = setInterval(function () {
      if (typeof document !== 'undefined' && document.hidden) return;
      var cur = stateRef.current || {};
      if (!cur || cur.subTab !== 'discover' || cur.discoverRoom) return;
      loadDiscover({ silent: true });
    }, DISCOVER_AUTO_REFRESH_MS);
    return function () { clearInterval(timer); };
  }, [isActive, s.subTab, s.discoverRoom ? s.discoverRoom.id : '', loadDiscover]);

  var openDiscoverTab = useCallback(function () {
    var st = stateRef.current || {};
    setState(function (p) { return { ...p, subTab: 'discover', discoverRoom: null }; });
    if (!st.discover || !st.discover.loaded || st.discover.error) loadDiscover();
  }, [loadDiscover]);

  // ---- room interactions (likes + comments) ----
  var loadInteractions = useCallback(function (roomId, code) {
    if (!roomId) return Promise.resolve();
    setState(function (p) {
      if (!p.discoverRoom || p.discoverRoom.id !== roomId) return p;
      return { ...p, discoverRoom: { ...p.discoverRoom, interactionsLoading: true, interactionsError: '' } };
    });
    var url = '/share/discover/interactions?id=' + encodeURIComponent(roomId);
    if (code) url += '&code=' + encodeURIComponent(code);
    return api('GET', url).then(function (payload) {
      setState(function (p) {
        if (!p.discoverRoom || p.discoverRoom.id !== roomId) return p;
        var comments = Array.isArray(payload.comments) ? payload.comments : [];
        return {
          ...p,
          discoverRoom: {
            ...p.discoverRoom,
            liked: Boolean(payload.liked),
            likeCount: Number(payload.likeCount) || 0,
            commentCount: Number(payload.commentCount) || 0,
            comments: comments,
            interactionsLoading: false,
            interactionsError: '',
          },
        };
      });
    }).catch(function (err) {
      var msg = errorText(err);
      setState(function (p) {
        if (!p.discoverRoom || p.discoverRoom.id !== roomId) return p;
        return { ...p, discoverRoom: { ...p.discoverRoom, interactionsLoading: false, interactionsError: msg } };
      });
      return null;
    });
  }, []);

  var fetchDiscoverRoom = useCallback(function (room, code) {
    if (!room || !room.id) return Promise.resolve();
    var codeArg = typeof code === 'string' ? code : '';
    setState(function (p) {
      if (!p.discoverRoom || p.discoverRoom.id !== room.id) return p;
      return { ...p, discoverRoom: { ...p.discoverRoom, busy: true, error: '' } };
    });
    var url = '/share/discover/room?id=' + encodeURIComponent(room.id);
    if (codeArg) url += '&code=' + encodeURIComponent(codeArg);
    return api('GET', url).then(function (payload) {
      setState(function (p) {
        if (!p.discoverRoom || p.discoverRoom.id !== room.id) return p;
        var cur = p.discoverRoom;
        if (payload.state === 'ok') {
          var r = payload.room || {};
          return {
            ...p,
            discoverRoom: {
              ...cur, ...r, state: 'ok', busy: false, error: '',
              codeHint: cur.codeHint || '',
            },
          };
        }
        if (payload.state === 'code_required' || payload.state === 'code_incorrect') {
          return {
            ...p,
            discoverRoom: {
              ...cur,
              title: payload.title || cur.title || '',
              summary: payload.summary || cur.summary || '',
              publishedAt: payload.publishedAt || cur.publishedAt || '',
              codeHint: payload.codeHint || cur.codeHint || '',
              state: payload.state,
              busy: false,
              error: '',
            },
          };
        }
        if (payload.state === 'rate_limited') {
          return { ...p, discoverRoom: { ...cur, state: 'code_required', busy: false, error: '尝试次数过多，请稍后再试' } };
        }
        return { ...p, discoverRoom: { ...cur, busy: false } };
      });
      if (payload && payload.state === 'ok') loadInteractions(room.id, codeArg);
      return payload;
    }).catch(function (err) {
      var msg = errorText(err);
      setState(function (p) {
        if (!p.discoverRoom || p.discoverRoom.id !== room.id) return p;
        return { ...p, discoverRoom: { ...p.discoverRoom, state: 'error', busy: false, error: msg } };
      });
      return null;
    });
  }, [loadInteractions]);

  var openDiscoverRoom = useCallback(function (room) {
    if (!room || !room.id) return;
    setState(function (p) {
      return {
        ...p,
        discoverRoom: {
          id: room.id, title: room.title || '', summary: room.summary || '',
          accessMode: room.accessMode || 'public', publishedAt: room.publishedAt || '', updatedAt: room.updatedAt || '',
          state: 'loading', busy: true, error: '', code: '', codeHint: '', html: '',
          likeCount: Number(room.likeCount) || 0, liked: Boolean(room.liked), commentCount: Number(room.commentCount) || 0,
          comments: [], interactionsLoading: false, interactionsError: '', likeBusy: false,
          commentText: '', commentBusy: false, commentError: '', commentDeletingId: '',
        },
      };
    });
    fetchDiscoverRoom(room, '');
  }, [fetchDiscoverRoom]);

  var closeDiscoverRoom = useCallback(function () {
    setState(function (p) { return { ...p, discoverRoom: null }; });
  }, []);

  var submitDiscoverCode = useCallback(function () {
    var room = stateRef.current && stateRef.current.discoverRoom;
    if (!room) return;
    var code = String(room.code || '').trim();
    if (!code) { notify('请输入访问口令', 'error'); return; }
    fetchDiscoverRoom(room, code);
  }, [fetchDiscoverRoom]);

  var toggleDiscoverLike = useCallback(function () {
    var dr = stateRef.current && stateRef.current.discoverRoom;
    if (!dr || !dr.id || dr.state !== 'ok' || dr.likeBusy) return;
    var nextLiked = !dr.liked;
    setState(function (p) {
      if (!p.discoverRoom || p.discoverRoom.id !== dr.id) return p;
      return { ...p, discoverRoom: { ...p.discoverRoom, likeBusy: true } };
    });
    api('POST', '/share/discover/like', { id: dr.id, liked: nextLiked, code: dr.code || '' }).then(function (payload) {
      setState(function (p) {
        if (!p.discoverRoom || p.discoverRoom.id !== dr.id) return p;
        var liked = Boolean(payload.liked);
        var likeCount = Number(payload.likeCount) || 0;
        var rooms = ((p.discover && p.discover.rooms) || []).map(function (r) {
          return r && r.id === dr.id ? { ...r, liked: liked, likeCount: likeCount } : r;
        });
        return {
          ...p,
          discover: p.discover ? { ...p.discover, rooms: rooms } : p.discover,
          discoverRoom: { ...p.discoverRoom, liked: liked, likeCount: likeCount, likeBusy: false },
        };
      });
    }).catch(function (err) {
      setState(function (p) {
        if (!p.discoverRoom || p.discoverRoom.id !== dr.id) return p;
        return { ...p, discoverRoom: { ...p.discoverRoom, likeBusy: false } };
      });
      notify(errorText(err), 'error');
    });
  }, [notify]);

  var submitDiscoverComment = useCallback(function () {
    var st = stateRef.current || {};
    var dr = st.discoverRoom;
    if (!dr || !dr.id || dr.state !== 'ok' || dr.commentBusy) return;
    var text = String(dr.commentText || '').trim();
    if (!text) {
      setState(function (p) {
        if (!p.discoverRoom || p.discoverRoom.id !== dr.id) return p;
        return { ...p, discoverRoom: { ...p.discoverRoom, commentError: '评论内容不能为空' } };
      });
      return;
    }
    setState(function (p) {
      if (!p.discoverRoom || p.discoverRoom.id !== dr.id) return p;
      return { ...p, discoverRoom: { ...p.discoverRoom, commentBusy: true, commentError: '' } };
    });
    api('POST', '/share/discover/comment', {
      id: dr.id, content: text, name: st.commentName || '', code: dr.code || '',
    }).then(function (payload) {
      setState(function (p) {
        if (!p.discoverRoom || p.discoverRoom.id !== dr.id) return p;
        var cur = p.discoverRoom;
        var comment = payload.comment || null;
        var comments = comment ? (cur.comments || []).concat([comment]) : (cur.comments || []);
        var commentCount = Number(payload.commentCount) || comments.length;
        var rooms = ((p.discover && p.discover.rooms) || []).map(function (r) {
          return r && r.id === dr.id ? { ...r, commentCount: commentCount } : r;
        });
        return {
          ...p,
          discover: p.discover ? { ...p.discover, rooms: rooms } : p.discover,
          discoverRoom: {
            ...cur, comments: comments, commentCount: commentCount,
            commentText: '', commentBusy: false, commentError: '',
          },
        };
      });
    }).catch(function (err) {
      var msg = errorText(err);
      setState(function (p) {
        if (!p.discoverRoom || p.discoverRoom.id !== dr.id) return p;
        return { ...p, discoverRoom: { ...p.discoverRoom, commentBusy: false, commentError: msg } };
      });
    });
  }, []);

  var deleteDiscoverComment = useCallback(function (commentId) {
    var st = stateRef.current || {};
    var dr = st.discoverRoom;
    if (!dr || !dr.id || dr.commentDeletingId) return;
    setState(function (p) {
      if (!p.discoverRoom || p.discoverRoom.id !== dr.id) return p;
      return { ...p, discoverRoom: { ...p.discoverRoom, commentDeletingId: commentId, commentError: '' } };
    });
    api('POST', '/share/discover/comment/delete', { id: dr.id, commentId: commentId, code: dr.code || '' }).then(function (payload) {
      setState(function (p) {
        if (!p.discoverRoom || p.discoverRoom.id !== dr.id) return p;
        var cur = p.discoverRoom;
        var comments = (cur.comments || []).filter(function (c) { return c.id !== commentId; });
        var commentCount = Number(payload.commentCount) || comments.length;
        var rooms = ((p.discover && p.discover.rooms) || []).map(function (r) {
          return r && r.id === dr.id ? { ...r, commentCount: commentCount } : r;
        });
        return {
          ...p,
          discover: p.discover ? { ...p.discover, rooms: rooms } : p.discover,
          discoverRoom: {
            ...cur, comments: comments, commentCount: commentCount,
            commentDeletingId: '', commentError: '',
          },
        };
      });
    }).catch(function (err) {
      var msg = errorText(err);
      setState(function (p) {
        if (!p.discoverRoom || p.discoverRoom.id !== dr.id) return p;
        return { ...p, discoverRoom: { ...p.discoverRoom, commentDeletingId: '', commentError: msg } };
      });
    });
  }, []);

  var saveDoc = useCallback(function (textToSave, idArg) {
    var st = stateRef.current || {};
    var id = idArg || st.docId;
    var text = typeof textToSave === 'string' ? textToSave : (st.docText || '');
    if (!id) return Promise.resolve(null);
    setState(function (p) { return { ...p, docSaving: true }; });
    return api('PATCH', '/share/doc?id=' + encodeURIComponent(id), { text: text }).then(function (payload) {
      var doc = payload.doc;
      setState(function (p) {
        var next = { ...p };
        if (p.docId === id) {
          next.docSavedText = text;
          next.docSaving = false;
          if (doc && doc.title) next.docTitle = doc.title;
        }
        if (doc) {
          next.docs = (p.docs || []).map(function (d) {
            return d.id === doc.id
              ? { id: doc.id, title: doc.title, excerpt: doc.excerpt, chars: doc.chars, createdAt: doc.createdAt, updatedAt: doc.updatedAt }
              : d;
          }).sort(function (a, b) { return String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')); });
        }
        return next;
      });
      return doc;
    }).catch(function (err) {
      setState(function (p) { return { ...p, docSaving: false }; });
      notify('文档保存失败：' + errorText(err), 'error');
      throw err;
    });
  }, []);

  // Debounced autosave: one second after typing stops.
  useEffect(function () {
    if (!s.docId || s.docText === s.docSavedText) return undefined;
    var id = s.docId;
    var text = s.docText;
    var timer = setTimeout(function () {
      saveDoc(text, id).catch(function () {});
    }, 1000);
    return function () { clearTimeout(timer); };
  }, [s.docText, s.docSavedText, s.docId, saveDoc]);

  var ensureSaved = useCallback(function () {
    var st = stateRef.current || {};
    if (!st.docId) return Promise.resolve(null);
    if (st.docText === st.docSavedText) return Promise.resolve(st.docText);
    return saveDoc(st.docText, st.docId);
  }, [saveDoc]);

  var reloadDocAfterAi = useCallback(function () {
    var st = stateRef.current || {};
    if (!st.docId) return;
    api('GET', '/share/doc?id=' + encodeURIComponent(st.docId)).then(function (payload) {
      var doc = payload.doc || null;
      if (!doc) return;
      setState(function (p) {
        if (p.docId !== doc.id) return p;
        return { ...p, docTitle: doc.title || p.docTitle, docText: doc.text || '', docSavedText: doc.text || '' };
      });
      api('GET', '/share/docs').then(function (listPayload) {
        setState(function (p) { return { ...p, docs: listPayload.docs || p.docs, share: listPayload.share || p.share }; });
      }).catch(function () {});
    }).catch(function (err) { notify(errorText(err), 'error'); });
  }, []);

  var startServer = useCallback(function () {
    setState(function (p) { return { ...p, busy: true }; });
    api('POST', '/share/server', {}).then(function (payload) {
      setState(function (p) { return { ...p, busy: false, share: payload.share || p.share }; });
      notify('分享服务已启动');
      onRefreshBoot();
    }).catch(function (err) {
      setState(function (p) { return { ...p, busy: false }; });
      notify(errorText(err), 'error');
    });
  }, []);

  var newDoc = useCallback(function () {
    setState(function (p) { return { ...p, busy: true }; });
    api('POST', '/share/docs', { text: '' }).then(function (payload) {
      var doc = payload.doc;
      setState(function (p) { return { ...p, busy: false, docs: [ { id: doc.id, title: doc.title, excerpt: doc.excerpt, chars: doc.chars, createdAt: doc.createdAt, updatedAt: doc.updatedAt } ].concat(p.docs || []) }; });
      openDoc(doc.id);
      notify('已新建文档，开始写吧');
    }).catch(function (err) {
      setState(function (p) { return { ...p, busy: false }; });
      notify(errorText(err), 'error');
    });
  }, [openDoc]);

  var deleteDoc = useCallback(function () {
    var st = stateRef.current || {};
    if (!st.docId) return;
    setState(function (p) { return { ...p, docDeleting: true }; });
    api('DELETE', '/share/doc?id=' + encodeURIComponent(st.docId)).then(function () {
      notify('文档已删除');
      setState(function (p) { return { ...p, docDeleting: false, docId: '', docTitle: '', docText: '', docSavedText: '' }; });
      api('GET', '/share/docs').then(function (payload) {
        var docs = payload.docs || [];
        setState(function (p) { return { ...p, docs: docs, share: payload.share || p.share }; });
        if (docs.length) openDoc(docs[0].id);
      }).catch(function () {});
    }).catch(function (err) {
      setState(function (p) { return { ...p, docDeleting: false }; });
      notify(errorText(err), 'error');
    });
  }, [openDoc]);

  var openPublish = useCallback(function (doc) {
    var st = stateRef.current || {};
    var target = doc || null;
    var docId = target ? target.id : st.docId;
    var title = target ? (target.title || '') : (st.docTitle || '');
    setState(function (p) {
      return {
        ...p, publishOpen: true,
        pub: { docId: docId || '', title: title || '', summary: '', accessMode: 'public', code: '', hint: '', immediate: true },
      };
    });
  }, []);

  var closePublish = useCallback(function () {
    setState(function (p) { return { ...p, publishOpen: false }; });
  }, []);

  var submitPublish = useCallback(function () {
    var st = stateRef.current || {};
    var pub = st.pub || {};
    if (!pub.docId) { notify('请先选择要发布的文档', 'error'); return; }
    if (roomForSourceDoc(st.rooms, pub.docId)) {
      notify('这篇文档已有房间，请到「发布」里用「同步文档」更新，不能重复新建', 'error');
      return;
    }
    setState(function (p) { return { ...p, busy: true }; });
    var pre = (pub.docId === st.docId && st.docText !== st.docSavedText) ? ensureSaved() : Promise.resolve();
    pre.then(function () {
      return api('POST', '/share/rooms', {
        docId: pub.docId,
        title: pub.title || '',
        summary: pub.summary || '',
        access: pub.accessMode === 'code'
          ? { mode: 'code', code: pub.code || '', hint: pub.hint || '' }
          : { mode: 'public' },
        publish: pub.immediate === true,
      });
    }).then(function (payload) {
      var room = payload.room || {};
      var share = payload.share || null;
      setState(function (p) { return { ...p, busy: false, publishOpen: false, subTab: 'publish', share: share || p.share }; });
      notify(room.status === 'published' ? '已发布上线，可在「发布」里查看链接' + shareRemoteSuffix(share) : '房间已创建为草稿，可在「发布」里点击发布');
      load({ showSpinner: false });
    }).catch(function (err) {
      setState(function (p) { return { ...p, busy: false }; });
      notify(errorText(err), 'error');
    });
  }, [ensureSaved, load]);

  var toggleRoomPublish = useCallback(function (room, offline) {
    setState(function (p) { return { ...p, busy: true }; });
    api('POST', offline ? '/share/room/offline' : '/share/room/publish', { id: room.id }).then(function (payload) {
      var share = payload && payload.share ? payload.share : null;
      setState(function (p) { return { ...p, busy: false, share: share || p.share }; });
      notify(offline ? '已下线并同步移除线上访问' + shareRemoteSuffix(share) : '已发布上线' + shareRemoteSuffix(share));
      load({ showSpinner: false });
    }).catch(function (err) {
      setState(function (p) { return { ...p, busy: false }; });
      notify(errorText(err), 'error');
    });
  }, [load]);

  var syncRemote = useCallback(function () {
    setState(function (p) { return { ...p, busy: true }; });
    api('POST', '/share/remote/sync', {}).then(function (payload) {
      var result = payload.result || {};
      setState(function (p) { return { ...p, busy: false, share: payload.share || p.share }; });
      notify('已同步到 VPS 中继（' + (result.count || 0) + ' 个已发布/已下线房间）');
    }).catch(function (err) {
      setState(function (p) { return { ...p, busy: false }; });
      notify(errorText(err), 'error');
    });
  }, []);

  var syncRoomFromDoc = useCallback(function (room) {
    if (!room.sourceDocId) return;
    var st = stateRef.current || {};
    setState(function (p) { return { ...p, busy: true }; });
    var pre = (st.docId === room.sourceDocId && st.docText !== st.docSavedText) ? ensureSaved() : Promise.resolve();
    pre.then(function () {
      return api('PATCH', '/share/room?id=' + encodeURIComponent(room.id), { docId: room.sourceDocId });
    }).then(function () {
      if (room.status === 'published') {
        return api('POST', '/share/room/publish', { id: room.id });
      }
      return null;
    }).then(function () {
      setState(function (p) { return { ...p, busy: false }; });
      notify(room.status === 'published' ? '已从文档同步并重新发布' : '已从文档同步，发布后读者可见');
      load({ showSpinner: false });
    }).catch(function (err) {
      setState(function (p) { return { ...p, busy: false }; });
      notify(errorText(err), 'error');
    });
  }, [ensureSaved, load]);

  var removeRoom = useCallback(function (room) {
    setState(function (p) { return { ...p, busy: true }; });
    api('DELETE', '/share/room?id=' + encodeURIComponent(room.id)).then(function () {
      setState(function (p) { return { ...p, busy: false }; });
      notify('房间已删除');
      load({ showSpinner: false });
    }).catch(function (err) {
      setState(function (p) { return { ...p, busy: false }; });
      notify(errorText(err), 'error');
    });
  }, [load]);

  var openRoomEdit = useCallback(function (room) {
    setState(function (p) {
      return {
        ...p,
        roomEdit: {
          id: room.id, title: room.title || '', summary: room.summary || '',
          accessMode: room.access === 'code' ? 'code' : 'public', code: '', hint: '',
        },
      };
    });
  }, []);

  var closeRoomEdit = useCallback(function () {
    setState(function (p) { return { ...p, roomEdit: null }; });
  }, []);

  var submitRoomEdit = useCallback(function () {
    var st = stateRef.current || {};
    var edit = st.roomEdit;
    if (!edit) return;
    if (edit.accessMode === 'code' && !String(edit.code || '').trim()) {
      notify('口令模式需要填写访问口令', 'error');
      return;
    }
    setState(function (p) { return { ...p, busy: true }; });
    api('PATCH', '/share/room?id=' + encodeURIComponent(edit.id), {
      title: edit.title, summary: edit.summary,
      access: edit.accessMode === 'code'
        ? { mode: 'code', code: edit.code, hint: edit.hint }
        : { mode: 'public' },
    }).then(function () {
      setState(function (p) { return { ...p, busy: false, roomEdit: null }; });
      notify('房间信息已保存');
      load({ showSpinner: false });
    }).catch(function (err) {
      setState(function (p) { return { ...p, busy: false }; });
      notify(errorText(err), 'error');
    });
  }, [load]);

  var copyRoomInfo = useCallback(function (room) {
    var info = roomInfoText(room);
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(info).then(function () { notify('已复制房间信息（含房间号）'); }).catch(function () { notify(info); });
      } else { notify(info); }
    } catch (err) { notify(info); }
  }, []);

  var remoteBase = shareRemoteBaseUrl(s.share);
  var remote = s.share && s.share.remote ? s.share.remote : null;
  var dirty = s.docText !== s.docSavedText;

  // ---- publish dialog (doc -> room) ----
  var publishDialog = null;
  if (s.publishOpen) {
    var pub = s.pub || {};
    var setPub = function (patch) { setState(function (p) { return { ...p, pub: { ...p.pub, ...patch } }; }); };
    var existingRoom = roomForSourceDoc(s.rooms, pub.docId);
    var existingStatus = existingRoom ? (existingRoom.status === 'published' ? '已发布' : (existingRoom.status === 'offline' ? '已下线' : '草稿')) : '';
    publishDialog = h('div', { className: 'rlg-sheet-backdrop', onClick: function (e) { if (e.target === e.currentTarget) closePublish(); } },
      h('div', { className: 'rlg-sheet', role: 'dialog', 'aria-label': existingRoom ? '该文档已有房间' : '新建房间并发布' },
        h('div', { className: 'rlg-sheet-head' },
          h('div', null,
            h('div', { className: 'rlg-sheet-title' }, existingRoom ? '该文档已有房间' : '新建房间并发布'),
            h('div', { className: 'rlg-sheet-sub' }, existingRoom ? '同一篇文档只能对应一个房间，不能重复新建。' : '挑选一篇文档，填好标题和摘要，发布到分享台。正文会自动从文档生成，文档之后还能继续修改。')
          ),
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm rlg-sheet-close', onClick: closePublish, 'aria-label': '关闭' }, h(Icon, { name: 'close', size: 15 }))
        ),
        h('div', { className: 'rlg-sheet-body' },
          h('label', { className: 'rlg-field' }, h('span', { className: 'rlg-field-label' }, '选择文档'),
            h('select', { className: 'rlg-select', value: pub.docId || '', onChange: function (e) {
              var id = e.target.value;
              var found = (s.docs || []).find(function (d) { return d.id === id; });
              setPub({ docId: id, title: found ? (found.title || '') : '' });
            } },
              h('option', { value: '' }, '请选择文档…'),
              (s.docs || []).map(function (d) {
                return h('option', { key: d.id, value: d.id }, shareDocTitle(d) + '（' + (d.chars || 0) + ' 字）');
              })
            )
          ),
          existingRoom ? h('div', { className: 'rlg-share-duplicate' },
            h('div', { className: 'rlg-share-duplicate-title' }, '房间 ' + existingRoom.id + '（' + existingStatus + '）'),
            h('div', { className: 'rlg-field-hint' }, '如需更新内容或发布状态，请到「发布」列表对这个房间使用「同步文档」；已经存在的房间不能重复新建。'),
            h('div', null,
              h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', onClick: function () { setState(function (p) { return { ...p, publishOpen: false, subTab: 'publish' }; }); } }, '去发布列表查看')
            )
          ) : null,
          !existingRoom ? h('label', { className: 'rlg-field' }, h('span', { className: 'rlg-field-label' }, '标题'),
            h('input', { className: 'rlg-input', value: pub.title || '', maxLength: 120, placeholder: '发布页面的标题（可留空，默认用文档首行）', onChange: function (e) { setPub({ title: e.target.value }); } })
          ) : null,
          !existingRoom ? h('label', { className: 'rlg-field' }, h('span', { className: 'rlg-field-label' }, '摘要（可选）'),
            h('input', { className: 'rlg-input', value: pub.summary || '', maxLength: 300, placeholder: '列表页展示的简短摘要', onChange: function (e) { setPub({ summary: e.target.value }); } })
          ) : null,
          !existingRoom ? h('div', { className: 'rlg-field' }, h('span', { className: 'rlg-field-label' }, '访问方式'),
            h('div', { className: 'rlg-share-access-row' },
              h('button', { type: 'button', className: 'rlg-chip-toggle' + (pub.accessMode !== 'code' ? ' active' : ''), onClick: function () { setPub({ accessMode: 'public' }); } }, '公开访问'),
              h('button', { type: 'button', className: 'rlg-chip-toggle' + (pub.accessMode === 'code' ? ' active' : ''), onClick: function () { setPub({ accessMode: 'code' }); } }, '访问口令')
            )
          ) : null,
          !existingRoom && pub.accessMode === 'code' ? h('div', { className: 'rlg-share-access-fields' },
            h('label', { className: 'rlg-field' }, h('span', { className: 'rlg-field-label' }, '口令'),
              h('input', { className: 'rlg-input', value: pub.code || '', maxLength: 120, placeholder: '访问者需要输入的口令', onChange: function (e) { setPub({ code: e.target.value }); } })
            ),
            h('label', { className: 'rlg-field' }, h('span', { className: 'rlg-field-label' }, '提示（可选）'),
              h('input', { className: 'rlg-input', value: pub.hint || '', maxLength: 40, placeholder: '显示在口令输入提示中的文字', onChange: function (e) { setPub({ hint: e.target.value }); } })
            )
          ) : null,
          !existingRoom ? h('label', { className: 'rlg-share-check' },
            h('input', { type: 'checkbox', checked: pub.immediate !== false, onChange: function (e) { setPub({ immediate: e.target.checked }); } }),
            h('span', null, '创建后立即发布上线')
          ) : null,
          h('div', { className: 'rlg-share-editor-foot' },
            !existingRoom ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', disabled: s.busy || !pub.docId, onClick: submitPublish }, s.busy ? '提交中…' : (pub.immediate !== false ? '创建并发布' : '创建房间')) : null,
            h('button', { type: 'button', className: 'rlg-btn', disabled: s.busy, onClick: closePublish }, '取消')
          )
        )
      )
    );
  }

  // ---- room edit dialog ----
  var roomEditDialog = null;
  if (s.roomEdit) {
    var edit = s.roomEdit;
    var setEdit = function (patch) { setState(function (p) { return { ...p, roomEdit: { ...p.roomEdit, ...patch } }; }); };
    roomEditDialog = h('div', { className: 'rlg-sheet-backdrop', onClick: function (e) { if (e.target === e.currentTarget) closeRoomEdit(); } },
      h('div', { className: 'rlg-sheet', role: 'dialog', 'aria-label': '编辑房间信息' },
        h('div', { className: 'rlg-sheet-head' },
          h('div', null,
            h('div', { className: 'rlg-sheet-title' }, '编辑房间信息'),
            h('div', { className: 'rlg-sheet-sub' }, '只改标题、摘要和访问方式；正文请在「创作」里改文档后同步。')
          ),
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm rlg-sheet-close', onClick: closeRoomEdit, 'aria-label': '关闭' }, h(Icon, { name: 'close', size: 15 }))
        ),
        h('div', { className: 'rlg-sheet-body' },
          h('label', { className: 'rlg-field' }, h('span', { className: 'rlg-field-label' }, '标题'),
            h('input', { className: 'rlg-input', value: edit.title, maxLength: 120, onChange: function (e) { setEdit({ title: e.target.value }); } })
          ),
          h('label', { className: 'rlg-field' }, h('span', { className: 'rlg-field-label' }, '摘要'),
            h('input', { className: 'rlg-input', value: edit.summary, maxLength: 300, onChange: function (e) { setEdit({ summary: e.target.value }); } })
          ),
          h('div', { className: 'rlg-field' }, h('span', { className: 'rlg-field-label' }, '访问方式'),
            h('div', { className: 'rlg-share-access-row' },
              h('button', { type: 'button', className: 'rlg-chip-toggle' + (edit.accessMode !== 'code' ? ' active' : ''), onClick: function () { setEdit({ accessMode: 'public' }); } }, '公开访问'),
              h('button', { type: 'button', className: 'rlg-chip-toggle' + (edit.accessMode === 'code' ? ' active' : ''), onClick: function () { setEdit({ accessMode: 'code' }); } }, '访问口令')
            )
          ),
          edit.accessMode === 'code' ? h('div', { className: 'rlg-share-access-fields' },
            h('label', { className: 'rlg-field' }, h('span', { className: 'rlg-field-label' }, '新口令'),
              h('input', { className: 'rlg-input', value: edit.code, maxLength: 120, placeholder: '设置新的访问口令', onChange: function (e) { setEdit({ code: e.target.value }); } })
            ),
            h('label', { className: 'rlg-field' }, h('span', { className: 'rlg-field-label' }, '提示（可选）'),
              h('input', { className: 'rlg-input', value: edit.hint, maxLength: 40, placeholder: '显示在口令输入提示中的文字', onChange: function (e) { setEdit({ hint: e.target.value }); } })
            )
          ) : null,
          h('div', { className: 'rlg-share-editor-foot' },
            h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', disabled: s.busy, onClick: submitRoomEdit }, s.busy ? '保存中…' : '保存'),
            h('button', { type: 'button', className: 'rlg-btn', disabled: s.busy, onClick: closeRoomEdit }, '取消')
          )
        )
      )
    );
  }

  // ---- header ----
  var header = h('div', { className: 'rlg-share-head' },
    h('div', { className: 'rlg-share-status' },
      h('span', { className: 'rlg-chip' + (s.share && s.share.running ? ' rlg-chip-ok' : '') },
        h(Icon, { name: 'share', size: 12 }), '分享服务：' + shareStatusText(s.share)
      ),
      remote && remote.enabled ? h('span', { className: 'rlg-chip' + (!remote.lastError ? ' rlg-chip-ok' : ''), title: remote.lastError ? remote.lastError : ((remote.lastSyncAt ? '上次同步：' + new Date(remote.lastSyncAt).toLocaleString() + '；' : '') + '读者可在插件广场内访问：' + remoteBase) },
        h(Icon, { name: 'link', size: 12 }), 'VPS 中继：' + (remote.lastError ? '同步失败' : (remote.lastSyncAt ? '已同步' : '待同步'))
      ) : null,
      s.share && s.share.error ? h('span', { className: 'rlg-share-err' }, String(s.share.error)) : null,
      h('span', { className: 'rlg-share-url', title: '房间仅能在插件内查看' }, '仅插件内可见')
    ),
    h('div', { className: 'rlg-share-actions' },
      remote && remote.enabled ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: s.busy, onClick: syncRemote, title: '把所有已发布/已下线房间快照重新推送到 VPS 中继' }, h(Icon, { name: 'refresh', size: 13 }), '同步到 VPS') : null,
      !s.share || !s.share.running ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: s.busy, onClick: startServer }, h(Icon, { name: 'play', size: 13 }), '启动服务') : null,
      h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', onClick: function () {
        var st = stateRef.current || {};
        if (st.subTab === 'discover') {
          if (st.discoverRoom) openDiscoverRoom(st.discoverRoom);
          else loadDiscover();
        } else {
          load({ showSpinner: false });
        }
      }, disabled: s.loading || (s.subTab === 'discover' && s.discover && (s.discover.loading || s.discover.refreshing)) }, h(Icon, { name: 'refresh', size: 13 }), '刷新'),
      s.subTab === 'write'
        ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: s.busy || !s.docId, onClick: function () { openPublish(null); }, title: '把当前文档发布成文章' }, h(Icon, { name: 'share', size: 13 }), '发布这篇')
        : null,
      s.subTab !== 'discover' ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary rlg-btn-sm', disabled: s.busy, onClick: function () {
        if (s.subTab === 'write') newDoc(); else openPublish(null);
      } }, h(Icon, { name: 'plus', size: 13 }), s.subTab === 'write' ? '新建文档' : '新建房间') : null
    )
  );

  // ---- sub tabs ----
  var subTabs = h('div', { className: 'rlg-share-subtabs', role: 'tablist', 'aria-label': '分享台分区' },
    h('button', { type: 'button', role: 'tab', 'aria-selected': s.subTab === 'write', className: 'rlg-share-subtab' + (s.subTab === 'write' ? ' active' : ''), onClick: function () { setState(function (p) { return { ...p, subTab: 'write' }; }); } },
      h(Icon, { name: 'note', size: 13 }), '创作', h('span', { className: 'rlg-share-subtab-count' }, (s.docs || []).length)
    ),
    h('button', { type: 'button', role: 'tab', 'aria-selected': s.subTab === 'publish', className: 'rlg-share-subtab' + (s.subTab === 'publish' ? ' active' : ''), onClick: function () { setState(function (p) { return { ...p, subTab: 'publish' }; }); } },
      h(Icon, { name: 'share', size: 13 }), '发布', h('span', { className: 'rlg-share-subtab-count' }, (s.rooms || []).length)
    ),
    h('button', { type: 'button', role: 'tab', 'aria-selected': s.subTab === 'discover', className: 'rlg-share-subtab' + (s.subTab === 'discover' ? ' active' : ''), onClick: openDiscoverTab },
      h(Icon, { name: 'search', size: 13 }), '广场',
      s.discover && s.discover.loaded ? h('span', { className: 'rlg-share-subtab-count' }, (s.discover.rooms || []).length) : null
    )
  );

  // ---- write pane (docs) ----
  var writePane = h('div', { className: 'rlg-share-write' },
    h('div', { className: 'rlg-doc-list' },
      h('div', { className: 'rlg-doc-list-head' },
        h('strong', null, '我的文档'),
        h('span', { className: 'rlg-doc-list-count' }, (s.docs || []).length)
      ),
      (s.docs || []).length ? (s.docs || []).map(function (d) {
        var active = d.id === s.docId;
        return h('button', {
          key: d.id, type: 'button', className: 'rlg-doc-item' + (active ? ' active' : ''),
          onClick: function () { if (d.id !== s.docId) openDoc(d.id); },
        },
          h('div', { className: 'rlg-doc-item-row' },
            h(Icon, { name: 'file', size: 13 }),
            h('span', { className: 'rlg-doc-item-title' }, shareDocTitle(d))
          ),
          d.excerpt ? h('div', { className: 'rlg-doc-item-excerpt' }, d.excerpt) : null,
          h('div', { className: 'rlg-doc-item-meta' }, (d.chars || 0) + ' 字' + (d.updatedAt ? ' · ' + String(d.updatedAt).slice(0, 16).replace('T', ' ') : ''))
        );
      }) : h('div', { className: 'rlg-doc-list-empty' }, '还没有文档'),
      h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm rlg-doc-new-btn', disabled: s.busy, onClick: newDoc }, h(Icon, { name: 'plus', size: 13 }), '新建文档')
    ),
    h('div', { className: 'rlg-doc-main' },
      !s.docId
        ? h('div', { className: 'rlg-empty' },
          h('div', { className: 'rlg-empty-icon' }, h(Icon, { name: 'file', size: 26 })),
          h('h3', null, '开始自由写作'),
          h('p', null, '像在 Word 里一样直接写，不用先想标题和摘要。写完后再从「发布」里挑这篇文档新建房间，分享出去。'),
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', disabled: s.busy, onClick: newDoc }, h(Icon, { name: 'plus', size: 13 }), '新建文档')
        )
        : h('div', { className: 'rlg-doc-editor' },
          h('div', { className: 'rlg-doc-editor-head' },
            h('strong', { className: 'rlg-doc-editor-title', title: s.docTitle || '' }, shareDocTitle({ title: s.docTitle, text: s.docText })),
            h('span', { className: 'rlg-doc-save-state' }, s.docSaving ? '保存中…' : (dirty ? '未保存' : '已保存')),
            h('span', { className: 'rlg-doc-char-count' }, (s.docText || '').length + ' 字'),
            h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: s.docSaving || !dirty, onClick: function () { saveDoc().catch(function () {}); } }, h(Icon, { name: 'check', size: 13 }), '保存'),
            h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', disabled: s.docSaving || s.docDeleting || s.docBusy, onClick: deleteDoc, title: '删除当前文档' }, h(Icon, { name: 'trash', size: 13 })),
            h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm' + (s.aiOpen ? ' active' : ''), onClick: function () { setState(function (p) { return { ...p, aiOpen: !p.aiOpen }; }); }, title: '展开/收起 AI 改稿' }, h(Icon, { name: 'spark', size: 13 }), 'AI 改稿'),
            h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary rlg-btn-sm', disabled: s.busy || s.docBusy, onClick: function () { openPublish(null); }, title: '把这篇文章发布到分享台' }, h(Icon, { name: 'share', size: 13 }), '发布这篇')
          ),
          h('div', { className: 'rlg-doc-editor-body' + (s.aiOpen ? ' with-ai' : '') },
            h('textarea', {
              className: 'rlg-doc-text', value: s.docText || '',
              placeholder: '在这里自由写作…\n\n支持轻量格式：# 标题、## 小标题、> 引用、- 列表、1. 有序列表；空行分段。',
              spellCheck: false, disabled: s.docBusy,
              onChange: function (e) { var v = e.target.value; setState(function (p) { return { ...p, docText: v }; }); },
            }),
            s.aiOpen ? h(DocShareAiPanel, {
              key: 'doc-ai-' + s.docId,
              docId: s.docId,
              docTitle: s.docTitle,
              ensureSaved: ensureSaved,
              onDocChanged: reloadDocAfterAi,
              onBusyChange: function (busy) { setState(function (p) { return { ...p, docBusy: busy }; }); },
              notify: notify,
            }) : null
          )
        )
    )
  );

  // ---- publish pane (rooms) ----
  var publishPane = h('div', { className: 'rlg-share-publish' },
    h('div', { className: 'rlg-note' },
      remote && remote.enabled
        ? (remote.lastError
          ? 'VPS 中继已启用（' + remoteBase + '），但最近一次同步失败：' + remote.lastError + '。可点击右上角「同步到 VPS」重试。'
          : 'VPS 中继已启用：已发布文章在 DSH「无用插件-阅读」→「分享台」→「广场」内可读（口令房间需输入口令），无需本机在线；浏览器无法打开房间。发布、下线、删除会自动同步。')
        : '尚未启用 VPS 中继：房间仅在本机插件内可见，其他人无法通过浏览器打开。想让他人在插件广场阅读，请到「设置 → 分享台服务」启用 VPS 中继。'
    ),
    (s.rooms || []).length ? h('div', { className: 'rlg-share-list' }, (s.rooms || []).map(function (room) {
      var published = room.status === 'published';
      var sourceDoc = room.sourceDocId ? (s.docs || []).find(function (d) { return d.id === room.sourceDocId; }) : null;
      return h('div', { key: room.id, className: 'rlg-share-card' + (published ? ' rlg-share-card-live' : '') },
        h('div', { className: 'rlg-share-card-main' },
          h('div', { className: 'rlg-share-card-title' },
            h('strong', null, room.title || '（无标题）'),
            h(Badge, { tone: published ? 'ok' : undefined }, published ? '已发布' : '草稿'),
            room.access === 'code' ? h(Badge, null, '口令') : null
          ),
          room.summary ? h('div', { className: 'rlg-share-card-summary' }, room.summary) : null,
          h('div', { className: 'rlg-share-card-meta' },
            '正文 ' + (room.bodyChars || 0) + ' 字' + (sourceDoc ? ' · 来源文档「' + shareDocTitle(sourceDoc) + '」' : (room.sourceDocId ? ' · 来源文档已删除' : '')) + (published ? ' · 线上 r' + (room.publishedRev || 0) : '') + (room.updatedAt ? ' · ' + String(room.updatedAt).slice(0, 16).replace('T', ' ') : '')
          ),
          published ? h('div', { className: 'rlg-share-url' }, '房间号 ' + room.id + ' · 仅插件内可见 · 在「广场」搜索房间号或粘贴房间信息阅读') : null
        ),
        h('div', { className: 'rlg-share-card-actions' },
          published ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', onClick: function () { copyRoomInfo(room); }, title: '复制房间信息（含房间号，可在广场搜索）' }, h(Icon, { name: 'link', size: 13 })) : null,
          room.sourceDocId ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: s.busy, onClick: function () { syncRoomFromDoc(room); }, title: '把来源文档的最新内容同步到房间' }, '同步文档') : null,
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: s.busy, onClick: function () { openRoomEdit(room); } }, '编辑信息'),
          published
            ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', disabled: s.busy, onClick: function () { toggleRoomPublish(room, true); } }, '下线')
            : h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary rlg-btn-sm', disabled: s.busy, onClick: function () { toggleRoomPublish(room, false); } }, '发布'),
          h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', disabled: s.busy, onClick: function () { removeRoom(room); }, title: '删除房间' }, h(Icon, { name: 'trash', size: 13 }))
        )
      );
    })) : h('div', { className: 'rlg-empty' },
      h('div', { className: 'rlg-empty-icon' }, h(Icon, { name: 'share', size: 26 })),
      h('h3', null, '还没有发布的房间'),
      h('p', null, '先到「创作」写文档，写好后再新建房间把文档发布出去。也可以让助手帮你写文档。'),
      h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', disabled: s.busy, onClick: function () { openPublish(null); } }, h(Icon, { name: 'plus', size: 13 }), '新建房间')
    )
  );

  // ---- discover pane (public rooms on the relay, read inside the plugin) ----
  var discover = s.discover || { loading: false, loaded: false, error: '', rooms: [], baseUrl: '', query: '', sort: 'published' };
  var discoverRooms = Array.isArray(discover.rooms) ? discover.rooms : [];
  var discoverQuery = String(discover.query || '');
  var discoverSort = discover.sort || 'published';
  var discoverFiltered = sortDiscoverRooms(filterDiscoverRooms(discoverRooms, discoverQuery), discoverSort);
  var discoverSearching = discoverQuery.trim().length > 0;
  var dr = s.discoverRoom;
  var discoverPane = null;
  if (dr) {
    var needsCode = dr.state === 'code_required' || dr.state === 'code_incorrect';
    discoverPane = h('div', { className: 'rlg-share-publish rlg-share-discover' },
      h('div', { className: 'rlg-share-read-head' },
        h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', onClick: closeDiscoverRoom }, h(Icon, { name: 'back', size: 13 }), '返回广场'),
        h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', onClick: function () { openDiscoverRoom(dr); } }, h(Icon, { name: 'refresh', size: 13 }), '重新加载')
      ),
      h('div', { className: 'rlg-share-read-card' },
        h('div', { className: 'rlg-share-card-title rlg-share-read-title-row' },
          h('strong', { className: 'rlg-share-read-title' }, dr.title || '未命名文档'),
          dr.accessMode === 'code' || needsCode ? h(Badge, null, '口令') : null
        ),
        (dr.publishedAt || dr.updatedAt || dr.summary) ? h('div', { className: 'rlg-share-card-meta' },
          (dr.publishedAt || dr.updatedAt ? String(dr.publishedAt || dr.updatedAt).slice(0, 16).replace('T', ' ') : '') + (dr.summary ? (dr.publishedAt || dr.updatedAt ? ' · ' : '') + dr.summary : '')
        ) : null,
        dr.state === 'loading' || dr.busy ? h('div', { className: 'rlg-share-read-loading' }, h(Spinner, null), h('span', null, '正在读取房间…')) : null,
        dr.state === 'error' ? h('div', { className: 'rlg-share-code-err' }, dr.error || '读取房间失败') : null,
        needsCode ? h('div', { className: 'rlg-share-code-form' },
          h('p', { className: 'rlg-share-code-hint' }, '此房间需要访问口令' + (dr.codeHint ? '（提示：' + dr.codeHint + '）' : '')),
          h('div', { className: 'rlg-share-code-row' },
            h('input', { className: 'rlg-input', type: 'password', value: dr.code || '', maxLength: 200, placeholder: '请输入访问口令', onChange: function (e) { var v = e.target.value; setState(function (p) { return { ...p, discoverRoom: { ...p.discoverRoom, code: v, error: '' } }; }); }, onKeyDown: function (e) { if (e.key === 'Enter') submitDiscoverCode(); } }),
            h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', disabled: dr.busy, onClick: submitDiscoverCode }, dr.busy ? '验证中…' : '进入房间')
          ),
          dr.state === 'code_incorrect' ? h('div', { className: 'rlg-share-code-err' }, '访问口令不正确，请重试') : null,
          dr.error ? h('div', { className: 'rlg-share-code-err' }, dr.error) : null
        ) : null,
        dr.state === 'ok' ? h('article', { className: 'rlg-share-read-body', dangerouslySetInnerHTML: { __html: dr.html || '' } }) : null,
        dr.state === 'ok' ? h('div', { className: 'rlg-share-interact' },
          h('div', { className: 'rlg-share-interact-bar' },
            h('button', {
              type: 'button',
              className: 'rlg-share-like-btn' + (dr.liked ? ' liked' : ''),
              disabled: dr.likeBusy,
              'aria-pressed': dr.liked ? 'true' : 'false',
              title: dr.liked ? '取消点赞' : '点赞',
              onClick: toggleDiscoverLike,
            },
              h('span', { className: 'rlg-share-like-icon' }, dr.liked ? '♥' : '♡'),
              h('span', { className: 'rlg-share-like-label' }, (dr.liked ? '已赞' : '点赞') + (dr.likeCount ? ' ' + dr.likeCount : ''))
            ),
            h('span', { className: 'rlg-share-interact-count' }, '评论 ' + (dr.commentCount || 0))
          ),
          h('div', { className: 'rlg-share-comments' },
            h('div', { className: 'rlg-share-comments-title' }, '评论' + ((dr.commentCount || 0) ? '（' + dr.commentCount + '）' : '')),
            dr.interactionsLoading && !(dr.comments || []).length
              ? h('div', { className: 'rlg-share-comments-empty' }, h(Spinner, null), h('span', null, '正在加载评论…'))
              : null,
            dr.interactionsError ? h('div', { className: 'rlg-share-code-err' }, dr.interactionsError) : null,
            (dr.comments || []).length
              ? h('div', { className: 'rlg-share-comment-list' }, (dr.comments || []).map(function (c) {
                return h('div', { key: c.id, className: 'rlg-share-comment' + (c.mine ? ' mine' : '') },
                  h('div', { className: 'rlg-share-comment-head' },
                    h('strong', { className: 'rlg-share-comment-name' }, c.name || '匿名读者'),
                    c.mine ? h('span', { className: 'rlg-share-comment-you' }, '我') : null,
                    h('span', { className: 'rlg-share-comment-time' }, String(c.createdAt || '').slice(0, 16).replace('T', ' ')),
                    c.canDelete
                      ? h('button', {
                          type: 'button', className: 'rlg-share-comment-del',
                          disabled: dr.commentDeletingId === c.id,
                          title: '删除评论',
                          onClick: function () { deleteDiscoverComment(c.id); },
                        }, dr.commentDeletingId === c.id ? '删除中…' : '删除')
                      : null
                  ),
                  h('div', { className: 'rlg-share-comment-text' }, c.content || '')
                );
              }))
              : (!dr.interactionsLoading && !dr.interactionsError
                  ? h('div', { className: 'rlg-share-comments-empty' }, '还没有评论，来说两句吧。')
                  : null),
            h('div', { className: 'rlg-share-comment-form' },
              h('input', {
                className: 'rlg-input rlg-share-comment-name-input', type: 'text', maxLength: 24,
                placeholder: '昵称（可选）', value: s.commentName || '',
                onChange: function (e) {
                  var v = e.target.value;
                  setState(function (p) { return { ...p, commentName: v }; });
                },
              }),
              h('textarea', {
                className: 'rlg-input rlg-share-comment-input', rows: 3, maxLength: 1000,
                placeholder: '写下你的评论…（Ctrl+Enter 发送）', value: dr.commentText || '',
                onChange: function (e) {
                  var v = e.target.value;
                  setState(function (p) {
                    if (!p.discoverRoom) return p;
                    return { ...p, discoverRoom: { ...p.discoverRoom, commentText: v, commentError: '' } };
                  });
                },
                onKeyDown: function (e) {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submitDiscoverComment(); }
                },
              }),
              dr.commentError ? h('div', { className: 'rlg-share-code-err' }, dr.commentError) : null,
              h('div', { className: 'rlg-share-comment-form-foot' },
                h('span', { className: 'rlg-share-comment-hint' }, 'Ctrl+Enter 发送 · 评论公开展示，请勿透露隐私'),
                h('button', {
                  type: 'button', className: 'rlg-btn rlg-btn-primary rlg-btn-sm',
                  disabled: dr.commentBusy || !String(dr.commentText || '').trim(),
                  onClick: submitDiscoverComment,
                }, dr.commentBusy ? '发布中…' : '发表评论')
              )
            )
          )
        ) : null,
        dr.state === 'ok' ? h('div', { className: 'rlg-share-read-foot' }, '来自分享台广场 · 由 DSH 无用插件-阅读 分享台发布') : null
      )
    );
  } else {
    var setDiscoverField = function (key, value) {
      setState(function (p) {
        var cur = p.discover || {};
        return { ...p, discover: { ...cur, [key]: value } };
      });
    };
    var lastRefresh = discover.lastRefreshAt ? new Date(discover.lastRefreshAt).toLocaleTimeString() : '';
    discoverPane = h('div', { className: 'rlg-share-publish rlg-share-discover' },
      h('div', { className: 'rlg-note' },
        '分享台广场：来自 ' + (discover.baseUrl || (s.share && s.share.remote && s.share.remote.baseUrl) || '公共中继') + ' 的所有已发布房间。点开即可在插件内直接阅读；浏览器无法打开房间。'
      ),
      h('div', { className: 'rlg-discover-toolbar' },
        h('div', { className: 'rlg-discover-search' },
          h(Icon, { name: 'search', size: 13 }),
          h('input', {
            className: 'rlg-input', type: 'text',
            value: discoverQuery, maxLength: 2000,
            placeholder: '搜索房间标题、摘要或房间号（可粘贴复制的房间信息）',
            'aria-label': '搜索广场房间',
            onChange: function (e) { setDiscoverField('query', e.target.value); },
          }),
          discoverQuery ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', onClick: function () { setDiscoverField('query', ''); }, title: '清空搜索' }, '清空') : null
        ),
        h('label', { className: 'rlg-discover-sort' },
          h('span', null, '排序'),
          h('select', {
            className: 'rlg-select rlg-discover-sort-select', value: discoverSort,
            'aria-label': '广场房间排序方式',
            onChange: function (e) { setDiscoverField('sort', e.target.value); },
          }, DISCOVER_SORT_OPTIONS.map(function (opt) {
            return h('option', { key: opt.value, value: opt.value }, opt.label);
          }))
        )
      ),
      h('div', { className: 'rlg-discover-status' },
        h('span', null, '共 ' + discoverRooms.length + ' 个房间' + (discoverSearching ? ' · 匹配 ' + discoverFiltered.length + ' 个' : '')),
        h('span', null, '每 ' + Math.round(DISCOVER_AUTO_REFRESH_MS / 1000) + ' 秒自动刷新' + (discover.refreshing ? '（刷新中…）' : (lastRefresh ? ' · 上次 ' + lastRefresh : ''))),
        discover.refreshError ? h('span', { className: 'rlg-share-err' }, '自动刷新失败：' + discover.refreshError) : null
      ),
      discover.loading && !discoverRooms.length ? h('div', { className: 'rlg-share-read-loading' }, h(Spinner, null), h('span', null, '正在读取广场…')) : null,
      discover.error ? h(ErrorBanner, { title: '分享广场加载失败', message: discover.error, onRetry: function () { loadDiscover(); } }) : null,
      !discover.loading && discover.loaded && !discover.error && !discoverRooms.length ? h('div', { className: 'rlg-empty' },
        h('div', { className: 'rlg-empty-icon' }, h(Icon, { name: 'book', size: 26 })),
        h('h3', null, '广场上还没有房间'),
        h('p', null, '等有人发布文章后，这里就会显示出来。')
      ) : null,
      discoverRooms.length && !discoverFiltered.length ? h('div', { className: 'rlg-empty' },
        h('div', { className: 'rlg-empty-icon' }, h(Icon, { name: 'search', size: 26 })),
        h('h3', null, '没有找到匹配的房间'),
        h('p', null, '试试搜索标题、摘要或房间号；也可以直接粘贴复制来的房间信息（“房间号：…”）。'),
        h('button', { type: 'button', className: 'rlg-btn rlg-btn-sm', onClick: function () { setDiscoverField('query', ''); } }, '清空搜索')
      ) : null,
      discoverFiltered.length ? h('div', { className: 'rlg-share-list' }, discoverFiltered.map(function (room) {
        return h('div', { key: room.id, className: 'rlg-share-card rlg-share-disc-card' },
          h('div', { className: 'rlg-share-card-main' },
            h('div', { className: 'rlg-share-card-title' },
              h('strong', null, room.title || '（无标题）'),
              room.accessMode === 'code' ? h(Badge, null, '口令') : null
            ),
            room.summary ? h('div', { className: 'rlg-share-card-summary' }, room.summary) : null,
            h('div', { className: 'rlg-share-card-meta' },
              (room.publishedAt || room.updatedAt ? String(room.publishedAt || room.updatedAt).slice(0, 16).replace('T', ' ') + ' · ' : '') + '房间 ' + room.id
              + ' · 赞 ' + (Number(room.likeCount) || 0) + ' · 评论 ' + (Number(room.commentCount) || 0)
            )
          ),
          h('div', { className: 'rlg-share-card-actions' },
            h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary rlg-btn-sm', onClick: function () { openDiscoverRoom(room); } }, h(Icon, { name: 'book', size: 13 }), '在插件内阅读')
          )
        );
      })) : null
    );
  }

  return h('div', { className: 'rlg-share' },
    header,
    subTabs,
    s.error ? h(ErrorBanner, { title: '分享台加载失败', message: s.error, onRetry: function () { load(); } }) : null,
    s.subTab !== 'discover' && s.loading && !(s.docs || []).length && !(s.rooms || []).length ? h('div', { className: 'rlg-empty' }, h(Spinner, { large: true })) : null,
    (!s.loading || s.subTab === 'discover') ? (s.subTab === 'write' ? writePane : (s.subTab === 'publish' ? publishPane : discoverPane)) : null,
    publishDialog,
    roomEditDialog
  );
}
