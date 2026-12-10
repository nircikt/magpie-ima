// src/http.mjs —— 所有 ima 请求从这里走
//
// ima 的接口形状：HTTPS + 私有 JSON 信封，**失败也是 HTTP 200**，
// 业务码在 body 的 code/msg 里。所以这一层负责三件事：
//   ① 把账号拼成 x-ima-cookie 与 x-ima-bkn；
//   ② 统一解信封、造 ImaError（带 auth/session 判据）；
//   ③ 给每个出站请求显式带上 ima 认的 User-Agent。
//
// ⚠ 这一层接触明文 token。任何错误消息都不允许把它带出去。

import {
  API_UA,
  AUTH_CODES,
  BUSY_CODE,
  CLIENT_TYPE,
  CLIENT_VERSION,
  HOST,
  NOT_ALLOWED_CODE,
  SESSION_CODES,
} from "./constants.mjs"

const TIMEOUT = { short: 15_000, normal: 30_000, qa: 10 * 60_000 }

const truncate = (s, n = 240) => String(s ?? "").replace(/\s+/g, " ").slice(0, n)

/** ima 的 x-ima-bkn：djb2 变体，由 IMA-TOKEN 现算，不能缓存或抄。 */
export function bkn(token) {
  let h = 5381
  const t = String(token ?? "")
  for (let i = 0; i < t.length; i++) h += (h << 5) + t.charCodeAt(i)
  return String(h & 0x7fffffff)
}

/** 账号没有自带 IUA 时的最小 QUA。缺了它整套请求会被当成匿名。 */
export function defaultIua() {
  const platform = process.platform === "darwin" ? "MAC" : "WIN"
  return `PR=IMA&PP=com.tencent.imawin&PPVN=${process.env.MAGPIE_IMA_APP_VERSION || "2.6.15.5280"}&PL=${platform}&COVC=150.0.7871.5469&EV=`
}

