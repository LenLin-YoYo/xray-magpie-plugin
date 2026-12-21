// 把生成的 VLESS 链接转换成 Clash / Mihomo 配置（YAML）。
// 仅用于面板一键复制；不写文件、不联网。

function isScalar(v) {
  return v === null || v === undefined || typeof v === "string" || typeof v === "number" || typeof v === "boolean"
}

function yamlScalar(v) {
  if (v === null || v === undefined) return "null"
  if (typeof v === "boolean") return v ? "true" : "false"
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "null"
  return JSON.stringify(String(v))
}

function yamlKey(k) {
  return /^[A-Za-z0-9_.-]+$/.test(k) ? k : JSON.stringify(String(k))
}

function dumpValue(val, indent) {
  const pad = " ".repeat(indent)
  if (Array.isArray(val)) {
    if (!val.length) return `${pad}[]\n`
    let out = ""
    for (const item of val) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const entries = Object.entries(item)
        if (!entries.length) {
          out += `${pad}- {}\n`
          continue
        }
        const [k0, v0] = entries[0]
        if (isScalar(v0)) {
          out += `${pad}- ${yamlKey(k0)}: ${yamlScalar(v0)}\n`
          for (const [k, v] of entries.slice(1)) out += dumpKey(k, v, indent + 2)
        } else {
          out += `${pad}-\n`
          for (const [k, v] of entries) out += dumpKey(k, v, indent + 2)
        }
      } else {
        out += `${pad}- ${yamlScalar(item)}\n`
      }
    }
    return out
  }
  if (val && typeof val === "object") {
    let out = ""
    for (const [k, v] of Object.entries(val)) out += dumpKey(k, v, indent)
    return out
  }
  return `${pad}${yamlScalar(val)}\n`
}

function dumpKey(k, v, indent) {
  const pad = " ".repeat(indent)
  if (isScalar(v)) return `${pad}${yamlKey(k)}: ${yamlScalar(v)}\n`
  if (Array.isArray(v)) {
    if (!v.length) return `${pad}${yamlKey(k)}: []\n`
    return `${pad}${yamlKey(k)}:\n` + dumpValue(v, indent + 2)
  }
  if (v && typeof v === "object") {
    if (!Object.keys(v).length) return `${pad}${yamlKey(k)}: {}\n`
    return `${pad}${yamlKey(k)}:\n` + dumpValue(v, indent + 2)
  }
  return `${pad}${yamlKey(k)}: null\n`
}

export function yamlStringify(value) {
  return dumpValue(value, 0).replace(/\n$/, "")
}

function decodePart(s) {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

function clashProxyFromLink(link, index, usedNames) {
  if (!link || typeof link.uri !== "string" || !link.uri.startsWith("vless://")) return null
  let u
  try {
    u = new URL(link.uri)
  } catch {
    return null
  }
  const p = u.searchParams
  const security = String(p.get("security") || "none").toLowerCase()
  const network = String(p.get("type") || link.network || "tcp").toLowerCase()
  const host = String(u.hostname || link.host || "").replace(/^\[|\]$/g, "")
  if (!host || host.includes("<") || host.includes(">")) return null
  const port = Number(u.port || link.port || 0)
  if (!Number.isFinite(port) || port <= 0 || port > 65535) return null
  const uuid = decodePart(u.username || "")
  if (!uuid) return null

  let name = String(link.label || link.inboundTag || `vless-${index + 1}`).trim() || `vless-${index + 1}`
  if (usedNames.has(name)) {
    let n = 2
    while (usedNames.has(`${name}-${n}`)) n++
    name = `${name}-${n}`
  }
  usedNames.add(name)

  const proxy = {
    name,
    type: "vless",
    server: host,
    port,
    uuid,
    network,
    tls: security === "tls" || security === "reality",
    udp: true,
  }
  const flow = String(p.get("flow") || "").trim()
  if (flow) proxy.flow = flow
  const sni = String(p.get("sni") || "").trim()
  if (sni && (security === "tls" || security === "reality")) proxy.servername = sni
  const fp = String(p.get("fp") || "").trim()
  if (fp && (security === "tls" || security === "reality")) proxy["client-fingerprint"] = fp
  const alpn = String(p.get("alpn") || "").trim()
  if (alpn && security === "tls") proxy.alpn = alpn.split(",").map((s) => s.trim()).filter(Boolean)

  if (security === "reality") {
    const pbk = String(p.get("pbk") || "").trim()
    if (!pbk) return null
    const opts = { "public-key": pbk }
    const sid = String(p.get("sid") || "").trim()
    if (sid) opts["short-id"] = sid
    proxy["reality-opts"] = opts
  }

  if (network === "ws") {
    const wsOpts = { path: String(p.get("path") || "/") }
    const wsHost = String(p.get("host") || "").trim()
    if (wsHost) wsOpts.headers = { Host: wsHost }
    proxy["ws-opts"] = wsOpts
  } else if (network === "grpc") {
    const serviceName = String(p.get("serviceName") || "").trim()
    if (serviceName) proxy["grpc-opts"] = { "grpc-service-name": serviceName }
  } else if (network === "httpupgrade" || network === "xhttp" || network === "splithttp") {
    const opts = {}
    const path = String(p.get("path") || "").trim()
    if (path) opts.path = path
    const h = String(p.get("host") || "").trim()
    if (h) opts.headers = { Host: h }
    if (Object.keys(opts).length) proxy["http-opts"] = opts
  }
  return proxy
}

export function buildClashConfig(links) {
  const usedNames = new Set()
  const proxies = []
  const list = Array.isArray(links) ? links : []
  list.forEach((link, i) => {
    const p = clashProxyFromLink(link, i, usedNames)
    if (p) proxies.push(p)
  })
  if (!proxies.length) return ""

  const names = proxies.map((p) => p.name)
  const config = {
    "mixed-port": 7890,
    "allow-lan": false,
    mode: "rule",
    "log-level": "info",
    proxies,
    "proxy-groups": [{ name: "PROXY", type: "select", proxies: names }],
    rules: ["MATCH,PROXY"],
  }
  return yamlStringify(config) + "\n"
}
