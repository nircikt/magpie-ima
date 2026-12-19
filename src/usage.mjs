// src/usage.mjs —— magpie 的额度卡片
//
// ima 没有「速率窗口」，它只有余额：总额 / 活动算力 / 付费算力。所以卡片上
// 不画一个假的占比窗口，而是：
//   balance  总额（magpie 原样显示）
//   windows  全部 aside —— 只作信息展示，不参与路由打分
//
// 三个数字各自独立：活动算力用完不影响付费算力，反过来也一样，所以分开列。

import { USAGE_FAIL_TTL_MS, USAGE_TTL_MS } from "./constants.mjs"
import { beijingDay } from "./account.mjs"
import { activityGrants, dailyGrants, isClaimed, isClaimableSlot, readActivity, readAvailableActivities, readBalance, readHistory, readRewardSlots, todayGrants } from "./activity.mjs"
import { accountCacheKey, accountIdentity } from "./identity.mjs"

// 跨热重载共享：插件重载会重新 import 本文件，但同一账号的额度仍在缓存里；
// inflight 把「四个面板同时问」合并成一份上游请求（4 个端点 = 4 次，不是 16 次）。
const STATE_KEY = Symbol.for("magpie:ima:usage-state")
const state = (globalThis[STATE_KEY] ??= {
  cache: new Map(), // uid -> { at, day, failed, value }
  inflight: new Map(), // uid -> Promise<usage>
})
const { cache, inflight } = state

const fmt = (n) => {
  const v = Number(n)
  if (!Number.isFinite(v)) return "?"
  return Number.isInteger(v) ? String(v) : v.toFixed(1).replace(/\.0$/, "")
}

const cancelledError = () =>
  Object.assign(new Error("ima 额度读取已取消"), { name: "AbortError", cancelled: true })

function raceWithSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(cancelledError())
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(cancelledError())
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener?.("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener?.("abort", onAbort)
        reject(error)
      },
    )
  })
}

function aside(name, display, unit = "算力", extra = {}) {
  // 厂商没报 used 就省略（宿主转 null、路由不读）；填 0 会被当「已用尽」。
  // aside:true 只作信息展示，不参与路由打分。
  return { name, aside: true, display, unit, ...extra }
}

/**
 * @returns usage 形状：{ plan, user, balance, windows, signIn? } 或 { error }
 */
