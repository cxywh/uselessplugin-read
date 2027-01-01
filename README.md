# uselessplugin-reading

DSH 原生阅读工作台：导入 Legado 书源，多源搜索、阅读、加入书架，并把同一套阅读能力提供给 DSH Agent。

## 功能

- **书架与阅读**：继续阅读、章节与进度、字号/行高/主题、目录跳转。
- **正文批注**：选中文字、五色高亮、批注增删改，按章节保存。
- **搜索**：全部书源 / 分类 / 指定书源；流式结果、可随时中止；未信任脚本源先审阅再信任。
- **书源管理**：JSON/链接导入、分类、启停、信任管理、连接测试与会话清理；内置 Legado 规则引擎与 QuickJS 兼容层。
- **非文字书源**：音频、图片、视频书源与 Range 媒体代理。
- **DSH 工具**：`reading_search`、`reading_book`、`reading_toc`、`reading_read`、`reading_shelf`。
- **插件内 AI 助手**：仅使用插件私有工具（阅读、批注、外观、受控源码编辑与自定义工具），不接入工作区或 Shell。
- **桌面内嵌浏览器桥**（可选）：支持手动登录与 WebView 书源。
- **分享台**：文档创作、只读房间发布与插件内「广场」；支持 VPS 中继、点赞与评论。

## 安装与启用

```powershell
cd <本插件目录>
npm install
npm run build
dsh plugin --profile desktop add link:<本插件目录>
dsh plugin --profile desktop enable uselessplugin-reading
```

启动 DSH Desktop 后，从左侧栏 **阅读** 进入。改过 `client/` 后运行 `npm run build` 并刷新面板。

## 可选组件

- **桌面内嵌浏览器桥**：面向 DSH Desktop 的本地扩展，用于登录和 WebView 书源。安装、恢复与注意事项见 [docs/DESKTOP-BRIDGE.md](docs/DESKTOP-BRIDGE.md)。
- **分享台 VPS 中继**：插件默认连接公共中继 `https://share.cxywh.cn`，可在「设置 → 分享台服务」改为自建地址并注册个人账号（每个插件仅可绑定一个账号，不能重复注册）。部署与使用见 [docs/SHARE-RELAY.md](docs/SHARE-RELAY.md)。

## 数据与安全

- 数据保存在 `<DSH_HOME>/plugins-data/uselessplugin-reading`（书源、书架、设置、Cookie、脚本变量、缓存、分享文档与房间）；Cookie 与书源脚本为本地明文 JSON。
- 书源脚本、目录、正文与错误信息均来自外部，按不可信数据处理；未信任 JS 仅在搜索阶段沙箱执行。
- 默认拒绝私网/回环地址请求（可在设置中显式开启）；桌面桥仅接受 HTTP(S) 并拒绝访问 DSH 自身主机。
- 分享台与中继只处理已发布快照并做 HTML 白名单清洗，不访问书源、书架或 Cookie。
- 助手修改插件源码时仅限白名单目录，修改前自动快照并支持回滚。

## 开发与验证

```powershell
npm run check        # 构建客户端 + 运行全部测试
npm test             # 仅运行测试
node scripts/build-client.mjs
```

测试覆盖规则引擎、搜索与流式中止、分类、非文字媒体、Agent 工具、批注、AI 助手、桌面桥、分享台与中继（存储、净化、口令、点赞评论、多租户隔离、配额、Cloudflare 真实 IP 信任链）。

## 目录

- `lib/`：后端、服务、API、工具、AI 助手、桌面桥客户端与分享台（`lib/share/`）。
- `lib/legado/`：Legado 规则与书源适配、QuickJS worker 与同步网络桥。
- `client/`：由 `client/parts/*.js` 与 `client/styles.css` 构建的界面。
- `desktop/`：Electron 主进程桥与注入脚本；`desktop/relay/`：可选分享中继及其监控。
- `scripts/`：客户端构建、asar 修补/恢复与安装脚本。
- `tests/`：单元、端到端测试与本地验证服务。

## 许可证与声明

本项目以 **GNU General Public License v3.0（GPL-3.0）** 发布，完整条款见 [LICENSE](LICENSE)。

参考并兼容 Rimvoid 的 Legado 项目（https://github.com/rimvoid/legado ），仅供学习与娱乐。Legado 的版权归其原作者及贡献者所有，该项目同样采用 GPL-3.0。本插件是面向 DSH 的独立适配实现，与 Legado 官方无隶属关系。
