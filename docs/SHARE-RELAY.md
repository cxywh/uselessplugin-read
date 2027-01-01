# 分享台中继部署与使用

分享台默认只在本机 `127.0.0.1:<port>` 提供已发布房间。启用 VPS 中继后，插件把**已发布 / 已下线**房间快照推送到中继，读者在插件 **分享台 → 广场** 内阅读，不需要发布者在线。

中继是多租户的：一个中继可注册多个发布账号，各自用独立令牌同步，只能管理自己的房间。中继不提供公开浏览器页面，所有房间 API 都要求插件请求头 `X-Reading-Plugin: 1` 以及账号令牌或只读读者令牌；读者令牌只能浏览和互动，不能发布或管理。

## 其他用户如何使用

1. 插件默认中继地址为 `https://share.cxywh.cn`，可在「设置 → 分享台服务」改为自建地址；中继管理员在配置中开启 `"allowRegistration": true`（可选 `inviteCode` 邀请码）。
2. 读者安装插件后打开「广场」即可；插件会首次自动向默认中继登记只读读者令牌（`rd_` 开头，只保存在本机）。
3. 想发布：在「设置 → 分享台服务」确认地址后点击 **注册账号**（如有邀请码一并填写），插件调用中继注册独立账号并保存其发布令牌，之后发布/下线/更新/删除自动同步。每个插件只能注册并绑定一个中继账号：绑定后注册入口隐藏为「已绑定」，服务端也按插件安装 ID 拒绝重复注册；请保留本机数据与令牌。
4. 「复制」复制的是房间信息文本（标题与在插件广场内阅读的指引），不是浏览器链接；对方粘贴到广场搜索框即可找到。口令房在插件内输入口令。
5. 不想开放注册时保持 `"allowRegistration": false`，由管理员为中继上的每个人单独开账号并发放令牌，用户在设置中手动填写地址与令牌。

## 数据边界

只推送已发布页面所需的标题、摘要、清洗后的正文 HTML、房间状态（`published` / `offline`）与访问模式；访问码只推送 SHA-256 哈希与提示语，不推送明文。书源、书架、Cookie、设置、草稿与未发布内容不会离开本机。服务端普通账号令牌与读者令牌只保存 SHA-256 哈希，主令牌保存在权限 640 的服务端配置中。

## 服务端组成

| 组件 | 位置 |
| --- | --- |
| 中继服务（Python 3 标准库，无第三方依赖） | `desktop/relay/reading-relay.py` |
| 看门狗（健康/内存/磁盘/存储/日志监控） | `desktop/relay/reading-relay-monitor.py` |
| 安装脚本（Ubuntu / root，幂等） | `desktop/relay/install-relay.sh` |
| 配置（含主令牌，权限 640） | `/etc/reading-relay/config.json` |
| SQLite 数据（WAL：`rooms`/`accounts`/`readers`/`likes`/`comments`） | `/var/lib/reading-relay/rooms.sqlite3` |
| 服务与看门狗 | `reading-relay.service`（`127.0.0.1:18090`）、`reading-relay-monitor.timer`（每分钟） |
| journald 配额 | `/etc/systemd/journald.conf.d/reading-relay-limits.conf` |

安装脚本会安装服务、看门狗、nginx 站点与 Cloudflare 可信 IP 配置，并把 journal 限制为 200 MiB。默认 nginx 只允许 Cloudflare 边缘及本机回环访问该站点；若不用 Cloudflare，请按自己的网络调整生成的 nginx 配置。证书默认路径为 `/etc/ssl/reading-relay/fullchain.pem` 与 `privkey.pem`。

### 安装 / 升级

```bash
scp desktop/relay/reading-relay.py desktop/relay/reading-relay-monitor.py desktop/relay/install-relay.sh root@<服务器>:/tmp/
ssh root@<服务器> "sed -i 's/\r$//' /tmp/reading-relay*.py /tmp/install-relay.sh && RELAY_DOMAIN=relay.example.com RELAY_CERT=/path/fullchain.pem RELAY_KEY=/path/privkey.pem bash /tmp/install-relay.sh /tmp/reading-relay.py"
```

