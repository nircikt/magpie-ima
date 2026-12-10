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
  CATALOG_TTL_MS,
  CATALOG_FAIL_TTL_MS,
  CLIENT_VERSION,
  COPILOT_PREFIX,
  HOST,
  ICON,
  LEGACY_ALIASES,
  PROVIDER,
  PROVIDER_NAME,
  REFRESH_LEAD_MS,
  ROBOT,
  SDK,
  SESSION_CARRY_TURNS,
  SESSION_ROTATE_TURNS,
  SESSION_TTL_MS,
} from "./src/constants.mjs"
import { ImaError, cookieFor, isAuthFailure } from "./src/http.mjs"
import {
  accountFromPaste,
  accountOf,
  beijingDay,
  recordOf,
  saveSeed,
  stale,
} from "./src/account.mjs"
import {
  aggregateOpenAI,
  conversationOf,
  errorResponse,
  isContextMessage,
  lastUser,
  streamOpenAI,
  systemText,
  transcript,
} from "./src/chat.mjs"
import { buildCatalog, staticModels } from "./src/models.mjs"
import { initSession, ask, readModels, refreshToken } from "./src/endpoints.mjs"
import { claimDaily, clearActivityCache, dailyGrants, readActivity, readHistory, summarizeCheckin, todayGrants } from "./src/activity.mjs"
import { clearUsageCache, readUsage } from "./src/usage.mjs"
import { importLocalLogin } from "./src/login-local.mjs"
import { startQrLogin } from "./src/login-qr.mjs"

const AUTH_SKEW_MS = 10 * 60_000
const CLAIM_COOLDOWN_MS = 30 * 60_000

// ─── 进程内状态 ──────────────────────────────────────────────────────────────
// 宿主热重载插件时会重新 import 本文件；把状态挂在 globalThis，重载后目录/会话/
// 单飞仍在，避免同一时刻两套实例各拉一轮上游（尤其刷新 token 会轮换）。
const STATE_KEY = Symbol.for("magpie:ima:provider-state")
const state = (globalThis[STATE_KEY] ??= {
  sessions: new Map(), // `${uid}|${robot}|${conv}` → { id, turns, at }
  refreshing: new Map(), // `${uid}|${refresh}` → Promise<account>
  catalogs: new Map(), // uid → { at, failed?, models, index }
  inflight: new Map(), // `catalog:<uid>` → Promise（并发合并）
  claiming: new Map(), // `${uid}|${day}` → { at, result }
})
const { sessions, refreshing, catalogs, inflight, claiming } = state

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
  `${String(account?.uid || "anon")}|${String(robot ?? "")}|${String(conv ?? "")}`

const publicModels = (catalog) => catalog?.models ?? staticModels().models

function modelOf(account, id) {
  const clean = String(id ?? "").replace(new RegExp(`^${PROVIDER}/`), "")
  const catalog = catalogs.get(String(account?.uid || ""))
  const hit = catalog?.index?.get(clean) || staticModels().index.get(clean)
  if (hit) return hit
  // 老会话里选过的模型 id：目录改名后映射到现名，不 404
  const alias = LEGACY_ALIASES[clean]
  if (typeof alias === "string") {
    return catalog?.index?.get(alias) || staticModels().index.get(alias) || null
  }
  if (Array.isArray(alias)) {
    const [type, modelId, thinking] = alias
    return { id: clean, name: clean, type, modelId, robot: ROBOT.KB, thinking: !!thinking, free: true, rate: null }
  }
  return null
}

