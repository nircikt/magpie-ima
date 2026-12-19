import assert from "node:assert/strict"
import { test } from "node:test"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ImaPlugin, _internal } from "../index.mjs"
import { claimDaily, summarizeCheckin } from "../src/activity.mjs"
import { aggregateOpenAI, eventError, readImaStream, transcript } from "../src/chat.mjs"
import { ImaError, _http, postSSE } from "../src/http.mjs"
import { withRefreshLock } from "../src/file-lock.mjs"
import { journalDelete, journalPut, journalRead } from "../src/refresh-journal.mjs"

const account = {
  access: "tok-protocol",
  refresh: "ref-protocol",
  expires: Date.now() + 3600_000,
  uid: "u-protocol",
  guid: "u-protocol",
  q36: "u-protocol",
  clientType: "256021",
  extensionVersion: "5.16.12",
}

const record = {
  type: "oauth",
  access: JSON.stringify(account),
  refresh: account.refresh,
  expires: account.expires,
  accountId: account.uid,
}

test("业务数字不接受 boolean/数组，字符串数字仍兼容", () => {
  assert.equal(_http.numericLike(" 0 "), 0)
  assert.equal(_http.numericLike("41"), 41)
  assert.equal(_http.numericLike(true), null)
  assert.equal(_http.numericLike([1]), null)
  assert.equal(_http.numericLike(null), null)
})

test("业务信封兼容 UTF-8 BOM 与字符串 code", () => {
  const env = _http.envelope("\uFEFF{\"code\":\"0\",\"ok\":true}", 200, "http://x")
  assert.equal(env.ok, true)
  assert.throws(
    () => _http.envelope("{\"code\":true}", 200, "http://x"),
    (e) => e instanceof ImaError && e.kind === "shape",
  )
})

test("SSE 内容被错误标成 text/plain 时按正文形状兜底", async () => {
  const body = "event: MESSAGE\ndata: {\"Text\":\"ok\"}\n\nevent: COMPLETED\ndata: {\"Code\":0}\n\n"
  const res = await postSSE("http://x/qa", {}, account, {
    fetchImpl: async () => new Response(body, { status: 200, headers: { "content-type": "text/plain" } }),
  })
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  assert.match(await res.text(), /data: \{"Text":"ok"\}/)
})

test("SSE 解析支持 CR-only 行尾和 EOF 无换行尾帧", async () => {
  const body = "event: MESSAGE\rdata: {\"Text\":\"你\"}\r\revent: MESSAGE\rdata: {\"Text\":\"好\"}"
  const res = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  const events = []
  await readImaStream(res, (name, raw) => events.push([name, raw]), { idleMs: 5000 })
  assert.deepEqual(events, [
    ["MESSAGE", "{\"Text\":\"你\"}"],
    ["MESSAGE", "{\"Text\":\"好\"}"],
  ])
})

