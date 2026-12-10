// P1 回归：SSE 控制事件的业务错误保留 auth/busy 语义 + 429 文案/头
import test from "node:test"
import assert from "node:assert/strict"

const { eventError, errorResponse, aggregateOpenAI } = await import("../src/chat.mjs")
const enc = new TextEncoder()
const sseRes = (s) => new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(s)); c.close() } }), { status: 200 })

test("P1: SSE COMPLETED Code=41 → auth=true ImaError（修复前普通 Error→502 kept）", () => {
  const e = eventError("COMPLETED", JSON.stringify({ Code: 41, Msg: "probe expired" }))
  assert.ok(e)
  assert.equal(e.code, 41)
  assert.equal(e.auth, true)
  assert.equal(e.session, true)
})

test("P1: SSE ERROR Code=3(busy) → busy=true", () => {
  const e = eventError("ERROR", JSON.stringify({ Code: 3, Msg: "too many" }))
  assert.equal(e.busy, true)
  assert.equal(e.code, 3)
})

test("P1: CLOSE / COMPLETED Code=0 → null（不误报）", () => {
  assert.equal(eventError("CLOSE", "{}"), null)
  assert.equal(eventError("COMPLETED", JSON.stringify({ Code: 0 })), null)
})

test("P1: 非流式聚合遇 SSE Code41 → 抛 auth ImaError 给 handleChat 映射 401", async () => {
  const s = "event: COMPLETED\ndata: {\"Code\":41,\"Msg\":\"login failed\"}\n\n"
  await assert.rejects(() => aggregateOpenAI(sseRes(s), "m"), (e) => {
    assert.equal(e.auth, true)
    return true
  })
})

test("P1: 429 响应带 Retry-After + brokeWords 命中词（避免网关 again 退避）", async () => {
  const res = errorResponse(429, "ima: 算力额度不足/请求过于频繁，请稍后重试", { signIn: "kept", retryAfter: 5 })
  assert.equal(res.headers.get("retry-after"), "5")
  assert.match(res.headers.get("x-magpie-sign-in"), /kept/)
  const body = JSON.parse(await res.text())
  assert.match(body.error.message, /算力额度不足/)
  assert.ok(/余额不足|算力额度不足/.test(body.error.message), "命中网关 brokeWords 类词")
})
