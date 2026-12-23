// tests/errors.test.mjs —— 稳定错误码、脱敏与 errorResponse 契约
import test from "node:test"
import assert from "node:assert/strict"

import { PLUGIN_CODES, errorPayload, pluginCodeFor, redactError } from "../src/errors.mjs"
import { errorResponse } from "../src/chat.mjs"

const EXPECTED_CODES = [
  "IMA_AUTH_MISSING",
  "IMA_AUTH_EXPIRED",
  "IMA_REFRESH_NETWORK",
  "IMA_RATE_LIMITED",
  "IMA_MODEL_NOT_ALLOWED",
  "IMA_MODEL_NOT_FOUND",
  "IMA_COPILOT_DENIED",
  "IMA_COPILOT_ZERO_BALANCE",
  "IMA_CHECKIN_ALREADY",
  "IMA_CHECKIN_FINGERPRINT_REFUSED",
  "IMA_CHECKIN_AMBIGUOUS",
  "IMA_UPSTREAM_TIMEOUT",
  "IMA_UPSTREAM_NETWORK",
  "IMA_UPSTREAM_SHAPE",
  "IMA_CANCELLED",
  "IMA_BAD_REQUEST",
  "IMA_UPSTREAM_UNKNOWN",
  "IMA_TOOL_DECLARATIONS_INVALID",
  "IMA_TOOL_BRIDGE_NO_NEW_INPUT",
  "IMA_TOOL_BRIDGE_INVALID",
  "IMA_UPSTREAM_MODERATION",
]

test("PLUGIN_CODES：21 个稳定码、冻结且无重复", () => {
  assert.ok(Object.isFrozen(PLUGIN_CODES))
  assert.deepEqual([...PLUGIN_CODES], EXPECTED_CODES)
  assert.equal(new Set(PLUGIN_CODES).size, EXPECTED_CODES.length)
  for (const code of EXPECTED_CODES) {
    assert.equal(PLUGIN_CODES[code], code)
    assert.equal(PLUGIN_CODES.has(code), true)
  }
  assert.equal(PLUGIN_CODES.has("IMA_BILLING_REQUIRED"), false)
})

test("pluginCodeFor：业务码、限流、Copilot、签到、超时与网络映射", () => {
  const cases = [
    [[200, 41], "IMA_AUTH_EXPIRED"],
    [[401, 41], "IMA_AUTH_EXPIRED"],
    [[200, 3], "IMA_RATE_LIMITED"],
    [[429, 0], "IMA_RATE_LIMITED"],
    [[200, 300104], "IMA_COPILOT_DENIED"],
    [[402, 300104], "IMA_COPILOT_DENIED"],
    [[200, 1002], "IMA_CHECKIN_ALREADY"],
    [[403, 0, "checkin"], "IMA_CHECKIN_FINGERPRINT_REFUSED"],
    [[403, 403, "check_in"], "IMA_CHECKIN_FINGERPRINT_REFUSED"],
    [[403, 0, "chat"], "IMA_UPSTREAM_UNKNOWN"],
    [[200, 1005], "IMA_CHECKIN_AMBIGUOUS"],
    [[408, 0], "IMA_UPSTREAM_TIMEOUT"],
    [[504, 0], "IMA_UPSTREAM_TIMEOUT"],
    [[0, 0], "IMA_UPSTREAM_NETWORK"],
    [[502, 0], "IMA_UPSTREAM_NETWORK"],
    [[503, 0], "IMA_UPSTREAM_NETWORK"],
    [[502, 0, "refresh"], "IMA_REFRESH_NETWORK"],
    [[200, 1411], "IMA_MODEL_NOT_ALLOWED"],
    [[404, 0], "IMA_MODEL_NOT_FOUND"],
    [[400, 0], "IMA_BAD_REQUEST"],
    [[499, 0], "IMA_CANCELLED"],
    [[401, 0], "IMA_AUTH_MISSING"],
    [[402, 0], "IMA_COPILOT_ZERO_BALANCE"],
    [[500, 999999], "IMA_UPSTREAM_UNKNOWN"],
    [[418, 0], "IMA_UPSTREAM_UNKNOWN"],
  ]
  for (const [args, expected] of cases) {
    assert.equal(pluginCodeFor(...args), expected, `args=${JSON.stringify(args)}`)
  }
})

