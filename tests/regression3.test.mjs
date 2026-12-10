// tests/regression3.test.mjs —— 第三轮（1.0.8）回归锁
//
// 锁住本轮确认并修复的契约/效率偏离，防止回退：
//   1. 目录全失败兜底必须标 magpie.fellBack；局部成功不能标。
//   2. busy/code3 与上游 429 的错误体同时命中 rate+credit+broke（宿主 failCredit，
//      立即透传不指数重试，battle-tested A3），并明说「不是欠费」；402 保留欠费措辞。
//   3. aside 窗口不编造 used:0。
//   4. package.json summary 是 {en,zh} 且各 ≤300 字节。
//   5. SSE 看门狗首字前收紧、收到内容后恢复全额。
//   6. 响应体 8MB 上限（代理回超大错误页不整块进内存）。
//   7. 余额/额度缓存键带 token：同 uid 换坏票不复用旧票的成功结果。
//   8. readImaStream 把解析好的 doc 传给回调（同一事件只 parse 一次）。

import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readFile } from "node:fs/promises"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"

import { startMock } from "./mock-ima.mjs"

const TEST_HOME = mkdtempSync(join(tmpdir(), "ima-reg3-"))
process.env.USERPROFILE = TEST_HOME
process.env.HOME = TEST_HOME

const mock = await startMock()
process.env.MAGPIE_IMA_HOST = mock.url

const { ImaPlugin } = await import("../index.mjs")
const { readUsage, clearUsageCache } = await import("../src/usage.mjs")
const { readBalance, clearActivityCaches } = await import("../src/activity.mjs")
const { postJson } = await import("../src/http.mjs")
const { readImaStream, eventObject } = await import("../src/chat.mjs")

const here = dirname(fileURLToPath(import.meta.url))
const FELL_BACK = Symbol.for("magpie.fellBack")

