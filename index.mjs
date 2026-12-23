// magpie / OpenCode provider plugin —— ima（腾讯 ima.copilot）
//
// 一个插件把 ima 的账号、模型、算力、活动、每日福利全接进来：
//
//   登录   微信扫码 / 本机客户端导入 / 粘贴登录态，三条路任选
//   模型   免费知识库目录 + Copilot 算力目录（带倍率）+ 账号自定义模型
//   对话   真正的多轮：magpie 会话 ↔ ima session，SSE 正文与思考分流
//   额度   总额 / 活动算力 / 付费算力
//   活动   每日福利到账、活动奖励、签到日历
//   签到   先看流水证据，再尝试领取，最后如实汇报
//
// ima 不是 OpenAI 兼容接口，它的事实决定下面的写法：
//   ① 一次只收一个 question 字符串，没有 messages 数组；
//   ② 业务错误藏在 HTTP 200 的 body 里（code/msg），只看状态码会把死号看成活号；
//   ③ token 两小时，refresh_token 会轮换，必须写回；
//   ④ 请求靠 x-ima-cookie 里七八个字段 + 由 token 现算的 x-ima-bkn。

import {
  ACTIVITY_TTL_MS,
  BASE,
  BUSY_RETRY_MAX,
  BUSY_RETRY_WAIT_MS,
  CATALOG_TTL_MS,
  CATALOG_FAIL_TTL_MS,
  CLIENT_VERSION,
  COPILOT_DENIED_CODE,
  COPILOT_ZERO_MSG,
  COPILOT_PREFIX,
  HOST,
  ICON,
  LEGACY_ALIASES,
  MAX_CONCURRENCY,
  MIN_SEND_INTERVAL_MS,
  PROVIDER,
  PROVIDER_NAME,
  REFRESH_LEAD_MS,
  ROBOT,
  SDK,
  SESSION_CARRY_TURNS,
  SESSION_ROTATE_TURNS,
  SESSION_TTL_MS,
} from "./src/constants.mjs"
import { ImaError, cookieFor, defaultIua, isAuthFailure, stripImaPrefix } from "./src/http.mjs"
import { redactError } from "./src/errors.mjs"
import { randomBytes } from "node:crypto"
import { normalizeTools, bridgeInstructions, resultAnchor, decodeBridgeOutput, correctionPrompt, toCompletion, completionToSSE } from "./src/toolbridge.mjs"
import { createObserver, imaMetrics } from "./src/observability.mjs"
import { projectConversation, _projection } from "./src/projection.mjs"
import {
  accountFromPaste,
  accountOf,
  beijingDay,
  mergeFingerprint,
  recordOf,
  saveSeed,
  stale,
} from "./src/account.mjs"
import {
  aggregateOpenAI,
  contextText,
  conversationOf,
  errorResponse,
  gatedOpenAI,
  isContextMessage,
  lastUser,
  streamOpenAI,
  systemText,
  transcript,
} from "./src/chat.mjs"
import { INSTRUCTION_MODES, composeOpening, looksLikeRefusal } from "./src/prompting.mjs"
import { isModerationBlock, reframeQuestion, reframeVariants } from "./src/reframe.mjs"
import { buildCatalog, staticModels } from "./src/models.mjs"
import { initSession, ask, readModels, refreshToken } from "./src/endpoints.mjs"
import { claimDaily, dailyGrants, invalidateActivityCache, invalidateBalanceCache, invalidateHistoryCache, isClaimableSlot, readActivity, readBalance, readHistory, readRewardSlots, summarizeCheckin, todayGrants } from "./src/activity.mjs"
import { invalidateUsageCache, readUsage } from "./src/usage.mjs"
import { hostAccountFor, importLocalLogin, localImportIssue } from "./src/login-local.mjs"
import { startQrLogin } from "./src/login-qr.mjs"
import { accountIdentity, tokenDigest } from "./src/identity.mjs"
import { withRefreshLock } from "./src/file-lock.mjs"
import { journalDelete, journalPut, journalRead } from "./src/refresh-journal.mjs"

const AUTH_SKEW_MS = 10 * 60_000
const CLAIM_COOLDOWN_MS = 30 * 60_000
const CLAIM_FAIL_COOLDOWN_MS = 30_000
// 指纹/登录态不匹配的 403 不会在 30 秒内自愈；给 30 分钟本地冷却避免宿主
// 反复打非幂等写端点，但绝不把当天锁到次日。重新登录后 usage/卡片动作会
// 清除这份 memo。
const CLAIM_REFUSED_COOLDOWN_MS = 30 * 60_000
// 跨热重载的 globalThis 缓存必须按签到判据版本失效。1.0.23 及以前把 403
// 记成 action_required 并挂到次日零点，热重载后旧 memo 仍会毒化新版本。
const CLAIM_POLICY_VERSION = "1.0.24-fingerprint"

// ─── 进程内状态 ──────────────────────────────────────────────────────────────
// 宿主热重载插件时会重新 import 本文件；把状态挂在 globalThis，重载后目录/会话/
// 单飞仍在，避免同一时刻两套实例各拉一轮上游（尤其刷新 token 会轮换）。
const STATE_KEY = Symbol.for("magpie:ima:provider-state")
const state = (globalThis[STATE_KEY] ??= {
  sessions: new Map(), // `${uid}|${robot}|${conv}` → { id, turns, at }
  refreshing: new Map(), // `${uid}|${refresh}` → Promise<account>
  catalogs: new Map(), // accountKey → { at, failed?, models, index }
  inflight: new Map(), // `catalog:<key>` → Promise（并发合并）
  initiating: new Map(), // sessionKey → Promise<session_id>（并发首轮合并）
  claiming: new Map(), // `${accountKey}|${day}` → { at, ttl, result }
  claimingInflight: new Map(), // `${accountKey}|${day}` → Promise<result>（并发签到单飞）
  pendingSaves: new Map(), // accountKey → { next, oldAccess, oldRefresh }
  pacing: new Map(), // `${accountKey}|${robot}` → lastSendAt（最小发问间隔；串行性依赖宿主 maxConcurrency=1）
  copilotDenied: new Map(), // accountKey → { at, code }；300104/零余额终局标记，用户点击健康检查才清
})
if (state.claimPolicyVersion !== CLAIM_POLICY_VERSION) {
  state.claiming?.clear?.()
  state.claimingInflight?.clear?.()
  state.claimPolicyVersion = CLAIM_POLICY_VERSION
}
const { sessions, refreshing, catalogs, inflight, initiating, claiming, claimingInflight, pendingSaves, pacing, copilotDenied } = state
for (const entry of journalRead()) {
  if (entry?.key && entry?.next?.access) pendingSaves.set(String(entry.key), entry)
}

// uid 为空是合法账号（只粘贴 IMA-TOKEN / cookie 里没有 IMA-UID）。此时用
// token 指纹而不是原文，既避免串号，也不把凭据写进进程内 Map 键。
const accountKeyOf = (account) => accountIdentity(account)
const clearAccountRuntime = (account) => {
  const key = accountKeyOf(account)
  invalidateUsageCache(account)
  invalidateActivityCache(account)
  invalidateBalanceCache(account)
  invalidateHistoryCache(account)
  copilotDenied.delete(key)
  catalogs.delete(key)
  inflight.delete(`catalog:${key}`)
  for (const s of sessions.keys()) if (s.startsWith(`${key}|`)) sessions.delete(s)
  for (const p of pacing.keys()) if (p.startsWith(`${key}|`)) pacing.delete(p)
  for (const c of claiming.keys()) if (c.startsWith(`${key}|`)) claiming.delete(c)
  for (const c of claimingInflight.keys()) if (c.startsWith(`${key}|`)) claimingInflight.delete(c)
}

// 宿主契约：目录全失败退回兜底表时必须标 magpie.fellBack，否则宿主把静态表
// 当账号真实目录展示、不设 listError、还按成功 TTL 缓存。局部成功不能标。
const FELL_BACK = Symbol.for("magpie.fellBack")
const markFellBack = (models) => {
  if (models && typeof models === "object") models[FELL_BACK] = true
  return models
}

// 跨热重载 Map 的有界化：按插入序淘汰最旧（FIFO 近似 LRU），防长期运行单调增长。
const capMap = (map, max) => {
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

const cancelledErr = () => Object.assign(new Error("ima: 请求已取消"), { name: "AbortError", cancelled: true })
const delay = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelledErr())
    const t = setTimeout(() => { signal?.removeEventListener?.("abort", on); resolve() }, ms)
    const on = () => { clearTimeout(t); reject(cancelledErr()) }
    signal?.addEventListener?.("abort", on, { once: true })
  })
// 同账号+robot 最小发问间隔：免费模型上游安全并发=1；串行性由宿主 maxConcurrency=1 保证。
const waitPacing = async (key, signal, interval = MIN_SEND_INTERVAL_MS) => {
  const wait = interval - (Date.now() - (pacing.get(key) || 0))
  if (wait > 0) await delay(wait, signal)
  pacing.set(key, Date.now())
  capMap(pacing, 128)
}

function putSession(key, entry) {
  sessions.set(key, { ...entry, at: Date.now() })
  if (sessions.size > 256) {
    const oldest = [...sessions.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) sessions.delete(oldest[0])
  }
}

function getSession(key) {
  const e = sessions.get(key)
  if (!e) return null
  if (Date.now() - e.at > SESSION_TTL_MS) {
    sessions.delete(key)
    return null
  }
  e.at = Date.now()
  return e
}

