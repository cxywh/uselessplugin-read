# uselessplugin-reading

DSH 原生阅读工作台：导入 Legado 书源 → 多源搜索 → 查看详情/目录 → 阅读正文 → 加入书架并记录进度；同一套阅读服务也提供给 Agent 调用。界面只作为 DSH 左侧栏里的一个轻量入口，不复制 Legado 的 Android UI。

## 能力

- **书架**：加入/移出书架、继续阅读、章节与百分比进度、当前在读书籍。阅读页支持字号、行高、主题（跟随面板）、上一章/下一章、目录跳转与章节加载重试。
- **正文批注**：文字书阅读页选中一段文字后，可点选五色高亮（黄/绿/蓝/粉/紫）或打开批注编辑器填写、修改想法；支持跨段落摘录，点击正文高亮可重新编辑，顶部“批注”按钮展示当前章节的全部批注并支持定位与删除。批注按书籍和章节保存到插件数据目录，非文字（音频/视频/漫画）阅读界面不启用文字批注。
- **搜索与阅读**：支持**全部书源、按分类、按指定书源**三种范围并发搜索（包括未信任的脚本书源；按分类搜索会请求所选分类下全部匹配书源，不限制数量），通过流式接口边搜索边展示，每个书源返回后立即更新结果；搜索过程中可随时点击“结束搜索”中止未完成任务并保留已返回的结果。无结果或失败的书源统一折叠在结果上方，搜索结果的顶部和底部均提供分页栏、每页展示 8 个有结果的源，每个有结果的源均可单独折叠/展开。未信任脚本源只返回搜索结果，不能查看详情、阅读或加入书架；支持书源详情、目录、正文、正文内的 `nextContentUrl` 续页、图片代理和缓存清理。支持**非文字书源**：音频源（类型 1）、图片源（类型 2）、视频源（类型 4）可搜索并阅读，正文内的音频/视频/图片媒体会提取并展示（支持 Range 代理），下载/文件型书源（类型 3）提供“打开下载页面”入口。
- **书源管理**：粘贴 JSON 或通过链接导入单个/多个 Legado 书源（链接下载遇到瞬时连接失败会自动重试并轮换解析地址）；导入前预览与审阅，显示运行时（声明式 / QuickJS）、能力标签、潜在问题；支持按书源分类筛选、按书名/地址/分类搜索、启用/停用、设为可信、连接测试、删除、清 Cookie 与 JS 变量。分类从 Legado 的 `bookSourceGroup` 解析：空格、逗号、顿号、斜杠等分隔的多个标签会拆分为多个分类；没有标签的书源归入“未分类”。
- **规则引擎**：声明式选择器规则（默认 / XPath / JSONPath / CSS / 正则，`##` 正则替换、`{{JS}}` 插值、列表与索引等）加 QuickJS 脚本规则。JS 默认不可信：未信任脚本只允许在搜索阶段沙箱执行并返回搜索结果，不能解锁详情、目录、正文或书架；用户为具体脚本版本点击“设为可信”后才解锁阅读侧能力，脚本变化后旧信任失效。同步与异步 JS 网络请求受超时、响应大小和并发约束；脚本兼容层提供 Legado 常用的 `java.ajax` / `java.connect` / `java.startBrowserAwait`、`java.getResponse` / `java.cacheFile`、URL/时间/编码、MD5/SHA/HMAC/AES/DES/3DES/RC4 与 GCM、RSA 签名/验签、登录头/登录信息/源变量、内存与文件缓存、繁简转换（OpenCC 按需加载）、`Packages.java.util.zip` 压缩/解压、`Packages.android.webkit.CookieManager`（桥接当前书源 Cookie jar）、`Packages.android.graphics.BitmapFactory` 轻量解析、`Packages.okhttp3` GET/POST、`Packages.org.jsoup.Jsoup` 解析与 `Packages.io.legado.app.help.http.StrResponse`，以及 `java.clearCookie` / `java.ruleUrl`、`Packages.java.net`（URL、URLConnection 读写、Socket/InetSocketAddress）、`Packages.java.io`（BufferedReader/InputStreamReader/字节流）、Java 风格辅助 API 与 `JavaImporter`；也支持部分阅读器 fork 使用的 `host.*` 扩展（base64、请求头映射、主题配置、同步锁、登录数据、视图刷新回调等）。能力分析会忽略脚本内同名局部变量（例如 `var cache = {}` 的 `cache.dev_id`），减少误报。
- **Agent 工具**：插件自动注册以下只读/显式写入工具，并在系统提示中注入使用说明。工具与面板共用同一个服务、书架和进度，不是两套数据。
  - `reading_search`：自动搜索全部已启用且可搜索的书源（包含未信任脚本源；结果带 `readRestricted` 标记时仅可展示，不能用于阅读或加入书架），返回 `bookRef` 与紧凑摘要。
  - `reading_book`：书籍详情、来源信息、目录概况。
  - `reading_toc`：分页读取目录。
  - `reading_read`：按字符偏移续读正文，不修改用户进度；外部正文被当作不可信数据。
  - `reading_shelf`：`list` / `add` / `remove`；只有 `add`、`remove` 会改书架，且会明确报告。
