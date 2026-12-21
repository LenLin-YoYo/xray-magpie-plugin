import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  backupConfig,
  listBackups,
  readBackup,
  readConfigFile,
  writeConfigAtomic,
  writeLastCmdId,
  readLastCmdId,
  writeLastResult,
  readLastResult,
} from "../src/store.mjs"

test("配置原子写入并保留原文件权限", () => {
  const tmp = mkdtempSync(join(tmpdir(), "xray-store-test-"))
  try {
    const cfgDir = join(tmp, "magpie")
    mkdirSync(cfgDir, { recursive: true })
    const cfgPath = join(tmp, "xray", "config.json")
    mkdirSync(join(tmp, "xray"), { recursive: true })
    writeFileSync(cfgPath, '{"inbounds":[]}', { mode: 0o640 })

    const r = writeConfigAtomic(cfgPath, '{"inbounds":[{"port":443}]}\n')
    assert.equal(r.ok, true)
    assert.equal(readConfigFile(cfgPath).text, '{"inbounds":[{"port":443}]}\n')
    const st = readConfigFile(cfgPath)
    assert.equal(st.exists, true)
    assert.ok(st.size > 0)

    const b1 = backupConfig(cfgDir, cfgPath)
    assert.equal(b1.ok, true)
    assert.match(b1.name, /^config-\d{8}-\d{6}/)
    const b2 = backupConfig(cfgDir, cfgPath)
    assert.equal(b2.ok, true)
    assert.notEqual(b1.name, b2.name)

    const rows = listBackups(cfgDir)
    assert.equal(rows.length, 2)
    const rb = readBackup(cfgDir, rows[0].name)
    assert.equal(rb.ok, true)
    assert.equal(rb.text, readFileSync(cfgPath, "utf8"))
    assert.equal(readBackup(cfgDir, "../config.json").ok, false)
    assert.equal(readBackup(cfgDir, "not-a-backup.json").ok, false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("命令 id 与结果持久化", () => {
  const tmp = mkdtempSync(join(tmpdir(), "xray-store-test-"))
  try {
    assert.equal(readLastCmdId(tmp), null)
    writeLastCmdId(tmp, "cmd-1")
    assert.equal(readLastCmdId(tmp), "cmd-1")
    assert.equal(readLastResult(tmp), null)
    const res = { id: "cmd-1", action: "restart", ok: true, message: "ok", at: new Date().toISOString() }
    writeLastResult(tmp, res)
    assert.deepEqual(readLastResult(tmp), res)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
