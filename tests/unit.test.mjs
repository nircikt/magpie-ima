// tests/unit.test.mjs —— 纯函数：账号解析、目录构造、事件翻译、签到判定

import assert from "node:assert/strict"
import { test } from "node:test"

import {
  accountFromCookie,
  accountFromPaste,
  accountOf,
  applyTokens,
  beijingDay,
  beijingMidnight,
  recordOf,
  stale,
} from "../src/account.mjs"
import { bkn, cookieFor, cookieField, withCookieField } from "../src/http.mjs"
import { buildCatalog, rateOf, slug } from "../src/models.mjs"
import { contextText, isContextMessage, lastUser, eventText, eventThinking, eventError, transcript, conversationOf } from "../src/chat.mjs"
import { pickDayRows, normalizeDayRow, summarizeCheckin, dailyGrants, todayGrants } from "../src/activity.mjs"
import { FREE_ROWS, COPILOT_ROWS } from "./mock-ima.mjs"

const COOKIE =
  "PLATFORM=H5; CLIENT-TYPE=256021; WEB-VERSION=5.16.12; IMA-GUID=guid-abc; IMA-Q36=abc; " +
  "IMA-UID=u1; IMA-TOKEN=tok-123; IMA-REFRESH-TOKEN=ref-123; UID-TYPE=2; TOKEN-TYPE=14"

// ─── 账号 ────────────────────────────────────────────────────────────────────

test("cookie 解析出插件要的全部字段", () => {
  const a = accountFromCookie(COOKIE)
  assert.equal(a.access, "tok-123")
  assert.equal(a.refresh, "ref-123")
  assert.equal(a.uid, "u1")
  assert.equal(a.guid, "abc")
  assert.equal(a.q36, "abc")
  assert.equal(a.clientType, "256021")
  assert.equal(a.idType, "2")
  assert.equal(a.tokenType, "14")
  // 原始 cookie 整段留着，重建时才不会丢不认识的字段
  assert.equal(a.cookie, COOKIE)
})

test("粘贴：整行 header / 裸 token / JSON 都认", () => {
  const viaHeader = accountFromPaste(`x-ima-cookie: ${COOKIE}`)
  assert.equal(viaHeader.access, "tok-123")

  const bare = accountFromPaste("abcdefghijklmnopqrstuvwxyz012345")
  assert.equal(bare.access, "abcdefghijklmnopqrstuvwxyz012345")

  const viaJson = accountFromPaste(JSON.stringify({ access: "tok-j", refresh: "ref-j", uid: "u9" }))
  assert.equal(viaJson.access, "tok-j")
  assert.equal(viaJson.uid, "u9")

  assert.equal(accountFromPaste(""), null)
  assert.equal(accountFromPaste("hello world"), null)
})

test("账号记录存取往返不丢字段", () => {
  const a = accountFromCookie(COOKIE, { accountId: "u1", nickname: "小明" })
  const rec = recordOf(a)
  assert.equal(rec.type, "oauth")
  const back = accountFromPaste(JSON.stringify(rec))
  assert.equal(back.access, a.access)
  assert.equal(back.cookie, a.cookie)
  assert.equal(back.uid, a.uid)
  assert.equal(back.accountId, "u1")
})

test("老插件的裸 token 记录也能读", () => {
  const back = accountOf({ type: "oauth", access: "tok-legacy", refresh: "ref-legacy", expires: Date.now() + 3600_000, uid: "u2" })
  assert.equal(back.access, "tok-legacy")
  assert.equal(back.uid, "u2")
})

test("宿主记录里的 access 是嵌套 JSON 时仍能导入", () => {
  const rec = {
    type: "oauth",
    access: JSON.stringify({ access: "tok-nested", refresh: "ref-nested", uid: "u-nested", expires: Date.now() + 3600_000 }),
    refresh: "ref-nested",
    expires: Date.now() + 3600_000,
    accountId: "u-nested",
  }
  const back = accountOf(rec)
  assert.equal(back.access, "tok-nested")
  assert.equal(back.refresh, "ref-nested")
  assert.equal(back.uid, "u-nested")
})

