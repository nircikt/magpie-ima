// tests/login-local.test.mjs —— 本机登录态检查：分类、回退、不泄露 token
//
// 只用临时 home / 临时 profile 目录和注入的 DPAPI 假解密，不碰真实凭据、不连网。

import assert from "node:assert/strict"
import { test, after, beforeEach } from "node:test"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname, delimiter } from "node:path"

// homedir()/SEED_FILE 在导入模块时固化，必须先改环境再 import。
const home = mkdtempSync(join(tmpdir(), "magpie-ima-local-"))
process.env.USERPROFILE = home
process.env.HOME = home
process.env.LOCALAPPDATA = join(home, "AppData", "Local")
delete process.env.IMA_COPILOT_PROFILE_DIRS
delete process.env.MAGPIE_IMA_PROFILE_DIRS
delete process.env.MAGPIE_IMA_LOGIN_FILE
delete process.env.IMA_COPILOT_LOGIN_FILE

const { inspectLocalLogin, importLocalLogin, _loginLocal } = await import("../src/login-local.mjs")
const runtimeDefaults = { ..._loginLocal.runtime }

beforeEach(() => {
  delete process.env.IMA_COPILOT_PROFILE_DIRS
  delete process.env.MAGPIE_IMA_PROFILE_DIRS
  delete process.env.MAGPIE_IMA_LOGIN_FILE
  delete process.env.IMA_COPILOT_LOGIN_FILE
  _loginLocal.runtime.platform = runtimeDefaults.platform
  _loginLocal.runtime.decrypt = runtimeDefaults.decrypt
})

after(() => {
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {}
})

const codesOf = (r) => r.errors.map((e) => e.code)
const assertIssueShape = (e) => {
  assert.ok(e && typeof e === "object")
  for (const k of ["code", "stage", "sourceType", "retryable", "nextStep"]) assert.ok(k in e, `issue 缺字段 ${k}`)
  assert.equal(typeof e.nextStep, "string")
}

function writePrefs(dir, value) {
  const prefs = join(dir, "Default", "Preferences")
  mkdirSync(dirname(prefs), { recursive: true })
  writeFileSync(prefs, typeof value === "string" ? value : JSON.stringify(value), "utf8")
  return prefs
}

const loggedInPrefs = (meta = { user_id: "u-good", id_type: "1", token_type: "14" }) => ({
  tencent: {
    wxlogin: {
      account_secret_encrypted: "MOCK-CIPHERTEXT",
      account_meta: JSON.stringify(meta),
    },
  },
})

test("inspectLocalLogin：没有任何候选来源时返回 IMA_LOCAL_NO_CANDIDATES，不抛出", () => {
  process.env.IMA_COPILOT_PROFILE_DIRS = join(home, "profiles-none")
  const r = inspectLocalLogin()
  assert.equal(r.ok, false)
  assert.equal(r.account, null)
  assert.equal(r.source, null)
  assert.ok(Array.isArray(r.warnings))
  assert.ok(codesOf(r).includes("IMA_LOCAL_NO_CANDIDATES"))
  for (const e of r.errors) assertIssueShape(e)
  const noCandidates = r.errors.find((e) => e.code === "IMA_LOCAL_NO_CANDIDATES")
  assert.equal(noCandidates.sourceType, "local")
  assert.equal(noCandidates.retryable, false)
  assert.equal(importLocalLogin(), null)
})

