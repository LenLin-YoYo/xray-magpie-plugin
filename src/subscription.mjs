// Clash / Mihomo 多节点订阅入口。
//
// 单条 vless:// 只是「一个节点」的分享链接，Clash 不能把它当配置导入。
// 这里在插件宿主里起一个只监听回环地址的小 HTTP 服务：
//   GET /clash/<token>.yaml  始终返回完整的 Clash / Mihomo YAML（包含全部节点）
//   GET /i/<token>           Clash 客户端来拉 -> 返回 YAML
//                            浏览器（系统相机扫码）打开 -> 返回引导页，
//                            自动唤起 clash://install-config?url=<YAML 地址>
//
// token 是随机生成的访问凭据，持久化在 magpie 配置目录下，不写进日志。
// 公网暴露交给已有的 cloudflared 命名隧道（反代到 127.0.0.1:<port>），
// 插件本身不监听公网地址。

import { randomBytes } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import http from "node:http"
import { join } from "node:path"

import { stateDirFor } from "./store.mjs"

const TOKEN_RE = /^[a-f0-9]{32}$/
const MAX_RETRIES = 20

function ensureDir(dir) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch {}
}

export function ensureSubscriptionToken(cfgDir) {
  const dir = stateDirFor(cfgDir)
  ensureDir(dir)
  const file = join(dir, "subscription.json")
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"))
    if (raw && typeof raw.token === "string" && TOKEN_RE.test(raw.token)) return raw.token
  } catch {}
  const token = randomBytes(16).toString("hex")
  try {
    writeFileSync(file, JSON.stringify({ token, createdAt: new Date().toISOString() }) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    })
    try {
      chmodSync(file, 0o600)
    } catch {}
  } catch {}
  return token
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])
}

function jsonForScript(v) {
  return JSON.stringify(String(v)).replace(/</g, "\\u003c")
}

function isBrowserNavigation(req) {
  const ua = String(req.headers["user-agent"] || "")
  const accept = String(req.headers["accept"] || "")
  return ua.startsWith("Mozilla/5.0") && accept.includes("text/html")
}

function baseUrlFor(req, configuredBase) {
  const configured = String(configuredBase || "").trim().replace(/\/+$/, "")
  if (configured) return configured
  const host = String(req.headers.host || "").trim()
  if (!host) return ""
  const proto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0].trim() || "https"
  return `${proto}://${host}`.replace(/\/+$/, "")
}

function sendText(res, status, text, extraHeaders = {}) {
  const body = Buffer.from(text, "utf8")
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    ...extraHeaders,
  })
  res.end(body)
}

function sendYaml(req, res, getYaml) {
  let yaml = ""
  try {
    yaml = String(getYaml() || "")
  } catch {
    yaml = ""
  }
  if (!yaml) {
    sendText(res, 503, "Clash 配置尚未就绪，请稍后再试。\n")
    return
  }
  const body = Buffer.from(yaml, "utf8")
  res.writeHead(200, {
    "Content-Type": "text/yaml; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "Content-Disposition": 'attachment; filename="xray-magpie.yaml"',
    "Profile-Title": "xray-magpie",
    "profile-update-interval": "24",
  })
  if (req.method === "HEAD") {
    res.end()
    return
  }
  res.end(body)
}

function sendImportPage(req, res, token, getBaseUrl) {
  const base = baseUrlFor(req, getBaseUrl())
  const yamlUrl = base ? `${base}/clash/${token}.yaml` : ""
  const schemeUrl = yamlUrl ? `clash://install-config?url=${encodeURIComponent(yamlUrl)}` : ""
  const html = `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>导入 Clash 配置</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background: #f6f7fb; color: #111827; }
  main { max-width: 560px; margin: 0 auto; padding: 28px 18px; }
  .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 18px; box-shadow: 0 8px 30px rgba(17, 24, 39, .06); }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { font-size: 13px; line-height: 1.6; color: #4b5563; }
  .btn { display: inline-block; margin: 12px 0 6px; padding: 10px 16px; border-radius: 8px; background: #2563eb; color: #fff; text-decoration: none; font-weight: 600; font-size: 14px; }
  .btn.secondary { background: #f3f4f6; color: #111827; border: 1px solid #d1d5db; }
  code { display: block; margin-top: 10px; padding: 10px; border-radius: 8px; background: #f3f4f6; font-size: 12px; word-break: break-all; color: #111827; }
  .small { font-size: 12px; color: #6b7280; }
</style>
</head>
<body>
<main>
  <div class="card">
    <h1>Xray · Clash / Mihomo 多节点配置</h1>
    <p>正在尝试打开 Clash 导入配置。如果应用没有自动弹出，请点击下面的按钮。</p>
    ${schemeUrl ? `<a class="btn" href="${escapeHtml(schemeUrl)}">打开 Clash 导入</a>` : ""}
    ${yamlUrl ? `<a class="btn secondary" href="${escapeHtml(yamlUrl)}?download=1">下载 YAML</a>` : ""}
    <p class="small">也可以把下面的订阅地址复制到 Clash 的「从 URL 导入」：</p>
    <code>${escapeHtml(yamlUrl)}</code>
    <p class="small">二维码里已经包含全部节点；之后在客户端刷新订阅即可更新。</p>
  </div>
</main>
${schemeUrl ? `<script>setTimeout(function(){ location.href = ${jsonForScript(schemeUrl)}; }, 350);</script>` : ""}
</body>
</html>
`
  const body = Buffer.from(html, "utf8")
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
  })
  if (req.method === "HEAD") {
    res.end()
    return
  }
  res.end(body)
}

