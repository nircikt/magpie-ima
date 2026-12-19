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
// ⚠ check_in 的 HTTP 403 是客户端身份/指纹校验失败（例如 IMA-Q36、IMA-IUA
//   缺失或与登录态不匹配），不是「服务端只允许官方客户端」。2026-12-19 用
//   本插件 1.0.23 的 {type:1} 与宿主有效登录态实测直接领取成功 +50 算力；
//   同一账号去掉 Q36 或换成不匹配的 IUA 才回 403。403 不重放写请求，但也不
//   能把当天锁死到次日，应提示重新登录修正指纹后重试。

import { ACTIVITY_FAIL_TTL_MS, ACTIVITY_TTL_MS, HISTORY_MAX_PAGE_SIZE } from "./constants.mjs"
import { ImaError, numericLike, postJson } from "./http.mjs"
import { beijingDay, beijingMidnight } from "./account.mjs"
import { EP } from "./constants.mjs"
import { accountCacheKey, accountIdentity } from "./identity.mjs"

const num = (v) => {
  return numericLike(v) ?? 0
}

/** 0 是有效数字；只有缺失/空串/非数字才返回 null。 */
const numOrNull = (v) => {
  if (v === undefined || v === null || v === "") return null
  return numericLike(v)
}

// 跨热重载共享：插件重载后日历仍在缓存里，clearActivityCache 也能清到旧实例。
const STATE_KEY = Symbol.for("magpie:ima:activity-state")
const state = (globalThis[STATE_KEY] ??= {
  cache: new Map(),
  balanceCache: new Map(), // uid/access -> { at, failed, value }
  historyCache: new Map(), // uid/access|tab -> { at, failed, value }
  balanceInflight: new Map(),
  historyInflight: new Map(),
  activityInflight: new Map(),
  rewardCache: new Map(),
  rewardInflight: new Map(),
  availableCache: new Map(),
  availableInflight: new Map(),
})
const { cache, balanceCache, historyCache, balanceInflight, historyInflight, activityInflight, rewardCache, rewardInflight, availableCache, availableInflight } = state
// 缓存键必须带 token 指纹：同一 uid 换了一张坏票时，不能复用旧票的成功余额，
// 否则鉴权失败被缓存掩盖。账号身份前缀用于按账号整体失效。
const uidOf = (account) => accountIdentity(account)
const keyOf = (account) => accountCacheKey(account)
// 跨热重载缓存有界化：按插入序淘汰最旧，防多账号长期运行单调增长。
const cap = (map, max = 64) => {
  while (map.size > max) {
    const k = map.keys().next().value
    if (k === undefined) break
    map.delete(k)
  }
}
const BALANCE_TTL_MS = 60_000
const BALANCE_FAIL_TTL_MS = 5_000
const HISTORY_TTL_MS = 15_000
const HISTORY_FAIL_TTL_MS = 5_000

/** 余额。数字在信封顶层，不在 data 里。带 60s 缓存 + inflight，工具与额度卡片共用。 */
export async function readBalance(account, { fetchImpl, now = Date.now(), signal, force = false } = {}) {
  const key = keyOf(account)
  const hit = balanceCache.get(key)
  if (!force && hit && now - hit.at < (hit.failed ? BALANCE_FAIL_TTL_MS : BALANCE_TTL_MS)) {
    if (hit.failed) throw hit.error
    return hit.value
  }
  const flying = balanceInflight.get(key)
  if (flying) return flying
  const job = (async () => {
    try {
      // 共享 inflight 不继承首个调用方的取消，避免一个面板取消毒化其它读取。
      const value = await readBalanceUncached(account, { fetchImpl })
      balanceCache.set(key, { at: Date.now(), failed: false, value })
      cap(balanceCache)
      return value
    } catch (e) {
      balanceCache.set(key, { at: Date.now(), failed: true, error: e })
      cap(balanceCache)
      throw e
    } finally {
      if (balanceInflight.get(key) === job) balanceInflight.delete(key)
    }
  })()
  balanceInflight.set(key, job)
  return job
}

