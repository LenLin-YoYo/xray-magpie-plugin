// 系统命令封装：systemctl / xray / journalctl / Quick Tunnel 地址查询。
// 所有调用都不抛异常，失败时返回带可读 error 的对象，避免拖崩插件宿主。

import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"

function shorten(text, max = 1200) {
  const s = String(text || "").trim()
  if (s.length <= max) return s
  return `${s.slice(0, max)}…`
}

export function runFile(file, args, { timeout = 15000, cwd, env, maxBuffer = 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    try {
      execFile(
        file,
        args,
        { timeout, cwd, env, maxBuffer, encoding: "utf8" },
        (err, stdout, stderr) => {
          const out = String(stdout ?? "")
          const errOut = String(stderr ?? "")
          if (!err) {
            done({ ok: true, code: 0, stdout: out, stderr: errOut, error: "", timedOut: false, signal: null })
            return
          }
          const code = typeof err.code === "number" ? err.code : null
          const signal = err.signal || null
          const timedOut = Boolean(err.killed) && (signal === "SIGTERM" || signal === "SIGKILL")
          let message = ""
          if (err.code === "ENOENT") {
            message = `找不到命令：${file}`
          } else if (timedOut) {
            message = `命令超时（${timeout}ms）：${file}`
          } else {
            const detail = (errOut || out || err.message || "").trim()
            message = detail ? shorten(detail) : `命令失败（exit ${code ?? "?"}）：${file}`
          }
          done({ ok: false, code, stdout: out, stderr: errOut, error: message, timedOut, signal })
        }
      )
    } catch (e) {
      done({
        ok: false,
        code: null,
        stdout: "",
        stderr: "",
        error: String((e && e.message) || e),
        timedOut: false,
        signal: null,
      })
    }
  })
}

function parseKeyValues(text) {
  const map = {}
  for (const line of String(text || "").split("\n")) {
    const i = line.indexOf("=")
    if (i <= 0) continue
    map[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  return map
}

export async function getServiceStatus(serviceName) {
  const r = await runFile(
    "systemctl",
    [
      "show",
      serviceName,
      "--property=ActiveState,SubState,MainPID,ExecMainStartTimestampMonotonic,UnitFileState,LoadState",
    ],
    { timeout: 5000 }
  )
  if (!r.ok) {
    return {
      active: false,
      state: "unknown",
      subState: "",
      pid: 0,
      uptimeSec: 0,
      enabled: "",
      loadState: "",
      error: r.error,
    }
  }
  const map = parseKeyValues(r.stdout)
  const pid = Number.parseInt(map.MainPID || "0", 10) || 0
  const active = map.ActiveState === "active" && pid > 0
  let uptimeSec = 0
  if (active) {
    const mono = Number(map.ExecMainStartTimestampMonotonic)
    if (Number.isFinite(mono) && mono > 0) {
      try {
        const uptimeText = await readFile("/proc/uptime", "utf8")
        const bootSec = Number.parseFloat(uptimeText.split(/\s+/)[0])
        const sec = bootSec - mono / 1e6
        if (Number.isFinite(sec) && sec >= 0) uptimeSec = Math.round(sec)
      } catch {}
    }
  }
  return {
    active,
    state: map.ActiveState || "unknown",
    subState: map.SubState || "",
    pid,
    uptimeSec,
    enabled: map.UnitFileState || "",
    loadState: map.LoadState || "",
    error: "",
  }
}

export async function getXrayVersion(xrayBin) {
  const r = await runFile(xrayBin, ["version"], { timeout: 5000 })
  if (!r.ok) return { ok: false, version: "", error: r.error }
  const first = String(r.stdout || r.stderr || "")
    .split("\n")
    .map((x) => x.trim())
    .find(Boolean)
  if (!first) return { ok: false, version: "", error: "xray version 没有输出" }
  return { ok: true, version: first, error: "" }
}

// 从 `xray x25519 -i <privateKey>` 的输出里取 PublicKey。
// Xray 26.x 输出示例：
//   PrivateKey: ...
//   Password (PublicKey): <base64url>
//   Hash32: ...
export function parseX25519PublicKey(output) {
  for (const line of String(output || "").split(/\r?\n/)) {
    if (!/publickey|password/i.test(line)) continue
    const idx = line.indexOf(":")
    if (idx < 0) continue
    const val = line.slice(idx + 1).trim()
    if (/^[A-Za-z0-9_-]{40,}$/.test(val)) return val
  }
  return ""
}

export async function deriveRealityPublicKey(xrayBin, privateKey) {
  const priv = String(privateKey || "").trim()
  if (!priv) return { ok: false, publicKey: "", error: "privateKey 为空" }
  const r = await runFile(xrayBin, ["x25519", "-i", priv], { timeout: 5000 })
  const output = [r.stdout, r.stderr].filter(Boolean).join("\n")
  if (!r.ok) return { ok: false, publicKey: "", error: r.error }
  const publicKey = parseX25519PublicKey(output)
  if (!publicKey) {
    return { ok: false, publicKey: "", error: "无法从 xray x25519 输出解析 PublicKey" }
  }
  return { ok: true, publicKey, error: "" }
}

export async function validateConfigFile({ xrayBin, configPath, cwd }) {
  const r = await runFile(xrayBin, ["run", "-test", "-config", configPath], {
    timeout: 20000,
    cwd,
  })
  const output = [r.stdout, r.stderr]
    .map((x) => String(x || "").trim())
    .filter(Boolean)
    .join("\n")
  if (r.ok) return { ok: true, output, error: "" }
  return { ok: false, output, error: shorten(output || r.error, 1200) }
}

export async function controlService({ serviceName, action }) {
  if (!["start", "stop", "restart"].includes(action)) {
    return { ok: false, output: "", error: `不支持的操作：${action}` }
  }
  const r = await runFile("systemctl", [action, serviceName], { timeout: 25000 })
  const output = [r.stdout, r.stderr]
    .map((x) => String(x || "").trim())
    .filter(Boolean)
    .join("\n")
  if (r.ok) return { ok: true, output, error: "" }
  return { ok: false, output, error: shorten(output || r.error, 1000) }
}

export async function getJournalLogs({ serviceName, lines }) {
  const n = Math.max(0, Math.trunc(Number(lines) || 0))
  if (!n) return { lines: [], error: "" }
  const r = await runFile(
    "journalctl",
    ["-u", serviceName, "-n", String(n), "--no-pager", "-o", "short-iso"],
    { timeout: 5000 }
  )
  if (!r.ok) return { lines: [], error: r.error }
  const rows = String(r.stdout || "")
    .split("\n")
    .map((x) => x.trimEnd())
    .filter((x) => x.trim().length > 0)
  return { lines: rows.slice(-n), error: "" }
}

const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i

export async function fetchTunnelHost(endpoint) {
  const url = String(endpoint || "").trim()
  if (!url) return ""
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(2500),
      headers: { accept: "text/plain" },
    })
    if (!res.ok) return ""
    const text = (await res.text()).trim().split(/\s+/)[0] || ""
    return HOST_RE.test(text) ? text : ""
  } catch {
    return ""
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function waitForServiceActive(serviceName, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  await sleep(700)
  let st = await getServiceStatus(serviceName)
  while (!st.active && Date.now() < deadline) {
    await sleep(500)
    st = await getServiceStatus(serviceName)
  }
  return st
}
