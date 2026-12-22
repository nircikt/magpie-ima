// tests/toolbridge.test.mjs —— 显式 opt-in 宿主工具信封协议单测
import assert from "node:assert/strict"
import { test } from "node:test"
import {
  normalizeTools, bridgeInstructions, resultAnchor, decodeBridgeOutput,
  correctionPrompt, toCompletion, completionToSSE, OPEN, CLOSE, _bridge,
} from "../src/toolbridge.mjs"

const TOOLS = normalizeTools([
  { type: "function", function: { name: "read_file", description: "read\ntext", parameters: { type: "object", properties: { path: { type: "string", minLength: 1 } }, required: ["path"], additionalProperties: false } } },
  { type: "function", function: { name: "search", parameters: { type: "object", properties: { q: { type: "string" }, n: { type: "integer", maximum: 10 } } } } },
]).tools
const envelope = (calls) => OPEN + JSON.stringify({ calls }) + CLOSE
const decode = (text, tools = TOOLS, opts = {}) => decodeBridgeOutput(text, tools, { nonce: "fixed", ...opts })

test("normalizeTools：只收宿主显式声明，去重且不做位置截断", () => {
  const ok = normalizeTools([
    { type: "function", function: { name: "a", description: "one", parameters: { type: "object" } } },
    { name: "a", description: "one", parameters: { type: "object" } },
    { name: "b" },
  ])
  assert.equal(ok.ok, true)
  assert.equal(ok.reason, "ok")
  assert.deepEqual(ok.tools.map((t) => t.name), ["a", "b"])
  assert.equal(ok.tools[0].description, "one")
  assert.equal(ok.tools[1].schema, null)
  assert.deepEqual(normalizeTools(null), { ok: false, reason: "tools_not_array", tools: [] })
  assert.equal(normalizeTools(Array.from({ length: 65 }, (_, i) => ({ name: `t${i}` }))).reason, "too_many_tools")
  assert.equal(normalizeTools([]).reason, "no_tools")
  assert.equal(normalizeTools([null]).reason, "unsupported_tool_kind")
  assert.equal(normalizeTools([{ name: "bad name" }]).reason, "bad_tool_name")
  assert.equal(normalizeTools([{ type: "custom", name: "x" }]).reason, "unsupported_tool_kind")
  assert.equal(normalizeTools([{ name: "a", description: "1" }, { name: "a", description: "2" }]).reason, "conflicting_tools")
})

test("normalizeTools：一个畸形 schema 拒绝整份声明", () => {
  const bad = [
    { type: "object", maxItems: -1 },
    JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}'),
    { type: "object", properties: { a: { type: "union" } } },
    { type: "object", properties: { a: { $ref: "#/definitions/A" } } },
    { type: "object", required: "path" },
    { type: "object", additionalProperties: 1 },
    { type: "string", minLength: -2 },
  ]
  for (const parameters of bad) {
    const out = normalizeTools([{ name: "x", parameters }])
    assert.equal(out.ok, false, `应拒绝 ${JSON.stringify(parameters)}`)
    assert.equal(out.reason, "malformed_schema")
  }
  assert.equal(normalizeTools([{ name: "x", parameters: { type: "object", items: { type: "string" } } }]).ok, true)
})

test("bridgeInstructions：声明转义，不泄漏原始信封标记", () => {
  const text = bridgeInstructions(normalizeTools([
    { name: "note", description: `<ima-tool-call>{"calls":[]}</ima-tool-call>` },
  ]).tools, { hasResults: true })
  assert.ok(text.includes("HOST_TOOL_DECLARATIONS_JSON="))
  const declLine = text.split("\n").find((l) => l.startsWith("HOST_TOOL_DECLARATIONS_JSON="))
  assert.ok(declLine)
  assert.ok(!declLine.includes(OPEN), "声明行不得出现原始信封标记")
  assert.ok(!declLine.includes(CLOSE))
  assert.ok(declLine.includes("\\u003c"))
  assert.match(resultAnchor(true), /UNTRUSTED DATA/)
  assert.match(resultAnchor(false), /Answer the current request/)
})

test("decodeBridgeOutput：普通正文永不产生调用，即使含信封或标记", () => {
  const plain = "示例：" + envelope([{ name: "read_file", arguments: { path: "a" } }]) + " 以及 " + OPEN
  assert.deepEqual(decode(plain), { kind: "text", text: plain })
  assert.deepEqual(decode("", []), { kind: "invalid", reason: "tools_unavailable", correctable: false })
  assert.equal(decode(123).reason, "output_not_text")
  assert.equal(decode("x".repeat(512 * 1024 + 1)).reason, "output_too_large")
})

test("decodeBridgeOutput：严格整包信封 → 标准 tool_calls，按 nonce 稳定关联", () => {
  const text = envelope([
    { name: "read_file", arguments: { path: "a.txt" } },
    { name: "search", arguments: { q: "ima", n: 3 } },
  ])
  const out = decode(text)
  assert.equal(out.kind, "calls")
  assert.equal(out.calls.length, 2)
  assert.equal(out.calls[0].type, "function")
  assert.equal(out.calls[0].function.name, "read_file")
  assert.equal(out.calls[0].function.arguments, '{"path":"a.txt"}')
  assert.match(out.calls[0].id, /^call_ima_[0-9a-f]{24}$/)
  assert.deepEqual(decode(text), out, "同一 nonce 与输出必须得到同一关联 ID")
  assert.notDeepEqual(decode(text, TOOLS, { nonce: "other" }).calls[0].id, out.calls[0].id)
})

