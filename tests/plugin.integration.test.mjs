// 集成测试：用假的 systemctl / xray / journalctl 验证插件的配置应用、校验失败不改文件、
// 重启失败自动回滚这三条关键安全路径。
import test from "node:test"
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { listBackups } from "../src/store.mjs"

const tmp = mkdtempSync(join(tmpdir(), "xray-plugin-integration-"))
const binDir = join(tmp, "bin")
const cfgDir = join(tmp, "magpie")
const configPath = join(tmp, "xray", "config.json")
const statePath = join(tmp, "systemd-state")
const pidPath = join(tmp, "systemd-pid")

function writeExec(name, content) {
  const file = join(binDir, name)
  writeFileSync(file, content, { encoding: "utf8" })
  chmodSync(file, 0o755)
}

mkdirSync(binDir, { recursive: true })
mkdirSync(cfgDir, { recursive: true })
mkdirSync(join(tmp, "xray"), { recursive: true })

writeExec(
  "systemctl",
  `#!/bin/sh
STATE="${statePath}"
PIDFILE="${pidPath}"
CONFIG="${configPath}"
cmd="$1"
case "$cmd" in
  show)
    if [ -f "$STATE" ]; then
      pid=$(cat "$PIDFILE" 2>/dev/null || echo 123)
      mono=$(awk '{printf "%d", $1*1000000-15000000}' /proc/uptime)
      echo "ActiveState=active"
      echo "SubState=running"
      echo "MainPID=$pid"
      echo "ExecMainStartTimestampMonotonic=$mono"
      echo "UnitFileState=enabled"
      echo "LoadState=loaded"
    else
      echo "ActiveState=inactive"
      echo "SubState=dead"
      echo "MainPID=0"
      echo "ExecMainStartTimestampMonotonic=0"
      echo "UnitFileState=enabled"
      echo "LoadState=loaded"
    fi
    ;;
  restart)
    if grep -q '"fail_restart"' "$CONFIG" 2>/dev/null; then
      rm -f "$STATE"
      exit 0
    fi
    echo 4242 > "$PIDFILE"
    touch "$STATE"
    exit 0
    ;;
  start)
    echo 4242 > "$PIDFILE"
    touch "$STATE"
    exit 0
    ;;
  stop)
    rm -f "$STATE"
    exit 0
    ;;
esac
exit 0
`
)

writeExec(
  "xray",
  `#!/bin/sh
if [ "$1" = "version" ]; then
  echo "Xray 26.10.21 (fake)"
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "-test" ]; then
  f="$4"
  if grep -q '"fail_test"' "$f" 2>/dev/null; then
    echo "Failed to start: fake config error" >&2
    exit 1
  fi
  echo "Configuration OK."
  exit 0
fi
exit 0
`
)

writeExec(
  "journalctl",
  `#!/bin/sh
echo "2026-12-21T00:00:00+00:00 fake xray log line"
`
)

const oldPath = process.env.PATH || ""
process.env.PATH = `${binDir}:${oldPath}`
process.env.AG_CONFIG_DIR = cfgDir

const oldConfig = JSON.stringify({ inbounds: [{ tag: "old", listen: "::", port: 443, protocol: "vless", settings: { clients: [{ id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }] } }], outbounds: [] }, null, 2)
const newConfig = JSON.stringify({ inbounds: [{ tag: "new", listen: "::", port: 443, protocol: "vless", settings: { clients: [{ id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" }] } }], outbounds: [{ tag: "direct", protocol: "freedom" }] }, null, 2)
writeFileSync(configPath, oldConfig)

const baseOpts = {
  configPath,
  serviceName: "xray.service",
  xrayBin: "xray",
  publicHost: "vps.example.com",
  tunnelUrlEndpoint: "",
  logLines: 5,
}

function writePlugins(extra = {}) {
  const body = JSON.stringify({
    plugins: [{ spec: "github:LenLin-YoYo/xray-magpie-plugin", options: { ...baseOpts, ...extra } }],
  })
  const file = join(cfgDir, "plugins.json")
  const tmpFile = `${file}.tmp`
  writeFileSync(tmpFile, body)
  renameSync(tmpFile, file)
}

async function waitForResult(id, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  const file = join(cfgDir, "xray-magpie-plugin", "last-result.json")
  while (Date.now() < deadline) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"))
      if (raw && String(raw.id) === String(id)) return raw
    } catch {}
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`等待命令结果超时：${id}`)
}

test("applyConfig / validate / rollback 集成流程", async () => {
  try {
    await writePlugins()
    const { default: plugin } = await import("../index.mjs")
    await plugin(
      { client: { app: { log: async () => {} } } },
      baseOpts
    )
    await new Promise((r) => setTimeout(r, 1200))

    // 1) 校验失败：不写文件、不产生备份
    const badId = "cmd-bad-test"
    await writePlugins({ cmd: { id: badId, action: "applyConfig", config: '{"fail_test": true}' } })

    const badRes = await waitForResult(badId)
    assert.equal(badRes.ok, false)
    assert.match(badRes.message, /校验失败/)
    assert.equal(readFileSync(configPath, "utf8"), oldConfig)
    assert.equal(listBackups(cfgDir).length, 0)

    // 2) 成功应用：写入新配置、生成备份、服务 active
    const okId = "cmd-apply-ok"
    await writePlugins({ cmd: { id: okId, action: "applyConfig", config: newConfig } })
    const okRes = await waitForResult(okId)
    assert.equal(okRes.ok, true, okRes.message)
    assert.equal(readFileSync(configPath, "utf8"), newConfig)
    assert.equal(listBackups(cfgDir).length, 1)

    // 3) 重启后服务未运行：自动回滚到上一份配置
    const rbId = "cmd-apply-rollback"
    const failCfg = JSON.stringify({ inbounds: [], outbounds: [], fail_restart: true }, null, 2)
    await writePlugins({ cmd: { id: rbId, action: "applyConfig", config: failCfg } })
    const rbRes = await waitForResult(rbId)
    assert.equal(rbRes.ok, false)
    assert.match(rbRes.message, /自动回滚/)
    assert.equal(readFileSync(configPath, "utf8"), newConfig)

    // 4) 服务重启命令
    const restartId = "cmd-restart"
    await writePlugins({ cmd: { id: restartId, action: "restart" } })
    const restartRes = await waitForResult(restartId)
    assert.equal(restartRes.ok, true, restartRes.message)

    const rt = globalThis[Symbol.for("magpie.xray-magpie-plugin.runtime")]
    if (rt && typeof rt.dispose === "function") rt.dispose()
  } finally {
    process.env.PATH = oldPath
    rmSync(tmp, { recursive: true, force: true })
  }
})
