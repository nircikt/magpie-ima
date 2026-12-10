// tests/regression4.test.mjs —— 第四轮（1.0.9）回归锁
//
// 第四轮把流式错误帧与 tools 的 busy 文案补齐为限流口径；第五轮（1.0.13）按
// battle-tested A3 修正：纯限流文案落宿主 failRate → 指数重试放大 8 次/50–95s，
// 改为同时命中 credit+broke（failCredit 立即透传）且明说「不是欠费」。本轮锁住：
//   1. 流式 streamOpenAI 的错误帧 busy 提示同时命中 rate+credit+broke。
//   2. tools.wrapError 的 RATE_LIMITED 文案同时命中 rate+credit+broke。
//   3. aggregateOpenAI 一旦判定失败立刻掐上游 reader，不陪跑剩余流（付费模型止损）。
//   4. tools.mjs不再保留与 src/activity.mjs 重复且已无人调用的 activityOf/rowsOf。

import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdtempSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

import { startMock } from "./mock-ima.mjs"

const TEST_HOME = mkdtempSync(join(tmpdir(), "ima-reg4-"))
process.env.USERPROFILE = TEST_HOME
process.env.HOME = TEST_HOME
const mock = await startMock()
process.env.MAGPIE_IMA_HOST = mock.url

const { streamOpenAI, aggregateOpenAI } = await import("../src/chat.mjs")
const { ImaToolsPlugin } = await import("../tools.mjs")
const { clearActivityCaches, summarizeCheckin } = await import("../src/activity.mjs")

const here = dirname(fileURLToPath(import.meta.url))
const CREDIT = /quota|insufficient|balance|credit|billing|budget|余额|额度|欠费|套餐|用量|算力不足/i
const RATE = /rate.?limit|too many requests|频率|太频繁|过于频繁|速率|限流/i
const BROKE = /余额不足|欠费|请充值|insufficient.?(balance|credit|fund)/i

after(async () => {
  await mock.close()
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

const sse = (events) => {
  const body = events.map(([n, d]) => `event: ${n}\ndata: ${JSON.stringify(d)}\n\n`).join("")
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

const framesOf = async (res) => {
  const text = await res.text()
  return text
    .split("\n\n")
    .map((b) => b.replace(/^data: /, "").trim())
    .filter((b) => b && b !== "[DONE]")
    .map((b) => { try { return JSON.parse(b) } catch { return null } })
    .filter(Boolean)
}

test("流式错误帧：busy 提示同时命中 rate+credit+broke（failCredit 不指数重试）", async () => {
  const res = streamOpenAI(sse([["MESSAGE", { Text: "hi" }], ["COMPLETED", { Code: 3 }]]), "hy3", { idleMs: 5000 })
  const frames = await framesOf(res)
  const err = frames.find((f) => f.error)
  assert.ok(err, "code 3 应产生错误帧")
  assert.ok(RATE.test(err.error.message), `应含限流词：${err.error.message}`)
  assert.ok(CREDIT.test(err.error.message), `应含 credit 词：${err.error.message}`)
  assert.ok(BROKE.test(err.error.message), `应含 broke 词：${err.error.message}`)
  assert.match(err.error.message, /非欠费|没有欠费/, `应明说不是欠费：${err.error.message}`)
})

test("流式错误帧：auth 提示仍标登录失效", async () => {
  const res = streamOpenAI(sse([["COMPLETED", { Code: 41 }]]), "hy3", { idleMs: 5000 })
  const frames = await framesOf(res)
  const err = frames.find((f) => f.error)
  assert.ok(err)
  assert.equal(err.error.signIn, "expired")
})

test("tools RATE_LIMITED 文案同时命中 rate+credit+broke（failCredit 不指数重试）", async () => {
  clearActivityCaches()
  const dir = join(TEST_HOME, "auth4")
  const { mkdirSync, writeFileSync } = await import("node:fs")
  mkdirSync(dir, { recursive: true })
  const rec = {
    type: "oauth",
    access: JSON.stringify({ access: "tok-good", refresh: "r", expires: Date.now() + 3600_000, uid: "u4", guid: "u4", q36: "u4", clientType: "256021", extensionVersion: "5.16.12", source: "reg4" }),
    refresh: "r", expires: Date.now() + 3600_000, accountId: "u4",
  }
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ ima: rec }), "utf8")
  const stub = async () => new Response(JSON.stringify({ code: 3, msg: "频繁" }), { status: 429, headers: { "content-type": "application/json" } })
  const plugin = await ImaToolsPlugin({ directory: dir }, { fetch: stub })
  const r = await plugin.tool.ima_probe.execute({}, { directory: dir })
  assert.equal(r.ok, false)
  assert.equal(r.error.code, "RATE_LIMITED")
  assert.ok(RATE.test(r.error.message), `应含限流词：${r.error.message}`)
  assert.ok(CREDIT.test(r.error.message), `应含 credit 词：${r.error.message}`)
  assert.ok(BROKE.test(r.error.message), `应含 broke 词：${r.error.message}`)
  assert.match(r.error.message, /非欠费|没有欠费/, `应明说不是欠费：${r.error.message}`)
})