test("SSE 未完成行超过 1 MiB 时直接拒绝，不无限吃内存", async () => {
  const res = new Response("data: " + "x".repeat((1 << 20) + 1), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
  await assert.rejects(
    () => readImaStream(res, () => {}, { idleMs: 5000 }),
    (e) => e instanceof ImaError && /1 MiB/.test(e.message),
  )
})

test("SSE 已收到响应头但首包读超时，映射 ImaError.timeout", async () => {
  const res = new Response(new ReadableStream({
    start(controller) {
      setTimeout(() => controller.error(Object.assign(new Error("timeout"), { name: "TimeoutError" })), 10)
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
  await assert.rejects(
    () => postSSE("http://x/qa", {}, account, { timeout: 1000, fetchImpl: async () => res }),
    (e) => e instanceof ImaError && e.timeout === true,
  )
})

test("跨进程续期文件锁把并发临界区串行化", async () => {
  const previous = process.env.MAGPIE_IMA_LOCK_FILE
  process.env.MAGPIE_IMA_LOCK_FILE = join(tmpdir(), `ima-lock-${process.pid}.lock`)
  let active = 0
  let maxActive = 0
  await Promise.all([1, 2, 3].map(() => withRefreshLock(async () => {
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise((resolve) => setTimeout(resolve, 10))
    active -= 1
  })))
  assert.equal(maxActive, 1)
  if (previous === undefined) delete process.env.MAGPIE_IMA_LOCK_FILE
  else process.env.MAGPIE_IMA_LOCK_FILE = previous
})

test("refresh journal 可持久化并删除已轮换凭据", () => {
  const oldJournal = process.env.MAGPIE_IMA_JOURNAL
  const oldFile = process.env.MAGPIE_IMA_JOURNAL_FILE
  process.env.MAGPIE_IMA_JOURNAL = "1"
  process.env.MAGPIE_IMA_JOURNAL_FILE = join(tmpdir(), `ima-journal-${process.pid}.json`)
  try {
    const origin = { access: "old-access", refresh: "old-refresh" }
    const next = { access: "new-access", refresh: "new-refresh", expires: Date.now() + 1000 }
    assert.equal(journalPut("uid:journal", origin, next), true)
    const entries = journalRead()
    assert.equal(entries.length, 1)
    assert.equal(entries[0].next.refresh, "new-refresh")
    assert.equal(journalDelete("uid:journal"), true)
    assert.equal(journalRead().length, 0)
  } finally {
    if (oldJournal === undefined) delete process.env.MAGPIE_IMA_JOURNAL
    else process.env.MAGPIE_IMA_JOURNAL = oldJournal
    if (oldFile === undefined) delete process.env.MAGPIE_IMA_JOURNAL_FILE
    else process.env.MAGPIE_IMA_JOURNAL_FILE = oldFile
  }
})

test("历史单条最多 2000 字，当前问题不进入旧历史", () => {
  const huge = "HEAD" + "x".repeat(2500) + "TAIL"
  const carried = transcript([
    { role: "user", content: huge },
    { role: "assistant", content: "收到" },
    { role: "user", content: "当前问题" },
  ], 2)
  assert.ok(carried.includes("收到"))
  assert.ok(!carried.includes("当前问题"))
  assert.ok(carried.includes("HEAD"), "长历史头部要保留")
  assert.ok(carried.includes("TAIL"), "长历史尾部结论要保留")
  assert.match(carried, /中段省略/)
  assert.ok(carried.length < 2400)
})

test("签到 code 0 但字段不认识时只发一次写请求，不换 body 重放", async () => {
  let calls = 0
  const result = await claimDaily(account, {
    fetchImpl: async () => {
      calls += 1
      return new Response(JSON.stringify({ code: 0, msg: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
  })
  assert.equal(calls, 1)
  assert.equal(result.ok, false)
  assert.equal(result.ambiguous, true)
})

test("签到使用官方 check_in 的 {type:1} 形状并识别 rewardReceived", async () => {
  let sent = null
  const result = await claimDaily(account, {
    fetchImpl: async (_url, init) => {
      sent = JSON.parse(String(init?.body || "{}"))
      return new Response(JSON.stringify({ code: 0, msg: "ok", type: 1, rewardReceived: 50, rewardTotal: 100 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
  })
  assert.deepEqual(sent, { type: 1 })
  assert.equal(result.ok, true)
  assert.equal(result.credit, 50)
})

test("签到识别真实上游响应：snake_case reward_received=50 才算 claimed", async () => {
  let calls = 0
  const result = await claimDaily(account, {
    fetchImpl: async () => {
      calls += 1
      return new Response(
        JSON.stringify({ banner: "生活是旷野，不是轨道", code: 0, msg: "ok", reward_received: 50, reward_total: 50, type: 1 }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    },
  })
  assert.equal(calls, 1)
  assert.equal(result.ok, true)
  assert.equal(result.credit, 50)
  assert.equal(summarizeCheckin({ claim: result }).outcome, "claimed")
  assert.equal(summarizeCheckin({ claim: result }).credit, 50)
})

test("签到重复领取 code 1002 today already checked in → already → done，不是 failed", async () => {
  let calls = 0
  const result = await claimDaily(account, {
    fetchImpl: async () => {
      calls += 1
      return new Response(JSON.stringify({ code: 1002, msg: "today already checked in" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
  })
  assert.equal(calls, 1)
  assert.equal(result.ok, false)
  assert.equal(result.already, true)
  assert.equal(result.code, 1002)
  const summary = summarizeCheckin({ claim: result })
  assert.equal(summary.outcome, "done")
  assert.doesNotMatch(summary.message, /失败|未完成/)
})

test("签到 HTTP 403 是客户端指纹缺失/不匹配：只打一次，不锁次日，不冒充官方独占", async () => {
  let calls = 0
  const result = await claimDaily(account, {
    fetchImpl: async () => {
      calls += 1
      return new Response("", { status: 403 })
    },
  })
  assert.equal(calls, 1, "403 不重放非幂等写请求")
  assert.equal(result.refused, true)
  assert.equal(result.status, 403)
  assert.match(result.message, /指纹/)
  const summary = summarizeCheckin({ claim: result })
  assert.equal(summary.outcome, "failed")
  assert.equal(summary.refused, true)
  assert.equal(summary.until, undefined)
  assert.equal(summary.actionRequired, undefined)
  assert.doesNotMatch(summary.message, /只允许官方|只放官方/)
  assert.match(summary.message, /重新扫码|x-ima-cookie/)
})

test("“今日已领取失败”是真失败，不能按 already 收敛成 done", async () => {
  const result = await claimDaily(account, {
    fetchImpl: async () =>
      new Response(JSON.stringify({ code: 2001, msg: "今日已领取失败，请稍后再试" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  })
  assert.equal(result.already, undefined)
  assert.match(result.message, /已领取失败/)
  assert.equal(summarizeCheckin({ claim: result }).outcome, "failed")
})

test("热重载遇到旧签到判据版本：清掉跨版本 action_required/inactive memo", async () => {
  const key = Symbol.for("magpie:ima:provider-state")
  const state = globalThis[key]
  assert.ok(state?.claiming instanceof Map)
  state.claiming.set("stale-account|2026-12-19", {
    at: Date.now(),
    ttl: 12 * 3600_000,
    result: { outcome: "action_required", message: "旧版误判：只允许官方客户端" },
  })
  state.claimPolicyVersion = "1.0.23-old"
  await import(`../index.mjs?claim-policy-reload=${Date.now()}`)
  assert.equal(state.claimPolicyVersion, "1.0.24-fingerprint")
  assert.equal(state.claiming.has("stale-account|2026-12-19"), false)
})

test("网络故障在对话入口映射 503 kept，而不是 502", async () => {
  const plugin = await ImaPlugin({}, {
    fetch: async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })
    },
  })
  const loader = await plugin.auth.loader(async () => record)
  const res = await loader.fetch("http://x/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "ima/hy3",
      stream: false,
      messages: [{ role: "user", content: "你好" }],
    }),
  })
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("SSE 首帧就是登录失败终帧时，在返回 200 前映射 401", async () => {
  const plugin = await ImaPlugin({}, {
    fetch: async (url) => {
      if (String(url).includes("init_session")) {
        return new Response(JSON.stringify({ code: 0, session_id: "s-probe" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (String(url).includes("auth_login")) {
        return new Response(JSON.stringify({ code: 41, msg: "refresh expired" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response("event: COMPLETED\ndata: {\"Code\":41,\"Msg\":\"expired\"}\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  const loader = await plugin.auth.loader(async () => record)
  const res = await loader.fetch("http://x/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "ima/hy3", stream: true, messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("终帧缺失或业务码非法不能被当成 stop", async () => {
  assert.ok(eventError("COMPLETED", { code: "abc" }) instanceof ImaError)
  assert.ok(eventError("COMPLETED", {}) instanceof ImaError)
  const res = new Response("event: MESSAGE\ndata: {\"Text\":\"截断\"}\n\n", {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
  await assert.rejects(
    () => aggregateOpenAI(res, "hy3", { idleMs: 5000 }),
    (e) => e instanceof ImaError && /终帧前结束/.test(e.message),
  )
})

test("loader.fetch 统一 Request 语义：已取消不发上游，已消费 body 返回 400", async () => {
  let calls = 0
  const plugin = await ImaPlugin({}, {
    fetch: async () => {
      calls += 1
      throw new Error("should not be called")
    },
  })
  const loader = await plugin.auth.loader(async () => record)
  const ac = new AbortController()
  ac.abort()
  const cancelled = await loader.fetch(
    new Request("http://x/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "ima/hy3", messages: [{ role: "user", content: "hi" }] }),
      signal: ac.signal,
    }),
  )
  assert.equal(cancelled.status, 499)
  assert.equal(calls, 0)

  const used = new Request("http://x/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "ima/hy3", messages: [{ role: "user", content: "hi" }] }),
  })
  await used.text()
  const bad = await loader.fetch(used)
  assert.equal(bad.status, 400)
})

test("旧宿主 auth.lock 是不调用 fn 的 stub 时，续期回退到进程内单飞", async () => {
  let refreshes = 0
  const client = {
    auth: {
      lock: async () => undefined,
      set: async () => {},
    },
  }
  const plugin = await ImaPlugin({ client }, {
    fetch: async (url) => {
      if (!String(url).includes("auth_login")) throw new Error("unexpected")
      refreshes += 1
      return new Response(JSON.stringify({ code: 0, token: "tok-next", refresh_token: "ref-next", token_valid_time: 7200 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
  })
  const next = await plugin.auth.refresh(record)
  assert.equal(refreshes, 1)
  assert.match(next.access, /"access":"tok-next"/)
  assert.equal(next.refresh, "ref-next")
})

test("auth.set 失败后，下一次仍用内存中已轮换的票，不再消费旧 refresh", async () => {
  let refreshCalls = 0
  let modelCalls = 0
  const client = {
    auth: {
      set: async () => {
        throw new Error("disk busy")
      },
    },
  }
  const stale = {
    ...record,
    access: JSON.stringify({ ...account, uid: "u-pending", accountId: "u-pending", expires: Date.now() - 1000 }),
    expires: Date.now() - 1000,
  }
  const plugin = await ImaPlugin({ client }, {
    fetch: async (url) => {
      if (String(url).includes("auth_login")) {
        refreshCalls += 1
        return new Response(JSON.stringify({ code: 0, token: "tok-pending", refresh_token: "ref-pending", token_valid_time: 7200 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (String(url).includes("get_models")) {
        modelCalls += 1
        return new Response(JSON.stringify({ code: 0, models: [{ model_type: 0, model_id: "official_0", model_name: "Hy3" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      throw new Error("unexpected")
    },
  })
  await plugin.provider.models({}, { auth: stale })
  await plugin.provider.models({}, { auth: stale })
  assert.equal(refreshCalls, 1)
  assert.ok(modelCalls <= 2, "同账号目录仍应命中缓存（免费 + Copilot 最多两次）")

  const relogin = {
    ...stale,
    access: JSON.stringify({ ...account, uid: "u-pending", access: "tok-relogin", refresh: "ref-relogin", expires: Date.now() + 3600_000 }),
    refresh: "ref-relogin",
    expires: Date.now() + 3600_000,
  }
  await plugin.provider.models({}, { auth: relogin })
  assert.equal(_internal.pendingSaves.size, 0, "重新登录后旧 pending 不能覆盖新凭据")
})
