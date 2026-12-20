// tests/activity-hardening.test.mjs —— 活动/额度加固回归
//
// 全部使用注入的 fetchImpl，不连网、不碰真实账号。
// 覆盖：readActivity 归一化 claimedToday/claimableToday；readAvailableActivitiesDetailed
// 双端点合并/去重/部分失败/infos 形状；readRewardSlotsDetailed；usage 的诚实文案与 checkin 状态。

import assert from "node:assert/strict"
import { test, beforeEach } from "node:test"

import {
  clearActivityCaches,
  readActivity,
  readAvailableActivities,
  readAvailableActivitiesDetailed,
  readRewardSlots,
  readRewardSlotsDetailed,
} from "../src/activity.mjs"
import { readUsage, clearUsageCache } from "../src/usage.mjs"
import { beijingDay } from "../src/account.mjs"

// 固定北京时间 2026-12-20 12:00，避免跨日导致 today 行匹配不上。
const NOW = Date.UTC(2026, 11, 20, 4, 0, 0)
const TODAY = beijingDay(NOW)
const GRANT_TS = NOW - 3600_000
const API = "https://ima.qq.com/cgi-bin"

const account = (uid) => ({
  uid,
  access: `tok-${uid}`,
  guid: uid,
  q36: uid,
  clientType: "256021",
  extensionVersion: "5.25.17",
  expires: NOW + 3600_000,
})

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const textResponse = (body, status = 404) =>
  new Response(body, { status, headers: { "content-type": "text/plain" } })

/** 记录每次请求并交给 handler 路由；handler 可返回 Response 或抛错。 */
function makeFetch(handler) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(String(url)).pathname
    calls.push({
      url: String(url),
      path,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
    })
    return handler(path, init)
  }
  return { fetchImpl, calls }
}

const balanceEnv = (over = {}) => ({
  code: 0,
  balance: "100",
  display_amount: "100",
  display_activity_amount: "0",
  display_paid_amount: "0",
  real_balance: "0",
  ...over,
})

const activityEnv = (rows, extra = {}) => ({
  code: 0,
  checkin_days: 1,
  total_reward_points: 50,
  data: { activities: rows },
  ...extra,
})

const dayRow = (over = {}) => ({ date: TODAY, status: 4, button: "已领取", reward: 50, ...over })

/** usage 的全端点假上游；按需让 history / activity 失败。 */
function usageFetch({ grants = [], activityRows = [], historyFail = false, activityFail = false } = {}) {
  return makeFetch((path) => {
    if (path.endsWith("/token_manager/get_balance")) return jsonResponse(balanceEnv())
    if (path.endsWith("/daily_login_activity/get_activity_info")) {
      if (activityFail) return jsonResponse({ code: 500, msg: "activity down" }, 500)
      return jsonResponse(activityEnv(activityRows))
    }
    if (path.endsWith("/token_manager/get_history")) {
      if (historyFail) return jsonResponse({ code: 500, msg: "history down" }, 500)
      return jsonResponse({ code: 0, records: grants })
    }
    if (path.endsWith("/activity_tab/query_res_slots")) return jsonResponse({ code: 0, slot_data: [] })
    if (path.endsWith("/activity_tab_nl/query_res_slots")) return textResponse("not found", 404)
    if (path.endsWith("/activity_tab/get_available_activities")) return jsonResponse({ code: 0, activities: [] })
    if (path.endsWith("/activity_tab_nl/get_available_activities")) return jsonResponse({ code: 0, activities: [] })
    return textResponse("not found", 404)
  })
}

const dailyWindow = (usage) => usage.windows.find((w) => w.name === "每日福利")

/** 所有 aside 窗口都不得带合成的 used/remaining。 */
function assertNoSyntheticWindows(windows) {
  assert.ok(Array.isArray(windows) && windows.length > 0, "windows 应为非空数组")
  for (const w of windows) {
    assert.equal(w.aside, true, `${w.name} 应为 aside`)
    assert.equal("used" in w, false, `${w.name} 不应有合成 used：${JSON.stringify(w)}`)
    assert.equal("remaining" in w, false, `${w.name} 不应有合成 remaining：${JSON.stringify(w)}`)
  }
}

