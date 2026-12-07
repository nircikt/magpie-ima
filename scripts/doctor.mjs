// scripts/doctor.mjs —— 一条命令看清 ima 这边到底怎么了
//
// 用法：
//   node scripts/doctor.mjs              只读体检
//   node scripts/doctor.mjs --checkin    顺带真的去领一次每日福利
//   node scripts/doctor.mjs --json       机读输出
//
// 既是命令行入口也是可导入的模块：main() 返回退出码，
// 这样测试可以直接在进程内跑（沙箱里子进程连不进父进程的监听端口）。
//
// 输出里永远不出现完整 token。

import { homedir } from "node:os"
import { pathToFileURL } from "node:url"

const { HOST, PROVIDER } = await import("../src/constants.mjs")
const { recordOf, beijingDay, saveSeed } = await import("../src/account.mjs")
const { localCandidates, importLocalLogin } = await import("../src/login-local.mjs")
const { readModels } = await import("../src/endpoints.mjs")
const { readBalance, readActivity, readHistory, todayGrants, dailyGrants, clearActivityCache } = await import("../src/activity.mjs")
const { ImaPlugin } = await import("../index.mjs")

const mask = (s) => {
  const v = String(s ?? "")
  return v ? `${v.slice(0, 6)}…(${v.length})` : "(空)"
}

