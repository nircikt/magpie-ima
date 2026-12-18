// tests/regression9.test.mjs —— 1.0.20 回归锁：300104 Copilot 拒绝不再塌成可重试 502
//
// 现场证据（2026-12-18）：账号算力余额 0 时，robot_type=15 的 init_session/qa
// 一律回 HTTP 200 + {code:300104,msg:"很抱歉，ima遇到了点小问题，请稍后再试"}。
// 旧版未知业务码落 index.mjs 兜底 502，magpie 判 fail:"other" → 同模型指数重试
// + 整账号 backoff 60s + 组内换下一个成员。修复后 300104 → 402 + kept + 无
// Retry-After，消息给出算力/权益指引；空错误消息不再产生「触发限流（）」。

import assert from "node:assert/strict"
import { test } from "node:test"

import { ImaPlugin } from "../index.mjs"
import { ImaError } from "../src/http.mjs"
import { aggregateOpenAI, streamOpenAI } from "../src/chat.mjs"

const record = (uid) => ({
  type: "oauth",
  access: JSON.stringify({
    access: "tok-good", refresh: `ref-${uid}`, expires: Date.now() + 3600_000,
    uid, guid: uid, q36: uid, clientType: "256021", extensionVersion: "5.16.12", source: "reg9",
  }),
  refresh: `ref-${uid}`,
  expires: Date.now() + 3600_000,
  accountId: uid,
})

const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8" } })

