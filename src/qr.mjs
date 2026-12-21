// 纯 JS 二维码编码器（Model 2，Byte 模式，纠错等级 M）。
// 不依赖任何第三方包：插件宿主可直接把 VLESS 链接编码成 SVG，供面板离线展示。
// 参考 ISO/IEC 18004 的 Reed-Solomon 分块、掩码与格式信息规则。

const BLOCKS_M = {
  1: [[1, 26, 16]],
  2: [[1, 44, 28]],
  3: [[1, 70, 44]],
  4: [[2, 50, 32]],
  5: [[2, 67, 43]],
  6: [[4, 43, 27]],
  7: [[4, 49, 31]],
  8: [[2, 60, 38], [2, 61, 39]],
  9: [[3, 58, 36], [2, 59, 37]],
  10: [[4, 69, 43], [1, 70, 44]],
  11: [[1, 80, 50], [4, 81, 51]],
  12: [[6, 58, 36], [2, 59, 37]],
  13: [[8, 59, 37], [1, 60, 38]],
  14: [[4, 64, 40], [5, 65, 41]],
  15: [[5, 65, 41], [5, 66, 42]],
  16: [[7, 73, 45], [3, 74, 46]],
  17: [[10, 74, 46], [1, 75, 47]],
  18: [[9, 69, 43], [4, 70, 44]],
  19: [[3, 70, 44], [11, 71, 45]],
  20: [[3, 67, 41], [13, 68, 42]],
  21: [[17, 68, 42]],
  22: [[17, 74, 46]],
  23: [[4, 75, 47], [14, 76, 48]],
  24: [[6, 73, 45], [14, 74, 46]],
  25: [[8, 75, 47], [13, 76, 48]],
  26: [[19, 74, 46], [4, 75, 47]],
  27: [[22, 73, 45], [3, 74, 46]],
  28: [[3, 73, 45], [23, 74, 46]],
  29: [[21, 73, 45], [7, 74, 46]],
  30: [[19, 75, 47], [10, 76, 48]],
  31: [[2, 74, 46], [29, 75, 47]],
  32: [[10, 74, 46], [23, 75, 47]],
  33: [[14, 74, 46], [21, 75, 47]],
  34: [[14, 74, 46], [23, 75, 47]],
  35: [[12, 75, 47], [26, 76, 48]],
  36: [[6, 75, 47], [34, 76, 48]],
  37: [[29, 74, 46], [14, 75, 47]],
  38: [[13, 74, 46], [32, 75, 47]],
  39: [[40, 75, 47], [7, 76, 48]],
  40: [[18, 75, 47], [31, 76, 48]],
}

const ALIGN = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
  11: [6, 30, 54],
  12: [6, 32, 58],
  13: [6, 34, 62],
  14: [6, 26, 46, 66],
  15: [6, 26, 48, 70],
  16: [6, 26, 50, 74],
  17: [6, 30, 54, 78],
  18: [6, 30, 56, 82],
  19: [6, 30, 58, 86],
  20: [6, 34, 62, 90],
  21: [6, 28, 50, 72, 94],
  22: [6, 26, 50, 74, 98],
  23: [6, 30, 54, 78, 102],
  24: [6, 28, 54, 80, 106],
  25: [6, 32, 58, 84, 110],
  26: [6, 30, 58, 86, 114],
  27: [6, 34, 62, 90, 118],
  28: [6, 26, 50, 74, 98, 122],
  29: [6, 30, 54, 78, 102, 126],
  30: [6, 26, 52, 78, 104, 130],
  31: [6, 30, 56, 82, 108, 134],
  32: [6, 34, 60, 86, 112, 138],
  33: [6, 30, 58, 86, 114, 142],
  34: [6, 34, 62, 90, 118, 146],
  35: [6, 30, 54, 78, 102, 126, 150],
  36: [6, 24, 50, 76, 102, 128, 154],
  37: [6, 28, 54, 80, 106, 132, 158],
  38: [6, 32, 58, 84, 110, 136, 162],
  39: [6, 26, 54, 82, 110, 138, 166],
  40: [6, 30, 58, 86, 114, 142, 170],
}

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]
}

function gfMul(a, b) {
  if (!a || !b) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function generatorPoly(ecLen) {
  let poly = [1]
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(poly.length + 1).fill(0)
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], GF_EXP[i])
    }
    poly = next
  }
  return poly
}

function rsRemainder(data, ecLen) {
  const gen = generatorPoly(ecLen)
  const rem = new Array(ecLen).fill(0)
  for (const byte of data) {
    const factor = byte ^ rem[0]
    rem.shift()
    rem.push(0)
    for (let j = 0; j < ecLen; j++) {
      rem[j] ^= gfMul(gen[j + 1], factor)
    }
  }
  return rem
}

function dataCapacityBytes(version) {
  const groups = BLOCKS_M[version]
  const dataCodewords = groups.reduce((sum, [n, , d]) => sum + n * d, 0)
  const countBits = version <= 9 ? 8 : 16
  return Math.floor((dataCodewords * 8 - 4 - countBits) / 8)
}