export async function main({ argv = [], write = (s) => process.stdout.write(s), exit = (n) => n } = {}) {
  const asJson = argv.includes("--json")
  const doCheckin = argv.includes("--checkin")
  const say = (s) => write(asJson ? "" : s + "\n")
  const sayJson = (obj) => write(JSON.stringify(obj, null, 2) + "\n")

  const report = { host: HOST, provider: PROVIDER, day: beijingDay(), steps: [] }
  const add = (name, okFlag, detail) => {
    report.steps.push({ name, ok: okFlag, detail })
    if (!asJson) write(`${okFlag === true ? "✓" : okFlag === false ? "✗" : "·"} ${name.padEnd(14, " ")} ${detail}\n`)
  }
  const sub = (detail) => {
    report.steps.push({ name: "  ·", ok: null, detail })
    if (!asJson) write(`  · ${detail}\n`)
  }

  // ① 本机有没有可用的登录态来源
  const candidates = localCandidates()
  const seedPresent = candidates.seedFiles.filter((f) => f.exists).map((f) => f.path)
  const profilePresent = candidates.profiles.filter((p) => p.preferences).map((p) => p.preferences)
  add(
    "本机素材",
    seedPresent.length || profilePresent.length ? true : null,
    `种子 ${seedPresent.length} 个 · 客户端 profile ${profilePresent.length} 个${process.platform === "win32" ? "" : "（非 Windows 只能靠种子文件）"}`,
  )

  // ② 解析出一份账号：种子优先，其次客户端
  let account = null
  let from = ""
  try {
    const seedAccount = importLocalLogin()
    if (seedAccount) {
      account = seedAccount
      from = seedAccount.source || "seed"
    }
  } catch (e) {
    add("读登录态", false, String(e?.message ?? e))
  }

  if (!account) {
    add("登录态", false, "没有可用登录态")
    if (!asJson) {
      write("\n下一步：\n")
      write("  1. magpie → 插件 → ima → 登录 → 微信扫码登录（推荐）\n")
      write(`  2. 或者把登录态放到 ${homedir()}\\.cache\\magpie\\ima\\login.json\n`)
      write("  3. 或者设置 MAGPIE_IMA_LOGIN_FILE 指向导出的 JSON\n")
    } else {
      sayJson(report)
    }
    return 1
  }

  add("登录态", true, `uid=${account.uid || "(无)"} access=${mask(account.access)} refresh=${mask(account.refresh)} 来源=${from}`)
  if (!account.cookie) add("cookie", null, "没有原始 cookie，按字段现拼（正常）")
  else add("cookie", true, `${account.cookie.split(";").length} 个字段`)

  // ③ 目录
  let kbCount = 0
  let copilotCount = 0
  try {
    const kb = await readModels(account, {})
    kbCount = kb.length
    add("免费目录", kb.length > 0, `${kb.length} 条`)
  } catch (e) {
    add("免费目录", false, String(e?.message ?? e))
  }
  try {
    const copilot = await readModels(account, { scene: 1 })
    copilotCount = copilot.length
    add("Copilot 目录", copilot.length > 0, `${copilot.length} 条`)
  } catch (e) {
    add("Copilot 目录", null, String(e?.message ?? e))
  }

  // ④ 额度
  try {
    const b = await readBalance(account)
    add("算力", true, `总额 ${b.total}（活动 ${b.activity} / 付费 ${b.paid}）`)
  } catch (e) {
    add("算力", false, String(e?.message ?? e))
  }

  // ⑤ 活动与流水
  try {
    clearActivityCache()
    const act = await readActivity(account)
    if (!act.ok) add("活动日历", false, act.error)
    else
      add(
        "活动日历",
        true,
        `${act.days.length} 天 · 可领 ${act.claimable.length} · 已领 ${act.claimed.length}${act.today ? ` · 今天「${act.today.button || "无按钮"}」` : ""}`,
      )
  } catch (e) {
    add("活动日历", false, String(e?.message ?? e))
  }

  try {
    const grants = todayGrants(await readHistory(account), Date.now())
    const daily = dailyGrants(grants)
    add("今日流水", true, `${grants.length} 笔${daily.length ? `，其中每日福利 ${daily.reduce((n, g) => n + g.amount, 0)} 算力` : "，暂时没有每日福利"}`)
    for (const g of grants.slice(0, 5)) sub(`${g.title} +${g.amount}`)
  } catch (e) {
    add("今日流水", false, String(e?.message ?? e))
  }

  // ⑥ 插件自己怎么答（顺带验证 usage 钩子形状）
  try {
    const plugin = await ImaPlugin({ client: { app: { log: () => {} } }, magpie: { option: () => undefined } })
    const usage = await plugin.auth.usage(async () => recordOf(account))
    if (usage.error) add("usage 钩子", false, usage.error)
    else add("usage 钩子", true, `${usage.balance} · ${(usage.windows ?? []).map((w) => `${w.name}:${w.display}`).join(" | ").slice(0, 120)}`)

    if (doCheckin) {
      const r = await plugin.auth.checkin(async () => recordOf(account), { id: PROVIDER })
      add("签到（实跑）", r.outcome === "claimed" || r.outcome === "done", `${r.outcome} · ${r.message}`)
      if (r.outcome === "claimed" || r.outcome === "done") saveSeed(account)
    } else {
      add("签到（只读）", null, "加 --checkin 才会真的去领")
    }
  } catch (e) {
    add("插件钩子", false, String(e?.message ?? e))
  }

  if (asJson) sayJson(report)
  else {
    write("\n")
    const bad = report.steps.filter((s) => s.ok === false)
    write(bad.length ? `${bad.length} 项异常：${bad.map((s) => s.name.trim()).join(" / ")}\n` : "没有异常\n")
    if (kbCount + copilotCount === 0) write("提示：目录是 0 条时先确认登录态是不是过期了（41 / 600001）\n")
  }
  const bad = report.steps.filter((s) => s.ok === false)
  return bad.length ? 1 : 0
}

// 只在直接执行时当命令行跑；被 import（测试）时不自动退出
const entry = process.argv[1] ? import.meta.url : ""
const isMain =
  entry &&
  (entry === pathToFileURL(process.argv[1]).href ||
    String(process.argv[1]).toLowerCase().replace(/\\/g, "/").endsWith("scripts/doctor.mjs"))
if (isMain) {
  process.exit(await main({ argv: process.argv.slice(2) }))
}
