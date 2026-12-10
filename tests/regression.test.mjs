// tests/regression.test.mjs —— 本轮全面自检确认的 bug 的离线回归锁
//
// 每条都对应一个「修复前会错、修复后必须对」的行为，不连网。

import assert from "node:assert/strict"
import { test } from "node:test"

const { ImaPlugin, ImaToolsPlugin } = await import("../index.mjs")
const { buildCatalog } = await import("../src/models.mjs")
const { transcript, eventError } = await import("../src/chat.mjs")
const { summarizeCheckin, todayGrants } = await import("../src/activity.mjs")
const { recordOf, accountOf, beijingMidnight } = await import("../src/account.mjs")
const { ImaError, _http } = await import("../src/http.mjs")

test("宿主只认主入口导出函数：工具工厂必须从 index 再导出", () => {
  assert.equal(typeof ImaPlugin, "function")
  assert.equal(typeof ImaToolsPlugin, "function", "缺了它装机后三个只读工具一个都不存在")
})

test("模型 id 冲突：三条同名同类型不同 model_id 的行都要保留", () => {
  const rows = [
    { model_type: 1, model_id: "a", model_name: "X" },
    { model_type: 1, model_id: "b", model_name: "X" },
    { model_type: 1, model_id: "c", model_name: "X" },
  ]
  const { models, index } = buildCatalog(rows, [])
  assert.equal(Object.keys(models).length, 3, "旧代码第三条会被第二条覆盖")
  assert.equal(index.size, 3)
  assert.ok(new Set([...index.values()].map((m) => m.modelId)).size === 3)
})

test("模型条目契约：顶层 tool_call/toolcall/attachment/modalities 与 capabilities 都要写", () => {
  const { models } = buildCatalog([{ model_type: 1, model_id: "a", model_name: "X" }], [])
  const m = Object.values(models)[0]
  assert.equal(m.tool_call, false)
  assert.equal(m.toolcall, false)
  assert.equal(m.attachment, false)
  assert.deepEqual(m.modalities, { input: ["text"], output: ["text"] })
  assert.equal(m.capabilities.input.text, true)
  assert.equal(m.capabilities.output.text, true)
})

test("carryTurns=0/负数/空串：不带历史，而不是把全部历史带上", () => {
  const msgs = [
    { role: "user", content: "a" },
    { role: "assistant", content: "b" },
    { role: "user", content: "c" },
  ]
  for (const limit of [0, -1, ""]) {
    assert.equal(transcript(msgs, 2, limit), "", `limit=${JSON.stringify(limit)} 应为空串`)
  }
})

test("SSE FAILED/ERROR 业务码 0 且无消息：是形状错误，不是空成功", () => {
  const e = eventError("FAILED", { code: 0 })
  assert.ok(e instanceof ImaError)
  assert.equal(e.kind, "shape")
})

test("签到：服务端说「今日已签到」→ done，不是 claimed", () => {
  const r = summarizeCheckin({ grants: [], claim: { ok: false, already: true }, now: Date.now() })
  assert.equal(r.outcome, "done")
})

test("流水时间戳按秒给：归一成毫秒后仍算今天", () => {
  const now = Date.now()
  const sec = Math.floor((beijingMidnight(now) + 60_000) / 1000)
  const rows = [{ title: "每日登录福利", amount: 50, ts: sec }]
  const grants = todayGrants(rows, now)
  assert.equal(grants.length, 1)
  assert.equal(grants[0].amount, 50)
})

test("信封缺 code：是形状错误，不能当成功", () => {
  assert.throws(() => _http.envelope({ answer: "hi" }), (e) => e instanceof ImaError && e.kind === "shape")
})

test("账号记录写回保留顶层 uid：续期整体替换不能抹掉身份", () => {
  const account = { access: "tok", refresh: "ref", uid: "u-1", expires: Date.now() + 3600_000 }
  const rec = recordOf(account)
  assert.equal(rec.uid, "u-1")
  const back = accountOf(rec)
  assert.equal(back.uid, "u-1")
})