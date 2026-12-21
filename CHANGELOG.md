# Changelog

## 0.2.0 — 2026-12-21

- 面板「客户端连接」新增扫码导入区：为每条 VLESS 链接生成离线内联 SVG 二维码（纯 JS 编码器，无第三方依赖），可用 v2rayN 等支持 VLESS URI 的客户端直接扫码。
- 新增「复制 Clash 配置」按钮：把当前所有 VLESS 链接转换为 Clash / Mihomo YAML 配置（含 Reality、WS、TLS、gRPC 等字段），保存为 `.yaml` 后即可导入。
- 每条链接卡片提供单独的「复制链接」按钮；二维码 SVG 在插件宿主内缓存，避免轮询重复编码。
- 修复：二维码编码器仅依赖 Node/Bun 内置 `TextEncoder`，不增加插件运行负担。

## 0.1.1 — 2026-12-21

- Reality 入站未写 `publicKey` 时，自动用 `xray x25519 -i <privateKey>` 推导并缓存公钥，修复标准 Xray 配置生成不出 Reality VLESS 链接的问题。
- 配置文件 mtime 取整；插件页面细节修正。


## 0.1.0 — 2026-12-21

- 首个版本：magpie 插件控制面，管理本机已有的 Xray systemd 服务（不替代、不改写 unit）。
- 面板展示服务状态、PID、运行时长、Xray 版本、配置路径、入站/出站概览、最近日志。
- 配置编辑器：保存前先用 `xray run -test -config` 校验；通过后备份现有配置、原子写入并重启服务；重启失败自动回滚旧配置。
- 支持启动、停止、重启服务、仅校验配置、刷新日志、手动恢复最近备份。
- 按 Xray 配置生成 VLESS 分享链接：支持 Reality、TLS、WS，以及经 Quick Tunnel 暴露的本地回环 WS 入站。
- 插件选项通过 magpie 保存（配置路径、服务名、xray 可执行文件、公网地址、Quick Tunnel 地址接口、日志行数）。