beforeEach(() => {
  clearActivityCaches()
  clearUsageCache()
})

// ─── readActivity 归一化 ────────────────────────────────────────────────────

test("readActivity：日历今日行已领 → claimedToday=true, claimableToday=false，旧 shape 保留", async () => {
  const { fetchImpl, calls } = makeFetch(() =>
    jsonResponse(activityEnv([dayRow({ status: 4, button: "已领取", reward: "50算力" })])),
  )
  const act = await readActivity(account("cal-claimed"), { now: NOW, fetchImpl, force: true })
  assert.equal(act.ok, true)
  assert.equal(act.claimedToday, true)
  assert.equal(act.claimableToday, false)
  assert.equal(act.claimed.length, 1)
  assert.equal(act.claimable.length, 0)
  assert.equal(act.today.day, TODAY)
  assert.equal(act.today.status, 4)
  assert.equal(act.today.button, "已领取")
  assert.equal(act.today.reward, 50)
  assert.equal(act.today.rewardText, "50算力")
  assert.equal(act.checkinDays, 1)
  assert.equal(act.totalRewardPoints, 50)
  assert.ok(Array.isArray(act.days))
  assert.ok(act.raw && typeof act.raw === "object")
  assert.equal(calls.length, 1)
  assert.ok(calls[0].path.endsWith("/daily_login_activity/get_activity_info"))
  assert.equal(calls[0].method, "POST")
})

test("readActivity：status 3 + 签到 → claimedToday=false, claimableToday=true", async () => {
  const { fetchImpl } = makeFetch(() =>
    jsonResponse(activityEnv([dayRow({ status: 3, button: "签到", reward: 50 })])),
  )
  const act = await readActivity(account("cal-claimable"), { now: NOW, fetchImpl, force: true })
  assert.equal(act.ok, true)
  assert.equal(act.claimedToday, false)
  assert.equal(act.claimableToday, true)
  assert.equal(act.claimable.length, 1)
  assert.equal(act.claimed.length, 0)
})

test("readActivity：缺 status 且 button 不明确 / 待解锁 → 两个布尔都 false（不猜）", async () => {
  const { fetchImpl } = makeFetch(() =>
    jsonResponse(activityEnv([dayRow({ status: undefined, button: undefined, reward: 50 })])),
  )
  const act = await readActivity(account("cal-unknown-row"), { now: NOW, fetchImpl, force: true })
  assert.equal(act.ok, true)
  assert.equal(act.claimedToday, false)
  assert.equal(act.claimableToday, false)
  assert.equal(act.claimable.length, 0)
  assert.equal(act.claimed.length, 0)

  const locked = makeFetch(() =>
    jsonResponse(activityEnv([dayRow({ status: 4, button: "待解锁", reward: 50 })])),
  )
  const act2 = await readActivity(account("cal-locked-row"), { now: NOW, fetchImpl: locked.fetchImpl, force: true })
  assert.equal(act2.ok, true)
  assert.equal(act2.claimedToday, false)
  assert.equal(act2.claimableToday, false)
})

test("readActivity：信封显式 claimed=true 也算已领（且压制可领）", async () => {
  const { fetchImpl } = makeFetch(() =>
    jsonResponse(activityEnv([dayRow({ status: 3, button: "签到", reward: 50 })], { claimed: true })),
  )
  const act = await readActivity(account("cal-envelope-claimed"), { now: NOW, fetchImpl, force: true })
  assert.equal(act.ok, true)
  assert.equal(act.claimedToday, true)
  assert.equal(act.claimableToday, false)
})

