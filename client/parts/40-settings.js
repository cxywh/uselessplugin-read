var READER_THEME_PREVIEW = {
  paper: { background: '#f4ecd8', color: '#33291f' },
  sepia: { background: '#efe2c6', color: '#3d3021' },
  green: { background: '#dfeadb', color: '#25372a' },
  dark: { background: '#15171b', color: '#cfd3da' },
};

function SettingsView(props) {
  var boot = props.boot;
  var saved = boot.settings || {};
  var desktop = boot.desktop || { available: false, enabled: false };
  var draftState = useState(function () {
    var copy = Object.assign({}, saved);
    copy.browserBridge = Object.assign({}, saved.browserBridge || {});
    copy.share = Object.assign({}, saved.share || {});
    copy.share.remote = Object.assign({ enabled: false, baseUrl: '', token: '' }, saved.share && saved.share.remote ? saved.share.remote : {});
    return copy;
  });
  var draft = draftState[0];
  var setDraft = draftState[1];
  var savingState = useState(false);
  var saving = savingState[0];
  var setSaving = savingState[1];
  var errorState = useState('');
  var error = errorState[0];
  var setError = errorState[1];
  var inviteState = useState('');
  var invite = inviteState[0];
  var setInvite = inviteState[1];
  var enrollingState = useState(false);
  var enrolling = enrollingState[0];
  var setEnrolling = enrollingState[1];

  function setField(key, value) {
    setDraft(function (prev) {
      var next = Object.assign({}, prev);
      next[key] = value;
      next.browserBridge = Object.assign({}, prev.browserBridge || {});
      return next;
    });
    setError('');
  }

  function setBrowserEnabled(value) {
    setDraft(function (prev) {
      var next = Object.assign({}, prev);
      next.browserBridge = Object.assign({}, prev.browserBridge || {}, { enabled: value });
      return next;
    });
    setError('');
  }

  function setShareField(key, value) {
    setDraft(function (prev) {
      var next = Object.assign({}, prev);
      next.share = Object.assign({}, prev.share || {}, {});
      next.share[key] = value;
      return next;
    });
    setError('');
  }

  function setShareRemoteField(key, value) {
    setDraft(function (prev) {
      var next = Object.assign({}, prev);
      next.share = Object.assign({}, prev.share || {}, {});
      next.share.remote = Object.assign({ enabled: false, baseUrl: '', token: '' }, prev.share && prev.share.remote ? prev.share.remote : {});
      next.share.remote[key] = value;
      return next;
    });
    setError('');
  }

  function resetDraft() {
    var copy = Object.assign({}, saved);
    copy.browserBridge = Object.assign({}, saved.browserBridge || {});
    copy.share = Object.assign({}, saved.share || {});
    copy.share.remote = Object.assign({ enabled: false, baseUrl: '', token: '' }, saved.share && saved.share.remote ? saved.share.remote : {});
    setDraft(copy);
    setError('');
  }

  async function save() {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      var patch = {};
      var numericKeys = ['fontPx', 'lineHeight', 'searchTimeoutMs', 'requestTimeoutMs', 'maxConcurrentRequests', 'contentCacheMaxEntries'];
      numericKeys.forEach(function (k) { if (Number(draft[k]) !== Number(saved[k])) patch[k] = Number(draft[k]); });
      if (draft.theme !== saved.theme) patch.theme = draft.theme;
      if (Boolean(draft.allowPrivateHosts) !== Boolean(saved.allowPrivateHosts)) patch.allowPrivateHosts = Boolean(draft.allowPrivateHosts);
      if (desktop.available) {
        var wantBridge = Boolean(draft.browserBridge && draft.browserBridge.enabled);
        var hadBridge = Boolean(saved.browserBridge && saved.browserBridge.enabled);
        if (wantBridge !== hadBridge) patch.browserBridge = { enabled: wantBridge };
      }
      var wantShareEnabled = Boolean(draft.share && draft.share.enabled);
      var hadShareEnabled = Boolean(saved.share && saved.share.enabled);
      var wantSharePort = Number(draft.share && draft.share.port !== undefined && draft.share.port !== null && draft.share.port !== '' ? draft.share.port : 0) || 0;
      var hadSharePort = Number(saved.share && saved.share.port) || 0;
      if (wantShareEnabled !== hadShareEnabled || wantSharePort !== hadSharePort) {
        patch.share = patch.share || {};
        patch.share.enabled = wantShareEnabled;
        patch.share.port = wantSharePort;
      }
      var wantRemote = draft.share && draft.share.remote ? draft.share.remote : {};
      var hadRemote = saved.share && saved.share.remote ? saved.share.remote : {};
      var nextRemote = {
        enabled: Boolean(wantRemote.enabled),
        baseUrl: String(wantRemote.baseUrl || '').trim(),
        token: String(wantRemote.token || '').trim(),
      };
      var prevRemote = {
        enabled: Boolean(hadRemote.enabled),
        baseUrl: String(hadRemote.baseUrl || '').trim(),
        token: String(hadRemote.token || '').trim(),
      };
      if (nextRemote.enabled !== prevRemote.enabled || nextRemote.baseUrl !== prevRemote.baseUrl || nextRemote.token !== prevRemote.token) {
        patch.share = patch.share || {};
        patch.share.remote = nextRemote;
      }
      if (!Object.keys(patch).length) {
        props.notify('没有需要保存的更改。', 'info');
        setSaving(false);
        return;
      }
      var data = await api('PATCH', '/settings', patch);
      props.onBootstrap(data.bootstrap);
      var copy = Object.assign({}, data.settings);
      copy.browserBridge = Object.assign({}, data.settings.browserBridge || {});
      copy.share = Object.assign({}, data.settings.share || {});
      copy.share.remote = Object.assign({ enabled: false, baseUrl: '', token: '' }, data.settings.share && data.settings.share.remote ? data.settings.share.remote : {});
      setDraft(copy);
      props.notify('设置已保存。', 'success');
    } catch (err) {
      setError(errorText(err));
      props.notify('保存设置失败：' + errorText(err), 'error');
    }
    setSaving(false);
  }

  async function enrollRelay() {
    if (enrolling) return;
    if (relayBound) {
      setError('本插件已绑定中继账号，不能重复注册。');
      return;
    }
    setEnrolling(true);
    setError('');
    try {
      var wantBase = String((draft.share && draft.share.remote && draft.share.remote.baseUrl) || '').trim();
      if (!wantBase) throw new Error('请先填写中继地址');
      var data = await api('POST', '/share/remote/register', { baseUrl: String(wantBase).trim(), invite: invite });
      var copy = Object.assign({}, data.settings || {});
      copy.browserBridge = Object.assign({}, copy.browserBridge || {});
      copy.share = Object.assign({}, copy.share || {});
      copy.share.remote = Object.assign({ enabled: false, baseUrl: '', token: '' }, copy.share && copy.share.remote ? copy.share.remote : {});
      setDraft(copy);
      if (data.bootstrap) props.onBootstrap(data.bootstrap);
      setInvite('');
      var accountId = data.result && data.result.accountId ? data.result.accountId : '';
      props.notify('已接入中继' + (accountId ? '（账号 ' + accountId + '）' : '') + '，已启用推送并保存到本机。', 'success');
    } catch (err) {
      setError(errorText(err));
      props.notify('接入中继失败：' + errorText(err), 'error');
    }
    setEnrolling(false);
  }

  var bridgeOn = Boolean(draft.browserBridge && draft.browserBridge.enabled);
  var preview = READER_THEME_PREVIEW[draft.theme] || READER_THEME_PREVIEW.paper;
  var savedRemote = (saved.share && saved.share.remote) || {};
  var draftRemote = (draft.share && draft.share.remote) || {};
  var relayBoundAccount = String(draftRemote.accountId || savedRemote.accountId || '');
  var relayBound = Boolean(relayBoundAccount || draftRemote.accountBoundAt || savedRemote.accountBoundAt || savedRemote.token);

  function numberControl(key, min, max, step) {
    return h('input', {
      className: 'rlg-input', type: 'number', style: { width: '120px', flex: 'none' }, min: min, max: max, step: step || 1,
      value: draft[key], 'aria-label': key,
      onChange: function (ev) { setField(key, ev.target.value === '' ? '' : Number(ev.target.value)); },
    });
  }

  function switchControl(checked, disabled, onChange, label) {
    return h('label', { className: 'rlg-switch', title: disabled ? (label || '不可用') : undefined },
      h('input', { type: 'checkbox', checked: Boolean(checked), disabled: Boolean(disabled), 'aria-label': label || '', onChange: function (ev) { onChange(ev.target.checked); } }),
      h('span', { className: 'rlg-switch-track' })
    );
  }

  return h('div', { className: 'rlg-view' },
    h('div', { className: 'rlg-view-head' },
      h('div', null,
        h('h2', { className: 'rlg-view-title' }, '设置'),
        h('div', { className: 'rlg-view-sub' }, '阅读偏好、搜索与网络策略，以及桌面内嵌浏览器桥。设置保存在本机 DSH 数据目录。')
      )
    ),
    h('div', { className: 'rlg-settings' },
      h('div', { className: 'rlg-setting-section' },
        h('div', { className: 'rlg-setting-section-head' },
          h('div', null,
            h('div', { className: 'rlg-setting-section-title' }, '阅读偏好'),
            h('div', { className: 'rlg-setting-section-sub' }, '阅读器的默认主题、字号与行距；打开阅读器时也会应用这些默认值。')
          )
        ),
        h('div', { className: 'rlg-setting-section-body' },
          h('div', { className: 'rlg-setting-row' },
            h('div', { className: 'rlg-setting-label' }, h('b', null, '阅读主题'), h('span', null, '纸白、羊皮纸、护眼绿或夜间，在阅读器工具栏也能临时切换。')),
            h('div', { className: 'rlg-setting-control' },
              h('select', { className: 'rlg-select', value: draft.theme, 'aria-label': '阅读主题', onChange: function (ev) { setField('theme', ev.target.value); } },
                h('option', { value: 'paper' }, '纸白'),
                h('option', { value: 'sepia' }, '羊皮纸'),
                h('option', { value: 'green' }, '护眼绿'),
                h('option', { value: 'dark' }, '夜间')
              )
            )
          ),
          h('div', { className: 'rlg-setting-row' },
            h('div', { className: 'rlg-setting-label' }, h('b', null, '字号'), h('span', null, '正文默认字号（14–34 px）。')),
            h('div', { className: 'rlg-setting-control' },
              h('input', { className: 'rlg-range', type: 'range', min: 14, max: 34, step: 1, value: draft.fontPx, 'aria-label': '正文字号', onChange: function (ev) { setField('fontPx', Number(ev.target.value)); } }),
              h('span', { style: { minWidth: '42px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' } }, draft.fontPx + ' px')
            )
          ),
          h('div', { className: 'rlg-setting-row' },
            h('div', { className: 'rlg-setting-label' }, h('b', null, '行距'), h('span', null, '正文行高倍数（1.4–2.6）。')),
            h('div', { className: 'rlg-setting-control' },
              h('input', { className: 'rlg-range', type: 'range', min: 1.4, max: 2.6, step: 0.05, value: draft.lineHeight, 'aria-label': '正文行距', onChange: function (ev) { setField('lineHeight', Number(ev.target.value)); } }),
              h('span', { style: { minWidth: '42px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' } }, Number(draft.lineHeight).toFixed(2))
            )
          ),
          h('div', { className: 'rlg-note', style: { background: preview.background, color: preview.color, fontFamily: '"Noto Serif SC", "Songti SC", "SimSun", Georgia, serif', fontSize: (Number(draft.fontPx) || 19) + 'px', lineHeight: Number(draft.lineHeight) || 1.9, padding: '14px 16px', borderColor: 'transparent' } },
            h('div', { style: { fontSize: '0.78em', opacity: 0.72, marginBottom: '0.5em' } }, '预览 · 第一章'),
            '夜色落在书页上，故事从一行安静的文字开始。这里展示当前主题、字号与行距在阅读器中的效果。'
          )
        )
      ),
      h('div', { className: 'rlg-setting-section' },
        h('div', { className: 'rlg-setting-section-head' },
          h('div', null,
            h('div', { className: 'rlg-setting-section-title' }, '搜索与网络'),
            h('div', { className: 'rlg-setting-section-sub' }, '控制请求超时、并发与缓存；默认收紧对本机/局域网地址的访问。自动搜索始终按优先级调用全部已启用且可搜索的书源（含未信任脚本源，但未信任脚本源只返回搜索结果，阅读前需先信任）。')
          )
        ),
        h('div', { className: 'rlg-setting-section-body' },
          h('div', { className: 'rlg-setting-row' },
            h('div', { className: 'rlg-setting-label' }, h('b', null, '单书源搜索超时（毫秒）'), h('span', null, '单个书源超过此时间视为超时，其他书源的结果仍会返回（3000–60000）。')),
            h('div', { className: 'rlg-setting-control' }, numberControl('searchTimeoutMs', 3000, 60000, 1000))
          ),
          h('div', { className: 'rlg-setting-row' },
            h('div', { className: 'rlg-setting-label' }, h('b', null, '普通请求超时（毫秒）'), h('span', null, '详情、目录、正文与图片等请求的超时时间（1000–60000）。')),
            h('div', { className: 'rlg-setting-control' }, numberControl('requestTimeoutMs', 1000, 60000, 1000))
          ),
          h('div', { className: 'rlg-setting-row' },
            h('div', { className: 'rlg-setting-label' }, h('b', null, '最大并发请求数'), h('span', null, '限制同时进行的网络请求数量（1–32）。')),
            h('div', { className: 'rlg-setting-control' }, numberControl('maxConcurrentRequests', 1, 32, 1))
          ),
          h('div', { className: 'rlg-setting-row' },
            h('div', { className: 'rlg-setting-label' }, h('b', null, '正文缓存条目上限'), h('span', null, '最多缓存多少章的正文，超出后淘汰较旧的条目（20–2000）。')),
            h('div', { className: 'rlg-setting-control' }, numberControl('contentCacheMaxEntries', 20, 2000, 10))
          ),
          h('div', { className: 'rlg-setting-row' },
            h('div', { className: 'rlg-setting-label' }, h('b', null, '允许访问本机 / 局域网地址'), h('span', null, '默认关闭。开启后书源可以请求 127.0.0.1、10.x、192.168.x 等私有地址。')),
            h('div', { className: 'rlg-setting-control' }, switchControl(draft.allowPrivateHosts, false, function (v) { setField('allowPrivateHosts', v); }, '允许访问本机或局域网地址'))
          ),
          draft.allowPrivateHosts ? h('div', { className: 'rlg-banner rlg-banner-warn' },
            h('span', { className: 'rlg-banner-icon' }, h(Icon, { name: 'alert', size: 15 })),
            h('div', null, h('strong', null, '安全提示：'), '开启后，导入的书源可能访问你的本机服务或局域网设备。请只在你信任所导入书源、且明确需要本地调试/自建服务时开启；不需要时请保持关闭。')
          ) : null
        )
      ),
      h('div', { className: 'rlg-setting-section' },
        h('div', { className: 'rlg-setting-section-head' },
          h('div', null,
            h('div', { className: 'rlg-setting-section-title' }, '桌面内嵌浏览器桥'),
            h('div', { className: 'rlg-setting-section-sub' }, '让依赖 WebView 的书源在 DSH Desktop 的内嵌浏览器中打开页面、读取渲染后的 DOM，并复用书源级持久登录会话。')
          ),
          desktop.available
            ? h('span', { className: 'rlg-badge rlg-badge-green' }, '桌面桥可用')
            : h('span', { className: 'rlg-badge rlg-badge-gray' }, '当前不可用')
        ),
        h('div', { className: 'rlg-setting-section-body' },
          h('div', { className: 'rlg-desktop-status' },
            h('div', { className: 'rlg-row' },
              h(Icon, { name: 'desktop', size: 15 }),
              h('strong', null, desktop.available ? 'DSH Desktop 内嵌浏览器桥' : '未检测到桌面内嵌浏览器桥'),
              desktop.available ? h('span', { className: 'rlg-badge rlg-badge-gray' }, String(desktop.platform || 'desktop') + (desktop.version ? ' · ' + desktop.version : '')) : null
            ),
            h('div', { className: 'rlg-field-hint' }, desktop.available
              ? '浏览器桥通过 DSH Desktop 的受管内嵌浏览器（Electron WebContentsView）工作，窗口由桌面端持有，客户端不直接创建 WebView；页面运行在书源专用的持久分区中。'
              : (desktop.message || '当前是 Web 版 DSH 或桌面壳未安装阅读插件桥。声明式书源与受信任的同步/异步脚本仍可使用；依赖 WebView/浏览器的书源无法运行。请使用 DSH Desktop，并按插件说明安装桌面桥。'))
          ),
          h('div', { className: 'rlg-setting-row' },
            h('div', { className: 'rlg-setting-label' }, h('b', null, '启用桌面浏览器桥'), h('span', null, desktop.available ? '保存后生效。启用后，标记为依赖 WebView 或已信任脚本调用浏览器 API 的书源可以使用桌面内嵌浏览器。' : '桌面桥不可用时无法启用此开关；请先在 DSH Desktop 中安装并重载桥接组件。')),
            h('div', { className: 'rlg-setting-control' },
              switchControl(bridgeOn, !desktop.available, function (v) { setBrowserEnabled(v); }, '启用桌面浏览器桥'),
              h('span', { className: 'rlg-badge ' + (desktop.available && bridgeOn ? 'rlg-badge-green' : 'rlg-badge-gray') }, desktop.available && bridgeOn ? '已开启' : '未开启')
            )
          ),
          h('div', { className: 'rlg-note' },
            '隐私与登录：书源会话保存在以书源 ID 命名的持久分区中，登录状态会保留到你在“书源管理 → 清除会话”中清除。自动登录脚本、验证码与支付不会被处理；需要登录、已购校验或验证码的页面请在内嵌浏览器中手动完成后再让 DSH 继续读取。'
          )
        )
      ),
      h('div', { className: 'rlg-setting-section' },
        h('div', { className: 'rlg-setting-section-head' },
          h('div', null,
            h('div', { className: 'rlg-setting-section-title' }, '分享台服务'),
            h('div', { className: 'rlg-setting-section-sub' }, '本地只读分享端点 + 可选的 VPS 中继：把已发布房间的快照推送到中继，DSH 插件用户可在「分享台 → 广场」内阅读，无需本机在线；浏览器无法打开房间。')
          )
        ),
        h('div', { className: 'rlg-setting-section-body' },
          h('div', { className: 'rlg-setting-row' },
            h('div', { className: 'rlg-setting-label' }, h('b', null, '启用分享服务'), h('span', null, '关闭后停止监听并立即下线所有已发布房间（草稿保留，重新开启后可再发布）。')),
            h('div', { className: 'rlg-setting-control' },
              switchControl(Boolean(draft.share && draft.share.enabled), false, function (v) { setShareField('enabled', v); }, '启用分享服务'),
              h('span', { className: 'rlg-badge ' + (draft.share && draft.share.enabled ? 'rlg-badge-green' : 'rlg-badge-gray') }, draft.share && draft.share.enabled ? '已开启' : '已关闭')
            )
          ),
          h('div', { className: 'rlg-setting-row' },
            h('div', { className: 'rlg-setting-label' }, h('b', null, '固定端口（0 = 随机）'), h('span', null, '需要固定端口做隧道转发时填写，例如 18081；改端口保存后会自动重启分享服务。')),
            h('div', { className: 'rlg-setting-control' },
              h('input', {
                className: 'rlg-input', type: 'number', min: 0, max: 65535, step: 1, style: { width: '120px', flex: 'none' },
                value: draft.share && draft.share.port !== undefined && draft.share.port !== null ? draft.share.port : 0,
                'aria-label': '分享服务端口',
                onChange: function (ev) { setShareField('port', ev.target.value === '' ? '' : Number(ev.target.value)); }
              })
            )
          ),
          h('div', { className: 'rlg-setting-row' },
            h('div', { className: 'rlg-setting-label' },
              h('b', null, relayBound ? '中继账号绑定' : '注册中继账号'),
              h('span', null, relayBound
                ? '本插件已绑定中继账号' + (relayBoundAccount ? '（' + relayBoundAccount + '）' : '') + '，每个插件只能注册一个账号，不能重复注册。如需更换，请手动填写对应令牌或联系中继管理员。'
                : '在当前填写的中继地址注册唯一的发布账号并生成个人发布令牌；每个插件只能注册一个账号，提交后无法重复注册。需中继已开放注册（或填写邀请码）。')
            ),
            h('div', { className: 'rlg-setting-control' },
              relayBound
                ? h('span', { className: 'rlg-badge rlg-badge-green' }, relayBoundAccount ? '已绑定 ' + relayBoundAccount : '已绑定账号')
                : h('input', {
                  className: 'rlg-input', type: 'text', autoComplete: 'off', spellCheck: false, placeholder: '邀请码（如需要）', style: { width: '150px', flex: 'none' },
                  value: invite, 'aria-label': '中继邀请码',
                  onChange: function (ev) { setInvite(ev.target.value); }
                }),
              relayBound ? null : h('button', { type: 'button', className: 'rlg-btn', disabled: enrolling, onClick: enrollRelay }, enrolling ? '接入中…' : '注册账号')
            )
          ),
          h('div', { className: 'rlg-setting-row' },
            h('div', { className: 'rlg-setting-label' }, h('b', null, '启用 VPS 中继'), h('span', null, '把「已发布」房间快照推送到中继；其他 DSH 插件用户可在「分享台 → 广场」内阅读，本机离线时也能读，浏览器无法打开房间。草稿、书源、书架和 Cookie 不会上传。')),
            h('div', { className: 'rlg-setting-control' },
              switchControl(Boolean(draft.share && draft.share.remote && draft.share.remote.enabled), false, function (v) { setShareRemoteField('enabled', v); }, '启用 VPS 中继'),
              h('span', { className: 'rlg-badge ' + (draft.share && draft.share.remote && draft.share.remote.enabled ? 'rlg-badge-green' : 'rlg-badge-gray') }, draft.share && draft.share.remote && draft.share.remote.enabled ? '已开启' : '已关闭')
            )
          ),
          h('div', { className: 'rlg-setting-row' },
            h('div', { className: 'rlg-setting-label' }, h('b', null, '中继地址'), h('span', null, '默认使用公共中继，也可改为自建地址（不带结尾斜杠）。')),
            h('div', { className: 'rlg-setting-control' },
              h('input', {
                className: 'rlg-input', type: 'url', spellCheck: false, placeholder: 'https://share.cxywh.cn', style: { width: '280px', flex: 'none' },
                value: (draft.share && draft.share.remote && draft.share.remote.baseUrl) || '',
                'aria-label': 'VPS 中继地址',
                onChange: function (ev) { setShareRemoteField('baseUrl', ev.target.value); }
              })
            )
          ),
          h('div', { className: 'rlg-setting-row' },
            h('div', { className: 'rlg-setting-label' }, h('b', null, '中继令牌'), h('span', null, '注册后会自动生成并长期保存在本机，请勿清除；每个插件只对应一个中继账号。也可填写中继服务器的 /etc/reading-relay/config.json 里的 token。保存设置后会自动推送一次现有快照。')),
            h('div', { className: 'rlg-setting-control' },
              h('input', {
                className: 'rlg-input', type: 'password', autoComplete: 'off', spellCheck: false, placeholder: 'VPS 中继令牌', style: { width: '280px', flex: 'none' },
                value: (draft.share && draft.share.remote && draft.share.remote.token) || '',
                'aria-label': 'VPS 中继令牌',
                onChange: function (ev) { setShareRemoteField('token', ev.target.value); }
              })
            )
          ),
          h('div', { className: 'rlg-note' },
            '安全边界：分享服务与 VPS 中继都只暴露已发布房间快照，且仅限插件内读取（需要插件请求头与读者/账号令牌，浏览器打开只会看到静态提示），绝不访问书源、书架或 Cookie；设置访问码的房间需在插件内输入口令，中继只保存口令的 SHA-256 哈希。发布、下线、删除和修改房间信息都会自动同步到中继（若中继暂时不可用，页面顶部会显示失败原因，可在「发布」页点「同步到 VPS」重试）。'
          )
        )
      ),
      h('div', { className: 'rlg-note rlg-credit-note' },
        '本插件参考',
        h('a', { href: 'https://github.com/rimvoid/legado', target: '_blank', rel: 'noopener noreferrer' }, 'https://github.com/rimvoid/legado'),
        '，仅供娱乐。更好的体验请前往',
        h('a', { href: 'https://github.com/rimvoid/legado', target: '_blank', rel: 'noopener noreferrer' }, 'https://github.com/rimvoid/legado'),
        '下载或者前往开源网站搜索更多关于legado的项目。'
      ),
      error ? h(ErrorBanner, { message: error, onDismiss: function () { setError(''); } }) : null,
      h('div', { className: 'rlg-savebar' },
        h('span', { className: 'rlg-field-hint', style: { marginRight: 'auto' } }, '保存只影响之后发起的请求与阅读器设置；已加入书架的书籍不会因停用书源而被删除。'),
        h('button', { type: 'button', className: 'rlg-btn', disabled: saving, onClick: resetDraft }, '重置未保存更改'),
        h('button', { type: 'button', className: 'rlg-btn rlg-btn-primary', disabled: saving, onClick: save }, saving ? h(Spinner) : h(Icon, { name: 'check', size: 14 }), saving ? '保存中…' : '保存设置')
      )
    )
  );
}