`RELAY_DOMAIN` 必填；`RELAY_PORT`、`RELAY_CERT`、`RELAY_KEY` 可覆盖默认值。已有配置时保留原令牌与数据。旧版 JSON 数据会自动迁移到 SQLite（原文件保留为备份，不再写入），历史房间正文会补做净化；首次升级前建议先备份数据与脚本。

### 配置项

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `listen` / `port` | `127.0.0.1` / `18090` | 监听地址与端口 |
| `token` | 随机生成 | 主令牌（管理员账号） |
| `dataFile` / `databaseFile` | `/var/lib/reading-relay/rooms.json` / 自动推导 | 旧 JSON 兼容路径与 SQLite 文件 |
| `allowRegistration` | `false` | 是否开放账号与读者注册 |
| `inviteCode` | 空 | 注册邀请码；非空时发布账号注册必须携带 |
| `maxAccounts` / `maxRoomsPerAccount` / `maxRooms` | `200` / `100` / `500` | 账号与房间上限（分别为 200 / 100 / 500 硬上限） |
| `maxTotalBytes` | `33554432`（32 MiB） | 全站内容总字节上限（1–256 MiB），超限返回 `storage_capacity_reached` |

注册每 IP 每小时最多 5 次；正文经服务端白名单净化后最大 2 MB，单次同步请求体最大 8 MB。服务端使用 SQLite 行级事务，避免全量 JSON 重写。

### 监控

看门狗每分钟写入 `/var/lib/reading-relay-monitor/status.json`，并检查服务与健康接口、可用内存（120/64 MiB 警告/严重）、磁盘（80%/90%）、中继进程内存（200/240 MiB，`MemoryMax=256M`）、SQLite 数据量（配额的 80%/95%）与 journal（90%/100%）。告警变化与恢复写入 journal（`journalctl -t reading-relay-monitor`）；可在 `/etc/reading-relay/monitor.env` 设置 `RELAY_ALERT_WEBHOOK_URL` 接收 JSON 告警。journald 限制为 200 MiB、保留 14 天。

## 插件端配置

1. 「设置 → 分享台服务」中继地址默认已填为 `https://share.cxywh.cn`，可改为自建地址（不带结尾斜杠）。
2. 只阅读：打开「广场」即可自动登记读者令牌。需要发布：点击「注册账号」（每个插件仅一次，绑定后不可重复注册），或手动填写中继令牌并勾选「启用 VPS 中继」。
3. 保存后插件会立即推送一次当前已发布/已下线房间；之后发布、下线、更新、删除自动同步。失败不阻止本机发布，可在分享台顶部或「同步到 VPS」重试。
4. 同步状态（上次成功时间与最近错误）随设置持久化；DSH 重启后会在后台重新推送校准。中继持久保存快照，发布者离线时文章仍可读。
5. 广场每 20 秒静默刷新（页面隐藏暂停），支持按最新/最早发布、点赞数、评论数排序，以及按标题、摘要、房间号或复制的房间信息筛选。房间内支持点赞（可取消）与评论（昵称可选、最多 1000 字、每房间最多 200 条）；作者与房间主人可删除，口令房需先验证口令。点赞与评论随中继保存，`clientKey` 保证重试不重复发评论。
6. 若提示 `room id conflict`：该房间 ID 已由中继上的另一个账号持有（常见于换用新注册令牌前用旧令牌或主令牌同步过），本机发布不受影响。请恢复原发布账号的令牌，或由管理员把该房间的 `owner` 转给当前账号后重新同步；旧账号发布的副本不会自动消失。

## 安全提示

开放注册后，任何拿到地址（或邀请码）的人都能发布经过清洗的正文，请通过邀请码、配额、限流控制滥用，或关闭注册改为人工发令牌。中继不提供管理页面，删除账号需由持有令牌者操作或管理员改数据后重启。中继必须运行在 HTTPS（或可信内网）下；插件请求头只是访问约束，不是认证或加密。生产环境建议使用 Cloudflare 代理与源站访问限制、HSTS 与服务端净化。