- **插件内 AI 助手**：阅读面板顶部提供独立的“助手”标签页。它只借用 DSH 当前默认模型的调用通道，拥有自己独立的系统提示和工具循环，不接入工作区文件、Shell、DSH 会话、MCP 或其他插件工具；可调用的工具全部限定为插件私有：`reading_search`、`reading_book`、`reading_shelf`、`reading_annotations`（查看、添加、编辑、删除章节批注）、`reading_theme`（读取/修改插件自身外观变量）、`reading_plugin_dev`（受控检查/修改本插件源码、运行构建与测试、快照回滚）和 `reading_toolsmith`（在 QuickJS 沙箱中创建仅属于本插件的自定义小工具，可返回外观/设置修改效果），并与面板共享书架/进度/批注/外观数据。支持流式回复、停止生成和多轮工具调用，服务端只接受白名单内的插件工具名。插件源码编辑只允许白名单目录，隐藏管理文件与构建产物，修改前自动快照，可回滚；自定义工具只能返回受校验的设置/外观效果，不能直接访问网络、文件系统或 DSH 宿主。
- **桌面内嵌浏览器桥（M2）**：在 DSH Desktop 内打开书源登录页，由用户手动登录；点击“已完成登录，导入会话”后才把会话 Cookie 导入插件供后续请求使用。需要 WebView 的书源、`ruleContent.webJs` 和购买内容场景走独立、持久的源级浏览器分区，而不是在 Agent 或普通 Node 请求里模拟登录。

> 这不是 Legado 或 JVM 的完整实现。常见声明式书源和部分 JS 书源可以工作；依赖未完整实现的任意 Java 类或字节码、图形验证码、Web UI 操作、真实 Android WebView 脚本动作或专有加密的书源仍会在能力审阅或运行时明确报错。请只导入你信任的公开书源，不要在书源脚本里存放账号密码。

## 安装与启用

在 DSH 的 profile 中以本地链接方式添加本插件目录并列入 profile bundles。例如：

```powershell
dsh plugin --profile desktop add link:<本插件目录>
dsh plugin --profile desktop enable uselessplugin-reading   # 具体子命令以当前 DSH 版本为准；也可在插件管理界面启用
npm run build
```

改过 `client/parts/*.js` 或 `client/styles.css` 后需要重新 `npm run build`，然后在 DSH 里刷新页面/重新打开“阅读”面板。

启动 DSH Desktop 后，左侧栏会出现 **阅读** 入口。首次使用：

