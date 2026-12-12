// tests/regression7.test.mjs —— 第七轮（1.0.12）回归锁
//
// 本轮确认的真 bug：tools.mjs 的 usable()/expiresOf() 读**原始 record.expires**，
// 而 1.0.10 起 account.normalize 才做秒→毫秒归一。老记录/粘贴记录里
// expires=7200（秒）时，tools 判它「1970 年就过期」→ 无 refresh 的死票 →
// 明明 provider 能用，三个只读工具却回 401「没有可用登录态」。
// （原 ui.html 缺桥降级 3 条随 1.0.14 移除 page 面板一并删除。）

import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { startMock } from "./mock-ima.mjs"

const TEST_HOME = mkdtempSync(join(tmpdir(), "ima-reg7-"))
process.env.USERPROFILE = TEST_HOME
process.env.HOME = TEST_HOME
const mock = await startMock()
process.env.MAGPIE_IMA_HOST = mock.url

const CFG_DIR = join(TEST_HOME, ".config", "magpie")
mkdirSync(CFG_DIR, { recursive: true })

const { ImaToolsPlugin } = await import("../tools.mjs")

after(async () => {
  await mock.close()
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

const record = (extra = {}) => ({
  type: "oauth",
  access: JSON.stringify({
    access: "tok-reg7", refresh: "", expires: 7200, uid: "u7", guid: "u7", q36: "u7",
    clientType: "256021", extensionVersion: "5.16.12", source: "reg7",
  }),
  refresh: "", expires: 7200, accountId: "u7", ...extra,
})

function writeAuth(store) {
  writeFileSync(join(CFG_DIR, "plugin-auth.json"), JSON.stringify(store), "utf8")
}

test("tools：expires 为秒的老记录不该被判死票（probe 应成功）", async () => {
  writeAuth({ ima: record() })
  const plugin = await ImaToolsPlugin({}, {})
  const out = await plugin.tool.ima_probe.execute({}, { directory: TEST_HOME })
  assert.equal(out.ok, true, `秒级 expires 的有效账号被误判：${JSON.stringify(out).slice(0, 200)}`)
  assert.equal(out.signedIn, true)
})

test("tools：expires 为秒的老记录 quota 也应读到余额", async () => {
  writeAuth({ ima: record() })
  const plugin = await ImaToolsPlugin({}, {})
  const out = await plugin.tool.ima_quota.execute({}, { directory: TEST_HOME })
  assert.equal(out.ok, true, `quota 误判登录态：${JSON.stringify(out).slice(0, 200)}`)
  assert.ok(String(out.balance).includes("279"), `余额应来自 mock：${out.balance}`)
})

test("tools：真死票（过期且无 refresh，毫秒口径）仍要拒", async () => {
  writeAuth({ ima: record({ expires: Date.now() - 1000, access: JSON.stringify({ access: "tok-reg7", refresh: "", expires: Date.now() - 1000, uid: "u7", guid: "u7", q36: "u7", clientType: "256021", extensionVersion: "5.16.12" }) }) })
  const plugin = await ImaToolsPlugin({}, {})
  const out = await plugin.tool.ima_probe.execute({}, { directory: TEST_HOME })
  assert.equal(out.ok, false)
  assert.equal(out.error.status, 401)
})