test("续期改写 cookie 里的两个 token 字段", () => {
  const a = accountFromCookie(COOKIE)
  const next = applyTokens(a, { access: "tok-new", refresh: "ref-new", expires: Date.now() + 7200_000 })
  assert.equal(cookieField(next.cookie, "IMA-TOKEN"), "tok-new")
  assert.equal(cookieField(next.cookie, "IMA-REFRESH-TOKEN"), "ref-new")
  assert.equal(cookieField(next.cookie, "IMA-UID"), "u1", "其它字段不该被动")
})

test("到期判据：缺 expires 视为该续，缺 refresh 则不看窗口", () => {
  assert.equal(stale({ access: "a", refresh: "r" }), true)
  assert.equal(stale({ access: "a", refresh: "r", expires: Date.now() + 3600_000 }, Date.now(), 60_000), false)
  assert.equal(stale({ access: "a", refresh: "r", expires: Date.now() + 60_000 }, Date.now(), 600_000), true)
  assert.equal(stale({ access: "a" }, Date.now(), 600_000), false)
})

test("北京时间切日与零点", () => {
  const at = Date.parse("2026-12-07T12:00:00+08:00")
  assert.equal(beijingDay(at), "2026-12-07")
  // 北京时间 2026-12-07 00:00 == UTC 2026-12-06 16:00
  assert.equal(beijingMidnight(at), Date.parse("2026-12-06T16:00:00Z"))
  // 北京时间凌晨 1 点属于同一天，不能算成前一天
  assert.equal(beijingDay(Date.parse("2026-12-07T01:30:00+08:00")), "2026-12-07")
  assert.equal(beijingDay(Date.parse("2026-12-06T23:30:00+08:00")), "2026-12-06")
})

// ─── 请求头 ──────────────────────────────────────────────────────────────────

test("bkn 由 token 现算且稳定", () => {
  assert.equal(bkn("abc"), bkn("abc"))
  assert.notEqual(bkn("abc"), bkn("abd"))
  assert.match(bkn("tok-123"), /^\d+$/)
  assert.ok(Number(bkn("tok-123")) <= 0x7fffffff)
})

test("有原始 cookie 时优先用它，只换 token", () => {
  const a = { access: "t2", refresh: "r2", cookie: COOKIE }
  const c = cookieFor(a)
  assert.equal(cookieField(c, "IMA-TOKEN"), "t2")
  assert.equal(cookieField(c, "IMA-REFRESH-TOKEN"), "r2")
  assert.equal(cookieField(c, "CLIENT-TYPE"), "256021")
})

test("没有原始 cookie 时按字段现拼，空字段不出现", () => {
  const a = { access: "t1", uid: "u1", clientType: "256021", extensionVersion: "5.16.12", iua: "QUA" }
  const c = cookieFor(a)
  assert.match(c, /IMA-TOKEN=t1/)
  assert.match(c, /IMA-IUA=QUA/)
  assert.ok(!/IMA-REFRESH-TOKEN=/.test(c), "没有 refresh 就不该出现该字段")
  assert.ok(!/;;/.test(c))
})

test("withCookieField 替换与追加", () => {
  assert.equal(withCookieField("A=1; B=2", "B", "9"), "A=1; B=9")
  assert.equal(withCookieField("A=1", "C", "3"), "A=1; C=3")
  assert.equal(withCookieField("", "C", "3"), "C=3")
  assert.equal(withCookieField("A=1", "B", "x$&$1;evil"), "A=1; B=x$&$1evil", "替换串与分号不能注入")
})

// ─── 模型目录 ────────────────────────────────────────────────────────────────

test("倍率解析：解析不到返回 null，不猜", () => {
  assert.equal(rateOf("×0.2"), 0.2)
  assert.equal(rateOf("x4.5 闲时"), 4.5)
  assert.equal(rateOf("免费"), null)
  assert.equal(rateOf(""), null)
})

test("slug 生成合法模型 id", () => {
  assert.equal(slug("DeepSeek-V4.1-Flash"), "deepseek-v4.1-flash")
  assert.equal(slug("Hy3"), "hy3")
  assert.equal(slug("???"), "model")
})

