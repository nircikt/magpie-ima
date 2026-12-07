// src/activity.mjs —— 算力、活动、每日福利、签到
//
// ima 有三处能回答「今天有没有拿到福利」：
//   ① /cgi-bin/token_manager/get_balance     余额三件套（总额 / 活动算力 / 付费算力）
//   ② /cgi-bin/daily_login_activity/get_activity_info  活动日历（每天一行，带 button）
//   ③ /cgi-bin/token_manager/get_history     收入流水（真实到账，唯一无法伪造的证据）
//
// 签到的写法是「先看证据，再动手，最后如实汇报」：
//   流水里今天已有福利      → done（服务端发的，不是我们领的）
//   活动日历说今天可领      → 调 /check_in，成功 claimed，被拒 failed（带原因）
//   活动日历说已领 / 已过期 → done / ineligible
//   什么都读不到            → failed（可重试）
//
// ⚠ SDK 拒绝第三方领取时服务端回 HTTP 403（路由存在但不许外部客户端），
//   这种情况下重试与换 body 都没用，如实说明并把「去客户端点一下」写进消息。

import { ACTIVITY_TTL_MS, HISTORY_MAX_PAGE_SIZE } from "./constants.mjs"
import { ImaError, postJson } from "./http.mjs"
import { beijingDay, beijingMidnight } from "./account.mjs"
import { EP } from "./constants.mjs"

const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

const cache = new Map() // uid -> { at, value }

/** 余额。数字在信封顶层，不在 data 里。 */
export async function readBalance(account) {
  const env = await postJson(EP.balance, {}, account, { timeout: 15_000 })
  const display = num(env.display_amount)
  const truncated = num(env.balance)
  if (!env.display_amount && !env.balance && !env.display_activity_amount) {
    throw new ImaError("ima: 余额接口没有返回数字", { kind: "shape" })
  }
  return {
    total: display || truncated,
    totalExact: String(env.display_amount ?? env.balance ?? ""),
    activity: num(env.display_activity_amount),
    paid: num(env.display_paid_amount),
    cash: num(env.real_balance),
    unit: "算力",
    infos: Array.isArray(env.balance_infos) ? env.balance_infos : [],
  }
}

const looksLikeDayRow = (row) =>
  !!row &&
  typeof row === "object" &&
  ("status" in row || "button" in row || "reward" in row || "top" in row || "date" in row || "day" in row)

/** 从各种可能的外壳里挖出「每天一行」的数组。挖不到就返回空数组，不猜。 */
export function pickDayRows(env) {
  // 真实信封（2026-12-07 实测）：{ checkin_days, total_reward_points, infos: […天] }
  const candidates = [
    env?.infos,
    env?.activities,
    env?.days,
    env?.list,
    env?.data?.infos,
    env?.data?.activities,
    env?.data?.days,
    env?.data?.list,
    env?.data,
  ]
  for (const cand of candidates) {
    if (Array.isArray(cand) && cand.some(looksLikeDayRow)) return cand.filter(looksLikeDayRow)
  }
  if (Array.isArray(env)) return env.filter(looksLikeDayRow)
  return []
}

/** "50算力" / "50" / 50 → 50；解析不了返回 0（不编数字）。 */
export function rewardAmount(reward) {
  if (typeof reward === "number") return Number.isFinite(reward) ? reward : 0
  const m = String(reward ?? "").match(/(\d+(?:\.\d+)?)/)
  return m ? Number(m[1]) : 0
}

/**
 * 「已领」判据：button 文案里带「已领/已签」且不是「待解锁」。
 * 真实日历（实测）：status 3 = 可领（button「签到」），status 4 = 待解锁/未到。
 */
export const isClaimed = (d) => {
  const button = String(d?.button ?? "")
  return /已领|已签/.test(button) && !/待|解锁/.test(button)
}

export function normalizeDayRow(row) {
  // 真实行：{ button: "签到", reward: "50算力", status: 3, top: "今日" }
  const day = String(row?.date ?? row?.day ?? row?.top ?? row?.index ?? "").slice(0, 32)
  const button = String(row?.button ?? row?.Button ?? row?.action ?? "")
  return {
    day,
    status: num(row?.status ?? row?.state),
    button,
    reward: rewardAmount(row?.reward),
    rewardText: String(row?.reward ?? ""),
    raw: row,
  }
}

/** 活动日历。失败不抛给调用方 —— 它只是证据之一。 */
export async function readActivity(account, { now = Date.now() } = {}) {
  const key = String(account?.uid || account?.access || "").slice(0, 80)
  const hit = cache.get(key)
  if (hit && now - hit.at < ACTIVITY_TTL_MS) return hit.value

  let value
  try {
    const env = await postJson(EP.activityInfo, {}, account, { timeout: 15_000 })
    const days = pickDayRows(env).map(normalizeDayRow)
    const today = beijingDay(now)
    value = {
      ok: true,
      days,
      // 信封顶层的两个汇总（实测字段名）
      checkinDays: num(env?.checkin_days ?? env?.checkinDays),
      totalRewardPoints: num(env?.total_reward_points ?? env?.totalRewardPoints),
      today: days.find((d) => d.day === "今日") || days.find((d) => d.day === today) || null,
      // 「已领取」里也有「领取」两个字：先判已领，再判可领；满签奖励那行
      // button 是「连续7天签到解锁」，带「解锁」，不算可领
      claimable: days.filter(
        (d) =>
          !isClaimed(d) &&
          (d.status === 3 || /待领|可领|去领/.test(d.button) || (/签到/.test(d.button) && !/解锁/.test(d.button))),
      ),
      claimed: days.filter(isClaimed),
      raw: env,
    }
  } catch (e) {
    value = { ok: false, days: [], today: null, claimable: [], claimed: [], error: String(e?.message ?? e) }
  }
  cache.set(key, { at: now, value })
  return value
}

