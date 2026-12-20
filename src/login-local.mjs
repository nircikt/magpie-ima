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
import { CLIENT_TYPE, CLIENT_VERSION, PROVIDER } from "./constants.mjs"
import { accountOf, normalize, readSeed, SEED_FILE } from "./account.mjs"

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

/** 文件系统类错误里，哪些值得原样重试（权限/占用/句柄耗尽）。 */
const errnoRetryable = (e) => {
  const code = String(e?.code || "")
  return ["EACCES", "EPERM", "EBUSY", "EMFILE", "ENFILE", "EAGAIN", "ETIMEDOUT"].includes(code)
}

const issue = (code, stage, sourceType, retryable, nextStep) => ({ code, stage, sourceType, retryable, nextStep })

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

// 可注入的运行时缝隙：生产指向真实 DPAPI；测试只 mock 解密/平台，不碰真实凭据。
const runtime = {
  platform: () => process.platform,
  decrypt: (base64) => dpapiDecrypt(base64),
}

/**
 * 读一个 profile 并给出分类；任何异常都收敛成 issue，不抛出。
 * issue 里只放固定文案，绝不带 token / refresh_token / 解密明文。
 */
function inspectPreferences(prefsPath) {
  const type = "profile"
  let text
  try {
    text = readFileSync(prefsPath, "utf8")
  } catch (e) {
    return {
      account: null,
      issues: [
        issue("PROFILE_UNREADABLE", "read", type, errnoRetryable(e), "无法读取 Preferences；请检查文件权限，或退出 ima 客户端后重试"),
      ],
    }
  }

  let prefs
  try {
    prefs = JSON.parse(text)
  } catch {
    return {
      account: null,
      issues: [
        issue("PREFERENCES_INVALID", "parse", type, false, "Preferences 不是有效 JSON；请确认路径指向 ima.copilot 的 Preferences 文件，或重新登录客户端生成"),
      ],
    }
  }
  if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) {
    return {
      account: null,
      issues: [issue("PREFERENCES_INVALID", "parse", type, false, "Preferences 不是有效 JSON 对象；请确认路径指向 ima.copilot 的 Preferences 文件")],
    }
  }

  const wx = prefs?.tencent?.wxlogin
  if (!wx?.account_secret_encrypted) {
    return {
      account: null,
      issues: [issue("PROFILE_NOT_LOGGED_IN", "read", type, false, "客户端 profile 里没有登录凭证；请在 ima.copilot 客户端登录后重试")],
    }
  }

  let meta = {}
  try {
    const parsed = JSON.parse(wx.account_meta || "{}")
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed
  } catch {
    meta = {}
  }

  let platform = ""
  try {
    platform = String(runtime.platform())
  } catch {
    platform = ""
  }
  if (platform !== "win32") {
    return {
      account: null,
      issues: [issue("DPAPI_UNSUPPORTED", "decrypt", type, false, "当前平台不支持 Windows DPAPI 解密；请改用种子文件或扫码登录")],
    }
  }

  let plain
  try {
    plain = runtime.decrypt(String(wx.account_secret_encrypted))
  } catch {
    return {
      account: null,
      issues: [
        issue("DPAPI_FAILED", "decrypt", type, false, "DPAPI 解密失败（凭证可能属于其他 Windows 用户或已损坏）；请以当前用户重新登录 ima 客户端，或改用种子文件/扫码登录"),
      ],
    }
  }

  let secret
  try {
    secret = JSON.parse(String(plain ?? ""))
  } catch {
    return {
      account: null,
      issues: [issue("SECRET_MALFORMED", "parse", type, false, "解密后的客户端凭证不是有效登录态 JSON；请重新登录 ima 客户端")],
    }
  }
  if (!secret || typeof secret !== "object" || Array.isArray(secret)) {
    return {
      account: null,
      issues: [issue("SECRET_MALFORMED", "parse", type, false, "解密后的客户端凭证不是有效登录态 JSON；请重新登录 ima 客户端")],
    }
  }

  const q36 = nativeQimei36(prefsPath, meta.user_id)
  const account = normalize({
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
  if (!account) {
    return {
      account: null,
      issues: [issue("TOKEN_MISSING", "validate", type, false, "登录态中缺少 token；请重新登录 ima 客户端或重新导出种子文件")],
    }
  }
  return { account, issues: [] }
}

/** Preferences → 内部账号（保持旧契约：未登录/不可读返回 null；DPAPI/密文异常抛出）。 */
export function accountFromPreferences(prefsPath) {
  const { account, issues } = inspectPreferences(prefsPath)
  if (account) return account
  const code = issues[0]?.code
  if (code === "DPAPI_UNSUPPORTED") throw new Error("ima 的客户端凭证解密只在 Windows 有；请改用种子文件或粘贴登录态")
  if (code === "DPAPI_FAILED") throw new Error("DPAPI 解密失败")
  if (code === "SECRET_MALFORMED") throw new Error("客户端凭证格式无效")
  return null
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

/** 种子文件 → 分类；不抛，不把文件内容放进 issue。 */
function inspectSeedFile(file) {
  const type = "seed"
  let text
  try {
    text = readFileSync(file, "utf8")
  } catch (e) {
    return {
      account: null,
      issues: [issue("SEED_INVALID", "read", type, errnoRetryable(e), "种子文件不可读；请检查文件权限，或重新导出登录态 JSON")],
    }
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    return {
      account: null,
      issues: [issue("SEED_INVALID", "parse", type, false, "种子文件不是有效 JSON 登录态；请重新导出或删除该文件")],
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      account: null,
      issues: [issue("SEED_INVALID", "parse", type, false, "种子文件不是有效 JSON 登录态；请重新导出或删除该文件")],
    }
  }
  const state = normalize(raw)
  if (!state) {
    return {
      account: null,
      issues: [issue("TOKEN_MISSING", "validate", type, false, "种子文件缺少 token；请重新登录并导出登录态 JSON")],
    }
  }
  return { account: { ...state, source: state.source || "seed:" + file }, issues: [] }
}

/** 选中账号后的非阻断性检查：过期 / 缺 refresh / 缺 Q36。 */
function accountIssues(account, sourceType) {
  const out = []
  if (!account?.access) {
    out.push(issue("TOKEN_MISSING", "validate", sourceType, false, "登录态中缺少 token；请重新登录或重新导出登录态 JSON"))
    return out
  }
  if (Number(account.expires || 0) <= Date.now()) {
    out.push(issue("TOKEN_EXPIRED", "validate", sourceType, false, "登录态 token 已过期；有 refresh_token 时会自动续期，否则请重新登录"))
    if (!account.refresh) {
      out.push(issue("REFRESH_MISSING", "validate", sourceType, false, "token 已过期且没有 refresh_token；请重新登录 ima 客户端或扫码登录"))
    }
  }
  if (!account.q36) {
    out.push(issue("FINGERPRINT_Q36_MISSING", "validate", sourceType, false, "登录态缺少 IMA-Q36 设备指纹；请打开新版 ima 客户端同步后重试，或重新扫码登录"))
  }
  return out
}

/**
 * 只读检查本机登录态并分类失败原因；永不抛出，不输出 token 内容。
 *
 * - ok：是否找到了可用账号（选中账号可能仍带 TOKEN_EXPIRED 等诊断项）
 * - errors：按 profile 优先、种子其次的探测顺序累积的分类问题（含被跳过的候选）
 * - warnings：探测器自身的非预期异常（已收敛，不影响返回）
 */
export function inspectLocalLogin() {
  const errors = []
  const warnings = []
  try {
    const prefsList = []
    for (const dir of profileDirs()) {
      try {
        const prefs = preferencesIn(dir)
        if (prefs) prefsList.push(prefs)
      } catch (e) {
        errors.push(
          issue("PROFILE_UNREADABLE", "discover", "profile", errnoRetryable(e), "无法定位 Preferences；请检查 profile 目录权限，或退出 ima 客户端后重试"),
        )
      }
    }

    const seedFiles = []
    for (const file of seedPaths()) {
      try {
        if (file && existsSync(file)) seedFiles.push(file)
      } catch (e) {
        errors.push(issue("SEED_INVALID", "discover", "seed", errnoRetryable(e), "种子文件路径不可访问；请检查路径与权限"))
      }
    }

    if (!prefsList.length && !seedFiles.length) {
      errors.push(
        issue(
          "IMA_LOCAL_NO_CANDIDATES",
          "discover",
          "local",
          false,
          "没有可读的 ima 客户端 profile 或种子文件；请登录 ima.copilot 客户端，或把导出的登录态 JSON 放到 ~/.cache/magpie/ima/login.json，或设置 MAGPIE_IMA_LOGIN_FILE",
        ),
      )
      return { ok: false, account: null, source: null, errors, warnings }
    }

    // 客户端 profile 优先：用户以为导入的是客户端当前账号，旧种子可能早已是别人。
    for (const prefs of prefsList) {
      let res
      try {
        res = inspectPreferences(prefs)
      } catch {
        res = {
          account: null,
          issues: [issue("PROFILE_UNREADABLE", "read", "profile", false, "读取 Preferences 时出现未预期错误；请检查文件权限，或退出 ima 客户端后重试")],
        }
      }
      if (res.account) {
        errors.push(...accountIssues(res.account, "profile"))
        return { ok: true, account: res.account, source: res.account.source || "client:" + prefs, errors, warnings }
      }
      errors.push(...res.issues)
    }

    for (const file of seedFiles) {
      let res
      try {
        res = inspectSeedFile(file)
      } catch {
        res = {
          account: null,
          issues: [issue("SEED_INVALID", "read", "seed", false, "读取种子文件时出现未预期错误；请检查文件权限，或重新导出登录态 JSON")],
        }
      }
      if (res.account) {
        errors.push(...accountIssues(res.account, "seed"))
        return { ok: true, account: res.account, source: res.account.source || "seed:" + file, errors, warnings }
      }
      errors.push(...res.issues)
    }

    if (!errors.length) {
      errors.push(
        issue("IMA_LOCAL_NO_CANDIDATES", "discover", "local", false, "没有可读的 ima 客户端 profile 或种子文件；请登录 ima.copilot 客户端，或设置种子文件"),
      )
    }
    return { ok: false, account: null, source: null, errors, warnings }
  } catch (e) {
    warnings.push("inspectLocalLogin 内部异常已收敛：" + String(e?.code || e?.name || "Error"))
    if (!errors.length) {
      errors.push(issue("IMA_LOCAL_NO_CANDIDATES", "discover", "local", true, "本机登录态探测异常；请稍后重试，或改用扫码登录/粘贴登录态"))
    }
    return { ok: false, account: null, source: null, errors, warnings }
  }
}

/**
 * 找一个能用的本机登录态：ima 客户端 profile → 种子文件（profile 优先，旧种子可能是别人的账号）。
 * @returns {object|null} 内部账号
 */
export function importLocalLogin() {
  try {
    return inspectLocalLogin().account || null
  } catch {
    return null
  }
}

/** 同 UID 的 magpie 宿主登录态；只读，用于复用已经验证可用的设备指纹。 */
export function hostAccountFor(uid) {
  try {
    const file = join(process.env.USERPROFILE || homedir(), ".config", "magpie", "plugin-auth.json")
    const store = readJson(file)
    if (!store || typeof store !== "object") return null
    // 宿主可能把同一 provider 的多个账号存成 `ima` / `ima#<uid>` / `ima#<hash>`，
    // 只读 `.ima` 会把已验证的同 UID 票漏掉，遍历全部 ima 族键再按 uid 匹配。
    const candidates = []
    for (const [key, raw] of Object.entries(store)) {
      if (key !== PROVIDER && !key.startsWith(`${PROVIDER}#`)) continue
      const account = accountOf(raw)
      if (!account?.access) continue
      if (uid && String(account.uid || "") !== String(uid)) continue
      candidates.push(account)
    }
    if (!candidates.length) return null
    const now = Date.now()
    // 优先返回未过期的票；全过期时退回第一条，由调用方的 stale() 判断要不要续期。
    const fresh = candidates.find((a) => Number(a.expires || 0) > now)
    return fresh || candidates[0]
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

export const _loginLocal = { readJson, profileDirs, preferencesIn, readdirSync, runtime }
