// tests/regression10.test.mjs -- 1.0.21 locks: pacing/retry, reward discovery,
// context splitting, history budget, static catalog, wire collision, headers,
// watchdog alive events, and 600001 busy/auth split.

import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const TEST_HOME = mkdtempSync(join(tmpdir(), "ima-reg10-"))
process.env.USERPROFILE = TEST_HOME
process.env.HOME = TEST_HOME

const { ImaPlugin } = await import("../index.mjs")
const { readImaStream, lastUser, contextText, transcript, isContextMessage } = await import("../src/chat.mjs")
const { readRewardSlots, isClaimableSlot, clearActivityCaches } = await import("../src/activity.mjs")
const { staticModels, buildCatalog } = await import("../src/models.mjs")
const { headersFor, isAuthFailure, ImaError } = await import("../src/http.mjs")

after(() => {
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

const record = (uid) => ({
  type: "oauth",
  access: JSON.stringify({
    access: "tok-good", refresh: `ref-${uid}`, expires: Date.now() + 3600_000,
    uid, guid: uid, q36: uid, clientType: "256021", extensionVersion: "5.16.12", source: "reg10",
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
const COPILOT_ROWS = [{ model_type: 2001, model_id: "official_paid_hy3", model_name: "Hy3", model_token_copywriting: "x0.2" }]

function makeStub({ qaResponses = [], slots = [] } = {}) {
  const calls = []
  const queue = [...qaResponses]
  const fetchStub = async (input, init) => {
    const url = String(typeof input === "string" ? input : input.url)
    const body = init?.body ? JSON.parse(init.body) : {}
    calls.push({ url, body, at: Date.now() })
    if (url.includes("get_models")) return jsonRes({ code: 0, models: body?.scene === 1 ? COPILOT_ROWS : FREE_ROWS })
    if (url.includes("get_balance")) return jsonRes({ code: 0, balance: "100", display_amount: "100", display_activity_amount: "0", display_paid_amount: "100", real_balance: "100" })
    if (url.includes("init_session")) return jsonRes({ code: 0, session_id: `s-${calls.length}` })
    if (url.includes("/assistant/qa")) return queue.shift() ?? sseRes([["MESSAGE", { Text: "ok" }], ["COMPLETED", { Code: 0 }]])
    if (url.includes("query_res_slots")) return jsonRes({ code: 0, slot_data: slots })
    return jsonRes({ code: 0 })
  }
  return { calls, fetchStub }
}

const pluginWith = (fetchStub, opts = {}) =>
  ImaPlugin(
    { client: { app: { log: () => {} }, auth: { set: async () => {} } }, magpie: { option: (_p, k) => opts[k] } },
    { fetch: fetchStub },
  )

async function chat(plugin, uid, model = "ima/deepseek-v4.1-flash") {
  const loader = await plugin.auth.loader(async () => record(uid))
  return loader.fetch("http://127.0.0.1/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
  })
}

// ── pacing / bounded retry ───────────────────────────────────────────────────

test("pacing: consecutive QA asks on one account/robot respect minSendIntervalMs", async () => {
  const stub = makeStub()
  const plugin = await pluginWith(stub.fetchStub, { minSendIntervalMs: 120, busyRetries: 0 })
  await chat(plugin, "pace-uid")
  await chat(plugin, "pace-uid")
  const qa = stub.calls.filter((c) => c.url.includes("/assistant/qa"))
  assert.equal(qa.length, 2)
  assert.ok(qa[1].at - qa[0].at >= 110, `second ask should wait, gap=${qa[1].at - qa[0].at}`)
})

test("retry: code3 is retried internally up to busyRetries then succeeds", async () => {
  const busy = () => jsonRes({ code: 3, msg: "busy" })
  const stub = makeStub({ qaResponses: [busy(), busy()] })
  const plugin = await pluginWith(stub.fetchStub, { minSendIntervalMs: 0, busyRetries: 2, busyRetryWaitMs: 1 })
  const res = await chat(plugin, "retry-ok-uid")
  assert.equal(res.status, 200)
  assert.equal(stub.calls.filter((c) => c.url.includes("/assistant/qa")).length, 3)
})

test("retry: still busy after busyRetries surfaces 429 with Retry-After", async () => {
  const busy = () => jsonRes({ code: 3, msg: "busy" })
  const stub = makeStub({ qaResponses: [busy(), busy(), busy(), busy()] })
  const plugin = await pluginWith(stub.fetchStub, { minSendIntervalMs: 0, busyRetries: 2, busyRetryWaitMs: 1 })
  const res = await chat(plugin, "retry-fail-uid")
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "5")
  assert.equal(stub.calls.filter((c) => c.url.includes("/assistant/qa")).length, 3)
  const body = await res.json()
  assert.doesNotMatch(body.error.message, /credit|broke|余额|欠费|充值/i)
})

// ── reward discovery / official claim action ─────────────────────────────────

test("reward slots: missing status is not fabricated as claimable", async () => {
  clearActivityCaches()
  const now = Date.now()
  const slots = [
    { title: "claimable", user_act_status: 0, end_time_ms: now + 60_000, pc_jump_url: "https://ima.qq.com/claim" },
    { title: "expired", user_act_status: 0, end_time_ms: now - 1, pc_jump_url: "https://ima.qq.com/old" },
    { title: "missing-status", pc_jump_url: "https://ima.qq.com/unknown" },
    { title: "done", user_act_status: 1, pc_jump_url: "https://ima.qq.com/done" },
  ]
  const stub = makeStub({ slots })
  const got = await readRewardSlots({ uid: "reward-uid", access: "tok-good" }, { fetchImpl: stub.fetchStub, force: true })
  assert.equal(got.length, 4)
  assert.equal(got[2].status, null)
  assert.deepEqual(got.map((s) => isClaimableSlot(s, now)), [true, false, false, false])
})

test("open-claim: opens only a claimable http(s) official URL", async () => {
  clearActivityCaches()
  const now = Date.now()
  const stub = makeStub({ slots: [
    { title: "expired", user_act_status: 0, end_time_ms: now - 1, pc_jump_url: "https://ima.qq.com/old" },
    { title: "claimable", user_act_status: 0, end_time_ms: now + 60_000, pc_jump_url: "https://ima.qq.com/claim" },
  ] })
  const plugin = await pluginWith(stub.fetchStub)
  const r = await plugin.auth.action(async () => record("claim-uid"), { id: "ima" }, { id: "open-claim" })
  assert.equal(r.url, "https://ima.qq.com/claim")
})

test("open-claim: non-http(s) jump URL falls back to official host", async () => {
  clearActivityCaches()
  const stub = makeStub({ slots: [
    { title: "bad", user_act_status: 0, pc_jump_url: "javascript:alert(1)" },
  ] })
  const plugin = await pluginWith(stub.fetchStub)
  const r = await plugin.auth.action(async () => record("claim-bad-uid"), { id: "ima" }, { id: "open-claim" })
  assert.match(r.url, /^https:\/\/ima\.qq\.com/)
})

// ── context splitting / history budget ───────────────────────────────────────

test("context: mixed task + reminder keeps the task and carries the reminder", () => {
  const messages = [
    { role: "user", content: "<system-reminder>rule A</system-reminder>\nreal task" },
    { role: "assistant", content: "ok" },
    { role: "user", content: "next task\n<available_skills>skill B</available_skills>" },
  ]
  assert.equal(isContextMessage(messages[0]), false)
  assert.equal(lastUser(messages).text, "next task")
  assert.match(contextText(messages), /rule A/)
  assert.match(contextText(messages), /skill B/)
})

test("context: duplicate blocks are deduped and unclosed reminder is stripped", () => {
  const messages = [
    { role: "system", content: "<system-reminder>same</system-reminder>" },
    { role: "user", content: "<system-reminder>same</system-reminder>\ntask" },
    { role: "user", content: "tail <system-reminder>unclosed" },
  ]
  const ctx = contextText(messages)
  assert.equal((ctx.match(/same/g) || []).length, 1)
  assert.equal(lastUser(messages).text, "tail")
})

test("history: budget drops oldest whole turns and keeps newest; long turn keeps head+tail", () => {
  const long = "HEAD" + "x".repeat(3000) + "TAIL"
  const messages = [
    { role: "user", content: "old-1" },
    { role: "assistant", content: long },
    { role: "user", content: "old-2" },
    { role: "assistant", content: "newest" },
    { role: "user", content: "current" },
  ]
  const carried = transcript(messages, 4, 8, 200)
  assert.match(carried, /newest/)
  assert.match(carried, /更早的 .* 条历史因长度省略/)
  assert.ok(!carried.includes("old-1"))
  const headTail = transcript([{ role: "assistant", content: long }, { role: "user", content: "current" }], 1)
  assert.match(headTail, /HEAD/)
  assert.match(headTail, /TAIL/)
  assert.match(headTail, /中段省略/)
})

test("history: tool receipt is carried as a placeholder, not raw tool text", () => {
  const carried = transcript([
    { role: "tool", tool_call_id: "c1", content: "secret tool output" },
    { role: "user", content: "current" },
  ], 1)
  assert.match(carried, /Tool:/)
  assert.doesNotMatch(carried, /secret tool output/)
})

// static catalog / wire collision / headers

test("static fallback catalog matches live free ids and wire ids", () => {
  const { index, byWire } = staticModels()
  const expected = [
    ["hy4-flash", 1003, "official_1003"],
    ["hy4-flash-think", 1004, "official_1004"],
    ["hy4", 1001, "official_1001"],
    ["hy4-think", 1002, "official_1002"],
    ["deepseek-v4.1-flash", 3, "official_3"],
    ["deepseek-v4.1-flash-think", 1, "official_1"],
    ["glm-5.3-flash", 3000, "official_3000"],
    ["glm-5.3-flash-think", 3001, "official_3001"],
  ]
  assert.equal(index.size, expected.length)
  for (const [id, type, wire] of expected) {
    assert.equal(index.get(id)?.type, type)
    assert.equal(byWire.get(wire)?.id, id)
  }
})

test("byWire: same wire id in KB and Copilot keeps the free KB entry", () => {
  const kb = [{ model_type: 1, model_id: "shared-wire", model_name: "KB Model" }]
  const copilot = [{ model_type: 2, model_id: "shared-wire", model_name: "Paid Model", model_token_copywriting: "x1" }]
  const { byWire } = buildCatalog(kb, copilot)
  assert.equal(byWire.get("shared-wire").robot, 10000)
  assert.equal(byWire.get("shared-wire").id, "kb-model")
})

test("headersFor: explicit accept overrides SSE default and account clientType is sent", () => {
  const h = headersFor({ access: "t", uid: "u", clientType: "256021" }, { sse: true, accept: "application/json" })
  assert.equal(h.accept, "application/json")
  assert.equal(h["x-ima-client-type"], "256021")
})

test("options: host switch true uses the numeric default, not Number(true)=1", async () => {
  const delayed = new Response(
    new ReadableStream({
      start(controller) {
        const enc = new TextEncoder()
        controller.enqueue(enc.encode("event: QA_START\ndata: {}\n\n"))
        setTimeout(() => {
          controller.enqueue(enc.encode("event: MESSAGE\ndata: {\"Text\":\"ok\"}\n\n"))
          controller.enqueue(enc.encode("event: COMPLETED\ndata: {\"Code\":0}\n\n"))
          controller.close()
        }, 60)
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
  const stub = makeStub({ qaResponses: [delayed] })
  const plugin = await pluginWith(stub.fetchStub, { bodyIdleMs: true, minSendIntervalMs: 0, busyRetries: 0 })
  const keepAlive = setInterval(() => {}, 20)
  try {
    const res = await chat(plugin, "option-true-uid")
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.match(text, /"content":"ok"/)
    assert.doesNotMatch(text, /回答中断/)
  } finally {
    clearInterval(keepAlive)
  }
})

// ── watchdog / 600001 split ──────────────────────────────────────────────────

const hangStream = (chunks) => {
  const stream = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder()
      for (const c of chunks) controller.enqueue(enc.encode(c))
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
}

test("watchdog: QA_START resets only the pre-content window, not full idle after content", async () => {
  // readImaStream unrefs its idle timer so production does not hold the process.
  // Node 22's test runner drains the event loop without a ref'd handle, so keep
  // one alive while waiting for the watchdog rejection.
  const keepAlive = setInterval(() => {}, 20)
  try {
    const t0 = Date.now()
    await assert.rejects(readImaStream(hangStream(["event: QA_START\ndata: {}\n\n"]), () => {}, { idleMs: 120 }), /空闲|中断/)
    assert.ok(Date.now() - t0 < 1000)

    const t1 = Date.now()
    await assert.rejects(
      readImaStream(hangStream(["event: MESSAGE\ndata: {\"Text\":\"hi\"}\n\n", "event: QA_START\ndata: {}\n\n"]), () => {}, { idleMs: 300 }),
      /空闲|中断/,
    )
    assert.ok(Date.now() - t1 >= 250)
  } finally {
    clearInterval(keepAlive)
  }
})

test("600001: busy wording is transient for both ImaError and plain coded errors", () => {
  const busy = new ImaError("ima: 服务繁忙，请稍后再试", { code: 600001, status: 200 })
  assert.equal(busy.auth, false)
  assert.equal(busy.busy, true)
  assert.equal(isAuthFailure(busy), false)
  assert.equal(isAuthFailure(Object.assign(new Error("服务繁忙，请稍后再试"), { code: 600001 })), false)
  assert.equal(isAuthFailure(Object.assign(new Error("会话被拒"), { code: 600001 })), true)
})