test("inspectLocalLogin：无可用 profile 时回退种子文件，importLocalLogin 行为兼容", () => {
  process.env.IMA_COPILOT_PROFILE_DIRS = join(home, "profiles-empty")
  const seedFile = join(home, "seed-good.json")
  writeFileSync(
    seedFile,
    JSON.stringify({
      access: "tok-seed-CANARY-111111",
      refresh: "ref-seed-CANARY-222222",
      expires: Date.now() + 3600_000,
      uid: "u-seed",
      q36: "q36-seed-value",
      iua: "iua-seed-value",
    }),
    "utf8",
  )
  process.env.MAGPIE_IMA_LOGIN_FILE = seedFile

  const r = inspectLocalLogin()
  assert.equal(r.ok, true)
  assert.equal(r.account.uid, "u-seed")
  assert.equal(r.account.access, "tok-seed-CANARY-111111")
  assert.equal(r.source, "seed:" + seedFile)
  assert.deepEqual(r.errors, [])
  assert.deepEqual(r.warnings, [])

  const imported = importLocalLogin()
  assert.equal(imported.uid, "u-seed")
  assert.equal(imported.access, "tok-seed-CANARY-111111")
})

test("inspectLocalLogin：第一个 profile 不可读时记录 PROFILE_UNREADABLE，并继续用下一个好 profile", () => {
  const badDir = join(home, "profiles-bad")
  mkdirSync(join(badDir, "Default", "Preferences"), { recursive: true }) // 目录冒充文件 → readFileSync 失败
  const goodDir = join(home, "profiles-good")
  const goodPrefs = writePrefs(goodDir, loggedInPrefs({ user_id: "u-good", id_type: "1", token_type: "14", user_info: { open_info: { guid: "g-good", nickname: "Good" } } }))

  // 给好 profile 造一份 LevelDB 日志，让 nativeQimei36 能取到 36 位 Q36。
  const q36 = "0123456789abcdef0123456789abcdef0123"
  const levelDir = join(goodDir, "Default", "Sync Data", "LevelDB")
  mkdirSync(levelDir, { recursive: true })
  writeFileSync(join(levelDir, "000003.log"), Buffer.from(`noise u-good ${q36} tail`, "latin1"))

  process.env.IMA_COPILOT_PROFILE_DIRS = badDir + delimiter + goodDir
  _loginLocal.runtime.platform = () => "win32"
  _loginLocal.runtime.decrypt = (b64) => {
    assert.equal(b64, "MOCK-CIPHERTEXT")
    return JSON.stringify({
      token: "du" + "mmy-access-value",
      refresh_token: "du" + "mmy-refresh-value",
      token_valid_time: Date.now() + 3600_000,
    })
  }

  const r = inspectLocalLogin()
  assert.equal(r.ok, true)
  assert.equal(r.account.uid, "u-good")
  assert.equal(r.account.nickname, "Good")
  assert.equal(r.account.q36, q36)
  assert.equal(r.source, "client:" + goodPrefs)
  assert.deepEqual(codesOf(r), ["PROFILE_UNREADABLE"])
  assert.equal(r.errors[0].sourceType, "profile")
  assert.equal(r.errors[0].stage, "read")
  assert.deepEqual(r.warnings, [])
})

test("inspectLocalLogin：诊断输出不泄露 token/refresh_token，过期/缺 refresh/缺 Q36 能分类", () => {
  const dir = join(home, "profiles-leak")
  writePrefs(dir, loggedInPrefs({ user_id: "u-leak", id_type: "1", token_type: "14" }))
  process.env.IMA_COPILOT_PROFILE_DIRS = dir
  _loginLocal.runtime.platform = () => "win32"
  const ACCESS = "tok-LEAK-CANARY-9f3a7c"
  const REFRESH = ""
  _loginLocal.runtime.decrypt = () =>
    JSON.stringify({
      token: ACCESS,
      refresh_token: REFRESH,
      token_valid_time: Date.now() - 60_000,
    })

  const r = inspectLocalLogin()
  assert.equal(r.ok, true)
  assert.equal(r.account.access, ACCESS)
  const codes = codesOf(r)
  for (const c of ["TOKEN_EXPIRED", "REFRESH_MISSING", "FINGERPRINT_Q36_MISSING"]) assert.ok(codes.includes(c), `缺少分类 ${c}: ${codes}`)
  for (const e of r.errors) assertIssueShape(e)

  const diagnosticText = JSON.stringify({ errors: r.errors, warnings: r.warnings, source: r.source })
  assert.ok(!diagnosticText.includes(ACCESS), "errors/warnings/source 不能带 access token")
  assert.ok(!diagnosticText.includes("LEAK-CANARY"), "错误对象里不能出现任何 token 片段")
  for (const e of r.errors) assert.ok(!JSON.stringify(e).includes("LEAK-CANARY"))

  // importLocalLogin 仍返回账号（过期账号交给上层 refresh），与旧行为一致。
  assert.equal(importLocalLogin().access, ACCESS)
})