test("readActivity：读取失败 → ok=false 且 claimedToday/claimableToday 都是 false", async () => {
  const { fetchImpl } = makeFetch(() => {
    throw new Error("socket hang up")
  })
  const act = await readActivity(account("cal-fail"), { now: NOW, fetchImpl, force: true })
  assert.equal(act.ok, false)
  assert.equal(act.claimedToday, false)
  assert.equal(act.claimableToday, false)
  assert.deepEqual(act.days, [])
  assert.deepEqual(act.claimable, [])
  assert.deepEqual(act.claimed, [])
  assert.equal(act.today, null)
  assert.match(String(act.error), /连不上|socket|网络/)
})

// ─── usage：诚实文案 + checkin 状态 ─────────────────────────────────────────

test("usage：仅流水有每日福利 → claimed=true, claimable=false, unknown=false, source=daily", async () => {
  const stub = usageFetch({
    grants: [{ title: "每日登录福利", amount: 50, ts: GRANT_TS }],
    // 日历仍显示可领（滞后）：流水实证已到账，必须压过日历。
    activityRows: [dayRow({ status: 3, button: "签到", reward: 50 })],
  })
  const usage = await readUsage(account("usage-daily"), { now: NOW, fetchImpl: stub.fetchImpl, force: true })
  assert.ok(!usage.error, `usage 应成功：${usage.error ?? ""}`)
  assert.equal(usage.checkin.claimed, true)
  assert.equal(usage.checkin.claimable, false)
  assert.equal(usage.checkin.unknown, false)
  assert.equal(usage.checkin.source, "daily")
  assert.equal(usage.checkin.credit, 50)
  assert.equal(usage.checkin.target, 50)
  assert.match(dailyWindow(usage).display, /今日已到账 \+50/)
  assertNoSyntheticWindows(usage.windows)
})

test("usage：仅日历说已领（流水无到账）→ claimed=true, claimable=false, unknown=false, source=activity，文案为未到账", async () => {
  const stub = usageFetch({
    grants: [],
    activityRows: [dayRow({ status: 4, button: "已领取", reward: 50 })],
  })
  const usage = await readUsage(account("usage-cal-only"), { now: NOW, fetchImpl: stub.fetchImpl, force: true })
  assert.ok(!usage.error, `usage 应成功：${usage.error ?? ""}`)
  assert.equal(usage.checkin.claimed, true)
  assert.equal(usage.checkin.claimable, false)
  assert.equal(usage.checkin.unknown, false)
  assert.equal(usage.checkin.source, "activity")
  const display = dailyWindow(usage).display
  assert.match(display, /未到账/)
  assert.doesNotMatch(display, /已到账/)
  assert.doesNotMatch(display, /今日可领/)
  assertNoSyntheticWindows(usage.windows)
})

test("usage：流水与日历都说已领 → claimed=true, source=daily+activity, unknown=false", async () => {
  const stub = usageFetch({
    grants: [{ title: "每日登录福利", amount: 50, ts: GRANT_TS }],
    activityRows: [dayRow({ status: 4, button: "已领取", reward: 50 })],
  })
  const usage = await readUsage(account("usage-both"), { now: NOW, fetchImpl: stub.fetchImpl, force: true })
  assert.ok(!usage.error, `usage 应成功：${usage.error ?? ""}`)
  assert.equal(usage.checkin.claimed, true)
  assert.equal(usage.checkin.claimable, false)
  assert.equal(usage.checkin.unknown, false)
  assert.equal(usage.checkin.source, "daily+activity")
  assert.match(dailyWindow(usage).display, /今日已到账 \+50/)
  assertNoSyntheticWindows(usage.windows)
})

test("usage：可领 → claimed=false, claimable=true, unknown=false, source=activity；文案可领且无 used/remaining", async () => {
  const stub = usageFetch({
    grants: [],
    activityRows: [dayRow({ status: 3, button: "签到", reward: 50 })],
  })
  const usage = await readUsage(account("usage-claimable"), { now: NOW, fetchImpl: stub.fetchImpl, force: true })
  assert.ok(!usage.error, `usage 应成功：${usage.error ?? ""}`)
  assert.equal(usage.checkin.claimed, false)
  assert.equal(usage.checkin.claimable, true)
  assert.equal(usage.checkin.unknown, false)
  assert.equal(usage.checkin.source, "activity")
  assert.equal(usage.checkin.target, 50)
  assert.match(dailyWindow(usage).display, /今日可领/)
  assert.match(dailyWindow(usage).display, /50/)
  assertNoSyntheticWindows(usage.windows)
})