export function clearActivityCache() {
  cache.clear()
}

/** 收入流水（tab=2）。第一页按时间倒序，够覆盖当天。 */
export async function readHistory(account, { tab = 2, pageSize = HISTORY_MAX_PAGE_SIZE, timeout = 15_000 } = {}) {
  const env = await postJson(EP.history, { tab, page_size: Math.min(pageSize, HISTORY_MAX_PAGE_SIZE) }, account, { timeout })
  const rows = env?.records ?? env?.data?.records ?? env?.list ?? env?.data?.list ?? []
  return Array.isArray(rows) ? rows : []
}

/** 今天的到账流水，按北京时间切日。 */
export function todayGrants(rows, now = Date.now()) {
  const midnight = beijingMidnight(now)
  return (Array.isArray(rows) ? rows : [])
    .map((r) => ({
      title: String(r?.title ?? r?.name ?? r?.desc ?? ""),
      amount: num(r?.amount ?? r?.token ?? r?.value),
      ts: num(r?.ts ?? r?.time ?? r?.create_time),
      raw: r,
    }))
    .filter((r) => r.ts >= midnight)
}

export const dailyGrants = (grants) => grants.filter((g) => /每日登录|每日福利|签到|登录福利/.test(g.title))
export const activityGrants = (grants) => grants.filter((g) => /活动|任务|奖励|福利/.test(g.title) && !/每日登录|签到/.test(g.title))

/**
 * 尝试领取每日福利。
 *
 * 实测（2026-12-07，真实账号）：缺 reward_type / reward_type=0 会被 proto 层
 * 拒掉（1005 TYPE_UNSPECIFIED），而**所有合法枚举值（1–20）一律 HTTP 403** ——
 * 服务端只放官方客户端领。所以这里先打标准形状拿明确证据，被 403 时不再
 * 换 body 瞎试，如实说明去客户端点。
 */
export async function claimDaily(account, { now = Date.now() } = {}) {
  const day = beijingDay(now)
  const bodies = [{ reward_type: 3 }, {}, { reward_type: 0 }, { day }]
  const tried = []
  for (const body of bodies) {
    try {
      const env = await postJson(EP.checkIn, body, account, { timeout: 12_000 })
      const credit = num(env?.reward ?? env?.reward_amount ?? env?.token ?? env?.amount ?? env?.data?.reward ?? env?.data?.amount)
      const msg = String(env?.msg ?? env?.Msg ?? "")
      return { ok: true, credit, message: msg, body, env }
    } catch (e) {
      tried.push({ body, code: e?.code ?? 0, status: e?.status ?? 0, message: String(e?.message ?? e) })
      if (e instanceof ImaError && (e.auth || e.busy)) throw e
      if (e?.refused) {
        return { ok: false, refused: true, tried, message: String(e?.message ?? e) }
      }
      if (e?.status === 404) {
        return { ok: false, missing: true, tried, message: String(e?.message ?? e) }
      }
      // 1005（形状不对）等业务码换一档 body 再试
    }
  }
  return { ok: false, tried, message: tried[tried.length - 1]?.message || "领取失败" }
}

/**
 * 把证据合成一个 magpie 合法的签到结果。
 *
 * outcome 合法值只有 claimed / done / ineligible / inactive / captcha / failed。
 */
export function summarizeCheckin({ grants = [], activity = null, claim = null, now = Date.now(), claimError = null }) {
  const daily = dailyGrants(grants)
  if (daily.length) {
    const credit = daily.reduce((n, g) => n + g.amount, 0)
    return {
      outcome: "done",
      ...(credit > 0 ? { credit } : {}),
      message: `每日登录福利 +${credit || "?"} 算力（流水实证 ${new Date(daily[0].ts).toLocaleTimeString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" })}）`,
    }
  }

  if (claim?.ok) {
    const credit = num(claim.credit)
    return {
      outcome: "claimed",
      ...(credit > 0 ? { credit } : {}),
      message: credit > 0 ? `签到成功，+${credit} 算力` : "签到成功（ima 没回具体数值）",
    }
  }

  const today = activity?.today
  if (today && isClaimed(today)) {
    return { outcome: "done", ...(today.reward > 0 ? { credit: today.reward } : {}), message: `今日福利已领取${today.reward ? `（+${today.reward} 算力）` : ""}` }
  }
  if (today && /过期|结束/.test(today.button)) {
    return { outcome: "ineligible", message: "今天的签到窗口已关闭" }
  }

  const reason = claim?.refused
    ? `ima 只允许官方客户端领取（服务端 403）${today?.reward ? `，日历显示今天可领 ${today.rewardText || today.reward + " 算力"}` : ""}；打开 ima 客户端点一次「签到」，本插件下次会在流水里复核到账`
    : (claimError || claim?.message || activity?.error || "读取不到签到状态")
  return { outcome: "failed", message: `签到未完成：${String(reason).slice(0, 180)}` }
}

export const _activity = { num, looksLikeDayRow }
