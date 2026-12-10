// tools.mjs —— ima 的只读工具插件（额度 / 签到状态 / 登录探测）
//
// 和 provider 插件共用宿主的 plugin-auth.json 账号池，但这里只做只读查询：
//   ① 不发 ask/qa、不开 session —— 探测登录态不花聊天算力；
//   ② 不调 claimDaily —— 签到状态只看流水和活动日历；
//   ③ 宿主 55s 的 ctx.abort 一路透到 src/http.mjs 的 postJson。
//
// 工具名写短名，前缀由宿主加；返回值一律是普通可 JSON 序列化对象。

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { EP, HISTORY_MAX_PAGE_SIZE } from "./src/constants.mjs"
import { accountOf } from "./src/account.mjs"
import { ImaError, postJson } from "./src/http.mjs"
import {
  activityGrants,
  dailyGrants,
  isClaimed,
  normalizeDayRow,
  pickDayRows,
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
  const candidates = [
    ctx?.directory,
    input?.directory,
    options.directory,
    process.env.MAGPIE_CONFIG_DIR,
    join(homedir(), ".config", "magpie"),
  ]
  for (const dir of candidates) {
    if (typeof dir !== "string" || !dir.trim()) continue
    const file = join(dir, AUTH_FILE)
    if (existsSync(file)) return file
  }
  return null
}

