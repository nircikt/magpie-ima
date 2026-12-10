// tests/tools.test.mjs —— 直接 import 真实 tools.mjs，在假 ima 上验证只读、凭据与 abort
//
// 覆盖：无账号 / 坏账号、额度摘要、签到只读不写、登录探测不碰问答端点、
// 宿主 AbortSignal 透到 HTTP 层。所有 token / cookie 都是运行时拼出来的，
// 测试源码里不出现完整字面量。

import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// constants.mjs 在 import 时就读 env，所以必须在 import tools.mjs 之前设好。
const TEST_HOME = mkdtempSync(join(tmpdir(), "ima-tools-"))
process.env.USERPROFILE = TEST_HOME
process.env.HOME = TEST_HOME

const { startMock } = await import("./mock-ima.mjs")
const mock = await startMock()
process.env.MAGPIE_IMA_HOST = mock.url

const mod = await import("../tools.mjs")
const { ImaToolsPlugin } = mod
const { normalize, recordOf } = await import("../src/account.mjs")
const { clearActivityCaches } = await import("../src/activity.mjs")

const DIR = join(TEST_HOME, "auth")
mkdirSync(DIR, { recursive: true })
const EMPTY = join(TEST_HOME, "empty")
mkdirSync(EMPTY, { recursive: true })

const tokenOf = (name) => ["tok", name].join("-")
const refreshOf = (name) => ["ref", name].join("-")
const uidOf = (name) => ["u", name].join("")

function cookieOf(uid, token) {
  return [
    "PLATFORM=H5",
    "CLIENT-TYPE=256021",
    `IMA-UID=${uid}`,
    `IMA-TOKEN=${token}`,
    `IMA-REFRESH-TOKEN=${refreshOf(uid)}`,
  ].join("; ")
}

function goodRecord(uid = uidOf("1")) {
  const token = tokenOf("good")
  const account = normalize({
    access: token,
    refresh: refreshOf(uid),
    uid,
    cookie: cookieOf(uid, token),
    source: "tools-test",
  })
  return recordOf(account)
}

function writeAuth(records) {
  writeFileSync(join(DIR, "plugin-auth.json"), JSON.stringify(records), "utf8")
}

// 每个用例前清掉跨用例共享的上游缓存：mock 状态在用例间会变，缓存不该把上一个
// 用例的余额/日历/流水带给下一个用例（真实运行时按账号+token 键控，不受影响）。
const pluginFor = () => {
  clearActivityCaches()
  return ImaToolsPlugin({ directory: DIR })
}
const callsSince = (n) => mock.state.calls.slice(n).map((c) => c.path)

after(async () => {
  await mock.close()
  rmSync(TEST_HOME, { recursive: true, force: true })
})

test("入口只导出一个工厂，三个工具短名与 schema 齐全", async () => {
  assert.deepEqual(Object.keys(mod), ["ImaToolsPlugin"])
  assert.equal(typeof ImaToolsPlugin, "function")

  const plugin = await pluginFor()
  assert.deepEqual(Object.keys(plugin.tool).sort(), ["ima_checkin_status", "ima_probe", "ima_quota"])
  for (const [shortName, tool] of Object.entries(plugin.tool)) {
    assert.ok(/^[A-Za-z0-9_-]{1,48}$/.test(shortName), `工具名 ${shortName} 必须是短名`)
    assert.equal(typeof tool.description, "string")
    assert.ok(tool.description.length > 0)
    assert.equal(tool.args.type, "object")
    assert.deepEqual(tool.args.properties, {})
    assert.deepEqual(tool.args.required, [])
    assert.equal(tool.args.additionalProperties, false)
    assert.equal(typeof tool.execute, "function")
  }
})

test("无账号：返回结构化错误，不臆造额度", async () => {
  const plugin = await pluginFor()
  const before = mock.state.calls.length
  const r = await plugin.tool.ima_quota.execute({}, { directory: EMPTY })
  assert.equal(r.ok, false)
  assert.equal(r.error.code, "NO_ACCOUNT")
  assert.match(r.error.message, /登录/)
  assert.equal(mock.state.calls.length, before)
})

test("坏账号：占位符令牌不出回包", async () => {
  const secret = "{{" + ["SECRET", "unit"].join("_") + "}}"
  writeAuth({ ima: { type: "oauth", access: secret } })
  const plugin = await pluginFor()
  const r = await plugin.tool.ima_probe.execute({}, { directory: DIR })
  assert.equal(r.ok, false)
  assert.equal(r.error.code, "BAD_ACCOUNT")
  assert.equal(JSON.stringify(r).includes(secret), false)
})

