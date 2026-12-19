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
  COPILOT_DENIED_CODE,
  HOST,
  IMA_APP_VERSION,
  IMA_CHROMIUM_VERSION,
  NOT_ALLOWED_CODE,
  SESSION_CODES,
} from "./constants.mjs"
import { arch, release } from "node:os"

const TIMEOUT = { short: 15_000, normal: 30_000, qa: 10 * 60_000 }

const truncate = (s, n = 240) => String(s ?? "").replace(/\s+/g, " ").slice(0, n)
const stripBom = (s) => String(s ?? "").replace(/^\uFEFF/, "")

/** 业务数字只认 number 和可解析的数字字符串；boolean/数组不能洗成 1/0。 */
export function numericLike(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value !== "string" || !value.trim()) return null
  const n = Number(value.trim())
  return Number.isFinite(n) ? n : null
}

/** ima 的 x-ima-bkn：djb2 变体，由 IMA-TOKEN 现算，不能缓存或抄。 */
export function bkn(token) {
  let h = 5381
  const t = String(token ?? "")
  for (let i = 0; i < t.length; i++) h += (h << 5) + t.charCodeAt(i)
  return String(h & 0x7fffffff)
}

/**
 * 账号没有自带 IUA 时的桌面 QUA。
 *
 * 老版本只拼了 PPVN/PL/COVC，和官方客户端真实 IUA 差很多；服务端做客户端
 * 身份校验时会把这套请求当匿名。这里按 2.7.0.5512 的真实形状补齐。
 */
export function defaultIua() {
  const override = String(process.env.MAGPIE_IMA_IUA || "").trim()
  if (override) return override
  const platform = process.platform === "darwin" ? "MAC" : "WIN"
  if (platform !== "WIN") {
    return `PR=IMA&PP=com.tencent.imawin&PPVN=${IMA_APP_VERSION}&PL=${platform}&COVC=${IMA_CHROMIUM_VERSION}&EV=`
  }
  const bn = IMA_APP_VERSION.split(".").pop() || "5512"
  const osVersion = release() || "10.0.22631"
  const sysarch = process.arch === "arm64" ? "ARM" : "Intel"
  const screen = String(process.env.MAGPIE_IMA_SCREEN || "1920*1080")
  // BT/CH 是 2.7.0.5512 的构建元数据；版本升级时随 PPVN 一起换。
  return `PR=IMA&PP=com.tencent.imawin&PPVN=${IMA_APP_VERSION}&PL=WIN&COVC=${IMA_CHROMIUM_VERSION}&RL=${screen}&MO=Windows NT&OS=${osVersion}&SYSARCH=${sysarch}&DN=&BC=release&BN=${bn}&BT=1797566723373&CH=bdea6e68f7&DC=1018&EV=`
}

