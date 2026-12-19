// src/login-local.mjs —— 从本机 ima.copilot 客户端导入登录态
//
// ima 桌面客户端把账号凭证写进 profile 的 Preferences：
//   tencent.wxlogin.account_secret_encrypted  ← DPAPI(CryptProtectData) 的 base64
//   tencent.wxlogin.account_meta              ← user_id / id_type / token_type / guid
// 解出来的 JSON 是 { token, refresh_token, token_valid_time, ... }。
//
// 同一份凭证也能用明文种子文件给（~/.cache/magpie/ima/login.json 或
// MACPIE_IMA_LOGIN_FILE / IMA_COPILOT_LOGIN_FILE 指向的文件），
// 这样 macOS、多 profile、容器里都能用同一条路。
//
// ⚠ 这里会碰到 token 明文：不打印、不写日志、不进错误消息。

import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, delimiter } from "node:path"
import { CLIENT_TYPE, CLIENT_VERSION } from "./constants.mjs"
import { accountOf, normalize, readSeed, SEED_FILE } from "./account.mjs"

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

/**
 * DPAPI 解密（当前用户）。base64 → 明文 JSON 字符串。
 * 只在 Windows 有；别处用种子文件。
 */
export function dpapiDecrypt(base64) {
  if (process.platform !== "win32") throw new Error("ima 的客户端凭证解密只在 Windows 有；请改用种子文件或粘贴登录态")
  const script = [
    "Add-Type -AssemblyName System.Security",
    "$b=[Convert]::FromBase64String($env:IMA_SECRET_B64)",
    "$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser')",
    "[Convert]::ToBase64String($p)",
  ].join("; ")
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
    env: { ...process.env, IMA_SECRET_B64: base64 },
  })
  const line = String(out ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .pop()
  if (!line) throw new Error("DPAPI 解密没有输出")
  return Buffer.from(line, "base64").toString("utf8")
}

/** 同目录 Secure Preferences 里客户端扩展的版本号，用于 WEB-VERSION 字段。 */
function extensionVersionOf(prefsPath) {
  try {
    const secure = readJson(join(prefsPath, "..", "Secure Preferences"))
    const settings = secure?.extensions?.settings
    if (!settings) return ""
    for (const [id, v] of Object.entries(settings)) {
      const name = String(v?.manifest?.name ?? "")
      if (id === "ebbbfiigemhmjadjbckcodajdmnceamb" || /copilot/i.test(name)) {
        const ver = String(v?.manifest?.version ?? "")
        if (ver) return ver
      }
    }
  } catch {
    /* 读不到就用默认 */
  }
  return ""
}

/**
 * 从本机 profile 的 Sync Data / 扩展 IndexedDB 里读 IMA-Q36。
 *
 * 它不是 Preferences 里的 sync.cache_guid：旧实现拿 GUID 当 Q36，服务端
 * 会把请求当成另一台设备。Q36 在 LevelDB 日志里和当前 UID 相邻，优先取
 * UID 附近那一个 36 位十六进制串。
 */
function nativeQimei36(prefsPath, uid) {
  const profile = join(prefsPath, "..")
  const dirs = [
    join(profile, "Sync Data", "LevelDB"),
    join(profile, "IndexedDB", "chrome-extension_cninonkgpcmdognjppglnkelbkhlhhee_0.indexeddb.leveldb"),
  ]
  const files = []
  for (const dir of dirs) {
    try {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isFile()) continue
        const p = join(dir, ent.name)
        try {
          const st = statSync(p)
          if (st.size > 0 && st.size < 32 * 1024 * 1024) files.push({ p, mtime: st.mtimeMs })
        } catch {}
      }
    } catch {}
  }
  files.sort((a, b) => b.mtime - a.mtime)
  const want = String(uid || "")
  for (const { p } of files) {
    let buf
    try {
      buf = readFileSync(p).toString("latin1")
    } catch {
      continue
    }
    if (want) {
      let at = buf.indexOf(want)
      while (at >= 0) {
        const near = buf.slice(Math.max(0, at - 320), at + 320)
        const m = near.match(/[0-9a-f]{36}/i)
        if (m && !/^0+$/.test(m[0])) return m[0]
        at = buf.indexOf(want, at + want.length)
      }
    }
    const tagged = buf.match(/(?:IMA-Q36|Q36|qimei36)[^0-9a-f]{0,16}([0-9a-f]{36})/i)
    if (tagged) return tagged[1]
  }
  return ""
}