test("redactError：整段移除 x-ima-cookie 头及 JSON 里的 cookie", () => {
  const rawHeader =
    "x-ima-cookie: IMA-UID=user-alpha; IMA-TOKEN=test-ima-access-cookie-secret; IMA-REFRESH-TOKEN=test-ima-refresh-cookie-secret; tail=secret-tail"
  const rawOut = redactError(rawHeader)
  assert.equal(rawOut, "x-ima-cookie: <redacted>")
  assert.doesNotMatch(rawOut, /IMA-UID|IMA-TOKEN|refresh-cookie-secret|secret-tail/)

  const json = JSON.stringify({
    message: "upstream rejected",
    "x-ima-cookie": "IMA-TOKEN=test-json-cookie-access-secret; IMA-REFRESH-TOKEN=test-json-cookie-refresh-secret",
  })
  const jsonOut = redactError(json)
  assert.match(jsonOut, /<redacted>/)
  assert.doesNotMatch(jsonOut, /test-json-cookie-access-secret|test-json-cookie-refresh-secret/)
})

test("redactError：移除 token/Authorization 赋值，保留可读上下文", () => {
  const input = [
    "refresh_token=refresh-value-secret",
    'access_token="access value secret"',
    "Authorization: Bearer bearer-value-secret",
    "IMA-TOKEN=test-ima-token-value-secret",
    "refreshToken: camel-refresh-secret",
  ].join("; ")
  const out = redactError(input)
  for (const secret of [
    "refresh-value-secret",
    "access value secret",
    "bearer-value-secret",
    "test-ima-token-value-secret",
    "camel-refresh-secret",
  ]) {
    assert.ok(!out.includes(secret), `泄露了 ${secret}: ${out}`)
  }
  assert.match(out, /<redacted>/)
  assert.doesNotMatch(out, /Bearer bearer-value-secret/)
})

test("redactError：接受 Error/对象输入，不展开 stack 或嵌套 token", () => {
  const err = new Error("upstream said access_token=error-object-secret")
  err.stack = "stack with refresh_token=stack-secret"
  const errorOut = redactError(err)
  assert.doesNotMatch(errorOut, /error-object-secret|stack-secret/)
  assert.match(errorOut, /access_token=<redacted>/)

  const objectOut = redactError({ refresh_token: "plain-object-secret", detail: "failed" })
  assert.doesNotMatch(objectOut, /plain-object-secret/)
  assert.match(objectOut, /<redacted>/)
})

test("redactError：长 hex/base64 密钥与 URL userinfo 被移除，并支持截断", () => {
  const hex = "ab12cd34".repeat(8)
  const base64 = "c2VjcmV0LW1hdGVyaWFsLTAxMjM0NTY3ODlBQkNERUZHSA=="
  const out = redactError(`hex ${hex} base64 ${base64} url https://user:url-secret@example.com/path`)
  assert.ok(!out.includes(hex))
  assert.ok(!out.includes(base64))
  assert.ok(!out.includes("url-secret"))
  assert.ok(!out.includes("user:"))
  assert.match(out, /<redacted>/)

  const long = redactError(`failure ${"z ".repeat(500)}`, 20)
  assert.equal(long.length, 20)
  assert.equal(redactError("z ".repeat(500)).length, 240)
  assert.equal(redactError("failure", 0), "")
  const head = redactError("Authorization: Bearer super-secret-head-value", 12)
  assert.ok(head.length <= 12)
  assert.doesNotMatch(head, /super|secret|head/)
  assert.equal(redactError(null), "")
  const circular = {}
  circular.self = circular
  assert.doesNotThrow(() => redactError(circular))
})