test("inspectLocalLogin：DPAPI_UNSUPPORTED / DPAPI_FAILED / SECRET_MALFORMED / TOKEN_MISSING 分类", () => {
  const dir = join(home, "profiles-dpapi")
  writePrefs(dir, loggedInPrefs())
  process.env.IMA_COPILOT_PROFILE_DIRS = dir

  _loginLocal.runtime.platform = () => "linux"
  _loginLocal.runtime.decrypt = () => {
    throw new Error("非 Windows 不应该调用解密")
  }
  let r = inspectLocalLogin()
  assert.equal(r.ok, false)
  assert.ok(codesOf(r).includes("DPAPI_UNSUPPORTED"))
  assert.equal(r.account, null)

  _loginLocal.runtime.platform = () => "win32"
  _loginLocal.runtime.decrypt = () => {
    throw new Error("bad key tok-DPAPI-LEAK-CANARY")
  }
  r = inspectLocalLogin()
  assert.equal(r.ok, false)
  assert.ok(codesOf(r).includes("DPAPI_FAILED"))
  assert.ok(!JSON.stringify(r.errors).includes("DPAPI-LEAK-CANARY"), "解密异常原文不能进分类")

  _loginLocal.runtime.decrypt = () => "not-json tok-SECRET-LEAK-CANARY"
  r = inspectLocalLogin()
  assert.ok(codesOf(r).includes("SECRET_MALFORMED"))
  assert.ok(!JSON.stringify(r.errors).includes("SECRET-LEAK-CANARY"))

  _loginLocal.runtime.decrypt = () => JSON.stringify({ refresh_token: "ref-only" })
  r = inspectLocalLogin()
  assert.ok(codesOf(r).includes("TOKEN_MISSING"))
  assert.equal(r.account, null)
})

test("inspectLocalLogin：PREFERENCES_INVALID / PROFILE_NOT_LOGGED_IN / SEED_INVALID 分类", () => {
  const badPrefsDir = join(home, "profiles-invalid-json")
  writePrefs(badPrefsDir, "{not-json")
  process.env.IMA_COPILOT_PROFILE_DIRS = badPrefsDir
  let r = inspectLocalLogin()
  assert.equal(r.ok, false)
  assert.ok(codesOf(r).includes("PREFERENCES_INVALID"))

  const loggedOutDir = join(home, "profiles-logged-out")
  writePrefs(loggedOutDir, { tencent: { wxlogin: {} } })
  process.env.IMA_COPILOT_PROFILE_DIRS = loggedOutDir
  r = inspectLocalLogin()
  assert.equal(r.ok, false)
  assert.ok(codesOf(r).includes("PROFILE_NOT_LOGGED_IN"))

  process.env.IMA_COPILOT_PROFILE_DIRS = join(home, "profiles-absent")
  const badSeed = join(home, "seed-bad.json")
  writeFileSync(badSeed, "{broken", "utf8")
  process.env.MAGPIE_IMA_LOGIN_FILE = badSeed
  r = inspectLocalLogin()
  assert.equal(r.ok, false)
  assert.ok(codesOf(r).includes("SEED_INVALID"))
  assert.equal(r.errors.find((e) => e.code === "SEED_INVALID").sourceType, "seed")
  assert.equal(importLocalLogin(), null)
})
