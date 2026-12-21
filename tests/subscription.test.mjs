import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ensureSubscriptionToken, startSubscriptionServer } from "../src/subscription.mjs"

const sampleYaml = `mixed-port: 7890
proxies:
  - name: "node-1"
    type: "vless"
    server: "vps.example.com"
    port: 443
    uuid: "11111111-1111-1111-1111-111111111111"
proxy-groups:
  - name: "PROXY"
    type: "select"
    proxies:
      - "node-1"
rules:
  - "MATCH,PROXY"
`

test("ensureSubscriptionToken 生成并复用 32 位十六进制 token", () => {
  const dir = mkdtempSync(join(tmpdir(), "xray-sub-token-"))
  try {
    const a = ensureSubscriptionToken(dir)
    const b = ensureSubscriptionToken(dir)
    assert.match(a, /^[a-f0-9]{32}$/)
    assert.equal(a, b)
    const saved = JSON.parse(readFileSync(join(dir, "xray-magpie-plugin", "subscription.json"), "utf8"))
    assert.equal(saved.token, a)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("订阅服务按 token 提供多节点 YAML 与浏览器引导页", async () => {
  const token = "a".repeat(32)
  const server = startSubscriptionServer({
    port: 0,
    token,
    getYaml: () => sampleYaml,
    getBaseUrl: () => "https://sub.example.com",
  })
  try {
    const port = await server.ready
    const base = `http://127.0.0.1:${port}`

    const yamlRes = await fetch(`${base}/clash/${token}.yaml`)
    assert.equal(yamlRes.status, 200)
    assert.match(yamlRes.headers.get("content-type") || "", /yaml/)
    assert.equal(await yamlRes.text(), sampleYaml)

    const importRes = await fetch(`${base}/i/${token}`, {
      headers: { "User-Agent": "ClashVerge/2.0.0", Accept: "*/*" },
    })
    assert.equal(importRes.status, 200)
    assert.equal(await importRes.text(), sampleYaml)

    const browserRes = await fetch(`${base}/i/${token}`, {
      headers: { "User-Agent": "Mozilla/5.0 (iPhone)", Accept: "text/html,application/xhtml+xml" },
    })
    assert.equal(browserRes.status, 200)
    assert.match(browserRes.headers.get("content-type") || "", /text\/html/)
    const html = await browserRes.text()
    assert.match(html, /clash:\/\/install-config\?url=https%3A%2F%2Fsub\.example\.com%2Fclash%2F/)
    assert.match(html, /打开 Clash 导入/)

    const badToken = await fetch(`${base}/clash/${"b".repeat(32)}.yaml`)
    assert.equal(badToken.status, 404)
    const missing = await fetch(`${base}/anything`)
    assert.equal(missing.status, 404)
  } finally {
    server.close()
  }
})

test("没有可用 YAML 时订阅接口返回 503", async () => {
  const token = "c".repeat(32)
  const server = startSubscriptionServer({
    port: 0,
    token,
    getYaml: () => "",
    getBaseUrl: () => "https://sub.example.com",
  })
  try {
    const port = await server.ready
    const res = await fetch(`http://127.0.0.1:${port}/clash/${token}.yaml`)
    assert.equal(res.status, 503)
  } finally {
    server.close()
  }
})