/** 从一段 cookie 文本里取一个字段。 */
export function cookieField(cookie, name) {
  const m = new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*([^;]*)`, "i").exec(String(cookie ?? ""))
  return m ? m[1].trim() : ""
}

/** 把 cookie 文本里的某个字段替换成新值（没有就追加）。 */
export function withCookieField(cookie, name, value) {
  const c = String(cookie ?? "")
  const safe = String(value ?? "").replace(/[\r\n;]/g, "")
  const re = new RegExp(`(^|;)\\s*${name}\\s*=\\s*[^;]*`, "i")
  if (re.test(c)) return c.replace(re, (_match, prefix) => `${prefix} ${name}=${safe}`).replace(/^;\s*/, "")
  return c ? `${c.replace(/;\s*$/, "")}; ${name}=${safe}` : `${name}=${safe}`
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

export function headersFor(account, { sse = false, clientType, ua, accept } = {}) {
  const cookie = cookieFor(account)
  const token = String(account?.access || "")
  const h = {
    "x-ima-cookie": cookie,
    from_browser_ima: "1",
    "x-ima-bkn": bkn(token),
    "content-type": "application/json; charset=utf-8",
    accept: accept || (sse ? "text/event-stream" : "application/json"),
    "user-agent": ua || API_UA,
    origin: HOST,
    referer: HOST + "/",
  }
  // 桌面 CLIENT-TYPE 决定服务端给哪套目录；显式头与 cookie 内字段同口径。
  const ct = clientType || account?.clientType
  if (ct) h["x-ima-client-type"] = String(ct)
  return h
}

/** 去掉内层重复的 `ima:` 前缀（envelope 已带前缀，外层分支不再二次拼接）。 */
export function stripImaPrefix(s) {
  return String(s ?? "").replace(/^ima:\s*/i, "")
}

/** 600001 的瞬态「服务繁忙」形态：ImaError 与普通带码错误共用同一判据。 */
export function isBusy600001(code, message) {
  return Number(code) === 600001 && /繁忙|稍后|稍候|busy|rate|限流|频繁/i.test(String(message ?? ""))
}

export class ImaError extends Error {
  constructor(message, { code = 0, status = 0, kind = "" } = {}) {
    super(message)
    this.name = "ImaError"
    this.code = Number(code) || 0
    this.status = Number(status) || 0
    this.kind = kind
    // 600001 既可能是「会话被拒」也可能是「服务繁忙」：带繁忙/稍后文案时按瞬态
    // busy 处理（可重试），不应当登录失效去轮换 refresh / 标 expired。
    const busy600001 = isBusy600001(this.code, message)
    this.auth = (this.code === 41 || (this.code === 600001 && !busy600001)) || this.status === 401
    this.session = SESSION_CODES.has(this.code) || this.auth
    // HTTP 429 是网关/边缘限流，不一定是 ima 的业务码 3；两者都要走 429 分支。
    this.busy = this.code === BUSY_CODE || this.status === 429 || busy600001
    this.notAllowed = this.code === NOT_ALLOWED_CODE
    /** Copilot 算力/权益拒绝：终局账号态，不该被当成可重试 502 反复撞上游。 */
    this.copilotDenied = this.code === COPILOT_DENIED_CODE
    /** HTTP 403 且路由存在：服务端按客户端身份拒绝，重试没用。 */
    this.refused = this.status === 403
    /** 网络层没通（代理死了 / DNS / 超时）：重试可能好，和「登录失效」是两件事。 */
    this.network = kind === "network"
    /** 上游超时：不是用户取消，映射 504 并允许宿主重试。 */
    this.timeout = kind === "timeout"
    /** 值得再试一次的错误：网络、限流、上游 5xx。 */
    this.retryable = this.network || this.timeout || this.busy || this.status >= 500 || this.status === 429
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
  if (code === 600001 && isBusy600001(code, err.message ?? err.msg)) return false
  if (code === 41 || code === 600001) return true
  return Number(err.status) === 401
}

function envelope(text, status, url) {
  text = stripBom(text)
  let env = null
  try {
    env = JSON.parse(text)
  } catch {
    env = null
  }
  if (!env || typeof env !== "object") {
    throw new ImaError(`ima: ${shortUrl(url)} 返回的不是 JSON（${truncate(text, 160)}）`, { status, kind: "shape" })
  }
  // 业务端点必须显式给 code。缺字段时旧的 `?? 0` 会把「系统繁忙」这类
  // 无码错误当成成功，写端点（check_in / refresh）尤其危险。
  const hasCode = Object.prototype.hasOwnProperty.call(env, "code") || Object.prototype.hasOwnProperty.call(env, "Code")
  if (!hasCode || env.code == null && env.Code == null) {
    throw new ImaError(`ima: ${shortUrl(url)} 返回的业务信封没有 code（${truncate(text, 160)}）`, { status, kind: "shape" })
  }
  const code = numericLike(env.code ?? env.Code)
  if (code === null) {
    throw new ImaError(`ima: ${shortUrl(url)} 的业务码不是数字（${truncate(text, 160)}）`, { status, kind: "shape" })
  }
  if (code !== 0) {
    throw new ImaError(`ima: ${env.msg || env.Msg || `code ${code}`}（${code}）`, { code, status, kind: "biz" })
  }
  return env
}

const shortUrl = (u) => String(u ?? "").replace(HOST, "")

/** 上游 Retry-After 只取 1–60 秒，避免把异常头原样传给宿主。 */
function retryAfterOf(res) {
  const raw = res?.headers?.get?.("retry-after")
  if (!raw) return 0
  const sec = Number(raw)
  if (Number.isFinite(sec) && sec > 0) return Math.min(60, Math.max(1, Math.ceil(sec)))
  const at = Date.parse(raw)
  if (Number.isFinite(at)) return Math.min(60, Math.max(1, Math.ceil((at - Date.now()) / 1000)))
  return 0
}

const NET_HINTS = /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|UND_ERR|proxy|socket hang up|fetch failed/i

/**
 * 出站请求的唯一出口。
 *
 * fetch 在网络层失败时抛的是没有 code 的 TypeError，插件上层分不清「代理死了」
 * 和「令牌失效」；这里统一包成 kind: "network" 的 ImaError，并在消息里点明
 * 是网络/代理问题 —— 这样 magpie 只会把它当临时故障，不会把账号标成掉线。
 */
async function send(url, init, fetchImpl) {
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : fetch
  try {
    return await doFetch(url, init)
  } catch (e) {
    // 上游超时与用户取消必须分开：超时是可重试的 504，取消才是 499。
    // 把 TimeoutError 也标成 cancelled 会让用户被告知「你自己取消了」，
    // 宿主也不会重试一个真实的上游卡死。
    if (e?.name === "TimeoutError" || init?.signal?.reason?.name === "TimeoutError") {
      throw new ImaError(`ima: ${shortUrl(url)} 请求超时`, { kind: "timeout" })
    }
    // 用户/宿主取消：不是网络故障，更不能算登录失效（magpie 会忽略 cancelled）
    if (e?.name === "AbortError" || init?.signal?.aborted) {
      throw Object.assign(new ImaError(`ima: ${shortUrl(url)} 请求已取消`, { kind: "abort" }), { cancelled: true, name: "AbortError" })
    }
    const cause = e?.cause?.code || e?.cause?.message || e?.code || e?.name || ""
    const why = String(e?.message || cause || "fetch failed")
    const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY || ""
    const proxyHost = (() => {
      try {
        return proxy ? new URL(proxy).host : ""
      } catch {
        return ""
      }
    })()
    const hint = NET_HINTS.test(`${why} ${cause}`)
      ? `（网络不通，不是登录失效${cause ? `：${truncate(cause, 60)}` : ""}${proxyHost ? `；本机代理 ${truncate(proxyHost, 60)}` : ""}）`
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

// 响应体上限：代理回 10MB HTML 错误页时不能整块读进内存。SSE 直通分支不受影响。
const MAX_BODY_BYTES = 8 * 1024 * 1024

function readError(e, url) {
  if (e?.name === "TimeoutError") {
    return new ImaError(`ima: ${shortUrl(url)} 请求超时`, { kind: "timeout" })
  }
  if (e?.name === "AbortError") {
    return Object.assign(new ImaError(`ima: ${shortUrl(url)} 请求已取消`, { kind: "abort" }), {
      cancelled: true,
      name: "AbortError",
    })
  }
  return e
}

async function cappedText(res, url) {
  const declared = Number(res.headers.get("content-length") ?? 0)
  if (declared > MAX_BODY_BYTES) {
    throw new ImaError(`ima: ${shortUrl(url)} 响应体过大（${declared} 字节）`, { kind: "shape", status: res.status })
  }
  if (!res.body?.getReader) return await res.text()
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let out = ""
  let total = 0
  try {
    for (;;) {
      let next
      try {
        next = await reader.read()
      } catch (e) {
        throw readError(e, url)
      }
      const { value, done } = next
      if (done) break
      total += value.byteLength
      if (total > MAX_BODY_BYTES) {
        throw new ImaError(`ima: ${shortUrl(url)} 响应体过大（超过 ${MAX_BODY_BYTES} 字节）`, { kind: "shape", status: res.status })
      }
      out += dec.decode(value, { stream: true })
    }
  } finally {
    reader.cancel().catch(() => {})
  }
  return out + dec.decode()
}

export async function postJson(url, body, account, opts = {}) {
  ensureNotAborted(url, opts.signal)
  const res = await send(url, {
    method: "POST",
    headers: headersFor(account, { accept: opts.accept, ua: opts.ua }),
    body: JSON.stringify(body ?? {}),
    signal: signalFor(opts.timeout ?? TIMEOUT.normal, opts.signal),
  }, opts.fetchImpl)
  const text = stripBom(await cappedText(res, url))
  if (!res.ok) {
    let code = res.status
    let msg = ""
    try {
      const j = JSON.parse(text)
      code = numericLike(j?.code ?? j?.Code) ?? res.status
      msg = String(j?.msg ?? j?.Msg ?? j?.error?.message ?? j?.message ?? "")
    } catch {
      msg = truncate(text)
    }
    throw Object.assign(new ImaError(`ima: HTTP ${res.status} ${msg || truncate(text)}`.trim(), {
      code,
      status: res.status,
      kind: "http",
    }), { retryAfter: retryAfterOf(res) })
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
  // code 0 但没有正文不是「成功空回答」：这通常是上游过滤/形状漂移。
  // 直接抛，让 handleChat 给出真实错误，而不是 200 + 空 finish。
  if (!answer && !thinking) {
    throw new ImaError("ima: 问答接口返回成功但没有正文", { status, kind: "shape" })
  }
  const lines = []
  if (thinking) lines.push(`event: THINKING\ndata: ${JSON.stringify({ Message: thinking })}\n\n`)
  if (answer) lines.push(`event: MESSAGE\ndata: ${JSON.stringify({ Text: answer })}\n\n`)
  lines.push(`event: COMPLETED\ndata: ${JSON.stringify({ Code: 0 })}\n\n`)
  return new Response(lines.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  })
}

/**
 * 读取 SSE 首块，做一次有界形状判定：
 * - 首块其实是 JSON 业务信封：按 JSON 路径抛真实错误或归一成 SSE；
 * - 首事件已经是 COMPLETED/ERROR 等错误终帧：在返回 200 前抛 ImaError；
 * - 正常 SSE：把首块拼回流里，后续字节保持流式。
 */
async function peekSSE(res, url) {
  const reader = res.body?.getReader()
  if (!reader) throw new ImaError("ima: 问答接口没有响应体", { status: res.status, kind: "shape" })
  let first
  try {
    first = await reader.read()
  } catch (e) {
    throw readError(e, url)
  }
  if (first.done) throw new ImaError("ima: 问答接口返回了空响应", { status: res.status, kind: "shape" })
  const dec = new TextDecoder()
  let head = dec.decode(first.value, { stream: true })
  const clean = stripBom(head)
  if (clean.trimStart().startsWith("{")) {
    let text = clean
    let total = first.value.byteLength
    for (;;) {
      let next
      try {
        next = await reader.read()
      } catch (e) {
        throw readError(e, url)
      }
      const { value, done } = next
      if (done) break
      total += value.byteLength
      if (total > MAX_BODY_BYTES) {
        reader.cancel().catch(() => {})
        throw new ImaError("ima: 问答接口 JSON 信封过大", { status: res.status, kind: "shape" })
      }
      text += dec.decode(value, { stream: true })
    }
    text += dec.decode()
    return envelopeToSSE(text, res.status, url)
  }

  const event = /(?:^|[\r\n])event:\s*([^\r\n]+)/.exec(clean)?.[1]?.trim() ?? ""
  const raw = [...clean.matchAll(/(?:^|[\r\n])data:\s*([^\r\n]*)/g)].map((m) => m[1])
  if (["COMPLETED", "ERROR", "FAILED", "INNER_EXCEPTION"].includes(event)) {
    let body = null
    try {
      body = JSON.parse(raw.join("\n"))
    } catch {}
    if (event !== "COMPLETED") {
      reader.cancel().catch(() => {})
      throw new ImaError(`ima 返回了 ${event} 事件`, { code: numericLike(body?.Code ?? body?.code) ?? 0, kind: "shape" })
    }
    const code = numericLike(body?.Code ?? body?.code) ?? 0
    if (code !== 0) {
      reader.cancel().catch(() => {})
      throw new ImaError(String(body?.Msg ?? body?.msg ?? `ima 返回 code ${code}`), { code, kind: "biz" })
    }
    if (event === "COMPLETED") {
      reader.cancel().catch(() => {})
      throw new ImaError("ima: 问答接口在首帧就结束，没有正文", { status: res.status, kind: "shape" })
    }
  }

  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(first.value)
        ;(async () => {
          try {
            for (;;) {
              const { value, done } = await reader.read()
              if (done) break
              controller.enqueue(value)
            }
            controller.close()
          } catch (e) {
            controller.error(e)
          }
        })()
      },
      cancel(reason) {
        reader.cancel(reason).catch(() => {})
      },
    }),
    { status: res.status, headers: res.headers },
  )
}

/** 一个 SSE POST。返回未读的 Response，事件由 chat.mjs 读。 */
export async function postSSE(url, body, account, opts = {}) {
  ensureNotAborted(url, opts.signal)
  // 总超时只管「连接 + 首包」：SSE 一旦开始流式，body 空闲交给 chat.mjs 的 idleMs
  // 看门狗。若让 AbortSignal.timeout 一直武装到 body 读完，超过 qa 的长回答会在流
  // 中途被 abort，裸 AbortError 还会被上层误判成「用户取消」（499）。
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(new DOMException("ima: 请求超时", "TimeoutError")), opts.timeout ?? TIMEOUT.qa)
  const signal = opts.signal
    ? (typeof AbortSignal.any === "function" ? AbortSignal.any([opts.signal, ctl.signal]) : ctl.signal)
    : ctl.signal
  try {
    const res = await send(url, {
      method: "POST",
      headers: headersFor(account, { sse: true, ua: opts.ua }),
      body: JSON.stringify(body ?? {}),
      signal,
    }, opts.fetchImpl)
    if (!res.ok) {
      const text = stripBom(await cappedText(res, url))
      let code = res.status
      let detail = truncate(text)
      try {
        const body = JSON.parse(text)
        code = numericLike(body?.code ?? body?.Code) ?? code
        detail = String(body?.msg ?? body?.Msg ?? body?.error?.message ?? body?.message ?? detail)
      } catch {}
      throw Object.assign(new ImaError(`ima: HTTP ${res.status} ${detail}`.trim(), { code, status: res.status, kind: "http" }), {
        retryAfter: retryAfterOf(res),
      })
    }
    // 关键：200 也可能 body 是 JSON 业务信封（同栈其它端点已实测 code 41）。
    // 按 content-type 分流：明确的 SSE 直接透传（绝不 peek/clone，否则会把流式
    // 问答阻塞到流结束）；非 SSE 才读 body，首字符是 { 就过 envelope() 归一。
    const contentType = String(res.headers.get("content-type") ?? "").toLowerCase()
    if (contentType.includes("text/event-stream")) {
      const peeked = await peekSSE(res, url)
      clearTimeout(timer) // 首包已到：撤掉总超时，长回答不再被中途掐断
      return peeked
    }
    const text = stripBom(await cappedText(res, url))
    if (/^\s*\{/.test(text)) return envelopeToSSE(text, res.status, url)
    // content-type 可能是 application/json / text-plain / 空；正文有 SSE 帧时
    // 按形状兜底，避免把真实回答误判成「非 SSE 内容」。
    if (/^(?:event|data|id|retry):/m.test(text) || text.trim() === "[DONE]") {
      return new Response(text, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      })
    }
    // 非 SSE、非 JSON：代理错误页 / 空 body / 纯文本。以前原样包回，读流看不到
    // 任何 data: 行，最后被 finish 成「成功的空回答」。这里必须在入口报错。
    throw new ImaError(
      text.trim()
        ? `ima: 问答接口返回了非 SSE 内容（${truncate(text, 160)}）`
        : "ima: 问答接口返回了空响应",
      { status: res.status, kind: "shape" },
    )
  } finally {
    clearTimeout(timer)
  }
}

export const _http = { TIMEOUT, truncate, shortUrl, envelope, send, isAuthFailure, numericLike, stripBom }
