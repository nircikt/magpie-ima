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
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join, delimiter } from "node:path"
import { CLIENT_TYPE, CLIENT_VERSION } from "./constants.mjs"
import { normalize, readSeed, SEED_FILE } from "./account.mjs"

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
  const q36 = (() => {
    const groups = prefs?.sync?.transport_data_per_account
    if (!groups || typeof groups !== "object") return ""
    for (const v of Object.values(groups)) {
      if (v && typeof v === "object" && v["sync.cache_guid"]) return String(v["sync.cache_guid"])
    }
    return ""
  })()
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
