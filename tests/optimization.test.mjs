import assert from "node:assert/strict"
import { test } from "node:test"
import { mergeFingerprint } from "../src/account.mjs"
import { localImportIssue } from "../src/login-local.mjs"
import { claimDaily, summarizeCheckin } from "../src/activity.mjs"
import { errorResponse } from "../src/chat.mjs"

test("mergeFingerprint：同 UID 复用宿主已验证的 Q36/IUA/cookie，token 用新导入的", () => {
  const imported = {
    access: "new-access",
    refresh: "new-refresh",
    expires: Date.now() + 3600_000,
    uid: "u-same",
    guid: "g-local",
    q36: "old-q36",
    iua: "old-iua",
    cookie: "IMA-UID=u-same; IMA-TOKEN=new-access; IMA-REFRESH-TOKEN=new-refresh",
  }
  const donor = {
    access: "host-access",
    refresh: "host-refresh",
    expires: Date.now() + 3600_000,
    uid: "u-same",
    guid: "g-host",
    q36: "working-q36",
    iua: "working-iua",
    clientType: "256021",
    extensionVersion: "5.16.12",
    cookie: "IMA-UID=u-same; IMA-TOKEN=host-access; IMA-REFRESH-TOKEN=host-refresh; IMA-Q36=working-q36; IMA-IUA=working-iua",
  }
  const merged = mergeFingerprint(imported, donor)
  assert.equal(merged.access, "new-access")
  assert.equal(merged.refresh, "new-refresh")
  assert.equal(merged.q36, "working-q36")
  assert.equal(merged.iua, "working-iua")
  assert.match(merged.cookie, /IMA-TOKEN=new-access/)
  assert.match(merged.cookie, /IMA-REFRESH-TOKEN=new-refresh/)
  assert.match(merged.cookie, /IMA-Q36=working-q36/)
  assert.equal(mergeFingerprint(imported, { ...donor, uid: "other" }), imported, "不同 UID 不串指纹")
})

test("localImportIssue：区分 profile 未登录、token 过期、refresh 失效、指纹不匹配、网络抖动", () => {
  assert.match(localImportIssue(null), /profile 未登录/)
  assert.match(localImportIssue({ access: "a", refresh: "", expires: 0 }, { auth: true }), /没有 refresh_token/)
  assert.match(localImportIssue({ access: "a", refresh: "r" }, { auth: true }), /refresh 续期失败/)
  assert.match(localImportIssue({ access: "a", refresh: "r" }, { refused: true }), /Q36\/IUA.*不匹配/)
  assert.match(localImportIssue({ access: "a", refresh: "r" }, { network: true }), /网络不通/)
  assert.match(localImportIssue({ access: "a", refresh: "r", q36: "", iua: "i" }), /缺少 IMA-Q36/)
  assert.match(localImportIssue({ access: "a", refresh: "r", q36: "q", iua: "" }), /缺少 IMA-IUA/)
  assert.equal(localImportIssue({ access: "a", refresh: "r", q36: "q", iua: "i" }), "")
})

test("签到状态机矩阵：流水/日历/claim 各分支都有确定 outcome", () => {
  const now = Date.now()
  const today = { day: "今日", status: 4, button: "已领取", reward: 50, rewardText: "50算力" }
  const claimable = { day: "今日", status: 3, button: "签到", reward: 50, rewardText: "50算力" }
  const expired = { day: "今日", status: 1, button: "已过期", reward: 50, rewardText: "50算力" }
  const cases = [
    ["流水已到账", { grants: [{ title: "每日登录福利", amount: 50, ts: now }] }, "done", 0],
    ["claim already 1002", { claim: { ok: false, already: true, code: 1002, message: "today already checked in" } }, "done", 1002],
    ["claim ok", { claim: { ok: true, credit: 50, env: { code: 0 } } }, "claimed", 0],
    ["claim 403", { claim: { ok: false, refused: true, code: 403 }, activity: { ok: true, today: claimable } }, "failed", 403],
    ["日历已领", { activity: { ok: true, today } }, "done", null],
    ["日历已过期", { activity: { ok: true, today: expired } }, "ineligible", null],
    ["可领但没执行", { activity: { ok: true, today: claimable } }, "failed", null],
    ["日历没有今天", { activity: { ok: true, today: null, claimable: [] } }, "failed", null],
    ["日历读不到", { activity: { ok: false, error: "boom" } }, "failed", null],
    ["claim 未知结果", { claim: { ok: false, ambiguous: true, message: "结果未知" }, activity: { ok: true, today: claimable } }, "failed", null],
  ]
  for (const [name, input, outcome, code] of cases) {
    const r = summarizeCheckin({ ...input, now })
    assert.equal(r.outcome, outcome, name)
    if (code !== null) assert.equal(r.code, code, name)
    if (outcome === "failed") {
      assert.equal(r.until, undefined, `${name}: 失败不锁次日`)
      assert.doesNotMatch(r.message, /只允许官方|只放官方/)
    }
  }
})

test("claimDaily 矩阵：成功/重复/真失败/403 分类", async () => {
  const account = { access: "a", uid: "u", q36: "q", iua: "i", expires: Date.now() + 3600_000 }
  const mk = (status, body) => async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  const ok = await claimDaily(account, { fetchImpl: mk(200, { code: 0, reward_received: 50, msg: "ok" }) })
  assert.equal(ok.ok, true)
  assert.equal(ok.credit, 50)
  const dup = await claimDaily(account, { fetchImpl: mk(200, { code: 1002, msg: "today already checked in" }) })
  assert.equal(dup.already, true)
  assert.equal(dup.code, 1002)
  const fail = await claimDaily(account, { fetchImpl: mk(200, { code: 2001, msg: "今日已领取失败" }) })
  assert.equal(fail.already, undefined)
  assert.equal(fail.ok, false)
  const refused = await claimDaily(account, { fetchImpl: async () => new Response("forbidden", { status: 403 }) })
  assert.equal(refused.refused, true)
  assert.equal(refused.code, 403)
})

test("errorResponse：结构化 error.code 同时进 JSON 和响应头", async () => {
  const res = errorResponse(402, "Copilot 不可用", { code: 300104, signIn: "kept" })
  assert.equal(res.headers.get("X-Magpie-Error-Code"), "300104")
  assert.equal(res.headers.get("X-Magpie-Plugin-Code"), "IMA_COPILOT_DENIED")
  const body = (await res.json()).error
  assert.equal(body.code, 300104)
  assert.equal(body.plugin_code, "IMA_COPILOT_DENIED")
  assert.equal(body.upstream_code, 300104)
  assert.equal(body.retryable, false)
})