test("errorPayload：完整错误体、默认值与显式 pluginCode 覆盖", () => {
  assert.deepEqual(errorPayload({ status: 429, message: "slow down", code: 3, stage: "chat" }), {
    error: {
      message: "slow down",
      type: "api_error",
      code: 3,
      plugin_code: "IMA_RATE_LIMITED",
      upstream_code: 3,
      retryable: true,
      stage: "chat",
    },
  })

  const defaults = errorPayload({ status: 500 })
  assert.deepEqual(defaults, {
    error: {
      message: "ima 请求失败",
      type: "api_error",
      code: null,
      plugin_code: "IMA_UPSTREAM_UNKNOWN",
      upstream_code: null,
      retryable: false,
    },
  })
  assert.equal("stage" in defaults.error, false)

  const local = errorPayload({
    status: 402,
    message: "Copilot 算力余额为 0",
    pluginCode: "IMA_COPILOT_ZERO_BALANCE",
  })
  assert.equal(local.error.plugin_code, "IMA_COPILOT_ZERO_BALANCE")
  assert.equal(local.error.code, null)
  assert.equal(local.error.upstream_code, null)
  assert.equal(local.error.retryable, false)

  assert.equal(errorPayload({ status: 500, retryable: true }).error.retryable, true)
  assert.equal(errorPayload({ status: 503, retryable: false }).error.retryable, false)
})

test("errorPayload：retryable 仅默认命中 429/502/503/504", () => {
  for (const status of [429, 502, 503, 504]) {
    assert.equal(errorPayload({ status }).error.retryable, true, `status=${status}`)
  }
  for (const status of [0, 400, 401, 402, 403, 404, 408, 499, 500, 501]) {
    assert.equal(errorPayload({ status }).error.retryable, false, `status=${status}`)
  }
})

test("errorPayload：未知码保留数值 upstream_code，消息先脱敏", () => {
  const payload = errorPayload({
    status: 500,
    message: "x-ima-cookie: IMA-TOKEN=test-payload-cookie-secret; tail=hidden",
    code: 987654,
    stage: "qa",
  })
  assert.equal(payload.error.plugin_code, "IMA_UPSTREAM_UNKNOWN")
  assert.equal(payload.error.code, 987654)
  assert.equal(payload.error.upstream_code, 987654)
  assert.equal(payload.error.retryable, false)
  assert.equal(payload.error.stage, "qa")
  assert.doesNotMatch(payload.error.message, /test-payload-cookie-secret|hidden/)
  assert.match(payload.error.message, /x-ima-cookie: <redacted>/)

  const stringCode = errorPayload({ status: 500, message: "boom", code: "987654" })
  assert.equal(stringCode.error.code, 987654)
  assert.equal(stringCode.error.upstream_code, 987654)
})

test("errorResponse：429 的 body 与所有兼容头一致", async () => {
  const res = errorResponse(429, "slow down", { signIn: "kept", retryAfter: 7, code: 3, stage: "chat" })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8")
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.equal(res.headers.get("retry-after"), "7")
  assert.equal(res.headers.get("x-magpie-error-code"), "3")
  assert.equal(res.headers.get("x-magpie-plugin-code"), "IMA_RATE_LIMITED")
  assert.deepEqual(await res.json(), {
    error: {
      message: "slow down",
      type: "api_error",
      code: 3,
      plugin_code: "IMA_RATE_LIMITED",
      upstream_code: 3,
      retryable: true,
      stage: "chat",
    },
  })
})

test("errorResponse：402/300104 保持数字码并映射 Copilot 终局拒绝", async () => {
  const res = errorResponse(402, "Copilot 不可用", { signIn: "kept", code: 300104 })
  assert.equal(res.status, 402)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.equal(res.headers.get("retry-after"), null)
  assert.equal(res.headers.get("x-magpie-error-code"), "300104")
  assert.equal(res.headers.get("x-magpie-plugin-code"), "IMA_COPILOT_DENIED")
  const { error } = await res.json()
  assert.equal(error.code, 300104)
  assert.equal(error.upstream_code, 300104)
  assert.equal(error.plugin_code, res.headers.get("x-magpie-plugin-code"))
  assert.equal(error.retryable, false)
})

