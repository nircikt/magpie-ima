// src/account.mjs —— magpie 账号记录 ↔ 插件内部账号
//
// magpie 的账号记录只有 access/refresh/expires/accountId 这几个字段能放字符串，
// 而 ima 一次请求要 cookie 里的七八个字段，所以整份账号包成 JSON 放进 access。
// 读的时候三种来源都要认，因为用户可能来自不同版本的插件：
//   ① access 是 JSON（本插件写入的）
//   ② access 是裸 token（老插件 / 手写）
//   ③ key 是粘贴的 cookie 或 JSON（type: api 粘贴入口）
//
// 另外提供种子文件与北京时间工具。

import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync, renameSync, unlinkSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { CLIENT_TYPE, CLIENT_VERSION, TOKEN_TTL_SECONDS } from "./constants.mjs"
import { cookieField, defaultIua, numericLike, withCookieField } from "./http.mjs"
import { tokenDigest } from "./identity.mjs"

const num = (v) => {
  return numericLike(v) ?? 0
}

export const SEED_DIR = join(homedir(), ".cache", "magpie", "ima")
export const SEED_FILE = join(SEED_DIR, "login.json")

/** cookie 文本 → 账号。未知字段不丢，raw 整段留着。 */
export function accountFromCookie(raw, extra = {}) {
  const cookie = String(raw ?? "").trim()
  if (!cookie) return null
  const access = cookieField(cookie, "IMA-TOKEN")
  if (!access) return null
  return normalize({
    access,
    refresh: cookieField(cookie, "IMA-REFRESH-TOKEN"),
    uid: cookieField(cookie, "IMA-UID"),
    guid: cookieField(cookie, "IMA-GUID").replace(/^guid-/, ""),
    q36: cookieField(cookie, "IMA-Q36"),
    iua: cookieField(cookie, "IMA-IUA"),
    idType: cookieField(cookie, "UID-TYPE"),
    tokenType: cookieField(cookie, "TOKEN-TYPE"),
    clientType: cookieField(cookie, "CLIENT-TYPE") || CLIENT_TYPE,
    extensionVersion: cookieField(cookie, "WEB-VERSION") || CLIENT_VERSION,
    cookie,
    source: "cookie",
    ...extra,
  })
}

/** 把一段用户输入（cookie / x-ima-cookie 行 / JSON）解成账号。 */
export function accountFromPaste(text) {
  const s = String(text ?? "").trim()
  if (!s) return null

  // JSON：可能是完整账号、也可能是 {access, refresh, uid}
  if (s.startsWith("{")) {
    try {
      const j = JSON.parse(s)
      if (j && typeof j === "object") {
        if (j.cookie) {
          const fromCookie = accountFromCookie(j.cookie, { source: "paste-json" })
          if (fromCookie) return fromCookie
        }
        return normalize({ ...j, source: "paste-json" })
      }
    } catch {
      /* 不是 JSON，往下按 cookie 处理 */
    }
  }

  // 整行 header：x-ima-cookie: …
  const named = /^\s*x-ima-cookie\s*:\s*([\s\S]+)$/i.exec(s)
  const cookie = named ? named[1].trim() : s
  const fromCookie = accountFromCookie(cookie, { source: "paste" })
  if (fromCookie) return fromCookie

  // 只给了 token 本体
  if (/^[A-Za-z0-9_\-.]{20,}$/.test(s)) {
    return normalize({ access: s, source: "paste-token" })
  }
  return null
}

/** 任意来源 → 内部账号形状。缺 access 就返回 null。 */
export function normalize(raw) {
  if (!raw || typeof raw !== "object") return null
  // 兼容宿主账号记录：access 本身是一段 JSON（本插件写入的形状）。
  if (typeof raw.access === "string" && raw.access.trim().startsWith("{")) {
    try {
      const nested = JSON.parse(raw.access)
      if (nested && typeof nested === "object") {
        raw = { ...nested, ...raw, access: nested.access ?? nested.token ?? "" }
      }
    } catch {}
  }
  const access = String(raw.access ?? raw.token ?? "").trim()
  if (!access) return null

  // expires 单位不统一：宿主/本插件写毫秒 epoch，粘贴/老记录可能给秒 epoch
  // （1.76e9）或相对 TTL 秒（7200）。一律归一成毫秒 epoch，否则 7200 会被当
  // 1970 年，recordOf 写回后宿主立刻判过期、反复触发续期。
  let expires = num(raw.expires)
  if (expires > 0 && expires < 1e11) expires = expires > 1e9 ? expires * 1000 : Date.now() + expires * 1000
  if (!expires) {
    const t = num(raw.token_valid_time ?? raw.tokenValidTime)
    if (t > 1e12) expires = t
    else if (t > 1e9) expires = t * 1000
    else if (t > 0) expires = Date.now() + t * 1000
  }
  if (!expires) expires = Date.now() + TOKEN_TTL_SECONDS * 1000

  const uid = String(raw.uid ?? raw.user_id ?? raw.userId ?? "")
  const guid = String(raw.guid ?? "").replace(/^guid-/, "")
  return {
    access,
    refresh: String(raw.refresh ?? raw.refresh_token ?? raw.refreshToken ?? ""),
    expires,
    uid,
    guid,
    q36: String(raw.q36 ?? raw.Q36 ?? ""),
    iua: String(raw.iua ?? raw.IUA ?? ""),
    idType: String(raw.idType ?? raw.id_type ?? ""),
    tokenType: String(raw.tokenType ?? raw.token_type ?? ""),
    clientType: String(raw.clientType ?? raw.client_type ?? CLIENT_TYPE),
    extensionVersion: String(raw.extensionVersion ?? raw.extension_version ?? CLIENT_VERSION),
    cookie: String(raw.cookie ?? ""),
    nickname: String(raw.nickname ?? ""),
    source: String(raw.source ?? ""),
    // 无 uid 时不能用固定 "ima" 当宿主身份：优先 refresh，再退 access 指纹。
    accountId: String(raw.accountId ?? (uid || `ima:${tokenDigest(raw.refresh ?? raw.refresh_token ?? access)}`)),
  }
}