/** 从账号池里挑 ima / ima#* 的一条可用记录；只读，不写回。 */
function accountOfInput(input, ctx, options) {
  const file = authFileOf(input, ctx, options)
  if (!file) {
    return { error: fail("NO_ACCOUNT", "没找到 ima 账号：magpie 凭据库里没有 plugin-auth.json，先在 magpie 里登录 ima", 401) }
  }
  let store
  try {
    store = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
  } catch {
    return { error: fail("BAD_ACCOUNT", "ima 凭据库 plugin-auth.json 读不出来（文件损坏或权限不足）", 401) }
  }
  if (!store || typeof store !== "object" || Array.isArray(store)) {
    return { error: fail("BAD_ACCOUNT", "ima 凭据库格式不对", 401) }
  }
  const slots = Object.keys(store).filter((k) => k === PROVIDER || k.startsWith(`${PROVIDER}#`))
  // magpie 的默认槽是裸 id；多条账号按 metadata.savedAt 倒序挑最近登录的。
  slots.sort((a, b) => {
    if (a === PROVIDER) return -1
    if (b === PROVIDER) return 1
    return String(store[b]?.metadata?.savedAt ?? "").localeCompare(String(store[a]?.metadata?.savedAt ?? ""))
  })
  let bad = null
  for (const slot of slots) {
    const record = store[slot]
    if (!record || typeof record !== "object") continue
    const raw = `${String(record.access ?? "")} ${String(record.key ?? "")}`
    if (/\{\{\s*SECRET_/.test(raw)) {
      bad ??= fail("BAD_ACCOUNT", "ima 账号记录里是占位符令牌，请重新登录", 401)
      continue
    }
    // accountOf 认识本插件写进 access 的整份 JSON，也认老账号的裸 token / 粘贴 cookie。
    const account = accountOf(record)
    if (account?.access) return { account, slot }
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

const rowsOf = (env) => {
  const rows = env?.records ?? env?.data?.records ?? env?.list ?? env?.data?.list ?? []
  return Array.isArray(rows) ? rows : []
}

function activityOf(env) {
  if (!env) return { ok: false, days: [], today: null, claimable: [], claimed: [], error: "活动日历读不到" }
  const days = pickDayRows(env).map(normalizeDayRow)
  return {
    ok: true,
    days,
    today: days.find((d) => d.day === "今日") || null,
    checkinDays: num(env?.checkin_days ?? env?.checkinDays),
    totalRewardPoints: num(env?.total_reward_points ?? env?.totalRewardPoints),
    claimable: days.filter(
      (d) =>
        !isClaimed(d) &&
        (d.status === 3 || /待领|可领|去领/.test(d.button) || (/签到/.test(d.button) && !/解锁/.test(d.button))),
    ),
    claimed: days.filter(isClaimed),
  }
}

/** 额度：与 src/usage.mjs 同一套三个端点，但这里把 ctx.abort 透给每一次 postJson。 */
async function readQuota(account, signal) {
  const [balanceEnv, activityEnv, historyEnv] = await Promise.all([
    postJson(EP.balance, {}, account, { timeout: TIMEOUT, signal }),
    postJson(EP.activityInfo, {}, account, { timeout: TIMEOUT, signal }).catch((e) => {
      if (e?.cancelled) throw e
      return null
    }),
    postJson(EP.history, { tab: 2, page_size: HISTORY_MAX_PAGE_SIZE }, account, { timeout: TIMEOUT, signal }).catch((e) => {
      if (e?.cancelled) throw e
      return null
    }),
  ])

  const total = num(balanceEnv?.display_amount ?? balanceEnv?.balance)
  const activity = num(balanceEnv?.display_activity_amount)
  const paid = num(balanceEnv?.display_paid_amount)
  const cash = num(balanceEnv?.real_balance)
  if (!balanceEnv?.display_amount && !balanceEnv?.balance && !balanceEnv?.display_activity_amount) {
    throw new Error("ima: 余额接口没有返回数字")
  }

  let grants = []
  try {
    if (historyEnv) grants = todayGrants(rowsOf(historyEnv), Date.now())
  } catch {
    // 流水读不到只影响「今天到账了什么」，不影响余额
  }
  const act = activityOf(activityEnv)
  const windows = []
  const daily = dailyGrants(grants)
  if (daily.length) {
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
    const parts = [`已签 ${fmt(act.checkinDays)} 天`]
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
    windows.push({ name: "签到日历", display: parts.join(" · "), aside: true })
  }

  return {
    balance: `${fmt(total)} 算力`,
    detail: { total, activity, paid, cash, unit: "算力" },
    message: `ima 额度：总额 ${fmt(total)} 算力（活动 ${fmt(activity)} / 付费 ${fmt(paid)}）`,
    windows,
  }
}

/** 签到状态：只拼 summarizeCheckin 的证据，绝不调 claimDaily。 */
async function readCheckin(account, signal) {
  const [activityEnv, historyEnv] = await Promise.all([
    postJson(EP.activityInfo, {}, account, { timeout: TIMEOUT, signal }).catch((e) => {
      if (e?.cancelled) throw e
      return null
    }),
    postJson(EP.history, { tab: 2, page_size: HISTORY_MAX_PAGE_SIZE }, account, { timeout: TIMEOUT, signal }).catch((e) => {
      if (e?.cancelled) throw e
      return null
    }),
  ])
  const grants = historyEnv ? todayGrants(rowsOf(historyEnv), Date.now()) : []
  const act = activityOf(activityEnv)
  const result = summarizeCheckin({ grants, activity: act, now: Date.now() })
  return {
    readOnly: true,
    outcome: result.outcome,
    credit: result.credit ?? null,
    message:
      act.claimable?.length && !dailyGrants(grants).length
        ? `${result.message}；日历显示今日可领（只读工具未执行领取）`
        : result.message,
    checkinDays: act.checkinDays ?? null,
    today: act.today
      ? { day: act.today.day, status: act.today.status, button: act.today.button, rewardText: act.today.rewardText }
      : null,
  }
}

/** 登录探测：打余额接口就够判 token 是否有效；只读、不扣聊天算力。 */
async function probeLogin(account, signal) {
  await postJson(EP.balance, {}, account, { timeout: TIMEOUT, signal })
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
  if (err instanceof ImaError && (err.auth || status === 401)) {
    return fail("AUTH_EXPIRED", "ima 登录态已失效，请在 magpie 里重新登录", 401)
  }
  if (err instanceof ImaError && err.busy) return fail("RATE_LIMITED", "ima 算力不足或请求过于频繁，稍后重试", 429)
  if (err?.status === 403 || err?.refused) return fail("REFUSED", "ima 拒绝了这个请求（服务端 403）", 403)
  return fail("UPSTREAM_ERROR", safeMessage(err) || "ima 请求失败", status || 502)
}

export const ImaToolsPlugin = async (input = {}, options = {}) => {
  // 与 §P5 权威骨架一致：options / input.options / input.magpie.options 合并。
  const merged = { ...options, ...(input?.options || {}), ...(input?.magpie?.options || {}) }

  const run = async (name, args, ctx, work) => {
    try {
      checkArgs(args)
      const cred = accountOfInput(input, ctx, merged)
      if (cred.error) return cred.error
      const signal = ctx?.abort || undefined
      const data = await work(cred.account, signal)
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
