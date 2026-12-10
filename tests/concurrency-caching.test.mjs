// P1/P2 回归：目录并发合并、目录失败短 TTL、额度并发与失败短缓存
import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { startMock } from "./mock-ima.mjs"

const TEST_HOME = mkdtempSync(join(tmpdir(), "magpie-ima-conc-"))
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


const record = (uid) => ({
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
})

const account = (uid, token = "tok-good") => ({
  access: token,
  uid,
  guid: uid,
  q36: uid,
  clientType: "256021",
  extensionVersion: "5.16.12",
  expires: Date.now() + 3600_000,
})

const modelsCalls = () => mock.state.calls.filter((c) => c.path.endsWith("/model_manage/get_models")).length

const newPlugin = async () =>
  ImaPlugin({
    client: { app: { log: () => {} }, auth: { set: async () => {} } },
    magpie: { option: () => undefined },
  })

test("P1 目录：4 个并发 models() 只打 2 次上游（合并后每账号一次）", async () => {
  const uid = "conc-uid-1"
  const plugin = await newPlugin()
  const getAuth = record(uid)
  const before = modelsCalls()
  const out = await Promise.all([
    plugin.provider.models("ima", { auth: getAuth }),
    plugin.provider.models("ima", { auth: getAuth }),
    plugin.provider.models("ima", { auth: getAuth }),
    plugin.provider.models("ima", { auth: getAuth }),
  ])
  const spent = modelsCalls() - before
  assert.ok(out.every((m) => Object.keys(m).length > 0), "每个调用都要拿到模型")
  assert.ok(spent <= 2, `并发应合并成 2 次上游请求，实际 ${spent} 次`)
})

test("P1 目录：失败后 30s 内不再打上游（不空转），且仍有兜底模型", async () => {
  const uid = "conc-uid-2"
  const plugin = await newPlugin()
  const getAuth = record(uid)
  const savedFree = mock.state.freeRows
  const savedCopilot = mock.state.copilotRows
  mock.state.freeRows = []
  mock.state.copilotRows = []
  try {
    const before = modelsCalls()
    const first = await plugin.provider.models("ima", { auth: getAuth })
    assert.ok(Object.keys(first).length > 0, "拿不到目录时要有兜底模型（不能是空列表）")
    const spent1 = modelsCalls() - before
    assert.ok(spent1 >= 1, "第一次要真的去打上游")
    await plugin.provider.models("ima", { auth: getAuth })
    const spent2 = modelsCalls() - before
    assert.equal(spent2, spent1, "失败缓存在 30s 内不应再打上游")
  } finally {
    mock.state.freeRows = savedFree
    mock.state.copilotRows = savedCopilot
  }
})

test("P2 额度：正常拿到余额；失败只缓存 5s（抖动不糊一分钟）", async () => {
  clearUsageCache()
  const t0 = Date.now()
  const ok = await readUsage(account("usage-uid-1"), { now: t0 })
  assert.ok(!ok.error, `正常应拿到额度：${ok.error ?? ""}`)

  clearUsageCache()
  const bad = account("usage-uid-1", "bad")
  const f1 = await readUsage(bad, { now: t0 })
  assert.ok(f1.error, "坏 token 应报错")
  const f2 = await readUsage(bad, { now: t0 + 3_000 })
  assert.equal(f2, f1, "5s 内复用失败结果（同一对象）")
  const f3 = await readUsage(bad, { now: t0 + 6_000 })
  assert.notEqual(f3, f1, "超过 5s 要重新试")
})

test("P2 额度：三个上游并发发出（耗时应接近最慢一个，而不是三个之和）", async () => {
  clearUsageCache()
  const uid = "usage-uid-2"
  const slow = 120
  const old = globalThis.fetch
  let concurrent = 0
  let peak = 0
  globalThis.fetch = async (input, init) => {
    concurrent++
    peak = Math.max(peak, concurrent)
    await new Promise((r) => setTimeout(r, slow))
    concurrent--
    return old(input, init)
  }
  try {
    const t0 = Date.now()
    const v = await readUsage(account(uid), { now: Date.now() })
    const dt = Date.now() - t0
    assert.ok(!v.error, `应成功：${v.error ?? ""}`)
    assert.ok(peak >= 2, `三个额度请求应至少两路并发，实际峰值 ${peak}`)
    assert.ok(dt < slow * 2.4, `并发后耗时应明显小于串行 3×${slow}ms，实际 ${dt}ms`)
  } finally {
    globalThis.fetch = old
  }
})