export const ImaPlugin = async ({ client, magpie } = {}) => {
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

  const persist = async (account) => {
    try {
      await client?.auth?.set?.({ path: { id: PROVIDER }, body: recordOf(account) })
    } catch (e) {
      log(`保存登录态失败：${e?.message ?? e}`, "warn")
    }
  }

  /** 单飞续期：同一个 refresh token 同时只花一次（ima 会轮换它）。 */
  const ensureFresh = async (account, { save = true } = {}) => {
    if (!account?.access) return account
    if (!stale(account, Date.now(), AUTH_SKEW_MS)) return account
    if (!account.refresh) {
      if (account.expires && Date.now() >= account.expires) {
        throw Object.assign(new Error("ima 登录已过期，需要重新登录"), { auth: true, code: 41 })
      }
      return account
    }
    const key = `${account.uid}|${account.refresh}`
    let p = refreshing.get(key)
    if (!p) {
      p = refreshToken(account)
        .then((next) => {
          if (save) persist(next)
          clearUsageCache()
          clearActivityCache()
          return next
        })
        .finally(() => refreshing.delete(key))
      refreshing.set(key, p)
    }
    try {
      return await p
    } catch (e) {
      // 续期失败不等于 token 已死：还没到期就继续用它，别把好账号报成掉线
      if (account.expires && Date.now() < account.expires) {
        log(`续期失败，继续用当前 token：${e?.message ?? e}`, "warn")
        return account
      }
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
    const uid = String(account?.uid || "")
    const hit = catalogs.get(uid)
    const ttl = hit?.failed ? CATALOG_FAIL_TTL_MS : CATALOG_TTL_MS
    if (!force && hit && Date.now() - hit.at < ttl) return hit
    const flying = inflight.get(`catalog:${uid}`)
    if (flying && !force) return await flying

    const job = (async () => {
      const includeCopilot = option("includeCopilot", true) !== false
      const [kb, copilot] = await Promise.all([
        readModels(account, {}).catch((e) => {
          log(`免费目录拉取失败：${e?.message ?? e}`, "warn")
          return []
        }),
        includeCopilot
          ? readModels(account, { scene: 1 }).catch(() => [])
          : Promise.resolve([]),
      ])

      const built = buildCatalog(kb, copilot, { includeCopilot })
      const got = Object.keys(built.models).length
      const value = got
        ? { at: Date.now(), models: built.models, index: built.index }
        : { at: Date.now(), failed: true, models: staticModels().models, index: staticModels().index }
      catalogs.set(uid, value)
      if (got) log(`目录：${got} 个模型（Copilot ${copilot.length} 条原始行）`)
      else log("目录拉取失败：这次只用兜底模型表，30s 后重试", "warn")
      return value
    })()
    inflight.set(`catalog:${uid}`, job)
    try {
      return await job
    } finally {
      inflight.delete(`catalog:${uid}`)
    }
  }

  // ── 一轮对话 ───────────────────────────────────────────────────────────────
  const sendTurn = async (
    account,
    { model, question, conv, instructions, carried, signal },
    { depth = 0, save = true } = {},
  ) => {
    const key = sessionKeyOf(account, model.robot, conv)
    let entry = getSession(key)
    if (entry && entry.turns >= SESSION_ROTATE_TURNS) entry = null
    const opening = [carried, instructions, question].filter(Boolean).join("\n\n")

    try {
      let res
      if (!entry) {
        const id = await initSession(account, { name: question, robot: model.robot, signal })
        res = await ask(account, { sessionId: id, question: opening, model, signal })
        putSession(key, { id, turns: 0 })
      } else {
        res = await ask(account, { sessionId: entry.id, question, model, signal })
      }
      const cur = sessions.get(key)
      if (cur) cur.turns += 1
      return res
    } catch (e) {
      // 用户取消：绝不重试（重发＝让上游再跑一遍、付费模型再扣一次）
      if (e?.cancelled || e?.name === "AbortError" || signal?.aborted) throw e
      if (!(e instanceof ImaError) || depth >= 2) throw e
      if (e.auth) {
        const next = await ensureFresh({ ...account, expires: 0 }, { save })
        return await sendTurn(next, { model, question, conv, instructions, carried, signal }, { depth: depth + 1, save })
      }
      if (e.session) {
        sessions.delete(key)
        return await sendTurn(account, { model, question, conv, instructions, carried, signal }, { depth: depth + 1, save })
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
      return errorResponse(401, `ima 读取登录态失败：${e?.message ?? e}`, { signIn: "expired" })
    }
    if (!account?.access) return errorResponse(401, "ima 未登录：先在 magpie 里点登录", { signIn: "expired" })
    if (signal?.aborted) return errorResponse(499, "ima: 请求已取消", { signIn: "kept" })

    try {
      account = await ensureFresh(account)
    } catch (e) {
      // 网络/代理不通时不要报 401 —— 那会被宿主记成掉线，实际什么都没坏
      if (isAuthFailure(e)) return errorResponse(401, e?.message ?? "ima 续期失败", { signIn: "expired" })
      return errorResponse(503, e?.message ?? "ima 续期暂时失败", { signIn: "kept" })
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

    const { text, index } = lastUser(chat.messages)
    if (!text) return errorResponse(400, "ima: 这轮没有 user 消息")

    const headers = new Headers(rawHeaders ?? {})
    const sessionId = String(headers.get("x-magpie-ima-session") ?? "").slice(0, 160)
    const conv = conversationOf(chat.messages, sessionId)
    const instructions = systemText(chat.messages)
    const carried = transcript(chat.messages, index, option("carryTurns", SESSION_CARRY_TURNS))

    try {
      const toolSignal = signal
      const idleMs = Number(option("bodyIdleMs", 45_000)) || 45_000
      const res = await sendTurn(account, { model, question: text, conv, instructions, carried, signal: toolSignal })
      const modelId = String(chat.model).replace(new RegExp(`^${PROVIDER}/`), "")
      if (chat.stream === false) {
        const data = await aggregateOpenAI(res, modelId, { signal: toolSignal, idleMs })
        return new Response(JSON.stringify(data), { headers: { "content-type": "application/json; charset=utf-8" } })
      }
      return streamOpenAI(res, modelId, { signal: toolSignal, idleMs })
    } catch (e) {
      if (e?.cancelled || e?.name === "AbortError" || signal?.aborted) {
        return errorResponse(499, "ima: 请求已取消", { signIn: "kept" })
      }
      if (e instanceof ImaError && e.auth) {
        return errorResponse(401, `ima 登录被拒：${e.message}`, { signIn: "expired" })
      }
      if (e instanceof ImaError && e.busy) {
        return errorResponse(429, `ima: 算力额度不足/请求过于频繁（${e.message}），请稍后重试`, {
          signIn: "kept",
          retryAfter: 5,
        })
      }
      if (e instanceof ImaError && e.notAllowed) {
        return errorResponse(404, `ima: 这个账号不能用这个模型（${e.message}）`, { signIn: "kept" })
      }
      return errorResponse(502, `ima: ${e?.message ?? e}`, { signIn: "kept" })
    }
  }

  // ── 登录 ───────────────────────────────────────────────────────────────────
  const success = (account) => {
    saveSeed(account)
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
          qr = await startQrLogin({ open: true, port: Number(option("qrPort", 4391)) || 4391 })
        } catch (e) {
          return { url: "https://ima.qq.com", instructions: `二维码页没起来：${e?.message ?? e}`, method: "auto" }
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
              return { type: "failed", error: `扫码登录失败：${e?.message ?? e}` }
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
              const account = importLocalLogin()
              if (!account) {
                return {
                  type: "failed",
                  error:
                    "没找到本机 ima.copilot 的登录态。三种办法：① 打开客户端登录一次再退出；② 把导出的 JSON 放到 ~/.cache/magpie/ima/login.json；③ 改用上面的「微信扫码登录」。",
                }
              }
              return success(account)
            } catch (e) {
              return { type: "failed", error: `读取本机登录态失败：${e?.message ?? e}` }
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
              await readModels(account, {})
            } catch (e) {
              if (e instanceof ImaError && e.auth) {
                return { type: "failed", error: `ima 不接受这份登录态：${e.message}` }
              }
              if (e?.refused) return { type: "failed", error: `ima 拒绝了这个客户端身份：${e.message}` }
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
        models: staticModels().models,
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
        const fallback = staticModels().models
        const account = accountOf(auth)
        if (!account?.access) return fallback
        try {
          const fresh = await ensureFresh(account, { save: true })
          return publicModels(await ensureCatalog(fresh))
        } catch (e) {
          // 只有服务端说登录不行才报 expired；网络问题退回兜底目录，别让卡片变红
          if (e?.auth) throw Object.assign(new Error("ima 登录已失效，请重新登录"), { signIn: "expired" })
          log(`目录取不到（${e?.message ?? e}），先用兜底目录`, "warn")
          return fallback
        }
      },
    },

    // ═══ ④ 登录 / 请求接管 / 额度 / 签到 ═══════════════════════════════════
    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 2,
      refreshLead: REFRESH_LEAD_MS,
      methods,
      options: [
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
          label: "新会话捎带的历史轮数",
          description: "（默认 4）ima 的 session 过期或轮换时，把最近几轮对话带到新会话里。",
          default: 4,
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
          description: "（默认 45000）流式回答里多久没有新内容就判定中断。只有真实内容算续期，心跳不算。",
          default: 45000,
        },
      ],

      /** magpie 定时续期用；返回的 access 必须是插件自己的 JSON 记录。 */
      async refresh(auth) {
        const account = accountOf(auth)
        if (!account) throw Object.assign(new Error("ima 未登录"), { signIn: "expired" })
        try {
          const next = await refreshToken(account)
          clearUsageCache()
          clearActivityCache()
          return { access: recordOf(next).access, refresh: next.refresh, expires: next.expires }
        } catch (e) {
          // 网络/代理不通 ≠ 登录失效：报成可重试错误，magpie 才会稍后再试而不是写 lapsed
          if (isAuthFailure(e)) throw Object.assign(new Error(`ima 续期失败：${e?.message ?? e}`), { signIn: "expired" })
          throw Object.assign(new Error(`ima 续期暂时失败（网络问题，不是登录失效）：${e?.message ?? e}`), {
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
            const req = input instanceof Request ? input : null
            const headers = new Headers(init?.headers ?? req?.headers ?? {})
            let body = init?.body
            if (body == null && req) body = await req.clone().text()
            // 宿主取消信号必须一路透到上游：不然用户点了停止，ima 还在生成（付费模型照样扣算力）
            const signal = init?.signal ?? req?.signal ?? undefined
            return await handleChat(getAuth, { headers, body, signal })
          },
        }
      },

      async usage(getAuth) {
        let account
        try {
          account = accountOf(await getAuth())
        } catch {
          return { error: "读取登录态失败", windows: [], signIn: "kept" }
        }
        if (!account?.access) return { error: "ima 未登录", windows: [], signIn: "expired" }
        try {
          const fresh = await ensureFresh(account)
          return await readUsage(fresh)
        } catch (e) {
          return {
            error: `ima 额度读取失败：${e?.message ?? e}`,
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
          return { outcome: "failed", message: `ima 读取登录态失败：${e?.message ?? e}` }
        }
        if (!account?.access) return { outcome: "ineligible", message: "ima 尚未登录" }

        try {
          account = await ensureFresh(account)
        } catch (e) {
          return { outcome: "failed", message: `ima 续期失败：${e?.message ?? e}` }
        }

        const day = beijingDay()
        const key = `${account.uid}|${day}`
        const memo = claiming.get(key)
        if (memo && Date.now() - memo.at < CLAIM_COOLDOWN_MS) return memo.result

        const result = await (async () => {
          // ① 流水：唯一无法伪造的到账证据
          let grants = []
          try {
            grants = todayGrants(await readHistory(account), Date.now())
          } catch (e) {
            if (e?.auth) return { outcome: "failed", message: "ima 登录已失效，签到前先重新登录" }
          }

          const paid = dailyGrants(grants)
          if (paid.length) return summarizeCheckin({ grants, now: Date.now() })

          // ② 活动日历：今天能不能领
          const activity = await readActivity(account)

          // ③ 真正去领（默认开）
          let claim = null
          if (option("claimDaily", true) !== false) {
            try {
              claim = await claimDaily(account)
              if (claim.ok) {
                clearUsageCache()
                clearActivityCache()
              }
            } catch (e) {
              if (e?.auth) return { outcome: "failed", message: "ima 登录已失效，签到前先重新登录" }
              claim = { ok: false, message: String(e?.message ?? e) }
            }
          }

          // 领完再读一次流水：ima 的到账可能就在刚才
          if (claim?.ok) {
            try {
              const after = todayGrants(await readHistory(account), Date.now())
              if (dailyGrants(after).length) return summarizeCheckin({ grants: after, activity, claim, now: Date.now() })
            } catch {}
          }
          return summarizeCheckin({ grants, activity, claim, now: Date.now() })
        })()

        claiming.set(key, { at: Date.now(), result })
        log(`签到（${provider?.id ?? PROVIDER}）：${result.outcome} ${result.message ?? ""}`, "info")
        return result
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
  ensureFreshFor: (account) => account,
  cookieFor,
  isContextMessage,
  COPILOT_PREFIX,
  HOST,
  CLIENT_VERSION,
}
