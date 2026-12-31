// Plugin-private AI assistant. It only talks to /reading/api/ai/chat; the
// backend exposes no DSH tools/workspace to this conversation.
var AI_TOOL_LABELS = {
  reading_search: '正在搜索书源…',
  reading_book: '正在查看书籍…',
  reading_shelf: '正在查看书架…',
  reading_annotations: '正在处理批注…',
  reading_theme: '正在调整插件主题…',
  reading_plugin_dev: '正在检查 / 调整插件源码…',
  reading_toolsmith: '正在使用插件内自定义工具…',
  reading_share: '正在管理分享台…',
};

var AI_SUGGESTIONS = [
  '搜索《仙逆》，告诉我有结果的来源和可读性',
  '看看我的书架和阅读进度',
  '总结当前章节里我做的批注',
  '找一本分类“玄幻”的书',
  '把阅读插件的主题改成清新绿色，并告诉我结果',
  '写一篇 300 字的夜读随笔，存到分享台的文档里',
];

function AssistantView(props) {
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
  var stateToolStatus = useState('');
  var toolStatus = stateToolStatus[0];
  var setToolStatus = stateToolStatus[1];
  var stateChecking = useState(false);
  var checking = stateChecking[0];
  var setChecking = stateChecking[1];
  var stateNotice = useState(null);
  var updateNotice = stateNotice[0];
  var setUpdateNotice = stateNotice[1];
  var aliveRef = useRef(false);
  var controllerRef = useRef(null);
  var listRef = useRef(null);
  var inputRef = useRef(null);

  async function loadStatus() {
    setChecking(true);
    try {
      var res = await api('GET', '/ai/status');
      if (aliveRef.current) { setStatus(res); setError(''); }
    } catch (err) {
      if (aliveRef.current) { setStatus({ available: false, message: errorText(err) }); }
    } finally {
      if (aliveRef.current) setChecking(false);
    }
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

  function readAssistantContext() {
    var reader = props.reader;
    if (!reader || !reader.book) return null;
    var book = reader.book;
    var context = {
      book: {
        bookId: book.bookId || '',
        bookRef: book.bookRef || '',
        name: book.name || '',
        author: book.author || '',
        sourceId: book.sourceId || '',
        sourceName: book.sourceName || '',
        sourceType: Number(book.sourceType || 0) || 0,
      },
    };
    if (typeof reader.chapterIndex === 'number') context.chapterIndex = reader.chapterIndex;
    return context;
  }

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
    }
  }

  async function send(overrideText) {
    var text = typeof overrideText === 'string' ? overrideText : input;
    text = String(text || '').trim();
    if (!text || busy) return;
    if (status && status.available === false) {
      setError(status.message || '阅读助手当前不可用');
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
    var controller = new AbortController();
    controllerRef.current = controller;
    var assistantText = '';
    var finished = false;
    try {
      var response = await fetch(API + '/ai/chat', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify({ messages: history, context: readAssistantContext() }),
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
          if (aliveRef.current) {
            var label = AI_TOOL_LABELS[event.name] || ('正在调用 ' + event.name + '…');
            setToolStatus(event.status === 'running' ? label : (event.status === 'error' ? '工具没有成功完成' : '正在整理结果…'));
          }
        } else if (event.type === 'ui') {
          var action = event.action === 'reload' ? 'reload' : 'refresh';
          var message = event.message || (action === 'reload' ? '插件前端已重新构建，点击“刷新页面”加载最新界面。' : '插件已应用新的设置。');
          if (aliveRef.current) {
            setUpdateNotice({ action: action, message: message });
            if (action === 'refresh' && props.onRefreshBoot) {
              try { props.onRefreshBoot(); } catch (err) { /* ignore */ }
            }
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
      if (!finished) {
        if (aliveRef.current) {
          if (!assistantText) updateLastAssistant('这次没有收到完整回复，请稍后重试。');
          setToolStatus('');
        }
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        if (aliveRef.current) {
          if (!assistantText) updateLastAssistant('已停止生成。');
          setToolStatus('');
        }
      } else if (aliveRef.current) {
        var message = errorText(err);
        setError(message);
        if (!assistantText) updateLastAssistant('生成失败：' + message);
        setToolStatus('');
      }
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
      if (aliveRef.current) {
        setBusy(false);
        setToolStatus('');
      }
    }
  }

  function onInputKeyDown(event) {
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

  function applyUpdate() {
    if (updateNotice && updateNotice.action === 'refresh' && props.onRefreshBoot) {
      try { props.onRefreshBoot(); } catch (err) { /* ignore */ }
      return;
    }
    try { window.location.reload(); } catch (err) { /* ignore */ }
  }

  var available = !status || status.available !== false;
  var modelLabel = status && status.model ? (status.model.provider + ' / ' + status.model.model) : '';
  var header = h('div', { className: 'rlg-assistant-head' },
    h('div', { className: 'rlg-assistant-title' },
      h('span', { className: 'rlg-assistant-avatar' }, h(Icon, { name: 'spark', size: 17 })),
      h('div', null,
        h('div', { className: 'rlg-assistant-name' }, '阅读助手'),
        h('div', { className: 'rlg-assistant-desc' }, '仅使用本插件的阅读工具，不读取 DSH 工作区、会话或其他插件工具。')
      )
    ),
    h('div', { className: 'rlg-assistant-head-actions' },
      modelLabel ? h('span', { className: 'rlg-chip', title: '当前使用的 DSH 默认模型' }, modelLabel) : null,
      h('button', { type: 'button', className: 'rlg-rbtn rlg-rbtn-sm', onClick: loadStatus, disabled: checking, title: '重新检查阅读助手状态' }, h(Icon, { name: 'refresh', size: 13 }), checking ? '检查中' : '刷新状态'),
      h('button', { type: 'button', className: 'rlg-rbtn rlg-rbtn-sm', onClick: newChat, title: '开始新的对话' }, h(Icon, { name: 'plus', size: 13 }), '新对话')
    )
  );

  var notice = null;
  if (status && status.available === false) {
    notice = h('div', { className: 'rlg-assistant-notice' },
      h(Icon, { name: 'alert', size: 15 }),
      h('span', null, status.message || '阅读助手当前不可用。')
    );
  }
  var updateBanner = updateNotice ? h('div', { className: 'rlg-assistant-update' },
    h(Icon, { name: 'spark', size: 15 }),
    h('span', { className: 'rlg-assistant-update-text' }, updateNotice.message),
    h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary rlg-btn-sm', onClick: applyUpdate },
      updateNotice.action === 'reload' ? '刷新页面' : '应用设置'),
    h('button', { type: 'button', className: 'rlg-btn rlg-btn-ghost rlg-btn-sm', onClick: function () { setUpdateNotice(null); } }, '知道了')
  ) : null;

  var messageNodes = messages.map(function (m, index) {
    var role = m.role === 'user' ? 'user' : 'assistant';
    var text = m.content || '';
    var emptyBusy = busy && role === 'assistant' && !text && index === messages.length - 1;
    return h('div', { key: 'msg-' + index, className: 'rlg-assistant-msg ' + role },
      role === 'assistant' ? h('div', { className: 'rlg-assistant-msg-avatar' }, h(Icon, { name: emptyBusy ? 'spark' : 'book', size: 14 })) : null,
      h('div', { className: 'rlg-assistant-bubble' },
        emptyBusy ? h('div', { className: 'rlg-assistant-thinking' }, h(Spinner, { size: 14 }), h('span', null, toolStatus || '正在思考…')) : h('div', { className: 'rlg-assistant-text' }, text),
        role === 'assistant' && !emptyBusy && busy && index === messages.length - 1 && toolStatus ? h('div', { className: 'rlg-assistant-toolstate' }, h(Spinner, { size: 12 }), h('span', null, toolStatus)) : null
      )
    );
  });

  var empty = messages.length === 0 ? h('div', { className: 'rlg-assistant-empty' },
    h('div', { className: 'rlg-assistant-empty-icon' }, h(Icon, { name: 'spark', size: 26 })),
    h('div', { className: 'rlg-assistant-empty-title' }, '今天想读点什么？'),
    h('div', { className: 'rlg-assistant-empty-desc' }, '我可以帮你按书源或分类搜书、查看书架和阅读进度、阅读章节、管理批注。'),
    h('div', { className: 'rlg-assistant-suggest' }, AI_SUGGESTIONS.map(function (s) {
      return h('button', { key: s, type: 'button', className: 'rlg-assistant-chip', disabled: busy || !available, onClick: function () { setInput(s); if (inputRef.current) inputRef.current.focus(); } }, s);
    }))
  ) : null;

  var composer = h('div', { className: 'rlg-assistant-compose' },
    error ? h('div', { className: 'rlg-assistant-error' }, h(Icon, { name: 'alert', size: 14 }), h('span', null, error)) : null,
    h('div', { className: 'rlg-assistant-compose-row' },
      h('textarea', {
        ref: inputRef, className: 'rlg-input rlg-assistant-input', rows: 2, placeholder: available ? '问阅读助手…（Ctrl+Enter 发送）' : '阅读助手当前不可用',
        value: input, onChange: function (event) { setInput(event.target.value); }, onKeyDown: onInputKeyDown,
        disabled: busy || !available, maxLength: 6000,
      }),
      busy
        ? h('button', { type: 'button', className: 'rlg-btn rlg-btn-danger rlg-assistant-send', onClick: stop }, h(Icon, { name: 'stop', size: 14 }), '停止')
        : h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary rlg-assistant-send', onClick: function () { send(); }, disabled: !available || !String(input || '').trim() }, h(Icon, { name: 'spark', size: 14 }), '发送')
    ),
    h('div', { className: 'rlg-assistant-hint' }, '助手只拥有插件内的阅读工具；修改书架或批注前会说明操作，操作后可继续追问。')
  );

  return h('div', { className: 'rlg-assistant' },
    header,
    notice,
    updateBanner,
    h('div', { className: 'rlg-assistant-messages', ref: listRef },
      h('div', { className: 'rlg-assistant-messages-inner' }, empty, messageNodes)
    ),
    composer
  );
}