test("ima_quota：真读余额/流水/日历，输出可读摘要", async () => {
  writeAuth({ ima: goodRecord() })
  mock.state.grants = []
  mock.state.activityRows = []
  const before = mock.state.calls.length
  const plugin = await pluginFor()
  const r = await plugin.tool.ima_quota.execute({}, { directory: DIR })

  assert.equal(r.ok, true)
  assert.equal(r.tool, "ima_quota")
  assert.match(r.message, /算力/)
  assert.match(r.balance, /算力/)
  assert.equal(r.detail.total, 279.4)
  assert.ok(Array.isArray(r.windows) && r.windows.length >= 2)
  assert.ok(r.windows.every((w) => w.aside === true && typeof w.display === "string"))

  const calls = callsSince(before)
  assert.ok(calls.some((p) => p.endsWith("/token_manager/get_balance")))
  assert.ok(calls.some((p) => p.endsWith("/token_manager/get_history")))
  assert.ok(calls.some((p) => p.endsWith("/get_activity_info")))
  assert.equal(calls.some((p) => p.endsWith("/assistant/qa")), false)
})

test("ima_checkin_status：只读流水与日历，不执行领取", async () => {
  writeAuth({ ima: goodRecord() })
  mock.state.grants = [{ title: "每日登录福利", amount: 50, ts: Date.now() }]
  mock.state.activityRows = [{ day: "今日", top: "今日", status: 4, button: "已领取", reward: "50算力" }]
  const before = mock.state.calls.length
  const plugin = await pluginFor()
  const r = await plugin.tool.ima_checkin_status.execute({}, { directory: DIR })

  assert.equal(r.ok, true)
  assert.equal(r.readOnly, true)
  assert.equal(r.outcome, "done")
  assert.equal(r.credit, 50)
  assert.match(r.message, /福利|到账|领取/)

  const calls = callsSince(before)
  assert.ok(calls.some((p) => p.endsWith("/get_history")))
  assert.ok(calls.some((p) => p.endsWith("/get_activity_info")))
  assert.equal(calls.some((p) => p.includes("check_in")), false, "只读工具不许调用领取端点")
  assert.equal(calls.some((p) => p.endsWith("/assistant/qa")), false)
})

test("ima_probe：只探登录态，不调用问答/会话端点，不消费聊天额度", async () => {
  writeAuth({ ima: goodRecord() })
  const before = mock.state.calls.length
  const plugin = await pluginFor()
  const r = await plugin.tool.ima_probe.execute({}, { directory: DIR })

  assert.equal(r.ok, true)
  assert.equal(r.signedIn, true)
  assert.equal(r.tokenValid, true)
  assert.match(r.message, /没有调用问答/)

  const calls = callsSince(before)
  assert.ok(calls.some((p) => p.endsWith("/token_manager/get_balance")))
  assert.equal(calls.some((p) => p.endsWith("/assistant/qa")), false)
  assert.equal(calls.some((p) => p.endsWith("/init_session")), false)
  assert.equal(calls.some((p) => p.includes("check_in")), false)
})

test("abort：宿主 signal 透到 HTTP 层，已取消时不再发上游请求", async () => {
  writeAuth({ ima: goodRecord() })
  const plugin = await pluginFor()
  const realFetch = globalThis.fetch
  let seenSignal = null
  globalThis.fetch = async (input, init) => {
    seenSignal = init?.signal
    return await realFetch(input, init)
  }
  try {
    // ① 正常请求：挂到 fetch 上的必须是会跟着宿主 abort 的信号。
    const live = new AbortController()
    const before = mock.state.calls.length
    const ok = await plugin.tool.ima_probe.execute({}, { directory: DIR, abort: live.signal })
    assert.equal(ok.ok, true)
    assert.ok(seenSignal && typeof seenSignal.addEventListener === "function", "postJson 必须把 signal 交给 fetch")
    live.abort()
    await Promise.resolve()
    assert.equal(seenSignal.aborted, true, "宿主 abort 必须传到底层 signal")
    assert.equal(mock.state.calls.length, before + 1)

    // ② 已取消：http 层短路，mock 收不到请求，错误里带取消证据。
    const cancelled = new AbortController()
    cancelled.abort()
    const beforeCancelled = mock.state.calls.length
    const r = await plugin.tool.ima_probe.execute({}, { directory: DIR, abort: cancelled.signal })
    assert.equal(r.ok, false)
    assert.equal(r.error.code, "ABORTED")
    assert.match(r.error.detail ?? "", /get_balance/)
    assert.equal(mock.state.calls.length, beforeCancelled)
  } finally {
    globalThis.fetch = realFetch
  }
})
