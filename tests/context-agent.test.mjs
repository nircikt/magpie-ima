import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { startMock } from "./mock-ima.mjs"

const TEST_HOME = mkdtempSync(join(tmpdir(), "ima-context-agent-"))
process.env.USERPROFILE = TEST_HOME
process.env.HOME = TEST_HOME
const mock = await startMock()
process.env.MAGPIE_IMA_HOST = mock.url

const { ImaPlugin } = await import("../index.mjs")

after(async () => {
  await mock.close()
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

test("agent 上下文：system-reminder 与工作区规则进入 ima question", async () => {
  const plugin = await ImaPlugin({})
  const auth = {
    type: "oauth",
    access: JSON.stringify({ access: "tok-context", refresh: "ref-context", expires: Date.now() + 3600_000, uid: "ctx-user", guid: "ctx-user", q36: "ctx-user", clientType: "256021", extensionVersion: "5.16.12" }),
    refresh: "ref-context",
    expires: Date.now() + 3600_000,
    accountId: "ctx-user",
  }
  const loader = await plugin.auth.loader(async () => auth)
  const messages = [
    { role: "system", content: "<system-reminder>工作区规则：只改 outputs。</system-reminder>" },
    { role: "user", content: "读取 README.md" },
    { role: "assistant", content: "收到" },
    { role: "user", content: "总结文件" },
  ]
  const res = await loader.fetch(`${mock.url}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-ima-session": "ctx-probe" },
    body: JSON.stringify({ model: "ima/hy3", messages, stream: false }),
  })
  assert.equal(res.status, 200)
  const qa = mock.state.calls.find((call) => call.path.endsWith("/assistant/qa"))
  assert.ok(qa, "应有一次 assistant/qa 请求")
  const question = qa.body.question
  assert.match(question, /工作区规则/)
  assert.doesNotMatch(question, /tool_calls|已调用工具|工具 call-1/)
  assert.match(question, /总结文件/)
})
