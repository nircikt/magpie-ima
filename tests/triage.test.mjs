// tests/triage.test.mjs —— 只读审查回归：签到判据、宿主多账号读取
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { isAlreadyMessage, summarizeCheckin } from "../src/activity.mjs"
import { hostAccountFor } from "../src/login-local.mjs"

test("isAlreadyMessage：肯定文案才算已领，失败/否定文案不算", () => {
  assert.equal(isAlreadyMessage("今日已签到"), true)
  assert.equal(isAlreadyMessage("today already checked in"), true)
  assert.equal(isAlreadyMessage("今日已领取"), true)
  assert.equal(isAlreadyMessage("今日已领取失败"), false)
  assert.equal(isAlreadyMessage("签到失败：今日已签到"), false)
  assert.equal(isAlreadyMessage("重复签到失败"), false)
  assert.equal(isAlreadyMessage("今日无法领取"), false)
  assert.equal(isAlreadyMessage(""), false)
})

test("summarizeCheckin：日历 claimedToday 时即使流水暂未到账也回 done", () => {
  const r = summarizeCheckin({ grants: [], activity: { ok: true, claimedToday: true, today: { reward: 50 } }, claim: null })
  assert.equal(r.outcome, "done")
  assert.equal(r.credit, 50)
  assert.match(r.message, /今日福利已领取/)
})

test("hostAccountFor：读取 ima#uid 多账号键并按 uid 匹配", () => {
  const home = mkdtempSync(join(tmpdir(), "magpie-ima-host-"))
  const oldProfile = process.env.USERPROFILE
  const oldHome = process.env.HOME
  try {
    process.env.USERPROFILE = home
    process.env.HOME = home
    const dir = join(home, ".config", "magpie")
    mkdirSync(dir, { recursive: true })
    const rec = (uid, token) => ({
      type: "oauth",
      access: JSON.stringify({ access: token, refresh: `ref-${uid}`, expires: Date.now() + 3600_000, uid }),
      refresh: `ref-${uid}`,
      expires: Date.now() + 3600_000,
      accountId: uid,
    })
    writeFileSync(
      join(dir, "plugin-auth.json"),
      JSON.stringify({ ima: rec("uid-old", "tok-old"), "ima#uid-target": rec("uid-target", "tok-target") }),
      "utf8",
    )
    const hit = hostAccountFor("uid-target")
    assert.equal(hit?.uid, "uid-target")
    assert.equal(hit?.access, "tok-target")
    assert.equal(hostAccountFor("uid-missing"), null)
  } finally {
    if (oldProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = oldProfile
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {}
  }
})
