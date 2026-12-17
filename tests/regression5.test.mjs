// tests/regression5.test.mjs —— 第五轮（1.0.10）回归锁
//
// 本轮确认两处真 bug：
//   1. postSSE 的「总超时」AbortSignal.timeout(qa=10min) 一直武装到 SSE body 读完：
//      超过 10 分钟的长回答会在流中途被 abort，readImaStream 抛裸 AbortError，
//      handleChat 把它当「用户取消」回 499 —— 真实是上游超时/长回答，分类完全错。
//      总超时只应管「连接+首包」，body 空闲由 idleMs 看门狗管。
//   2. account.normalize 把 expires 一律当 epoch 毫秒：粘贴/老记录给的秒
//      （7200 / 1760000000）时变成 1970 年，recordOf 写回宿主后宿主立刻判过期、
//      反复触发续期；带 refresh 的账号则每次请求都进续期窗口（空转）。

import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { startMock } from "./mock-ima.mjs"

const TEST_HOME = mkdtempSync(join(tmpdir(), "ima-reg5-"))
process.env.USERPROFILE = TEST_HOME
process.env.HOME = TEST_HOME
const mock = await startMock()
process.env.MAGPIE_IMA_HOST = mock.url

const { postSSE } = await import("../src/http.mjs")
const { readImaStream } = await import("../src/chat.mjs")
const { normalize, recordOf, stale } = await import("../src/account.mjs")
const { ImaPlugin } = await import("../index.mjs")

after(async () => {
  await mock.close()
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

const enc = new TextEncoder()
const account = { access: "tok-reg5", refresh: "", uid: "u5", guid: "u5", q36: "u5", clientType: "256021", extensionVersion: "5.16.12" }

test("postSSE：总超时只管护首包，SSE body 慢于总超时仍能读完", async () => {
  // 替身必须像真 fetch 一样把 signal 接到 body 上：abort 时 body 报错。
  const stub = async (url, init) => {
    let ctl
    const stream = new ReadableStream({
      start(c) {
        ctl = c
        // 首包及时到达后撤掉总超时；后续正文仍可慢于总超时。
        c.enqueue(enc.encode(": keepalive\n\n"))
        setTimeout(() => { try { c.enqueue(enc.encode("event: MESSAGE\ndata: {\"Text\":\"晚到的正文\"}\n\n")) } catch {} }, 350)
        setTimeout(() => { try { c.enqueue(enc.encode("event: COMPLETED\ndata: {\"Code\":0}\n\n")); c.close() } catch {} }, 420)
      },
    })
    init?.signal?.addEventListener("abort", () => { try { ctl.error(init.signal.reason ?? new Error("aborted")) } catch {} }, { once: true })
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const res = await postSSE("https://ima.qq.com/cgi-bin/assistant/qa", {}, account, { timeout: 200, fetchImpl: stub })
  let text = ""
  await readImaStream(res, (name, raw, doc) => {
    if (name === "MESSAGE") text += doc?.Text ?? ""
  }, { idleMs: 5000 })
  assert.equal(text, "晚到的正文")
})

test("postSSE：首包超时仍报 timeout（不是 cancelled）", async () => {
  const stub = (url, init) => new Promise((_, rej) => {
    init?.signal?.addEventListener("abort", () => rej(init.signal.reason ?? new Error("aborted")), { once: true })
  })
  await assert.rejects(
    postSSE("https://ima.qq.com/cgi-bin/assistant/qa", {}, account, { timeout: 150, fetchImpl: stub }),
    (e) => e?.timeout === true && e?.cancelled !== true,
  )
})

test("postSSE：宿主已取消时不发上游、报 cancelled", async () => {
  const ctl = new AbortController()
  ctl.abort()
  let calls = 0
  const stub = async () => { calls++; return new Response("{}") }
  await assert.rejects(
    postSSE("https://ima.qq.com/cgi-bin/assistant/qa", {}, account, { timeout: 5000, signal: ctl.signal, fetchImpl: stub }),
    (e) => e?.cancelled === true,
  )
  assert.equal(calls, 0)
})

test("normalize：expires 秒/相对 TTL 不再被当 epoch 毫秒", async () => {
  const now = Date.now()
  const sec = normalize({ access: "tok", expires: 7200 })
  assert.ok(sec.expires > now, `7200 秒应是未来：${sec.expires}`)
  assert.ok(sec.expires <= now + 7200_000 + 5000)
  const epochSec = normalize({ access: "tok", expires: Math.floor(now / 1000) + 3600 })
  assert.ok(epochSec.expires > now, `秒级 epoch 应转毫秒：${epochSec.expires}`)
  assert.ok(epochSec.expires >= now + 3600_000 - 1000)
  const ms = normalize({ access: "tok", expires: now + 3600_000 })
  assert.equal(ms.expires, now + 3600_000)
  assert.equal(stale(sec, now), false, "归一后不该立刻进续期窗口")
})

test("recordOf：写回宿主的 expires 是未来毫秒，宿主不会误判过期", async () => {
  const rec = recordOf(normalize({ access: "tok", refresh: "", expires: 7200, uid: "u5" }))
  assert.ok(rec.expires > Date.now(), `record.expires 应在未来：${rec.expires}`)
})

test("handleChat：expires 为秒的无 refresh 记录不被误报 401", async () => {
  const rec = {
    type: "oauth",
    access: JSON.stringify({ access: "tok-reg5", refresh: "", expires: 7200, uid: "u5", guid: "u5", q36: "u5", clientType: "256021", extensionVersion: "5.16.12", source: "reg5" }),
    refresh: "", expires: 7200, accountId: "u5",
  }
  const sseBody = "event: MESSAGE\ndata: {\"Text\":\"收到\"}\n\nevent: COMPLETED\ndata: {\"Code\":0}\n\n"
  const stub = async (url) => {
    if (String(url).includes("get_models")) {
      return new Response(JSON.stringify({ code: 0, models: [{ model_type: 0, model_id: "hy3", model_name: "hy3", model_token_copywriting: "" }] }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (String(url).includes("init_session")) {
      return new Response(JSON.stringify({ code: 0, session_id: "s-reg5" }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const plugin = await ImaPlugin({}, { fetch: stub })
  const loader = await plugin.auth.loader(async () => rec)
  const res = await loader.fetch("https://ima.qq.com/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "ima/hy3", messages: [{ role: "user", content: "只回复两个字：收到" }] }),
  })
  assert.equal(res.status, 200, `不应误报 401：${res.status}`)
  const data = await res.json()
  assert.equal(data.choices[0].message.content, "收到")
})
