// 插件页面（沙盒 iframe：没有 fetch / WebSocket，只能读自己的文件 + magpie bridge）。
//
// 状态：宿主把快照写到 page/state.js（window.__XRAY_MAGPIE_PLUGIN_STATE__ = {...}），
// 这里用 <script src="state.js?t=..."> 轮询读取。
// 配置/命令：通过 magpie.options.get/set 读写本插件在 plugins.json 里的 options，
// 命令写在 options.cmd = { id, action, ... }，宿主按 id 去重执行。

const $ = (id) => document.getElementById(id)
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])

const ACTION_LABEL = {
  start: "启动服务",
  stop: "停止服务",
  restart: "重启服务",
  validate: "校验配置",
  applyConfig: "保存配置",
  restoreBackup: "恢复备份",
  refreshLogs: "刷新日志",
}

let currentState = null
let optsCache = null
let optsLoaded = false
let optsDirty = false
let editorDirty = false
let loadedConfigText = null
let pendingCmdId = null
let pendingCmdAction = null
let restoreArmed = false
let restoreTimer = null
let lastQrSignature = null
let lastClashSubSignature = null

function fmtBytes(n) {
  const v = Number(n) || 0
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
  return `${(v / 1024 / 1024).toFixed(2)} MB`
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  if (d) return `${d}天 ${h}小时`
  if (h) return `${h}小时 ${m}分`
  if (m) return `${m}分 ${r}秒`
  return `${r}秒`
}