test("目录：免费 + Copilot 两套，Copilot 带前缀与倍率", () => {
  const { models, index, byWire } = buildCatalog(FREE_ROWS, COPILOT_ROWS)
  assert.ok(models["deepseek-v4.1-flash"], "免费模型用裸 id")
  assert.ok(models["deepseek-v4.1-flash-think"], "sub_model_infos 里的思考变体要独立成模型")
  assert.equal(models["deepseek-v4.1-flash"].free, true)

  const copilot = models["copilot/hy3"]
  assert.ok(copilot, "Copilot 模型带 copilot/ 前缀")
  assert.equal(copilot.free, undefined, "Copilot 不是免费")
  assert.equal(copilot.rate, 0.2)
  assert.match(copilot.name, /×0\.2/, "名字里带倍率，用户才能看到代价")

  assert.equal(index.get("copilot/hy3").robot, 15)
  assert.equal(index.get("hy3").robot, 10_000)
  assert.equal(index.get("copilot/kimi-k3").rate, 4.5)
  assert.equal(models["hy3"].api.id, "official_0", "api.id 必须是上游 wire id")
  assert.equal(byWire.get("official_3").id, "deepseek-v4.1-flash")
})

test("目录过滤明确 disabled/offline 的模型", () => {
  const rows = [
    { model_type: 0, model_id: "official_0", model_name: "Hy3" },
    { model_type: 1, model_id: "official_1", model_name: "Offline", status: "offline" },
    { model_type: 2, model_id: "official_2", model_name: "Disabled", disabled: true },
  ]
  const { models } = buildCatalog(rows, [])
  assert.deepEqual(Object.keys(models), ["hy3"])
})

test("两套目录里同一个自定义模型只出现一次", () => {
  const custom = [{ model_type: 9001, model_id: "custom_1", model_name: "我的模型" }]
  const { models } = buildCatalog([...FREE_ROWS, ...custom], [...custom], { includeCopilot: true })
  const hits = Object.values(models).filter((m) => String(m.name).includes("我的模型"))
  assert.equal(hits.length, 1, "同一个自定义模型只列一次")
  assert.equal(hits[0].rate, undefined, "免费目录先到，不该被标成算力模型")
})

test("关掉 Copilot 后目录里没有 copilot/ 前缀", () => {
  const { models } = buildCatalog(FREE_ROWS, COPILOT_ROWS, { includeCopilot: false })
  assert.equal(Object.keys(models).some((k) => k.startsWith("copilot/")), false)
})

// ─── 事件翻译 ────────────────────────────────────────────────────────────────

test("MESSAGE / THINKING / STRUCTURED_BLOCK 三种正文都读得出来", () => {
  assert.equal(eventText(JSON.stringify({ Text: "正文" })), "正文")
  assert.equal(eventThinking(JSON.stringify({ Message: "思考", Status: 1 })), "思考")
  const structured = JSON.stringify({
    Data: { text_message: { Text: "块正文" }, thinking_message: { Message: "块思考" } },
  })
  assert.equal(eventText(structured), "块正文")
  assert.equal(eventThinking(structured), "块思考")
  assert.equal(eventText("不是 JSON"), "")
})

test("控制事件的业务码翻译成人话", () => {
  assert.equal(eventError("COMPLETED", JSON.stringify({ Code: 0 })), null)
  assert.equal(eventError("CLOSE", "{}"), null)
  const busy = eventError("COMPLETED", JSON.stringify({ Code: 3 }))
  assert.equal(busy.code, 3)
  assert.match(busy.message, /限流/)
  assert.match(eventError("ERROR", JSON.stringify({ Code: 1411 })).message, /不能用这个模型/)
})

test("客户端塞进 user 消息里的上下文要原样带入", () => {
  const ctx = { role: "user", content: "<system-reminder>…</system-reminder>" }
  assert.equal(isContextMessage(ctx), true)
  const messages = [
    { role: "user", content: "真正的问题" },
    { role: "assistant", content: "回答" },
    ctx,
  ]
  assert.deepEqual(lastUser(messages), { text: "真正的问题", index: 0 })
  assert.match(contextText(messages), /system-reminder/)
  assert.equal(transcript(messages, 0), "", "没历史时不编历史")
  assert.match(conversationOf(messages, "sid"), /^session:sid$/)
})

