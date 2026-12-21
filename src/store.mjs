// 文件系统辅助：定位 magpie 配置目录、读本插件在 plugins.json 里的 options、
// 把运行状态原子写入 page/state.js（插件页面在沙盒 iframe 里，只能靠 <script src> 读它），
// 持久化命令 id/结果避免宿主重启后重复执行，以及配置文件备份/原子写入。

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"

export const PLUGIN_DIR_NAME = "xray-magpie-plugin"
export const PACKAGE_NAME = "xray-magpie-plugin"
export const PAGE_STATE_KEY = "__XRAY_MAGPIE_PLUGIN_STATE__"
const MAX_BACKUPS = 10

export function isOurSpec(spec) {
  const s = String(spec ?? "").toLowerCase()
  return s.includes(PLUGIN_DIR_NAME) || s.includes(PACKAGE_NAME)
}

export function resolveCfgDir(env = process.env) {
  const explicit = typeof env.AG_CONFIG_DIR === "string" ? env.AG_CONFIG_DIR.trim() : ""
  if (explicit) return explicit
  const mg = typeof env.MAGPIE_CONFIG_DIR === "string" ? env.MAGPIE_CONFIG_DIR.trim() : ""
  if (mg) return mg
  const xdg = typeof env.XDG_CONFIG_HOME === "string" ? env.XDG_CONFIG_HOME.trim() : ""
  if (xdg) return join(xdg, "magpie")
  return join(homedir(), ".config", "magpie")
}

function ensureDir(dir, mode) {
  try {
    mkdirSync(dir, { recursive: true, mode })
  } catch {}
}

function writeAtomic(file, text, mode) {
  ensureDir(dirname(file), mode === 0o600 ? 0o700 : undefined)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  writeFileSync(tmp, text, { encoding: "utf8", mode })
  try {
    if (mode) chmodSync(tmp, mode)
    renameSync(tmp, file)
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {}
    throw e
  }
}

// 读 plugins.json 里本插件条目的 options（页面写入的「命令」也在这里）。
export function readPluginOptions(cfgDir) {
  try {
    const raw = JSON.parse(readFileSync(join(String(cfgDir), "plugins.json"), "utf8"))
    if (!raw || !Array.isArray(raw.plugins)) return null
    const mine = raw.plugins.find((x) => x && isOurSpec(x.spec))
    if (!mine) return null
    return mine.options && typeof mine.options === "object" && !Array.isArray(mine.options) ? mine.options : null
  } catch {
    return null
  }
}

// 把状态写成 page/state.js（原子写）。内容未变时跳过。写失败返回 false，不抛。
export function publishPageState(pluginDir, payload) {
  try {
    const file = join(pluginDir, "page", "state.js")
    const text = `window.${PAGE_STATE_KEY} = ${JSON.stringify(payload)};\n`
    const prev = existsSync(file) ? readFileSync(file, "utf8") : ""
    if (prev === text) return true
    writeAtomic(file, text)
    return true
  } catch {
    return false
  }
}

export function stateDirFor(cfgDir) {
  return join(String(cfgDir || ""), PLUGIN_DIR_NAME)
}

export function backupsDirFor(cfgDir) {
  return join(stateDirFor(cfgDir), "backups")
}

export function readLastCmdId(cfgDir) {
  try {
    const raw = JSON.parse(readFileSync(join(stateDirFor(cfgDir), "last-cmd.json"), "utf8"))
    return raw && raw.id !== undefined ? raw.id : null
  } catch {
    return null
  }
}

export function writeLastCmdId(cfgDir, id) {
  try {
    writeAtomic(join(stateDirFor(cfgDir), "last-cmd.json"), JSON.stringify({ id, at: new Date().toISOString() }) + "\n")
  } catch {}
}

export function readLastResult(cfgDir) {
  try {
    const raw = JSON.parse(readFileSync(join(stateDirFor(cfgDir), "last-result.json"), "utf8"))
    return raw && typeof raw === "object" ? raw : null
  } catch {
    return null
  }
}

export function writeLastResult(cfgDir, result) {
  try {
    writeAtomic(join(stateDirFor(cfgDir), "last-result.json"), JSON.stringify(result) + "\n")
  } catch {}
}

function backupStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0")
  return (
    `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-` +
    `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`
  )
}

export function readConfigFile(configPath) {
  try {
    const st = statSync(configPath)
    const buf = readFileSync(configPath)
    return {
      exists: true,
      text: buf.toString("utf8"),
      size: buf.length,
      mtime: Math.trunc(st.mtimeMs),
      error: "",
    }
  } catch (e) {
    if (e && e.code === "ENOENT") {
      return { exists: false, text: "", size: 0, mtime: null, error: "" }
    }
    return { exists: false, text: "", size: 0, mtime: null, error: String((e && e.message) || e) }
  }
}

export function writeConfigAtomic(configPath, text) {
  try {
    const dir = dirname(configPath)
    ensureDir(dir)
    let mode = 0o600
    try {
      const st = statSync(configPath)
      if (st.isFile()) mode = st.mode & 0o777
    } catch {}
    const tmp = join(
      dir,
      `.${basename(configPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    )
    writeFileSync(tmp, text, { encoding: "utf8", mode })
    try {
      chmodSync(tmp, mode)
      renameSync(tmp, configPath)
    } catch (e) {
      try {
        unlinkSync(tmp)
      } catch {}
      throw e
    }
    return { ok: true, error: "" }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}

export function backupConfig(cfgDir, configPath) {
  try {
    const text = readFileSync(configPath, "utf8")
    const dir = backupsDirFor(cfgDir)
    ensureDir(dir, 0o700)
    const base = `config-${backupStamp()}`
    let name = `${base}.json`
    let i = 1
    while (existsSync(join(dir, name))) name = `${base}-${i++}.json`
    const dest = join(dir, name)
    writeFileSync(dest, text, { encoding: "utf8", mode: 0o600 })
    try {
      chmodSync(dest, 0o600)
    } catch {}
    pruneBackups(cfgDir, MAX_BACKUPS)
    return { ok: true, name, path: dest, size: Buffer.byteLength(text), error: "" }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}

export function listBackups(cfgDir) {
  try {
    const dir = backupsDirFor(cfgDir)
    const names = readdirSync(dir).filter((n) => /^config-[0-9A-Za-z._-]+\.json$/.test(n))
    const rows = []
    for (const name of names) {
      try {
        const st = statSync(join(dir, name))
        if (!st.isFile()) continue
        rows.push({ name, path: join(dir, name), mtime: st.mtimeMs, size: st.size })
      } catch {}
    }
    rows.sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name))
    return rows
  } catch {
    return []
  }
}

function pruneBackups(cfgDir, keep = MAX_BACKUPS) {
  const rows = listBackups(cfgDir)
  for (const row of rows.slice(keep)) {
    try {
      unlinkSync(row.path)
    } catch {}
  }
}

export function readBackup(cfgDir, name) {
  const n = String(name || "")
  if (!n || n !== basename(n) || !/^config-[0-9A-Za-z._-]+\.json$/.test(n)) {
    return { ok: false, text: "", error: "备份文件名不合法" }
  }
  try {
    const text = readFileSync(join(backupsDirFor(cfgDir), n), "utf8")
    return { ok: true, text, error: "" }
  } catch (e) {
    return { ok: false, text: "", error: String((e && e.message) || e) }
  }
}
