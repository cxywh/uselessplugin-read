# 桌面内嵌浏览器桥

可选的 DSH Desktop 本地扩展，让需要登录、WebView JavaScript 或网页内已购权限的书源，在 DSH 自己的 Electron 窗口中完成登录和抓取。普通 HTTP 阅读不依赖它。

## 工作原理

1. **主进程桥**（`desktop/reading-bridge.cjs`）：注入 DSH `lib/main.js`，启动只监听 `127.0.0.1:随机端口` 的本地 RPC，并把端口与一次性随机 token 写入 `<DSH_HOME>/plugins-data/uselessplugin-reading/desktop-bridge.json`。每个 WebContentsView 使用持久分区 `persist:reading-source-<sourceHash>`，关闭 Node、拒绝权限/下载/新窗口，只允许 HTTP(S) 且拒绝 DSH 自身主机。
2. **预加载桥**（注入 `lib/preload-app.cjs`）：只向 `dsh-app://app` 主框架暴露 `window.dshDesktopReading`，渲染进程拿不到 Node API 或 RPC token。
3. **面板 UI**（`client/parts/65-bridge.js`）：设置开启后提供登录视图覆盖层；中间区域由真实 `WebContentsView` 渲染并同步位置。
4. **手动会话导入**：用户在真实页面登录后点击「已完成登录，导入会话」，桥把 Cookie 经本地 RPC 交给插件，供普通请求回退使用。Agent 工具不暴露该按钮，也不能调用 RPC 或读取 Cookie。关闭视图、清除会话、移除书源或退出时自动清理。

## 安装与使用

```powershell
cd <本插件目录>
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-desktop-bridge.ps1 -ResourcesDir '<DSH安装目录>\resources'
```

DSH 未运行时会直接重建并替换 `app.asar`（原文件保存为 `app.asar.reading-backup`）。DSH 正在运行时，脚本生成补丁归档并启动后台助手；**完全退出 DSH Desktop（含托盘）** 后助手自动替换，日志在 `desktop/deferred-install.log`，成功出现 `PATCHED`，再重新打开 DSH。也可设置环境变量 `DSH_RESOURCES_DIR`（`patch-desktop-bridge.mjs` 接受 `--resources`）；找不到 Node 时用 `-NodeExe` 指定。

检查与恢复：

```powershell
node scripts/patch-desktop-bridge.mjs status
# 先完全退出 DSH Desktop
node scripts/patch-desktop-bridge.mjs restore --resources <DSH安装目录>/resources
```

`patched: true` 且 `markers.main` / `markers.preload` 均为 true 即安装成功。恢复后原归档回滚，桌面桥显示不可用，其他阅读功能仍可用。

使用方法：设置中开启「内嵌浏览器桥」并保存 → 书源中选择「登录此源」→ 手动完成登录 → 点击「已完成登录，导入会话」→ 关闭视图。之后该源的搜索、详情、正文会在后台隐藏视图中用同一持久分区抓取。

## 注意事项

- 建议正常退出 DSH：Chromium 分区 Cookie 在正常退出时刷盘；强杀进程可能丢失刚导入的会话，重新登录即可。插件普通 Cookie jar 会立即写入 `cookies.json`。
- 升级 DSH Desktop 会覆盖旧补丁；先运行 `status`，未打补丁则重新安装。版本布局变化时不要强行复用旧补丁。
- 补丁会重建整个 `app.asar` 并保留备份，但不修改 Electron fuse。仅用于本机可信插件；若 DSH 启用了归档完整性校验，打补丁可能导致启动失败，此时用 `restore` 回滚。
