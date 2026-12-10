// P0 回归：QA 端点 200 + JSON 业务信封不能再被当空成功流吞掉
import test from "node:test"
import assert from "node:assert/strict"

const { postSSE } = await import("../src/http.mjs")
const { aggregateOpenAI, streamOpenAI } = await import("../src/chat.mjs")

const acct = { access: "tok", refresh: "r", uid: "u", expires: Date.now() + 1e7 }
const jsonRes = (obj, ct = "application/json") =>
  new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": ct } })

function stubFetch(res) {
  const old = globalThis.fetch
  globalThis.fetch = async () => res
  return () => { globalThis.fetch = old }
}

test("P0: 200 + JSON code 41 → 抛 ImaError(auth)，不再空成功", async () => {
  const restore = stubFetch(jsonRes({ code: 41, msg: "登录失败，请重新登录" }))
  try {
    await assert.rejects(() => postSSE("http://x/qa", {}, acct), (e) => {
      assert.equal(e.code, 41)
      assert.equal(e.auth, true)
      assert.match(e.message, /登录失败/)
      return true
    })
  } finally { restore() }
})

test("P0: 200 + JSON code 3(busy) → 抛 ImaError(busy)", async () => {
  const restore = stubFetch(jsonRes({ code: 3, msg: "too many questions" }))
  try {
    await assert.rejects(() => postSSE("http://x/qa", {}, acct), (e) => {
      assert.equal(e.code, 3)
      assert.equal(e.busy, true)
      return true
    })
  } finally { restore() }
})

test("P0: 200 + JSON code 0 带 answer → 归一成 MESSAGE 事件，非流式能读到正文", async () => {
  const restore = stubFetch(jsonRes({ code: 0, answer: "你好，这是回答" }))
  try {
    const res = await postSSE("http://x/qa", {}, acct)
    assert.match(res.headers.get("content-type"), /text\/event-stream/)
    const agg = await aggregateOpenAI(res, "m")
    assert.equal(agg.choices[0].message.content, "你好，这是回答")
    assert.equal(agg.choices[0].finish_reason, "stop")
  } finally { restore() }
})

test("P0: 真 SSE 直接透传，不 clone/不阻塞（首个 chunk 即可读）", async () => {
  const enc = new TextEncoder()
  let reads = 0
  const sse = new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(enc.encode("event: MESSAGE\ndata: {\"Text\":\"hi\"}\n\n"))
        // 故意不 close —— 若 postSSE 做了 clone().text() 会永远挂住
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
  const restore = stubFetch(sse)
  try {
    const res = await postSSE("http://x/qa", {}, acct)
    const reader = res.body.getReader()
    const { value } = await reader.read()
    assert.match(new TextDecoder().decode(value), /MESSAGE/)
    reads++
    assert.equal(reads, 1)
    await reader.cancel().catch(() => {})
  } finally { restore() }
})

test("P0: 端到端 200+code41 在 postSSE 阶段就抛（构造 Response 前），不产生空成功流", async () => {
  const restore = stubFetch(jsonRes({ code: 41, msg: "probe login failed" }))
  try {
    // 修复前：postSSE 返 200 SSE、aggregateOpenAI 返回 content=""+finish=stop（假成功）
    // 修复后：错误在 postSSE 内 envelope() 抛出，根本不构造 Response
    await assert.rejects(() => postSSE("http://x/qa", {}, acct), (e) => {
      assert.equal(e.auth, true)
      assert.equal(e.code, 41)
      return true
    })
  } finally { restore() }
})
