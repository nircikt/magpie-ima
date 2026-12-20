// tests/e2e.test.mjs —— 对着本地假 ima 把九个钩子跑一遍
//
// 覆盖：流式/非流式对话、会话头、模型目录、额度卡片、签到三种结局、
// 续期单飞、粘贴登录态自检、扫码换 token。

import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { startMock } from "./mock-ima.mjs"

// 隔离 HOME：插件会把种子文件写到 ~/.cache/magpie/ima，测试不能碰用户真实目录
const TEST_HOME = process.env.MAGPIE_IMA_TEST_HOME || mkdtempSync(join(tmpdir(), "magpie-ima-"))
process.env.USERPROFILE = TEST_HOME
process.env.HOME = TEST_HOME
process.env.LOCALAPPDATA = join(TEST_HOME, "AppData", "Local")

const mock = await startMock()
process.env.MAGPIE_IMA_HOST = mock.url

const { ImaPlugin } = await import("../index.mjs")
const { exchangeLogin } = await import("../src/login-qr.mjs")
const { accountOf, beijingDay, beijingMidnight, saveSeed, SEED_FILE } = await import("../src/account.mjs")

// 「今天」的流水时间戳：刚过北京零点时 Date.now()-1h 会落到昨天，
// 用 max(今天零点+1s, now-60s) 保证既在今天又不晚于现在。
const todayTs = () => Math.max(beijingMidnight() + 1000, Date.now() - 60_000)
const { readActivity, clearActivityCache } = await import("../src/activity.mjs")

after(async () => {
  await mock.close()
  try {
    rmSync(TEST_HOME, { recursive: true, force: true })
  } catch {}
})

const cookie = (uid, token = "tok-good") =>
  `PLATFORM=H5; CLIENT-TYPE=256021; WEB-VERSION=5.16.12; IMA-GUID=guid-${uid}; IMA-Q36=${uid}; IMA-UID=${uid}; IMA-TOKEN=${token}; IMA-REFRESH-TOKEN=ref-${uid}; UID-TYPE=2; TOKEN-TYPE=14`

function record(uid, { token = "tok-good", expires = Date.now() + 3600_000, refresh } = {}) {
  const c = cookie(uid, token)
  return {
    type: "oauth",
    access: JSON.stringify({
      access: token,
      refresh: refresh ?? `ref-${uid}`,
      expires,
      uid,
      guid: uid,
      q36: uid,
      clientType: "256021",
      extensionVersion: "5.16.12",
      cookie: c,
      source: "test",
    }),
    refresh: refresh ?? `ref-${uid}`,
    expires,
    accountId: uid,
  }
}

const pluginWith = async (options = {}) => {
  const saved = []
  const client = {
    app: { log: () => {} },
    auth: { set: async (input) => saved.push(input) },
  }
  const plugin = await ImaPlugin({ client, magpie: { option: (_p, key) => options[key] } })
  return { plugin, saved }
}

const chatBody = (model, stream) =>
  JSON.stringify({
    model,
    stream,
    messages: [
      { role: "system", content: "你是助手" },
      { role: "user", content: "打个招呼" },
    ],
  })

