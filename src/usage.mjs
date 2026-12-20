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
import { activityGrants, dailyGrants, isClaimableSlot, readActivity, readAvailableActivities, readBalance, readHistory, readRewardSlots, todayGrants } from "./activity.mjs"
import { accountCacheKey, accountIdentity } from "./identity.mjs"
import { redactError } from "./errors.mjs"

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
  // aside:true 只作信息展示，不参与路由打分。上游没有报「已用/剩余」，
  // 所以任何 aside 窗口都不带 used/remaining：不编造额度数字。
  const { used: _used, remaining: _remaining, ...rest } = extra ?? {}
  return { name, aside: true, display, unit, ...rest }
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
    const historyOk = history.ok
    const activityOk = !!activity?.ok
    const daily = dailyGrants(grants)
    const dailyCredit = daily.reduce((n, g) => n + g.amount, 0)
    const dailyTarget = Number(activity?.today?.reward) > 0 ? Number(activity.today.reward) : 0
    const claimedByDaily = daily.length > 0
    const claimedByActivity = activityOk && activity.claimedToday === true
    const claimed = claimedByDaily || claimedByActivity
    // 可领必须两路证据都读成功：流水确认今日没有到账，日历明确说今天可领。
    // 任一读取失败都只是「不知道」，不能推断成可领。
    const claimableToday = !claimed && historyOk && activityOk && activity.claimableToday === true
    const unknown = !historyOk || !activityOk
    if (!historyOk) {
      // 读不到 ≠ 没到账。旧代码把失败当空数组，直接写「今日尚未到账」。
      windows.push(aside("每日福利", "流水读不到（无法确认今日是否到账）"))
    } else if (daily.length) {
      const at = new Date(daily[0].ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai" })
      windows.push(aside("每日福利", `今日已到账 +${fmt(dailyCredit)} 算力（${at}）`))
    } else if (claimableToday) {
      // 2026-12-19 实测 {type:1} 直接领取成功；可领时等宿主/卡片动作领取。
      const rewardLabel = activity.today?.rewardText || (dailyTarget > 0 ? `+${fmt(dailyTarget)} 算力` : "每日福利")
      windows.push(aside("每日福利", `今日可领 ${rewardLabel}，可点卡片「立即签到」或在宿主签到；领取后插件流水复核`))
    } else if (claimedByActivity) {
      // 日历说已领，但流水里没有今天的到账记录：不能说「已到账」。
      windows.push(aside("每日福利", "今日未到账（日历显示今日已领，流水里还没有到账记录）"))
    } else if (!activityOk) {
      windows.push(aside("每日福利", "今日未到账（签到日历读不到，无法确认是否可领）"))
    } else {
      windows.push(aside("每日福利", "今日未到账"))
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

    if (activityOk && activity.days.length) {
      // 真实日历（实测字段）：checkin_days = 已连签天数，today.button 直接是客户端会做的事。
      // 缺失时不要写「已签 0 天」——那是把「不知道」说成事实。
      const parts = []
      if (activity.checkinDays !== null) parts.push(`已签 ${fmt(activity.checkinDays)} 天`)
      const today = activity.today
      if (activity.claimedToday) {
        parts.push(`今日已领${today?.reward ? ` ${today.rewardText || "+" + fmt(today.reward) + " 算力"}` : ""}`)
      } else if (activity.claimableToday && today) {
        parts.push(`今日可领${today.rewardText ? ` ${today.rewardText}` : ""}`)
      } else if (today) {
        parts.push(`今日「${today.button || "待解锁"}」`)
      }
      if (activity.totalRewardPoints > 0) parts.push(`累计 ${fmt(activity.totalRewardPoints)} 算力`)
      if (activity.weekly) parts.push(`周奖励「${activity.weekly.button || "查看"}」`)
      if (parts.length) windows.push(aside("签到日历", parts.join(" · "), "天"))
    }

    const checkinSource =
      claimedByDaily && claimedByActivity
        ? "daily+activity"
        : claimedByDaily
          ? "daily"
          : claimedByActivity
            ? "activity"
            : claimableToday
              ? "activity"
              : unknown
                ? "unknown"
                : "none"
    value = {
      plan: "个人",
      user: String(account?.uid || ""),
      balance: balance.total === null ? "读不到" : `${fmt(balance.total)} ${balance.unit}`,
      balanceTotal: balance.total === null ? null : Number(balance.total),
      windows,
      // 供 index.mjs 做动态卡片动作；宿主忽略未知字段。claimed/claimable 均来自
      // 本次真实流水/日历，读失败时保持 false 而不是猜测；unknown 表示有一路没读到。
      checkin: {
        claimed,
        claimable: claimableToday,
        unknown,
        source: checkinSource,
        credit: dailyCredit,
        target: dailyTarget,
        streak: activityOk ? activity.checkinDays : null,
        weekly: activityOk ? activity.weekly?.button || null : null,
      },
    }
  } catch (e) {
    failed = true
    value = {
      error: redactError(e, 240),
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
