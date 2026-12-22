// tests/observability.test.mjs —— 无内容、白名单、有界诊断计数
import assert from "node:assert/strict"
import { test } from "node:test"
import { createObserver, imaMetrics, _observer } from "../src/observability.mjs"

test("createObserver：只收白名单标签与有限非负数字", () => {
  const logs = []
  const obs = createObserver({ log: (m, level) => logs.push([m, level]), trace: true, now: () => 1234.8 })
  const row = obs.emit("request", {
    stage: "bridge", outcome: "completed", reason: "BAD LABEL!", finish: "tool_calls",
    chars: 12.7, negative: -1, calls: 2, hasResults: true, stream: false, ok: true,
    question: "私密正文", tool_arguments: { secret: "token" }, cookie: "IMA-TOKEN=secret",
  })
  assert.equal(row.kind, "request")
  assert.equal(row.stage, "bridge")
  assert.equal(row.outcome, "completed")
  assert.equal(row.finish, "tool_calls")
  assert.equal(row.chars, 13)
  assert.equal(row.calls, 2)
  assert.equal(row.hasResults, true)
  assert.equal(row.stream, false)
  assert.equal(row.ok, true)
  assert.equal(row.at, 1235)
  assert.equal(row.question, undefined)
  assert.equal(row.tool_arguments, undefined)
  assert.equal(row.cookie, undefined)
  assert.equal(row.reason, undefined)
  assert.equal(row.negative, undefined)
  assert.equal(logs.length, 1)
  assert.equal(logs[0][1], "debug")
  assert.ok(!logs[0][0].includes("私密正文"))
  assert.ok(!logs[0][0].includes("token"))
  assert.equal(obs.snapshot().totals["request:bridge:completed"], 1)
})

test("createObserver：有界 recent 且 reset 清空，imaMetrics 返回最后实例快照", () => {
  const obs = createObserver({ trace: false, now: () => 1 })
  for (let i = 0; i < _observer.MAX_RECENT + 10; i++) obs.emit("request", { stage: "chat", outcome: "attempt" })
  const snap = imaMetrics()
  assert.equal(snap.recent.length, _observer.MAX_RECENT)
  assert.equal(snap.dropped, 10)
  assert.equal(snap.totals["request:chat:attempt"], _observer.MAX_RECENT + 10)
  assert.equal(snap.trace, false)
  const cleared = imaMetrics(true)
  assert.equal(cleared.dropped, 10)
  assert.equal(imaMetrics().recent.length, 0)
  assert.equal(imaMetrics().dropped, 0)
  assert.equal(obs.emit("BAD KIND", {}), undefined)
})
