// src/errors.mjs —— 稳定错误码、错误分类与敏感信息脱敏
//
// 宿主要靠稳定的 plugin_code 做退避/换号/停止重试；数字业务码与 HTTP 状态
// 仍要保留给旧调用方。这里只放纯函数，不依赖网络或插件状态。

const CODE_NAMES = [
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

/**
 * 稳定错误码表。既可当数组遍历，也可按名字取值或调用 has()。
 * 冻结后导出，避免运行时被补丁或误写改掉映射。
 */
const table = [...CODE_NAMES]
for (const name of CODE_NAMES) {
  Object.defineProperty(table, name, { value: name, enumerable: false })
}
Object.defineProperty(table, "has", {
  value: (code) => table.includes(code),
  enumerable: false,
})
export const PLUGIN_CODES = Object.freeze(table)

const CHECKIN_STAGES = new Set(["checkin", "claim", "claimdaily", "dailycheckin", "dailyclaim"])
const REFRESH_STAGES = new Set(["refresh", "tokenrefresh", "authrefresh", "refreshauth", "refreshtoken", "authrefreshtoken"])

const normalizeStage = (stage) => String(stage ?? "").trim().toLowerCase().replace(/[\s._-]+/g, "")

/**
 * 按 HTTP 状态与上游业务码归类。业务码优先于 HTTP 状态：例如 402 携带
 * 300104 时仍然是 Copilot 拒绝，而不是笼统的余额错误。
 */
export function pluginCodeFor(status, code, stage, message) {
  const httpStatus = Number(status) || 0
  const upstream = Number(code) || 0
  const normalizedStage = normalizeStage(stage)

  // 600001 既可能是会话被拒，也可能是瞬态服务繁忙。带繁忙/稍后/限流文案时按
  // 限流归类（可重试、不轮换登录），与 src/http.mjs 的 isBusy600001 同判据。
  if (upstream === 600001) {
    if (/繁忙|稍后|稍候|busy|rate|限流|频繁/i.test(String(message ?? ""))) {
      return PLUGIN_CODES.IMA_RATE_LIMITED
    }
    return PLUGIN_CODES.IMA_AUTH_EXPIRED
  }
  if (upstream === 41) return PLUGIN_CODES.IMA_AUTH_EXPIRED
  if (upstream === 3 || upstream === 429 || httpStatus === 429) return PLUGIN_CODES.IMA_RATE_LIMITED
  if (upstream === 300104) return PLUGIN_CODES.IMA_COPILOT_DENIED
  // 响应侧内容审核（实测 COMPLETED 里的业务码）：3001 SecurityError、3002 RedHeader、
  // 3003 HitBlacklist。正文被清空并替换成固定文案，重试与换模型都不会改变结果。
  if (upstream === 3001 || upstream === 3002 || upstream === 3003) return PLUGIN_CODES.IMA_UPSTREAM_MODERATION
  if (upstream === 1002) return PLUGIN_CODES.IMA_CHECKIN_ALREADY
  if (upstream === 1005) return PLUGIN_CODES.IMA_CHECKIN_AMBIGUOUS
  if (upstream === 1411) return PLUGIN_CODES.IMA_MODEL_NOT_ALLOWED

  if (
    (httpStatus === 403 || upstream === 403) &&
    CHECKIN_STAGES.has(normalizedStage)
  ) {
    return PLUGIN_CODES.IMA_CHECKIN_FINGERPRINT_REFUSED
  }

  if (httpStatus === 408 || httpStatus === 504) return PLUGIN_CODES.IMA_UPSTREAM_TIMEOUT
  if (httpStatus === 0 || httpStatus === 502 || httpStatus === 503) {
    if (REFRESH_STAGES.has(normalizedStage)) return PLUGIN_CODES.IMA_REFRESH_NETWORK
    return PLUGIN_CODES.IMA_UPSTREAM_NETWORK
  }
  if (httpStatus === 401) return PLUGIN_CODES.IMA_AUTH_MISSING
  if (httpStatus === 402) return PLUGIN_CODES.IMA_COPILOT_ZERO_BALANCE
  if (httpStatus === 404) return PLUGIN_CODES.IMA_MODEL_NOT_FOUND
  if (httpStatus === 499) return PLUGIN_CODES.IMA_CANCELLED
  if (httpStatus === 400) return PLUGIN_CODES.IMA_BAD_REQUEST
  return PLUGIN_CODES.IMA_UPSTREAM_UNKNOWN
}

const MASK = "<redacted>"

function textOf(value) {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "object") {
    try {
      if (typeof value.message === "string") return value.message
    } catch {}
    try {
      const json = JSON.stringify(value)
      if (typeof json === "string") return json
    } catch {}
    try {
      return String(value)
    } catch {
      return "[object Object]"
    }
  }
  try {
    return String(value)
  } catch {
    return ""
  }
}

// 敏感键：头/cookie 字段、OAuth 字段与常见密钥赋值。长键放前面，避免被短键抢先。
const SENSITIVE_KEYS = [
  "x-ima-cookie",
  "x-ima-bkn",
  "x-ima-iua",
  "x-ima-q36",
  "x-ima-guid",
  "x-ima-uid",
  "ima-(?:refresh-token|token|uid|q36|guid|iua|bkn|cookie)",
  "id[_-]?token",
  "auth[_-]?token",
  "session[_-]?token",
  "csrf[_-]?token",
  "(?:proxy-)?authorization",
  "x-api-key",
  "api[_-]?key",
  "client[_-]?secret",
  "passw(?:or)?d",
  "passwd",
  "secret",
  "token",
  "cookie",
  "q36",
  "uid",
  "guid",
  "refresh[_-]?token",
  "access[_-]?token",
  "refresh",
  "access",
].join("|")

