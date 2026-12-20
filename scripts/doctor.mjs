// scripts/doctor.mjs —— 一条命令看清 ima 这边到底怎么了
//
// 用法：
//   node scripts/doctor.mjs              只读体检
//   node scripts/doctor.mjs --checkin    顺带真的去领一次每日福利
//   node scripts/doctor.mjs --probe-checkin  显式探针：用当前账号调一次 claimDaily，只打印分类，不写文件
//   node scripts/doctor.mjs --refresh-models 强制刷新一次模型目录并打印条数，不写文件
//   node scripts/doctor.mjs --explain-checkin 只读解释签到判定链
//   node scripts/doctor.mjs --fix-checkin-state 按今日流水把宿主签到状态修为 done（写前备份）
//   node scripts/doctor.mjs --json       机读输出
//
// 既是命令行入口也是可导入的模块：main() 返回退出码，
// 这样测试可以直接在进程内跑（沙箱里子进程连不进父进程的监听端口）。
//
// 输出里永远不出现完整 token。

import { homedir } from "node:os"
import { connect } from "node:net"
import { pathToFileURL } from "node:url"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs"
import { join } from "node:path"

const { HOST, PROVIDER } = await import("../src/constants.mjs")
const { recordOf, beijingDay, normalize } = await import("../src/account.mjs")
const { localCandidates, importLocalLogin } = await import("../src/login-local.mjs")
const { readModels } = await import("../src/endpoints.mjs")
const { readBalance, readActivity, readHistory, todayGrants, dailyGrants, clearActivityCache, claimDaily } = await import("../src/activity.mjs")
const { ImaPlugin } = await import("../index.mjs")
const { redactError } = await import("../src/errors.mjs")

const mask = (s) => {
  const v = String(s ?? "")
  return v ? `sha256:${createHash("sha256").update(v).digest("hex").slice(0, 8)}…(${v.length})` : "(空)"
}

/** magpie 正在用的 ima 登录态优先：本机客户端 token 可能早已过期，宿主手里那张才是插件实际使用的。 */
function hostAccount() {
  try {
    const file = join(process.env.USERPROFILE || homedir(), ".config", "magpie", "plugin-auth.json")
    if (!existsSync(file)) return null
    const raw = JSON.parse(readFileSync(file, "utf8"))?.ima
    const account = normalize(raw)
    return account && account.expires > Date.now() ? account : null
  } catch {
    return null
  }
}

function checkinStateFile() {
  return join(process.env.USERPROFILE || homedir(), ".config", "magpie", "plugin-checkin.json")
}

function hostCheckinEntry() {
  try {
    const j = JSON.parse(readFileSync(checkinStateFile(), "utf8"))
    const key = Object.keys(j).find((k) => k.startsWith(`${PROVIDER}|`))
    return key ? { key, entry: j[key] } : null
  } catch {
    return null
  }
}