function fmtTime(v) {
  if (!v) return "—"
  const d = new Date(v)
  if (Number.isNaN(d.getTime())) return String(v)
  const p = (x) => String(x).padStart(2, "0")
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function fmtDateTime(v) {
  if (!v) return "—"
  const d = new Date(v)
  if (Number.isNaN(d.getTime())) return String(v)
  const p = (x) => String(x).padStart(2, "0")
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function parseXrayVersion(text) {
  const s = String(text || "").trim()
  if (!s) return ""
  const m = /Xray\s+([0-9][0-9A-Za-z._-]*)/i.exec(s)
  return m ? m[1] : s
}

function nextId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function currentOptions() {
  return optsCache || (currentState && currentState.options) || {}
}

// ---- bridge 选项 ----

async function loadOptions(force = false) {
  if (!window.magpie || typeof window.magpie.options?.get !== "function") return
  if (optsDirty && !force) return
  try {
    const opts = (await window.magpie.options.get()) || {}
    optsCache = opts
    if (!optsLoaded || !optsDirty) {
      fillOptions(opts)
      optsLoaded = true
    }
  } catch {}
}

function fillOptions(o) {
  $("optConfigPath").value = o.configPath ?? ""
  $("optServiceName").value = o.serviceName ?? "xray.service"
  $("optXrayBin").value = o.xrayBin ?? "/usr/local/bin/xray"
  $("optPublicHost").value = o.publicHost ?? ""
  $("optTunnelEndpoint").value = o.tunnelUrlEndpoint ?? ""
  $("optLogLines").value = o.logLines ?? 20
  $("optSubscriptionPort").value = o.subscriptionPort ?? 18080
  $("optSubscriptionBase").value = o.subscriptionBase ?? ""
  optsDirty = false
}

function collectOptions() {
  const configPath = $("optConfigPath").value.trim()
  const serviceName = $("optServiceName").value.trim()
  const xrayBin = $("optXrayBin").value.trim()
  const publicHost = $("optPublicHost").value.trim()
  const tunnelUrlEndpoint = $("optTunnelEndpoint").value.trim()
  const rawLines = Number($("optLogLines").value)
  const subscriptionBase = $("optSubscriptionBase").value.trim().replace(/\/+$/, "")
  const rawSubPort = Number($("optSubscriptionPort").value)
  if (!configPath.startsWith("/")) return { error: "Xray 配置路径必须是绝对路径" }
  if (!/^[A-Za-z0-9_.@-]+$/.test(serviceName)) return { error: "服务名只能包含字母、数字、点、下划线、@、-" }
  if (!xrayBin) return { error: "Xray 可执行文件不能为空" }
  if (tunnelUrlEndpoint && !/^https?:\/\//i.test(tunnelUrlEndpoint)) {
    return { error: "Quick Tunnel 地址接口必须以 http:// 或 https:// 开头（留空关闭）" }
  }
  if (!Number.isFinite(rawLines) || rawLines < 0 || rawLines > 100) {
    return { error: "日志行数需在 0–100 之间" }
  }
  if (subscriptionBase && !/^https?:\/\//i.test(subscriptionBase)) {
    return { error: "Clash 订阅公网地址必须以 http:// 或 https:// 开头（留空关闭）" }
  }
  if (!Number.isFinite(rawSubPort) || rawSubPort < 1 || rawSubPort > 65535) {
    return { error: "Clash 订阅本地端口需在 1–65535 之间" }
  }
  const base = { ...(optsCache || {}) }
  delete base.cmd
  return {
    value: {
      ...base,
      configPath,
      serviceName,
      xrayBin,
      publicHost,
      tunnelUrlEndpoint,
      logLines: Math.trunc(rawLines),
      subscriptionBase,
      subscriptionPort: Math.trunc(rawSubPort),
    },
  }
}

async function writeOptions(next, note, msgId) {
  const msgEl = msgId ? $(msgId) : null
  if (!window.magpie || typeof window.magpie.options?.set !== "function") {
    if (msgEl) msgEl.textContent = "当前页面没有 magpie bridge，无法保存"
    else $("cmdResult").textContent = "当前页面没有 magpie bridge，无法发送命令"
    return false
  }
  if (msgEl) msgEl.textContent = note || "已保存，正在应用…"
  try {
    await window.magpie.options.set(next)
    optsCache = next
    if (msgEl) msgEl.textContent = note || "已保存，正在应用…"
    setTimeout(loadState, 1000)
    setTimeout(loadState, 2500)
    return true
  } catch (e) {
    if (msgEl) msgEl.textContent = `保存失败：${e?.message ?? e}`
    else $("cmdResult").textContent = `发送失败：${e?.message ?? e}`
    return false
  }
}

function updateButtons() {
  const pending = Boolean(pendingCmdId)
  const hasBackups = Boolean(currentState && currentState.xray && currentState.xray.backups && currentState.xray.backups.length)
  $("toggleBtn").disabled = pending
  $("restartBtn").disabled = pending
  $("applyBtn").disabled = pending
  $("validateBtn").disabled = pending
  $("refreshLogsBtn").disabled = pending
  $("saveOptsBtn").disabled = pending
  $("restoreBackupBtn").disabled = pending || !hasBackups
}

async function sendCmd(extra, note, msgId) {
  if (pendingCmdId) {
    if (msgId) $(msgId).textContent = "已有操作进行中…"
    return false
  }
  const base = { ...currentOptions() }
  delete base.cmd
  const id = nextId()
  const next = { ...base, cmd: { id, ...extra } }
  pendingCmdId = id
  pendingCmdAction = extra.action
  updateButtons()
  if (!msgId) $("cmdResult").textContent = note || "已发送…"
  const ok = await writeOptions(next, note, msgId)
  if (!ok) {
    pendingCmdId = null
    pendingCmdAction = null
    updateButtons()
  }
  return ok
}

// ---- 渲染 ----

function linkRole(link) {
  const host = link.host || "服务器"
  const port = link.port ?? "?"
  const network = String(link.network || "").toLowerCase()
  const security = String(link.security || "").toLowerCase()
  if (link.viaTunnel) {
    return {
      key: "fallback",
      rank: 3,
      badge: "兜底",
      badgeClass: "gray",
      short: "Quick Tunnel · 前两个都不通时再用",
      desc: `经 Cloudflare Quick Tunnel（${host}:${port}）转发；直连入口都不通时再用，速度较慢，临时域名可能变化。`,
    }
  }
  if (security === "reality") {
    return {
      key: "primary",
      rank: 1,
      badge: "推荐主用",
      badgeClass: "green",
      short: "Reality 直连 · 优先用",
      desc: `直连 ${host}:${port}，${network.toUpperCase()} + Reality 伪装；延迟最低、最稳定，优先扫这个。`,
    }
  }
  if (network === "ws" && security === "tls") {
    return {
      key: "backup",
      rank: 2,
      badge: "备用",
      badgeClass: "amber",
      short: "WS-TLS 直连 · 主用失败再用",
      desc: `直连 ${host}:${port}，WebSocket + TLS；主用入口连不上或客户端偏好 WS 时再用。`,
    }
  }
  return {
    key: "other",
    rank: 4,
    badge: "其他",
    badgeClass: "gray",
    short: `${network.toUpperCase()} / ${security.toUpperCase()}`,
    desc: `直连 ${host}:${port}，${network.toUpperCase()} / ${security.toUpperCase()}。`,
  }
}

function renderClashSubscription(sub) {
  const el = $("clashSubCard")
  const s = sub || {}
  const sig = [s.available ? "1" : "0", s.baseConfigured ? "1" : "0", s.yamlReady ? "1" : "0", s.importUrl || "", s.yamlUrl || "", s.error || ""].join("\u0000")
  if (sig === lastClashSubSignature) return
  lastClashSubSignature = sig

  if (!s.available) {
    let msg = "还没有生成 Clash 多节点配置。"
    if (!s.baseConfigured) msg = "尚未配置「Clash 订阅公网地址」。请在下方插件选项填写公网地址（例如 https://sub.lin68.kdns.fr），并由隧道/反代指向本机订阅端口。"
    else if (!s.yamlReady) msg = "当前没有可生成的 Clash 配置（请确认 Xray 配置里至少有可用的 VLESS 入站）。"
    if (s.error) msg = `Clash 订阅服务启动失败：${s.error}`
    el.innerHTML = `<div class="qr-card-head"><div class="qr-title-row"><span class="qr-title">Clash / Mihomo 多节点配置</span></div><div class="qr-desc small muted">${esc(msg)}</div></div>`
    return
  }

  const qr = s.qrSvg || `<span class="small muted">无法生成二维码</span>`
  el.innerHTML = `<div class="clash-sub-grid">
    <div class="qr-box">${qr}</div>
    <div class="clash-sub-info">
      <div class="qr-title-row">
        <span class="qr-title">扫码导入全部节点</span>
        <span class="badge green">Clash 用这个</span>
      </div>
      <div class="qr-desc small muted">二维码内容是订阅入口，不是单条节点链接。Clash 客户端内扫码会直接拉取包含全部节点的 YAML；手机系统相机扫码会打开引导页并唤起 Clash Verge 等客户端。</div>
      <pre class="code qr-uri">${esc(s.importUrl || "")}</pre>
      <div class="qr-actions">
        <button type="button" class="mini" data-copy-sub="1">复制订阅地址</button>
        <button type="button" class="mini" data-copy-scheme="1">复制 Clash Verge 导入链接</button>
      </div>
      <div class="small muted">订阅地址含访问令牌，请勿公开分享。</div>
      ${s.error ? `<div class="small" style="color:var(--red)">${esc(s.error)}</div>` : ""}
    </div>
  </div>`
}

function renderQrList(links) {
  const el = $("qrList")
  const guideEl = $("qrGuide")
  const list = Array.isArray(links) ? links : []
  const items = list
    .map((link, idx) => ({ link, idx, role: linkRole(link) }))
    .sort((a, b) => a.role.rank - b.role.rank || a.idx - b.idx)
  const sig = items
    .map(({ link, role }) =>
      [link.label || "", link.uri || "", link.host || "", link.port ?? "", link.network || "", link.security || "", link.viaTunnel ? "1" : "0", role.key].join("\u0000")
    )
    .join("\n")
  if (sig === lastQrSignature) return
  lastQrSignature = sig
  if (!items.length) {
    guideEl.innerHTML = ""
    el.innerHTML = `<p class="muted small">没有可展示的 VLESS 链接。</p>`
    return
  }
  guideEl.innerHTML = `<div class="qr-guide-title">怎么选？</div>
    <div class="qr-guide-items">${items
      .map(
        ({ role }) => `<div class="qr-guide-item"><span class="badge ${role.badgeClass}">${esc(role.badge)}</span><span>${esc(role.short)}</span></div>`
      )
      .join("")}</div>
    <p class="small muted">平时只需要扫「推荐主用」那一个；能用就不用管另外两个。</p>`
  el.innerHTML = items
    .map(({ link: l, idx, role }) => {
      const title = l.label || l.inboundTag || `VLESS ${idx + 1}`
      const meta = `${l.host || ""}:${l.port ?? "?"} · ${l.network || ""}/${l.security || ""}`
      const qr = l.qrSvg
        ? l.qrSvg
        : `<span class="small muted">无法生成二维码</span>`
      return `<div class="qr-card ${role.key}">
        <div class="qr-card-head">
          <div class="qr-title-row">
            <span class="qr-title">${esc(title)}</span>
            <span class="badge ${role.badgeClass}">${esc(role.badge)}</span>
          </div>
          <div class="qr-meta small muted mono">${esc(meta)}</div>
          <div class="qr-desc small muted">${esc(role.desc)}</div>
        </div>
        <div class="qr-box">${qr}</div>
        <pre class="code qr-uri">${esc(l.uri || "")}</pre>
        <div class="qr-actions">
          <button type="button" class="mini" data-copy-uri="${idx}">复制链接</button>
        </div>
      </div>`
    })
    .join("")
}

function renderInboundTable(summary) {
  const el = $("inboundTable")
  const rows = (summary && summary.inbounds) || []
  if (!rows.length) {
    el.innerHTML = `<p class="muted small">没有入站。</p>`
    return
  }
  el.innerHTML = `<table>
    <thead><tr><th>标签</th><th>协议</th><th>监听</th><th>网络 / 安全</th><th>客户端</th><th>链接</th></tr></thead>
    <tbody>${rows
      .map((r) => {
        const linkText =
          r.linkCount > 0
            ? `已生成 ${r.linkCount} 条${r.viaTunnel ? "（经隧道）" : ""}`
            : r.linkNote || "—"
        return `<tr>
          <td>${esc(r.tag)}</td>
          <td>${esc(r.protocol)}</td>
          <td class="mono">${esc(r.listen)}:${esc(r.port ?? r.portRaw ?? "?")}</td>
          <td>${esc(r.network)} / ${esc(r.security)}</td>
          <td>${esc(r.clientCount)}</td>
          <td>${esc(linkText)}</td>
        </tr>`
      })
      .join("")}</tbody></table>`
}

function renderBackups(backups) {
  const el = $("backupList")
  if (!backups || !backups.length) {
    el.innerHTML = `<p class="muted small">暂无备份。</p>`
    return
  }
  el.innerHTML = backups
    .map(
      (b, i) =>
        `<div class="small mono">${i === 0 ? "最新 · " : ""}${esc(b.name)} · ${esc(fmtDateTime(b.mtime))} · ${esc(fmtBytes(b.size))}</div>`
    )
    .join("")
}

function render(state) {
  if (!state) return
  currentState = state

  const service = state.service || {}
  const active = Boolean(service.active)
  const xray = state.xray || {}
  const summary = xray.summary || { inbounds: [], outbounds: [], links: [], notes: [] }
  const links = summary.links || []
  const backups = xray.backups || []
  const logs = xray.logs || []

  const badge = $("stateBadge")
  if (active) {
    badge.className = "badge green"
    badge.textContent = "运行中"
  } else if (service.loadState === "not-found") {
    badge.className = "badge amber"
    badge.textContent = "未安装"
  } else if (service.state === "failed") {
    badge.className = "badge red"
    badge.textContent = "失败"
  } else {
    badge.className = "badge gray"
    badge.textContent = "已停止"
  }

  $("subtitle").textContent = `v${state.version || "?"} · 状态更新于 ${fmtTime(state.updatedAt)}`

  const errBox = $("errorBox")
  if (state.error) {
    errBox.textContent = state.error
    errBox.classList.remove("hidden")
  } else {
    errBox.textContent = ""
    errBox.classList.add("hidden")
  }

  $("stState").textContent = active
    ? `运行中${service.subState && service.subState !== "running" ? " · " + service.subState : ""}`
    : service.loadState === "not-found"
      ? "未安装"
      : service.state === "failed"
        ? "失败"
        : "已停止"
  $("stPid").textContent = active && service.pid ? String(service.pid) : "—"
  $("stUptime").textContent = active ? fmtDuration(service.uptimeSec) : "—"
  $("stVersion").textContent = parseXrayVersion(xray.version) || "—"
  $("stVersion").title = xray.version || xray.versionError || ""
  $("stPorts").textContent = summary.inbounds.length
    ? summary.inbounds.map((i) => i.port ?? i.portRaw ?? "?").join(", ")
    : "—"
  $("stCounts").textContent =
    summary.inbounds.length || summary.outbounds.length
      ? `${summary.inbounds.length} 入站 · ${summary.outbounds.length} 出站`
      : "—"
  $("stConfig").textContent = xray.exists
    ? xray.jsonOk
      ? `JSON 正常 · ${fmtBytes(xray.size)}`
      : "JSON 解析失败"
    : "文件不存在"
  $("stConfigMtime").textContent = xray.exists ? fmtDateTime(xray.mtime) : "—"
  $("stConfigPath").textContent = xray.configPath || "—"

  $("toggleBtn").textContent = active ? "停止服务" : "启动服务"

  $("configMeta").textContent = xray.exists
    ? `${xray.jsonOk ? "JSON 正常" : "JSON 解析失败"} · ${fmtBytes(xray.size)}${editorDirty ? " · 有未保存修改" : ""}`
    : "配置文件不存在"
  $("configMeta").title = xray.jsonError || ""

  if (!editorDirty) {
    const text = state.configText ?? ""
    if (text !== loadedConfigText) {
      $("configEditor").value = text
      loadedConfigText = text
    }
  }

  $("linksBox").textContent = links.length ? links.map((l) => l.uri).join("\n") : "—"
  const noteParts = []
  if (xray.tunnelHost) noteParts.push(`Quick Tunnel: ${xray.tunnelHost}`)
  for (const n of summary.notes || []) {
    if (n && !noteParts.includes(n)) noteParts.push(n)
  }
  $("linksNote").textContent = noteParts.length
    ? noteParts.join("；")
    : links.length
      ? `共 ${links.length} 条 VLESS 链接`
      : "没有生成可用的 VLESS 链接。"

  renderClashSubscription(summary.clashSubscription)
  renderQrList(links)
  renderInboundTable(summary)

  $("outboundList").textContent = summary.outbounds.length
    ? summary.outbounds.map((o) => `${o.tag} (${o.protocol})`).join(" · ")
    : "没有出站。"

  $("logsBox").textContent = logs.length ? logs.join("\n") : "（暂无日志）"
  $("logsError").textContent = xray.logError ? `读取日志失败：${xray.logError}` : ""

  renderBackups(backups)

  const c = state.lastCmd
  if (c) {
    const label = ACTION_LABEL[c.action] || c.action
    $("cmdResult").textContent = `${fmtTime(c.at)} · ${label} · ${c.ok ? "成功" : "失败"}${c.message ? "：" + c.message : ""}`
    if (pendingCmdId && String(c.id) === String(pendingCmdId)) {
      const action = pendingCmdAction
      const ok = c.ok
      pendingCmdId = null
      pendingCmdAction = null
      if (action === "applyConfig") {
        if (ok) {
          editorDirty = false
          const latest = state.configText ?? ""
          $("configEditor").value = latest
          loadedConfigText = latest
          $("msg").textContent = "配置已应用"
        } else {
          $("msg").textContent = "应用失败，配置未生效（详见上方操作结果）"
        }
      } else if (action === "validate") {
        $("msg").textContent = ok ? "配置校验通过" : "配置校验失败（详见上方操作结果）"
      } else if (action === "restoreBackup") {
        $("msg").textContent = ok ? "已恢复备份并重启服务" : "恢复备份失败（详见上方操作结果）"
      }
    }
  }

  const hb = []
  hb.push(active ? `PID ${service.pid} · 运行 ${fmtDuration(service.uptimeSec)}` : "服务未运行")
  hb.push(`日志 ${logs.length} 行`)
  hb.push(`备份 ${backups.length} 份`)
  if (xray.tunnelHost) hb.push(`Quick Tunnel: ${xray.tunnelHost}`)
  $("heartbeat").textContent = hb.join(" · ")

  updateButtons()
}

// ---- copy / state.js 读取 ----

async function copyText(text, okMsg, failMsg) {
  const setFeed = (m) => {
    $("cmdResult").textContent = m
  }
  try {
    if (window.magpie && typeof window.magpie.copy === "function") {
      await window.magpie.copy(text)
    } else {
      await navigator.clipboard.writeText(text)
    }
    setFeed(okMsg)
  } catch {
    try {
      const helper = $("copyHelper")
      helper.value = text
      helper.select()
      document.execCommand("copy")
      setFeed(okMsg)
    } catch {
      setFeed(failMsg)
    }
  }
}

let stateSeq = 0
function loadState() {
  const s = document.createElement("script")
  s.src = `state.js?t=${Date.now()}-${stateSeq++}`
  s.onload = () => {
    if (window.__XRAY_MAGPIE_PLUGIN_STATE__) render(window.__XRAY_MAGPIE_PLUGIN_STATE__)
    s.remove()
  }
  s.onerror = () => s.remove()
  document.head.appendChild(s)
}

// ---- 事件绑定 ----

function resetRestoreArmed() {
  restoreArmed = false
  if (restoreTimer) {
    clearTimeout(restoreTimer)
    restoreTimer = null
  }
  const btn = $("restoreBackupBtn")
  if (btn) btn.textContent = "恢复最近备份"
}

function bind() {
  $("configEditor").addEventListener("input", () => {
    editorDirty = true
    $("msg").textContent = "有未保存修改"
    const xray = (currentState && currentState.xray) || {}
    $("configMeta").textContent = xray.exists
      ? `${xray.jsonOk ? "JSON 正常" : "JSON 解析失败"} · ${fmtBytes(xray.size)} · 有未保存修改`
      : "有未保存修改"
  })

  $("optionsForm").addEventListener("input", () => {
    optsDirty = true
    $("optMsg").textContent = "有未保存修改"
  })

  $("applyBtn").addEventListener("click", () => {
    if (pendingCmdId) return
    const text = $("configEditor").value
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (e) {
      $("msg").textContent = `JSON 语法错误：${e?.message ?? e}`
      return
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      $("msg").textContent = "配置根节点必须是 JSON 对象"
      return
    }
    sendCmd({ action: "applyConfig", config: text }, "正在校验并应用配置…", "msg")
  })

  $("validateBtn").addEventListener("click", () => {
    sendCmd({ action: "validate", config: $("configEditor").value }, "正在校验配置…", "msg")
  })

  $("reloadBtn").addEventListener("click", () => {
    editorDirty = false
    const text = (currentState && currentState.configText) ?? ""
    $("configEditor").value = text
    loadedConfigText = text
    $("msg").textContent = "已重新载入配置文件"
    if (currentState) render(currentState)
  })

  $("toggleBtn").addEventListener("click", () => {
    const active = Boolean(currentState && currentState.service && currentState.service.active)
    sendCmd({ action: active ? "stop" : "start" }, active ? "正在停止服务…" : "正在启动服务…")
  })

  $("restartBtn").addEventListener("click", () => {
    sendCmd({ action: "restart" }, "正在重启服务…")
  })

  $("refreshLogsBtn").addEventListener("click", () => {
    sendCmd({ action: "refreshLogs" }, "正在刷新日志…")
  })

  $("saveOptsBtn").addEventListener("click", async () => {
    const got = collectOptions()
    if (got.error) {
      $("optMsg").textContent = got.error
      return
    }
    optsDirty = false
    const ok = await writeOptions(got.value, "已保存，插件正在重载…", "optMsg")
    if (!ok) optsDirty = true
  })

  $("restoreBackupBtn").addEventListener("click", () => {
    if (pendingCmdId) return
    const backups = (currentState && currentState.xray && currentState.xray.backups) || []
    if (!backups.length) {
      $("cmdResult").textContent = "没有可用的备份"
      return
    }
    if (!restoreArmed) {
      restoreArmed = true
      $("restoreBackupBtn").textContent = "再点一次确认恢复"
      if (restoreTimer) clearTimeout(restoreTimer)
      restoreTimer = setTimeout(resetRestoreArmed, 4000)
      return
    }
    resetRestoreArmed()
    const latest = backups[0]
    sendCmd({ action: "restoreBackup", backup: latest.name }, `正在恢复备份 ${latest.name}…`, "msg")
  })

  $("copyLinksBtn").addEventListener("click", () => {
    const summary =
      (currentState && currentState.xray && currentState.xray.summary) || { links: [] }
    const links = summary.links || []
    if (!links.length) {
      $("cmdResult").textContent = "没有可复制的链接"
      return
    }
    copyText(links.map((l) => l.uri).join("\n"), `已复制 ${links.length} 条 VLESS 链接`, "复制失败，请手动选中复制")
  })

  $("copyClashBtn").addEventListener("click", () => {
    const summary =
      (currentState && currentState.xray && currentState.xray.summary) || { links: [] }
    const yaml = summary.clashConfig || ""
    if (!yaml) {
      $("cmdResult").textContent = "没有可生成的 Clash 配置"
      return
    }
    copyText(yaml, "已复制 Clash 配置（保存为 .yaml 后导入）", "复制失败，请手动复制")
  })

  $("clashSubCard").addEventListener("click", (e) => {
    const target = e.target && e.target.closest ? e.target : null
    if (!target) return
    const summary =
      (currentState && currentState.xray && currentState.xray.summary) || {}
    const sub = summary.clashSubscription || {}
    if (target.closest("[data-copy-sub]")) {
      if (!sub.importUrl) return
      copyText(sub.importUrl, "已复制 Clash 多节点订阅地址", "复制失败，请手动选中复制")
      return
    }
    if (target.closest("[data-copy-scheme]")) {
      if (!sub.schemeUrl) return
      copyText(sub.schemeUrl, "已复制 Clash Verge 导入链接", "复制失败，请手动选中复制")
    }
  })

  $("qrList").addEventListener("click", (e) => {
    const btn = e.target && e.target.closest ? e.target.closest("[data-copy-uri]") : null
    if (!btn) return
    const idx = Number(btn.getAttribute("data-copy-uri"))
    const summary =
      (currentState && currentState.xray && currentState.xray.summary) || { links: [] }
    const link = (summary.links || [])[idx]
    if (!link || !link.uri) return
    copyText(link.uri, `已复制 ${link.label || "VLESS"} 链接`, "复制失败，请手动选中复制")
  })
}

// ---- 启动 ----

bind()
updateButtons()
loadOptions(true)
loadState()
setInterval(loadState, 2000)
setInterval(() => loadOptions(false), 5000)

if (window.magpie && window.magpie.ready) {
  Promise.resolve(window.magpie.ready).catch(() => {})
}
