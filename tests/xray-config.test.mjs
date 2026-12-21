import test from "node:test"
import assert from "node:assert/strict"

import { isLoopbackListen, parseConfigText, summarizeConfig } from "../src/xray-config.mjs"
import { parseX25519PublicKey } from "../src/system.mjs"

const sample = {
  inbounds: [
    {
      tag: "reality-443",
      listen: "::",
      port: 443,
      protocol: "vless",
      settings: { clients: [{ id: "11111111-1111-1111-1111-111111111111", flow: "xtls-rprx-vision" }], decryption: "none" },
      streamSettings: {
        network: "tcp",
        security: "reality",
        realitySettings: {
          serverNames: ["www.microsoft.com"],
          privateKey: "private",
          publicKey: "public-key-value",
          shortIds: ["abcd1234"],
        },
      },
    },
    {
      tag: "ws-2053",
      listen: "::",
      port: 2053,
      protocol: "vless",
      settings: { clients: [{ id: "22222222-2222-2222-2222-222222222222" }], decryption: "none" },
      streamSettings: {
        network: "ws",
        security: "tls",
        tlsSettings: { serverName: "tls.example.com", alpn: ["http/1.1"] },
        wsSettings: { path: "/secret-ws", headers: { Host: "ws.example.com" } },
      },
    },
    {
      tag: "ws-local",
      listen: "127.0.0.1",
      port: 8377,
      protocol: "vless",
      settings: { clients: [{ id: "33333333-3333-3333-3333-333333333333" }], decryption: "none" },
      streamSettings: { network: "ws", security: "none", wsSettings: { path: "/local-ws" } },
    },
  ],
  outbounds: [
    { tag: "direct", protocol: "freedom" },
    { tag: "block", protocol: "blackhole" },
  ],
}

test("isLoopbackListen 识别常见回环地址", () => {
  assert.equal(isLoopbackListen("127.0.0.1"), true)
  assert.equal(isLoopbackListen("localhost"), true)
  assert.equal(isLoopbackListen("::1"), true)
  assert.equal(isLoopbackListen("[::1]"), true)
  assert.equal(isLoopbackListen("127.0.0.2"), true)
  assert.equal(isLoopbackListen("::ffff:127.0.0.1"), true)
  assert.equal(isLoopbackListen("::"), false)
  assert.equal(isLoopbackListen("0.0.0.0"), false)
  assert.equal(isLoopbackListen(""), false)
})

test("解析样例配置并生成 Reality / WS-TLS 链接", () => {
  const parsed = parseConfigText(JSON.stringify(sample), {
    publicHost: "vps.example.com",
    tunnelHost: "",
  })
  assert.equal(parsed.ok, true)
  const s = parsed.summary
  assert.equal(s.inbounds.length, 3)
  assert.equal(s.outbounds.length, 2)
  assert.equal(s.links.length, 2)

  const reality = s.links.find((l) => l.inboundTag === "reality-443")
  assert.ok(reality)
  assert.equal(reality.host, "vps.example.com")
  assert.equal(reality.port, 443)
  assert.equal(reality.security, "reality")
  const ru = new URL(reality.uri)
  assert.equal(ru.protocol, "vless:")
  assert.equal(ru.username, "11111111-1111-1111-1111-111111111111")
  assert.equal(ru.hostname, "vps.example.com")
  assert.equal(ru.port, "443")
  assert.equal(ru.searchParams.get("flow"), "xtls-rprx-vision")
  assert.equal(ru.searchParams.get("security"), "reality")
  assert.equal(ru.searchParams.get("sni"), "www.microsoft.com")
  assert.equal(ru.searchParams.get("pbk"), "public-key-value")
  assert.equal(ru.searchParams.get("sid"), "abcd1234")
  assert.equal(ru.searchParams.get("type"), "tcp")

  const ws = s.links.find((l) => l.inboundTag === "ws-2053")
  assert.ok(ws)
  const wu = new URL(ws.uri)
  assert.equal(wu.hostname, "vps.example.com")
  assert.equal(wu.port, "2053")
  assert.equal(wu.searchParams.get("security"), "tls")
  assert.equal(wu.searchParams.get("sni"), "tls.example.com")
  assert.equal(wu.searchParams.get("type"), "ws")
  assert.equal(wu.searchParams.get("path"), "/secret-ws")
  assert.equal(wu.searchParams.get("host"), "ws.example.com")
  assert.equal(wu.searchParams.get("alpn"), "http/1.1")

  const local = s.inbounds.find((i) => i.tag === "ws-local")
  assert.equal(local.loopback, true)
  assert.equal(local.linkCount, 0)
  assert.match(local.linkNote, /本地回环/)
})

test("本地回环 WS + Quick Tunnel 域名生成 TLS 链接", () => {
  const s = summarizeConfig(sample, {
    publicHost: "vps.example.com",
    tunnelHost: "tunnel.trycloudflare.com",
  })
  const tunnelLink = s.links.find((l) => l.inboundTag === "ws-local")
  assert.ok(tunnelLink)
  assert.equal(tunnelLink.host, "tunnel.trycloudflare.com")
  assert.equal(tunnelLink.port, 443)
  assert.equal(tunnelLink.viaTunnel, true)
  assert.equal(tunnelLink.security, "tls")
  const u = new URL(tunnelLink.uri)
  assert.equal(u.hostname, "tunnel.trycloudflare.com")
  assert.equal(u.port, "443")
  assert.equal(u.searchParams.get("security"), "tls")
  assert.equal(u.searchParams.get("sni"), "tunnel.trycloudflare.com")
  assert.equal(u.searchParams.get("type"), "ws")
  assert.equal(u.searchParams.get("path"), "/local-ws")
  assert.equal(u.searchParams.get("host"), "tunnel.trycloudflare.com")
})

test("未设置 publicHost 时链接使用占位符并给出提示", () => {
  const s = summarizeConfig(sample, { publicHost: "", tunnelHost: "" })
  const reality = s.links.find((l) => l.inboundTag === "reality-443")
  assert.equal(reality.host, "<服务器地址>")
  assert.ok(s.notes.some((n) => n.includes("publicHost")))
})

test("Reality 缺少 publicKey 时跳过链接并提示", () => {
  const cfg = JSON.parse(JSON.stringify(sample))
  delete cfg.inbounds[0].streamSettings.realitySettings.publicKey
  const s = summarizeConfig(cfg, { publicHost: "vps.example.com" })
  assert.equal(s.links.some((l) => l.inboundTag === "reality-443"), false)
  assert.ok(s.notes.some((n) => n.includes("publicKey")))
})

test("非法 JSON / 非对象配置返回错误", () => {
  assert.equal(parseConfigText("{").ok, false)
  assert.match(parseConfigText("{").error, /JSON 解析失败/)
  assert.equal(parseConfigText("[]").ok, false)
  assert.equal(parseConfigText("").ok, false)
})

test("解析 xray x25519 输出的 PublicKey", () => {
  const out = [
    "PrivateKey: aEVcWhGBs1DsewXNunxXpcRboLO_GJmskzR8ZbIukVk",
    "Password (PublicKey): _O-GrzVoVxDoWnjqtC9yJQpoKnS9kGQiUh09_ysO9wE",
    "Hash32: _H8w59UHjCisoHDygVQukYW7MeI2AvuQZJm6n3OL2pc",
  ].join("\n")
  assert.equal(parseX25519PublicKey(out), "_O-GrzVoVxDoWnjqtC9yJQpoKnS9kGQiUh09_ysO9wE")
  assert.equal(parseX25519PublicKey("PrivateKey: abc\nHash32: def"), "")
})
