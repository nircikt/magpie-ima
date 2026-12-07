// src/usage.mjs —— magpie 的额度卡片
//
// ima 没有「速率窗口」，它只有余额：总额 / 活动算力 / 付费算力。所以卡片上
// 不画一个假的占比窗口，而是：
//   balance  总额（magpie 原样显示）
//   windows  全部 aside —— 只作信息展示，不参与路由打分
//
// 三个数字各自独立：活动算力用完不影响付费算力，反过来也一样，所以分开列。

import { USAGE_TTL_MS } from "./constants.mjs"
import { beijingDay } from "./account.mjs"
import { activityGrants, dailyGrants, isClaimed, readActivity, readBalance, readHistory, todayGrants } from "./activity.mjs"

const cache = new Map() // uid -> { at, day, value }

const fmt = (n) => {
  const v = Number(n)
  if (!Number.isFinite(v)) return "?"
  return Number.isInteger(v) ? String(v) : v.toFixed(1).replace(/\.0$/, "")
}

function aside(name, display, unit = "算力", extra = {}) {
  return { name, used: 0, aside: true, display, unit, ...extra }
}

/**
 * @returns usage 形状：{ plan, user, balance, windows, signIn? } 或 { error }
 */
export async function readUsage(account, { now = Date.now(), fetcher } = {}) {
  const key = String(account?.uid || account?.access || "").slice(0, 80)
  const day = beijingDay(now)
  const hit = cache.get(key)
  if (hit && hit.day === day && now - hit.at < USAGE_TTL_MS) return hit.value

  let value
  try {
    const balance = await readBalance(account)
    const activity = await readActivity(account, { now }).catch(() => null)
    let grants = []
    try {
      grants = todayGrants(await readHistory(account), now)
    } catch {
      // 流水读不到只影响「今天到账了什么」，不影响余额
    }

    const windows = []
    const daily = dailyGrants(grants)
    if (daily.length) {
      const credit = daily.reduce((n, g) => n + g.amount, 0)
      const at = new Date(daily[0].ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai" })
      windows.push(aside("每日福利", `今日已到账 +${fmt(credit)} 算力（${at}）`))
    } else {
      windows.push(aside("每日福利", "今日尚未到账（ima 一般在上午发放）"))
    }

    if (balance.activity > 0) windows.push(aside("活动算力", `${fmt(balance.activity)} 算力（活动赠送）`))
    if (balance.paid > 0) windows.push(aside("付费算力", `${fmt(balance.paid)} 算力（充值）`))
    if (balance.cash > 0) windows.push(aside("现金余额", `${fmt(balance.cash)} 元`))

    const rewards = activityGrants(grants)
    if (rewards.length) {
      const gained = rewards.reduce((n, g) => n + g.amount, 0)
      windows.push(aside("今日活动奖励", `+${fmt(gained)} 算力 · ${rewards.map((r) => r.title).slice(0, 2).join(" / ")}`))
    }

    if (activity?.ok && activity.days.length) {
      // 真实日历（实测字段）：checkin_days = 已连签天数，today.button 直接是客户端会做的事
      const parts = [`已签 ${fmt(activity.checkinDays)} 天`]
      const today = activity.today
      if (today) {
        if (isClaimed(today)) parts.push(`今日已领${today.reward ? ` ${today.rewardText || "+" + fmt(today.reward) + " 算力"}` : ""}`)
        else if (today.status === 3 || /签到|待领|可领|去领/.test(today.button)) parts.push(`今日可领${today.rewardText ? ` ${today.rewardText}` : ""}`)
        else parts.push(`今日「${today.button || "待解锁"}」`)
      }
      if (activity.totalRewardPoints > 0) parts.push(`累计 ${fmt(activity.totalRewardPoints)} 算力`)
      windows.push(aside("签到日历", parts.join(" · "), "天"))
    }

    value = {
      plan: "个人",
      user: String(account?.uid || ""),
      balance: `${fmt(balance.total)} ${balance.unit}`,
      windows,
      signIn: "kept",
    }
  } catch (e) {
    value = {
      error: String(e?.message ?? e).slice(0, 240),
      windows: [],
      signIn: e?.auth ? "expired" : "kept",
    }
  }

  cache.set(key, { at: now, day, value })
  return value
}

export function clearUsageCache() {
  cache.clear()
}
