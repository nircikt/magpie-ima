// tools.mjs —— ima 的只读工具插件（额度 / 签到状态 / 登录探测）
//
// 和 provider 插件共用宿主的 plugin-auth.json 账号池，但这里只做只读查询：
//   ① 不发 ask/qa、不开 session —— 探测登录态不花聊天算力；
//   ② 不调 claimDaily —— 签到状态只看流水和活动日历；
//   ③ 宿主 55s 的 ctx.abort 一路透到 src/http.mjs 的 postJson。
//
// 工具名写短名，前缀由宿主加；返回值一律是普通可 JSON 序列化对象。

import { existsSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { EP } from "./src/constants.mjs"
import { accountOf } from "./src/account.mjs"
import { ImaError, postJson } from "./src/http.mjs"
import {
  activityGrants,
  dailyGrants,
  isClaimed,
  readActivity,
  readBalance,
  readHistory,
  summarizeCheckin,
  todayGrants,
} from "./src/activity.mjs"

const PROVIDER = "ima"
const AUTH_FILE = "plugin-auth.json"
const TIMEOUT = 15_000

const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

const fmt = (n) => {
  const v = num(n)
  return Number.isInteger(v) ? String(v) : v.toFixed(1).replace(/\.0$/, "")
}

/** 错误消息脱敏：token / cookie / 宿主占位符一律不出插件。 */
const safeMessage = (err) =>
  String(err?.message ?? err ?? "")
    .replace(/IMA-(?:REFRESH-)?TOKEN=[^;\s]*/gi, "IMA-TOKEN=<已隐藏>")
    .replace(/\{\{\s*SECRET_[^}]+\}\}/gi, "<已隐藏令牌>")
    .replace(/\s+/g, " ")
    .slice(0, 240)

const fail = (code, message, status = 400, extra = {}) => ({
  ok: false,
  error: { code, message: safeMessage(message), status, ...extra },
})

const emptySchema = () => ({ type: "object", properties: {}, required: [], additionalProperties: false })

function checkArgs(args) {
  if (args == null) return
  if (typeof args !== "object" || Array.isArray(args)) {
    throw Object.assign(new Error("ima tools: 参数必须是 JSON 对象"), { status: 400, code: "BAD_ARGS" })
  }
  if (Object.keys(args).length) {
    throw Object.assign(new Error("ima tools: 这个工具不需要参数"), { status: 400, code: "BAD_ARGS" })
  }
}

/** plugin-auth.json 的查找顺序：本次 ctx.directory → 工厂 input.directory → 宿主配置目录。 */
function authFileOf(input, ctx, options = {}) {
  // 宿主配置目录优先：ctx.directory 是工具调用时的工作目录，项目里若恰好有同名
  // plugin-auth.json 不该劫持真实凭据池。
  const candidates = [
    process.env.MAGPIE_CONFIG_DIR,
    join(homedir(), ".config", "magpie"),
    options.directory,
    input?.directory,
    ctx?.directory,
  ]
  for (const dir of candidates) {
    if (typeof dir !== "string" || !dir.trim()) continue
    const file = join(dir, AUTH_FILE)
    if (existsSync(file)) return file
  }
  return null
}

/** 凭据文件按 mtime+size 记忆化：文件没变就不重复同步读盘+解析（每次工具调用都读一遍是白阻塞主线程）。 */
const authMemo = new Map() // file -> { mtimeMs, size, store }