function chooseVersion(byteLen) {
  for (let v = 1; v <= 40; v++) {
    if (byteLen <= dataCapacityBytes(v)) return v
  }
  throw new Error(`内容过长，无法编码为二维码（${byteLen} 字节）`)
}

function pushBits(bits, value, length) {
  for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1)
}

function buildCodewords(bytes, version) {
  const groups = BLOCKS_M[version]
  const dataCodewords = groups.reduce((sum, [n, , d]) => sum + n * d, 0)
  const countBits = version <= 9 ? 8 : 16
  const bits = []
  pushBits(bits, 0b0100, 4)
  pushBits(bits, bytes.length, countBits)
  for (const b of bytes) pushBits(bits, b, 8)

  const capacityBits = dataCodewords * 8
  const terminator = Math.min(4, capacityBits - bits.length)
  for (let i = 0; i < terminator; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const data = []
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j]
    data.push(byte)
  }
  let pad = 0xec
  while (data.length < dataCodewords) {
    data.push(pad)
    pad = pad === 0xec ? 0x11 : 0xec
  }

  const blocks = []
  let offset = 0
  for (const [numBlocks, total, dataLen] of groups) {
    const ecLen = total - dataLen
    for (let b = 0; b < numBlocks; b++) {
      const blockData = data.slice(offset, offset + dataLen)
      offset += dataLen
      blocks.push({ data: blockData, ec: rsRemainder(blockData, ecLen) })
    }
  }

  const interleaved = []
  const maxData = Math.max(...blocks.map((b) => b.data.length))
  for (let i = 0; i < maxData; i++) {
    for (const b of blocks) {
      if (i < b.data.length) interleaved.push(b.data[i])
    }
  }
  const maxEc = Math.max(...blocks.map((b) => b.ec.length))
  for (let i = 0; i < maxEc; i++) {
    for (const b of blocks) {
      if (i < b.ec.length) interleaved.push(b.ec[i])
    }
  }
  return interleaved
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0
    case 1: return r % 2 === 0
    case 2: return c % 3 === 0
    case 3: return (r + c) % 3 === 0
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
    default: return false
  }
}

function formatBits(mask) {
  // 纠错等级 M 的 2 位标识为 00，与 3 位掩码拼成 5 位数据。
  const data = mask & 7
  let rem = data
  for (let i = 0; i < 10; i++) {
    rem = (rem << 1) ^ (((rem >>> 9) & 1) * 0x537)
  }
  return (((data << 10) | (rem & 0x3ff)) ^ 0x5412) & 0x7fff
}

function versionBits(version) {
  let rem = version
  for (let i = 0; i < 12; i++) {
    rem = (rem << 1) ^ (((rem >>> 11) & 1) * 0x1f25)
  }
  return ((version << 12) | (rem & 0xfff)) & 0x3ffff
}

