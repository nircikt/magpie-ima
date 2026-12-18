// tests/auth-classify.test.mjs —— 「登录失效」与「网络不通」必须分得开
//
// 2026-12-08 实机事故复现：magpie 把 settings.json 的 proxy 注入成 HTTPS_PROXY 给每个
// 插件进程，代理一死，ima 的 refresh 请求发不出去；旧代码把这次失败当成 auth 失败，
// 宿主于是把好账号标成「已退出登录」。下面的用例把这条边界钉住：
//
//   网络/代理不通  → 不报 signIn:"expired"，报可重试错误
//   服务端说不行    → 照旧报 signIn:"expired"，让用户去重登

import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { startMock } from "./mock-ima.mjs"

// 隔离 HOME：插件会往 ~/.cache/magpie/ima 写种子
const TEST_HOME = process.env.MAGPIE_IMA_TEST_HOME || mkdtempSync(join(tmpdir(), "magpie-ima-classify-"))
process.env.USERPROFILE = TEST_HOME
process.env.HOME = TEST_HOME

const mock = await startMock()
process.env.MAGPIE_IMA_HOST = mock.url

const { ImaPlugin } = await import("../index.mjs")
const { ImaError, isAuthFailure } = await import("../src/http.mjs")
const { readModels } = await import("../src/endpoints.mjs")

after(async () => {
  await mock.close()
  try {
    rmSync(TEST_HOME, { recursive: true, force: true })
  } catch {}
})

const cookie = (uid, token = "tok-good") =>
  `PLATFORM=H5; CLIENT-TYPE=256021; WEB-VERSION=5.16.12; IMA-GUID=guid-${uid}; IMA-Q36=${uid}; ` +
  `IMA-UID=${uid}; IMA-TOKEN=${token}; IMA-REFRESH-TOKEN=ref-${uid}; UID-TYPE=2; TOKEN-TYPE=14`

function record(uid, { token = "tok-good", expires = Date.now() + 3600_000, refresh } = {}) {
  return {
    type: "oauth",
    access: JSON.stringify({
      access: token,
      refresh: refresh ?? `ref-${uid}`,
      expires,
      uid,
      guid: uid,
      q36: uid,
      clientType: "256021",
      extensionVersion: "5.16.12",
      cookie: cookie(uid, token),
      source: "qr",
    }),
    refresh: refresh ?? `ref-${uid}`,
    expires,
    accountId: uid,
  }
}

const pluginWith = () =>
  ImaPlugin({ client: { app: { log: () => {} }, auth: { set: async () => {} } }, magpie: { option: () => undefined } })

/** 让 fetch 抛一个和 undici 一模一样的网络错（代理死时真实发生的形状）。 */
async function withDeadProxy(fn) {
  const real = globalThis.fetch
  const boom = () => {
    const err = new TypeError("fetch failed")
    err.cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7897"), { code: "ECONNREFUSED" })
    throw err
  }
  globalThis.fetch = boom
  try {
    return await fn()
  } finally {
    globalThis.fetch = real
  }
}

// ─── 纯判据 ─────────────────────────────────────────────────────────────────

test("isAuthFailure：业务码 41 / 非繁忙 600001、HTTP 401 才算登录失效", () => {
  assert.equal(isAuthFailure(Object.assign(new Error("x"), { code: 41 })), true)
  assert.equal(isAuthFailure(Object.assign(new Error("会话被拒"), { code: 600001 })), true)
  assert.equal(isAuthFailure(Object.assign(new Error("x"), { status: 401 })), true)
  assert.equal(isAuthFailure(new ImaError("ima: 登录过期", { code: 600001, status: 200 })), true)
  assert.equal(isAuthFailure(Object.assign(new Error("服务繁忙，请稍后再试"), { code: 600001 })), false)
  assert.equal(isAuthFailure(new ImaError("ima: 服务繁忙，请稍后再试", { code: 600001, status: 200 })), false)
})

test("isAuthFailure：网络、限流、上游 5xx、403 都不算登录失效", () => {
  assert.equal(isAuthFailure(new ImaError("ima: 连不上", { kind: "network" })), false)
  assert.equal(isAuthFailure(Object.assign(new Error("x"), { code: "ECONNREFUSED" })), false)
  assert.equal(isAuthFailure(new ImaError("ima: 忙", { code: 3, status: 200 })), false)
  assert.equal(isAuthFailure(new ImaError("ima: HTTP 502", { status: 502 })), false)
  assert.equal(isAuthFailure(new ImaError("ima: forbidden", { status: 403 })), false)
  assert.equal(isAuthFailure(null), false)
})

test("网络层失败被包成 ImaError(network)，消息里点明是网络问题而不是登录失效", async () => {
  await withDeadProxy(async () => {
    const err = await readModels(record("u-net"), {}).then(
      () => null,
      (e) => e,
    )
    assert.ok(err, "应当抛错")
    assert.equal(err.kind, "network")
    assert.equal(err.network, true)
    assert.equal(err.auth, false)
    assert.match(err.message, /网络不通|不是登录失效/)
    assert.match(err.message, /ECONNREFUSED/)
  })
})

// ─── 钩子层的报法 ───────────────────────────────────────────────────────────

test("续期时网络不通：auth.refresh 不报 signIn expired（宿主不会把账号标成掉线）", async () => {
  const plugin = await pluginWith()
  await withDeadProxy(async () => {
    const err = await plugin.auth.refresh(record("u-refresh-net", { expires: Date.now() - 1000 })).then(
      () => null,
      (e) => e,
    )
    assert.ok(err, "应当抛错")
    assert.notEqual(err.signIn, "expired")
    assert.equal(err.retryable, true)
    assert.match(err.message, /不是登录失效/)
  })
})

test("续期时网络不通：对话请求报 503 且 signIn=kept，而不是 401 expired", async () => {
  const plugin = await pluginWith()
  const auth = record("u-chat-net", { expires: Date.now() - 1000 })
  const loader = await plugin.auth.loader(async () => auth)
  await withDeadProxy(async () => {
    const res = await loader.fetch(`${mock.url}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "ima/hy3", messages: [{ role: "user", content: "你好" }], stream: true }),
    })
    assert.equal(res.status, 503)
    assert.equal(res.headers.get("X-Magpie-Sign-In"), "kept")
  })
})

test("续期时网络不通：目录退回兜底表，不抛 signIn expired", async () => {
  const plugin = await pluginWith()
  await withDeadProxy(async () => {
    const models = await plugin.provider.models({}, { auth: record("u-models-net", { expires: Date.now() - 1000 }) })
    assert.ok(models && Object.keys(models).length > 0, "应当拿到兜底目录")
  })
})

test("服务端说 refresh_token 不行：照旧报 signIn expired（该重登就重登）", async () => {
  const plugin = await pluginWith()
  mock.state.refreshAuth = "reject"
  try {
    const err = await plugin.auth.refresh(record("u-refresh-dead", { expires: Date.now() - 1000 })).then(
      () => null,
      (e) => e,
    )
    assert.ok(err, "应当抛错")
    assert.equal(err.signIn, "expired")

    const modelsErr = await plugin.provider
      .models({}, { auth: record("u-models-dead", { expires: Date.now() - 1000 }) })
      .then(
        () => null,
        (e) => e,
      )
    assert.ok(modelsErr, "目录应当抛错")
    assert.equal(modelsErr.signIn, "expired")
  } finally {
    mock.state.refreshAuth = "ok"
  }
})
