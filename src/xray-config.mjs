// Xray 配置的解析、概览与 VLESS 客户端链接生成。
// 只读取配置，不修改任何东西；所有解析失败都以返回值表达，不抛异常。

import { buildClashConfig } from "./clash.mjs"

export function emptySummary() {
  return { inbounds: [], outbounds: [], links: [], notes: [], clashConfig: "" }
}

export function isLoopbackListen(listen) {
  const s = String(listen ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase()
  if (!s) return false
  if (s === "localhost" || s === "::1" || s === "0:0:0:0:0:0:0:1") return true
  if (s.startsWith("127.") || s.startsWith("::ffff:127.")) return true
  return false
}

function portOf(inbound) {
  const n = Number(inbound && inbound.port)
  if (!Number.isFinite(n) || n <= 0 || n > 65535 || Math.trunc(n) !== n) return null
  return n
}

function uriHost(host) {
  const h = String(host ?? "").trim()
  if (!h) return ""
  if (h.startsWith("[") || !h.includes(":")) return h
  return `[${h}]`
}

function headerHost(wsSettings) {
  const h = wsSettings && wsSettings.headers
  if (!h || typeof h !== "object") return ""
  return String(h.Host ?? h.host ?? "").trim()
}

function inboundTag(inbound, idx) {
  const tag = inbound && inbound.tag !== undefined && inbound.tag !== null ? String(inbound.tag).trim() : ""
  return tag || `inbound-${idx + 1}`
}

function buildInboundLinks(inbound, idx, { publicHost, tunnelHost }, warnings) {
  const protocol = String((inbound && inbound.protocol) || "").toLowerCase()
  if (protocol !== "vless") return { links: [], note: "", viaTunnel: false }

  const settings = (inbound && inbound.settings) || {}
  const clients = Array.isArray(settings.clients) ? settings.clients.filter((c) => c && typeof c === "object") : []
  if (!clients.length) {
    return { links: [], note: "没有 clients，未生成链接", viaTunnel: false }
  }

  const tag = inboundTag(inbound, idx)
  const stream = (inbound && inbound.streamSettings) || {}
  const network = String(stream.network || "tcp").toLowerCase()
  const security = String(stream.security || "none").toLowerCase()
  const listen = String((inbound && inbound.listen) || "").trim()
  const port = portOf(inbound)
  if (!port) {
    warnings.push(`入站 ${tag} 的 port 无效，跳过 VLESS 链接生成`)
    return { links: [], note: "端口无效，未生成链接", viaTunnel: false }
  }

  const loopback = isLoopbackListen(listen)
  let host = ""
  let outPort = port
  let viaTunnel = false

  if (loopback) {
    // 本地回环入站只有在「WS + security=none + 已有 Quick Tunnel 域名」时才可外连：
    // 客户端走 Cloudflare 边缘的 TLS/WSS，由隧道转到本机明文 WS。
    if (network === "ws" && security === "none" && tunnelHost) {
      host = tunnelHost
      outPort = 443
      viaTunnel = true
    } else {
      return { links: [], note: "本地回环入站，未生成外链", viaTunnel: false }
    }
  } else {
    host = publicHost || "<服务器地址>"
  }

  const effectiveSecurity = viaTunnel ? "tls" : security
  const paramsBase = { network, security: effectiveSecurity, stream, viaTunnel, tunnelHost }
  const links = []

  for (let ci = 0; ci < clients.length; ci++) {
    const client = clients[ci]
    const id = String(client.id ?? "").trim()
    if (!id) continue

    const params = new URLSearchParams()
    params.set("encryption", "none")
    const flow = String(client.flow ?? settings.flow ?? "").trim()
    if (flow) params.set("flow", flow)

    if (effectiveSecurity === "reality") {
      const rs = stream.realitySettings || {}
      const serverNames = Array.isArray(rs.serverNames) ? rs.serverNames.map((x) => String(x).trim()).filter(Boolean) : []
      const sni = String(rs.serverName || serverNames[0] || host).trim()
      const pbk = String(rs.publicKey || "").trim()
      if (!pbk) {
        warnings.push(`入站 ${tag} 使用 Reality 但缺少 publicKey，无法生成链接`)
        return { links: [], note: "缺少 Reality publicKey，未生成链接", viaTunnel }
      }
      const shortIds = Array.isArray(rs.shortIds) ? rs.shortIds : rs.shortId ? [rs.shortId] : []
      const sid = String(shortIds[0] ?? "").trim()
      const fp = String(rs.fingerprint || client.fingerprint || "chrome").trim() || "chrome"
      params.set("security", "reality")
      params.set("sni", sni)
      params.set("fp", fp)
      params.set("pbk", pbk)
      if (sid) params.set("sid", sid)
      if (rs.spiderX) params.set("spx", String(rs.spiderX))
      appendTransportParams(params, paramsBase)
    } else if (effectiveSecurity === "tls") {
      const ts = stream.tlsSettings || {}
      const sni = String(ts.serverName || (viaTunnel ? tunnelHost : host)).trim()
      const fp = String(ts.fingerprint || client.fingerprint || "chrome").trim() || "chrome"
      params.set("security", "tls")
      if (sni) params.set("sni", sni)
      params.set("fp", fp)
      if (Array.isArray(ts.alpn) && ts.alpn.length) params.set("alpn", ts.alpn.map(String).join(","))
      appendTransportParams(params, paramsBase)
    } else {
      params.set("security", "none")
      appendTransportParams(params, paramsBase)
    }

    const secLabel =
      effectiveSecurity === "reality"
        ? "Reality"
        : effectiveSecurity === "tls"
          ? viaTunnel
            ? "QuickTunnel"
            : "TLS"
          : "None"
    const label = `${tag}-${network.toUpperCase()}-${secLabel}${clients.length > 1 ? `-${ci + 1}` : ""}`
    const uri = `vless://${encodeURIComponent(id)}@${uriHost(host)}:${outPort}?${params.toString()}#${encodeURIComponent(label)}`
    links.push({
      inboundTag: tag,
      protocol,
      host,
      port: outPort,
      network,
      security: effectiveSecurity,
      viaTunnel,
      label,
      uri,
    })
  }

  const note = viaTunnel
    ? `经 Quick Tunnel（${tunnelHost}），客户端使用 TLS`
    : links.length
      ? ""
      : "没有可用的 client id，未生成链接"
  return { links, note, viaTunnel }
}

function appendTransportParams(params, { network, stream, viaTunnel, tunnelHost }) {
  params.set("type", network)
  if (network === "tcp") {
    const headerType = String(stream.tcpSettings?.header?.type || "").toLowerCase()
    params.set("headerType", headerType === "http" ? "http" : "none")
  } else if (network === "ws") {
    const ws = stream.wsSettings || {}
    const wsHost = headerHost(ws) || (viaTunnel ? tunnelHost : "")
    if (wsHost) params.set("host", wsHost)
    if (ws.path) params.set("path", String(ws.path))
  } else if (network === "grpc") {
    const grpc = stream.grpcSettings || {}
    if (grpc.serviceName) params.set("serviceName", String(grpc.serviceName))
    if (grpc.mode) params.set("mode", String(grpc.mode))
  } else if (network === "httpupgrade") {
    const hu = stream.httpupgradeSettings || {}
    const huHost = String(hu.host || "").trim() || (viaTunnel ? tunnelHost : "")
    if (huHost) params.set("host", huHost)
    if (hu.path) params.set("path", String(hu.path))
  } else if (network === "xhttp" || network === "splithttp") {
    const xs = stream.xhttpSettings || stream.splithttpSettings || {}
    if (xs.path) params.set("path", String(xs.path))
    if (xs.host) params.set("host", String(xs.host))
    if (xs.mode) params.set("mode", String(xs.mode))
  } else if (network === "kcp") {
    const kcp = stream.kcpSettings || {}
    if (kcp.seed) params.set("seed", String(kcp.seed))
    if (kcp.header?.type) params.set("headerType", String(kcp.header.type))
  }
}

export function summarizeConfig(config, opts = {}) {
  const publicHost = String(opts.publicHost ?? "").trim()
  const tunnelHost = String(opts.tunnelHost ?? "").trim()
  const summary = emptySummary()
  const warnings = summary.notes

  if (!config || typeof config !== "object" || Array.isArray(config)) return summary

  const rawInbounds = Array.isArray(config.inbounds) ? config.inbounds : []
  if (!rawInbounds.length) warnings.push("配置里没有 inbounds")
  let usedPlaceholder = false

  rawInbounds.forEach((inbound, idx) => {
    if (!inbound || typeof inbound !== "object") return
    const tag = inboundTag(inbound, idx)
    const protocol = String(inbound.protocol || "").trim()
    const listenRaw = String(inbound.listen || "").trim()
    const listen = listenRaw || "0.0.0.0"
    const port = portOf(inbound)
    const stream = inbound.streamSettings || {}
    const network = String(stream.network || "tcp").toLowerCase()
    const security = String(stream.security || "none").toLowerCase()
    const clients = Array.isArray(inbound.settings?.clients) ? inbound.settings.clients.length : 0
    const loopback = isLoopbackListen(listenRaw)

    const built = buildInboundLinks(inbound, idx, { publicHost, tunnelHost }, warnings)
    for (const l of built.links) {
      summary.links.push(l)
      if (l.host === "<服务器地址>") usedPlaceholder = true
    }

    let linkNote = built.note
    if (protocol.toLowerCase() !== "vless") linkNote = linkNote || "非 VLESS，未生成链接"
    if (loopback && built.viaTunnel) linkNote = built.note

    summary.inbounds.push({
      index: idx,
      tag,
      protocol: protocol || "?",
      listen,
      port: port ?? null,
      portRaw: inbound.port ?? null,
      network,
      security,
      clientCount: clients,
      loopback,
      linkCount: built.links.length,
      viaTunnel: built.viaTunnel,
      linkNote,
    })
  })

  const rawOutbounds = Array.isArray(config.outbounds) ? config.outbounds : []
  summary.outbounds = rawOutbounds
    .filter((o) => o && typeof o === "object")
    .map((o, idx) => ({
      tag: String(o.tag ?? `outbound-${idx + 1}`),
      protocol: String(o.protocol ?? "?"),
    }))

  if (usedPlaceholder) {
    warnings.unshift("未设置公网地址（插件选项 publicHost），链接中的服务器地址是占位符 <服务器地址>")
  }

  summary.clashConfig = buildClashConfig(summary.links)
  return summary
}

export function parseConfigText(text, opts = {}) {
  const raw = typeof text === "string" ? text : ""
  if (!raw.trim()) {
    return { ok: false, error: "配置文件为空", config: null, summary: emptySummary() }
  }
  let config
  try {
    config = JSON.parse(raw)
  } catch (e) {
    return {
      ok: false,
      error: `JSON 解析失败：${(e && e.message) || e}`,
      config: null,
      summary: emptySummary(),
    }
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return { ok: false, error: "配置根节点必须是 JSON 对象", config: null, summary: emptySummary() }
  }
  return { ok: true, error: "", config, summary: summarizeConfig(config, opts) }
}
