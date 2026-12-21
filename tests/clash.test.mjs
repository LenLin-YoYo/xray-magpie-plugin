import test from "node:test"
import assert from "node:assert/strict"

import { buildClashConfig } from "../src/clash.mjs"

test("buildClashConfig 生成 Reality 与 WS-TLS 节点", () => {
  const links = [
    {
      label: "reality-443-TCP-Reality",
      uri:
        "vless://11111111-1111-1111-1111-111111111111@vps.example.com:443" +
        "?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.microsoft.com" +
        "&fp=chrome&pbk=public-key&sid=abcd1234&type=tcp&headerType=none#reality-443-TCP-Reality",
    },
    {
      label: "ws-2053-WS-TLS",
      uri:
        "vless://22222222-2222-2222-2222-222222222222@vps.example.com:2053" +
        "?encryption=none&security=tls&sni=tls.example.com&fp=chrome&alpn=http%2F1.1" +
        "&type=ws&path=%2Fsecret-ws&host=ws.example.com#ws-2053-WS-TLS",
    },
  ]
  const yaml = buildClashConfig(links)
  assert.match(yaml, /^mixed-port: 7890/m)
  assert.match(yaml, /proxies:/)
  assert.match(yaml, /name: "reality-443-TCP-Reality"/)
  assert.match(yaml, /type: "vless"/)
  assert.match(yaml, /uuid: "11111111-1111-1111-1111-111111111111"/)
  assert.match(yaml, /flow: "xtls-rprx-vision"/)
  assert.match(yaml, /reality-opts:/)
  assert.match(yaml, /public-key: "public-key"/)
  assert.match(yaml, /short-id: "abcd1234"/)
  assert.match(yaml, /ws-opts:/)
  assert.match(yaml, /path: "\/secret-ws"/)
  assert.match(yaml, /Host: "ws.example.com"/)
  assert.match(yaml, /proxy-groups:/)
  assert.match(yaml, /rules:\n  - "MATCH,PROXY"/)
})

test("buildClashConfig 跳过占位符主机与空列表", () => {
  assert.equal(buildClashConfig([]), "")
  assert.equal(
    buildClashConfig([
      {
        label: "placeholder",
        uri:
          "vless://11111111-1111-1111-1111-111111111111@<服务器地址>:443" +
          "?encryption=none&security=none&type=tcp#placeholder",
      },
    ]),
    ""
  )
})

test("buildClashConfig 重名节点自动加后缀", () => {
  const uri =
    "vless://11111111-1111-1111-1111-111111111111@vps.example.com:443" +
    "?encryption=none&security=tls&sni=vps.example.com&type=ws&path=%2Fws#same"
  const yaml = buildClashConfig([
    { label: "same", uri },
    { label: "same", uri },
  ])
  assert.match(yaml, /name: "same"/)
  assert.match(yaml, /name: "same-2"/)
})