/** 从一段 cookie 文本里取一个字段。 */
export function cookieField(cookie, name) {
  const m = new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*([^;]*)`, "i").exec(String(cookie ?? ""))
  return m ? m[1].trim() : ""
}

/** 把 cookie 文本里的某个字段替换成新值（没有就追加）。 */
export function withCookieField(cookie, name, value) {
  const c = String(cookie ?? "")
  const re = new RegExp(`(^|;)\\s*${name}\\s*=\\s*[^;]*`, "i")
  if (re.test(c)) return c.replace(re, `$1 ${name}=${value}`).replace(/^;\s*/, "")
  return c ? `${c.replace(/;\s*$/, "")}; ${name}=${value}` : `${name}=${value}`
}

/**
 * 账号 → 请求头里的 x-ima-cookie。
 *
 * 优先用登录时拿到的**原始 cookie**：粘贴来的 cookie 里可能带插件不认识的
 * 字段，重建会把它们丢掉。只有没有原始 cookie 时（例如只给了字段）才现拼。
 * 每次都用当前 access/refresh 覆盖两个 token 字段。
 */
export function cookieFor(account) {
  const raw = String(account?.cookie ?? "")
  const access = String(account?.access ?? "")
  const refresh = String(account?.refresh ?? "")
  if (raw) {
    let c = raw
    if (access) c = withCookieField(c, "IMA-TOKEN", access)
    if (refresh) c = withCookieField(c, "IMA-REFRESH-TOKEN", refresh)
    return c
  }
  const fields = {
    PLATFORM: "H5",
    "CLIENT-TYPE": String(account?.clientType || CLIENT_TYPE),
    "WEB-VERSION": String(account?.extensionVersion || CLIENT_VERSION),
    "IMA-GUID": String(account?.guid ? `guid-${account.guid}` : ""),
    "IMA-Q36": String(account?.q36 || account?.guid || ""),
    "IMA-IUA": String(account?.iua || defaultIua()),
    "IMA-UID": String(account?.uid || ""),
    "IMA-TOKEN": access,
    "IMA-REFRESH-TOKEN": refresh,
    "UID-TYPE": String(account?.idType || ""),
    "TOKEN-TYPE": String(account?.tokenType || ""),
  }
  // ima 对空字段比缺字段更敏感：空的不出现
  return Object.entries(fields)
    .filter(([, v]) => v !== "")
    .map(([k, v]) => `${k}=${v}`)
    .join("; ")
}

export function headersFor(account, { sse = false, clientType, ua } = {}) {
  const cookie = cookieFor(account)
  const token = String(account?.access || "")
  const h = {
    "x-ima-cookie": cookie,
    from_browser_ima: "1",
    "x-ima-bkn": bkn(token),
    "content-type": "application/json; charset=utf-8",
    accept: sse ? "text/event-stream" : "application/json",
    "user-agent": ua || API_UA,
    origin: HOST,
    referer: HOST + "/",
  }
  if (clientType) h["x-ima-client-type"] = String(clientType)
  return h
}

export class ImaError extends Error {
  constructor(message, { code = 0, status = 0, kind = "" } = {}) {
    super(message)
    this.name = "ImaError"
    this.code = Number(code) || 0
    this.status = Number(status) || 0
    this.kind = kind
    this.auth = AUTH_CODES.has(this.code) || this.status === 401
    this.session = SESSION_CODES.has(this.code) || this.auth
    this.busy = this.code === BUSY_CODE
    this.notAllowed = this.code === NOT_ALLOWED_CODE
    /** HTTP 403 且路由存在：服务端按客户端身份拒绝，重试没用。 */
    this.refused = this.status === 403
    /** 网络层没通（代理死了 / DNS / 超时）：重试可能好，和「登录失效」是两件事。 */
    this.network = kind === "network"
    /** 值得再试一次的错误：网络、限流、上游 5xx。 */
    this.retryable = this.network || this.busy || this.status >= 500
  }
}

/**
 * 这个错到底是不是「登录态失效」。
 *
 * 只有服务端明确说令牌不行（业务码 41 / 600001、HTTP 401）才算。
 * 代理没起来、DNS 挂了、上游 5xx 都不算 —— 把它们当登录失效，
 * magpie 就会把好账号标成「已退出登录」（2026-12-08 实测事故：
 * 宿主把 settings.json 的 proxy 注入所有插件进程，代理一死 ima 就掉线）。
 */
export function isAuthFailure(err) {
  if (!err) return false
  if (err.cancelled || err.kind === "abort") return false
  if (err instanceof ImaError) return err.auth
  if (err.network) return false
  const code = Number(err.code)
  if (code === 41 || code === 600001) return true
  return Number(err.status) === 401
}

function envelope(text, status, url) {
  let env = null
  try {
    env = JSON.parse(text)
  } catch {
    env = null
  }
  if (!env || typeof env !== "object") {
    throw new ImaError(`ima: ${shortUrl(url)} 返回的不是 JSON（${truncate(text, 160)}）`, { status, kind: "shape" })
  }
  const code = Number(env.code ?? env.Code ?? 0)
  if (code !== 0) {
    throw new ImaError(`ima: ${env.msg || env.Msg || `code ${code}`}（${code}）`, { code, status, kind: "biz" })
  }
  return env
}

const shortUrl = (u) => String(u ?? "").replace(HOST, "")

const NET_HINTS = /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|UND_ERR|proxy|socket hang up|fetch failed/i

/**
 * 出站请求的唯一出口。
 *
 * fetch 在网络层失败时抛的是没有 code 的 TypeError，插件上层分不清「代理死了」
 * 和「令牌失效」；这里统一包成 kind: "network" 的 ImaError，并在消息里点明
 * 是网络/代理问题 —— 这样 magpie 只会把它当临时故障，不会把账号标成掉线。
 */
async function send(url, init) {
  try {
    return await fetch(url, init)
  } catch (e) {
    // 用户/宿主取消：不是网络故障，更不能算登录失效（magpie 会忽略 cancelled）
    if (e?.name === "AbortError" || e?.name === "TimeoutError" || init?.signal?.aborted) {
      const why = e?.name === "TimeoutError" ? "请求超时" : "请求已取消"
      throw Object.assign(new ImaError(`ima: ${shortUrl(url)} ${why}`, { kind: "abort" }), { cancelled: true, name: "AbortError" })
    }
    const cause = e?.cause?.code || e?.cause?.message || e?.code || e?.name || ""
    const why = String(e?.message || cause || "fetch failed")
    const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY || ""
    const hint = NET_HINTS.test(`${why} ${cause}`)
      ? `（网络不通，不是登录失效${cause ? `：${truncate(cause, 60)}` : ""}${proxy ? `；本机代理 ${truncate(proxy, 60)}` : ""}）`
      : ""
    throw new ImaError(`ima: ${shortUrl(url)} 连不上${hint}：${truncate(why, 120)}`, { kind: "network" })
  }
}

/**
 * 一个 JSON POST。
 *
 * @param {string} url
 * @param {object} body
 * @param {object} account
 * @param {{timeout?: number, accept?: string, ua?: string}} [opts]
 */
/** 宿主 signal + 自身超时合并；宿主已经 abort 时立刻失败，不发上游。 */
function signalFor(timeoutMs, signal) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  if (signal.aborted) return signal
  return typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : timeout
}

/** 已取消就不发上游：省一次无意义往返，也避免把取消误报成网络故障。 */
function ensureNotAborted(url, signal) {
  if (!signal?.aborted) return
  throw Object.assign(new ImaError(`ima: ${shortUrl(url)} 请求已取消`, { kind: "abort" }), {
    cancelled: true,
    name: "AbortError",
  })
}

export async function postJson(url, body, account, opts = {}) {
  ensureNotAborted(url, opts.signal)
  const res = await send(url, {
    method: "POST",
    headers: headersFor(account, { accept: opts.accept, ua: opts.ua }),
    body: JSON.stringify(body ?? {}),
    signal: signalFor(opts.timeout ?? TIMEOUT.normal, opts.signal),
  })
  const text = await res.text()
  if (!res.ok) {
    let code = res.status
    let msg = ""
    try {
      const j = JSON.parse(text)
      code = Number(j?.code ?? j?.Code ?? 0) || res.status
      msg = String(j?.msg ?? j?.Msg ?? "")
    } catch {
      msg = truncate(text)
    }
    throw new ImaError(`ima: HTTP ${res.status} ${msg || truncate(text)}`.trim(), {
      code,
      status: res.status,
      kind: "http",
    })
  }
  return envelope(text, res.status, url)
}

/**
 * 把一个 HTTP 200 的 JSON 业务信封归一成 SSE 流。
 *
 * ima 的 QA 端点在真机上可能回 `200 + {"code":41,"msg":…}`（不是 text/event-stream），
 * 见 tests/mock-ima.mjs 的注释。若把这种响应当 SSE 直接交给 chat.mjs，空流会被
 * finish 成「成功但没内容」——技能 §4/A1 的头号灾难。这里复用 envelope() 解业务码，
 * 非 0 直接抛 ImaError（保留 auth/busy/session 语义），0 才包成一条 MESSAGE 事件。
 */
function envelopeToSSE(text, status, url) {
  const env = envelope(text, status, url) // code 非 0 → 抛 ImaError
  const answer = String(env?.answer ?? env?.text ?? env?.content ?? env?.data?.answer ?? env?.data?.text ?? env?.data?.content ?? "")
  const thinking = String(env?.thinking ?? env?.reasoning ?? env?.data?.thinking ?? env?.data?.reasoning ?? "")
  const lines = []
  if (thinking) lines.push(`event: THINKING\ndata: ${JSON.stringify({ Message: thinking })}\n\n`)
  if (answer) lines.push(`event: MESSAGE\ndata: ${JSON.stringify({ Text: answer })}\n\n`)
  lines.push(`event: COMPLETED\ndata: ${JSON.stringify({ Code: 0 })}\n\n`)
  return new Response(lines.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  })
}

/** 一个 SSE POST。返回未读的 Response，事件由 chat.mjs 读。 */
export async function postSSE(url, body, account, opts = {}) {
  ensureNotAborted(url, opts.signal)
  const res = await send(url, {
    method: "POST",
    headers: headersFor(account, { sse: true, ua: opts.ua }),
    body: JSON.stringify(body ?? {}),
    signal: signalFor(opts.timeout ?? TIMEOUT.qa, opts.signal),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => "")
    let code = res.status
    try {
      code = Number(JSON.parse(text)?.code ?? 0) || code
    } catch {}
    throw new ImaError(`ima: HTTP ${res.status} ${truncate(text)}`.trim(), { code, status: res.status, kind: "http" })
  }
  // 关键：200 也可能 body 是 JSON 业务信封（同栈其它端点已实测 code 41）。
  // 按 content-type 分流：明确的 SSE 直接透传（绝不 peek/clone，否则会把流式
  // 问答阻塞到流结束）；非 SSE 才读 body，首字符是 { 就过 envelope() 归一。
  const contentType = String(res.headers.get("content-type") ?? "").toLowerCase()
  if (contentType.includes("text/event-stream")) return res
  const text = await res.text().catch(() => "")
  if (/^\s*\{/.test(text)) return envelopeToSSE(text, res.status, url)
  // 空 body 或纯文本：包回一个可见的 Response，让 chat.mjs 的 finish 有据可依
  return new Response(text, {
    status: res.status,
    headers: { "content-type": contentType || "text/plain; charset=utf-8" },
  })
}

export const _http = { TIMEOUT, truncate, shortUrl, envelope, send, isAuthFailure }