function buildMatrix(version, codewords, forcedMask) {
  const size = 17 + version * 4
  const modules = Array.from({ length: size }, () => new Uint8Array(size))
  const fn = Array.from({ length: size }, () => new Uint8Array(size))

  const set = (r, c, v, isFn = true) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return
    modules[r][c] = v ? 1 : 0
    if (isFn) fn[r][c] = 1
  }

  const placeFinder = (row, col) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = row + r
        const cc = col + c
        if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue
        const inside = r >= 0 && r <= 6 && c >= 0 && c <= 6
        const dark =
          inside &&
          (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4))
        set(rr, cc, dark)
      }
    }
  }

  placeFinder(0, 0)
  placeFinder(0, size - 7)
  placeFinder(size - 7, 0)

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    set(6, i, i % 2 === 0)
    set(i, 6, i % 2 === 0)
  }

  // Alignment patterns
  const centers = ALIGN[version] || []
  for (const r of centers) {
    for (const c of centers) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1
          set(r + dr, c + dc, dark)
        }
      }
    }
  }

  // Reserve format information area (values are written after choosing mask)
  const reserveFormat = () => {
    for (let i = 0; i <= 5; i++) set(i, 8, 0)
    set(7, 8, 0)
    set(8, 8, 0)
    set(8, 7, 0)
    for (let i = 9; i < 15; i++) set(8, 14 - i, 0)
    for (let i = 0; i < 8; i++) set(8, size - 1 - i, 0)
    for (let i = 8; i < 15; i++) set(size - 15 + i, 8, 0)
    set(size - 8, 8, 1)
  }
  reserveFormat()

  // Version information (version >= 7)
  if (version >= 7) {
    const bits = versionBits(version)
    for (let i = 0; i < 18; i++) {
      const bit = (bits >>> i) & 1
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      set(b, a, bit)
      set(a, b, bit)
    }
  }

  // Data bits placement
  let bitIndex = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((right + 1) & 2) === 0
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const y = upward ? size - 1 - vert : vert
        if (!fn[y][x] && bitIndex < totalBits) {
          modules[y][x] = (codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1
          bitIndex++
        }
      }
    }
  }

  const writeFormat = (matrix, mask) => {
    const bits = formatBits(mask)
    const put = (r, c, bit) => {
      if (r >= 0 && c >= 0 && r < size && c < size) matrix[r][c] = bit ? 1 : 0
    }
    for (let i = 0; i <= 5; i++) put(i, 8, (bits >>> i) & 1)
    put(7, 8, (bits >>> 6) & 1)
    put(8, 8, (bits >>> 7) & 1)
    put(8, 7, (bits >>> 8) & 1)
    for (let i = 9; i < 15; i++) put(8, 14 - i, (bits >>> i) & 1)
    for (let i = 0; i < 8; i++) put(8, size - 1 - i, (bits >>> i) & 1)
    for (let i = 8; i < 15; i++) put(size - 15 + i, 8, (bits >>> i) & 1)
    put(size - 8, 8, 1)
  }

  const clone = (matrix) => matrix.map((row) => Uint8Array.from(row))

  const applyMask = (matrix, mask) => {
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!fn[r][c] && maskBit(mask, r, c)) matrix[r][c] ^= 1
      }
    }
  }

  const penalty = (matrix) => {
    let score = 0
    // Rule 1: adjacent runs of the same color
    for (let r = 0; r < size; r++) {
      let run = 1
      for (let c = 1; c < size; c++) {
        if (matrix[r][c] === matrix[r][c - 1]) {
          run++
        } else {
          if (run >= 5) score += 3 + (run - 5)
          run = 1
        }
      }
      if (run >= 5) score += 3 + (run - 5)
    }
    for (let c = 0; c < size; c++) {
      let run = 1
      for (let r = 1; r < size; r++) {
        if (matrix[r][c] === matrix[r - 1][c]) {
          run++
        } else {
          if (run >= 5) score += 3 + (run - 5)
          run = 1
        }
      }
      if (run >= 5) score += 3 + (run - 5)
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = matrix[r][c]
        if (v === matrix[r + 1][c] && v === matrix[r][c + 1] && v === matrix[r + 1][c + 1]) {
          score += 3
        }
      }
    }
    // Rule 3: finder-like pattern 1011101 with 4 light modules on either side
    const pattern = [1, 0, 1, 1, 1, 0, 1]
    const checkLine = (get) => {
      for (let i = 0; i + 7 <= size; i++) {
        let match = true
        for (let j = 0; j < 7; j++) {
          if (get(i + j) !== pattern[j]) {
            match = false
            break
          }
        }
        if (!match) continue
        let before = 0
        for (let j = 1; j <= 4 && i - j >= 0; j++) {
          if (get(i - j) === 0) before++
          else break
        }
        let after = 0
        for (let j = 0; j < 4 && i + 7 + j < size; j++) {
          if (get(i + 7 + j) === 0) after++
          else break
        }
        if (before >= 4 || after >= 4) score += 40
      }
    }
    for (let r = 0; r < size; r++) checkLine((c) => matrix[r][c])
    for (let c = 0; c < size; c++) checkLine((r) => matrix[r][c])
    // Rule 4: dark module proportion
    let dark = 0
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) dark += matrix[r][c]
    }
    const percent = (dark * 100) / (size * size)
    score += Math.floor(Math.abs(percent - 50) / 5) * 10
    return score
  }

  if (Number.isInteger(forcedMask) && forcedMask >= 0 && forcedMask <= 7) {
    const matrix = clone(modules)
    applyMask(matrix, forcedMask)
    writeFormat(matrix, forcedMask)
    return { modules: matrix, mask: forcedMask }
  }

  let best = null
  for (let mask = 0; mask < 8; mask++) {
    const matrix = clone(modules)
    applyMask(matrix, mask)
    writeFormat(matrix, mask)
    const score = penalty(matrix)
    if (!best || score < best.score) best = { modules: matrix, mask, score }
  }
  return { modules: best.modules, mask: best.mask }
}

export function encodeQr(text, options = {}) {
  const bytes = new TextEncoder().encode(String(text ?? ""))
  const version = chooseVersion(bytes.length)
  const codewords = buildCodewords(bytes, version)
  const { modules, mask } = buildMatrix(version, codewords, options.mask)
  const size = 17 + version * 4
  return {
    version,
    size,
    mask,
    modules,
    toString() {
      return modules.map((row) => Array.from(row).join("")).join("\n")
    },
  }
}

export function qrSvg(text, options = {}) {
  const { modules, size } = encodeQr(text, options)
  const margin = options.margin === undefined ? 4 : Math.max(0, Math.trunc(options.margin))
  const view = size + margin * 2
  let path = ""
  for (let r = 0; r < size; r++) {
    let c = 0
    while (c < size) {
      if (!modules[r][c]) {
        c++
        continue
      }
      let start = c
      while (c < size && modules[r][c]) c++
      const len = c - start
      path += `M${start + margin} ${r + margin}h${len}v1h-${len}z`
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${view} ${view}" ` +
    `width="${view}" height="${view}" shape-rendering="crispEdges" role="img" aria-label="二维码">` +
    `<rect width="${view}" height="${view}" fill="#fff"/>` +
    `<path d="${path}" fill="#000"/></svg>`
  )
}

export const _internal = { BLOCKS_M, ALIGN, formatBits, versionBits, buildCodewords, buildMatrix }