const sseRes = (events) =>
  new Response(events.map(([n, d]) => `event: ${n}\ndata: ${JSON.stringify(d)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  })

const FREE_ROWS = [{ model_type: 3, model_id: "official_3", model_name: "DeepSeek-V4.1-Flash" }]
const COPILOT_ROWS = [{ model_type: 2001, model_id: "official_paid_hy3", model_name: "Hy3", model_token_copywriting: "×0.2" }]

function makeStub({ initResponse, qaResponse }) {
  const calls = []
  const fetchStub = async (input, init) => {
    const url = String(typeof input === "string" ? input : input.url)
    const body = init?.body ? JSON.parse(init.body) : {}
    calls.push({ url, body })
    if (url.includes("get_models")) return jsonRes({ code: 0, models: body?.scene === 1 ? COPILOT_ROWS : FREE_ROWS })
    if (url.includes("init_session")) return initResponse ?? jsonRes({ code: 0, session_id: "s1" })
    if (url.includes("/assistant/qa")) return qaResponse
    return jsonRes({ code: 0 })
  }
  return { calls, fetchStub }
}

const pluginWith = (fetchStub) =>
  ImaPlugin(
    { client: { app: { log: () => {} }, auth: { set: async () => {} } }, magpie: { option: () => undefined } },
    { fetch: fetchStub },
  )

async function chatWith(stub, model = "ima/copilot/hy3") {
  const plugin = await pluginWith(stub.fetchStub)
  const loader = await plugin.auth.loader(async () => record(`reg9-${Math.random().toString(36).slice(2)}`))
  const res = await loader.fetch("http://127.0.0.1/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
  })
  const body = await res.json()
  return {
    status: res.status,
    message: body.error?.message ?? "",
    code: body.error?.code,
    signIn: res.headers.get("x-magpie-sign-in"),
    retryAfter: res.headers.get("retry-after"),
  }
}

const DENIED = { code: 300104, msg: "很抱歉，ima遇到了点小问题，请稍后再试" }

test("300104：ImaError 标记为 Copilot 终局拒绝，不可重试", () => {
  const err = new ImaError("x", { code: 300104, status: 200, kind: "biz" })
  assert.equal(err.copilotDenied, true)
  assert.equal(err.retryable, false)
  assert.equal(err.auth, false)
  assert.equal(err.busy, false)
})

test("300104：init_session 200 信封 → 402 + kept + 无 Retry-After，且不重放 qa", async () => {
  const stub = makeStub({ initResponse: jsonRes(DENIED), qaResponse: jsonRes({ code: 0 }) })
  const r = await chatWith(stub)
  assert.equal(r.status, 402)
  assert.equal(r.signIn, "kept")
  assert.equal(r.retryAfter, null)
  assert.equal(r.code, 300104)
  assert.match(r.message, /300104/)
  assert.match(r.message, /余额不足|权益未开通/)
  assert.ok(!r.message.startsWith("ima: ima:"), `不应双前缀：${r.message}`)
  assert.equal(stub.calls.filter((c) => c.url.includes("init_session")).length, 1)
  assert.equal(stub.calls.filter((c) => c.url.includes("/assistant/qa")).length, 0)
})

test("300104：qa 200 JSON 信封 → 402，恰好一次 qa", async () => {
  const stub = makeStub({ qaResponse: jsonRes(DENIED) })
  const r = await chatWith(stub)
  assert.equal(r.status, 402)
  assert.equal(r.signIn, "kept")
  assert.equal(r.retryAfter, null)
  assert.equal(stub.calls.filter((c) => c.url.includes("/assistant/qa")).length, 1)
})

test("300104：qa SSE 首帧 COMPLETED 非零码 → 402，与 JSON 信封同口径", async () => {
  const stub = makeStub({ qaResponse: sseRes([["COMPLETED", { Code: 300104, Msg: DENIED.msg }]]) })
  const r = await chatWith(stub)
  assert.equal(r.status, 402)
  assert.equal(r.signIn, "kept")
  assert.equal(r.retryAfter, null)
  assert.equal(r.code, 300104)
})

test("300104：流中途 COMPLETED 错误帧带 Copilot 指引，不是空消息", async () => {
  const res = streamOpenAI(sseRes([["MESSAGE", { Text: "hi" }], ["COMPLETED", { Code: 300104 }]]), "copilot/hy3", { idleMs: 5000 })
  const text = await res.text()
  const err = text
    .split("\n\n")
    .map((b) => b.replace(/^data:\s?/, "").trim())
    .filter((b) => b.startsWith("{"))
    .map((b) => JSON.parse(b))
    .find((j) => j.error)
  assert.ok(err?.error, `应有错误帧：${text.slice(0, 160)}`)
  assert.match(err.error.message, /300104/)
  assert.match(err.error.message, /余额不足|额度不足/)
  assert.match(err.error.message, /无需重试/)
})

test("300104：aggregateOpenAI 抛出同码业务错误，不吞成空回答", async () => {
  await assert.rejects(
    () => aggregateOpenAI(sseRes([["COMPLETED", { Code: 300104 }]]), "copilot/hy3", { idleMs: 5000 }),
    (e) => e instanceof ImaError && e.code === 300104 && e.copilotDenied === true,
  )
})

test("空错误消息：Code 3 + success:false + error.message 空串 → 非空限流文案", async () => {
  const res = streamOpenAI(sseRes([["COMPLETED", { Code: 3, success: false, error: { message: "" } }]]), "hy3", { idleMs: 5000 })
  const text = await res.text()
  const err = text
    .split("\n\n")
    .map((b) => b.replace(/^data:\s?/, "").trim())
    .filter((b) => b.startsWith("{"))
    .map((b) => JSON.parse(b))
    .find((j) => j.error)
  assert.ok(err?.error, `应有错误帧：${text.slice(0, 160)}`)
  assert.ok(err.error.message.trim().length > 0, "错误消息不能为空")
  assert.match(err.error.message, /code 3|限流/)
  assert.ok(!/触发限流（）/.test(err.error.message), `不应出现空括号：${err.error.message}`)
})

test("未知业务码：仍回 502 但带 code 且去掉双 ima 前缀", async () => {
  const stub = makeStub({ qaResponse: jsonRes({ code: 999999, msg: "未知错误" }) })
  const r = await chatWith(stub, "ima/deepseek-v4.1-flash")
  assert.equal(r.status, 502)
  assert.equal(r.signIn, "kept")
  assert.equal(r.code, 999999)
  assert.ok(!r.message.startsWith("ima: ima:"), `不应双前缀：${r.message}`)
})
