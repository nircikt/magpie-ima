// tests/regression6.test.mjs —— 第六轮（1.0.11）回归锁：多轮上下文
//
// 真 bug：ima 的单问会话**服务端不记历史**（实测复用同一 session_id 再问，
// 机器人答「搜不到之前的对话」）。旧 sendTurn 只在「开新会话」时捎带 transcript，
// 复用会话只发当前问题 → 第二轮起完全不知道上下文。
// 修复：复用会话也发 opening（carried + instructions + question），并把默认
// carryTurns 从 4 提到 8（最近 4 组问答）。

import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { startMock } from "./mock-ima.mjs"

const TEST_HOME = mkdtempSync(join(tmpdir(), "ima-reg6-"))
process.env.USERPROFILE = TEST_HOME
process.env.HOME = TEST_HOME
const mock = await startMock()
process.env.MAGPIE_IMA_HOST = mock.url

const { ImaPlugin } = await import("../index.mjs")
const { transcript } = await import("../src/chat.mjs")
const { SESSION_CARRY_TURNS } = await import("../src/constants.mjs")

after(async () => {
  await mock.close()
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

function harness() {
  let inits = 0
  const asks = []
  const stub = async (url, init) => {
    const u = String(url)
    if (u.includes("get_models")) {
      return new Response(JSON.stringify({ code: 0, models: [{ model_type: 0, model_id: "hy3", model_name: "hy3", model_token_copywriting: "" }] }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (u.includes("init_session")) {
      inits++
      return new Response(JSON.stringify({ code: 0, session_id: "s" + inits }), { status: 200, headers: { "content-type": "application/json" } })
    }
    asks.push(JSON.parse(init.body))
    return new Response("event: MESSAGE\ndata: {\"Text\":\"ok\"}\n\nevent: COMPLETED\ndata: {\"Code\":0}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const rec = {
    type: "oauth",
    access: JSON.stringify({ access: "tok-reg6", refresh: "r", expires: Date.now() + 3600_000, uid: "u6", guid: "u6", q36: "u6", clientType: "256021", extensionVersion: "5.16.12" }),
    refresh: "r", expires: Date.now() + 3600_000, accountId: "u6",
  }
  return { stub, rec, asks, inits: () => inits }
}

const call = (loader, msgs, session = "probe-6") =>
  loader.fetch("https://ima.qq.com/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-ima-session": session },
    body: JSON.stringify({ model: "ima/hy3", messages: msgs }),
  })

test("复用会话的第二轮必须带上历史（服务端不记历史）", async () => {
  const h = harness()
  const plugin = await ImaPlugin({}, { fetch: h.stub })
  const loader = await plugin.auth.loader(async () => h.rec)
  await call(loader, [{ role: "user", content: "请记住数字 42" }])
  await call(loader, [
    { role: "user", content: "请记住数字 42" },
    { role: "assistant", content: "已记住" },
    { role: "user", content: "我让你记的数字是多少？" },
  ])
  assert.equal(h.inits(), 1, "同一会话不该重开 session")
  assert.equal(h.asks.length, 2)
  assert.equal(h.asks[0].session_id, h.asks[1].session_id)
  const q2 = h.asks[1].question
  assert.ok(q2.includes("请记住数字 42"), `第二轮要带上一轮用户话：${q2}`)
  assert.ok(q2.includes("已记住"), `第二轮要带上一轮助手话：${q2}`)
  assert.ok(q2.includes("我让你记的数字是多少？"), `第二轮要带当前问题：${q2}`)
  assert.ok(q2.indexOf("请记住数字 42") < q2.indexOf("我让你记的数字是多少？"), "历史在前、当前问题在后")
})

test("system 人设在复用会话里也不丢", async () => {
  const h = harness()
  const plugin = await ImaPlugin({}, { fetch: h.stub })
  const loader = await plugin.auth.loader(async () => h.rec)
  const sys = { role: "system", content: "你是海盗船长，每句话以 Arrr 开头" }
  await call(loader, [sys, { role: "user", content: "你好" }])
  await call(loader, [sys, { role: "user", content: "你好" }, { role: "assistant", content: "Arrr 你好" }, { role: "user", content: "再说一次" }])
  assert.ok(h.asks[1].question.includes("海盗船长"), `复用人设丢失：${h.asks[1].question}`)
})

test("carryTurns 可调：设 2 只带最近两条", async () => {
  const h = harness()
  const plugin = await ImaPlugin({ magpie: { option: (id, key) => (key === "carryTurns" ? 2 : undefined) } }, { fetch: h.stub })
  const loader = await plugin.auth.loader(async () => h.rec)
  const msgs = [
    { role: "user", content: "第一轮很早的话" },
    { role: "assistant", content: "很早的回答" },
    { role: "user", content: "第二轮的话" },
    { role: "assistant", content: "第二轮回答" },
    { role: "user", content: "现在的问题" },
  ]
  await call(loader, msgs.slice(0, 1))
  await call(loader, msgs)
  const q = h.asks[1].question
  assert.ok(!q.includes("第一轮很早的话"), `超出 carryTurns 的旧话不该带：${q}`)
  assert.ok(q.includes("第二轮回答"))
  assert.ok(q.includes("现在的问题"))
})

test("默认 carryTurns=8，transcript 只取 lastIndex 之前", () => {
  assert.equal(SESSION_CARRY_TURNS, 8)
  const msgs = [
    { role: "user", content: "甲" },
    { role: "assistant", content: "乙" },
    { role: "user", content: "丙" },
  ]
  const t = transcript(msgs, 2)
  assert.ok(t.includes("甲") && t.includes("乙"))
  assert.ok(!t.includes("丙"), "当前问题不该混进历史")
})