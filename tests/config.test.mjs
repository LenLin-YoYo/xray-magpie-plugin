import test from "node:test"
import assert from "node:assert/strict"

import { DEFAULTS, normalizeConfig } from "../src/config.mjs"

test("默认配置", () => {
  const cfg = normalizeConfig({}, {})
  assert.equal(cfg.configPath, DEFAULTS.configPath)
  assert.equal(cfg.serviceName, "xray.service")
  assert.equal(cfg.xrayBin, DEFAULTS.xrayBin)
  assert.equal(cfg.publicHost, "")
  assert.equal(cfg.tunnelUrlEndpoint, "")
  assert.equal(cfg.logLines, 20)
  assert.equal(cfg.subscriptionBase, "")
  assert.equal(cfg.subscriptionPort, 18080)
})

test("环境变量兜底，但显式选项优先（包括显式空串）", () => {
  const env = {
    XRAY_CONFIG_PATH: "/env/xray.json",
    XRAY_SERVICE_NAME: "env.service",
    XRAY_BIN: "/env/xray",
    XRAY_PUBLIC_HOST: "https://env.example.com/path",
    XRAY_TUNNEL_URL_ENDPOINT: "http://127.0.0.1:9000/",
    XRAY_LOG_LINES: "33",
    XRAY_SUBSCRIPTION_BASE: "https://sub.env.example.com/",
    XRAY_SUBSCRIPTION_PORT: "18081",
  }
  const fromEnv = normalizeConfig({}, env)
  assert.equal(fromEnv.configPath, "/env/xray.json")
  assert.equal(fromEnv.serviceName, "env.service")
  assert.equal(fromEnv.xrayBin, "/env/xray")
  assert.equal(fromEnv.publicHost, "env.example.com")
  assert.equal(fromEnv.tunnelUrlEndpoint, "http://127.0.0.1:9000/")
  assert.equal(fromEnv.logLines, 33)
  assert.equal(fromEnv.subscriptionBase, "https://sub.env.example.com")
  assert.equal(fromEnv.subscriptionPort, 18081)

  const explicit = normalizeConfig(
    {
      configPath: "/opt/xray/config.json",
      serviceName: "xray2.service",
      xrayBin: "/opt/xray/bin/xray",
      publicHost: "  s5.example.com/  ",
      tunnelUrlEndpoint: "",
      logLines: 5,
      subscriptionBase: "  https://sub.example.com/  ",
      subscriptionPort: 18082,
    },
    env
  )
  assert.equal(explicit.configPath, "/opt/xray/config.json")
  assert.equal(explicit.serviceName, "xray2.service")
  assert.equal(explicit.publicHost, "s5.example.com")
  assert.equal(explicit.tunnelUrlEndpoint, "")
  assert.equal(explicit.logLines, 5)
  assert.equal(explicit.subscriptionBase, "https://sub.example.com")
  assert.equal(explicit.subscriptionPort, 18082)
})

test("logLines 被夹在 0–100 的整数", () => {
  assert.equal(normalizeConfig({ logLines: -3 }, {}).logLines, 0)
  assert.equal(normalizeConfig({ logLines: 999 }, {}).logLines, 100)
  assert.equal(normalizeConfig({ logLines: 12.9 }, {}).logLines, 12)
  assert.equal(normalizeConfig({ logLines: "abc" }, {}).logLines, 20)
})

test("非法选项抛错", () => {
  assert.throws(() => normalizeConfig({ configPath: "relative/config.json" }, {}), /绝对路径/)
  assert.throws(() => normalizeConfig({ serviceName: "xray;rm -rf /" }, {}), /serviceName/)
  assert.throws(() => normalizeConfig({ xrayBin: "" }, {}), /xrayBin/)
  assert.throws(() => normalizeConfig({ tunnelUrlEndpoint: "ftp://x/" }, {}), /tunnelUrlEndpoint/)
  assert.throws(() => normalizeConfig({ subscriptionBase: "ftp://x/" }, {}), /subscriptionBase/)
})
