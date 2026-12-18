// src/chat.mjs —— OpenAI chat.completions ↔ ima 单问会话的翻译层
//
// ima 的真实形状（实测）：
//   MESSAGE          {"Text":"增量"}            正文增量
//   THINKING         {"Message":"增量","Status":1}  思考增量；Status:2 是结束
//   STRUCTURED_BLOCK 客户端新版把上面两种包在 Data.text_message / Data.thinking_message
//   COMPLETED        {"Code":0}                 业务码在 200 的 body 里
//   SUGGEST_QUESTION 猜你想问，不是答案，必须丢
//   HEARTBEAT / QA_START / SESSION_START / CLOSE
//
// ima 不返回 token 用量，所以 usage 一律写 0 —— 绝不按字符数编。

import { randomBytes } from "node:crypto"
import { COPILOT_DENIED_CODE } from "./constants.mjs"
import { ImaError, numericLike } from "./http.mjs"

const TEXT_KEYS = ["Text", "text", "Content", "content", "Delta", "delta", "Msg", "msg", "reply", "Reply", "answer", "Answer"]
const CONTROL = new Set(["COMPLETED", "CLOSE", "INNER_EXCEPTION", "ERROR", "FAILED"])
const IGNORED = new Set(["HEARTBEAT", "QA_START", "SESSION_START", "SUGGEST_QUESTION"])
const MAX_SSE_EVENT_CHARS = 1 << 20

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v)

/** 一条消息的文字部分。图片只会变成一句说明，不会静默丢掉。 */
export function partText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return content == null ? "" : String(content)
  return content
    .map((p) => {
      if (typeof p === "string") return p
      if (p?.type === "text" || p?.type === "input_text") return p.text ?? ""
      if (p?.type === "image_url" || p?.type === "image") return "[一张图片；ima 的模型看不到图]"
      return ""
    })
    .filter(Boolean)
    .join("\n")
}

/**
 * DSH（以及别的客户端）会把 AGENTS.md、运行时上下文、技能目录当 **user 消息**
 * 追加在真正的任务后面。这些不是问题：当成最后一问，ima 会回答「技能目录里
 * 没有这个任务」。所以要从提问与历史里滤掉。
 */
export function isContextMessage(m) {
  const text = partText(m?.content).trim()
  return (
    text.startsWith("<system-reminder>") ||
    text.startsWith("Current runtime context.") ||
    text.includes("<available_skills>") ||
    text.includes("The following workspace instructions are relevant")
  )
}

function messageText(m) {
  return m && typeof m === "object" ? partText(m.content).trim() : ""
}

export function systemText(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => (m?.role === "system" || m?.role === "developer") && !isContextMessage(m))
    .map(messageText)
    .filter(Boolean)
    .join("\n\n")
}

/**
 * system/developer 角色里塞进来的运行时上下文、技能目录、工作区规则，不能丢：
 * 它们正是 agent 当前任务的事实来源。ima 只认一个 question 字符串，因此把它们
 * 作为「已提供上下文」附在真正任务后面，而不是当成独立问题或静默删掉。
 */
export function contextText(messages) {
  const blocks = (Array.isArray(messages) ? messages : [])
    .filter((m) => (m?.role === "system" || m?.role === "developer" || m?.role === "user") && isContextMessage(m))
    .map(messageText)
    .filter(Boolean)
  if (!blocks.length) return ""
  return "以下是客户端已经提供的上下文、技能目录与工作区规则，请直接当作事实使用：\n\n" + blocks.join("\n\n")
}

/** 最后一条有文字的 user 消息；工具回执不是问题。 */
export function lastUser(messages) {
  const list = Array.isArray(messages) ? messages : []
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]
    if (m?.role !== "user" || isContextMessage(m)) continue
    // 最后一条普通 user 就是本轮问题；空内容应让上层报 400，不能倒回去
    // 把更早的旧问题当成这一轮。
    return { text: messageText(m), index: i }
  }
  return { text: "", index: -1 }
}

