# uselessplugin-reading

DSH 原生阅读工作台：导入 Legado 书源，多源搜索、阅读、加入书架，并把同一套阅读能力提供给 DSH Agent。

## 功能

- **书架与阅读**：继续阅读、章节与进度、字号/行高/主题、上一章/下一章、目录跳转。
- **正文批注**：文字阅读页支持选中文字、五色高亮、填写/编辑/删除批注及按章节保存。
- **搜索**：支持全部书源、按分类、指定书源三种范围；流式返回结果、可随时结束并保留已有结果；每页展示 8 个有结果的来源，并可按来源折叠；未信任脚本源只能搜索，阅读前需在书源页审阅并信任。
- **书源管理**：JSON/链接导入、分类筛选、启用停用、可信管理、连接测试、清理会话；内置 Legado 规则引擎与 QuickJS 兼容层。
- **非文字书源**：支持音频、图片、视频书源及 Range 媒体代理；下载型书源提供打开下载页面。
- **DSH 工具**：`reading_search`、`reading_book`、`reading_toc`、`reading_read`、`reading_shelf`。
- **插件内 AI 助手**：“助手”标签页只使用插件私有工具（阅读、批注、外观、受控源码编辑/构建测试、沙箱自定义工具），不接入工作区、Shell 或其他插件。
- **桌面内嵌浏览器桥**：支持手动登录、导入手动会话及需要 WebView 的书源。

## 安装与启用

```powershell
cd <本插件目录>
npm install
npm run build
dsh plugin --profile desktop add link:<本插件目录>
dsh plugin --profile desktop enable uselessplugin-reading
```

启动 DSH Desktop 后，从左侧栏 **阅读** 进入。改过 `client/` 后运行 `npm run build` 并刷新面板。

## 桌面内嵌浏览器桥

桌面桥是面向 DSH Desktop 的可选本地扩展，用于登录和 WebView 书源。安装前请确认 DSH 安装目录下的 `resources` 路径：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-desktop-bridge.ps1 -ResourcesDir '<DSH安装目录>\resources'
```

安装机制、恢复方式与注意事项见 [docs/DESKTOP-BRIDGE.md](docs/DESKTOP-BRIDGE.md)。

## 数据与安全

- 数据保存在 `<DSH_HOME>/plugins-data/uselessplugin-reading`（书源、书架、设置、Cookie、脚本变量与缓存）；Cookie 与书源脚本为本地明文 JSON。
- 书源脚本、目录、正文与错误信息均来自外部，按不可信数据处理；未信任 JS 仅在搜索阶段沙箱执行。
- 默认拒绝私网/回环地址请求（设置中可显式开启）；桌面桥只接受 HTTP(S) 并拒绝访问 DSH 自身主机。更多说明见 [docs/DESKTOP-BRIDGE.md](docs/DESKTOP-BRIDGE.md)。
- 助手修改插件源码时仅限白名单目录，修改前自动快照并支持回滚；`package.json`、启动脚本、构建产物等不可直接改。

## 开发与验证

```powershell
npm run check        # 构建客户端 + 运行全部测试
npm test             # 仅运行测试
node scripts/build-client.mjs
```

当前共 69 项测试，覆盖规则引擎、搜索/流式/中止/分类、非文字媒体、Agent 工具、批注、AI 助手与源码进化、桌面桥及客户端构建。

## 目录

- `lib/`：DSH 插件后端、服务、API、工具、AI 助手、源码进化与桌面桥客户端。
- `lib/legado/`：Legado 规则与书源适配、QuickJS worker、兼容层与同步网络桥。
- `client/`：由 `client/parts/*.js` 与 `client/styles.css` 构建的界面。
- `desktop/`：Electron 主进程桥、预加载与注入脚本。
- `scripts/`：客户端构建、asar 修补/恢复与安装脚本。
- `tests/`：单元、端到端测试与本地验证服务。

## 许可证与声明

本项目以 **GNU General Public License v3.0（GPL-3.0）** 发布，完整条款见 [LICENSE](LICENSE)。

本插件参考并兼容 Rimvoid 的 Legado 项目（https://github.com/rimvoid/legado ），仅供娱乐。更好的体验请前往 https://github.com/rimvoid/legado 下载，或者前往开源网站搜索更多关于 legado 的项目。Legado 的版权归其原作者及贡献者所有，该项目同样采用 GPL-3.0。

本插件是面向 DSH 的适配实现，不是 Legado 官方项目，与官方无隶属关系；为适配 DSH 所做的修改、重写与新增代码同样以 GPL-3.0 提供完整源码。