function fixCheckinState(account, grants, add, sub) {
  const daily = dailyGrants(grants)
  if (!daily.length) {
    add("修复签到状态", false, "今日流水没有每日福利，不能把宿主状态改成 done")
    return false
  }
  const file = checkinStateFile()
  if (!existsSync(file)) {
    add("修复签到状态", false, `找不到 ${file}`)
    return false
  }
  let tmp = ""
  try {
    const raw = readFileSync(file, "utf8")
    const j = JSON.parse(raw)
    const candidates = Object.keys(j).filter((k) => k.startsWith(`${PROVIDER}|`))
    const uid = String(account?.uid || "")
    // 目标键优先级：当前 uid 精确匹配 > 唯一包含 uid 的键 > 唯一候选 > 新建默认键。
    // 多个候选且没有 uid 匹配时宁可不改，也不能把别的账号的状态覆盖掉。
    const exact = uid ? candidates.find((k) => k === `${PROVIDER}|${uid}`) : ""
    const byUid = uid ? candidates.filter((k) => k.includes(uid)) : []
    let key = ""
    if (exact) key = exact
    else if (byUid.length === 1) key = byUid[0]
    else if (candidates.length === 1) key = candidates[0]
    else if (candidates.length === 0) key = `${PROVIDER}|${PROVIDER}`
    else {
      add(
        "修复签到状态",
        false,
        `plugin-checkin.json 里有 ${candidates.length} 个候选键（${candidates.join(", ")}），当前账号 uid=${uid || "(无)"} 没有唯一匹配；拒绝修改，请人工确认后再处理`,
      )
      return false
    }
    const prev = j[key]
    const credit = daily.reduce((n, g) => n + g.amount, 0)
    const next = {
      ...prev,
      day: beijingDay(),
      at: new Date().toISOString(),
      outcome: "done",
      credit,
      msg: `每日登录福利 +${credit} 算力（流水实证）`,
    }
    delete next.until
    for (const k of ["actionRequired", "refused", "retryAt", "code"]) delete next[k]
    const stamp = `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(4).toString("hex")}`
    const backup = `${file}.bak-${stamp}`
    writeFileSync(backup, raw, "utf8")
    j[key] = next
    tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
    writeFileSync(tmp, JSON.stringify(j, null, 2) + "\n", "utf8")
    renameSync(tmp, file)
    add("修复签到状态", true, `已写回 done（备份 ${backup}）`)
    if (prev) sub(`旧状态：${prev.outcome || "无"}${prev.until ? ` · until=${prev.until}` : ""}`)
    return true
  } catch (e) {
    try {
      if (tmp) unlinkSync(tmp)
    } catch {}
    add("修复签到状态", false, redactError(e, 160))
    return false
  }
}