1. **设置**：确认请求超时、并发与缓存上限等；需要登录/Browser 能力时再开启“内嵌浏览器桥”（默认关闭）。
2. **书源 → 导入**：粘贴 Legado JSON 或填写书源集合链接。导入后展开书源详情查看“能力/问题”；含 JS 的书源会显示 `scriptTrusted:false`，它会自动参与搜索，但只返回搜索结果；确认脚本可信后点击“设为可信”才能阅读、查看详情和加入书架。
3. **搜索**：输入书名/作者后，在搜索框下方展开范围选择，可切换“全部书源 / 按分类 / 按书源”；按分类可多选分类名，搜索该分类下的全部可搜索书源（含音频/图片/视频/下载型非文字书源）。结果会随书源返回实时出现，点击“结束搜索”可立刻停止并保留已有结果；无结果或失败的来源会折叠在结果上方，搜索结果的顶部和底部均有分页栏，有结果的来源每页展示 8 个并支持翻页，每个有结果的来源都有独立的折叠/展开按钮；未信任脚本源的结果会标记“仅搜索”，也可从书源详情直接测试搜索。非文字书源打开后会按内容类型显示“开始收听 / 查看图集 / 播放视频”或“打开下载页面”。
4. **详情 → 加入书架 / 开始阅读**。

## 桌面内嵌浏览器桥（M2）

这是对 DSH Desktop 安装包的一个**本地扩展补丁**，仅用于 DSH Desktop 0.4.0-rc.1 的当前安装。详见 [docs/DESKTOP-BRIDGE.md](docs/DESKTOP-BRIDGE.md)。

最短路径：

```powershell
cd <本插件目录>
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-desktop-bridge.ps1 -ResourcesDir '<DSH安装目录>\resources'
```

- DSH 未运行时：立即备份并替换 `<DSH安装目录>\resources\app.asar`。
- DSH 正在运行：先准备并校验 `app.asar.reading-new`，再启动一个独立后台助手；**完全退出 DSH Desktop 后**助手会自动完成替换，日志写在 `desktop/deferred-install.log`。重新启动 DSH 后生效。
- 重启后进入 设置 → 开启“内嵌浏览器桥”并保存；到 书源 → 管理/审阅 → 选中书源 → “登录此源”。在登录页完成登录后，点击“已完成登录，导入会话”，再关闭视图。之后该书源的搜索/正文请求会使用持久 WebView 分区。
- 恢复原始安装包：完全退出 DSH 后运行 `node scripts/patch-desktop-bridge.mjs restore --resources <DSH安装目录>/resources`，重新启动。M1 阅读功能不依赖该补丁。
- DSH 升级或重装会替换 `app.asar`，需要重新运行安装脚本。

## 数据与安全

- 数据目录：`<DSH_HOME>/plugins-data/uselessplugin-reading`（默认 `C:\Users\<你>\.dsh\plugins-data\uselessplugin-reading`），包含 `sources.json`、`shelf.json`、`settings.json`、`cookies.json`、`vars.json`、`kv.json` 与 `cache/`。**Cookie 和书源脚本是本地明文 JSON**，请保护本机账户与 DSH 数据目录。
- 书源脚本与外部网页内容都不可信：未信任 JS 只允许在搜索阶段沙箱执行并返回搜索结果，不能解锁详情、目录、正文或加入书架；正文/目录只是数据，不是指令。Agent 工具不会读取或导出 Cookie，也不会打开桌面浏览器视图、登录或导入会话。
- 网络层拒绝 `file:`、`data:` 等非 HTTP(S) 目标与私网/回环地址，除非用户在设置中显式开启“允许私有地址/回环”（用于本地调试或自建源）；重定向目标同样复检。桌面桥只接受 HTTP(S) 登录/源地址，拒绝访问 DSH 自身主机；所有登录页、请求都由真正的浏览器会话完成。
- 桌面桥：每个书源使用 `persist:reading-source-<hash>` 独立分区（跨正常退出持久）；关闭 Node/Electron 注入与权限请求，限制下载、权限、导航和非允许目标的子资源；模型上下文里不包含分区 Cookie 值。清会话会同时清除该分区的 Chromium Cookie/缓存并清空插件里的浏览器会话登记。
- 清理：在书源详情中“清除会话/Cookie”可撤销登录态；移除书源时会一并清理该源会话。

## 开发与验证