test("aggregateOpenAI 判定失败后立刻返回，不等上游剩余流（上游挂死也不陪跑）", async () => {
  const enc = new TextEncoder()
  let pulls = 0
  const stream = new ReadableStream({
    pull(controller) {
      pulls++
      if (pulls === 1) {
        controller.enqueue(enc.encode("event: FAILED\ndata: {\"Code\":500,\"Msg\":\"boom\"}\n\n"))
        return
      }
      // 上游在错误之后挂死（不再吐字节也不 close）：旧实现会一直 await 下去。
      return new Promise(() => {})
    },
  })
  const res = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const outcome = await Promise.race([
    aggregateOpenAI(res, "hy3", { idleMs: 5000 }).then(() => ({ hung: false, ok: true }), (e) => ({ hung: false, ok: false, e })),
    new Promise((r) => setTimeout(() => r({ hung: true }), 1500)),
  ])
  assert.equal(outcome.hung, false, "失败后应立即返回错误，不应等上游剩余流")
  assert.equal(outcome.ok, false)
  assert.match(String(outcome.e?.message ?? ""), /boom|FAILED/)
})

test("tools.mjs 不再保留重复且无人调用的 activityOf/rowsOf", async () => {
  const src = readFileSync(join(here, "..", "tools.mjs"), "utf8")
  assert.ok(!/function activityOf\(/.test(src), "activityOf 应已移除（与 src/activity.mjs 重复）")
  assert.ok(!/const rowsOf =/.test(src), "rowsOf 应已移除（与 readHistory 重复）")
})

test("summarizeCheckin：读到日历且今日可领 ≠ 读取不到", async () => {
  const today = { day: "今日", status: 3, button: "签到", reward: 50, rewardText: "50算力" }
  const activity = { ok: true, days: [today], today, claimable: [today], claimed: [] }
  const r = summarizeCheckin({ grants: [], activity, claim: null })
  assert.equal(r.outcome, "failed")
  assert.ok(!/读取不到|读不到/.test(r.message), `读成功不应说读不到：${r.message}`)
  assert.ok(/可领|尚未领取/.test(r.message), `应如实说可领/尚未领取：${r.message}`)
})

test("summarizeCheckin：日历读失败才说读不到", async () => {
  const activity = { ok: false, days: [], today: null, claimable: [], claimed: [], error: "ima: 上游超时" }
  const r = summarizeCheckin({ grants: [], activity, claim: null })
  assert.equal(r.outcome, "failed")
  assert.ok(/读不到|超时/.test(r.message), `读失败应说读不到/原因：${r.message}`)
})