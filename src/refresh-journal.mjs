import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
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

export function journalRead() {
  if (!enabled()) return []
  try {
    const file = JSON.parse(readFileSync(journalPath(), "utf8"))
    const text = file?.enc === "dpapi" ? dpapiUnprotect(String(file.data ?? "")) : String(file?.data ?? "")
    const payload = JSON.parse(text)
    return Array.isArray(payload?.entries) ? payload.entries : []
  } catch {
    return []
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
    renameSync(tmp, file)
    return true
  } catch {
    try { unlinkSync(tmp) } catch {}
    return false
  }
}

export function journalPut(key, origin, next) {
  const entries = journalRead().filter((entry) => entry?.key !== key)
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
  const entries = journalRead()
  const kept = entries.filter((entry) => entry?.key !== key)
  if (kept.length === entries.length) return true
  if (!kept.length) {
    try { unlinkSync(journalPath()) } catch {}
    return true
  }
  return journalWrite(kept)
}
