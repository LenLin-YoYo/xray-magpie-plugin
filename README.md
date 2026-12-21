# xray-magpie-plugin

在 **magpie 的插件页里管理本机已有的 Xray systemd 服务**。它是一个**控制面插件**：不替代 Xray、不改写 `xray.service`，也不在插件宿主里另起代理进程；Xray 仍由系统服务独立运行，插件负责状态展示、配置编辑/校验/备份/应用、启停重启、日志、VLESS 客户端链接，以及一个只监听回环地址的 Clash / Mihomo 多节点订阅入口。

## 功能

| 特性 | 说明 |
| --- | --- |
| 服务状态 | systemd 状态、子状态、PID、运行时长、是否 enabled/已安装 |
| 配置概览 | 配置文件路径、大小、修改时间、JSON 解析状态、入站/出站摘要 |
| 配置编辑 | 面板内直接编辑完整 Xray JSON 配置 |
| 安全应用 | 先写临时文件跑 `xray run -test -config` → 通过后备份现有配置 → 原子写入 → 重启服务 → 确认服务恢复运行 |
| 自动回滚 | 新配置重启后服务没有运行起来时，自动还原上一份配置并再次重启 |
| 服务操作 | 启动 / 停止 / 重启（systemd），操作结果与最近一次日志尾部会回显在面板 |
| 配置备份 | 每次应用前备份到 magpie 配置目录下的 `xray-magpie-plugin/backups/`，保留最近 10 份；支持手动恢复最近备份（同样先校验再重启） |
| 日志 | `journalctl -u <service>` 最近 N 行，可在面板手动刷新 |
| VLESS 链接 | 按当前配置生成 `vless://` 分享链接：支持 Reality、TLS、WS，以及经 Quick Tunnel 暴露的本地回环 WS 入站 |
| 二维码 / Clash | 每条 VLESS 链接生成离线 SVG 二维码（扫码导入 v2rayN 等客户端）；可一键复制 Clash / Mihomo YAML 配置 |
| Clash 多节点订阅 | 配置 `subscriptionBase` 后，插件在本机回环端口提供 `/clash/<token>.yaml` 与 `/i/<token>` 入口，面板生成一张包含全部节点的 Clash / Mihomo 订阅二维码；Clash 客户端扫码直接导入，手机系统相机扫码自动唤起 `clash://install-config?url=...` |
| 插件选项 | 配置路径、服务名、xray 二进制路径、公网地址、Quick Tunnel 地址接口、日志行数、Clash 订阅公网地址/本地端口，可在面板或命令行修改 |

## 环境要求

- magpie 插件宿主进程需要能执行 `systemctl`、`journalctl`、`xray`，且通常需要 **root**（因为要写 `/usr/local/etc/xray/config.json`、重启 `xray.service`）。
- 本机已经有一个可用的 Xray systemd 服务（默认 `xray.service`）和配置文件（默认 `/usr/local/etc/xray/config.json`）。
- 建议先在服务器上手动确认：

```bash
systemctl status xray.service --no-pager
xray run -test -config /usr/local/etc/xray/config.json
```

## 安装

```bash
magpie plugin add github:LenLin-YoYo/xray-magpie-plugin
```

安装后在 magpie 的插件页里打开「Xray 面板」。

## 插件选项

选项写在 magpie 的 `plugins.json` 中，页面保存后会触发 magpie 重载插件宿主（不会重启 xray 服务）。

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `configPath` | `"/usr/local/etc/xray/config.json"` | Xray 配置文件绝对路径 |
| `serviceName` | `"xray.service"` | systemd 服务名 |
| `xrayBin` | `"/usr/local/bin/xray"` | Xray 可执行文件路径（用于 `version` 与配置校验） |
| `publicHost` | `""` | 生成 VLESS 链接时使用的公网地址（域名或 IP，可带端口；不填则链接里显示占位符 `<服务器地址>`） |
| `tunnelUrlEndpoint` | `""` | 可选。返回 Quick Tunnel 域名的 HTTP 地址（纯文本响应），例如 `http://127.0.0.1:8080/`；启用后本地回环的 WS 明文入站会生成经隧道 TLS 的链接 |
| `logLines` | `20` | `journalctl` 拉取最近多少行日志（0–100，0 关闭） |
| `subscriptionBase` | `""` | 可选。Clash 多节点订阅的公网地址前缀（例如 `https://sub.lin68.kdns.fr`），由已有隧道/反代指向本机 `subscriptionPort`；留空则不启用订阅入口 |
| `subscriptionPort` | `18080` | Clash 订阅 HTTP 服务在本机 `127.0.0.1` 的监听端口（1–65535） |