/** Preferences → 内部账号。 */
export function accountFromPreferences(prefsPath) {
  const prefs = readJson(prefsPath)
  const wx = prefs?.tencent?.wxlogin
  if (!wx?.account_secret_encrypted) return null
  const meta = (() => {
    try {
      return JSON.parse(wx.account_meta || "{}")
    } catch {
      return {}
    }
  })()
  const secret = JSON.parse(dpapiDecrypt(String(wx.account_secret_encrypted)))
  const q36 = nativeQimei36(prefsPath, meta.user_id)
  return normalize({
    ...secret,
    uid: meta.user_id,
    idType: meta.id_type,
    tokenType: meta.token_type,
    guid: meta?.user_info?.open_info?.guid,
    q36,
    nickname: meta?.user_info?.open_info?.nickname || "",
    clientType: CLIENT_TYPE,
    extensionVersion: extensionVersionOf(prefsPath) || CLIENT_VERSION,
    source: "client:" + prefsPath,
  })
}

function profileDirs() {
  const out = []
  const env = process.env.IMA_COPILOT_PROFILE_DIRS || process.env.MAGPIE_IMA_PROFILE_DIRS
  if (env) out.push(...env.split(delimiter).map((s) => s.trim()).filter(Boolean))
  const local = process.env.LOCALAPPDATA
  if (local) {
    out.push(join(local, "ima.copilot", "User Data"))
    out.push(join(local, "ima.copilot", "User Data", "Default"))
    out.push(join(local, "ima", "User Data"))
  }
  out.push(join(homedir(), "Library", "Application Support", "ima.copilot"))
  out.push(join(homedir(), ".config", "ima.copilot"))
  return [...new Set(out)]
}

function preferencesIn(dir) {
  for (const p of [join(dir, "Default", "Preferences"), join(dir, "Preferences")]) {
    if (existsSync(p)) return p
  }
  return ""
}

export function seedPaths() {
  const out = []
  for (const key of ["MAGPIE_IMA_LOGIN_FILE", "IMA_COPILOT_LOGIN_FILE"]) {
    const v = process.env[key]
    if (v) out.push(v)
  }
  out.push(SEED_FILE, join(homedir(), ".config", "magpie", "ima", "login.json"))
  return [...new Set(out)]
}

/**
 * 找一个能用的本机登录态：ima 客户端 profile → 种子文件（profile 优先，旧种子可能是别人的账号）。
 * @returns {object|null} 内部账号
 */
export function importLocalLogin() {
  // 客户端 profile 优先：用户以为导入的是客户端当前账号，旧种子可能早已是别人。
  for (const dir of profileDirs()) {
    const prefs = preferencesIn(dir)
    if (!prefs) continue
    try {
      const state = accountFromPreferences(prefs)
      if (state) return state
    } catch {
      /* 这个 profile 没登录或解不开，试下一个 */
    }
  }
  for (const file of seedPaths()) {
    if (!file || !existsSync(file)) continue
    const state = normalize(readJson(file))
    if (state) return { ...state, source: state.source || "seed:" + file }
  }
  return null
}

/** 同 UID 的 magpie 宿主登录态；只读，用于复用已经验证可用的设备指纹。 */
export function hostAccountFor(uid) {
  try {
    const file = join(process.env.USERPROFILE || homedir(), ".config", "magpie", "plugin-auth.json")
    const account = accountOf(readJson(file)?.ima)
    if (!account?.access) return null
    if (uid && String(account.uid || "") !== String(uid)) return null
    return account
  } catch {
    return null
  }
}

/** 本机导入失败时给出可执行的分类，不打印 token/cookie。 */
export function localImportIssue(account, error = null) {
  if (!account) {
    return error
      ? "读取本机 profile 失败（凭证损坏、DPAPI 解不开或文件不可读）"
      : "profile 未登录，或没有可读的客户端凭证/种子文件"
  }
  if (error) {
    if (error.auth) {
      if (!account.refresh) return "token 已过期且没有 refresh_token，请重新登录官方客户端或扫码"
      return "token 已过期且 refresh 续期失败（refresh_token 可能已被轮换或失效）"
    }
    if (error.refused) return "Q36/IUA 客户端指纹与登录态不匹配，请重新扫码或粘贴官方请求的完整 x-ima-cookie"
    if (error.network || error.timeout) return "导入校验时网络不通（不是登录态已失效）"
  }
  if (!account.q36) return "客户端指纹缺少 IMA-Q36，服务端会当成另一台设备"
  if (!account.iua) return "客户端指纹缺少 IMA-IUA，签到可能被 403 拒绝"
  return ""
}

/** 诊断用：本机能看到的候选路径（不读凭据内容）。 */
export function localCandidates() {
  return {
    seedFiles: seedPaths().map((f) => ({ path: f, exists: existsSync(f) })),
    profiles: profileDirs().map((d) => ({ dir: d, preferences: preferencesIn(d) || null })),
    seed: readSeed() ? "readable" : "none",
    platform: process.platform,
  }
}

export const _loginLocal = { readJson, profileDirs, preferencesIn, readdirSync }