export async function readUsage(account, { now = Date.now(), fetchImpl, fetcher, signal, force = false } = {}) {
  const doFetch = fetchImpl ?? fetcher
  if (signal?.aborted) throw cancelledError()
  const key = accountCacheKey(account)
  const day = beijingDay(now)
  const hit = cache.get(key)
  if (!force && hit && hit.day === day && now - hit.at < (hit.failed ? USAGE_FAIL_TTL_MS : USAGE_TTL_MS)) return hit.value

  const flying = inflight.get(key)
  if (flying) return raceWithSignal(flying, signal)

  const job = (async () => {
    let value
    let failed = false
  try {
    // 四个请求互不依赖，并发发出：串行是 4 次往返，并发是 1 次。
    const [balance, activity, history, slots, available] = await Promise.all([
      readBalance(account, { fetchImpl: doFetch, force }),
      readActivity(account, { now, fetchImpl: doFetch, force }).catch(() => null),
      readHistory(account, { fetchImpl: doFetch, force }).then(
        (rows) => ({ ok: true, rows }),
        (error) => ({ ok: false, error }),
      ),
      readRewardSlots(account, { fetchImpl: doFetch, now, force }).catch(() => []),
      readAvailableActivities(account, { fetchImpl: doFetch, now, force }).catch(() => []),
    ])
    let grants = []
    try {
      if (history.ok) grants = todayGrants(history.rows, now)
    } catch {
      // 流水读不到只影响「今天到账了什么」，不影响余额
    }

    const windows = []
    const daily = dailyGrants(grants)
    const dailyCredit = daily.reduce((n, g) => n + g.amount, 0)
    const dailyTarget = Number(activity?.today?.reward) > 0 ? Number(activity.today.reward) : 0
    const claimableToday =
      !!activity?.ok && !!activity.today && !isClaimed(activity.today) &&
      (activity.today.status === 3 || /签到|待领|可领|去领/.test(activity.today.button || ""))
    // 只有上游明确给了「今日奖励总额」才写 used/remaining；否则保持 aside 纯文本，
    // 不编造 0/100 这种假额度窗口。
    const dailyNumbers = dailyTarget > 0
      ? (daily.length ? { used: Math.min(dailyCredit, dailyTarget), remaining: Math.max(0, dailyTarget - dailyCredit) } : claimableToday ? { used: 0, remaining: dailyTarget } : {})
      : {}
    if (!history.ok) {
      // 读不到 ≠ 没到账。旧代码把失败当空数组，直接写「今日尚未到账」。
      windows.push(aside("每日福利", "流水读不到（无法确认今日是否到账）"))
    } else if (daily.length) {
      const at = new Date(daily[0].ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai" })
      windows.push(aside("每日福利", `今日已到账 +${fmt(dailyCredit)} 算力（${at}）`, "算力", dailyNumbers))
    } else if (claimableToday) {
      // 2026-12-19 实测 {type:1} 直接领取成功；可领时等宿主/卡片动作领取。
      windows.push(aside("每日福利", `今日可领 ${activity.today.rewardText || "+" + fmt(activity.today.reward) + " 算力"}，可点卡片「立即签到」或在宿主签到；领取后插件流水复核`, "算力", dailyNumbers))
    } else {
      windows.push(aside("每日福利", "今日尚未到账"))
    }

    const claimableSlots = (slots || []).filter((s) => isClaimableSlot(s, now))
    if (claimableSlots.length) {
      windows.push(aside("可领奖励", claimableSlots.map((s) => s.title).filter(Boolean).slice(0, 2).join(" / ") || "有可领活动奖励"))
    }
    const availableNow = (available || []).filter((s) => s.title && (s.endTime == null || s.endTime > now)).slice(0, 2)
    if (availableNow.length) {
      windows.push(aside("活动任务", availableNow.map((s) => s.title).join(" / "), "个"))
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
      // 真实日历（实测字段）：checkin_days = 已连签天数，today.button 直接是客户端会做的事。
      // 缺失时不要写「已签 0 天」——那是把「不知道」说成事实。
      const parts = []
      if (activity.checkinDays !== null) parts.push(`已签 ${fmt(activity.checkinDays)} 天`)
      const today = activity.today
      if (today) {
        if (isClaimed(today)) parts.push(`今日已领${today.reward ? ` ${today.rewardText || "+" + fmt(today.reward) + " 算力"}` : ""}`)
        else if (today.status === 3 || /签到|待领|可领|去领/.test(today.button)) parts.push(`今日可领${today.rewardText ? ` ${today.rewardText}` : ""}`)
        else parts.push(`今日「${today.button || "待解锁"}」`)
      }
      if (activity.totalRewardPoints > 0) parts.push(`累计 ${fmt(activity.totalRewardPoints)} 算力`)
      if (activity.weekly) parts.push(`周奖励「${activity.weekly.button || "查看"}」`)
      if (parts.length) windows.push(aside("签到日历", parts.join(" · "), "天"))
    }

    value = {
      plan: "个人",
      user: String(account?.uid || ""),
      balance: balance.total === null ? "读不到" : `${fmt(balance.total)} ${balance.unit}`,
      balanceTotal: balance.total === null ? null : Number(balance.total),
      windows,
      // 供 index.mjs 做动态卡片动作；宿主忽略未知字段。claimed/claimable 均来自
      // 本次真实流水/日历，读失败时保持 false 而不是猜测。
      checkin: {
        claimed: daily.length > 0,
        claimable: !daily.length && claimableToday,
        credit: dailyCredit,
        target: dailyTarget,
        streak: activity?.ok ? activity.checkinDays : null,
        weekly: activity?.weekly?.button || null,
      },
    }
  } catch (e) {
    failed = true
    value = {
      error: String(e?.message ?? e).slice(0, 240),
      windows: [],
      signIn: e?.auth ? "expired" : "kept",
    }
  }

  // 失败只记 5 秒：一次代理抖动不该让额度卡片一分钟都显示错误。
  cache.set(key, { at: now, day, failed, value })
  while (cache.size > 64) cache.delete(cache.keys().next().value)
  return value
  })()

  inflight.set(key, job)
  try {
    return await raceWithSignal(job, signal)
  } finally {
    if (inflight.get(key) === job) inflight.delete(key)
  }
}

export function clearUsageCache() {
  cache.clear()
}

/** 续期只影响 token，不影响余额数值：按账号失效，别把其它账号的缓存也清掉。 */
export function invalidateUsageCache(account) {
  const prefix = `${accountIdentity(account)}|`
  for (const k of cache.keys()) if (k.startsWith(prefix)) cache.delete(k)
}