test("usage：流水读失败 → unknown=true, claimed=false, claimable=false（即使日历说可领）", async () => {
  const stub = usageFetch({
    grants: [],
    activityRows: [dayRow({ status: 3, button: "签到", reward: 50 })],
    historyFail: true,
  })
  const usage = await readUsage(account("usage-history-fail"), { now: NOW, fetchImpl: stub.fetchImpl, force: true })
  assert.ok(!usage.error, `usage 应成功：${usage.error ?? ""}`)
  assert.equal(usage.checkin.claimed, false)
  assert.equal(usage.checkin.claimable, false)
  assert.equal(usage.checkin.unknown, true)
  assert.equal(usage.checkin.source, "unknown")
  assert.match(dailyWindow(usage).display, /流水读不到/)
  assertNoSyntheticWindows(usage.windows)
})

test("usage：日历读失败（流水无到账）→ unknown=true, claimed=false, claimable=false", async () => {
  const stub = usageFetch({ grants: [], activityFail: true })
  const usage = await readUsage(account("usage-activity-fail"), { now: NOW, fetchImpl: stub.fetchImpl, force: true })
  assert.ok(!usage.error, `usage 应成功：${usage.error ?? ""}`)
  assert.equal(usage.checkin.claimed, false)
  assert.equal(usage.checkin.claimable, false)
  assert.equal(usage.checkin.unknown, true)
  assert.equal(usage.checkin.source, "unknown")
  assert.match(dailyWindow(usage).display, /未到账/)
  assert.match(dailyWindow(usage).display, /签到日历读不到/)
  assertNoSyntheticWindows(usage.windows)
})

test("usage：日历读失败但流水已有到账 → claimed=true, unknown=true, claimable=false, source=daily", async () => {
  const stub = usageFetch({
    grants: [{ title: "每日登录福利", amount: 50, ts: GRANT_TS }],
    activityFail: true,
  })
  const usage = await readUsage(account("usage-activity-fail-daily"), { now: NOW, fetchImpl: stub.fetchImpl, force: true })
  assert.ok(!usage.error, `usage 应成功：${usage.error ?? ""}`)
  assert.equal(usage.checkin.claimed, true)
  assert.equal(usage.checkin.claimable, false)
  assert.equal(usage.checkin.unknown, true)
  assert.equal(usage.checkin.source, "daily")
  assert.match(dailyWindow(usage).display, /今日已到账 \+50/)
  assertNoSyntheticWindows(usage.windows)
})

// ─── readAvailableActivitiesDetailed：双端点合并 / 去重 / 部分失败 / infos ──

test("available：第一个端点为空时仍读第二个并合并（空数组不遮蔽第二路）", async () => {
  const { fetchImpl, calls } = makeFetch((path) => {
    if (path.endsWith("/activity_tab/get_available_activities")) return jsonResponse({ code: 0, activities: [] })
    if (path.endsWith("/activity_tab_nl/get_available_activities")) {
      return jsonResponse({
        code: 0,
        activities: [
          {
            activity_id: "nl-1",
            activity_type: 1001,
            status: 0,
            infos: { "0": { entrance_text: "免登录任务", jump_type: 1, jump_url: "https://ima.qq.com/task" } },
          },
        ],
      })
    }
    throw new Error(`unexpected path ${path}`)
  })
  const detail = await readAvailableActivitiesDetailed(account("avail-empty-first"), { now: NOW, fetchImpl, force: true })
  assert.equal(detail.ok, true)
  assert.equal(detail.error, null)
  assert.deepEqual(detail.failedSources, [])
  assert.equal(detail.partial, false)
  assert.equal(detail.items.length, 1)
  assert.equal(detail.items[0].activityId, "nl-1")
  assert.equal(detail.items[0].title, "免登录任务")
  assert.equal(detail.items[0].jumpUrl, "https://ima.qq.com/task")
  assert.equal(detail.items[0].activityType, 1001)
  assert.equal(detail.items[0].status, 0)
  assert.deepEqual(calls.map((c) => c.path).sort(), [
    "/cgi-bin/activity_tab/get_available_activities",
    "/cgi-bin/activity_tab_nl/get_available_activities",
  ])
  for (const c of calls) {
    assert.equal(c.method, "POST")
    assert.deepEqual(c.body, {})
  }
})

