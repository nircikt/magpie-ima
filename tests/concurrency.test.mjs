import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { startMock } from "./mock-ima.mjs"

const HOME = mkdtempSync(join(tmpdir(), "magpie-ima-conc-"))
process.env.USERPROFILE = HOME
process.env.HOME = HOME
process.env.LOCALAPPDATA = join(HOME, "AppData", "Local")

const mock = await startMock()
process.env.MAGPIE_IMA_HOST = mock.url

const { ImaPlugin } = await import("../index.mjs")
const { beijingDay } = await import("../src/account.mjs")

after(async () => {
  await mock.close()
  try {
    rmSync(HOME, { recursive: true, force: true })
  } catch {}
})

const cookie = (uid, token = "tok-good") =>
  `PLATFORM=H5; CLIENT-TYPE=256021; WEB-VERSION=5.16.12; IMA-GUID=guid-${uid}; IMA-Q36=${uid}; IMA-UID=${uid}; IMA-TOKEN=${token}; IMA-REFRESH-TOKEN=ref-${uid}; UID-TYPE=2; TOKEN-TYPE=14`

function record(uid, { token = "tok-good" } = {}) {
  return {
    type: "oauth",
    access: JSON.stringify({
      access: token,
      refresh: `ref-${uid}`,
      expires: Date.now() + 3600_000,
      uid,
      guid: uid,
      q36: uid,
      clientType: "256021",
      extensionVersion: "5.16.12",
      cookie: cookie(uid, token),
      source: "test",
    }),
    refresh: `ref-${uid}`,
    expires: Date.now() + 3600_000,
    accountId: uid,
  }
}

const pluginFor = async (options = {}) => {
  const client = { app: { log: () => {} }, auth: { set: async () => {} } }
  return ImaPlugin({ client, magpie: { option: (_p, key) => options[key], cardActions: true } })
}

test("并发 checkin 只发一次写请求", async () => {
  mock.state.checkin = "ok"
  mock.state.checkinCalls = 0
  mock.state.checkinDelayMs = 80
  mock.state.grants = []
  mock.state.activityRows = [{ date: beijingDay(), status: 3, button: "签到", reward: 50 }]
  const plugin = await pluginFor({ claimDaily: true })
  const uid = `u-conc-${Date.now()}`
  const [a, b] = await Promise.all([
    plugin.auth.checkin(async () => record(uid), { id: "ima" }),
    plugin.auth.checkin(async () => record(uid), { id: "ima" }),
  ])
  assert.equal(mock.state.checkinCalls, 1)
  assert.equal(a.outcome, "claimed")
  assert.equal(b.outcome, "claimed")
  mock.state.checkinDelayMs = 0
})

test("checkin 与 claim-now 并发仍只发一次写请求", async () => {
  mock.state.checkin = "ok"
  mock.state.checkinCalls = 0
  mock.state.checkinDelayMs = 80
  mock.state.grants = []
  mock.state.activityRows = [{ date: beijingDay(), status: 3, button: "签到", reward: 50 }]
  const plugin = await pluginFor({ claimDaily: true })
  const uid = `u-conc2-${Date.now()}`
  const [a, b] = await Promise.all([
    plugin.auth.checkin(async () => record(uid), { id: "ima" }),
    plugin.auth.action(async () => record(uid), { id: "ima" }, { id: "claim-now" }),
  ])
  assert.equal(mock.state.checkinCalls, 1)
  assert.equal(a.outcome, "claimed")
  assert.match(b.message, /签到成功|今日已签到/)
  mock.state.checkinDelayMs = 0
})

test("claim-now 先于 checkin 并发仍只发一次写请求", async () => {
  mock.state.checkin = "ok"
  mock.state.checkinCalls = 0
  mock.state.checkinDelayMs = 80
  mock.state.grants = []
  mock.state.activityRows = [{ date: beijingDay(), status: 3, button: "签到", reward: 50 }]
  const plugin = await pluginFor({ claimDaily: true })
  const uid = `u-conc3-${Date.now()}`
  const auth = async () => record(uid)
  const [b, a] = await Promise.all([
    plugin.auth.action(auth, { id: "ima" }, { id: "claim-now" }),
    plugin.auth.checkin(auth, { id: "ima" }),
  ])
  assert.equal(mock.state.checkinCalls, 1)
  assert.equal(a.outcome, "claimed")
  assert.match(b.message, /签到成功|今日已签到/)
  mock.state.checkinDelayMs = 0
})

test("claim-now 连续点按：403 冷却内不重复发写请求，宿主 checkin 复用同一 refused memo", async () => {
  mock.state.checkin = "refused"
  mock.state.checkinCalls = 0
  mock.state.checkinDelayMs = 0
  mock.state.grants = []
  mock.state.activityRows = [{ date: beijingDay(), status: 3, button: "签到", reward: 50 }]
  const plugin = await pluginFor({ claimDaily: true })
  const uid = `u-refused-${Date.now()}`
  const auth = async () => record(uid)
  try {
    const first = await plugin.auth.action(auth, { id: "ima" }, { id: "claim-now" })
    const second = await plugin.auth.action(auth, { id: "ima" }, { id: "claim-now" })
    assert.match(first.message, /签到被拒绝/)
    assert.match(second.message, /签到被拒绝/)
    assert.equal(mock.state.checkinCalls, 1)
    const host = await plugin.auth.checkin(auth, { id: "ima" })
    assert.equal(host.outcome, "failed")
    assert.equal(host.refused, true)
    assert.equal(mock.state.checkinCalls, 1)
  } finally {
    mock.state.checkin = "ok"
  }
})

test("Copilot 健康检查：余额 >0 只建最小会话，不发付费问答", async () => {
  mock.state.balance = { balance: "50", display_amount: "50", display_activity_amount: "50", display_paid_amount: "0", real_balance: "0" }
  mock.state.initCalls = 0
  const plugin = await pluginFor()
  const r = await plugin.auth.action(async () => record(`u-cop-${Date.now()}`), { id: "ima" }, { id: "copilot-recheck" })
  assert.equal(mock.state.initCalls, 1)
  assert.match(r.message, /会话入口可用|未发送付费问答/)
})

test("Copilot 健康检查：余额 0 不发会话探测", async () => {
  mock.state.balance = { balance: "0", display_amount: "0", display_activity_amount: "0", display_paid_amount: "0", real_balance: "0" }
  mock.state.initCalls = 0
  const plugin = await pluginFor()
  const r = await plugin.auth.action(async () => record(`u-cop0-${Date.now()}`), { id: "ima" }, { id: "copilot-recheck" })
  assert.equal(mock.state.initCalls, 0)
  assert.match(r.message, /仍不可用|未发送/)
})

test("refresh-models 动作强制重读目录", async () => {
  mock.state.balance = { balance: "10", display_amount: "10", display_activity_amount: "10", display_paid_amount: "0", real_balance: "0" }
  const plugin = await pluginFor()
  const r = await plugin.auth.action(async () => record(`u-models-${Date.now()}`), { id: "ima" }, { id: "refresh-models" })
  assert.match(r.message, /已强制刷新/)
})
