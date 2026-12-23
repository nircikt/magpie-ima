import { execFileSync } from "node:child_process"
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, fsyncSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { randomBytes } from "node:crypto"

const journalPath = () =>
  process.env.MAGPIE_IMA_JOURNAL_FILE ||
  join(homedir(), ".cache", "magpie", "ima", "refresh-journal.json")

const enabled = () =>
  process.env.MAGPIE_IMA_JOURNAL === "1" ||
  (process.env.MAGPIE_IMA_JOURNAL !== "0" && !process.env.NODE_TEST_CONTEXT)

function powershell() {
  return process.env.ComSpec
    ? join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe"
}

function dpapiProtect(text) {
  const script = [
    "Add-Type -AssemblyName System.Security",
    "$s=[Console]::In.ReadToEnd()",
    "$b=[Text.Encoding]::UTF8.GetBytes($s)",
    "$p=[Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser')",
    "[Convert]::ToBase64String($p)",
  ].join("; ")
  return execFileSync(powershell(), ["-NoProfile", "-NonInteractive", "-Command", script], {
    input: text,
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  }).trim()
}

function dpapiUnprotect(base64) {
  const script = [
    "Add-Type -AssemblyName System.Security",
    "$s=[Console]::In.ReadToEnd()",
    "$b=[Convert]::FromBase64String($s)",
    "$p=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser')",
    "[Text.Encoding]::UTF8.GetString($p)",
  ].join("; ")
  return execFileSync(powershell(), ["-NoProfile", "-NonInteractive", "-Command", script], {
    input: base64,
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  }).trim()
}

/**
 * 读日志 + 明确区分「文件不存在」和「读不出来」。
 *
 * 这个文件唯一的用途是「上游已轮换、宿主还没写回」的凭据兜底；把读失败当成
 * 空日志，下一次 read-modify-write 就会把**别的账号**的回滚记录一起抹掉。
 */
export function journalReadResult() {
  if (!enabled()) return { ok: true, entries: [] }
  try {
    const file = JSON.parse(readFileSync(journalPath(), "utf8"))
    const text = file?.enc === "dpapi" ? dpapiUnprotect(String(file.data ?? "")) : String(file?.data ?? "")
    const payload = JSON.parse(text)
    return { ok: true, entries: Array.isArray(payload?.entries) ? payload.entries : [] }
  } catch (e) {
    if (e?.code === "ENOENT") return { ok: true, entries: [] }
    return { ok: false, entries: [], error: String(e?.message ?? e) }
  }
}

export function journalRead() {
  return journalReadResult().entries
}

/**
 * 日志损坏时把它搬到旁边留着（不删字节），然后按空日志继续写。
 * 只「拒绝写」会让一次损坏把兜底路径永久锁死；只「当空日志写」会静默抹掉别人的
 * 记录。搬到 .corrupt-<时间戳> 两边都不犯：字节还在，路径可用。
 */
function quarantine() {
  try {
    const file = journalPath()
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)
    renameSync(file, `${file}.corrupt-${stamp}`)
    return true
  } catch {
    return false
  }
}

export function journalWrite(entries) {
  if (!enabled()) return false
  const file = journalPath()
  const text = JSON.stringify({ version: 1, entries })
  const body = process.platform === "win32"
    ? JSON.stringify({ enc: "dpapi", data: dpapiProtect(text) })
    : JSON.stringify({ enc: "plain", data: text })
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  try {
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 })
    // 先落盘再 rename：进程被 kill 或掉电时，不留下半截日志（那会被读成「没有」）。
    try {
      const fh = openSync(tmp, "r+")
      try { fsyncSync(fh) } finally { closeSync(fh) }
    } catch {}
    renameSync(tmp, file)
    return true
  } catch {
    try { unlinkSync(tmp) } catch {}
    return false
  }
}

export function journalPut(key, origin, next) {
  let read = journalReadResult()
  if (!read.ok && quarantine()) read = { ok: true, entries: [] }
  // 读不出来就别写：宁可这条兜底记不下，也不能用空集覆盖别人的记录。
  if (!read.ok) return false
  const entries = read.entries.filter((entry) => entry?.key !== key)
  entries.push({
    key,
    oldAccess: String(origin?.access ?? ""),
    oldRefresh: String(origin?.refresh ?? ""),
    next,
    at: Date.now(),
  })
  if (entries.length > 64) entries.splice(0, entries.length - 64)
  return journalWrite(entries)
}

export function journalDelete(key) {
  if (!enabled()) return false
  let read = journalReadResult()
  if (!read.ok && quarantine()) read = { ok: true, entries: [] }
  if (!read.ok) return false
  const entries = read.entries
  const kept = entries.filter((entry) => entry?.key !== key)
  if (kept.length === entries.length) return true
  if (!kept.length) {
    try { unlinkSync(journalPath()) } catch {}
    return true
  }
  return journalWrite(kept)
}