/** 账号 → magpie 账号记录。 */
export function recordOf(account) {
  return {
    type: "oauth",
    // auth.set 是整体替换；uid 是宿主账号身份/去重字段，续期写回不能抹掉。
    uid: String(account?.uid || ""),
    access: JSON.stringify({
      access: account.access,
      refresh: account.refresh,
      expires: account.expires,
      uid: account.uid,
      guid: account.guid,
      q36: account.q36,
      iua: account.iua,
      idType: account.idType,
      tokenType: account.tokenType,
      clientType: account.clientType,
      extensionVersion: account.extensionVersion,
      cookie: String(account.cookie ?? ""),
      nickname: account.nickname,
      source: account.source,
    }),
    refresh: String(account.refresh || ""),
    expires: num(account.expires) || Date.now() + TOKEN_TTL_SECONDS * 1000,
    ...(account.accountId ? { accountId: account.accountId } : {}),
    ...(account.nickname ? { name: account.nickname } : {}),
  }
}

/** magpie 账号记录 → 内部账号。三种历史形状都认。 */
export function accountOf(auth) {
  if (!auth) return null
  const access = typeof auth.access === "string" ? auth.access.trim() : ""
  if (access.startsWith("{")) {
    try {
      const j = JSON.parse(access)
      // 解析成功就以记录为准：哪怕是坏记录（没有 token）也返回 null，绝不把整段
      // JSON 当 bearer token 发上游 —— 那会被判 41/401，用户以为掉线。
      return normalize({ ...j, expires: j.expires ?? auth.expires, accountId: j.accountId ?? auth.accountId })
    } catch {
      /* 不是合法 JSON，才会落到下面的裸 token 分支 */
    }
  }
  if (access) {
    return normalize({ access, refresh: auth.refresh, expires: auth.expires, uid: auth.uid, accountId: auth.accountId })
  }
  // type: api 的粘贴记录
  const key = typeof auth.key === "string" ? auth.key.trim() : ""
  if (key) return accountFromPaste(key)
  return null
}

/** 令牌是否进入续期窗口。没有 expires 的记录按「该续」处理。 */
export function stale(account, now = Date.now(), skewMs = 10 * 60_000) {
  if (!account?.access) return true
  if (!account.refresh) return false
  const expires = num(account.expires)
  if (!expires) return true
  return expires <= now + skewMs
}

/** 续期后要把新值写回 cookie，否则下一个请求还用旧 token。 */
export function applyTokens(account, { access, refresh, expires }) {
  const next = {
    ...account,
    access: String(access || account.access),
    refresh: String(refresh || account.refresh),
    expires: num(expires) || account.expires,
  }
  if (next.cookie) {
    // 用函数式字段替换：字符串 replace 会把 `$&`/`$'` 当模式展开，且字段缺失时
    // 什么也不做（新票进不去旧 cookie），withCookieField 两件事都处理了。
    next.cookie = withCookieField(
      withCookieField(String(next.cookie ?? ""), "IMA-TOKEN", next.access),
      "IMA-REFRESH-TOKEN",
      next.refresh,
    )
  }
  return next
}

/**
 * 用同 UID 的 magpie 宿主登录态补齐/覆盖客户端指纹。
 *
 * 本机 profile 里的 token 可能早已过期，Q36/IUA 也可能与旧版本客户端不成对；
 * 宿主里已经能用 QR 登录态直接领签到，是同一账号时优先沿用它的设备指纹与原始
 * x-ima-cookie，只把 access/refresh/expires 换成刚导入并续期后的值。
 */
export function mergeFingerprint(account, donor) {
  if (!account || !donor || !account.access) return account
  if (!account.uid || !donor.uid || String(account.uid) !== String(donor.uid)) return account
  const next = { ...account }
  for (const k of ["guid", "q36", "iua", "idType", "tokenType", "clientType", "extensionVersion"]) {
    if (donor[k]) next[k] = donor[k]
  }
  if (donor.cookie) {
    next.cookie = applyTokens(
      { ...donor, cookie: donor.cookie },
      { access: next.access, refresh: next.refresh, expires: next.expires },
    ).cookie
  }
  return normalize(next)
}

export function saveSeed(account) {
  const tmp = `${SEED_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  try {
    mkdirSync(SEED_DIR, { recursive: true })
    // 先写同目录临时文件再原子替换，避免进程中断留下半截 JSON。
    writeFileSync(tmp, JSON.stringify({ ...account, savedAt: new Date().toISOString() }, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    })
    try {
      chmodSync(tmp, 0o600)
    } catch {}
    renameSync(tmp, SEED_FILE)
    return true
  } catch {
    try { unlinkSync(tmp) } catch {}
    return false
  }
}

export function readSeed() {
  if (!existsSync(SEED_FILE)) return null
  try {
    return normalize(JSON.parse(readFileSync(SEED_FILE, "utf8")))
  } catch {
    return null
  }
}

/** 北京时间当天 0 点的 UTC 毫秒。ima 的「每日」按北京时间算。 */
export function beijingDay(now = Date.now()) {
  return new Date(now + 8 * 3600_000).toISOString().slice(0, 10)
}

/** 北京时间今天 0 点的 epoch 毫秒。 */
export function beijingMidnight(now = Date.now()) {
  const d = new Date(now + 8 * 3600_000)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - 8 * 3600_000
}

export const _account = { num, defaultIua }