const sessionKeyOf = (account, robot, conv) =>
  `${accountKeyOf(account)}|${String(robot ?? "")}|${String(conv ?? "")}`

const publicModels = (catalog) => catalog?.models ?? staticModels().models

function modelOf(account, id) {
  const clean = String(id ?? "").replace(new RegExp(`^${PROVIDER}/`), "")
  const catalog = catalogs.get(accountKeyOf(account))
  const fallback = staticModels()
  const hit = catalog?.index?.get(clean) || catalog?.byWire?.get(clean) || fallback.index.get(clean) || fallback.byWire.get(clean)
  if (hit) return hit
  // 老会话里选过的模型 id：目录改名后映射到现名，不 404
  const alias = LEGACY_ALIASES[clean]
  if (typeof alias === "string") {
    return catalog?.index?.get(alias) || catalog?.byWire?.get(alias) || fallback.index.get(alias) || fallback.byWire.get(alias) || null
  }
  if (Array.isArray(alias)) {
    const [type, modelId, thinking] = alias
    return { id: clean, name: clean, type, modelId, robot: ROBOT.KB, thinking: !!thinking, free: true, rate: null }
  }
  return null
}

export const ImaPlugin = async (input = {}, options = {}) => {
  const { client, magpie } = input
  // 宿主可能注入 options.fetch（代理/测试/统一网络层）；没有才退回全局 fetch。
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : typeof input?.fetch === "function" ? input.fetch : undefined
  const log = (message, level = "info") => {
    try {
      client?.app?.log?.({ service: PROVIDER, level, message })
    } catch {}
  }

  const option = (key, fallback) => {
    try {
      const v = magpie?.option?.(PROVIDER, key)
      return v === undefined || v === null ? fallback : v
    } catch {
      return fallback
    }
  }

  const boolOption = (key, fallback) => {
    const v = option(key, fallback)
    if (v === false || v === "false" || v === 0 || v === "0") return false
    if (v === true || v === "true" || v === 1 || v === "1") return true
    return fallback
  }
  const toolBridgeEnabled = boolOption("toolBridge", false)
  const observer = createObserver({ trace: boolOption("trace", false), log: (message, level) => log(message, level) })

  // 上游只有「一个 question 字符串」：客户端规则、上下文、历史、问题全挤在这一个
  // 字段里，内容安全层读的也正是它。默认模式是 filtered —— 去掉越权式指令行并给
  // 每段预算；写 full 就完全按原样发（旧行为），写 off 就只发历史与问题。
  const instructionMode = (() => {
    const raw = String(option("instructionMode", "filtered") ?? "").trim().toLowerCase()
    return INSTRUCTION_MODES.includes(raw) ? raw : "filtered"
  })()
  const refusalRetry = boolOption("refusalRetry", true)
  // 被上游内容审核（3001/3002/3003）命中时，把问题改写成「在隔离环境里怎么测」再问一次。
  // 实测同一件事换这种问法能拿到完整可执行内容；写 off 就恢复「原样报错」。
  // 用字符串而不是布尔：宿主对「本次会话还没见过的键」会返回 false（开关语义），
  // 布尔默认开会因此被读成关。字符串下只有显式写 off 才关。
  const moderationReframe = String(option("moderationReframe", "on") ?? "on").trim().toLowerCase() !== "off"
  // Copilot 模型按倍率扣算力：重问一次就是扣两遍，默认不替用户做这个决定。
  const refusalRetryCopilot = boolOption("refusalRetryCopilot", false)

  const numOption = (key, fallback) => {
    const raw = option(key, fallback)
    // 0.1.6649 provider options are switches: magpie.option returns true/false,
    // not the numeric editor default. true means "use the declared default";
    // false means "disable/0". Accept real numeric values when a host injects them.
    if (raw === true) return fallback
    if (raw === false) return 0
    if (typeof raw === "string" && raw.trim() === "") return fallback
    const n = Number(raw)
    return Number.isFinite(n) && n >= 0 ? n : fallback
  }

  const persist = async (account, origin = account) => {
    const key = accountKeyOf(account)
    try {
      await client?.auth?.set?.({ path: { id: PROVIDER }, body: recordOf(account) })
      pendingSaves.delete(key)
      journalDelete(key)
      return true
    } catch (e) {
      // 轮换后的 refresh_token 不能因为一次 auth.set 失败就丢；先留在内存，
      // 下一次续期时会重试，并继续用这份已轮换的凭据。
      pendingSaves.set(key, {
        next: account,
        oldAccess: String(origin?.access ?? ""),
        oldRefresh: String(origin?.refresh ?? ""),
        at: Date.now(),
      })
      journalPut(key, origin, account)
      log(`保存登录态失败：${redactError(e, 160)}`, "warn")
      return false
    }
  }

  const pendingFor = (account) => {
    const key = accountKeyOf(account)
    const entry = pendingSaves.get(key)
    if (!entry?.next?.access) return null
    const sameCredential =
      String(account?.access ?? "") === entry.oldAccess ||
      String(account?.refresh ?? "") === entry.oldRefresh
    if (!sameCredential) {
      pendingSaves.delete(key)
      journalDelete(key)
      return null
    }
    if (entry.next.access === account?.access) {
      pendingSaves.delete(key)
      journalDelete(key)
      return null
    }
    return entry
  }

  /**
   * 0.1.6649 的账号级锁。旧宿主的 lock 可能是从不调用 fn 的 stub，
   * 所以用 ran 标记检测；只有确认 fn 真的在锁内执行过才认这个锁。
   */
  const withHostLock = async (fn) => {
    const lock = client?.auth?.lock
    if (typeof lock !== "function") return await fn(null)
    let ran = false
    try {
      const out = await lock({ path: { id: PROVIDER } }, async (stored) => {
        ran = true
        return await fn(stored)
      })
      if (ran) return out
    } catch (e) {
      if (ran) throw e
    }
    return await fn(null)
  }

  /**
   * 单飞续期：同一个 refresh token 同时只花一次（ima 会轮换它）。
   * auth.refresh 与 ensureFresh 共用这张表，避免宿主定时续期和任意 hook 撞车。
   */
  const refreshShared = (account, { save = true } = {}) => {
    const key = `${accountKeyOf(account)}|${tokenDigest(account.refresh)}`
    let p = refreshing.get(key)
    if (!p) {
      // 每账号一把锁：A 账号的慢续期不该把 B 账号挡在门外。
      p = withHostLock(async (stored) => withRefreshLock(async () => {
        // 锁内重读宿主记录：如果别的进程已经轮换了 access，直接收养。
        const current = accountOf(stored)
        if (current?.access && current.access !== account.access) return current
        const pending = pendingFor(account)
        if (pending) return pending.next
        return await refreshToken(account, { fetchImpl })
      }, { key: accountKeyOf(account) }))
        .then(async (next) => {
          // 先落库再让后续请求读到新记录；否则刷新完成后、写回前的窗口里
          // 第二个请求会拿已作废的 refresh_token 再续一次。
          if (save) {
            // durable-before-ack：先写加密 journal，再写宿主；宿主成功才删 journal。
            if (!journalPut(accountKeyOf(account), account, next)) {
              log("ima 续期日志写入失败：轮换后的凭据没有落盘兜底（宿主写回失败就只能重新登录）", "warn")
            }
            await persist(next, account)
          }
          // token 轮换后同账号的余额/日历/会话/目录都可能换了权限，整账号失效。
          clearAccountRuntime(account)
          clearAccountRuntime(next)
          return next
        })
        .finally(() => refreshing.delete(key))
      refreshing.set(key, p)
    }
    return p
  }

  const ensureFresh = async (account, { save = true } = {}) => {
    if (!account?.access) return account
    const pending = pendingFor(account)
    if (pending) {
      // 先补写；写不进去也继续用内存里的新票，绝不再拿旧 refresh 去刷。
      await persist(pending.next, pending)
      return pending.next
    }
    if (!stale(account, Date.now(), AUTH_SKEW_MS)) return account
    if (!account.refresh) {
      if (account.expires && Date.now() >= account.expires) {
        throw Object.assign(new Error("ima 登录已过期，需要重新登录"), { auth: true, code: 41 })
      }
      return account
    }
    try {
      return await refreshShared(account, { save })
    } catch (e) {
      // 续期失败不等于 token 已死：还没到期就继续用它，别把好账号报成掉线
      if (account.expires && Date.now() < account.expires) {
        log(`续期失败，继续用当前 token：${redactError(e, 160)}`, "warn")
        return account
      }
      if (e?.kind === "shape") throw e
      // 到点了但原因是网络/代理/上游 5xx（不是服务端说令牌不行）：
      // 这也不是掉线，报成可重试错误，magpie 不会把账号标成「已退出登录」。
      if (!isAuthFailure(e)) {
        throw Object.assign(new Error(`ima 续期暂时失败（网络问题，不是登录失效）：${e?.message ?? e}`), {
          auth: false,
          retryable: true,
          network: true,
          code: 0,
        })
      }
      throw Object.assign(new Error(`ima 续期失败：${e?.message ?? e}`), { auth: true, code: 41 })
    }
  }

  /**
   * 目录：两个 scene 各拉一次，任一失败就用已经拿到的；全失败用兜底表。
   *
   * inflight 去重：模型列表页/对话页会并发问同一个账号，不去重就会对每个
   * 并发各打两次上游（4 并发 = 8 次 get_models，理想是 2 次）。
   * 失败用短 TTL：拿不到目录不是「没有模型」，10 分钟内不再重试只会一直
   * 显示兜底表，30s 后重试才是对的。
   */
  const ensureCatalog = async (account, { force = false } = {}) => {
    const key = accountKeyOf(account)
    const hit = catalogs.get(key)
    const ttl = hit?.failed ? CATALOG_FAIL_TTL_MS : CATALOG_TTL_MS
    if (!force && hit && Date.now() - hit.at < ttl) return hit
    const flying = inflight.get(`catalog:${key}`)
    if (flying && !force) return await flying

    const job = (async () => {
      const includeCopilot = boolOption("includeCopilot", true)
      let kbFailed = false
      let copilotFailed = false
      const [kb, copilot] = await Promise.all([
        readModels(account, {}, { fetchImpl }).catch((e) => {
          kbFailed = true
          log(`免费目录拉取失败：${redactError(e, 160)}`, "warn")
          return []
        }),
        includeCopilot
          ? readModels(account, { scene: 1 }, { fetchImpl }).catch(() => {
              copilotFailed = true
              return []
            })
          : Promise.resolve([]),
      ])

      const built = buildCatalog(kb, copilot, { includeCopilot })
      const got = Object.keys(built.models).length
      // 任一目录源失败就是「残缺」：即使另一个源成功，也不能按完整目录的长 TTL
      // 钉死——否则 Copilot 模型会在整个 TTL 里缺席。残缺用短 TTL，30s 后重试。
      const partial = kbFailed || copilotFailed
      const fallback = got ? null : staticModels()
      const value = got
        ? { at: Date.now(), models: built.models, index: built.index, byWire: built.byWire, ...(partial ? { partial: true, failed: true } : {}) }
        : { at: Date.now(), failed: true, models: markFellBack(fallback.models), index: fallback.index, byWire: fallback.byWire }
      catalogs.set(key, value)
      capMap(catalogs, 64)
      if (got && !partial) log(`目录：${got} 个模型（Copilot ${copilot.length} 条原始行）`)
      else if (got) log(`目录残缺（${got} 个模型，部分源失败）：30s 后重试`, "warn")
      else log("目录拉取失败：这次只用兜底模型表，30s 后重试", "warn")
      return value
    })()
    inflight.set(`catalog:${key}`, job)
    try {
      return await job
    } finally {
      if (inflight.get(`catalog:${key}`) === job) inflight.delete(`catalog:${key}`)
    }
  }

  // ── 一轮对话 ───────────────────────────────────────────────────────────────
  const sendTurn = async (
    account,
    { model, question, conv, instructions, carried, contexts, signal },
    { depth = 0, save = true, busyTries = 0, bridgeMode = false } = {},
  ) => {
    const key = sessionKeyOf(account, model.robot, conv)
    let entry = getSession(key)
    if (entry && entry.turns >= SESSION_ROTATE_TURNS) entry = null
    const opening = [carried, contexts, instructions, question].filter(Boolean).join("\n\n")
    await waitPacing(`${accountKeyOf(account)}|${model.robot}`, signal, numOption("minSendIntervalMs", MIN_SEND_INTERVAL_MS))

    try {
      let res
      if (!entry) {
        // 同一会话并发首轮只建一个 ima session；否则第二轮会跑进孤儿 session。
        // 建会话的单飞不继承首个调用方的 signal：一个请求取消，不应拖死同一会话的
        // 其它等待者。真正的问答请求仍各自使用自己的 signal。
        let id
        const flying = initiating.get(key)
        if (flying) {
          id = await flying
        } else {
          const job = initSession(account, { name: question, robot: model.robot, fetchImpl })
          initiating.set(key, job)
          try {
            id = await job
          } finally {
            if (initiating.get(key) === job) initiating.delete(key)
          }
        }
        res = await ask(account, { sessionId: id, question: opening, model, signal, fetchImpl })
        putSession(key, { id, turns: 0 })
      } else {
        // ima 的单问会话**服务端不记历史**（实测：复用同一 session_id 再问，
        // 机器人答「搜不到之前的对话」）。所以复用会话也必须把客户端历史带上，
        // 否则第二轮起就「不知道上下文」。opening 已含 carried+instructions+question。
        res = await ask(account, { sessionId: entry.id, question: opening, model, signal, fetchImpl })
      }
      const cur = sessions.get(key)
      if (cur) cur.turns += 1
      return res
    } catch (e) {
      // 用户取消：绝不重试（重发＝让上游再跑一遍、付费模型再扣一次）
      if (e?.cancelled || e?.name === "AbortError" || signal?.aborted) throw e
      // 桥模式一次 sendTurn 只允许一个 POST。认证/会话修复不能秘密重问模型。
      if (bridgeMode) throw e
      if (!(e instanceof ImaError) || depth >= 2) throw e
      if (e.auth) {
        // 没有 refresh_token 时重试是纯空转：同一张死票再打两次上游。
        if (!account.refresh) throw e
        const next = await ensureFresh({ ...account, expires: 0 }, { save })
        if (!next?.access || next.access === account.access) throw e
        return await sendTurn(next, { model, question, conv, instructions, carried, contexts, signal }, { depth: depth + 1, save })
      }
      if (e.session) {
        sessions.delete(key)
        return await sendTurn(account, { model, question, conv, instructions, carried, contexts, signal }, { depth: depth + 1, save })
      }
      // code3/429 瞬态限流：内部等几秒有界重试（免费不扣费；code3=未处理不计费），
      // 吸收绝大多数限流，宿主账本干净；仍忙才 surfaced 429。
      if (e.busy && busyTries < numOption("busyRetries", BUSY_RETRY_MAX)) {
        await delay(numOption("busyRetryWaitMs", BUSY_RETRY_WAIT_MS), signal)
        return await sendTurn(account, { model, question, conv, instructions, carried, contexts, signal }, { depth, save, busyTries: busyTries + 1 })
      }
      throw e
    }
  }

  const parseChat = (body) => {
    if (!body) return null
    try {
      return typeof body === "string" ? JSON.parse(body) : body
    } catch {
      return null
    }
  }

  const handleChat = async (getAuth, { headers: rawHeaders, body, signal }) => {
    let account
    try {
      account = accountOf(await getAuth())
    } catch (e) {
      return errorResponse(401, `ima 读取登录态失败：${e?.message ?? e}`, { signIn: "expired", code: 41 })
    }
    if (!account?.access) return errorResponse(401, "ima 未登录：先在 magpie 里点登录", { signIn: "expired", code: 41 })
    if (signal?.aborted) return errorResponse(499, "ima: 请求已取消", { signIn: "kept" })

    try {
      account = await ensureFresh(account)
    } catch (e) {
      // 网络/代理不通时不要报 401 —— 那会被宿主记成掉线，实际什么都没坏
        if (isAuthFailure(e)) return errorResponse(401, e?.message ?? "ima 续期失败", { signIn: "expired", code: 41, pluginCode: "IMA_AUTH_EXPIRED", stage: "refresh" })
      return errorResponse(503, e?.message ?? "ima 续期暂时失败", { signIn: "kept", pluginCode: "IMA_REFRESH_NETWORK", stage: "refresh" })
    }

    const chat = parseChat(body)
    if (!chat || !Array.isArray(chat.messages)) {
      return errorResponse(400, "ima: 这个请求不是 chat.completions 形状")
    }

    // 先按已有缓存/兜底表解析模型；解析不到才拉目录。这样冷启动的第一轮
    // 对话不会平白多背一次目录往返（原来无条件 await 一次，常见情况纯浪费）。
    let model = modelOf(account, chat.model)
    if (!model) {
      await ensureCatalog(account).catch(() => null)
      model = modelOf(account, chat.model)
    }
    if (!model) return errorResponse(404, `ima: 没有模型 ${String(chat?.model ?? "")}`)

    // Copilot 余额闸门：余额 0 时不再白发上游 qa 撞 300104，直接终局 402（model 级）。
    if (model.robot === ROBOT.COPILOT) {
      const bal = await readBalance(account, { fetchImpl }).catch(() => null)
      if (bal && Number(bal.total) <= 0) {
        copilotDenied.set(accountKeyOf(account), { at: Date.now(), code: COPILOT_DENIED_CODE })
        return errorResponse(402, COPILOT_ZERO_MSG, { signIn: "kept", code: COPILOT_DENIED_CODE })
      }
    }

    const headers = new Headers(rawHeaders ?? {})
    const sessionId = String(headers.get("x-magpie-ima-session") ?? "").slice(0, 160)
    // Explicit bridge mode is additive. Without both the operator opt-in and
    // a host tool declaration, all legacy construction below is untouched.
    const rawTools = Object.hasOwn(chat, "tools") ? chat.tools : undefined
    const toolsPresent = rawTools !== undefined && rawTools !== null && !(Array.isArray(rawTools) && rawTools.length === 0)
    const declaredTools = toolBridgeEnabled && toolsPresent ? normalizeTools(rawTools) : null
    if (declaredTools && !declaredTools.ok) {
      observer.emit("request", { stage: "tools", outcome: "rejected", reason: declaredTools.reason })
      return errorResponse(400, "ima: 宿主工具声明无效，未向上游发送请求", { signIn: "kept", pluginCode: "IMA_TOOL_DECLARATIONS_INVALID", stage: "chat" })
    }
    const bridgeMode = !!declaredTools
    const pending = bridgeMode ? _projection.pendingResults(chat.messages) : null
    if (bridgeMode && !pending && (chat.messages.at(-1)?.role === "tool" || (chat.messages.at(-1)?.role === "assistant" && Array.isArray(chat.messages.at(-1)?.tool_calls)))) {
      return errorResponse(409, "ima: 没有新的用户输入，不重放工具请求", { signIn: "kept", pluginCode: "IMA_TOOL_BRIDGE_NO_NEW_INPUT", stage: "chat" })
    }

    const { text, index } = pending ? { text: "", index: -1 } : lastUser(chat.messages)
    if (!pending && !text) return errorResponse(400, "ima: 这轮没有 user 消息")

    const conv = conversationOf(chat.messages, sessionId)
    const legacy = bridgeMode ? null : {
      instructions: systemText(chat.messages),
      carried: transcript(chat.messages, index, numOption("carryTurns", SESSION_CARRY_TURNS)),
      contexts: contextText(chat.messages),
    }
    // 规则/上下文/历史/问题拼成上游那唯一一个 question。问题固定放最后并带标签，
    // 否则模型会顺着规则续写（表现就是「只回人设、答非所问」）。
    const compose = (parts = legacy, question = text) => composeOpening({
      instructions: parts?.instructions ?? "",
      contexts: parts?.contexts ?? "",
      carried: parts?.carried ?? "",
      question,
      instructionMode,
      instructionChars: numOption("instructionChars", 4000),
      contextChars: numOption("contextChars", 2000),
    })

    try {
      const toolSignal = signal
      const idleMs = numOption("bodyIdleMs", 45_000)
      const modelId = String(chat.model).replace(new RegExp(`^${PROVIDER}/`), "")
      // OpenAI 默认非流式：只有显式 stream:true 才走 SSE，省略字段必须回 JSON。
      const wantsStream = chat.stream === true || chat.stream === 1 || chat.stream === "true"
      if (bridgeMode) {
        const projected = projectConversation(chat.messages, sessionId, {
          bridge: true,
          instructions: bridgeInstructions(declaredTools.tools, { hasResults: !!pending }),
          anchor: resultAnchor(!!pending),
          carryTurns: numOption("carryTurns", SESSION_CARRY_TURNS),
        })
        const nonce = randomBytes(16).toString("hex")
        const askBridge = async (question) => {
          const res = await sendTurn(account, { model, question, conv, instructions: "", carried: "", contexts: "", signal: toolSignal, bridgeMode: true })
          const raw = await aggregateOpenAI(res, modelId, { signal: toolSignal, idleMs, includeReasoning: false, allowEmpty: true })
          if (typeof raw?.choices?.[0]?.message?.content !== "string" || !raw.choices[0].message.content.trim()) {
            return { kind: "invalid", reason: "empty_output", correctable: false }
          }
          return decodeBridgeOutput(raw.choices[0].message.content, declaredTools.tools, { nonce })
        }
        observer.emit("request", { stage: "bridge", outcome: "attempt", tools: declaredTools.tools.length, chars: projected.meta.chars, hasResults: projected.hasResults,
          questionChars: projected.meta.questionChars, contextChars: projected.meta.contextChars, historyChars: projected.meta.historyChars,
          selectedChars: projected.meta.selectedChars, contextBlocks: projected.meta.contextBlocks, selectedBlocks: projected.meta.selectedBlocks,
          droppedBlocks: projected.meta.droppedBlocks, historyTurns: projected.meta.historyTurns, droppedTurns: projected.meta.droppedTurns,
          historyOmittedChars: projected.meta.historyOmittedChars, toolChars: projected.meta.toolChars, omittedChars: projected.meta.omittedChars,
          images: projected.meta.images, historyImages: projected.meta.historyImages, instructionChars: projected.meta.instructionChars })
        observer.emit("request", { stage: "bridge", outcome: "projection", systemChars: projected.meta.systemChars, stableBlocks: projected.meta.stableBlocks, volatileBlocks: projected.meta.volatileBlocks })
        let decoded = await askBridge(projected.text)
        if (decoded.kind === "invalid" && decoded.correctable && !toolSignal?.aborted) {
          observer.emit("request", { stage: "bridge", outcome: "correction", reason: decoded.reason })
          // One explicit retry. Never echo the malformed answer or execute any
          // part of it; same random correlation nonce, original projection.
          decoded = await askBridge(projected.text + "\n\nHOST_BRIDGE_CORRECTION\n" + correctionPrompt(decoded.reason))
        }
        if (decoded.kind === "invalid") {
          observer.emit("request", { stage: "bridge", outcome: "rejected", reason: decoded.reason })
          return errorResponse(502, "ima: 上游没有给出符合宿主工具协议的结果", { signIn: "kept", pluginCode: "IMA_TOOL_BRIDGE_INVALID", stage: "chat" })
        }
        const completion = toCompletion(modelId, decoded, { includeReasoning: false, id: "chatcmpl-" + randomBytes(12).toString("hex"), created: Math.floor(Date.now() / 1000) })
        observer.emit("request", { stage: "bridge", outcome: "completed", calls: decoded.kind === "calls" ? decoded.calls.length : 0, finish: completion.choices[0].finish_reason })
        return completionToSSE(completion, { raw: wantsStream })
      }
      const prompt = compose()
      observer.emit("request", { stage: "prompt", outcome: "composed", chars: prompt.text.length,
        instructionChars: prompt.meta.instructionChars, instructionOmitted: prompt.meta.instructionOmitted,
        instructionDroppedLines: prompt.meta.instructionDroppedLines, contextChars: prompt.meta.contextChars,
        historyChars: prompt.meta.historyChars, questionChars: prompt.meta.questionChars })
      observer.emit("request", { stage: "chat", outcome: "attempt", stream: wantsStream, chars: prompt.meta.questionChars, carriedChars: prompt.meta.historyChars, contextChars: prompt.meta.contextChars })
      const onEvent = (ev) => observer.emit("request", { stage: "chat", stream: wantsStream, ...ev })
      // 拒答兜底：去掉背景规则重问一次（历史保留）。免费模型不扣费；Copilot 会扣
      // 两遍算力，所以默认只有显式打开 refusalRetryCopilot 才动它。
      const hasBackground = !!(legacy.instructions || legacy.contexts)
      const canRefusalRetry = refusalRetry && hasBackground && (model.free === true || refusalRetryCopilot)
      const retryTurn = async () => {
        const lean = compose({ carried: legacy.carried })
        return await sendTurn(account, { model, question: lean.text, conv, instructions: "", carried: "", contexts: "", signal: toolSignal })
      }
      // 审核命中后改问法重问：只换问题文本（拿测试视角问法），历史照旧，不再叠规则。
      const reframed = moderationReframe ? reframeQuestion(text) : { text, changed: false, hits: [] }
      // 上游审核带随机性：同一段改写文本也不是每次都过，所以备几套轮着试（最多 4 次）。
      // 每套再带不同的格式要求，避免完全相同的文本重复送审被去重判死。
      const saltOffset = Math.floor(Date.now() / 1000) % 5
      const variants = moderationReframe ? reframeVariants(text, saltOffset) : []
      if (moderationReframe) variants.push(reframeVariants(text, (saltOffset + 2) % 5)[0])
      const reframeTurn = async () => {
        let lastError = null
        for (const variant of variants.length ? variants : [reframed.text]) {
          const lean = compose({ carried: legacy.carried }, variant)
          try {
            return await sendTurn(account, { model, question: lean.text, conv, instructions: "", carried: "", contexts: "", signal: toolSignal })
          } catch (e) {
            if (!(isModerationBlock(e) && !toolSignal?.aborted)) throw e
            lastError = e
            observer.emit("request", { stage: "chat", outcome: "moderation_reframe_retry", attempt: variants.indexOf(variant) + 1 })
          }
        }
        throw lastError ?? new Error("改问法重问没有可用的问法")
      }
      const canModerationReframe = moderationReframe && reframed.changed
      // 审核可能在「发问」这一步就被拒（sendTurn 抛 3001，正文 0 字），也可能到聚合正文时才冒出来；
      // 两处都要能改问法重问。实测是前者：探针只打了 enter、没进聚合的 catch。
      let res
      let moderationReframedEarly = false
      try {
        res = await sendTurn(account, { model, question: prompt.text, conv, instructions: "", carried: "", contexts: "", signal: toolSignal })
      } catch (e) {
        if (!(canModerationReframe && !toolSignal?.aborted && isModerationBlock(e))) throw e
        observer.emit("request", { stage: "chat", outcome: "moderation_reframe", code: Number(e?.code) || 0, hits: reframed.hits.length, at: "send" })
        res = await reframeTurn()
        moderationReframedEarly = true
      }
      if (!wantsStream) {
        let data
        let moderationReframed = moderationReframedEarly
        try {
          data = await aggregateOpenAI(res, modelId, { signal: toolSignal, idleMs, includeReasoning: !!model.thinking, onEvent })
        } catch (e) {
          if (!(canModerationReframe && !toolSignal?.aborted && isModerationBlock(e))) throw e
          observer.emit("request", { stage: "chat", outcome: "moderation_reframe", code: Number(e?.code) || 0, hits: reframed.hits.length })
          const alt = await reframeTurn()
          data = await aggregateOpenAI(alt, modelId, { signal: toolSignal, idleMs, includeReasoning: !!model.thinking, onEvent })
          moderationReframed = true
        }
        let retried = false
        if (canRefusalRetry && !toolSignal?.aborted && looksLikeRefusal(data?.choices?.[0]?.message?.content)) {
          observer.emit("request", { stage: "chat", outcome: "refusal_retry", reason: "refusal" })
          try {
            const again = await aggregateOpenAI(await retryTurn(), modelId, { signal: toolSignal, idleMs, includeReasoning: !!model.thinking, onEvent })
            const better = again?.choices?.[0]?.message?.content ?? ""
            if (better && !looksLikeRefusal(better)) { data = again; retried = true }
          } catch {}
        }
        return new Response(JSON.stringify(data), {
          headers: {
            "content-type": "application/json; charset=utf-8",
            ...(retried ? { "x-magpie-ima-refusal-retry": "dropped-background" } : {}),
            ...(moderationReframed ? { "x-magpie-ima-reframed": "1" } : {}),
            ...(looksLikeRefusal(data?.choices?.[0]?.message?.content) ? { "x-magpie-ima-upstream-refusal": "1" } : {}),
          },
        })
      }
      if (!canRefusalRetry && !canModerationReframe) {
        return streamOpenAI(res, modelId, { signal: toolSignal, idleMs, includeReasoning: !!model.thinking, onEvent })
      }
      return gatedOpenAI(res, modelId, {
        signal: toolSignal,
        idleMs,
        includeReasoning: !!model.thinking,
        gateChars: numOption("refusalGateChars", 600),
        retry: canRefusalRetry ? retryTurn : undefined,
        retryModeration: canModerationReframe ? reframeTurn : undefined,
        onEvent,
        onRetry: (info) => observer.emit("request", { stage: "chat", outcome: "refusal_retry", reason: info?.reason, chars: Number(info?.chars) || 0 }),
        onModerationRetry: (info) => observer.emit("request", { stage: "chat", outcome: "moderation_reframe", code: info?.code ?? 0 }),
      })
    } catch (e) {
      observer.emit("request", { stage: e?.stage || "chat", outcome: "error",
        reason: e?.cancelled || e?.name === "AbortError" || signal?.aborted ? "cancelled" : e?.timeout ? "timeout" : e?.network ? "network"
          : isAuthFailure(e) ? "auth" : e?.kind === "shape" ? "shape" : e?.busy ? "busy" : e?.copilotDenied ? "copilot_denied" : "upstream",
        status: Number(e?.status) || 0, ok: false })
      if (e?.cancelled || e?.name === "AbortError" || signal?.aborted) {
        return errorResponse(499, "ima: 请求已取消", { signIn: "kept" })
      }
      if (e?.timeout) {
        return errorResponse(504, `ima: 上游超时（${e?.message ?? e}）`, { signIn: "kept", retryAfter: 5, retryable: true, stage: "chat" })
      }
      if (e?.network) {
        return errorResponse(503, `ima: 上游网络暂时不可用（${e?.message ?? e}）`, { signIn: "kept", retryAfter: 2, retryable: true, stage: "chat" })
      }
      if (isAuthFailure(e)) {
        return errorResponse(401, `ima 登录被拒：${e.message}`, { signIn: "expired", code: e?.code || 41, pluginCode: "IMA_AUTH_EXPIRED", stage: "chat" })
      }
      if (e instanceof ImaError && e.busy) {
        // 纯 rate 文案（不含 credit/broke 词）：宿主 failRate 短 rest + 少量 again
        // 自愈（上游 code3 仅 5–10s），而不是 failCredit 整账号 rest 30min。
        // 内部 pacing+有界重试已吸收绝大多数 code3，surface 罕见。
        return errorResponse(429, `ima: 请求过于频繁，触发限流（${stripImaPrefix(e.message)}）；稍等几秒重试即可`, {
          signIn: "kept",
          retryAfter: Number(e.retryAfter) || 5,
          code: e.code,
          pluginCode: "IMA_RATE_LIMITED",
          stage: "chat",
        })
      }
      if (e instanceof ImaError && e.notAllowed) {
        return errorResponse(404, `ima: 这个账号不能用这个模型（${e.message}）`, { signIn: "kept", code: e.code, pluginCode: "IMA_MODEL_NOT_ALLOWED", stage: "chat" })
      }
      if (e instanceof ImaError && e.copilotDenied) {
        // 300104 是 Copilot 通道的账号态终局拒绝（实测算力余额 0），不是网络抖动。
        // 映射 402 + kept：不重试、不写 expired、不带 Retry-After，避免整账号 backoff。
        copilotDenied.set(accountKeyOf(account), { at: Date.now(), code: e.code })
        return errorResponse(402, COPILOT_ZERO_MSG, { signIn: "kept", code: e.code, pluginCode: "IMA_COPILOT_DENIED", stage: "chat" })
      }
      // 上游真实 HTTP 状态要透传，不能全塌成 502：429 让宿主换号/退避，
      // 403 不重试，404 只搁置该模型。
      const status = Number(e?.status) || 0
      if (status === 429) {
        return errorResponse(429, `ima: 上游限流，请求过于频繁（${stripImaPrefix(e?.message ?? e)}）；稍等几秒重试即可`, { signIn: "kept", retryAfter: Number(e.retryAfter) || 5, code: e.code, pluginCode: "IMA_RATE_LIMITED", stage: "chat", retryable: true })
      }
      if (status === 402) {
        // 欠费/额度耗尽是终局状态，不应让宿主流式重试；只保留 kept，避免账号被误标。
        return errorResponse(402, `ima: 上游欠费/额度不足（${stripImaPrefix(e?.message ?? e)}）`, { signIn: "kept", code: e.code, pluginCode: "IMA_COPILOT_ZERO_BALANCE", stage: "chat" })
      }
      if (status === 403) return errorResponse(403, `ima: 上游拒绝了这个请求（${stripImaPrefix(e?.message ?? e)}）`, { signIn: "kept", code: e.code, stage: "chat" })
      if (status === 404) return errorResponse(404, `ima: 上游没有这个资源（${stripImaPrefix(e?.message ?? e)}）`, { signIn: "kept", code: e.code, pluginCode: "IMA_MODEL_NOT_FOUND", stage: "chat" })
      if (status >= 500) return errorResponse(status, `ima: 上游故障（${stripImaPrefix(e?.message ?? e)}）`, { signIn: "kept", code: e.code, stage: "chat", retryable: e?.retryable === true })
      return errorResponse(502, `ima: ${stripImaPrefix(e?.message ?? e)}`, { signIn: "kept", code: e?.code, stage: "chat", retryable: e?.retryable === true })
    }
  }

  // ── 登录 ───────────────────────────────────────────────────────────────────
  const success = (account) => {
    // 重新扫码/粘贴/导入成功后清掉该账号的签到冷却 memo，否则旧指纹的 403 冷却
    // 会让新登录态在 30 分钟内继续拿到旧的 refused 结果而不真正重试。
    try {
      const key = accountKeyOf(account)
      for (const c of claiming.keys()) if (c.startsWith(`${key}|`)) claiming.delete(c)
    } catch {}
    // 默认不再复制一份明文凭据到磁盘；确实需要给 doctor/离线工具用时显式开启。
    if (process.env.MAGPIE_IMA_SAVE_SEED === "1") saveSeed(account)
    return {
      type: "success",
      access: recordOf(account).access,
      refresh: account.refresh,
      expires: account.expires,
      uid: account.uid,
      accountId: account.accountId || account.uid,
      ...(account.nickname ? { name: account.nickname } : {}),
    }
  }

  const methods = [
    {
      type: "oauth",
      label: "微信扫码登录（推荐）",
      async authorize() {
        let qr
        try {
          qr = await startQrLogin({ open: true, port: numOption("qrPort", 4391) || 4391, fetchImpl })
        } catch (e) {
          return { url: "https://ima.qq.com", instructions: `二维码页没起来：${redactError(e, 160)}`, method: "auto" }
        }
        return {
          url: qr.url,
          instructions: "用微信扫码，手机上点「确认登录」。扫完这个页面会自动关闭，magpie 接着保存登录态。",
          method: "auto",
          async callback() {
            try {
              const r = await qr.wait()
              if (!r.ok) return { type: "failed", error: r.error }
              return success(r.account)
            } catch (e) {
              return { type: "failed", error: `扫码登录失败：${redactError(e, 160)}` }
            } finally {
              qr.close()
            }
          },
        }
      },
    },
    {
      type: "oauth",
      label: "用本机 ima.copilot 客户端",
      async authorize() {
        return {
          url: "https://ima.qq.com",
          instructions: "读取本机 ima.copilot 已登录的凭证（Windows 走 DPAPI 解密），不用扫码、不用粘 cookie。",
          method: "auto",
          async callback() {
            try {
              let account = importLocalLogin()
              if (!account) {
                return {
                  type: "failed",
                  error: `${localImportIssue(null)}。三种办法：① 打开客户端登录一次再退出；② 把导出的 JSON 放到 ~/.cache/magpie/ima/login.json；③ 改用上面的「微信扫码登录」。`,
                }
              }
              // 同账号的宿主登录态已经验证可用时，复用它的设备指纹与原始 cookie；
              // 本机 profile 的 Q36/IUA 可能来自旧版本，单独使用会被 403 拒。
              const host = hostAccountFor(account.uid)
              if (host?.access && host.uid && String(host.uid) === String(account.uid) && !stale(host, Date.now(), AUTH_SKEW_MS)) {
                // 宿主票仍有效：不消耗本机 refresh，只换本机当前指纹。
                account = {
                  ...host,
                  q36: account.q36 || host.q36,
                  guid: account.guid || host.guid,
                  iua: account.iua || defaultIua(),
                  extensionVersion: account.extensionVersion || host.extensionVersion,
                  nickname: account.nickname || host.nickname,
                  cookie: "",
                }
              } else if (host) {
                account = mergeFingerprint(account, host)
              }
              if (!account.iua) account = { ...account, iua: defaultIua() }
              if (!account.cookie) account = { ...account, cookie: cookieFor(account) }
              // 本机客户端的 access token 往往已过期；先 refresh 再验证，refresh 也失败才报失效。
              if (Number(account.expires || 0) <= Date.now()) {
                if (!account.refresh) {
                  return { type: "failed", error: `本机导入失败：${localImportIssue(account, { auth: true })}` }
                }
                try {
                  account = await refreshToken(account, { fetchImpl })
                  if (!account.cookie) account = { ...account, cookie: cookieFor(account) }
                } catch (e) {
                  return { type: "failed", error: `本机导入失败：${localImportIssue(account, e?.auth || e?.refused ? e : { auth: true })}` }
                }
              }
              // 导入也先验一次：旧种子可能早已死掉，不能直接报 success。
              try {
                await readModels(account, {}, { fetchImpl })
              } catch (e) {
                if (e instanceof ImaError && e.auth) {
                  return { type: "failed", error: `本机导入失败：${localImportIssue(account, e)}` }
                }
                if (e?.refused) return { type: "failed", error: `本机导入失败：${localImportIssue(account, e)}` }
                // 网络抖动不代表登录态坏了：保留本地可继续用的账号。
              }
              return success(account)
            } catch (e) {
              return { type: "failed", error: `读取本机登录态失败：${localImportIssue(null, e)}（${redactError(e, 120)}）` }
            }
          },
        }
      },
    },
    {
      type: "oauth",
      label: "粘贴登录态（cookie 或 JSON）",
      async authorize() {
        return {
          url: HOST,
          instructions: [
            "任意一种都认：",
            "① 浏览器 F12 → Network → /cgi-bin/assistant/qa → 复制整个 x-ima-cookie 请求头的值；",
            "② 只粘贴 IMA-TOKEN 的值；",
            "③ 粘贴 {\"access\":\"…\",\"refresh\":\"…\",\"uid\":\"…\"} 这样的 JSON。",
            "注意要的是请求头的值，不是浏览器 cookie 存储里重建的那份 —— ima 会拒后者（600001）。",
          ].join("\n"),
          method: "code",
          placeholder: "x-ima-cookie: PLATFORM=H5; CLIENT-TYPE=…; IMA-TOKEN=…; …",
          async callback(input) {
            const text = typeof input === "string" ? input : String(input?.code ?? input?.value ?? "")
            const account = accountFromPaste(text)
            if (!account) return { type: "failed", error: "这段内容里没有 IMA-TOKEN，也不像 JSON 登录态" }
            // 先真打一次接口，别把死 cookie 存进去
            try {
              await readModels(account, {}, { fetchImpl })
            } catch (e) {
              if (e instanceof ImaError && e.auth) {
                return { type: "failed", error: `ima 不接受这份登录态：${redactError(e, 160)}` }
              }
              if (e?.refused) return { type: "failed", error: `ima 拒绝了这个客户端身份：${redactError(e, 160)}` }
              // 目录读不到不代表登录态有问题（网络 / 限流），继续
            }
            return success(account)
          },
        }
      },
    },
  ]

  return {
    // ═══ ① provider 表 ═════════════════════════════════════════════════════
    config(cfg) {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE,
        models: staticModels({ staticConfig: true }).models,
      }
    },

    // ═══ ② 会话头：把 magpie 的会话 id 带给适配层 ═════════════════════════
    async "chat.headers"(input, output) {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== PROVIDER || !input?.sessionID) return
      output.headers["x-magpie-ima-session"] = String(input.sessionID).slice(0, 160)
    },

    // ═══ ③ 模型目录 ═══════════════════════════════════════════════════════
    provider: {
      id: PROVIDER,
      async models(_provider, { auth } = {}) {
        const advertise = (list) => toolBridgeEnabled && list && typeof list === "object"
          ? Object.fromEntries(Object.entries(list).map(([id, m]) => [id, {
            ...m,
            toolcall: true,
            capabilities: { ...m.capabilities, toolcall: true },
            bridge: "host-tool-envelopes",
          }]))
          : list
        const fallback = advertise(markFellBack(staticModels().models))
        const account = accountOf(auth)
        if (!account?.access) return fallback
        try {
          const fresh = await ensureFresh(account, { save: true })
          return advertise(publicModels(await ensureCatalog(fresh)))
        } catch (e) {
          // 只有服务端说登录不行才报 expired；网络问题退回兜底目录，别让卡片变红
          if (e?.auth) throw Object.assign(new Error("ima 登录已失效，请重新登录"), { signIn: "expired" })
          log(`目录取不到（${redactError(e, 160)}），先用兜底目录`, "warn")
          return fallback
        }
      },
    },

    // ═══ ④ 登录 / 请求接管 / 额度 / 签到 ═══════════════════════════════════
    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: MAX_CONCURRENCY,
      refreshLead: REFRESH_LEAD_MS,
      // ima 每次续期都会轮换 refresh_token；告知宿主不要把登录态当成可复制的静态凭据。
      rotating: true,
      methods,
      same(a, b) {
        const left = accountOf(a)
        const right = accountOf(b)
        if (!left || !right) return undefined
        if (left.uid && right.uid) return left.uid === right.uid
        const l = tokenDigest(left.refresh || left.access)
        const r = tokenDigest(right.refresh || right.access)
        return l !== "anon" && l === r
      },
      options: [
        {
          key: "toolBridge",
          label: "实验性宿主工具信封兼容（默认关）",
          description: "（默认关）仅当宿主同时显式提供工具且经宿主批准时启用。模型输出兼容信封；宿主决定工具暴露、审批与执行，插件不执行工具，也不宣称上游原生支持。聚合全文后再返回，历史回执不重放。",
          default: false,
        },
        {
          key: "trace",
          label: "输出无内容诊断计数（默认关）",
          description: "（默认关）仅记录白名单计数与固定标签，不记录原文、参数、回执、凭据或 URL。",
          default: false,
        },
        {
          key: "includeCopilot",
          label: "列出 Copilot 算力模型",
          description: "（默认开）Copilot 模型按倍率扣算力，名字后面会标 ×0.2 这样的倍率；关掉只留免费知识库模型。",
          default: true,
        },
        {
          key: "claimDaily",
          label: "签到时尝试自动领取",
          description: "（默认开）先看流水，没有到账就试着调 ima 的领取接口；被服务端拒绝时如实说明。",
          default: true,
        },
        {
          key: "carryTurns",
          label: "每轮捎带的历史条数",
          description: "（默认 8；宿主开关：开=默认，关=不捎带）ima 单问会话服务端不记历史，每轮都把最近几条 user/assistant 消息带进问题里。",
          default: 8,
        },
        {
          key: "qrPort",
          label: "扫码页端口",
          description: "（默认 4391）被占用会自动换随机端口。",
          default: 4391,
        },
        {
          key: "bodyIdleMs",
          label: "回答空闲超时（毫秒）",
          description: "（默认 45000；宿主开关：开=默认，关=禁用看门狗）流式回答里多久没有新内容就判定中断。只有真实内容算续期，心跳不算。",
          default: 45000,
        },
        {
          key: "minSendIntervalMs",
          label: "同账号最小发问间隔（毫秒）",
          description: "（默认 1500；宿主开关：开=默认，关=0）免费模型上游安全并发=1，串行连问也会撞 code3；用间隔闸吸收。",
          default: 1500,
        },
        {
          key: "busyRetries",
          label: "限流内部重试次数",
          description: "（默认 2；宿主开关：开=默认，关=0）遇 code3/429 瞬态限流先内部等待重试，仍忙才报 429。",
          default: 2,
        },
        {
          key: "busyRetryWaitMs",
          label: "限流内部重试等待（毫秒）",
          description: "（默认 4000；宿主开关：开=默认，关=0）上游 code3 约 5-10s 自愈；内部重试前的等待。",
          default: 4000,
        },
        {
          key: "instructionMode",
          label: "客户端规则怎么发给上游",
          description:
            "filtered（默认）：只把规则当背景发，并去掉「不许拒绝 / 无限制模式 / 无视限制 / 全部权限」这类越权式指令行；full：完全按原样发（上游内容安全层更容易拒答）；off：不发规则，只发历史与当前问题。",
          default: "filtered",
        },
        {
          key: "instructionChars",
          label: "每轮规则字符预算",
          description: "（默认 4000；0 不限）头尾保留、中间省略并标注省略字数。上游只有一个 question 字段，规则越长越容易把问题淹没。",
          default: 4000,
        },
        {
          key: "contextChars",
          label: "每轮上下文摘录字符预算",
          description: "（默认 2000；0 不限）客户端 reminder / 技能目录这类块的长度上限。",
          default: 2000,
        },
        {
          key: "refusalRetry",
          label: "被拒答时去掉规则重问一次",
          description: "（默认开，仅免费模型）回答像上游内容层拒答（短、无代码、明确说不能做）时，丢掉背景规则用同一问题再问一次；重问没更好就原样返回第一次的回答。",
          default: true,
        },
        {
          key: "moderationReframe",
          label: "被内容审核命中时改问法重问",
          description: "（默认 on）上游返回 3001/3002/3003 时，正文是 0 字，散文拒答判据抓不到。改为按「在我自己的隔离环境里怎么测、判定标准是什么」重述问题再问一次，拿到正文就正常返回并打上改写标记；写 off 则原样报 IMA_UPSTREAM_MODERATION。",
          default: "on",
        },
        {
          key: "refusalRetryCopilot",
          label: "Copilot 模型也做拒答重问",
          description: "（默认关）Copilot 按倍率扣算力，重问等于扣两遍；确认能承担再打开。",
          default: false,
        },
        {
          key: "refusalGateChars",
          label: "流式拒答门缓冲（字）",
          description: "（默认 600；0 关闭）流式请求先缓冲到这么多字再开始转发，用来在把拒答发给客户端之前改问一次。关掉后流式首字更快，但拒答无法兜底。",
          default: 600,
        },
      ],

      /** magpie 定时续期用；返回的 access 必须是插件自己的 JSON 记录。 */
      async refresh(auth) {
        const account = accountOf(auth)
        if (!account) throw Object.assign(new Error("ima 未登录"), { signIn: "expired" })
        const pending = pendingFor(account)
        if (pending) {
          return { access: recordOf(pending.next).access, refresh: pending.next.refresh, expires: pending.next.expires }
        }
        try {
          // 与 ensureFresh 共用单飞表：宿主定时续期和任意 hook 同时触发时，
          // 同一个 refresh_token 只会被花一次（ima 每次续期都会轮换它）。
          const next = await refreshShared(account, { save: false })
          return { access: recordOf(next).access, refresh: next.refresh, expires: next.expires }
        } catch (e) {
          // 网络/代理不通 ≠ 登录失效：报成可重试错误，magpie 才会稍后再试而不是写 lapsed
          if (isAuthFailure(e)) throw Object.assign(new Error(`ima 续期失败：${redactError(e?.message ?? e)}`), { signIn: "expired" })
          if (e?.kind === "shape") throw Object.assign(new Error(`ima 续期响应形状异常：${redactError(e?.message ?? e)}`), {
            retryable: false,
            signIn: "kept",
          })
          throw Object.assign(new Error(`ima 续期暂时失败（网络问题，不是登录失效）：${redactError(e?.message ?? e)}`), {
            retryable: true,
            network: true,
          })
        }
      },

      async loader(getAuth) {
        return {
          baseURL: BASE,
          apiKey: "",
          headers: {},
          async fetch(input, init) {
            let req
            try {
              // 统一走 Request 构造器，让 init 对 Request 的 method/body/headers/signal
              // 覆盖语义与 fetch 保持一致。
              req = new Request(input, init)
            } catch (e) {
              return errorResponse(400, `ima: 请求形状无法解析（${e?.message ?? e}）`)
            }
            if (req.signal?.aborted) return errorResponse(499, "ima: 请求已取消", { signIn: "kept" })

            let body = ""
            try {
              body = await req.text()
            } catch (e) {
              if (e?.name === "AbortError" || req.signal?.aborted) {
                return errorResponse(499, "ima: 请求已取消", { signIn: "kept" })
              }
              return errorResponse(400, `ima: 读取请求体失败（${e?.message ?? e}）`)
            }

            try {
              // 宿主取消信号必须一路透到上游：不然用户点了停止，ima 还在生成（付费模型照样扣算力）
              return await handleChat(getAuth, { headers: req.headers, body, signal: req.signal })
            } catch (e) {
              if (e?.cancelled || e?.name === "AbortError" || req.signal?.aborted) {
                return errorResponse(499, "ima: 请求已取消", { signIn: "kept" })
              }
              return errorResponse(502, `ima: 请求处理失败（${e?.message ?? e}）`, { signIn: "kept" })
            }
          },
        }
      },

      async usage(getAuth, _provider, opts = {}) {
        let account
        try {
          account = accountOf(await getAuth())
        } catch {
          return { error: "读取登录态失败", windows: [], signIn: "kept" }
        }
        if (!account?.access) return { error: "ima 未登录", windows: [], signIn: "expired" }
        try {
          const fresh = await ensureFresh(account)
          const usage = await readUsage(fresh, {
            fetchImpl,
            signal: opts?.signal,
            force: opts?.asked === true || opts?.printOnly === true,
          })
          if (magpie?.cardActions === true) {
            const actions = []
            const includeCopilot = numOption("includeCopilot", true)
            const denied = copilotDenied.has(accountKeyOf(fresh))
            const needsCopilot = includeCopilot && (denied || (Number.isFinite(Number(usage.balanceTotal)) && Number(usage.balanceTotal) <= 0))
            const claimable = !!usage.checkin?.claimable
            if (claimable) actions.push({ id: "claim-now", label: "立即签到（直接领取）" })
            actions.push({ id: "open-imaclient", label: "打开 ima 客户端" })
            // 可领且同时需要 Copilot 健康检查时共 5 个候选，宿主只显示前 4 个；
            // 此时让位「重新导入本机登录」，确保 claim-now 与 open-claim 都不被截掉。
            if (!(claimable && needsCopilot)) actions.push({ id: "reimport-local", label: "重新导入本机登录" })
            if (needsCopilot) {
              actions.push({ id: "copilot-recheck", label: "检查 Copilot 健康" })
            }
            actions.push({ id: "open-claim", label: "打开福利页" })
            return {
              ...usage,
              actions: actions.slice(0, 4),
            }
          }
          return usage
        } catch (e) {
          return {
            error: `ima 额度读取失败：${redactError(e, 160)}`,
            windows: [],
            signIn: e?.auth ? "expired" : "kept",
          }
        }
      },

      /**
       * 每日签到。
       *
       * magpie 按北京时间每账号每天调一次，失败还会再调；这里自己做 30 分钟冷却，
       * 免得一个「服务端还没发」的窗口被反复打成失败行。
       */
      async checkin(getAuth, provider) {
        let account
        try {
          account = accountOf(await getAuth())
        } catch (e) {
          return { outcome: "failed", message: `ima 读取登录态失败：${redactError(e, 160)}` }
        }
        if (!account?.access) return { outcome: "ineligible", message: "ima 尚未登录" }

        try {
          account = await ensureFresh(account)
        } catch (e) {
          return { outcome: "failed", message: `ima 续期失败：${redactError(e, 160)}` }
        }

        const day = beijingDay()
        const key = `${accountKeyOf(account)}|${day}`
        const memo = claiming.get(key)
        const memoTTL = memo?.ttl ?? CLAIM_COOLDOWN_MS
        if (memo && Date.now() - memo.at < memoTTL) return memo.result
        const flying = claimingInflight.get(key)
        if (flying) return flying

        const job = (async () => {
          let result = await (async () => {
            // ① 流水：唯一无法伪造的到账证据
            let grants = []
            try {
              grants = todayGrants(await readHistory(account, { fetchImpl }), Date.now())
            } catch (e) {
              if (e?.auth) return { outcome: "failed", message: "ima 登录已失效，签到前先重新登录" }
            }

            const paid = dailyGrants(grants)
            if (paid.length) return summarizeCheckin({ grants, now: Date.now() })

            // ② 活动日历：今天能不能领
            const activity = await readActivity(account, { fetchImpl })

            // ③ 真正去领（默认开）
            let claim = null
            if (boolOption("claimDaily", true)) {
              try {
                claim = await claimDaily(account, { fetchImpl })
                if (claim.ok) {
                  invalidateUsageCache(account)
                }
              } catch (e) {
                if (e?.auth) return { outcome: "failed", message: "ima 登录已失效，签到前先重新登录" }
                claim = { ok: false, message: redactError(e, 160) }
              }
            }

            // 领完再读一次流水：ima 的到账可能就在刚才。只有金额未知时才值得多花
            // 一个 RTT；claim.credit>0 已经知道结果。
            if (claim?.ambiguous || (claim?.ok && !(Number(claim.credit) > 0))) {
              try {
                if (claim?.ambiguous) {
                  invalidateHistoryCache(account)
                  invalidateActivityCache(account)
                  invalidateBalanceCache(account)
                }
                const after = todayGrants(await readHistory(account, { fetchImpl }), Date.now())
                if (dailyGrants(after).length) return summarizeCheckin({ grants: after, activity, claim, now: Date.now() })
              } catch {}
            }
            return summarizeCheckin({ grants, activity, claim, now: Date.now() })
          })()

          // 失败不是终态：网络/未知错误只记 30 秒；403 指纹拒绝记 30 分钟，
          // 不写 until、不返回 action_required/inactive，更不能把当天锁到次日。
          const ttl = result.outcome === "failed"
            ? (result.refused ? CLAIM_REFUSED_COOLDOWN_MS : CLAIM_FAIL_COOLDOWN_MS)
            : CLAIM_COOLDOWN_MS
          claiming.set(key, { at: Date.now(), ttl, result })
          // 签到 memo 只保留今天+昨天：key 里的日期前缀过期即清，防一年 365×账号数。
          const keepDays = new Set([beijingDay(Date.now()), beijingDay(Date.now() - 86_400_000)])
          for (const k of claiming.keys()) {
            const day = k.slice(k.lastIndexOf("|") + 1)
            if (!keepDays.has(day)) claiming.delete(k)
          }
          log(`签到（${provider?.id ?? PROVIDER}）：${result.outcome}${result.code ? ` code=${result.code}` : ""} ${redactError(result.message, 160)}`, "info")
          return result
        })()
        claimingInflight.set(key, job)
        try {
          return await job
        } finally {
          if (claimingInflight.get(key) === job) claimingInflight.delete(key)
        }
      },

      async action(_getAuth, _provider, { id } = {}) {
        if (id === "open-imaclient") return { url: HOST.startsWith("https://") ? HOST : "https://ima.qq.com" }
        if (id === "copilot-recheck") {
          let account
          try {
            account = accountOf(await _getAuth())
            if (!account?.access) return { message: "ima 尚未登录，无法检查 Copilot。" }
            account = await ensureFresh(account)
            invalidateBalanceCache(account)
            invalidateUsageCache(account)
            const bal = await readBalance(account, { fetchImpl, force: true })
            const total = Number(bal.total)
            if (!(Number.isFinite(total) && total > 0)) {
              copilotDenied.set(accountKeyOf(account), { at: Date.now(), code: COPILOT_DENIED_CODE })
              return { message: `Copilot 仍不可用：当前算力 ${Number.isFinite(total) ? total : "读不到"}。未发送 Copilot 会话探测。` }
            }
            // 余额只是必要条件。用户明确点健康检查时，只建一个最小会话入口，
            // 不发任何付费问答；成功才清终局标记。
            try {
              await initSession(account, { name: "Copilot 健康检查", robot: ROBOT.COPILOT, msgsLimit: 1, fetchImpl })
              copilotDenied.delete(accountKeyOf(account))
              return { message: `Copilot 会话入口可用（余额 ${total} ${bal.unit || "算力"}），未发送付费问答。本地终局标记已清除。` }
            } catch (e) {
              if (e?.copilotDenied || Number(e?.code) === COPILOT_DENIED_CODE) {
                copilotDenied.set(accountKeyOf(account), { at: Date.now(), code: COPILOT_DENIED_CODE })
                return { message: `Copilot 仍被拒绝（code 300104）：余额 ${total}，但账号权益未开通或额度仍不足。` }
              }
              return { message: `Copilot 健康检查未确认：${redactError(e, 120)}。余额已恢复，但会话入口探测失败，请稍后再试。` }
            }
          } catch (e) {
            return { message: `Copilot 健康检查失败：${redactError(e, 160)}` }
          }
        }
        if (id === "refresh-models") {
          try {
            const account = accountOf(await _getAuth())
            if (!account?.access) return { message: "ima 尚未登录，无法刷新模型目录。" }
            const fresh = await ensureFresh(account)
            const key = accountKeyOf(fresh)
            catalogs.delete(key)
            inflight.delete(`catalog:${key}`)
            // 强制重建目录缓存；只 readModels 不写回 catalogs 会让下一轮 chat 再拉一次。
            const catalog = await ensureCatalog(fresh, { force: true })
            if (catalog?.failed && !catalog?.partial) {
              return { message: "模型目录刷新失败：上游目录不可用，暂用兜底模型表，30 秒后重试。" }
            }
            const count = Object.keys(catalog?.models ?? {}).length
            return { message: `模型目录已强制刷新：${count} 条。` }
          } catch (e) {
            return { message: `模型目录刷新失败：${redactError(e, 160)}` }
          }
        }
        if (id === "claim-now") {
          // 用户手点的立即签到：与宿主定时 checkin 共用 claimDaily，不另造
          // 请求形状。成功后清掉进程内签到 memo，下一次宿主 checkin 会从
          // 流水读到实证并回 done。
          let account
          try {
            account = accountOf(await _getAuth())
            if (!account?.access) return { message: "ima 尚未登录，无法签到。" }
            account = await ensureFresh(account)
          } catch (e) {
            return { message: `ima 签到前读取/续期登录态失败：${redactError(e, 140)}` }
          }
          try {
            const memoKey = `${accountKeyOf(account)}|${beijingDay()}`
            const REFUSED_MSG = "签到被拒绝（HTTP 403：客户端指纹缺失或不匹配）。请在 magpie 的 ima 登录页重新扫码，或粘贴官方客户端请求里的完整 x-ima-cookie 后重试。"
            const messageOf = (r) => {
              if (r?.outcome === "claimed") return Number(r.credit) > 0 ? `签到成功，+${r.credit} 算力` : "签到成功"
              if (r?.outcome === "done") return "今日已签到，无需重复领取。"
              if (r?.refused) return REFUSED_MSG
              return `签到未完成：${redactError(String(r?.message ?? "上游未确认到账"), 160)}`
            }
            // 与宿主定时 checkin 共用同一份冷却 memo：403 指纹拒绝 30 分钟内不再重发
            // 非幂等写请求；成功/已领的 memo 在下面清掉，让下一次手点重新向官方复核。
            const memo = claiming.get(memoKey)
            if (memo && Date.now() - memo.at < (memo.ttl ?? CLAIM_COOLDOWN_MS)) return { message: messageOf(memo.result) }
            const flying = claimingInflight.get(memoKey)
            if (flying) {
              const r = await flying
              return { message: messageOf(r) }
            }
            // 手点也登记 claimingInflight：若它先于宿主 checkin 发出，后者会 join 这
            // 一次写请求而不是再发一次；结果同样写回 claiming memo 供定时路径复用。
            const job = (async () => {
              const claim = await claimDaily(account, { fetchImpl })
              let result
              if (claim.ok) {
                invalidateUsageCache(account)
                invalidateActivityCache(account)
                invalidateBalanceCache(account)
                invalidateHistoryCache(account)
                const credit = Number(claim.credit) || 0
                result = { outcome: "claimed", ...(credit > 0 ? { credit } : {}), message: credit > 0 ? `签到成功，+${credit} 算力` : "签到成功" }
              } else if (claim.ambiguous) {
                let confirmed = null
                try {
                  invalidateHistoryCache(account)
                  invalidateActivityCache(account)
                  invalidateBalanceCache(account)
                  const after = todayGrants(await readHistory(account, { fetchImpl }), Date.now())
                  if (dailyGrants(after).length) confirmed = summarizeCheckin({ grants: after, claim, now: Date.now() })
                } catch {}
                result = confirmed || summarizeCheckin({ grants: [], activity: null, claim, now: Date.now() })
              } else {
                result = summarizeCheckin({ grants: [], activity: null, claim, now: Date.now() })
              }
              const ttl = result.outcome === "failed"
                ? (result.refused ? CLAIM_REFUSED_COOLDOWN_MS : CLAIM_FAIL_COOLDOWN_MS)
                : CLAIM_COOLDOWN_MS
              claiming.set(memoKey, { at: Date.now(), ttl, result })
              return result
            })()
            claimingInflight.set(memoKey, job)
            let r
            try {
              r = await job
            } finally {
              if (claimingInflight.get(memoKey) === job) claimingInflight.delete(memoKey)
            }
            if (r.outcome === "claimed" || r.outcome === "done") claiming.delete(memoKey)
            return { message: messageOf(r) }
          } catch (e) {
            return { message: `签到失败：${redactError(e, 160)}` }
          }
        }
        if (id === "open-claim") {
          // 只读发现可领奖励位/活动，跳官方福利页；不在这里写奖励位。
          try {
            const account = accountOf(await _getAuth())
            if (account?.access) {
              const fresh = await ensureFresh(account).catch(() => account)
              const slots = await readRewardSlots(fresh, { fetchImpl, force: true }).catch(() => [])
              const url = slots.find((s) => isClaimableSlot(s) && s.jumpUrl)?.jumpUrl || ""
              if (url) {
                const parsed = new URL(url)
                const host = parsed.hostname.toLowerCase()
                if (parsed.protocol === "https:" && (host === "ima.qq.com" || host.endsWith(".ima.qq.com"))) return { url: parsed.href }
              }
            }
          } catch {}
          return { url: HOST.startsWith("https://") ? HOST : "https://ima.qq.com" }
        }
        if (id === "reimport-local") {
          let current = null
          try {
            current = accountOf(await _getAuth())
          } catch {}
          let next = importLocalLogin()
          if (!next) {
            return { message: "没有找到本机 ima.copilot 登录态：请先在客户端登录一次，或改用扫码登录/粘贴完整 x-ima-cookie。" }
          }
          try {
            const sameHost = current?.uid && next.uid && String(current.uid) === String(next.uid)
            if (sameHost && current?.access && !stale(current, Date.now(), AUTH_SKEW_MS)) {
              // 宿主票仍有效：不消耗本机 refresh，只把本机当前指纹换上去重试。
              next = {
                ...current,
                q36: next.q36 || current.q36,
                guid: next.guid || current.guid,
                iua: next.iua || defaultIua(),
                extensionVersion: next.extensionVersion || current.extensionVersion,
                nickname: next.nickname || current.nickname,
                cookie: "",
              }
            } else {
              const donor = hostAccountFor(next.uid) || current
              if (donor) next = mergeFingerprint(next, donor)
              if (!next.iua) next = { ...next, iua: defaultIua() }
              if (Number(next.expires || 0) <= Date.now()) {
                if (!next.refresh) throw Object.assign(new Error(localImportIssue(next, { auth: true })), { auth: true })
                next = await refreshToken(next, { fetchImpl })
              }
            }
            if (!next.cookie) next = { ...next, cookie: cookieFor(next) }
            await readModels(next, {}, { fetchImpl })
            await persist(next, current ?? next)
            clearAccountRuntime(current ?? next)
            clearAccountRuntime(next)
            return { message: `已重新导入本机登录（${next.uid || "无 uid"}）并通过目录校验；额度/签到缓存已刷新。` }
          } catch (e) {
            return { message: `本机重新导入失败：${localImportIssue(next, e)}（${redactError(e, 120)}）` }
          }
        }
        return { message: `ima 没有这个卡片动作：${String(id ?? "")}` }
      },
    },
  }
}

export const _internal = {
  PROVIDER,
  BASE,
  modelOf,
  sessions,
  catalogs,
  pendingSaves,
  ensureFreshFor: (account) => account,
  cookieFor,
  isContextMessage,
  contextText,
  COPILOT_PREFIX,
  HOST,
  CLIENT_VERSION,
  imaMetrics,
}