/** 探一个 TCP 端口：宿主给插件注入的代理死没死，比猜「token 过期」快得多。 */
const probeTcp = (target, timeoutMs = 2500) =>
  new Promise((resolve) => {
    let host = ""
    let port = 443
    try {
      const u = new URL(/^\w+:\/\//.test(target) ? target : `tcp://${target}`)
      host = u.hostname
      port = Number(u.port) || 443
    } catch {
      resolve({ ok: false, error: "地址解析失败" })
      return
    }
    const sock = connect({ host, port })
    const done = (ok, error) => {
      try {
        sock.destroy()
      } catch {}
      resolve({ ok, error })
    }
    sock.setTimeout(timeoutMs, () => done(false, `超时 ${timeoutMs}ms`))
    sock.once("connect", () => done(true))
    sock.once("error", (e) => done(false, e?.code || e?.message || "connect failed"))
  })

export async function main({ argv = [], write = (s) => process.stdout.write(s), exit = (n) => n } = {}) {
  const asJson = argv.includes("--json")
  const doCheckin = argv.includes("--checkin")
  const doProbeCheckin = argv.includes("--probe-checkin")
  const doRefreshModels = argv.includes("--refresh-models")
  const doFixCheckinState = argv.includes("--fix-checkin-state")
  const doExplainCheckin = argv.includes("--explain-checkin")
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

  // ⓪ 通路：magpie 会把 settings.json 的 proxy 注入成 HTTPS_PROXY 给每个插件进程，
  //    代理一死，所有请求都是 ECONNREFUSED —— 这时卡片上的「已退出登录」是误判。
  const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY || ""
  if (proxy) {
    const p = await probeTcp(proxy)
    add(
      "代理",
      p.ok ? true : null,
      p.ok
        ? `${proxy} 可连`
        : `${proxy} 连不上（${p.error}）→ 宿主所有请求都发不出去，卡片上的「已退出登录」多半是假的：先把代理起回来，再重跑本命令`,
    )
  } else {
    add("代理", null, "没有 HTTPS_PROXY / HTTP_PROXY，走直连")
  }
  const direct = await probeTcp(`${new URL(HOST).hostname}:443`)
  add("直连 ima", direct.ok ? true : null, direct.ok ? `${new URL(HOST).hostname}:443 通` : `连不上（${direct.error}）`)

  // ① 本机有没有可用的登录态来源
  const candidates = localCandidates()
  const seedPresent = candidates.seedFiles.filter((f) => f.exists).map((f) => f.path)
  const profilePresent = candidates.profiles.filter((p) => p.preferences).map((p) => p.preferences)
  add(
    "本机素材",
    seedPresent.length || profilePresent.length ? true : null,
    `种子 ${seedPresent.length} 个 · 客户端 profile ${profilePresent.length} 个${process.platform === "win32" ? "" : "（非 Windows 只能靠种子文件）"}`,
  )

  // ② 解析出一份账号：客户端 profile 优先，其次种子文件（旧种子可能是别人的账号）
  let account = null
  let from = ""
  try {
    const seedAccount = importLocalLogin()
    if (seedAccount) {
      account = seedAccount
      from = String(seedAccount.source || "seed").split(":")[0]
    }
  } catch (e) {
    add("读登录态", false, redactError(e, 160))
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

  const host = hostAccount()
  if (host && (!account.uid || host.uid === account.uid)) {
    account = host
    from = "magpie 宿主"
  }

  add("登录态", true, `uid=${account.uid || "(无)"} access=${mask(account.access)} refresh=${mask(account.refresh)} 来源=${from}`)
  if (!account.cookie) add("cookie", null, "没有原始 cookie，按字段现拼（正常）")
  else add("cookie", true, `${account.cookie.split(";").length} 个字段`)

  // ②b 显式刷新一次模型目录（readModels 无缓存，force:true 仅是明确语义；只读请求，不写文件）
  if (doRefreshModels) {
    try {
      const rows = await readModels(account, {}, { force: true })
      add("刷新目录", true, `force:true · 免费目录 ${rows.length} 条`)
    } catch (e) {
      add("刷新目录", false, redactError(e, 160))
    }
  }

  // ③ 目录
  let kbCount = 0
  let copilotCount = 0
  try {
    const kb = await readModels(account, {})
    kbCount = kb.length
    add("免费目录", kb.length > 0, `${kb.length} 条`)
  } catch (e) {
    add("免费目录", false, redactError(e, 160))
  }
  try {
    const copilot = await readModels(account, { scene: 1 })
    copilotCount = copilot.length
    add("Copilot 目录", copilot.length > 0, `${copilot.length} 条`)
  } catch (e) {
    add("Copilot 目录", null, redactError(e, 160))
  }

  // ④ 额度
  try {
    const b = await readBalance(account)
    add("算力", true, `总额 ${b.total}（活动 ${b.activity} / 付费 ${b.paid}）`)
  } catch (e) {
    add("算力", false, redactError(e, 160))
  }

  // ⑤ 活动与流水
  let activityState = null
  let todayGrantRows = []
  try {
    clearActivityCache()
    const act = await readActivity(account, { force: doExplainCheckin })
    activityState = act
    if (!act.ok) add("活动日历", false, redactError(act.error, 160))
    else
      add(
        "活动日历",
        true,
        `${act.days.length} 天 · 可领 ${act.claimable.length} · 已领 ${act.claimed.length}${act.today ? ` · 今天「${act.today.button || "无按钮"}」` : ""}`,
      )
  } catch (e) {
    add("活动日历", false, redactError(e, 160))
  }

  try {
    const grants = todayGrants(await readHistory(account, { force: doFixCheckinState || doExplainCheckin }), Date.now())
    todayGrantRows = grants
    const daily = dailyGrants(grants)
    add("今日流水", true, `${grants.length} 笔${daily.length ? `，其中每日福利 ${daily.reduce((n, g) => n + g.amount, 0)} 算力` : "，暂时没有每日福利"}`)
    for (const g of grants.slice(0, 5)) sub(`${g.title} +${g.amount}`)
  } catch (e) {
    add("今日流水", false, redactError(e, 160))
  }

  if (doFixCheckinState) {
    const fixed = fixCheckinState(account, todayGrantRows, add, sub)
    if (fixed) {
      add(
        "修复提醒",
        null,
        "⚠ 警告：正在运行的 magpie 宿主可能仍持有旧的内存状态；请重新运行 doctor 复核，或重启 magpie 宿主后再确认。",
      )
    }
  }

  if (doExplainCheckin) {
    const daily = dailyGrants(todayGrantRows)
    const today = activityState?.today
    const stored = hostCheckinEntry()?.entry
    const target = today?.reward || 0
    const credit = daily.reduce((n, g) => n + g.amount, 0)
    add("签到解释", true, `今日流水每日福利 ${daily.length ? `+${credit}` : "无"} · 日历「${today?.button || "无"}」 · 宿主「${stored?.outcome || "无记录"}」`)
    sub(`① 流水：${daily.length ? `今日已到账 +${credit} 算力` : "今天还没有每日福利入账"}`)
    sub(`② 日历：${activityState?.ok ? `已签 ${activityState.checkinDays ?? "?"} 天 · 今日按钮「${today?.button || "无"}」${target ? ` · 奖励 ${target}` : ""}` : "读不到"}`)
    sub(`③ 宿主持久化：${stored ? `${stored.outcome || "?"}${stored.code ? ` · code=${stored.code}` : ""}${stored.until ? ` · until=${stored.until}` : ""}` : "没有 ima 记录"}`)
    sub(`④ 指纹：cookie=${account.cookie ? "有" : "缺"} · Q36=${account.q36 ? "有" : "缺"} · IUA=${account.iua ? "有" : "缺"} · token=${Number(account.expires || 0) > Date.now() ? "有效" : "过期"}`)
    sub(`⑤ 判定：${daily.length ? "done（流水实证，不依赖宿主旧状态）" : activityState?.ok ? "可领/已领以日历与宿主 checkin 结果为准" : "读取不到签到状态"}`)
  }

  // 显式探针：只有 --probe-checkin 才发这一次领取请求；不写 plugin-checkin.json 等任何文件。
  if (doProbeCheckin) {
    const probeAccount = host || account
    try {
      const claim = await claimDaily(probeAccount)
      const kind = claim?.ok
        ? "claimed"
        : claim?.already
          ? "already"
          : claim?.refused
            ? "refused"
            : claim?.network
              ? "network"
              : claim?.ambiguous
                ? "ambiguous"
                : "failed"
      const okFlag = kind === "claimed" || kind === "already" ? true : kind === "refused" || kind === "failed" ? false : null
      const detail = [
        `分类=${kind}`,
        `账号=${host ? "magpie 宿主" : from}`,
        claim?.code ? `code=${claim.code}` : "",
        Number(claim?.credit) > 0 ? `credit=${claim.credit}` : "",
        claim?.message ? redactError(String(claim.message).replace(/\s+/g, " "), 160) : "",
      ]
        .filter(Boolean)
        .join(" · ")
      add("签到探针", okFlag, detail)
    } catch (e) {
      const kind = e?.refused ? "refused" : e?.network || e?.timeout || e?.busy || e?.retryable ? "network" : "failed"
      add("签到探针", false, `分类=${kind} · ${redactError(e, 160)}`)
    }
  }

  // ⑥ 插件自己怎么答（顺带验证 usage 钩子形状）
  try {
    const plugin = await ImaPlugin({ client: { app: { log: () => {} } }, magpie: { option: () => undefined } })
    const usage = await plugin.auth.usage(async () => recordOf(account))
    if (usage.error) add("usage 钩子", false, usage.error)
    else add("usage 钩子", true, `${usage.balance} · ${(usage.windows ?? []).map((w) => `${w.name}:${w.display}`).join(" | ").slice(0, 120)}`)

    if (doCheckin) {
      const r = await plugin.auth.checkin(async () => recordOf(account), { id: PROVIDER })
      add("签到（实跑）", r.outcome === "claimed" || r.outcome === "done", `${r.outcome} · ${redactError(r.message, 160)}`)
      // 签到可能触发 token 轮换；不要把 doctor 启动时的旧 account 再写回种子。
    } else {
      add("签到（只读）", null, "加 --checkin 才会真的去领")
    }
  } catch (e) {
    add("插件钩子", false, redactError(e, 160))
  }

  if (asJson) sayJson(report)
  else {
    write("\n")
    const bad = report.steps.filter((s) => s.ok === false)
    write(bad.length ? `${bad.length} 项异常：${bad.map((s) => s.name.trim()).join(" / ")}\n` : "没有异常\n")
    if (kbCount + copilotCount === 0) {
      const netDown = bad.some((s) => /网络不通/.test(String(s.detail)))
      write(
        netDown
          ? "提示：目录 0 条且报「网络不通」→ 先修通路（代理 / DNS），登录态大概率没坏，别急着重登\n"
          : "提示：目录是 0 条时先确认登录态是不是过期了（41 / 600001）\n",
      )
    }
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