async function readBalanceUncached(account, { fetchImpl, signal } = {}) {
  const env = await postJson(EP.balance, {}, account, { timeout: 15_000, fetchImpl, signal })
  const display = numOrNull(env.display_amount)
  const truncated = numOrNull(env.balance)
  const activity = numOrNull(env.display_activity_amount)
  const paid = numOrNull(env.display_paid_amount)
  const cash = numOrNull(env.real_balance)
  // 注意：0 是有效余额。旧守卫用 falsy 判断，把「0 算力」当成「接口没数字」。
  if ([display, truncated, activity, paid, cash].every((n) => n === null)) {
    throw new ImaError("ima: 余额接口没有返回数字", { kind: "shape" })
  }
  return {
    total: display ?? truncated,
    totalExact: String(display ?? truncated ?? ""),
    activity: activity ?? 0,
    paid: paid ?? 0,
    cash: cash ?? 0,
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
export async function readActivity(account, { now = Date.now(), fetchImpl, signal, force = false } = {}) {
  const key = keyOf(account)
  const hit = cache.get(key)
  const ttl = hit?.value?.ok === false ? ACTIVITY_FAIL_TTL_MS : ACTIVITY_TTL_MS
  if (!force && hit && now - hit.at < ttl) return hit.value
  const flying = activityInflight.get(key)
  if (flying) return flying

  const job = (async () => {
    let value
    try {
      const env = await postJson(EP.activityInfo, {}, account, { timeout: 15_000, fetchImpl })
      const known = [
        env?.infos, env?.activities, env?.days, env?.list,
        env?.data?.infos, env?.data?.activities, env?.data?.days, env?.data?.list,
      ]
      if (!known.some(Array.isArray)) throw new ImaError("ima 的活动日历响应没有按天数组", { kind: "shape" })
      const days = pickDayRows(env).map(normalizeDayRow)
      const today = beijingDay(now)
      value = {
        ok: true,
        days,
        // 信封顶层的两个汇总（实测字段名）。缺失时保留 null：不能把「不知道」
        // 写成「已签 0 天」。
        checkinDays: numOrNull(env?.checkin_days ?? env?.checkinDays),
        totalRewardPoints: numOrNull(env?.total_reward_points ?? env?.totalRewardPoints),
        today: days.find((d) => d.day === "今日") || days.find((d) => d.day === today) || null,
        // 周奖励/连签奖励只做只读呈现：不自动写 type:2，先等真实响应证据。
        weekly: days.find((d) => /连续\s*7|满签|周奖励|本周/.test(`${d.day} ${d.button}`)) || null,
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
    cache.set(key, { at: Date.now(), value })
    cap(cache)
    return value
  })()
  activityInflight.set(key, job)
  try {
    return await job
  } finally {
    if (activityInflight.get(key) === job) activityInflight.delete(key)
  }
}

export function clearActivityCache() {
  cache.clear()
}

/** 收入流水（tab=2）。第一页按时间倒序，够覆盖当天。带 15s 缓存 + inflight。 */
export async function readHistory(account, { tab = 2, pageSize = HISTORY_MAX_PAGE_SIZE, timeout = 15_000, fetchImpl, now = Date.now(), signal, force = false } = {}) {
  const key = `${keyOf(account)}|${tab}`
  const hit = historyCache.get(key)
  if (!force && hit && now - hit.at < (hit.failed ? HISTORY_FAIL_TTL_MS : HISTORY_TTL_MS)) {
    if (hit.failed) throw hit.error
    return hit.value
  }
  const flying = historyInflight.get(key)
  if (flying) return flying
  const job = (async () => {
    try {
      const env = await postJson(EP.history, { tab, page_size: Math.min(pageSize, HISTORY_MAX_PAGE_SIZE) }, account, { timeout, fetchImpl })
      const rows = [env?.records, env?.data?.records, env?.list, env?.data?.list].find(Array.isArray)
      if (!rows) throw new ImaError("ima 的流水响应没有 records 数组", { kind: "shape" })
      const value = rows
      historyCache.set(key, { at: Date.now(), failed: false, value })
      cap(historyCache)
      return value
    } catch (e) {
      historyCache.set(key, { at: Date.now(), failed: true, error: e })
      cap(historyCache)
      throw e
    } finally {
      if (historyInflight.get(key) === job) historyInflight.delete(key)
    }
  })()
  historyInflight.set(key, job)
  return job
}

/** 领取成功后立刻让流水缓存失效，下一次复核能看到刚到账的福利。按 uid 前缀清，覆盖 token 轮换前后的键。 */
export function invalidateHistoryCache(account) {
  const prefix = `${uidOf(account)}|`
  for (const k of historyCache.keys()) if (k.startsWith(prefix)) historyCache.delete(k)
}
export function invalidateActivityCache(account) {
  const prefix = `${uidOf(account)}|`
  for (const k of cache.keys()) if (k.startsWith(prefix)) cache.delete(k)
  for (const k of rewardCache.keys()) if (k.startsWith(prefix)) rewardCache.delete(k)
  for (const k of availableCache.keys()) if (k.startsWith(prefix)) availableCache.delete(k)
}
export function invalidateBalanceCache(account) {
  const prefix = `${uidOf(account)}|`
  for (const k of balanceCache.keys()) if (k.startsWith(prefix)) balanceCache.delete(k)
}

/** 测试隔离 / 全量重置：清掉三套缓存与在途请求。 */
export function clearActivityCaches() {
  cache.clear()
  balanceCache.clear()
  historyCache.clear()
  rewardCache.clear()
  availableCache.clear()
  activityInflight.clear()
  balanceInflight.clear()
  historyInflight.clear()
  rewardInflight.clear()
  availableInflight.clear()
}

/** 今天的到账流水，按北京时间切日。 */
export function todayGrants(rows, now = Date.now()) {
  const midnight = beijingMidnight(now)
  const tomorrow = midnight + 86_400_000
  return (Array.isArray(rows) ? rows : [])
    .map((r) => {
      const rawTs = num(r?.ts ?? r?.time ?? r?.create_time)
      // 流水时间可能是秒也可能是毫秒；统一成毫秒再和北京时间零点比。
      const ts = rawTs > 0 && rawTs < 1e11 ? rawTs * 1000 : rawTs
      return {
        title: String(r?.title ?? r?.name ?? r?.desc ?? ""),
        amount: num(r?.amount ?? r?.token ?? r?.value),
        ts,
        raw: r,
      }
    })
    .filter((r) => r.ts >= midnight && r.ts < tomorrow)
}

export const dailyGrants = (grants) => grants.filter((g) => /每日登录|每日福利|签到|登录福利/.test(g.title))
export const activityGrants = (grants) => grants.filter((g) => /活动|任务|奖励|福利/.test(g.title) && !/每日登录|签到/.test(g.title))

/**
 * 尝试领取每日福利。
 *
 * 官方页面（2026-12-18 反查 lazy bundle）的真实请求只有一种：
 *   POST /cgi-bin/daily_login_activity/check_in  {"type":1}
 *   1=Daily，2=WeeklyBonus。
 * 返回字段是 camelCase 的 rewardReceived / rewardTotal。旧实现拼的
 * reward_type / {} / {day} 都不是这个接口的形状，只会白撞写端点。
 * 2026-12-19 实测成功响应：
 *   {"banner":"…","code":0,"msg":"ok","reward_received":50,"reward_total":50,"type":1}
 * 已领取后再次调用回 HTTP 200 + {"code":1002,"msg":"today already checked in"}；
 * 这个业务码是幂等的「已领取」，不是失败。HTTP 403 则是登录指纹缺失/不匹配
 * （去掉 IMA-Q36 或把旧账号 IUA 换新都会 403），不能归因成官方客户端独占。
 */
export async function claimDaily(account, { now = Date.now(), fetchImpl } = {}) {
  const bodies = [{ type: 1 }]
  const tried = []
  for (const body of bodies) {
    try {
      const env = await postJson(EP.checkIn, body, account, { timeout: 12_000, fetchImpl })
      const credit = num(
        env?.rewardReceived ??
          env?.reward_received ??
          env?.reward ??
          env?.reward_amount ??
          env?.token ??
          env?.amount ??
          env?.data?.rewardReceived ??
          env?.data?.reward ??
          env?.data?.amount,
      )
      const msg = String(env?.msg ?? env?.Msg ?? env?.data?.msg ?? "")
      // code 0 不等于「领到了」：ima 对重复签到也回 code 0 +「今日已签到」。
      if (/已签|已领|重复|already/i.test(msg)) {
        return { ok: false, already: true, credit, message: msg, body, env, tried }
      }
      // 只有明确到账数字或明确成功文案才算 claimed；否则换一档 body 继续取证。
      if (credit > 0 || /成功|领取成功|签到成功/.test(msg) || env?.success === true || env?.data?.success === true) {
        // 刚领到账：让流水/日历/余额缓存立刻失效，下一次复核读最新证据。
        invalidateHistoryCache(account)
        invalidateActivityCache(account)
        invalidateBalanceCache(account)
        return { ok: true, credit, message: msg, body, env, tried }
      }
      // code 0 但字段不认识时结果未知。check_in 不是幂等端点，不能再换 body
      // 连打多次；返回 ambiguous，让上层读流水复核是否到账。
      tried.push({ body, code: 0, status: 0, message: msg || "code 0 但没有确认到账" })
      return {
        ok: false,
        ambiguous: true,
        credit,
        message: msg || "领取接口返回成功，但没有可识别的到账字段；请以流水复核",
        body,
        env,
        tried,
      }
    } catch (e) {
      tried.push({ body, code: e?.code ?? 0, status: e?.status ?? 0, message: String(e?.message ?? e) })
      if (e instanceof ImaError && (e.auth || e.busy)) throw e
      // 上游把重复领取放在非零业务码里：HTTP 200 + code 1002
      // "today already checked in"。它不是失败，也不是新的领取；按 already
      // 收敛成 done，避免宿主把已到账的一天报成 failed 再反复重试。
      const failureText = String(e?.message ?? "")
      const failureWords = /失败|未成功|无法|不能/.test(failureText)
      const alreadyText =
        /today already checked in|already checked in|今日已签|今日已领|重复签到/i.test(failureText) ||
        /已领取/.test(failureText)
      if (e?.code === 1002 || (!failureWords && alreadyText)) {
        return {
          ok: false,
          already: true,
          code: e?.code ?? 1002,
          message: "today already checked in",
          body,
          tried,
        }
      }
      // 网络/超时/取消不重放：check_in 不是幂等端点，重放会变成多次领取。
      if (e?.network || e?.timeout || e?.cancelled || e?.retryable) {
        return { ok: false, network: !!e?.network, message: String(e?.message ?? e), tried }
      }
      if (e?.refused) {
        return {
          ok: false,
          refused: true,
          code: e?.code ?? 403,
          status: e?.status ?? 403,
          tried,
          message: "ima 拒绝了签到请求（HTTP 403：客户端指纹缺失或不匹配）",
        }
      }
      if (e?.status === 404) {
        return { ok: false, missing: true, tried, message: String(e?.message ?? e) }
      }
      // 只有明确的「请求形状不对」才换下一档 body；其它业务错误直接收敛，
      // 避免一次签到被放大成多次写请求。
      if (!(e?.code === 1005 || /TYPE_UNSPECIFIED|shape|形状/i.test(String(e?.message ?? e)))) {
        return { ok: false, tried, message: String(e?.message ?? e) }
      }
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
      code: 0,
      ...(credit > 0 ? { credit } : {}),
      message: `每日登录福利 +${credit || "?"} 算力（流水实证 ${new Date(daily[0].ts).toLocaleTimeString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" })}）`,
    }
  }

  if (claim?.already) {
    return {
      outcome: "done",
      code: num(claim.code) || 1002,
      ...(num(claim.credit) > 0 ? { credit: num(claim.credit) } : {}),
      message: `今日已签到${claim.message ? `（ima：${String(claim.message).slice(0, 80)}）` : ""}`,
    }
  }

  if (claim?.ok) {
    const credit = num(claim.credit)
    return {
      outcome: "claimed",
      code: num(claim.env?.code) || 0,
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

  // 「读到了日历但今天还没领」≠「读取不到」：读失败才说读不到，读成功就如实说
  // 可领/无可领行，否则只读工具会把一个正常的待领状态误报成读取失败。
  const claimableToday =
    !!today && !isClaimed(today) && !/解锁/.test(today.button) &&
    (today.status === 3 || /待领|可领|去领|签到/.test(today.button))
  const reason = claim?.refused
    ? `ima 拒绝了签到请求（HTTP 403：客户端指纹缺失或不匹配）${today?.reward ? `，日历显示今天可领 ${today.rewardText || today.reward + " 算力"}` : ""}；当前登录态可能来自旧版/不完整的本机导入，请在 magpie 的 ima 登录页重新扫码，或粘贴官方客户端请求里的完整 x-ima-cookie 后重试`
    : claimError
      ? claimError
      : claim?.message
        ? claim.message
        : activity?.ok === false
          ? (activity.error || "活动日历读不到")
          : claimableToday || activity?.claimable?.length
            ? "今日福利可领但尚未领取（本次未执行领取）"
            : activity?.ok
              ? "活动日历没有今天的可领签到行"
              : "读取不到签到状态"
  const failCode = claim?.code || (Array.isArray(claim?.tried) && claim.tried.length ? claim.tried[claim.tried.length - 1]?.code : 0)
  return {
    outcome: "failed",
    ...(claim?.refused ? { refused: true } : {}),
    ...(failCode ? { code: failCode } : {}),
    message: `签到未完成：${String(reason).slice(0, 180)}`,
  }
}

export const _activity = { num, looksLikeDayRow }

const REWARD_TTL_MS = 5 * 60_000
const REWARD_FAIL_TTL_MS = 30_000

/** 只读奖励位发现（activity_tab/query_res_slots，实测存在）。不领取、不写。 */
export async function readRewardSlots(account, { fetchImpl, now = Date.now(), force = false } = {}) {
  const key = keyOf(account)
  const hit = rewardCache.get(key)
  if (!force && hit && now - hit.at < (hit.failed ? REWARD_FAIL_TTL_MS : REWARD_TTL_MS)) {
    if (hit.failed) return []
    return hit.value
  }
  const flying = rewardInflight.get(key)
  if (flying) return flying
  const job = (async () => {
    let value = []
    let failed = false
    try {
      let env = null
      try {
        env = await postJson(EP.rewardSlots, { resSlotTypes: [10, 7], sceneType: 6 }, account, { timeout: 12_000, fetchImpl })
      } catch {
        env = await postJson(EP.rewardSlotsNl, { resSlotTypes: [10, 7], sceneType: 6 }, account, { timeout: 12_000, fetchImpl })
      }
      const rows = [env?.slot_data, env?.data?.slot_data, env?.slots, env?.data?.slots].find(Array.isArray) ?? []
      value = rows
        .map((r) => ({
          title: String(r?.title ?? r?.desc ?? r?.description ?? ""),
          reward: rewardAmount(r?.reward ?? r?.reward_text ?? ""),
          jumpUrl: String(r?.pc_jump_url ?? r?.jump_url ?? ""),
          status: numOrNull(r?.user_act_status ?? r?.status),
          endTime: numOrNull(r?.end_time_ms),
          raw: r,
        }))
        .filter((s) => s.title || s.jumpUrl)
    } catch {
      failed = true
    }
    rewardCache.set(key, { at: Date.now(), failed, value })
    cap(rewardCache)
    return value
  })()
  rewardInflight.set(key, job)
  try {
    return await job
  } finally {
    if (rewardInflight.get(key) === job) rewardInflight.delete(key)
  }
}

/**
 * 只读活动列表发现（候选路由）。失败返回 []，不影响余额/日历。
 * 这里只展示 title/status/reward，不调用 complete_activity/report_activity 等写端点。
 */
export async function readAvailableActivities(account, { fetchImpl, now = Date.now(), force = false } = {}) {
  const key = keyOf(account)
  const hit = availableCache.get(key)
  if (!force && hit && now - hit.at < (hit.failed ? REWARD_FAIL_TTL_MS : REWARD_TTL_MS)) return hit.failed ? [] : hit.value
  const flying = availableInflight.get(key)
  if (flying) return flying
  const job = (async () => {
    let value = []
    let failed = false
    try {
      let env = null
      try {
        env = await postJson(EP.availableActivities, {}, account, { timeout: 12_000, fetchImpl })
      } catch {
        env = await postJson(EP.availableActivitiesNl, {}, account, { timeout: 12_000, fetchImpl })
      }
      const rows = [env?.activities, env?.data?.activities, env?.list, env?.data?.list, env?.items, env?.data?.items].find(Array.isArray) ?? []
      value = rows
        .map((r) => {
          // 实测 2026-12-19：infos 是 {"0":{entrance_text,jump_type,jump_url},...} 对象。
          const infos = r?.infos && typeof r.infos === "object" ? Object.values(r.infos) : []
          const first = infos.find((x) => x && typeof x === "object" && (x.entrance_text || x.jump_url)) || {}
          const title = String(r?.title ?? r?.name ?? r?.act_name ?? r?.desc ?? first.entrance_text ?? "").slice(0, 80)
          const desc = String(r?.description ?? r?.desc ?? r?.sub_title ?? r?.rule ?? "").slice(0, 160)
          return {
            activityId: String(r?.activity_id ?? r?.id ?? ""),
            activityType: numOrNull(r?.activity_type),
            title,
            desc,
            reward: rewardAmount(r?.reward ?? r?.reward_text ?? r?.award ?? ""),
            status: numOrNull(r?.status ?? r?.user_act_status ?? r?.act_status),
            redDot: r?.need_red_dot === true,
            startTime: numOrNull(r?.start_time_ms ?? r?.startTime),
            endTime: numOrNull(r?.end_time_ms ?? r?.endTime),
            jumpUrl: String(r?.jump_url ?? r?.pc_jump_url ?? r?.url ?? first.jump_url ?? ""),
            raw: r,
          }
        })
        .filter((s) => s.title || s.desc || s.jumpUrl)
    } catch {
      failed = true
    }
    availableCache.set(key, { at: Date.now(), failed, value })
    cap(availableCache)
    return value
  })()
  availableInflight.set(key, job)
  try {
    return await job
  } finally {
    if (availableInflight.get(key) === job) availableInflight.delete(key)
  }
}

/** 只有上游明确给 status=0 且未过期才算可领；缺字段不伪造成可领。 */
export function isClaimableSlot(slot, now = Date.now()) {
  if (!slot || slot.status !== 0) return false
  return slot.endTime == null || slot.endTime > now
}