test("最后一条普通 user 为空时返回空问题，不倒回旧问题", () => {
  const messages = [
    { role: "user", content: "旧问题" },
    { role: "user", content: "" },
  ]
  assert.equal(lastUser(messages).text, "")
  assert.equal(lastUser(messages).index, 1)
})

test("历史不伪装工具通道，只保留普通 user/assistant 文本", () => {
  const messages = [
    { role: "system", content: "你是编码代理" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", function: { name: "read_file", arguments: '{"path":"README.md"}' } }] },
    { role: "tool", tool_call_id: "c1", content: "# magpie-ima" },
    { role: "user", content: "总结文件" },
  ]
  const carried = transcript(messages, 4, 8)
  assert.doesNotMatch(carried, /read_file|tool_calls|工具 c1|# magpie-ima/)
  assert.match(carried, /总结文件/)
})

// ─── 活动与签到 ──────────────────────────────────────────────────────────────

test("活动日历：各种外壳都能挖出按天的行", () => {
  const rows = [{ date: "2026-12-07", status: 3, button: "签到", reward: 50 }]
  assert.equal(pickDayRows({ data: { activities: rows } }).length, 1)
  assert.equal(pickDayRows({ activities: rows }).length, 1)
  assert.equal(pickDayRows({ data: { days: rows } }).length, 1)
  assert.equal(pickDayRows({ code: 0 }).length, 0, "没有数组就给空，不猜")
  const d = normalizeDayRow(rows[0])
  assert.equal(d.button, "签到")
  assert.equal(d.reward, 50)
})

test("流水按北京时间切今天", () => {
  const now = Date.parse("2026-12-07T12:00:00+08:00")
  const rows = [
    { title: "每日登录福利", amount: 50, ts: Date.parse("2026-12-07T09:12:00+08:00") },
    { title: "每日登录福利", amount: 50, ts: Date.parse("2026-12-06T09:12:00+08:00") },
  ]
  const grants = todayGrants(rows, now)
  assert.equal(grants.length, 1)
  assert.equal(dailyGrants(grants)[0].amount, 50)
  assert.equal(todayGrants([{ title: "x", amount: 1, ts: now + 8 * 86400_000 }], now).length, 0, "未来时间不算今天")
})

test("签到判定：六种情况各自的 outcome", () => {
  const now = Date.parse("2026-12-07T12:00:00+08:00")

  // 流水已到账 → done（服务端发的）
  const paid = summarizeCheckin({
    grants: [{ title: "每日登录福利", amount: 50, ts: now - 3600_000 }],
    now,
  })
  assert.equal(paid.outcome, "done")
  assert.equal(paid.credit, 50)

  // 领取成功 → claimed
  const claimed = summarizeCheckin({ claim: { ok: true, credit: 50 }, now })
  assert.equal(claimed.outcome, "claimed")
  assert.equal(claimed.credit, 50)

  // 领取被 403 指纹校验拒绝 → failed，消息指出重新登录，不锁到次日
  const refused = summarizeCheckin({ claim: { ok: false, refused: true }, now })
  assert.equal(refused.outcome, "failed")
  assert.equal(refused.refused, true)
  assert.equal(refused.until, undefined)
  assert.match(refused.message, /指纹|重新扫码/)
  assert.doesNotMatch(refused.message, /只允许官方|只放官方/)

  // 上游 code 1002 today already checked in → already → done
  const already = summarizeCheckin({ claim: { ok: false, already: true, code: 1002, message: "today already checked in" }, now })
  assert.equal(already.outcome, "done")
  assert.doesNotMatch(already.message, /失败|未完成/)

  // 日历说已领 → done
  const done = summarizeCheckin({
    activity: { ok: true, days: [1], today: { button: "已领取", reward: 50 }, claimable: [], claimed: [1] },
    now,
  })
  assert.equal(done.outcome, "done")

  // 日历说窗口关了 → ineligible
  const closed = summarizeCheckin({
    activity: { ok: true, days: [1], today: { button: "已过期", reward: 50 }, claimable: [], claimed: [] },
    now,
  })
  assert.equal(closed.outcome, "ineligible")

  // 什么都没有 → failed
  assert.equal(summarizeCheckin({ now }).outcome, "failed")
})