/** 从账号池里挑 ima / ima#* 的一条可用记录；只读，不写回。 */
function accountOfInput(input, ctx, options) {
  const file = authFileOf(input, ctx, options)
  if (!file) {
    return { error: fail("NO_ACCOUNT", "没找到 ima 账号：magpie 凭据库里没有 plugin-auth.json，先在 magpie 里登录 ima", 401) }
  }
  let store
  try {
    const st = statSync(file)
    const hit = authMemo.get(file)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      store = hit.store
    } else {
      store = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
      authMemo.set(file, { mtimeMs: st.mtimeMs, size: st.size, store })
    }
  } catch {
    return { error: fail("BAD_ACCOUNT", "ima 凭据库 plugin-auth.json 读不出来（文件损坏或权限不足）", 401) }
  }
  if (!store || typeof store !== "object" || Array.isArray(store)) {
    return { error: fail("BAD_ACCOUNT", "ima 凭据库格式不对", 401) }
  }
  const slots = Object.keys(store).filter((k) => k === PROVIDER || k.startsWith(`${PROVIDER}#`))
  const now = Date.now()
  const usable = (record) => {
    if (!record || typeof record !== "object") return false
    const raw = `${String(record.access ?? "")} ${String(record.key ?? "")}`
    if (/\{\{\s*SECRET_/.test(raw)) return false
    const account = accountOf(record)
    if (!account?.access) return false
    // 过期且没有 refresh 的票是死票，不该挡住其它可用账号。
    // 口径必须用 normalize 之后的 account.expires：原始 record.expires 可能是
    // 秒（老记录/粘贴），直接当毫秒比会把有效账号判成 1970 年就过期。
    const expires = Number(account.expires ?? record.expires ?? 0)
    if (expires && expires <= now && !account.refresh) return false
    return true
  }
  const savedAt = (slot) => String(store[slot]?.metadata?.savedAt ?? "")
  const expiresOf = (slot) => {
    const a = accountOf(store[slot])
    return Number(a?.expires ?? store[slot]?.expires ?? 0)
  }
  // 默认槽（裸 id）只有在它自己可用时才优先；否则按最近登录（savedAt 缺失回退 expires）挑。
  const rest = slots.filter((s) => s !== PROVIDER)
  rest.sort((a, b) => {
    const sa = savedAt(a), sb = savedAt(b)
    if (sa !== sb) return sb.localeCompare(sa)
    return expiresOf(b) - expiresOf(a)
  })
  const ordered = usable(store[PROVIDER]) ? [PROVIDER, ...rest] : rest
  let bad = null
  for (const slot of ordered) {
    const record = store[slot]
    if (!record || typeof record !== "object") continue
    const raw = `${String(record.access ?? "")} ${String(record.key ?? "")}`
    if (/\{\{\s*SECRET_/.test(raw)) {
      bad ??= fail("BAD_ACCOUNT", "ima 账号记录里是占位符令牌，请重新登录", 401)
      continue
    }
    const account = accountOf(record)
    if (account?.access && usable(record)) return { account, slot }
  }
  if (bad) return { error: bad }
  return {
    error: fail(
      slots.length ? "BAD_ACCOUNT" : "NO_ACCOUNT",
      slots.length ? "ima 账号记录没有可用登录态，请在 magpie 里重新登录 ima" : "没找到 ima 账号：先在 magpie 里登录 ima",
      401,
    ),
  }
}

/** 额度：与 src/usage.mjs 同一套三个端点，但这里把 ctx.abort 透给每一次 postJson。 */
async function readQuota(account, signal, fetchImpl) {
  // 复用 src/activity.mjs 的缓存 + inflight：额度卡片刚拉过的三个端点，
  // 工具不再重打一遍（旧实现每次工具调用都直连 postJson，5 次查询 = 15 次上游）。
  const [balance, act, historyRows] = await Promise.all([
    readBalance(account, { fetchImpl, signal }),
    readActivity(account, { fetchImpl, signal }).catch((e) => {
      if (e?.cancelled) throw e
      return { ok: false, days: [], today: null, claimable: [], claimed: [] }
    }),
    readHistory(account, { fetchImpl, signal }).catch((e) => {
      if (e?.cancelled) throw e
      return null
    }),
  ])

  const total = balance.total
  const activity = balance.activity ?? 0
  const paid = balance.paid ?? 0
  const cash = balance.cash ?? 0

  let grants = []
  const historyOk = historyRows !== null
  try {
    if (historyOk) grants = todayGrants(historyRows, Date.now())
  } catch {
    // 流水读不到只影响「今天到账了什么」，不影响余额
  }
  const windows = []
  const daily = dailyGrants(grants)
  if (!historyOk) {
    windows.push({ name: "每日福利", display: "流水读不到（无法确认今日是否到账）", aside: true })
  } else if (daily.length) {
    const credit = daily.reduce((n, g) => n + g.amount, 0)
    const at = new Date(daily[0].ts).toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: "Asia/Shanghai",
    })
    windows.push({ name: "每日福利", display: `今日已到账 +${fmt(credit)} 算力（${at}）`, aside: true })
  } else {
    windows.push({ name: "每日福利", display: "今日尚未到账（ima 一般在上午发放）", aside: true })
  }
  if (activity > 0) windows.push({ name: "活动算力", display: `${fmt(activity)} 算力（活动赠送）`, aside: true })
  if (paid > 0) windows.push({ name: "付费算力", display: `${fmt(paid)} 算力（充值）`, aside: true })
  if (cash > 0) windows.push({ name: "现金余额", display: `${fmt(cash)} 元`, aside: true })
  const rewards = activityGrants(grants)
  if (rewards.length) {
    const gained = rewards.reduce((n, g) => n + g.amount, 0)
    windows.push({
      name: "今日活动奖励",
      display: `+${fmt(gained)} 算力 · ${rewards.map((r) => r.title).slice(0, 2).join(" / ")}`,
      aside: true,
    })
  }
  if (act.ok && act.days.length) {
    const parts = []
    if (act.checkinDays !== null) parts.push(`已签 ${fmt(act.checkinDays)} 天`)
    if (act.today) {
      if (isClaimed(act.today)) {
        parts.push(`今日已领${act.today.reward ? ` ${act.today.rewardText || `+${fmt(act.today.reward)} 算力`}` : ""}`)
      } else if (act.today.status === 3 || /签到|待领|可领|去领/.test(act.today.button)) {
        parts.push(`今日可领${act.today.rewardText ? ` ${act.today.rewardText}` : ""}`)
      } else {
        parts.push(`今日「${act.today.button || "待解锁"}」`)
      }
    }
    if (act.totalRewardPoints > 0) parts.push(`累计 ${fmt(act.totalRewardPoints)} 算力`)
    if (parts.length) windows.push({ name: "签到日历", display: parts.join(" · "), aside: true })
  }

  const balanceText = total === null ? "读不到" : `${fmt(total)} 算力`
  return {
    balance: balanceText,
    detail: { total, activity, paid, cash, unit: "算力" },
    message: total === null ? "ima 额度：总额读不到（活动/付费字段仍如实给出）" : `ima 额度：总额 ${fmt(total)} 算力（活动 ${fmt(activity)} / 付费 ${fmt(paid)}）`,
    windows,
  }
}

/** 签到状态：只拼 summarizeCheckin 的证据，绝不调 claimDaily。 */
async function readCheckin(account, signal, fetchImpl) {
  const [act, historyRows] = await Promise.all([
    readActivity(account, { fetchImpl, signal }).catch((e) => {
      if (e?.cancelled) throw e
      return { ok: false, days: [], today: null, claimable: [], claimed: [] }
    }),
    readHistory(account, { fetchImpl, signal }).catch((e) => {
      if (e?.cancelled) throw e
      return null
    }),
  ])
  const historyOk = historyRows !== null
  const grants = historyOk ? todayGrants(historyRows, Date.now()) : []
  const result = summarizeCheckin({ grants, activity: act, now: Date.now() })
  return {
    readOnly: true,
    outcome: result.outcome,
    credit: result.credit ?? null,
    message:
      !historyOk
        ? `${result.message}；流水读不到，无法确认今日到账`
        : act.claimable?.length && !dailyGrants(grants).length
          ? `${result.message}；日历显示今日可领（只读工具未执行领取）`
          : result.message,
    checkinDays: act.checkinDays ?? null,
    today: act.today
      ? { day: act.today.day, status: act.today.status, button: act.today.button, rewardText: act.today.rewardText }
      : null,
  }
}

/** 登录探测：打余额接口就够判 token 是否有效；只读、不扣聊天算力。 */
async function probeLogin(account, signal, fetchImpl) {
  await postJson(EP.balance, {}, account, { timeout: TIMEOUT, signal, fetchImpl })
  return {
    signedIn: true,
    tokenValid: true,
    message: "ima 登录态有效：余额接口返回成功（只读探测，没有调用问答或会话端点）",
  }
}

function wrapError(err) {
  if (err?.cancelled || err?.name === "AbortError" || err?.kind === "abort") {
    return fail("ABORTED", "请求已取消", 499, { detail: safeMessage(err) })
  }
  const status = Number(err?.status) || 0
  if (err?.timeout) return fail("UPSTREAM_ERROR", "ima 上游超时，请稍后重试", 504, { detail: safeMessage(err) })
  if (err instanceof ImaError && (err.auth || status === 401)) {
    return fail("AUTH_EXPIRED", "ima 登录态已失效，请在 magpie 里重新登录", 401)
  }
  if (err instanceof ImaError && err.busy) return fail("RATE_LIMITED", "ima 请求过于频繁，触发限流（非欠费/余额不足，无需充值，稍后重试）", 429)
  if (err?.status === 403 || err?.refused) return fail("REFUSED", "ima 拒绝了这个请求（服务端 403）", 403)
  return fail("UPSTREAM_ERROR", safeMessage(err) || "ima 请求失败", status || 502)
}

export const ImaToolsPlugin = async (input = {}, options = {}) => {
  // 与 §P5 权威骨架一致：options / input.options / input.magpie.options 合并。
  const merged = { ...options, ...(input?.options || {}), ...(input?.magpie?.options || {}) }
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : typeof merged.fetch === "function" ? merged.fetch : undefined

  const run = async (name, args, ctx, work) => {
    try {
      checkArgs(args)
      const cred = accountOfInput(input, ctx, merged)
      if (cred.error) return cred.error
      const signal = ctx?.abort || undefined
      const data = await work(cred.account, signal, fetchImpl)
      return {
        ok: true,
        tool: name,
        account: { uid: cred.account.uid || null, slot: cred.slot },
        checkedAt: new Date().toISOString(),
        ...data,
      }
    } catch (err) {
      return wrapError(err)
    }
  }

  return {
    tool: {
      ima_quota: {
        description: "读取 ima 账号的算力额度（总额 / 活动算力 / 付费算力）与今日签到奖励摘要。只读，不发送聊天请求、不消耗算力。",
        args: emptySchema(),
        async execute(args = {}, ctx = {}) {
          return await run("ima_quota", args, ctx, readQuota)
        },
      },
      ima_checkin_status: {
        description: "只读查看 ima 今天的签到状态：依据到账流水和活动日历判断是否已领、连签天数；不会执行领取。",
        args: emptySchema(),
        async execute(args = {}, ctx = {}) {
          return await run("ima_checkin_status", args, ctx, readCheckin)
        },
      },
      ima_probe: {
        description: "只读探测 ima 登录态是否有效（打余额接口验证 token），不创建会话、不调用问答端点、不消费聊天额度。",
        args: emptySchema(),
        async execute(args = {}, ctx = {}) {
          return await run("ima_probe", args, ctx, probeLogin)
        },
      },
    },
  }
}
