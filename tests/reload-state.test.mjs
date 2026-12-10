// P2 回归：宿主热重载后状态仍在；同一账号的额度并发只打一份上游
import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { startMock } from "./mock-ima.mjs"

const TEST_HOME = mkdtempSync(join(tmpdir(), "magpie-ima-reload-"))
process.env.USERPROFILE = TEST_HOME
process.env.HOME = TEST_HOME

const mock = await startMock()
process.env.MAGPIE_IMA_HOST = mock.url

const { ImaPlugin } = await import("../index.mjs")
const { readUsage, clearUsageCache } = await import("../src/usage.mjs")

after(async () => {
  await mock.close()
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

const uid = "reload-uid"
const record = {
  type: "oauth",
  access: JSON.stringify({
    access: "tok-good",
    refresh: `ref-${uid}`,
    expires: Date.now() + 3600_000,
    uid,
    guid: uid,
    q36: uid,
    clientType: "256021",
    extensionVersion: "5.16.12",
    source: "test",
  }),
  refresh: `ref-${uid}`,
  expires: Date.now() + 3600_000,
  accountId: uid,
}

const make = (factory) =>
  factory({
    client: { app: { log: () => {} }, auth: { set: async () => {} } },
    magpie: { option: () => undefined },
  })

const catalogCalls = () => mock.state.calls.filter((c) => c.path.endsWith("/model_manage/get_models")).length

test("P2：重新 import index（热重载）后仍复用目录缓存", async () => {
  const p1 = await make(ImaPlugin)
  const first = await p1.provider.models("ima", { auth: record })
  assert.ok(Object.keys(first).length > 0)
  const afterFirst = catalogCalls()
  assert.ok(afterFirst >= 1, "第一次必须有上游调用")

  const reloaded = await import("../index.mjs?reload=1")
  const p2 = await make(reloaded.ImaPlugin)
  const second = await p2.provider.models("ima", { auth: record })
  assert.deepEqual(Object.keys(second).sort(), Object.keys(first).sort())
  assert.equal(catalogCalls(), afterFirst, "热重载后的实例必须复用旧实例的目录")
})

test("P2：usage 四个并发只读一次上游（inflight 合并）", async () => {
  clearUsageCache()
  const before = mock.state.calls.length
  const values = await Promise.all([
    readUsage({ uid, access: "tok-good" }),
    readUsage({ uid, access: "tok-good" }),
    readUsage({ uid, access: "tok-good" }),
    readUsage({ uid, access: "tok-good" }),
  ])
  const spent = mock.state.calls.slice(before)
  for (const p of ["/get_balance", "/get_activity_info", "/get_history"]) {
    const n = spent.filter((c) => c.path.endsWith(p)).length
    assert.equal(n, 1, `${p} 应只打 1 次，实际 ${n} 次`)
  }
  assert.ok(values.every((v) => v === values[0]), "并发调用应共享同一份结果")
})

test("P2：重新 import usage 模块（模拟热重载）仍读到同一份 globalThis 状态", async () => {
  const before = mock.state.calls.length
  const usage2 = await import("../src/usage.mjs?reload=1")
  const v = await usage2.readUsage({ uid, access: "tok-good" })
  assert.ok(!v.error, `热重载后应复用缓存，不应再打上游：${v.error ?? ""}`)
  assert.equal(mock.state.calls.length, before, "热重载后不得再发上游请求")
  assert.ok(globalThis[Symbol.for("magpie:ima:usage-state")], "状态必须挂在 globalThis")
})