const callChat = async (plugin, auth, { model = "ima/deepseek-v4.1-flash", stream = true, session = "s-1" } = {}) => {
  const loader = await plugin.auth.loader(async () => auth)
  return loader.fetch(`${mock.url}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-ima-session": session },
    body: chatBody(model, stream),
  })
}

// ─── 对话 ────────────────────────────────────────────────────────────────────

test("流式对话：正文与思考分流，最后一帧带 finish_reason", async () => {
  const { plugin } = await pluginWith()
  const res = await callChat(plugin, record("u-chat"))
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)

  const text = await res.text()
  const frames = text
    .split("\n\n")
    .filter((s) => s.startsWith("data: ") && !s.includes("[DONE]"))
    .map((s) => JSON.parse(s.slice(6)))

  const content = frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("")
  const reasoning = frames.map((f) => f.choices?.[0]?.delta?.reasoning_content ?? "").join("")
  assert.equal(content, "你好，世界")
  assert.equal(reasoning, "", "普通模型不应把上游思考过程当正文泄漏")
  assert.ok(text.includes("data: [DONE]"))
  assert.equal(frames[frames.length - 1].choices[0].finish_reason, "stop")
})

test("非流式对话：拼成 chat.completion", async () => {
  const { plugin } = await pluginWith()
  const res = await callChat(plugin, record("u-chat2"), { stream: false })
  const data = await res.json()
  assert.equal(data.object, "chat.completion")
  assert.equal(data.choices[0].message.content, "你好，世界")
  assert.equal(data.choices[0].message.reasoning_content, undefined)
  assert.equal(data.choices[0].finish_reason, "stop")
})

test("思考模型才回传 reasoning_content", async () => {
  const { plugin } = await pluginWith()
  const res = await callChat(plugin, record("u-chat-think"), { model: "ima/deepseek-v4.1-flash-think", session: "s-think" })
  const text = await res.text()
  const frames = text
    .split("\n\n")
    .filter((s) => s.startsWith("data: ") && !s.includes("[DONE]"))
    .map((s) => JSON.parse(s.slice(6)))
  const reasoning = frames.map((f) => f.choices?.[0]?.delta?.reasoning_content ?? "").join("")
  assert.equal(reasoning, "想一想")
})

test("调用方用 wire id（api.id）也能解析回模型", async () => {
  const { plugin } = await pluginWith()
  const auth = record("u-chat-wire")
  await plugin.provider.models({}, { auth })
  const res = await callChat(plugin, auth, { model: "ima/official_paid_hy3", stream: false, session: "s-wire" })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).choices[0].message.content, "你好，世界")
})

test("不存在的模型回 404；未登录回 401 + Sign-In 头", async () => {
  const { plugin } = await pluginWith()
  const notFound = await callChat(plugin, record("u-chat3"), { model: "ima/nope" })
  assert.equal(notFound.status, 404)

  const loader = await plugin.auth.loader(async () => ({ type: "oauth", access: "", refresh: "", expires: 0 }))
  const unauth = await loader.fetch(`${mock.url}/chat/completions`, { method: "POST", body: chatBody("ima/hy3", true) })
  assert.equal(unauth.status, 401)
  assert.equal(unauth.headers.get("X-Magpie-Sign-In"), "expired")
  assert.equal((await unauth.json()).error.code, 41)
})

test("死票：问答接口拒绝后报 401 expired，不拿死票硬撞", async () => {
  const { plugin } = await pluginWith()
  const auth = record("u-dead", { token: "bad", refresh: "" })
  const loader = await plugin.auth.loader(async () => auth)
  const res = await loader.fetch(`${mock.url}/chat/completions`, { method: "POST", body: chatBody("ima/hy3", true) })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("X-Magpie-Sign-In"), "expired")
})

// ─── 目录 ────────────────────────────────────────────────────────────────────

test("模型目录：免费 + Copilot 一起给，Copilot 带倍率", async () => {
  const { plugin } = await pluginWith()
  const models = await plugin.provider.models({}, { auth: record("u-models") })
  assert.ok(models["hy3"], "免费模型在")
  assert.ok(models["copilot/hy3"], "Copilot 模型在")
  assert.equal(models["copilot/hy3"].rate, 0.2)
  assert.equal(models["deepseek-v4.1-flash-think"].capabilities.reasoning, true)
  assert.equal(models["hy3"].capabilities.toolcall, false, "ima 上游没有原生工具协议")
  assert.equal(models["hy3"].toolcall, false)
  assert.equal(models["hy3"].tool_call, undefined, "动态目录不应写静态形态字段")
})

test("关掉 Copilot 选项后目录里只剩免费模型", async () => {
  const { plugin } = await pluginWith({ includeCopilot: false })
  const models = await plugin.provider.models({}, { auth: record("u-models2") })
  assert.ok(models["hy3"])
  assert.equal(Object.keys(models).some((k) => k.startsWith("copilot/")), false)
})

// ─── 额度与活动 ──────────────────────────────────────────────────────────────

test("额度卡片：总额 + 每日福利 + 活动算力，全部 aside", async () => {
  const { plugin } = await pluginWith()
  mock.state.grants = [
    { title: "每日登录福利", amount: 50, ts: todayTs() },
    { title: "活动奖励", amount: 20, ts: todayTs() },
  ]
  const today = beijingDay()
  const yesterday = new Date(Date.now() + 8 * 3600_000 - 86400_000).toISOString().slice(0, 10)
  mock.state.activityRows = [
    { date: today, status: 4, button: "已领取", reward: 50 },
    { date: yesterday, status: 4, button: "已领取", reward: 50 },
    { date: "连续7天", status: 1, button: "连续7天签到解锁", reward: "100算力" },
  ]
  mock.state.availableActivities = [{ activity_id: "act-1", activity_type: 1001, status: 0, infos: { "0": { entrance_text: "每日任务", jump_url: "https://ima.qq.com/task" } } }]
  const usage = await plugin.auth.usage(async () => record("u-usage"))
  assert.equal(usage.balance, "279.4 算力")
  assert.equal(usage.user, "u-usage")
  const names = usage.windows.map((w) => w.name)
  assert.ok(names.includes("每日福利"))
  assert.ok(names.includes("活动算力"))
  assert.ok(names.includes("签到日历"))
  assert.ok(names.includes("活动任务"))
  assert.ok(usage.windows.every((w) => w.aside === true), "全部 aside：不画假占比")
  assert.match(usage.windows.find((w) => w.name === "每日福利").display, /今日已到账 \+50/)
  assert.match(usage.windows.find((w) => w.name === "签到日历").display, /周奖励/)
  assert.equal(usage.checkin.weekly, "连续7天签到解锁")
  mock.state.grants = []
  mock.state.activityRows = []
  mock.state.availableActivities = []
})

test("新版宿主 cardActions：额度卡暴露可执行动作", async () => {
  const plugin = await ImaPlugin({ magpie: { option: () => undefined, cardActions: true } })
  const usage = await plugin.auth.usage(async () => record("u-actions"))
  assert.deepEqual(usage.actions.map((a) => a.id), ["open-imaclient", "reimport-local", "open-claim"])
  assert.ok(usage.actions.length <= 4, "宿主只显示前 4 个动作")
  const open = await plugin.auth.action(async () => record("u-actions"), { id: "ima" }, { id: "open-imaclient" })
  assert.match(open.url, /^https:/)
  const reimport = await plugin.auth.action(async () => record("u-actions"), { id: "ima" }, { id: "reimport-local" })
  assert.match(reimport.message, /本机|扫码/)
})

test("动态动作：可领时出现 claim-now；余额 0 时出现 copilot-recheck", async () => {
  const today = beijingDay()
  mock.state.grants = []
  mock.state.activityRows = [{ date: today, status: 3, button: "签到", reward: 50 }]
  const plugin = await ImaPlugin({ magpie: { option: () => undefined, cardActions: true } })
  const claimable = await plugin.auth.usage(async () => record("u-actions-claimable"))
  assert.deepEqual(claimable.actions.map((a) => a.id), ["claim-now", "open-imaclient", "reimport-local", "open-claim"])
  assert.equal(claimable.checkin.claimable, true)
  assert.equal(claimable.checkin.target, 50)
  const daily = claimable.windows.find((w) => w.name === "每日福利")
  assert.equal(daily.used, undefined)
  assert.equal(daily.remaining, undefined)
  assert.match(daily.display, /今日可领|今日已到账/)
  const oldBalance = mock.state.balance
  mock.state.activityRows = []
  mock.state.balance = { balance: "0", display_amount: "0", display_activity_amount: "0", display_paid_amount: "0", real_balance: "0" }
  try {
    const zero = await plugin.auth.usage(async () => record("u-actions-zero"))
    assert.deepEqual(zero.actions.map((a) => a.id), ["open-imaclient", "reimport-local", "copilot-recheck", "open-claim"])
    assert.equal(zero.balanceTotal, 0)
    const still = await plugin.auth.action(async () => record("u-actions-zero"), { id: "ima" }, { id: "copilot-recheck" })
    assert.match(still.message, /仍不可用|0/)
    mock.state.balance = oldBalance
    const back = await plugin.auth.action(async () => record("u-actions-zero"), { id: "ima" }, { id: "copilot-recheck" })
    assert.match(back.message, /会话入口可用|未发送付费问答/)
  } finally {
    mock.state.balance = oldBalance
  }
})

test("卡片立即签到：真实领取 +50 → 文案到账；再次点按 code 1002 → 今日已签到", async () => {
  mock.state.grants = []
  mock.state.checkin = "ok"
  const plugin = await ImaPlugin({ magpie: { option: () => undefined, cardActions: true } })
  const auth = async () => record("u-claim-now")
  const first = await plugin.auth.action(auth, { id: "ima" }, { id: "claim-now" })
  assert.match(first.message, /签到成功，\+50 算力/)
  mock.state.checkin = "already1002"
  const second = await plugin.auth.action(auth, { id: "ima" }, { id: "claim-now" })
  assert.match(second.message, /今日已签到/)
  assert.doesNotMatch(second.message, /失败|未完成/)
  mock.state.checkin = "ok"
})

test("usage 支持取消与 asked 强制刷新", async () => {
  const { plugin } = await pluginWith()
  const ac = new AbortController()
  ac.abort()
  const cancelled = await plugin.auth.usage(async () => record("u-usage-cancel"), undefined, { signal: ac.signal })
  assert.match(cancelled.error, /取消/)
  assert.deepEqual(cancelled.windows, [])

  const uid = "u-usage-force"
  const count = () => mock.state.calls.filter((c) => c.path.endsWith("/get_balance") && c.cookie.includes(uid)).length
  await plugin.auth.usage(async () => record(uid))
  const before = count()
  await plugin.auth.usage(async () => record(uid), undefined, { asked: true })
  assert.ok(count() > before, "asked 应绕过余额缓存")
})

test("活动日历：可领与已领不重复计数", async () => {
  // 日期按北京时间现算：写死某一天会让这条用例在次日变成「today 是 null」的假失败
  const today = beijingDay()
  const yesterday = new Date(Date.now() + 8 * 3600_000 - 86400_000).toISOString().slice(0, 10)
  mock.state.activityRows = [
    { date: today, status: 3, button: "签到", reward: 50 },
    { date: yesterday, status: 4, button: "已领取", reward: 50 },
  ]
  clearActivityCache()
  const act = await readActivity(accountOf(record("u-usage2")))
  assert.equal(act.claimable.length, 1)
  assert.equal(act.claimed.length, 1)
  assert.equal(act.today.button, "签到")
  mock.state.activityRows = []
})

// ─── 签到 ────────────────────────────────────────────────────────────────────

test("签到：接口领到了 → claimed", async () => {
  mock.state.checkin = "ok"
  mock.state.grants = []
  const { plugin } = await pluginWith()
  const r = await plugin.auth.checkin(async () => record("u-ci1"), { id: "ima" })
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 50)
})

test("签到：流水已到账 → done，credit 取流水金额", async () => {
  mock.state.grants = [{ title: "每日登录福利", amount: 50, ts: todayTs() }]
  const { plugin } = await pluginWith()
  const r = await plugin.auth.checkin(async () => record("u-ci2"), { id: "ima" })
  assert.equal(r.outcome, "done")
  assert.equal(r.credit, 50)
  mock.state.grants = []
})

test("签到：403 指纹拒绝 → failed，不返回 action_required/inactive，不锁到次日", async () => {
  mock.state.checkin = "refused"
  const plugin = await ImaPlugin({
    magpie: { option: () => undefined, checkinActionRequired: true },
  })
  const r = await plugin.auth.checkin(async () => record("u-ci-action"), { id: "ima" })
  assert.equal(r.outcome, "failed")
  assert.equal(r.refused, true)
  assert.equal(r.until, undefined)
  assert.match(r.message, /指纹|重新扫码/)
  assert.doesNotMatch(r.message, /只允许官方|只放官方/)
  mock.state.checkin = "ok"
})

test("签到：上游 code 1002 已签到 → done，不报失败", async () => {
  mock.state.grants = []
  mock.state.checkin = "already1002"
  const { plugin } = await pluginWith()
  const r = await plugin.auth.checkin(async () => record("u-ci1002"), { id: "ima" })
  assert.equal(r.outcome, "done")
  assert.match(r.message, /已签到/)
  mock.state.checkin = "ok"
})

test("签到：当天重复调用走冷却，不再打上游", async () => {
  const { plugin } = await pluginWith()
  const auth = record("u-ci4")
  const first = await plugin.auth.checkin(async () => auth, { id: "ima" })
  const before = mock.state.calls.filter((c) => c.path.endsWith("/check_in")).length
  const second = await plugin.auth.checkin(async () => auth, { id: "ima" })
  const afterCount = mock.state.calls.filter((c) => c.path.endsWith("/check_in")).length
  assert.deepEqual(second, first)
  assert.equal(afterCount, before, "冷却期内不该再打上游")
})

test("签到：没登录 → ineligible", async () => {
  const { plugin } = await pluginWith()
  const r = await plugin.auth.checkin(async () => ({ type: "oauth", access: "", refresh: "", expires: 0 }), { id: "ima" })
  assert.equal(r.outcome, "ineligible")
})

// ─── 续期 ────────────────────────────────────────────────────────────────────

test("续期单飞：并发调用只花一次 refresh token，并写回账号", async () => {
  const { plugin, saved } = await pluginWith()
  const auth = record("u-refresh", { token: "tok-old", expires: Date.now() - 1000, refresh: "ref-once" })
  const before = mock.state.refreshCount
  await Promise.all([
    plugin.auth.usage(async () => auth),
    plugin.auth.usage(async () => auth),
    plugin.auth.usage(async () => auth),
  ])
  assert.equal(mock.state.refreshCount - before, 1, `并发三次只该续期一次，实际 ${mock.state.refreshCount - before}`)
  await new Promise((r) => setTimeout(r, 50))
  const written = saved.at(-1)
  assert.ok(written, "续期后要把新票写回 magpie")
  assert.match(written.body.access, /tok-\d+/)
})

// ─── 登录 ────────────────────────────────────────────────────────────────────

test("粘贴登录态：能用的 cookie 存下来，死的被拒", async () => {
  const { plugin } = await pluginWith()
  const paste = await plugin.auth.methods.find((m) => /粘贴/.test(m.label)).authorize()

  const ok = await paste.callback(cookie("u-paste"))
  assert.equal(ok.type, "success")
  assert.match(ok.access, /"uid":"u-paste"/)

  const bad = await paste.callback(cookie("u-paste", "bad"))
  assert.equal(bad.type, "failed")
})

test("扫码换 token：用 code 换到账号并拼好 cookie", async () => {
  const account = await exchangeLogin("wx-code-123", "qimei36test")
  assert.equal(account.uid, "u-qr")
  assert.equal(account.access, "qr-token")
  assert.equal(account.refresh, "qr-refresh")
  assert.equal(account.source, "qr")
  assert.ok(account.cookie.includes("IMA-TOKEN=qr-token"))
  assert.ok(account.cookie.includes("IMA-Q36=qimei36test"))
  assert.ok(account.cookie.includes("IMA-GUID=guid-qimei36test"))
})

test("本机导入在没有客户端时给出可执行的提示", async () => {
  const { plugin } = await pluginWith()
  // 前面的登录测试会写种子文件，这里先清掉，才测得到「没有客户端」的场景
  rmSync(join(TEST_HOME, ".cache", "magpie", "ima", "login.json"), { force: true })
  const local = plugin.auth.methods.find((m) => /本机/.test(m.label))
  const r = await local.authorize().then((x) => x.callback())
  assert.equal(r.type, "failed")
  assert.match(r.error, /扫码|种子|JSON/)
})

test("本机导入过期 token：先 refresh 再验证，保存续期后的 cookie", async () => {
  saveSeed({
    access: "expired-tok",
    refresh: "ref-local",
    expires: Date.now() - 60_000,
    uid: "u-local",
    guid: "g-local",
    q36: "q36-local",
    clientType: "256021",
    extensionVersion: "5.16.12",
    cookie: "PLATFORM=H5; CLIENT-TYPE=256021; IMA-Q36=q36-local; IMA-UID=u-local; IMA-TOKEN=expired-tok; IMA-REFRESH-TOKEN=ref-local",
  })
  try {
    const { plugin } = await pluginWith()
    const local = plugin.auth.methods.find((m) => /本机/.test(m.label))
    const r = await local.authorize().then((x) => x.callback())
    assert.equal(r.type, "success")
    const a = accountOf(r)
    assert.ok(a.expires > Date.now())
    assert.match(a.cookie, /IMA-TOKEN=tok-\d+/)
    assert.match(a.cookie, /IMA-REFRESH-TOKEN=ref-\d+/)
  } finally {
    rmSync(SEED_FILE, { force: true })
  }
})

// ─── 配置钩子 ────────────────────────────────────────────────────────────────

test("config 钩子给宿主一份可用的 provider 表", async () => {
  const { plugin } = await pluginWith()
  const cfg = {}
  plugin.config(cfg)
  const p = cfg.provider.ima
  assert.equal(p.api, `${mock.url}/cgi-bin`)
  assert.ok(Object.keys(p.models).length > 0)
  assert.equal(p.npm, "@ai-sdk/openai-compatible")
})
