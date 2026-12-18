// tests/regression8.test.mjs —— 429 分类回归锁（1.0.21 起为纯 rate 口径）
//
// 现场证据：换 deepseek/glm 模型后「读不到上下文」，实为 code 3 瞬时限流被宿主
// 指数重试放大：routing/*.jsonl 单请求 tries 里 8 条 `429 fail=rate again=1000/
// 2000/4000/8000/16000`，单请求 50–95s 挂死、反复打上游、最终失败。
// 1.0.13 曾把 busy 措辞改成 rate+credit+broke 以避开 failRate 指数重试；
// 1.0.21 实测上游 code3 仅 5–10s 自愈，credit 词反而让宿主整账号 rest 30min。
// 现在 busy 用纯 rate 文案 + 插件内部 pacing/有界重试；本文件锁住「不含 credit/broke」。

import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { startMock } from "./mock-ima.mjs"

const TEST_HOME = mkdtempSync(join(tmpdir(), "ima-reg8-"))
process.env.USERPROFILE = TEST_HOME
process.env.HOME = TEST_HOME

const mock = await startMock()
process.env.MAGPIE_IMA_HOST = mock.url

const { ImaPlugin } = await import("../index.mjs")
const { streamOpenAI } = await import("../src/chat.mjs")

after(async () => {
  await mock.close()
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

// 与宿主 gateway routing.go failure() / patience.go busy() 同口径
const CREDIT = /quota|insufficient|balance|credit|billing|budget|余额|额度|欠费|套餐|用量/i
const BROKE = /余额不足|欠费|请充值|insufficient.?(balance|credit|fund)/i
const RATE = /rate.?limit|too many requests|频率|太频繁|过于频繁|速率|限流/i
const NOT_BALANCE = /没有欠费|非欠费|不是欠费/

const record = (uid) => ({
  type: "oauth",
  access: JSON.stringify({
    access: "tok-good", refresh: `ref-${uid}`, expires: Date.now() + 3600_000,
    uid, guid: uid, q36: uid, clientType: "256021", extensionVersion: "5.16.12", source: "reg8",
  }),
  refresh: `ref-${uid}`,
  expires: Date.now() + 3600_000,
  accountId: uid,
})

const pluginWith = (fetchStub) =>
  ImaPlugin(
    { client: { app: { log: () => {} }, auth: { set: async () => {} } }, magpie: { option: (_p, k) => ({ busyRetries: 0, minSendIntervalMs: 0 })[k] } },
    { fetch: fetchStub },
  )

const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8" } })

const qaStub = (qaResponse) => async (input) => {
  const url = String(typeof input === "string" ? input : input.url)
  if (url.includes("init_session")) return jsonRes({ code: 0, session_id: "s1" })
  if (url.includes("/assistant/qa")) return qaResponse
  return jsonRes({ code: 0 })
}

async function chatError(fetchStub) {
  const plugin = await pluginWith(fetchStub)
  const loader = await plugin.auth.loader(async () => record("err8-uid"))
  const res = await loader.fetch("http://127.0.0.1/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "ima/hy3", messages: [{ role: "user", content: "hi" }] }),
  })
  const body = await res.json()
  return { status: res.status, message: body.error.message, signIn: res.headers.get("x-magpie-sign-in"), retryAfter: res.headers.get("retry-after") }
}

const classify = (label, message, retryAfter) => {
  assert.ok(RATE.test(message), `${label} 应含限流词：${message}`)
  assert.ok(!CREDIT.test(message), `${label} 不应含 credit 词（否则宿主 failCredit 整账号 rest 30min）：${message}`)
  assert.ok(!BROKE.test(message), `${label} 不应含 broke 词：${message}`)
  if (retryAfter !== null) assert.ok(retryAfter, `${label} 应自带 Retry-After：${retryAfter}`)
}

test("A3：业务码 3 → 429 纯 rate（不含 credit/broke，避免整账号 rest 30min）", async () => {
  const r = await chatError(qaStub(jsonRes({ code: 3, msg: "操作过于频繁" })))
  assert.equal(r.status, 429)
  assert.equal(r.signIn, "kept")
  classify("code3", r.message, r.retryAfter)
})

test("A3：上游 HTTP 429 → 429 纯 rate（不含 credit/broke）", async () => {
  const r = await chatError(qaStub(jsonRes({ code: 429, msg: "too many requests" }, 429)))
  assert.equal(r.status, 429)
  classify("http429", r.message, r.retryAfter)
})

test("AK6：上游 402 欠费分支保留终局状态，不带 Retry-After", async () => {
  const r = await chatError(qaStub(jsonRes({ code: 402, msg: "账户欠费" }, 402)))
  assert.equal(r.status, 402)
  assert.ok(BROKE.test(r.message), `应含欠费词：${r.message}`)
  assert.ok(CREDIT.test(r.message), `应含 credit 词：${r.message}`)
  assert.equal(r.retryAfter, null)
  assert.equal(r.signIn, "kept")
})

test("A3：流式错误帧 busy 提示同口径（纯 rate，不含 credit/broke）", async () => {
  const sse = (events) =>
    new Response(events.map(([n, d]) => `event: ${n}\ndata: ${JSON.stringify(d)}\n\n`).join(""), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })
  const res = streamOpenAI(sse([["MESSAGE", { Text: "hi" }], ["COMPLETED", { Code: 3 }]]), "hy3", { idleMs: 5000 })
  const text = await res.text()
  const err = text
    .split("\n\n")
    .map((b) => b.replace(/^data:\s?/, "").trim())
    .filter((b) => b.startsWith("{"))
    .map((b) => JSON.parse(b))
    .find((j) => j.error)
  assert.ok(err?.error, `应有错误帧：${text.slice(0, 120)}`)
  assert.ok(RATE.test(err.error.message), `应含限流词：${err.error.message}`)
  assert.ok(!CREDIT.test(err.error.message), `不应含 credit 词（避免整账号 rest 30min）：${err.error.message}`)
  assert.ok(!BROKE.test(err.error.message), `不应含 broke 词：${err.error.message}`)
})
