// xray-magpie-plugin
//
// 管理本机已有的 Xray systemd 服务（不替代、不改写 unit）：
//   - 状态：宿主把快照原子写入 page/state.js（window.__XRAY_MAGPIE_PLUGIN_STATE__），
//     页面用 <script src="state.js?t=..."> 轮询读取（沙盒 iframe 不能 fetch）。
//   - 配置/命令：页面通过 magpie.options.set() 写 plugins.json 里的 options，
//     本插件每秒读一次 plugins.json；命令写在 options.cmd = { id, action, ... }，
//     按 id 去重并持久化到配置目录，避免宿主重启后重复执行。
//   - 安全：保存配置前先 `xray run -test`；通过后备份、原子写入、重启服务；
//     重启后服务未运行则自动回滚旧配置并再次重启。

import { mkdirSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { normalizeConfig } from "./src/config.mjs"
import { qrSvg } from "./src/qr.mjs"
import { ensureSubscriptionToken, startSubscriptionServer } from "./src/subscription.mjs"
import { emptySummary, parseConfigText, summarizeConfig } from "./src/xray-config.mjs"
import {
  controlService,
  deriveRealityPublicKey,
  fetchTunnelHost,
  getJournalLogs,
  getServiceStatus,
  getXrayVersion,
  validateConfigFile,
  waitForServiceActive,
} from "./src/system.mjs"
import {
  backupConfig,
  listBackups,
  publishPageState,
  readBackup,
  readConfigFile,
  readLastCmdId,
  readLastResult,
  readPluginOptions,
  resolveCfgDir,
  writeConfigAtomic,
  writeLastCmdId,
  writeLastResult,
} from "./src/store.mjs"

const VERSION = "0.3.0"
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const POLL_MS = 1000
const HEARTBEAT_MS = 5000
const RUNTIME_KEY = Symbol.for("magpie.xray-magpie-plugin.runtime")
const nowIso = () => new Date().toISOString()

function makeLog(input) {
  return (level, message) => {
    try {
      const logFn = input && input.client && input.client.app && input.client.app.log
      if (typeof logFn === "function") {
        void logFn({
          body: { service: "xray-magpie-plugin", level, message: String(message) },
        })
        return
      }
    } catch {}
    try {
      console.error(`[xray-magpie-plugin] ${level}: ${message}`)
    } catch {}
  }
}

function optionsForState(cfg) {
  return {
    configPath: cfg.configPath,
    serviceName: cfg.serviceName,
    xrayBin: cfg.xrayBin,
    publicHost: cfg.publicHost,
    tunnelUrlEndpoint: cfg.tunnelUrlEndpoint,
    logLines: cfg.logLines,
    subscriptionBase: cfg.subscriptionBase,
    subscriptionPort: cfg.subscriptionPort,
  }
}

export default async function XrayPlugin(input, options) {
  const log = makeLog(input)
  const cfgDir = resolveCfgDir()

  const prev = globalThis[RUNTIME_KEY]
  if (prev && typeof prev.dispose === "function") {
    try {
      prev.dispose()
    } catch {}
  }

  const rt = {
    cfgDir,
    log,
    opts: normalizeConfig({}),
    optsValid: true,
    lastCfgJson: "",
    status: null,
    lastError: "",
    lastTest: null,
    lastCmdId: readLastCmdId(cfgDir),
    lastCmdResult: readLastResult(cfgDir),
    versionCache: { bin: "", at: 0, text: "", error: "" },
    realityCache: new Map(),
    qrCache: new Map(),
    tunnelCache: { endpoint: "", at: 0, host: "" },
    logsCache: { at: 0, serviceName: "", linesLimit: -1, lines: [], error: "" },
    subToken: ensureSubscriptionToken(cfgDir),
    subServer: null,
    subPort: 0,
    subConfiguredPort: 0,
    subBase: "",
    subError: "",
    lastStable: "",
    lastWrite: 0,
    pollTimer: null,
    disposed: false,
    busy: false,
  }
  globalThis[RUNTIME_KEY] = rt

  function cachedQr(text) {
    if (!text) return ""
    let svg = rt.qrCache.get(text)
    if (svg === undefined) {
      try {
        svg = qrSvg(text)
      } catch (e) {
        svg = ""
        rt.log("warn", `生成二维码失败：${(e && e.message) || e}`)
      }
      if (rt.qrCache.size >= 64) rt.qrCache.clear()
      rt.qrCache.set(text, svg)
    }
    return svg
  }

  function attachQr(summary) {
    if (!summary || !Array.isArray(summary.links)) return
    for (const link of summary.links) {
      if (!link || !link.uri) continue
      link.qrSvg = cachedQr(link.uri)
    }
  }

  function currentClashYaml() {
    const summary = rt.status && rt.status.config && rt.status.config.summary
    return summary && summary.clashConfig ? summary.clashConfig : ""
  }

  function stopSubscriptionServer() {
    if (!rt.subServer) return
    try {
      rt.subServer.close()
    } catch {}
    rt.subServer = null
    rt.subPort = 0
    rt.subConfiguredPort = 0
  }

  function ensureSubscriptionServer(cfg) {
    const base = String(cfg.subscriptionBase || "").replace(/\/+$/, "")
    const port = cfg.subscriptionPort
    if (!base) {
      if (rt.subServer || rt.subBase) stopSubscriptionServer()
      rt.subBase = ""
      rt.subError = ""
      return
    }
    if (rt.subServer && rt.subBase === base && rt.subConfiguredPort === port) return
    stopSubscriptionServer()
    rt.subBase = base
    rt.subConfiguredPort = port
    rt.subError = ""
    try {
      rt.subServer = startSubscriptionServer({
        port,
        host: "127.0.0.1",
        token: rt.subToken,
        getYaml: currentClashYaml,
        getBaseUrl: () => rt.subBase,
        log: rt.log,
        onListening: (actualPort) => {
          rt.subPort = actualPort
          rt.subError = ""
        },
        onError: (message) => {
          rt.subError = message
        },
      })
    } catch (e) {
      rt.subError = String((e && e.message) || e)
      rt.log("error", `Clash 订阅服务启动失败：${rt.subError}`)
    }
  }

  function subscriptionPayload(summary) {
    const base = String(rt.opts.subscriptionBase || "").replace(/\/+$/, "")
    const token = rt.subToken
    const yaml = summary && summary.clashConfig ? summary.clashConfig : ""
    const importUrl = base && token && yaml ? `${base}/i/${token}` : ""
    const yamlUrl = base && token && yaml ? `${base}/clash/${token}.yaml` : ""
    return {
      available: Boolean(importUrl),
      baseConfigured: Boolean(base),
      yamlReady: Boolean(yaml),
      importUrl,
      yamlUrl,
      qrSvg: importUrl ? cachedQr(importUrl) : "",
      schemeUrl: yamlUrl ? `clash://install-config?url=${encodeURIComponent(yamlUrl)}` : "",
      error: rt.subError || "",
    }
  }

  function buildPayload() {
    const cfg = rt.opts
    const st = rt.status
    const c = st && st.config
    const parsedSummary = c && c.summary ? c.summary : emptySummary()
    const summaryOut = {
      ...parsedSummary,
      clashSubscription: subscriptionPayload(parsedSummary),
    }
    return {
      updatedAt: nowIso(),
      version: VERSION,
      options: optionsForState(cfg),
      service: st ? st.service : null,
      xray: {
        bin: cfg.xrayBin,
        version: st && st.xrayVersion ? st.xrayVersion.text : "",
        versionError: st && st.xrayVersion ? st.xrayVersion.error : "",
        configPath: cfg.configPath,
        exists: c ? Boolean(c.exists) : false,
        size: c ? c.size : 0,
        mtime: c ? c.mtime : null,
        jsonOk: c ? Boolean(c.jsonOk) : false,
        jsonError: c ? (c.exists ? c.jsonError || "" : "配置文件不存在") : "",
        summary: summaryOut,
        backups: st ? st.backups || [] : [],
        logs: st && st.logs ? st.logs.lines : [],
        logError: st && st.logs ? st.logs.error : "",
        tunnelHost: st ? st.tunnelHost || "" : "",
      },
      configText: c ? c.text || "" : "",
      lastTest: rt.lastTest,
      lastCmd: rt.lastCmdResult,
      error: rt.lastError || (st && st.service && st.service.error) || (c && c.error) || "",
    }
  }

  function publish(force = false) {
    try {
      const payload = buildPayload()
      const stablePayload = {
        ...payload,
        updatedAt: "",
        service: payload.service ? { ...payload.service, uptimeSec: 0 } : payload.service,
      }
      const stable = JSON.stringify(stablePayload)
      const now = Date.now()
      if (!force && stable === rt.lastStable && now - rt.lastWrite < HEARTBEAT_MS) return
      if (publishPageState(PLUGIN_DIR, payload)) {
        rt.lastStable = stable
        rt.lastWrite = now
      }
    } catch {}
  }

  async function testConfigText(cfg, text) {
    const dir = dirname(cfg.configPath)
    const tmp = join(
      dir,
      `.${basename(cfg.configPath)}.test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`
    )
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 })
      return await validateConfigFile({ xrayBin: cfg.xrayBin, configPath: tmp, cwd: dir })
    } catch (e) {
      return { ok: false, output: "", error: `无法写入临时配置文件：${(e && e.message) || e}` }
    } finally {
      try {
        unlinkSync(tmp)
      } catch {}
    }
  }

  async function applyConfigText(cfg, text, cfgDirPath) {
    const parsed = parseConfigText(text)
    if (!parsed.ok) {
      return { ok: false, message: `配置未通过检查，未改动现有配置：${parsed.error}` }
    }
    const tested = await testConfigText(cfg, text)
    if (!tested.ok) {
      return { ok: false, message: `xray 配置校验失败，未改动现有配置：\n${tested.error}` }
    }

    const prevFile = readConfigFile(cfg.configPath)
    let backup = null
    if (prevFile.exists) {
      backup = backupConfig(cfgDirPath, cfg.configPath)
      if (!backup.ok) {
        return { ok: false, message: `备份现有配置失败，未改动配置：${backup.error}` }
      }
    }

    const wrote = writeConfigAtomic(cfg.configPath, text)
    if (!wrote.ok) return { ok: false, message: `写入配置失败：${wrote.error}` }

    const restart = await controlService({ serviceName: cfg.serviceName, action: "restart" })
    let failure = ""
    let status = null
    if (!restart.ok) {
      failure = restart.error
    } else {
      status = await waitForServiceActive(cfg.serviceName, 6000)
      if (!status.active) {
        failure = `服务重启后未运行（${status.state || "unknown"}${status.subState ? "/" + status.subState : ""}）`
      }
    }

    rt.logsCache.at = 0

    if (!failure) {
      const msg =
        `配置已校验、备份并应用；${cfg.serviceName} 已重启` +
        (status && status.pid ? `（PID ${status.pid}）` : "") +
        (backup ? `，备份：${backup.name}` : "")
      return { ok: true, message: msg }
    }

    let rollbackMsg = ""
    if (backup) {
      const old = readBackup(cfgDirPath, backup.name)
      if (!old.ok) {
        rollbackMsg = `；读取备份失败：${old.error}`
      } else {
        const rbWrite = writeConfigAtomic(cfg.configPath, old.text)
        if (!rbWrite.ok) {
          rollbackMsg = `；回滚写入失败：${rbWrite.error}`
        } else {
          const rbRestart = await controlService({ serviceName: cfg.serviceName, action: "restart" })
          if (!rbRestart.ok) {
            rollbackMsg = `；已还原旧配置但重启失败：${rbRestart.error}`
          } else {
            const rbStatus = await waitForServiceActive(cfg.serviceName, 6000)
            if (rbStatus.active) {
              rollbackMsg = `；已自动回滚到备份 ${backup.name}，服务恢复运行（PID ${rbStatus.pid}）`
            } else {
              rollbackMsg = `；已还原旧配置但服务仍未恢复运行（${rbStatus.state}/${rbStatus.subState}）`
            }
          }
        }
      }
    } else {
      rollbackMsg = "；没有旧配置可回滚"
    }

    const logs = await getJournalLogs({ serviceName: cfg.serviceName, lines: 8 })
    const tail = logs.lines.length ? `\n最近日志：\n${logs.lines.slice(-6).join("\n")}` : ""
    return { ok: false, message: `新配置重启失败：${failure}${rollbackMsg}${tail}` }
  }

  async function handleCmd(cmd) {
    if (!cmd || typeof cmd !== "object" || cmd.id === undefined || cmd.id === null) return
    if (rt.lastCmdId !== null && String(rt.lastCmdId) === String(cmd.id)) return
    rt.lastCmdId = cmd.id
    writeLastCmdId(rt.cfgDir, cmd.id)

    const action = String(cmd.action || "")
    let ok = true
    let message = ""
    const cfg = rt.opts

    try {
      if (!rt.optsValid) {
        ok = false
        message = "插件选项无效，请先在面板修正插件选项"
      } else if (action === "start" || action === "stop" || action === "restart") {
        const label = action === "start" ? "启动" : action === "stop" ? "停止" : "重启"
        const r = await controlService({ serviceName: cfg.serviceName, action })
        if (!r.ok) {
          ok = false
          message = `${label}服务失败：${r.error}`
        } else if (action === "stop") {
          const st = await getServiceStatus(cfg.serviceName)
          if (st.active) {
            ok = false
            message = "停止命令已执行，但服务仍在运行"
          } else {
            message = "服务已停止"
          }
        } else {
          const st = await waitForServiceActive(cfg.serviceName, 6000)
          if (!st.active) {
            ok = false
            message = `${label}命令已执行，但服务未运行（${st.state}/${st.subState}）`
          } else {
            message = `服务已${label}（PID ${st.pid}）`
          }
        }
      } else if (action === "validate") {
        if (typeof cmd.config === "string") {
          const parsed = parseConfigText(cmd.config)
          if (!parsed.ok) {
            ok = false
            message = `配置校验失败：${parsed.error}`
          } else {
            const r = await testConfigText(cfg, cmd.config)
            ok = r.ok
            message = r.ok ? "配置校验通过" : `配置校验失败：${r.error}`
          }
        } else {
          const file = readConfigFile(cfg.configPath)
          if (!file.exists) {
            ok = false
            message = `配置文件不存在：${cfg.configPath}`
          } else {
            const r = await validateConfigFile({
              xrayBin: cfg.xrayBin,
              configPath: cfg.configPath,
              cwd: dirname(cfg.configPath),
            })
            ok = r.ok
            message = r.ok ? "配置校验通过" : `配置校验失败：${r.error}`
          }
        }
        rt.lastTest = { id: cmd.id, action, ok, message, at: nowIso() }
      } else if (action === "applyConfig") {
        if (typeof cmd.config !== "string" || !cmd.config.trim()) {
          ok = false
          message = "没有收到配置内容"
        } else {
          const r = await applyConfigText(cfg, cmd.config, rt.cfgDir)
          ok = r.ok
          message = r.message
          rt.lastTest = { id: cmd.id, action, ok, message, at: nowIso() }
        }
      } else if (action === "restoreBackup") {
        const name = String(cmd.backup || "")
        const b = readBackup(rt.cfgDir, name)
        if (!b.ok) {
          ok = false
          message = `读取备份失败：${b.error}`
        } else {
          const r = await applyConfigText(cfg, b.text, rt.cfgDir)
          ok = r.ok
          message = `${r.message}`
        }
      } else if (action === "refreshLogs") {
        rt.logsCache.at = 0
        message = "日志已刷新"
      } else {
        ok = false
        message = `未知操作：${action}`
      }
    } catch (e) {
      ok = false
      message = String((e && e.message) || e)
    }

    rt.logsCache.at = 0
    rt.lastCmdResult = { id: cmd.id, action, ok, message, at: nowIso() }
    writeLastResult(rt.cfgDir, rt.lastCmdResult)
    rt.log("info", `command ${action}: ${ok ? "ok" : "failed"}${message ? ` (${message.split("\n")[0]})` : ""}`)
  }

  async function enrichRealityPublicKeys(config, cfg) {
    if (!config || !Array.isArray(config.inbounds)) return
    for (const inbound of config.inbounds) {
      const rs = inbound && inbound.streamSettings && inbound.streamSettings.realitySettings
      if (!rs || typeof rs !== "object") continue
      if (rs.publicKey) continue
      const priv = String(rs.privateKey || "").trim()
      if (!priv) continue
      const key = `${cfg.xrayBin}\0${priv}`
      let pub = rt.realityCache.get(key)
      if (pub === undefined) {
        const r = await deriveRealityPublicKey(cfg.xrayBin, priv)
        pub = r.ok ? r.publicKey : ""
        rt.realityCache.set(key, pub)
        if (!r.ok) rt.log("warn", `无法从 privateKey 推导 Reality publicKey：${r.error}`)
      }
      if (pub) rs.publicKey = pub
    }
  }

  async function collectStatus() {
    const cfg = rt.opts
    const now = Date.now()

    const tunnelPromise = (async () => {
      if (!cfg.tunnelUrlEndpoint) return ""
      if (rt.tunnelCache.endpoint !== cfg.tunnelUrlEndpoint || now - rt.tunnelCache.at > 15000) {
        const host = await fetchTunnelHost(cfg.tunnelUrlEndpoint)
        rt.tunnelCache = { endpoint: cfg.tunnelUrlEndpoint, at: now, host }
      }
      return rt.tunnelCache.host
    })()

    const versionPromise = (async () => {
      if (rt.versionCache.bin !== cfg.xrayBin || now - rt.versionCache.at > 60000) {
        const r = await getXrayVersion(cfg.xrayBin)
        rt.versionCache = {
          bin: cfg.xrayBin,
          at: now,
          text: r.ok ? r.version : "",
          error: r.ok ? "" : r.error,
        }
      }
      return rt.versionCache
    })()

    const logsPromise = (async () => {
      if (cfg.logLines <= 0) return { at: now, serviceName: cfg.serviceName, linesLimit: 0, lines: [], error: "" }
      if (
        rt.logsCache.serviceName !== cfg.serviceName ||
        rt.logsCache.linesLimit !== cfg.logLines ||
        now - rt.logsCache.at > 10000
      ) {
        const r = await getJournalLogs({ serviceName: cfg.serviceName, lines: cfg.logLines })
        rt.logsCache = {
          at: now,
          serviceName: cfg.serviceName,
          linesLimit: cfg.logLines,
          lines: r.lines,
          error: r.error,
        }
      }
      return rt.logsCache
    })()

    const [service, tunnelHost, ver, logs] = await Promise.all([
      getServiceStatus(cfg.serviceName),
      tunnelPromise,
      versionPromise,
      logsPromise,
    ])

    const file = readConfigFile(cfg.configPath)
    let parsed
    if (file.exists) {
      parsed = parseConfigText(file.text)
      if (parsed.ok) {
        await enrichRealityPublicKeys(parsed.config, cfg)
        parsed.summary = summarizeConfig(parsed.config, { publicHost: cfg.publicHost, tunnelHost })
        attachQr(parsed.summary)
      } else {
        parsed.summary = summarizeConfig({}, { publicHost: cfg.publicHost, tunnelHost })
      }
    } else {
      parsed = {
        ok: false,
        error: "配置文件不存在",
        config: null,
        summary: summarizeConfig({}, { publicHost: cfg.publicHost, tunnelHost }),
      }
    }

    rt.status = {
      service,
      xrayVersion: ver,
      tunnelHost,
      config: {
        exists: file.exists,
        text: file.text,
        size: file.size,
        mtime: file.mtime,
        error: file.error,
        jsonOk: parsed.ok,
        jsonError: parsed.error,
        summary: parsed.summary,
      },
      logs: { lines: logs.lines, error: logs.error },
      backups: listBackups(rt.cfgDir).slice(0, 10),
    }
  }

  async function poll() {
    if (rt.disposed || rt.busy) return
    rt.busy = true
    try {
      const optsRaw = readPluginOptions(rt.cfgDir)
      if (optsRaw) {
        const { cmd, ...optsOnly } = optsRaw
        const json = JSON.stringify(optsOnly)
        if (json !== rt.lastCfgJson) {
          rt.lastCfgJson = json
          try {
            rt.opts = normalizeConfig(optsOnly)
            rt.optsValid = true
            ensureSubscriptionServer(rt.opts)
            if (rt.lastError.startsWith("插件选项无效")) rt.lastError = ""
          } catch (e) {
            rt.optsValid = false
            rt.lastError = `插件选项无效：${(e && e.message) || e}`
            rt.log("error", rt.lastError)
          }
        }
        if (cmd) await handleCmd(cmd)
      }
      await collectStatus()
      publish(false)
    } catch (e) {
      rt.lastError = `刷新状态失败：${(e && e.message) || e}`
      rt.log("warn", rt.lastError)
      publish(true)
    } finally {
      rt.busy = false
    }
  }

  rt.dispose = () => {
    rt.disposed = true
    if (rt.pollTimer) {
      clearInterval(rt.pollTimer)
      rt.pollTimer = null
    }
    stopSubscriptionServer()
  }

  const initialRaw =
    options && typeof options === "object" && !Array.isArray(options) ? options : readPluginOptions(cfgDir) || {}
  const { cmd: initialCmd, ...initialOpts } = initialRaw
  rt.lastCfgJson = JSON.stringify(initialOpts)
  try {
    rt.opts = normalizeConfig(initialOpts)
    rt.optsValid = true
  } catch (e) {
    rt.optsValid = false
    rt.opts = normalizeConfig({})
    rt.lastError = `插件选项无效：${(e && e.message) || e}`
    rt.log("error", rt.lastError)
  }
  ensureSubscriptionServer(rt.opts)

  publish(true)

  rt.pollTimer = setInterval(() => {
    void poll()
  }, POLL_MS)
  if (rt.pollTimer.unref) rt.pollTimer.unref()

  const runInitial = async () => {
    if (rt.disposed) return
    rt.busy = true
    try {
      if (initialCmd) await handleCmd(initialCmd)
      await collectStatus()
      publish(true)
    } catch (e) {
      rt.lastError = `初始化失败：${(e && e.message) || e}`
      rt.log("warn", rt.lastError)
      publish(true)
    } finally {
      rt.busy = false
    }
  }
  void runInitial()

  return {}
}

export const _internal = {
  VERSION,
  normalizeConfig,
  parseConfigText,
  summarizeConfig,
}