test("errorResponse：未知上游码进 body 与 X-Magpie-Error-Code", async () => {
  const res = errorResponse(500, "upstream failed", { signIn: "kept", code: 987654 })
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.equal(res.headers.get("retry-after"), null)
  assert.equal(res.headers.get("x-magpie-error-code"), "987654")
  assert.equal(res.headers.get("x-magpie-plugin-code"), "IMA_UPSTREAM_UNKNOWN")
  const { error } = await res.json()
  assert.equal(error.code, 987654)
  assert.equal(error.upstream_code, 987654)
  assert.equal(error.plugin_code, "IMA_UPSTREAM_UNKNOWN")
  assert.equal(error.retryable, false)
})

test("errorResponse：503 网络映射、code=0 兼容与消息脱敏一致", async () => {
  const res = errorResponse(503, "x-ima-cookie: IMA-TOKEN=test-response-cookie-secret; tail=hidden", {
    signIn: "kept",
    code: 0,
  })
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.equal(res.headers.get("x-magpie-error-code"), null)
  assert.equal(res.headers.get("x-magpie-plugin-code"), "IMA_UPSTREAM_NETWORK")
  const text = await res.text()
  assert.doesNotMatch(text, /test-response-cookie-secret|hidden/)
  const { error } = JSON.parse(text)
  assert.equal(error.message, "x-ima-cookie: <redacted>")
  assert.equal(error.code, null)
  assert.equal(error.upstream_code, 0)
  assert.equal(error.plugin_code, "IMA_UPSTREAM_NETWORK")
  assert.equal(error.retryable, true)
  assert.equal(error.plugin_code, res.headers.get("x-magpie-plugin-code"))
})

test("triage：429+600001 繁忙文案归 IMA_RATE_LIMITED 且可重试；无繁忙文案仍是登录失效", () => {
  assert.equal(pluginCodeFor(429, 600001, "chat", "服务繁忙，请稍后再试"), "IMA_RATE_LIMITED")
  const busy = errorPayload({ status: 429, code: 600001, message: "服务繁忙，请稍后再试" })
  assert.equal(busy.error.plugin_code, "IMA_RATE_LIMITED")
  assert.equal(busy.error.retryable, true)
  assert.equal(pluginCodeFor(429, 600001, "chat", "session invalid"), "IMA_AUTH_EXPIRED")
})

test("triage：errorPayload 空消息回落默认、布尔 code 不当数字", () => {
  const p = errorPayload({ status: 500, message: "", code: true })
  assert.equal(p.error.message, "ima 请求失败")
  assert.equal(p.error.code, null)
  assert.equal(p.error.upstream_code, null)
})

test("triage：redactError 遮住 recordOf JSON、查询串、裸 cookie 字段与 IMA-IUA", () => {
  const record = redactError(
    JSON.stringify({ refresh: "r3fr3shShort", access: "acc3ssShort", uid: "001ac58e23400756", q36: "abcdef1234567890" }),
  )
  for (const secret of ["r3fr3shShort", "acc3ssShort", "001ac58e23400756", "abcdef1234567890"]) {
    assert.ok(!record.includes(secret), `泄露了 ${secret}: ${record}`)
  }
  const query = redactError("refresh=r3fr3shShort&access=acc3ssShort")
  assert.doesNotMatch(query, /r3fr3shShort|acc3ssShort/)
  const cookieFields = redactError("IMA-UID=user-alpha; IMA-Q36=abcdef1234567890; IMA-GUID=g-123; IMA-IUA=abcdefghijklmnop")
  assert.doesNotMatch(cookieFields, /user-alpha|abcdef1234567890|g-123|abcdefghijklmnop/)
  assert.equal(redactError("IMA-IUA=abcdefghijklmnop"), "IMA-IUA=<redacted>")
})

test("triage：JSON 内 x-ima-cookie 脱敏后仍是合法 JSON", () => {
  const out = redactError(JSON.stringify({ "x-ima-cookie": "IMA-TOKEN=secret; IMA-UID=u", msg: "bad" }))
  const parsed = JSON.parse(out)
  assert.equal(parsed.msg, "bad")
  assert.doesNotMatch(out, /secret|IMA-UID/)
})
