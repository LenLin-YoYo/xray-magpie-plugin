import test from "node:test"
import assert from "node:assert/strict"

import { encodeQr, qrSvg } from "../src/qr.mjs"

const HELLO_MASK0 = `111111100110001111111
100000101100001000001
101110100101101011101
101110100011001011101
101110101100101011101
100000100000101000001
111111101010101111111
000000000011100000000
101010100101000010010
001011000010001000011
010100101110100011111
110010000000001000010
011010110010101010000
000000001111010100111
111111100011011100111
100000100011110110000
101110101011011100011
101110100100001100110
101110101110100010101
100000100100001010010
111111101110101100011`

test("encodeQr 生成 version 1 矩阵并匹配夹具", () => {
  const q = encodeQr("hello", { mask: 0 })
  assert.equal(q.version, 1)
  assert.equal(q.size, 21)
  assert.equal(q.mask, 0)
  assert.equal(q.toString(), HELLO_MASK0)
})

test("自动掩码选择返回合法版本与尺寸", () => {
  const q = encodeQr("hello")
  assert.equal(q.version, 1)
  assert.equal(q.size, 21)
  assert.ok(q.mask >= 0 && q.mask <= 7)
  assert.equal(q.modules.length, 21)
  assert.equal(q.modules[0].length, 21)
})

test("VLESS 链接可生成更高版本二维码", () => {
  const uri =
    "vless://e3d85502-4078-42aa-8996-a1d88f8ea3c7@s5d.lin68.kdns.fr:443" +
    "?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.microsoft.com" +
    "&fp=chrome&pbk=gdRpt5ZTdUsE4FJaAMphbyBvmmBeHGeYL5W9FCr5M38&sid=baac78c737f78113" +
    "&type=tcp&headerType=none#inbound-1-TCP-Reality"
  const q = encodeQr(uri)
  assert.ok(q.version >= 10 && q.version <= 40)
  assert.equal(q.size, 17 + q.version * 4)
  // 左上角 finder pattern 的固定形态
  for (let i = 0; i < 7; i++) {
    assert.equal(q.modules[0][i], 1)
    assert.equal(q.modules[i][0], 1)
  }
  assert.equal(q.modules[3][3], 1)
  assert.equal(q.modules[1][1], 0)
})

test("qrSvg 输出离线内联 SVG", () => {
  const svg = qrSvg("hello", { mask: 0, margin: 4 })
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
  assert.match(svg, /viewBox="0 0 29 29"/)
  assert.match(svg, /<rect width="29" height="29" fill="#fff"\/>/)
  assert.match(svg, /<path d="M[^"]+" fill="#000"\/>/)
  assert.ok(!svg.includes("http://") || svg.includes("www.w3.org/2000/svg"))
})