test("available：两个端点都有结果时合并并按 activityId/title/jumpUrl 去重", async () => {
  const primary = [
    { activity_id: "a1", title: "任务A", jump_url: "https://ima.qq.com/a" },
    { activity_id: "a2", title: "重复标题", jump_url: "https://ima.qq.com/b" },
    { activity_id: "a3", title: "任务C", jump_url: "https://ima.qq.com/c" },
    { activity_id: "a1", title: "不同标题", jump_url: "https://ima.qq.com/other" }, // 同 id
  ]
  const nl = [
    { activity_id: "b1", title: "重复标题", jump_url: "https://ima.qq.com/other2" }, // 同 title
    { activity_id: "b2", title: "另一个", jump_url: "https://ima.qq.com/c" }, // 同 jumpUrl
    { activity_id: "b3", title: "唯一B", jump_url: "https://ima.qq.com/b3" },
  ]
  const { fetchImpl, calls } = makeFetch((path) => {
    if (path.endsWith("/activity_tab/get_available_activities")) return jsonResponse({ code: 0, activities: primary })
    if (path.endsWith("/activity_tab_nl/get_available_activities")) return jsonResponse({ code: 0, activities: nl })
    throw new Error(`unexpected path ${path}`)
  })
  const detail = await readAvailableActivitiesDetailed(account("avail-merge"), { now: NOW, fetchImpl, force: true })
  assert.equal(detail.ok, true)
  assert.equal(detail.partial, false)
  assert.deepEqual(detail.items.map((i) => i.activityId), ["a1", "a2", "a3", "b3"])
  assert.deepEqual(detail.items.map((i) => i.title), ["任务A", "重复标题", "任务C", "唯一B"])
  assert.equal(calls.length, 2)
  // 只读端点：绝不触达写端点
  for (const c of calls) {
    assert.match(c.path, /\/activity_tab(_nl)?\/get_available_activities$/)
    assert.doesNotMatch(c.path, /complete_activity|report_activity|check_in|claim_reward/i)
  }
  // 旧调用方拿到的仍是普通数组
  const legacy = await readAvailableActivities(account("avail-merge-legacy"), { now: NOW, fetchImpl, force: true })
  assert.ok(Array.isArray(legacy))
  assert.deepEqual(legacy.map((i) => i.activityId), ["a1", "a2", "a3", "b3"])
})

test("available：部分失败 → ok=true，保留成功端点结果，failedSources 标出失败端点", async () => {
  const { fetchImpl, calls } = makeFetch((path) => {
    if (path.endsWith("/activity_tab/get_available_activities")) {
      return jsonResponse({ code: 500, msg: "primary down" }, 500)
    }
    if (path.endsWith("/activity_tab_nl/get_available_activities")) {
      return jsonResponse({
        code: 0,
        activities: [
          {
            activity_id: "act-nl",
            activity_type: 1001,
            status: 0,
            need_red_dot: true,
            rule: "rule text",
            infos: {
              "0": { entrance_text: "每日任务", jump_type: 1, jump_url: "https://ima.qq.com/task" },
              "1": { entrance_text: "备用入口", jump_url: "https://ima.qq.com/task2" },
            },
          },
        ],
      })
    }
    throw new Error(`unexpected path ${path}`)
  })
  const detail = await readAvailableActivitiesDetailed(account("avail-partial"), { now: NOW, fetchImpl, force: true })
  assert.equal(detail.ok, true)
  assert.equal(detail.partial, true)
  assert.equal(detail.error, null)
  assert.equal(detail.failedSources.length, 1)
  assert.ok(detail.failedSources[0].endsWith("/activity_tab/get_available_activities"))
  assert.equal(detail.items.length, 1)
  const item = detail.items[0]
  assert.equal(item.activityId, "act-nl")
  assert.equal(item.title, "每日任务")
  assert.equal(item.jumpUrl, "https://ima.qq.com/task")
  assert.equal(item.desc, "rule text")
  assert.equal(item.redDot, true)
  assert.equal(item.activityType, 1001)
  assert.equal(item.status, 0)
  assert.ok(item.raw && typeof item.raw === "object")
  assert.equal(calls.length, 2)
})