export function createSubscriptionHandler({ token, getYaml, getBaseUrl }) {
  return (req, res) => {
    try {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendText(res, 405, "Method Not Allowed\n", { Allow: "GET, HEAD" })
        return
      }
      const url = new URL(req.url || "/", "http://127.0.0.1")
      const path = url.pathname

      const yamlMatch = /^\/clash\/([a-f0-9]{32})\.yaml$/.exec(path)
      if (yamlMatch) {
        if (yamlMatch[1] !== token) {
          sendText(res, 404, "Not Found\n")
          return
        }
        sendYaml(req, res, getYaml)
        return
      }

      const importMatch = /^\/i\/([a-f0-9]{32})$/.exec(path)
      if (importMatch) {
        if (importMatch[1] !== token) {
          sendText(res, 404, "Not Found\n")
          return
        }
        if (isBrowserNavigation(req)) {
          sendImportPage(req, res, token, getBaseUrl)
        } else {
          sendYaml(req, res, getYaml)
        }
        return
      }

      sendText(res, 404, "Not Found\n")
    } catch {
      try {
        sendText(res, 500, "Internal Server Error\n")
      } catch {}
    }
  }
}

export function startSubscriptionServer({
  port,
  host = "127.0.0.1",
  token,
  getYaml,
  getBaseUrl,
  log,
  onListening,
  onError,
}) {
  let stopped = false
  let server = null
  let retryTimer = null
  let attempts = 0
  let actualPort = 0
  let lastError = ""
  let resolveReady
  const ready = new Promise((resolve) => {
    resolveReady = resolve
  })

  const handler = createSubscriptionHandler({ token, getYaml, getBaseUrl })

  function stopServer() {
    if (!server) return
    const old = server
    server = null
    try {
      old.close()
    } catch {}
    try {
      if (typeof old.closeAllConnections === "function") old.closeAllConnections()
    } catch {}
  }

  function listen() {
    if (stopped) return
    const s = http.createServer(handler)
    server = s
    s.on("error", (err) => {
      if (stopped) return
      if (server === s) server = null
      try {
        s.close()
      } catch {}
      const msg = String((err && err.message) || err)
      lastError = msg
      if (err && err.code === "EADDRINUSE" && attempts < MAX_RETRIES) {
        attempts += 1
        try {
          log && log("warn", `Clash 订阅端口 ${port} 暂被占用，稍后重试（${attempts}/${MAX_RETRIES}）`)
        } catch {}
        retryTimer = setTimeout(listen, 1000)
        return
      }
      try {
        log && log("error", `Clash 订阅服务启动失败（端口 ${port}）：${msg}`)
      } catch {}
      try {
        onError && onError(msg)
      } catch {}
    })
    s.listen(port, host, () => {
      if (stopped) {
        try {
          s.close()
        } catch {}
        return
      }
      attempts = 0
      lastError = ""
      const addr = s.address()
      actualPort = addr && typeof addr === "object" ? addr.port : port
      try {
        log && log("info", `Clash 订阅服务已监听 ${host}:${actualPort}`)
      } catch {}
      try {
        onListening && onListening(actualPort)
      } catch {}
      resolveReady(actualPort)
    })
  }

  listen()

  return {
    ready,
    get port() {
      return actualPort
    },
    get error() {
      return lastError
    },
    close() {
      stopped = true
      if (retryTimer) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
      stopServer()
    },
  }
}
