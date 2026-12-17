import { createHash } from "node:crypto"

const clean = (value) => String(value ?? "").trim()

/** 不把 access/refresh 原文写进进程内 Map 键。 */
export function tokenDigest(value) {
  const token = clean(value)
  if (!token) return "anon"
  return createHash("sha256").update(token).digest("hex").slice(0, 24)
}

/** 账号身份：uid 可读；没有 uid 时用 token 指纹，避免空 uid 串号。 */
export function accountIdentity(account) {
  const uid = clean(account?.uid)
  if (uid) return `uid:${uid.slice(0, 80)}`
  const secret = clean(account?.access) || clean(account?.refresh)
  return secret ? `tok:${tokenDigest(secret)}` : "anon"
}

/** 缓存键带当前 access 指纹：同一账号换了一张坏票时不能复用旧结果。 */
export function accountCacheKey(account) {
  return `${accountIdentity(account)}|${tokenDigest(account?.access)}`
}