test("available：另一路失败（第一路成功）→ ok=true，保留第一路结果", async () => {
  const { fetchImpl } = makeFetch((path) => {
    if (path.endsWith("/activity_tab/get_available_activities")) {
      return jsonResponse({
        code: 0,
        activities: [{ activity_id: "p1", title: "主端点任务", jump_url: "https://ima.qq.com/p1" }],
      })
    }
    if (path.endsWith("/activity_tab_nl/get_available_activities")) throw new Error("nl offline")
    throw new Error(`unexpected path ${path}`)
  })
  const detail = await readAvailableActivitiesDetailed(account("avail-partial-2"), { now: NOW, fetchImpl, force: true })
  assert.equal(detail.ok, true)
  assert.equal(detail.partial, true)
  assert.equal(detail.items.length, 1)
  assert.equal(detail.items[0].activityId, "p1")
  assert.equal(detail.failedSources.length, 1)
  assert.ok(detail.failedSources[0].endsWith("/activity_tab_nl/get_available_activities"))
})

test("available：两路全失败 → ok=false, items=[], error 非空, failedSources 两路；旧调用返回 []", async () => {
  const { fetchImpl, calls } = makeFetch(() => {
    throw new Error("network down")
  })
  const detail = await readAvailableActivitiesDetailed(account("avail-all-fail"), { now: NOW, fetchImpl, force: true })
  assert.equal(detail.ok, false)
  assert.deepEqual(detail.items, [])
  assert.equal(detail.partial, false)
  assert.equal(typeof detail.error, "string")
  assert.ok(detail.error.length > 0)
  assert.equal(detail.failedSources.length, 2)
  assert.equal(calls.length, 2)

  const legacy = await readAvailableActivities(account("avail-all-fail-legacy"), { now: NOW, fetchImpl, force: true })
  assert.deepEqual(legacy, [])
})

test("available：infos 容忍对象 / 数组 / JSON 字符串 / 嵌套 / 其他形状", async () => {
  const rows = [
    {
      activity_id: "obj",
      infos: { "0": { entrance_text: "对象入口", jump_type: 1, jump_url: "https://ima.qq.com/obj" } },
    },
    { activity_id: "arr", infos: [{ entrance_text: "数组入口", jump_url: "https://ima.qq.com/arr" }] },
    {
      activity_id: "str",
      infos: JSON.stringify({ "0": { entrance_text: "字符串入口", jump_url: "https://ima.qq.com/str" } }),
    },
    {
      activity_id: "nested",
      infos: { "0": { entrance_text: "", jump_url: "" }, "1": [{ entrance_text: "深层入口", jump_url: "https://ima.qq.com/deep" }] },
    },
    { activity_id: "weird", title: "其他形状", infos: 123 },
  ]
  const { fetchImpl } = makeFetch((path) => {
    if (path.endsWith("/activity_tab/get_available_activities")) return jsonResponse({ code: 0, activities: rows })
    if (path.endsWith("/activity_tab_nl/get_available_activities")) return jsonResponse({ code: 0, activities: [] })
    throw new Error(`unexpected path ${path}`)
  })
  const detail = await readAvailableActivitiesDetailed(account("avail-infos"), { now: NOW, fetchImpl, force: true })
  assert.equal(detail.ok, true)
  assert.equal(detail.items.length, 5)
  const byId = Object.fromEntries(detail.items.map((i) => [i.activityId, i]))
  assert.equal(byId.obj.title, "对象入口")
  assert.equal(byId.obj.jumpUrl, "https://ima.qq.com/obj")
  assert.equal(byId.arr.title, "数组入口")
  assert.equal(byId.arr.jumpUrl, "https://ima.qq.com/arr")
  assert.equal(byId.str.title, "字符串入口")
  assert.equal(byId.str.jumpUrl, "https://ima.qq.com/str")
  assert.equal(byId.nested.title, "深层入口")
  assert.equal(byId.nested.jumpUrl, "https://ima.qq.com/deep")
  assert.equal(byId.weird.title, "其他形状")
  assert.equal(byId.weird.jumpUrl, "")
})