after(async () => {
  await mock.close()
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

const record = (uid) => ({
  type: "oauth",
  access: JSON.stringify({
    access: "tok-good", refresh: `ref-${uid}`, expires: Date.now() + 3600_000,
    uid, guid: uid, q36: uid, clientType: "256021", extensionVersion: "5.16.12", source: "reg3",
  }),
  refresh: `ref-${uid}`,
  expires: Date.now() + 3600_000,
  accountId: uid,
})

const pluginWith = (fetchStub) =>
  ImaPlugin(
    { client: { app: { log: () => {} }, auth: { set: async () => {} } }, magpie: { option: () => undefined } },
    { fetch: fetchStub },
  )

const jsonRes = (obj, status = 200, type = "application/json; charset=utf-8") =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": type } })

// ── 1. fellBack 标记 ──────────────────────────────────────────────────────────
test("目录全失败：兜底表标 magpie.fellBack（宿主才会显示 listError）", async () => {
  const stub = async () => jsonRes({ code: 41, msg: "登录失败" })
  const plugin = await pluginWith(stub)
  const models = await plugin.provider.models("ima", { auth: record("fb-uid-1") })
  assert.ok(Object.keys(models).length > 0, "全失败仍要有兜底模型")
  assert.equal(models[FELL_BACK], true, "全失败兜底必须标 fellBack")
})

test("目录局部成功（免费成、Copilot 败）：不标 fellBack", async () => {
  const stub = async (input) => {
    const url = String(typeof input === "string" ? input : input.url)
    const body = typeof input === "string" ? {} : JSON.parse(await input.clone().text() || "{}")
    if (url.includes("get_models") && body?.scene === 1) return jsonRes({ code: 500, msg: "copilot 故障" }, 500)
    if (url.includes("get_models")) return jsonRes({ code: 0, models: [{ model_type: 0, model_id: "official_0", model_name: "Hy3" }] })
    return jsonRes({ code: 0 })
  }
  const plugin = await pluginWith(stub)
  const models = await plugin.provider.models("ima", { auth: record("fb-uid-2") })
  assert.ok(Object.keys(models).length > 0)
  assert.notEqual(models[FELL_BACK], true, "局部成功不能标 fellBack")
})

// ── 2. 错误体措辞与宿主重试分类 ────────────────────────────────────────────────
const CREDIT = /quota|insufficient|balance|credit|billing|budget|余额|额度|欠费|套餐|用量/i
const RATE = /rate.?limit|too many requests|频率|太频繁|过于频繁|速率|限流/i
const BROKE = /余额不足|欠费|请充值|insufficient.?(balance|credit|fund)/i

async function chatErrorBody(fetchStub) {
  const plugin = await pluginWith(fetchStub)
  const loader = await plugin.auth.loader(async () => record("err-uid"))
  const res = await loader.fetch("http://127.0.0.1/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "ima/hy3", messages: [{ role: "user", content: "hi" }] }),
  })
  return { status: res.status, message: (await res.json()).error.message, retryAfter: res.headers.get("retry-after") }
}

const qaStub = (qaResponse) => async (input) => {
  const url = String(typeof input === "string" ? input : input.url)
  if (url.includes("init_session")) return jsonRes({ code: 0, session_id: "s1" })
  if (url.includes("/assistant/qa")) return qaResponse
  return jsonRes({ code: 0 })
}

test("code 3（瞬时流控）→ 429 措辞同时命中 rate+credit+broke（宿主 failCredit 立即透传，不指数重试）", async () => {
  const { status, message, retryAfter } = await chatErrorBody(qaStub(jsonRes({ code: 3, msg: "操作过于频繁" })))
  assert.equal(status, 429)
  assert.ok(RATE.test(message), `应含限流词：${message}`)
  assert.ok(CREDIT.test(message), `应含 credit 词（否则落 failRate 指数重试）：${message}`)
  assert.ok(BROKE.test(message), `应含 broke 词（否则落 failRate 指数重试）：${message}`)
  assert.match(message, /没有欠费|非欠费/, `应明说不是欠费，避免 agent 误读：${message}`)
  assert.ok(retryAfter, `429 必须自带 Retry-After：${retryAfter}`)
})

test("上游 HTTP 429 → 429 措辞同时命中 rate+credit+broke（failCredit 立即透传）", async () => {
  const { status, message, retryAfter } = await chatErrorBody(qaStub(jsonRes({ code: 429, msg: "too many requests" }, 429)))
  assert.equal(status, 429)
  assert.ok(RATE.test(message), `应含限流词：${message}`)
  assert.ok(CREDIT.test(message), `应含 credit 词：${message}`)
  assert.ok(BROKE.test(message), `应含 broke 词：${message}`)
  assert.ok(retryAfter, `429 必须自带 Retry-After：${retryAfter}`)
})

test("上游 HTTP 402 → 429 欠费措辞：命中 broke（failCredit 立即透传）", async () => {
  const { status, message } = await chatErrorBody(qaStub(jsonRes({ code: 402, msg: "账户欠费" }, 402)))
  assert.equal(status, 429)
  assert.ok(BROKE.test(message), `应含欠费词：${message}`)
})

// ── 3. aside 不编造 used ──────────────────────────────────────────────────────
test("额度卡片 aside 窗口一律不带 used（厂商没报就省略）", async () => {
  clearUsageCache()
  clearActivityCaches()
  const usage = await readUsage({ access: "tok-good", uid: "aside-uid", guid: "aside-uid", q36: "aside-uid", clientType: "256021", extensionVersion: "5.16.12", expires: Date.now() + 3600_000 }, {})
  assert.ok(!usage.error, `应成功：${usage.error ?? ""}`)
  assert.ok(usage.windows.length > 0)
  for (const w of usage.windows) {
    assert.equal(w.aside, true)
    assert.ok(!("used" in w), `aside 窗口不该编造 used：${JSON.stringify(w)}`)
  }
})

// ── 4. summary 形状 ───────────────────────────────────────────────────────────
test("package.json summary 是 {en,zh}，各 ≤300 字节", async () => {
  const pkg = JSON.parse(await readFile(join(here, "..", "package.json"), "utf8"))
  const s = pkg.magpie.summary
  assert.equal(typeof s, "object")
  assert.equal(typeof s.en, "string")
  assert.equal(typeof s.zh, "string")
  assert.ok(Buffer.byteLength(s.en, "utf8") <= 300)
  assert.ok(Buffer.byteLength(s.zh, "utf8") <= 300)
})

// ── 5. SSE 看门狗首字收紧 ──────────────────────────────────────────────────────
const sseResponse = (chunks, hang = true) => {
  const stream = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder()
      for (const c of chunks) controller.enqueue(enc.encode(c))
      if (!hang) controller.close()
      // hang=true 时不 close，模拟上游接了连接但不吐字/吐完就挂死
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
}

test("首字前静默：看门狗按收紧窗口判死（不等满全额 idleMs）", async () => {
  const res = sseResponse([": keepalive\n\n", "event: HEARTBEAT\ndata: {}\n\n"])
  const t0 = Date.now()
  await assert.rejects(
    readImaStream(res, () => {}, { idleMs: 120 }),
    /空闲|中断/,
  )
  const dt = Date.now() - t0
  assert.ok(dt < 1000, `首字前应收紧判死，实际 ${dt}ms`)
})

test("收到内容后：看门狗恢复全额 idleMs", async () => {
  const res = sseResponse(["event: MESSAGE\ndata: {\"Text\":\"hi\"}\n\n"])
  const t0 = Date.now()
  await assert.rejects(readImaStream(res, () => {}, { idleMs: 300 }), /空闲|中断/)
  const dt = Date.now() - t0
  assert.ok(dt >= 250, `内容后应按全额 300ms 判死，实际 ${dt}ms`)
})

// ── 6. 响应体上限 ─────────────────────────────────────────────────────────────
test("postJson：超大响应体（>8MB）报 shape 错，不整块进内存", async () => {
  const big = "x".repeat(9 * 1024 * 1024)
  const stub = async () => new Response(big, { status: 200, headers: { "content-type": "application/json" } })
  await assert.rejects(
    postJson("http://127.0.0.1/cgi-bin/token_manager/get_balance", {}, { access: "t", uid: "u" }, { fetchImpl: stub }),
    /过大|shape/,
  )
})

test("postJson：content-length 声明超上限直接拒", async () => {
  const stub = async () => new Response("{}", { status: 200, headers: { "content-type": "application/json", "content-length": String(9 * 1024 * 1024) } })
  await assert.rejects(
    postJson("http://127.0.0.1/cgi-bin/token_manager/get_balance", {}, { access: "t", uid: "u" }, { fetchImpl: stub }),
    /过大/,
  )
})

// ── 7. 缓存键带 token ─────────────────────────────────────────────────────────
test("余额缓存按 uid+token 键控：同 uid 换票不复用旧票结果", async () => {
  clearActivityCaches()
  const base = { uid: "key-uid", guid: "key-uid", q36: "key-uid", clientType: "256021", extensionVersion: "5.16.12", expires: Date.now() + 3600_000 }
  const before = mock.state.calls.filter((c) => c.path.endsWith("/get_balance")).length
  await readBalance({ ...base, access: "tok-a" }, {})
  await readBalance({ ...base, access: "tok-a" }, {}) // 同票 → 命中缓存
  await readBalance({ ...base, access: "tok-b" }, {}) // 换票 → 必须真读上游
  const spent = mock.state.calls.filter((c) => c.path.endsWith("/get_balance")).length - before
  assert.equal(spent, 2, `同票复用、换票重读，应只打 2 次上游，实际 ${spent}`)
})

// ── 8. SSE 单解析：回调拿到 doc ────────────────────────────────────────────────
test("readImaStream 把解析好的 doc 作为第三参传给回调", async () => {
  const res = sseResponse(["event: MESSAGE\ndata: {\"Text\":\"你好\"}\n\n", "event: COMPLETED\ndata: {\"Code\":0}\n\n"], false)
  const seen = []
  await readImaStream(res, (name, raw, doc) => seen.push([name, doc]), { idleMs: 5000 })
  const msg = seen.find(([n]) => n === "MESSAGE")
  assert.ok(msg, "应收到 MESSAGE")
  assert.deepEqual(msg[1], eventObject("{\"Text\":\"你好\"}"), "第三参应是解析好的 doc")
})