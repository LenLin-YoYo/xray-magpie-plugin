// 模拟 magpie 插件宿主加载本插件：调用默认导出函数，等待状态写出，检查页面状态。
// 不依赖本机真的装了 xray / systemd 服务，只验证插件能加载、能发布状态、能解析配置。
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const tmp = mkdtempSync(join(tmpdir(), "xray-magpie-check-"))
process.env.AG_CONFIG_DIR = tmp

const configPath = join(tmp, "xray-config.json")
const sampleConfig = {
  inbounds: [
    {
      tag: "vless-443",
      listen: "::",
      port: 443,
      protocol: "vless",
      settings: { clients: [{ id: "11111111-1111-1111-1111-111111111111", flow: "xtls-rprx-vision" }] },
      streamSettings: {
        network: "tcp",
        security: "reality",
        realitySettings: { serverNames: ["www.microsoft.com"], publicKey: "pbk", shortIds: ["abcd"] },
      },
    },
  ],
  outbounds: [{ tag: "direct", protocol: "freedom" }],
}
writeFileSync(configPath, JSON.stringify(sampleConfig, null, 2))

const opts = {
  configPath,
  serviceName: "xray-magpie-check-no-such.service",
  xrayBin: "/nonexistent/xray",
  publicHost: "vps.example.com",
  tunnelUrlEndpoint: "",
  logLines: 3,
  subscriptionBase: "https://sub.example.com",
  subscriptionPort: 18089,
}
writeFileSync(
  join(tmp, "plugins.json"),
  JSON.stringify({
    plugins: [{ spec: "github:LenLin-YoYo/xray-magpie-plugin", options: opts }],
  })
)

const logs = []
const input = {
  client: {
    app: {
      log: async ({ body }) => {
        logs.push(body)
      },
    },
  },
}

const { default: plugin } = await import("../index.mjs")
await plugin(input, opts)

const stateFile = new URL("../page/state.js", import.meta.url)
let state = null
const deadline = Date.now() + 7000
while (Date.now() < deadline) {
  if (existsSync(stateFile)) {
    const m = /= (\{.*\});?\s*$/s.exec(readFileSync(stateFile, "utf8").trim())
    if (m) {
      try {
        const s = JSON.parse(m[1])
        if (s && s.xray && s.xray.exists) {
          state = s
          break
        }
      } catch {}
    }
  }
  await new Promise((r) => setTimeout(r, 150))
}

const ok = Boolean(
  state &&
    state.xray &&
    state.xray.exists &&
    state.xray.jsonOk &&
    state.xray.summary &&
    state.xray.summary.links.length === 1 &&
    state.xray.summary.inbounds.length === 1 &&
    state.xray.summary.clashSubscription &&
    state.xray.summary.clashSubscription.available &&
    state.xray.summary.clashSubscription.qrSvg
)

console.log(
  JSON.stringify(
    {
      ok,
      logs: logs.map((l) => `${l.level}: ${l.message}`),
      state: state && {
        service: state.service,
        configPath: state.xray.configPath,
        exists: state.xray.exists,
        jsonOk: state.xray.jsonOk,
        links: state.xray.summary.links.length,
        inbounds: state.xray.summary.inbounds,
        clashSubscription: state.xray.summary.clashSubscription && {
          available: state.xray.summary.clashSubscription.available,
          importUrl: state.xray.summary.clashSubscription.importUrl,
          schemeUrl: state.xray.summary.clashSubscription.schemeUrl,
          hasQr: Boolean(state.xray.summary.clashSubscription.qrSvg),
        },
      },
    },
    null,
    2
  )
)

const rt = globalThis[Symbol.for("magpie.xray-magpie-plugin.runtime")]
if (rt && typeof rt.dispose === "function") rt.dispose()
rmSync(tmp, { recursive: true, force: true })
process.exit(ok ? 0 : 1)
