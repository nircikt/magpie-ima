// P1 回归：流中途失败不得重放（一次提问只能计一次费）
import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { startMock } from "./mock-ima.mjs"

const TEST_HOME = mkdtempSync(join(tmpdir(), "magpie-ima-noreplay-"))
process.env.USERPROFILE = TEST_HOME
process.env.HOME = TEST_HOME

const mock = await startMock({
  // 已经吐了一句话之后才报登录失效：这是最难处理的时刻
  qaEvents: [
    ["MESSAGE", { Text: "已经说了半句" }],
    ["COMPLETED", { Code: 41 }],
  ],
})
process.env.MAGPIE_IMA_HOST = mock.url

const { ImaPlugin } = await import("../index.mjs")

after(async () => {
  await mock.close()
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

const record = (uid) => ({
  type: "oauth",
  access: JSON.stringify({
    access: "tok-good",
    refresh: `ref-${uid}`,
    expires: Date.now() + 3600_000,
    uid,
    guid: uid,
    q36: uid,
    clientType: "256021",
    extensionVersion: "5.16.12",
    source: "test",
  }),
  refresh: `ref-${uid}`,
  expires: Date.now() + 3600_000,
  accountId: uid,
})

const qaCalls = () => mock.state.calls.filter((c) => c.path.endsWith("/assistant/qa")).length

test("P1: 流中途报登录失效 → 只发一次提问，错误写进流里（不重放、不白花钱）", async () => {
  const uid = "noreplay-uid"
  const saved = []
  const plugin = await ImaPlugin({
    client: { app: { log: () => {} }, auth: { set: async (i) => saved.push(i) } },
    magpie: { option: () => undefined },
  })
  const loader = await plugin.auth.loader(async () => record(uid))
  const body = JSON.stringify({
    model: "ima/deepseek-v4.1-flash",
    stream: true,
    messages: [
      { role: "system", content: "你是助手" },
      { role: "user", content: "说句话" },
    ],
  })

  const before = qaCalls()
  const res = await loader.fetch("http://x/v1/chat/completions", { method: "POST", body })
  assert.equal(res.status, 200, "流式请求本身是 200，错误在流里")
  const text = await res.text()
  const spent = qaCalls() - before
  assert.equal(spent, 1, `一次提问只能打一次上游，实际 ${spent} 次（会重复计费）`)

  assert.match(text, /已经说了半句/, "已经吐出来的内容要保留")
  assert.match(text, /"error"/, "要给出错误帧，不能静默结束")
  assert.match(text, /登录|重新登录/, "错误要说清是登录失效")
  assert.match(text, /data: \[DONE\]/, "错误帧后要有 [DONE]，客户端才会收尾")
})