// cookie 头的值会一直延伸到行尾，单独整段替换，避免只脱敏了第一个字段。
const COOKIE_HEADER_RE = /(["']?)(?<![A-Za-z0-9_-])(x-ima-cookie|set-cookie|cookie)\1\s*[:=]\s*("[^"]*"|'[^']*'|[^\r\n]+)/gi
// Authorization/Digest 可能含多个逗号字段；整段头值替换，别只抹掉第一个 token。
const AUTHORIZATION_HEADER_RE = /(["']?)(?<![A-Za-z0-9_-])((?:proxy-)?authorization)\1\s*[:=]\s*("[^"]*"|'[^']*'|[^\r\n]+)/gi

const KEY_VALUE_RE = new RegExp(
  `(["']?)(?<![A-Za-z0-9_-])(${SENSITIVE_KEYS})(?![A-Za-z0-9_-])(["']?)(\\s*[:=]\\s*)(?:(?:Bearer|Basic|Token|ApiKey|Digest)\\s+)?((?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s,;}\\]&)]+))`,
  "gi",
)

const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+(?!(?:authentication|authorization|auth|credentials?|token|scheme|error|failed|required)\b)[A-Za-z0-9._~+/=-]{6,}/gi
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g
const URL_USERINFO_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^@\s/]+@/gi
const LONG_HEX_RE = /(?<![A-Za-z0-9])[A-Fa-f0-9]{24,}(?![A-Za-z0-9])/g
const LONG_BASE64_RE = /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{24,}={0,2}(?![A-Za-z0-9+/=])/g
const LONG_BASE64URL_RE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,}={0,2}(?![A-Za-z0-9_-])/g

/**
 * 把错误转成可安全记录/返回的单行文本。
 *
 * 先脱敏、后截断：截断不能把秘密留在另一段里。对 Error/对象只取 message，
 * 不把 stack 或整个请求对象展开出去。
 */
export function redactError(value, max = 240) {
  let text = textOf(value)

  // 嵌套在错误消息里的 JSON 常带 \" 转义；还原后再按普通引号匹配。
  text = text.replace(/\\+(["'])/g, "$1")

  text = text.replace(COOKIE_HEADER_RE, (_match, quote, key, rawValue) => {
    const valueQuote = rawValue.startsWith('"') ? '"' : rawValue.startsWith("'") ? "'" : ""
    return `${quote}${key}${quote}: ${valueQuote}${MASK}${valueQuote}`
  })
  text = text.replace(AUTHORIZATION_HEADER_RE, (_match, quote, key, rawValue) => {
    const valueQuote = rawValue.startsWith('"') ? '"' : rawValue.startsWith("'") ? "'" : ""
    return `${quote}${key}${quote}: ${valueQuote}${MASK}${valueQuote}`
  })
  text = text.replace(KEY_VALUE_RE, (_match, q1, key, q2, sep, rawValue) => {
    const quote = rawValue.startsWith('"') ? '"' : rawValue.startsWith("'") ? "'" : ""
    return `${q1}${key}${q2}${sep}${quote}${MASK}${quote}`
  })
  text = text.replace(AUTH_SCHEME_RE, (_match, scheme) => `${scheme} ${MASK}`)
  text = text.replace(JWT_RE, MASK)
  text = text.replace(URL_USERINFO_RE, (_match, scheme) => `${scheme}${MASK}@`)
  text = text.replace(LONG_HEX_RE, MASK)
  text = text.replace(LONG_BASE64_RE, MASK)
  // base64url 才用 -/_；只在同时含数字与 URL-safe 字符时替换，避免误伤长横线标识。
  // base64url 才用 -/_：只要长串里至少出现两类字符（数字 / 字母 / URL-safe）就当密钥
  // 遮住；纯字母数字的串已在长 base64 规则里处理，全横线/全单类标识仍放过。
  text = text.replace(LONG_BASE64URL_RE, (match) => {
    const core = match.replace(/=+$/, "")
    const classes = (/[0-9]/.test(core) ? 1 : 0) + (/[A-Za-z]/.test(core) ? 1 : 0) + (/[_-]/.test(core) ? 1 : 0)
    return classes >= 2 ? MASK : match
  })

  text = text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()

  const n = Number(max)
  const limit = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 240
  return limit === 0 ? "" : text.slice(0, limit)
}

function numberOrNull(value) {
  if (value === undefined || value === "" || value === true || value === false || value === null) return null
  try {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  } catch {
    return null
  }
}

/**
 * 统一的错误体。数字 code/upstream_code 保持旧语义：code 只放非零码，
 * upstream_code 保留原始有限数字（含 0/未知码）。message 必须先脱敏。
 */
export function errorPayload({ status, message, code, pluginCode, stage, retryable } = {}) {
  const httpStatus = Number(status) || 0
  const upstreamCode = numberOrNull(code)
  const numericCode = upstreamCode !== null && upstreamCode !== 0 ? upstreamCode : null
  const explicit = typeof pluginCode === "string" && PLUGIN_CODES.has(pluginCode) ? pluginCode : ""
  const stableCode = explicit || pluginCodeFor(httpStatus, upstreamCode ?? 0, stage, message)
  const inferredRetryable =
    httpStatus === 429 || httpStatus === 502 || httpStatus === 503 || httpStatus === 504
  return {
    error: {
      message: redactError(message || "ima 请求失败"),
      type: "api_error",
      code: numericCode,
      plugin_code: stableCode,
      upstream_code: upstreamCode,
      retryable: typeof retryable === "boolean" ? retryable : inferredRetryable,
      ...(stage ? { stage: String(stage).slice(0, 40) } : {}),
    },
  }
}
