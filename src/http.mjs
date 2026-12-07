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
  }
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

/**
 * 一个 JSON POST。
 *
 * @param {string} url
 * @param {object} body
 * @param {object} account
 * @param {{timeout?: number, accept?: string, ua?: string}} [opts]
 */
export async function postJson(url, body, account, opts = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: headersFor(account, { accept: opts.accept, ua: opts.ua }),
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(opts.timeout ?? TIMEOUT.normal),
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

/** 一个 SSE POST。返回未读的 Response，事件由 chat.mjs 读。 */
export async function postSSE(url, body, account, opts = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: headersFor(account, { sse: true, ua: opts.ua }),
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(opts.timeout ?? TIMEOUT.qa),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => "")
    let code = res.status
    try {
      code = Number(JSON.parse(text)?.code ?? 0) || code
    } catch {}
    throw new ImaError(`ima: HTTP ${res.status} ${truncate(text)}`.trim(), { code, status: res.status, kind: "http" })
  }
  return res
}

export const _http = { TIMEOUT, truncate, shortUrl, envelope }