/** 每轮都捎上最近几轮：ima 单问会话服务端不记历史，复用 session 也得带客户端上下文。 */
export function transcript(messages, lastIndex, limit = 8) {
  const list = Array.isArray(messages) ? messages.slice(0, Math.max(0, lastIndex)) : []
  const turns = []
  for (const m of list) {
    if (!["user", "assistant"].includes(m?.role) || isContextMessage(m)) continue
    const text = messageText(m)
    if (!text) continue
    turns.push({ role: m.role, text: text.slice(0, 2000) })
  }
  const n = Number(limit)
  const kept = Number.isFinite(n) && n > 0 ? turns.slice(-Math.floor(n)) : []
  if (!kept.length) return ""
  return (
    "以下是本次对话之前的内容，供你参考：\n\n" +
    kept.map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${t.text}`).join("\n\n") +
    "\n\n现在回答新的问题。"
  )
}

/** 一个对话的稳定 id：magpie 的 sessionID 优先，否则第一条 user 文本。 */
export function conversationOf(messages, sessionId) {
  if (sessionId) return "session:" + String(sessionId).slice(0, 160)
  const list = Array.isArray(messages) ? messages : []
  const first = list.find((m) => m?.role === "user" && !isContextMessage(m) && messageText(m))
  return first ? "first:" + messageText(first).slice(0, 400) : ""
}

function firstText(candidates) {
  for (const cand of candidates) {
    if (!isObject(cand)) continue
    for (const k of TEXT_KEYS) {
      const v = cand[k]
      if (typeof v === "string" && v) return v
    }
  }
  return ""
}

export function eventObject(raw) {
  if (!raw) return null
  try {
    const v = JSON.parse(raw)
    return isObject(v) ? v : null
  } catch {
    return null
  }
}

export function eventText(raw, pre) {
  const doc = pre ?? eventObject(raw)
  if (!doc) return ""
  const candidates = [doc]
  const data = doc.Data ?? doc.data
  if (isObject(data)) {
    candidates.push(data)
    const tm = data.text_message ?? data.textMessage
    if (isObject(tm)) candidates.push(tm)
  }
  return firstText(candidates)
}

export function eventThinking(raw, pre) {
  const doc = pre ?? eventObject(raw)
  if (!doc) return ""
  const msg = doc.Message ?? doc.message
  if (typeof msg === "string") return msg
  const data = doc.Data ?? doc.data
  const tm = data?.thinking_message ?? data?.thinkingMessage
  return typeof tm?.Message === "string" ? tm.Message : ""
}

/** 控制事件的业务错误；null 表示没出错。构造 ImaError 保留 auth/busy/session 语义。 */
export function eventError(name, raw, pre) {
  if (!CONTROL.has(name)) return null
  if (name === "CLOSE") return null
  const doc = pre ?? eventObject(raw) ?? {}
  const data = isObject(doc.Data) ? doc.Data : isObject(doc.data) ? doc.data : null
  const rawCode = doc.Code ?? doc.code ?? data?.Code ?? data?.code
  const parsedCode = numericLike(rawCode)
  const hasCode = rawCode !== undefined && rawCode !== null && String(rawCode).trim() !== ""
  if (name === "COMPLETED" && (!hasCode || parsedCode === null)) {
    return new ImaError("ima 的 COMPLETED 事件没有有效业务码", { kind: "shape" })
  }
  const code = parsedCode ?? 0
  const msg = String(doc.Msg || doc.msg || data?.Msg || data?.msg || "")
  if (doc.success === false || (isObject(doc.error) && !msg)) {
    const errText = typeof doc.error?.message === "string" ? doc.error.message.trim() : ""
    return new ImaError(msg || errText || describeCode(code), { code })
  }
  // FAILED / INNER_EXCEPTION / ERROR 是明确失败事件：即使没带 Code
  // （或 Code 写成 0）也不能当成功，否则空回答会被 finish 成 stop。
  if (name === "FAILED" || name === "INNER_EXCEPTION" || name === "ERROR") {
    if (code === 0 && !msg) return new ImaError(`ima 返回了 ${name} 事件（没有错误码）`, { kind: "shape" })
    return new ImaError(msg || describeCode(code), { code })
  }
  if (code === 0) return null
  return new ImaError(msg || describeCode(code), { code })
}

export function describeCode(code) {
  if (code === 3) return "ima 暂时没有回答（code 3，通常是短时间连问太多被限流，等几秒再试）"
  if (code === 1411) return "这个账号不能用这个模型（code 1411）"
  if (code === COPILOT_DENIED_CODE) return "ima Copilot 通道被拒绝（code 300104，常见于算力余额为 0 或权益未开通）"
  if (code === 41) return "ima 登录过期（code 41）"
  if (code === 600001) return "ima 拒绝了这次请求（code 600001）"
  if (code === 5 || code === 51) return `ima 会话已失效（code ${code}）`
  return `ima 返回 code ${code}`
}

/**
 * 逐事件读 ima 的 SSE。
 *
 * idleMs：body 空闲看门狗 —— 只认真实 `data:` 行续期，`HEARTBEAT`/`: keepalive`
 * 注释不续期。首字节后上游挂死时不能等满 10 分钟的 fetch timeout。
 * signal：宿主取消时立刻停 reader，别让上游继续跑（Copilot 计费模型直接省钱）。
 */
export async function readImaStream(res, onEvent, { idleMs = 45_000, signal } = {}) {
  const reader = res.body?.getReader()
  if (!reader) throw new Error("ima 的回答没有 body")
  const dec = new TextDecoder()
  let buf = ""
  let event = ""
  let data = []
  let timer = null
  let kick = null
  // 首字前收紧：连 THINKING 都没有的静默按 idleMs 的 40%（下限 15s）判死，
  // 上游「接了连接但不吐字」不用干等满 45s。收到任一内容事件后恢复全额。
  let sawContent = false
  const arm = () => {
    if (timer) clearTimeout(timer)
    if (!idleMs) return
    const wait = sawContent ? idleMs : Math.min(idleMs, Math.max(15_000, Math.floor(idleMs * 0.4)))
    timer = setTimeout(() => kick?.(new ImaError(`ima 回答中断：${Math.round(wait / 1000)}s 没有新内容（body 空闲）`, { kind: "timeout" })), wait)
    timer.unref?.()
  }
  // idle 必须先建好：宿主可能在进入本函数前就已经 abort，onAbort 需要 kick。
  const idle = new Promise((_, rej) => { kick = rej })
  const onAbort = () => kick?.(Object.assign(new Error("请求已取消"), { name: "AbortError", cancelled: true }))
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  const CONTENT_EVENTS = new Set(["MESSAGE", "THINKING", "STRUCTURED_BLOCK"])
  const flush = () => {
    if (!event && !data.length) return
    const raw = data.join("\n")
    const name = event || "message"
    event = ""
    data = []
    // 只有内容类事件才续期看门狗。HEARTBEAT / QA_START / SESSION_START /
    // SUGGEST_QUESTION 的 data: 行不算「上游还活着」。
    if (CONTENT_EVENTS.has(name) && raw) { sawContent = true; arm() }
    // 同一事件只 JSON.parse 一次，doc 传给三个提取函数复用（旧签名兼容）。
    onEvent(name, raw, eventObject(raw))
  }
  // SSE 规范：空行才是事件边界，event:/data: 可以任意顺序。旧代码在 event:
  // 行上先 flush，data 在前时事件名还是 "message"，正文被静默丢掉。
  const noteLine = (line) => {
    if (line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^ /, ""))
      if (data.reduce((n, s) => n + s.length, 0) > MAX_SSE_EVENT_CHARS) {
        throw new ImaError("ima: 单个 SSE 事件超过 1 MiB", { kind: "shape" })
      }
      // 事件名已知且是内容类才续期；data 在 event 前时等 flush 再判。
      if (CONTENT_EVENTS.has(event)) { sawContent = true; arm() }
    } else if (!line) flush()
    else if (line.startsWith(":")) { /* keepalive 不续期 */ }
    else if (line.startsWith("event:")) { event = line.slice(6).trim() }
  }
  // SSE 允许 LF / CRLF / CR-only。按字符推进，CR 在块尾时留到下一块再判定，
  // 避免把 CRLF 拆成两个空行；EOF 的尾行也必须冲刷，不能丢最后一个 data:。
  const consumeLines = (final = false) => {
    let start = 0
    let i = 0
    while (i < buf.length) {
      const ch = buf.charCodeAt(i)
      if (ch === 10) {
        noteLine(buf.slice(start, i))
        i += 1
        start = i
      } else if (ch === 13) {
        if (i + 1 >= buf.length && !final) break
        noteLine(buf.slice(start, i))
        i += 1
        if (buf.charCodeAt(i) === 10) i += 1
        start = i
      } else {
        i += 1
      }
    }
    if (start) buf = buf.slice(start)
    if (buf.length > MAX_SSE_EVENT_CHARS) {
      throw new ImaError("ima: SSE 未完成行超过 1 MiB", { kind: "shape" })
    }
    if (final && buf) {
      noteLine(buf.replace(/\r$/, ""))
      buf = ""
    }
  }
  try {
    arm()
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), idle])
      if (done) break
      buf += dec.decode(value, { stream: true })
      if (buf.charCodeAt(0) === 0xfeff) buf = buf.slice(1)
      consumeLines()
    }
    buf += dec.decode()
    consumeLines(true)
    flush()
  } finally {
    if (timer) clearTimeout(timer)
    if (signal) signal.removeEventListener?.("abort", onAbort)
    reader.cancel().catch(() => {})
  }
}

const chunkId = () => "chatcmpl-" + randomBytes(12).toString("hex")

/**
 * 流式：ima 的 MESSAGE/THINKING → chat.completion.chunk。
 *
 * finish 必须**先**发带 finish_reason:"stop" 的帧再关流，否则客户端会报
 * "Stream ended without finish_reason"。
 */
export function streamOpenAI(res, modelId, { signal, idleMs, includeReasoning = false } = {}) {
  const id = chunkId()
  const created = Math.floor(Date.now() / 1000)
  const enc = new TextEncoder()
  // 消费者断开/取消时把上游 reader 也停掉，别让 ima 继续生成（付费模型直接省钱）
  const stop = { fn: null }
  return new Response(
    new ReadableStream({
      cancel(reason) {
        try { stop.fn?.(reason) } catch {}
      },
      start(controller) {
        let closed = false
        let sawText = false
        let terminalSeen = false
        const frame = (obj) => {
          if (closed) return
          try {
            controller.enqueue(enc.encode("data: " + JSON.stringify(obj) + "\n\n"))
          } catch {
            // 下游已取消：标记关闭，别再 enqueue，也别让异常冒到上游读取循环
            closed = true
          }
        }
        const delta = (d) =>
          frame({
            id,
            object: "chat.completion.chunk",
            created,
            model: modelId,
            choices: [{ index: 0, delta: d, finish_reason: null }],
          })
        const finish = () => {
          if (closed) return
          // 上游已经给出终态事件（COMPLETED/CLOSE）时不再陪它保持连接；
          // 正常 EOF 时这里也已读完，abort 是幂等的。
          try { stop.fn?.() } catch {}
          // 零正文不能 finish 成 stop：宿主会记一次「成功的空回答」，
          // agent 拿到空串当结论，错误分类完全失效。
          if (!sawText) return fail(new ImaError("ima 没有返回任何内容", { kind: "shape" }))
          frame({
            id,
            object: "chat.completion.chunk",
            created,
            model: modelId,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          })
          closed = true
          try { controller.enqueue(enc.encode("data: [DONE]\n\n")) } catch {}
          try { controller.close() } catch {}
        }
        const fail = (err) => {
          if (closed) return
          // 错误已判定：先掐上游 reader，别陪跑到上游自然结束（付费模型还在扣算力）。
          try { stop.fn?.() } catch {}
          const code = Number(err?.code ?? 0) || 0
          const hint = err?.auth
            ? "（登录已失效，请重新登录）"
            : err?.busy
              ? "（请求过于频繁，触发限流；非欠费/余额不足，无需充值，稍等几秒）"
              : err?.copilotDenied
                ? "（Copilot 算力/权益不足，请先领取每日福利或充值；免费知识库模型仍可用）"
                : ""
          frame({
            error: {
              message: `${String(err?.message ?? err)}${hint}`,
              type: "api_error",
              code: code || null,
              ...(err?.auth ? { signIn: "expired" } : {}),
            },
          })
          closed = true
          try { controller.enqueue(enc.encode("data: [DONE]\n\n")) } catch {}
          try { controller.close() } catch {}
        }
        delta({ role: "assistant" })
        // 内部取消控制器：下游 cancel()/宿主 signal/空闲看门狗 都能立刻掐断上游读取
        const ctl = new AbortController()
        stop.fn = () => { try { ctl.abort() } catch {} }
        if (signal) {
          if (signal.aborted) ctl.abort()
          else signal.addEventListener("abort", () => { try { ctl.abort() } catch {} }, { once: true })
        }
        readImaStream(res, (name, raw, doc) => {
          if (closed) return
          const bad = eventError(name, raw, doc)
          if (bad) return fail(bad)
          if (name === "COMPLETED" || name === "CLOSE") terminalSeen = true
          if (name === "THINKING" || name === "STRUCTURED_BLOCK") {
            const t = eventThinking(raw, doc)
            if (t && includeReasoning) {
              sawText = true
              delta({ reasoning_content: t })
            }
          }
          // MESSAGE / STRUCTURED_BLOCK 是已知正文事件；非控制、非心跳的未知
          // 事件（含 data 在 event 前时默认的 "message"）也尝试按正文解析，
          // 不再静默丢弃。
          if (name === "MESSAGE" || name === "STRUCTURED_BLOCK" || (!CONTROL.has(name) && !IGNORED.has(name))) {
            const t = eventText(raw, doc)
            if (t) {
              sawText = true
              delta({ content: t })
            }
          }
          if (["THINKING", "MESSAGE", "STRUCTURED_BLOCK"].includes(name)) return
          if (CONTROL.has(name)) finish()
        }, { signal: ctl.signal, idleMs }).then(
          () => terminalSeen ? finish() : fail(new ImaError("ima 回答在终帧前结束（上游连接被截断）", { kind: "shape" })),
          fail,
        )
      },
    }),
    {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    },
  )
}

/** 非流式：同一个流读完拼成 chat.completion。 */
export async function aggregateOpenAI(res, modelId, { signal, idleMs, includeReasoning = false } = {}) {
  let text = ""
  let thinking = ""
  let failed = null
  let terminalSeen = false
  // 一旦判定失败立刻掐上游 reader：付费模型不该陪跑到流自然结束，错误也要马上
  // 冒给调用方，而不是等剩余字节读完。内部 ctl 与宿主 signal 合并。
  const ctl = new AbortController()
  const onHostAbort = () => { try { ctl.abort() } catch {} }
  if (signal) {
    if (signal.aborted) ctl.abort()
    else signal.addEventListener("abort", onHostAbort, { once: true })
  }
  try {
    await readImaStream(res, (name, raw, doc) => {
      if (failed) return
      const bad = eventError(name, raw, doc)
      if (bad) {
        failed = bad
        try { ctl.abort() } catch {}
        return
      }
      if (name === "COMPLETED" || name === "CLOSE") {
        terminalSeen = true
        try { ctl.abort() } catch {}
        return
      }
      if (includeReasoning && (name === "THINKING" || name === "STRUCTURED_BLOCK")) thinking += eventThinking(raw, doc)
      if (name === "MESSAGE" || name === "STRUCTURED_BLOCK" || (!CONTROL.has(name) && !IGNORED.has(name))) {
        text += eventText(raw, doc)
      }
    }, { signal: ctl.signal, idleMs })
  } catch (e) {
    // 内部止损 abort 会把 readImaStream 打成 AbortError；真实原因是业务错误。
    if (failed) throw failed
    if (terminalSeen) {
      // 合法终帧后主动 abort：忽略内部 reader 的取消异常。
    } else {
      throw e
    }
  } finally {
    if (signal) signal.removeEventListener?.("abort", onHostAbort)
  }
  if (failed) throw failed
  if (!terminalSeen) throw new ImaError("ima 回答在终帧前结束（上游连接被截断）", { kind: "shape" })
  // 零正文不是成功：上游 200 但只有 COMPLETED、空 body、或答案在插件不认识的
  // 事件里时，必须报错而不是返回 finish_reason:"stop" 的空回答。
  if (!text && !thinking) throw new ImaError("ima 没有返回任何内容", { kind: "shape" })
  return {
    id: chunkId(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelId,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text, ...(thinking ? { reasoning_content: thinking } : {}) },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
}

export function errorResponse(status, message, { signIn, retryAfter, code } = {}) {
  const headers = { "content-type": "application/json; charset=utf-8" }
  if (signIn) headers["X-Magpie-Sign-In"] = signIn
  if (retryAfter) headers["Retry-After"] = String(retryAfter)
  return new Response(
    JSON.stringify({
      error: {
        message: String(message ?? "ima 请求失败"),
        type: "api_error",
        code: Number.isFinite(Number(code)) && Number(code) !== 0 ? Number(code) : null,
      },
    }),
    { status, headers },
  )
}

export const _chat = { TEXT_KEYS, CONTROL, chunkId }