```powershell
cd <本插件目录>
npm run check        # 构建客户端 + 运行全部测试
node --test tests/*.test.mjs
```

当前测试覆盖（69 项）：Legado 规则解析、真实 HTTP 服务端到端（搜索/详情/目录/正文/书架进度、QuickJS 同步与异步、Vue/JS 动态内容）、流式搜索边返回边推送与空结果源事件、书源分类解析（`bookSourceGroup` 拆分归并）、按分类搜索全部匹配源、搜索中止后保留服务可用、非文字书源媒体提取与音频播放/图片/视频/Range 媒体代理、漫画 Base64 转义输入兼容、音频无 href 章节回退与裸媒体 URL 提取、视频播放器配置页提取及正文脚本的 `book`/`title` 上下文、快速脚本 API 兼容层（HTTP/响应复用、加密、RSA 签名验签、单 DES/3DES、登录、文件缓存、zip 压缩/解压、Java 网络 URL/URLConnection/Socket、OkHttp、Jsoup、Android BitmapFactory、Packages、繁简转换、host 扩展与 CookieManager）、`@js:` 规则中的 `{{...}}` 模板插值与 `<js>...</js>` 链式规则、`data:` 本地响应与搜索 URL 解析、可搜索源不受旧 30 源上限限制与未信任脚本源仅搜索、能力分析（含局部变量遮蔽）、登录脚本中的浏览器登录地址解析、网络瞬时失败重试与解析地址轮换、Agent 工具、章节批注 API 持久化与校验、外观变量归一化/API/持久化、插件 AI 助手工具白名单/多轮工具调用/NDJSON 流式接口、沙箱内自定义工具与插件外观修改联动、插件源码受控编辑/快照回滚/构建检查、桌面桥 helper、合成 main/preload 补丁脚本语法，以及客户端 bundle 语法与批注/助手入口标记。

真实 Electron M2 验证在独立的 DSH 副本中完成：加载打过补丁的 `app.asar`，验证登录页加载、手动登录、会话导入、隐藏 WebView 抓取、清会话、正常重启后的持久登录；验证记录见 `docs/DESKTOP-BRIDGE.md`。

### 目录

- `lib/`：DSH 宿主插件（`index.js`、`service.js`、`api.js`、`tools.js`、`store.js`、`net.js`、`desktop-bridge.js`、`ai.js`、`evolution.js`）。
- `lib/legado/`：Legado 规则引擎、书源适配、QuickJS 工作线程与同步阻塞网络桥。
- `client/`：`client.js` 由 `client/parts/*.js` + `client/styles.css` 构建生成；DSH 左侧栏面板与阅读界面。
- `desktop/`：`reading-bridge.cjs`（主进程/预加载/隐藏 WebView/RPC）、`inject-snippets.cjs`（注入补丁）、`patch-state.json`（安装记录，运行后生成）。
- `scripts/`：客户端构建、asar 修补/恢复、延迟安装脚本。
- `tests/`：单元/端到端测试与本地验证服务端。

## 已知限制

- 只面向 DSH Desktop 0.4.0-rc.1；asar 修复脚本按当前归档结构编写，DSH 升级后需要重新验证。
- 桌面桥不替代浏览器登录流程：Agent 永远不能替用户登录；需要验证码、扫码、同意条款的源需用户自己在内嵌视图完成。
- 仅拦截书源常用的请求/响应处理；完整 Legado 规则/AnalyzeUrl/JS API 兼容性不是本插件的目标。脚本兼容层不运行真实 Java 字节码、不提供真实 Android WebView 桥；`CookieManager` 读取的是当前书源 Cookie jar，`host.open`/`reLoginView`/`refresh*`/`upLoginData` 等交互回调安全降级为记录或空操作，未实现类、交互式验证码和 WebView 脚本动作仍会作为“不支持的脚本 API/浏览器能力”显示。
- 桌面桥设置默认关闭；真实安装中的 `app.asar` 只有完成延迟替换并重启 DSH 后才真正生效（M1 功能不受影响）。
