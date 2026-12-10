// P1 回归：body 空闲看门狗（只认真实 data: 续期）+ 取消透传（下游 cancel 掐上游）
import test from "node:test"
import assert from "node:assert/strict"

const { readImaStream, aggregateOpenAI, streamOpenAI } = await import("../src/chat.mjs")
const { postSSE } = await import("../src/http.mjs")

const enc = new TextEncoder()

/** 可控上游流：写 chunk、可查询下游读过几次、记录 cancel 是否被调用。 */
function controlledStream() {
  const state = { reads: 0, cancelled: false, closed: false }
  let ctl
  const res = new Response(
    new ReadableStream({
      start(c) { ctl = c },
      cancel() { state.cancelled = true },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
  return {
    res,
    state,
    push: (s) => { if (!state.cancelled && !state.closed) ctl.enqueue(enc.encode(s)) },
    close: () => { if (!state.closed) { state.closed = true; try { ctl.close() } catch {} } },
  }
}

test("P1 看门狗：只有 keepalive 心跳、没有 data: → 在 idleMs 后抛错（不再挂到 10 分钟）", async () => {
  const { res, push } = controlledStream()
  const t0 = Date.now()
  const p = readImaStream(res, () => {}, { idleMs: 120 })
  const iv = setInterval(() => push(": keepalive\n\n"), 30)
  try {
    await assert.rejects(() => p, /没有新内容|中断/)
    const dt = Date.now() - t0
    assert.ok(dt < 1500, `应在 idle 附近失败，实际 ${dt}ms`)
  } finally { clearInterval(iv) }
})

test("P1 看门狗：真实 data: 行持续到达 → 不被误杀", async () => {
  const { res, push, close } = controlledStream()
  const events = []
  const p = readImaStream(res, (name, raw) => events.push([name, raw]), { idleMs: 120 })
  const iv = setInterval(() => push("event: MESSAGE\ndata: {\"Text\":\"x\"}\n\n"), 30)
  await new Promise((r) => setTimeout(r, 400)) // 远超 idleMs，但因持续 data 不算空闲
  clearInterval(iv)
  push("event: COMPLETED\ndata: {\"Code\":0}\n\n")
  close()
  await p
  assert.ok(events.length >= 4, `应收到多个事件，实际 ${events.length}`)
  assert.equal(events.at(-1)[0], "COMPLETED")
})

test("P1 取消：下游 cancel() → 上游 reader 被取消（修复前继续读）", async () => {
  const { res, state, push } = controlledStream()
  const sse = streamOpenAI(res, "m", { idleMs: 5000 })
  const reader = sse.body.getReader()
  push("event: MESSAGE\ndata: {\"Text\":\"a\"}\n\n")
  await reader.read()
  await reader.cancel()
  // 给 cancel 传播一点时间，然后确认上游不再被消费、且 cancel 已触达上游
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(state.cancelled, true, "上游 ReadableStream.cancel 应被调用")
})

test("P1 取消：signal 已 abort 时 postSSE 不发上游（快速失败、不报网络/登录）", async () => {
  let called = 0
  const old = globalThis.fetch
  globalThis.fetch = async () => { called++; return new Response("", { status: 200 }) }
  const acct = { access: "t", uid: "u", expires: Date.now() + 1e7 }
  const ctl = new AbortController()
  ctl.abort()
  try {
    await assert.rejects(() => postSSE("http://x/qa", {}, acct, { signal: ctl.signal }), (e) => {
      assert.equal(e.cancelled, true)
      assert.equal(e.auth, false)
      return true
    })
    assert.equal(called, 0, "已取消的请求不应打上游")
  } finally { globalThis.fetch = old }
})

test("P1 非流式：signal abort 时 aggregateOpenAI 抛 cancelled（不当 502/登录失效）", async () => {
  const { res, push } = controlledStream()
  const ctl = new AbortController()
  const p = aggregateOpenAI(res, "m", { signal: ctl.signal, idleMs: 5000 })
  push("event: MESSAGE\ndata: {\"Text\":\"部分\"}\n\n")
  setTimeout(() => ctl.abort(), 40)
  await assert.rejects(() => p, (e) => {
    assert.ok(e.cancelled || e.name === "AbortError")
    assert.notEqual(e.auth, true)
    return true
  })
})