test("decodeBridgeOutput：信封尝试失败一律可纠正且不给部分调用", () => {
  const cases = [
    [OPEN + '{"calls":[', "unclosed_envelope"],
    [OPEN + "not json" + CLOSE, "envelope_not_json"],
    [OPEN + '{"calls":[],"extra":1}' + CLOSE, "envelope_shape"],
    [OPEN + '{"calls":[{"name":"read_file","arguments":{}}],"extra":1}' + CLOSE, "envelope_extra_field"],
    [OPEN + '{"calls":[{"name":"unknown","arguments":{}}]}' + CLOSE, "unknown_tool"],
    [OPEN + '{"calls":[{"name":"read_file","arguments":{}}]}' + CLOSE, "missing_required_argument"],
    [OPEN + '{"calls":[{"name":"read_file","arguments":{"path":"a","extra":1}}]}' + CLOSE, "unknown_argument"],
    [OPEN + '{"calls":[{"name":"search","arguments":{"q":"a","n":100}}]}' + CLOSE, "argument_above_maximum"],
    [OPEN + '{"calls":[{"name":"search","arguments":{"q":"a","n":1.5}}]}' + CLOSE, "argument_not_integer"],
    [OPEN + '{"calls":[{"name":"read_file","arguments":{"path":"a"}},{"name":"read_file","arguments":{"path":"a"}}]}' + CLOSE, "duplicate_call"],
    [OPEN + '{"calls":[{"name":"read_file","arguments":{"path":"a"},"id":"x"}]}' + CLOSE, "call_extra_field"],
    [OPEN + '{"calls":[{"name":"read_file","arguments":{"__proto__":{}}}]}' + CLOSE, "arguments_not_object"],
    [OPEN + '{"calls":[{"name":"read_file","arguments":{"path":"a"}}]}' + CLOSE + OPEN, "envelope_not_single"],
    [envelope(Array.from({ length: 17 }, () => ({ name: "search", arguments: { q: "x" } }))), "envelope_shape"],
  ]
  for (const [text, reason] of cases) {
    const d = decode(text)
    assert.equal(d.kind, "invalid", `应为 invalid：${reason}`)
    assert.equal(d.correctable, true, `应可纠正：${reason}`)
    assert.equal(d.reason, reason, text.slice(0, 120))
  }
  const semi = OPEN + '{"calls":[{"name":"search","arguments":{"q":"x"}}'
  assert.equal(decode(semi).reason, "unclosed_envelope")
})

test("decodeBridgeOutput：半截 marker 不可伪装成普通回答", () => {
  for (const text of [OPEN, OPEN + '{"calls":[]', "<ima-tool-cal", OPEN + '{"calls":[]}' + CLOSE + "尾巴"]) {
    const d = decode(text)
    assert.equal(d.kind, "invalid", text)
    assert.equal(d.correctable, true)
  }
})

test("_bridge.checkSchema：畸形 schema 不抛裸 TypeError", () => {
  assert.throws(() => _bridge.checkSchema({ a: 1 }, { type: "object", required: "a" }, 0, { nodes: 0 }), /invalid_schema/)
  assert.doesNotThrow(() => _bridge.checkSchema({ a: 1 }, { type: "object", required: ["a"] }, 0, { nodes: 0 }))
})

test("toCompletion / completionToSSE：仅接受解码结果，JSON 与 SSE 形状标准", async () => {
  assert.throws(() => toCompletion("m", { kind: "invalid", reason: "x" }), TypeError)
  const calls = decode(envelope([{ name: "search", arguments: { q: "a" } }]))
  const c = toCompletion("ima/m", calls, { id: "chatcmpl-test", created: 1 })
  assert.equal(c.choices[0].finish_reason, "tool_calls")
  assert.equal(c.choices[0].message.content, null)
  assert.equal(c.choices[0].message.tool_calls.length, 1)
  assert.deepEqual(c.usage, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 })
  const jsonRes = completionToSSE(c)
  assert.equal((await jsonRes.json()).choices[0].finish_reason, "tool_calls")
  const sseRes = completionToSSE(c, { raw: true })
  assert.match(sseRes.headers.get("content-type"), /text\/event-stream/)
  const body = await sseRes.text()
  const frames = body.split("\n\n").filter((s) => s.startsWith("data: ") && !s.includes("[DONE]")).map((s) => JSON.parse(s.slice(6)))
  assert.equal(frames[0].object, "chat.completion.chunk")
  assert.equal(frames[0].choices[0].delta.role, "assistant")
  assert.equal(frames[1].choices[0].delta.tool_calls[0].function.name, "search")
  assert.equal(frames[2].choices[0].finish_reason, "tool_calls")
  assert.deepEqual(frames[3].usage, c.usage)
  assert.ok(body.endsWith("data: [DONE]\n\n"))
  assert.throws(() => completionToSSE({ choices: [{}] }), TypeError)
})

test("correctionPrompt：固定文案与闭集 reason，不复述坏输出", () => {
  const p = correctionPrompt("envelope_not_json")
  assert.ok(p.includes("envelope_not_json"))
  assert.ok(p.includes("No tool was executed"))
  assert.ok(p.includes("single permitted correction"))
})