环境变量兜底（仅当对应选项未在 `plugins.json` 中设置时生效）：
`XRAY_CONFIG_PATH`、`XRAY_SERVICE_NAME`、`XRAY_BIN`、`XRAY_PUBLIC_HOST`、`XRAY_TUNNEL_URL_ENDPOINT`、`XRAY_LOG_LINES`、`XRAY_SUBSCRIPTION_BASE`、`XRAY_SUBSCRIPTION_PORT`。

命令行查看/设置示例：

```bash
magpie plugin options xray-magpie-plugin
magpie plugin options xray-magpie-plugin \
  '{"configPath":"/usr/local/etc/xray/config.json","serviceName":"xray.service","xrayBin":"/usr/local/bin/xray","publicHost":"vps.example.com","tunnelUrlEndpoint":"http://127.0.0.1:8080/","logLines":20,"subscriptionBase":"https://sub.example.com","subscriptionPort":18080}'
```

## 管理页面说明

页面状态通过宿主写出的 `page/state.js`（`window.__XRAY_MAGPIE_PLUGIN_STATE__`）轮询读取；操作通过 `magpie.options.set` 写入 `options.cmd = { id, action, ... }`，插件按命令 `id` 去重并持久化，宿主重启不会重复执行旧命令。

- **运行状态**：服务状态 / PID / 运行时长 / Xray 版本 / 入站端口 / 入站出站数量 / 配置状态 / 配置修改时间 / 配置文件路径 / 快捷启停和重启。
- **Xray 配置**：完整 JSON 文本编辑；「仅校验」只跑 `xray -test` 不改文件；「保存并应用」走完整校验 → 备份 → 原子写入 → 重启 → 校验运行流程，失败自动回滚。
- **客户端连接**：生成 VLESS 链接（可一键复制全部）、Clash / Mihomo 多节点订阅二维码与复制地址、每条单节点链接的扫码二维码与单独复制按钮、「复制 Clash 配置」（Mihomo YAML）、入站表格（标签、协议、监听、网络/安全、客户端数、链接状态）、出站列表。
- **插件选项**：修改控制面读取的目标路径/服务名/公网地址等。
- **Xray 日志**：最近日志，点「刷新日志」立即重拉。
- **配置备份**：列出最近 10 份备份；「恢复最近备份」需连点两次确认，恢复前仍会先做 xray 校验。

## VLESS 链接生成规则

- 仅处理 `protocol: "vless"` 的入站；其它协议只在入站表格展示，不生成链接。
- 每个 `settings.clients[].id` 生成一条链接；多客户端时标签加 `-1`、`-2` 序号。
- `security: "reality"`：读取 `realitySettings.serverNames[0]`、`publicKey`、`shortIds[0]`、`fingerprint`（缺省 `chrome`），`flow` 取 client 的 `flow`。若配置里没有 `publicKey`（Xray 标准配置通常只写 `privateKey`），插件会调用 `xray x25519 -i <privateKey>` 推导并缓存公钥；推导失败才跳过并提示。
- `security: "tls"`：SNI 取 `tlsSettings.serverName`，否则用链接主机；ALPN 取 `tlsSettings.alpn`。
- 传输层：`tcp`（含 `headerType=none/http`）、`ws`（`path` / `Host` 头）、`grpc`（`serviceName` / `mode`）、`httpupgrade`、`xhttp`/`splithttp`、`kcp` 的常用字段；其余未知网络仍会按 `type=<network>` 输出。
- **本地回环入站**（`127.*` / `localhost` / `::1`）默认**不生成外链**；如果它是 `ws + security=none`，且配置了 `tunnelUrlEndpoint` 并成功取到 Quick Tunnel 域名，则生成一条指向 `<tunnel 域名>:443`、客户端使用 TLS/WSS 的链接（`viaTunnel`）。
- `publicHost` 为空时，非回环入站的链接主机为占位符 `<服务器地址>`，面板会提示先填写公网地址。