// ─── readRewardSlotsDetailed ────────────────────────────────────────────────

test("reward slots detailed：主端点成功 → ok=true，旧 readRewardSlots 仍返回数组", async () => {
  const slot = { title: "可领奖励", reward: "10算力", user_act_status: 0, end_time_ms: NOW + 60_000, pc_jump_url: "https://ima.qq.com/claim" }
  const { fetchImpl, calls } = makeFetch((path) => {
    if (path.endsWith("/activity_tab/query_res_slots")) return jsonResponse({ code: 0, slot_data: [slot] })
    throw new Error(`unexpected path ${path}`)
  })
  const detail = await readRewardSlotsDetailed(account("reward-ok"), { now: NOW, fetchImpl, force: true })
  assert.equal(detail.ok, true)
  assert.equal(detail.items.length, 1)
  assert.equal(detail.items[0].title, "可领奖励")
  assert.equal(detail.items[0].reward, 10)
  assert.equal(detail.items[0].status, 0)
  assert.equal(detail.items[0].endTime, NOW + 60_000)
  assert.equal(detail.items[0].jumpUrl, "https://ima.qq.com/claim")
  assert.deepEqual(detail.failedSources, [])
  assert.equal(calls.length, 1)

  const legacy = await readRewardSlots(account("reward-ok-legacy"), { now: NOW, fetchImpl, force: true })
  assert.ok(Array.isArray(legacy))
  assert.equal(legacy.length, 1)
})

test("reward slots detailed：主端点失败回退 NL → ok=true, partial=true, failedSources=[主端点]", async () => {
  const { fetchImpl } = makeFetch((path) => {
    if (path.endsWith("/activity_tab/query_res_slots")) return jsonResponse({ code: 500, msg: "down" }, 500)
    if (path.endsWith("/activity_tab_nl/query_res_slots")) {
      return jsonResponse({ code: 0, slot_data: [{ title: "NL奖励", user_act_status: 0, pc_jump_url: "https://ima.qq.com/nl" }] })
    }
    throw new Error(`unexpected path ${path}`)
  })
  const detail = await readRewardSlotsDetailed(account("reward-fallback"), { now: NOW, fetchImpl, force: true })
  assert.equal(detail.ok, true)
  assert.equal(detail.partial, true)
  assert.equal(detail.items.length, 1)
  assert.equal(detail.items[0].title, "NL奖励")
  assert.equal(detail.failedSources.length, 1)
  assert.ok(detail.failedSources[0].endsWith("/activity_tab/query_res_slots"))
})

test("reward slots detailed：两路全失败 → ok=false, items=[], error；旧 readRewardSlots 返回 []", async () => {
  const { fetchImpl, calls } = makeFetch(() => {
    throw new Error("offline")
  })
  const detail = await readRewardSlotsDetailed(account("reward-fail"), { now: NOW, fetchImpl, force: true })
  assert.equal(detail.ok, false)
  assert.deepEqual(detail.items, [])
  assert.equal(typeof detail.error, "string")
  assert.ok(detail.error.length > 0)
  assert.equal(detail.failedSources.length, 2)
  assert.equal(calls.length, 2)

  const legacy = await readRewardSlots(account("reward-fail-legacy"), { now: NOW, fetchImpl, force: true })
  assert.deepEqual(legacy, [])
})
