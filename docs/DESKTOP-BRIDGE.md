# 桌面内嵌浏览器桥（M2）

桌面桥让需要登录、WebView JavaScript 或网页内已购内容权限的书源，在 **DSH Desktop 自己的 Electron 窗口** 中完成登录和抓取，不打开独立浏览器窗口。M1 的普通 HTTP 阅读不依赖本补丁。

## 它如何工作

1. **主进程桥**（`desktop/reading-bridge.cjs`）：被打补丁的 DSH `lib/main.js` 在启动时创建桥实例。它在安装目录的 `app.asar` 主进程内运行，启动一个只监听 `127.0.0.1:随机端口` 的 RPC，并把发现文件（端口 + 一次性随机 token）写到 `<DSH_HOME>/plugins-data/uselessplugin-reading/desktop-bridge.json`。每个 WebContentsView 使用持久分区 `persist:reading-source-<sourceHash>`；分区级设置关闭 Node、拒绝权限/下载/新窗口，仅允许 HTTP(S) 且拒绝 DSH 自身主机。
2. **预加载桥**（`lib/preload-app.cjs` 注入片段）：只向 `dsh-app://app` 主框架暴露 `window.dshDesktopReading`，包含 `getState / open / close / setBounds / control / importSession / onEvent`。渲染进程拿不到 Node API，也拿不到 RPC token。
3. **面板 UI**（`client/parts/65-bridge.js`）：设置开启后，阅读面板提供持久的“登录视图”按钮和覆盖层。覆盖层只放工具栏；中间矩形由 `setBounds` 同步给主进程里的真实 `WebContentsView`，因此页面是真实 Chromium 渲染，而非 iframe 或截图。
4. **手动会话导入**：用户在真实页面登录后点击“已完成登录，导入会话”。主进程导出该书源持久分区的 Cookie，经本机 RPC 返回插件；插件把浏览器会话登记到书源（`browserSession`），把 Cookie 并入插件 Cookie jar 供普通请求回退使用。Agent 工具既不暴露该按钮，也不能调用 RPC/读取 Cookie。关闭视图、清除会话、移除书源、切换源或应用退出时，视图会关闭/清理。

## 安装

前置：确认插件依赖已安装、客户端已构建（`npm run check`）。

```powershell
cd <本插件目录>
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-desktop-bridge.ps1 -ResourcesDir '<DSH安装目录>\resources'
```

需要通过 `-ResourcesDir` 指定 DSH 安装目录下的 `resources`，或设置环境变量 `DSH_RESOURCES_DIR`；`patch-desktop-bridge.mjs` 也接受 `--resources`。

- **DSH 未运行**：脚本调用 `node scripts/patch-desktop-bridge.mjs apply`，生成补丁版 `app.asar` 并原子替换；原文件保存为 `app.asar.reading-backup`。
- **DSH 正在运行**：当前 Windows 进程锁定 `app.asar`，无法直接替换。脚本会：
  1. 备份原文件并生成/校验 `app.asar.reading-new`；
  2. 退出码 2 表示“已准备但当前被占用”，脚本通过 WMI 启动独立后台助手后返回；
  3. 你**完全退出 DSH Desktop**（托盘也退出）后，助手自动调用 `apply` 复用已构建好的新归档并原子替换；日志在 `desktop/deferred-install.log`，成功时出现 `PATCHED`；
  4. 重新打开 DSH Desktop 生效。

替换完成后可在插件目录查看：

```powershell
node scripts/patch-desktop-bridge.mjs status
```

`patched: true` 且 `markers.main` / `markers.preload` 均为 true 即安装成功。安装完成后 `desktop/patch-state.json` 记录原/新归档的 SHA-256、大小与应用时间。

### 启用与使用

1. 设置 → 打开“内嵌浏览器桥” → 保存。桥未安装或未运行时该开关会提示不可用。
2. 书源 → 管理/审阅 → 选中书源 → “登录此源”。
3. 在内嵌视图中手动完成登录（验证码、扫码、同意条款等都由你操作）。
4. 登录成功页出现后，回到面板工具栏点“已完成登录，导入会话”，看到“已保存浏览器会话 · N 个 Cookie”，再点“关闭”。
5. 之后对该书源执行搜索、查看详情、读正文；需要 WebView 的源会在后台隐藏视图里用同一持久分区加载并抓取，不需要重新登录。

> 建议正常退出 DSH：Chromium 分区 Cookie 在正常退出时刷盘。若在导入后立刻强杀进程，持久分区可能来不及落盘；重新登录并导入即可。插件侧普通 Cookie jar 会立即写入 `cookies.json`。

## 验证记录（真实 Electron）

补丁版 `app.asar` 在独立 DSH 副本中加载并通过真实 Electron/CDP 验证：

- 登录视图加载 `http://127.0.0.1:8766/login`，`state.active` 的 URL/标题/加载状态与目标页一致；WebContentsView 视口矩形与面板内槽位吻合，工具栏/提示变化时边界自动同步。
- 在真实页面输入口令并提交，302 跳到 `/account`，状态栏标题变“已登录”；点击“导入会话”后书源 `browserSession.cookieCount=1`、域名与过期时间正确。
- 关闭视图后，搜索、详情、目录、正文都成功；正文由页面 JS 动态生成，证明桌面 WebView 脚本路径生效。书架、阅读界面、章节切换与进度写入（`chapterIndex` / `percent`）通过。
- “清除会话”同时清除持久分区的存储并清空源登记；之后搜索返回 `LOGIN_REQUIRED`，重新打开登录视图显示未登录页。重新登录、导入后恢复。
- 正常退出并重启 DSH 后，无需重新登录即可搜索；删除正文缓存后请求第二章得到 `fromCache:false` 且正文来自实时 WebView 抓取，证明源级持久分区跨正常重启有效。

M2 单元测试还覆盖了本地模拟 Electron 环境下的视图生命周期、源级分区、登录/会话导入、Cookie 导出、清除与错误映射；完整 `npm run check` 覆盖 69 项测试。

## 恢复与故障处理

```powershell
# 先完全退出 DSH Desktop
cd <本插件目录>
node scripts/patch-desktop-bridge.mjs restore --resources <DSH安装目录>/resources
```

恢复后原始 `app.asar` 回滚，`app.asar.reading-backup` 保留可用于再次安装；`desktop/patch-state.json` 被删除。M1 功能仍然可用；桌面桥显示“不可用”，之前保存的开启设置不会报错，重新打补丁后恢复。

- **助手未完成替换**：查看 `desktop/deferred-install.log`。确认 DSH 完全退出后，重新运行安装脚本，或直接执行 `node scripts/patch-desktop-bridge.mjs apply`。
- **找不到 node**：使用安装脚本时加 `-NodeExe '<node.exe 完整路径>'`；或先把 Node.js 加入 PATH。
- **reuse 校验失败/重复构建**：脚本会重新生成新归档；等待脚本输出 `PATCHED` 后再启动 DSH。
- **升级 DSH Desktop**：新版本的 `app.asar` 会覆盖旧补丁，且归档布局可能变化。升级后先运行 `status`，如未打补丁则重新运行安装脚本；若当前版本布局不同，请等待适配后再安装，不要强行复用旧补丁。
- **安全提醒**：该修补会重建整个 `app.asar`，保留原归档备份，但不修改 Windows 安装器签名验证之外的 Electron fuse。仅用于本机可信插件；分发前请自行审阅 `scripts/patch-desktop-bridge.mjs` 与 `desktop/inject-snippets.cjs`。若 DSH 安装启用了归档完整性校验，打补丁可能导致启动失败，此时用 `restore` 回滚。