### 二维码与 Clash 配置

- 每条 VLESS 链接都会生成一个离线内联 SVG 二维码，内容就是对应的 `vless://...` 分享链接；v2rayN 等支持扫描 VLESS URI 的客户端可直接扫码导入。
- 二维码区域带「怎么选？」引导和角色标记：`推荐主用`（Reality 直连）、`备用`（WS-TLS 直连）、`兜底`（Quick Tunnel），并按推荐顺序排列；每张卡片下方有一行差异说明。
- 面板提供「复制 Clash 配置」：把当前所有可解析的 VLESS 链接转换成 Clash / Mihomo YAML（`mixed-port: 7890`、`proxy-groups` 选 `PROXY`、`rules: MATCH,PROXY`），保存为 `.yaml` 后导入 Clash Verge / Mihomo Party 等客户端。若客户端支持 VLESS URI 导入，也可以直接使用上面的二维码。
- 二维码由插件宿主用纯 JS 编码（`src/qr.mjs`，纠错等级 M），不依赖外部服务或 npm 包；结果按 URI 缓存在插件进程内。

> 安全提示：生成的 VLESS 链接包含客户端 UUID，配置文件里还包含私钥等敏感信息；它们会出现在面板状态文件（`page/state.js`）和编辑框中。另外，从页面提交「保存并应用 / 仅校验」时，配置文本会随 `options.cmd` 短暂写入 magpie 的 `plugins.json`，命令处理后该字段仍会保留到下一次页面写入选项为止；请同样保护好 magpie 配置目录与面板访问权限。

## 工作机制与安全边界

- **不拥有的东西不碰**：不改 `xray.service` / unit 文件，不改 systemd 配置，不安装/升级 Xray；只读写 `configPath` 指向的配置文件并调用 `systemctl`。
- **写入前一定校验**：临时文件放在配置同目录（确保相对证书路径解析一致），`xray run -test -config` 返回非 0 时原配置一行不改。
- **备份与权限**：现有配置备份到 `<magpie 配置目录>/xray-magpie-plugin/backups/`（目录 0700、文件 0600）；原子写入保留原配置文件权限（新文件默认 0600）。
- **自动回滚**：写入新配置后 `systemctl restart` 失败，或重启后 6 秒内服务仍未 `active`，自动用刚生成的备份覆盖回去并再次重启，结果里会附带最近 6 行日志。
- **命令去重**：`last-cmd.json` / `last-result.json` 存在 magpie 配置目录，magpie 因选项变更重启插件宿主时不会重复执行旧命令。
- **不记录流量日志**：插件只把命令结果/错误以少量 info/error 写入 magpie 日志，不读取或记录 Xray 的客户端流量内容。
- **限制**：不提供流量统计/连接列表（Xray 自身没有像代理插件那样的连接管理器）；二维码内容为 `vless://` 分享链接（Clash 客户端若不能直接扫 URI，请使用「复制 Clash 配置」保存为 `.yaml` 导入）；不管理 TLS 证书申请/续期；不支持多台远端主机（只操作本机）；VLESS 链接是配置解析结果，复杂自定义传输字段可能需要按客户端补全。

## 本地开发与测试

```bash
node --test tests/*.test.mjs
node scripts/check.mjs
```

`scripts/check.mjs` 会用临时 magpie 配置目录加载插件、写一份样例 Xray 配置并等待 `page/state.js`，不要求本机真的安装了 xray。

仓库结构：

```text
package.json                 magpie 插件元数据与选项默认值
index.mjs                    插件入口（轮询 options、命令分发、状态发布、配置应用/回滚）
src/config.mjs               选项规范化
src/xray-config.mjs          配置解析、摘要与 VLESS 链接生成
src/clash.mjs                VLESS 链接转 Clash / Mihomo YAML
src/qr.mjs                   纯 JS 二维码编码与 SVG 输出
src/system.mjs               systemctl / xray / journalctl / Quick Tunnel 地址查询
src/store.mjs                配置目录、state.js、命令持久化、配置读写与备份
page/{index.html,style.css,app.js,icon.svg}   插件管理页面
tests/*.test.mjs             单元测试
scripts/check.mjs            插件加载冒烟检查
```

## License

MIT
