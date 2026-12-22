// tests/chat-observability.test.mjs —— 流式/非流式成功与失败的可观测回调
import assert from "node:assert/strict"
import { test } from "node:test"
import { streamOpenAI, aggregateOpenAI, eventReason } from "../src/chat.mjs"

const sse = (events) => events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("")
const resOf = (events) => new Response(sse(events), { headers: { "content-type": "text/event-stream" } })

test("streamOpenAI：正常终帧回调 completed，业务错误回调 error（无正文）", async () => {
  const events = []
  const onEvent = (ev) => events.push(ev)
  const res = streamOpenAI(resOf([["MESSAGE", { Text: "你好" }], ["COMPLETED", { Code: 0 }]]), "m", { onEvent })
  const text = await res.text()
  assert.ok(text.includes("data: [DONE]"))
  assert.deepEqual(events, [{ outcome: "completed", finish: "stop", ok: true }])

  const failed = []
  const bad = streamOpenAI(resOf([["COMPLETED", { Code: 3, Msg: "繁忙" }]]), "m", { onEvent: (ev) => failed.push(ev) })
  const badText = await bad.text()
  assert.ok(badText.includes('"error"'))
  assert.equal(failed.length, 1)
  assert.equal(failed[0].outcome, "error")
  assert.equal(failed[0].reason, "busy")
  assert.equal(failed[0].ok, false)
})

test("aggregateOpenAI：成功回调 completed，空输出仍抛错不假装成功", async () => {
  const events = []
  const data = await aggregateOpenAI(resOf([["MESSAGE", { Text: "ok" }], ["COMPLETED", { Code: 0 }]]), "m", { onEvent: (ev) => events.push(ev) })
  assert.equal(data.choices[0].message.content, "ok")
  assert.deepEqual(events, [{ outcome: "completed", finish: "stop", ok: true }])
  await assert.rejects(() => aggregateOpenAI(resOf([["COMPLETED", { Code: 0 }]]), "m"), /没有返回任何内容/)
  const empty = await aggregateOpenAI(resOf([["COMPLETED", { Code: 0 }]]), "m", { allowEmpty: true })
  assert.equal(empty.choices[0].message.content, "")
})

test("eventReason：闭集标签，不含任何错误原文", () => {
  assert.equal(eventReason({ cancelled: true }), "cancelled")
  assert.equal(eventReason({ timeout: true }), "timeout")
  assert.equal(eventReason({ network: true }), "network")
  assert.equal(eventReason({ auth: true }), "auth")
  assert.equal(eventReason({ busy: true }), "busy")
  assert.equal(eventReason({ copilotDenied: true }), "copilot_denied")
  assert.equal(eventReason({ kind: "shape" }), "shape")
  assert.equal(eventReason({ message: "私密正文" }), "upstream")
})
