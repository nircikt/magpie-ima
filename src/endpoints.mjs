// src/endpoints.mjs —— ima 的具体接口，一个函数一个端点
//
// 上层（index.mjs）只跟这些函数打交道，不拼 URL、不判断业务码。

import { randomUUID } from "node:crypto"
import { EP } from "./constants.mjs"
import { ImaError, numericLike, postJson, postSSE } from "./http.mjs"
import { applyTokens } from "./account.mjs"

/** 账号自己的模型目录。body 决定 scene：{} 免费 / {scene:1} Copilot。 */
export async function readModels(account, body = {}, { timeout = 20_000, fetchImpl } = {}) {
  const env = await postJson(EP.models, body, account, { timeout, fetchImpl })
  const rows = [env?.models, env?.data?.models, env?.list, env?.data?.list].find(Array.isArray)
  if (!rows) throw new ImaError("ima 的模型目录响应没有 models 数组", { kind: "shape" })
  return rows
}

/** 开一个会话。robot 决定是知识库问答（10000）还是 Copilot（15）。 */
export async function initSession(account, { name = "", robot = 10_000, msgsLimit = 20, signal, fetchImpl } = {}) {
  const env = await postJson(
    EP.initSession,
    { env_info: { interact_type: 2, robot_type: robot }, name: String(name).trim().slice(0, 50) || "新对话", msgs_limit: msgsLimit },
    account,
    { timeout: 15_000, signal, fetchImpl },
  )
  // session_id 在信封顶层，不在 data 里；读错位置就是「code 0 却没有 session_id」
  const id = String(env.session_id || env.sessionId || env.data?.session_id || "")
  if (!id) throw new Error("ima: init_session 没有返回 session_id")
  return id
}

/** 一问一答（SSE）。model 是 { type, modelId, robot }。 */
export async function ask(account, { sessionId, question, model, signal, fetchImpl }) {
  const robot = Number(model?.robot ?? 10_000)
  const body = {
    session_id: sessionId,
    robot_type: robot,
    question: String(question ?? ""),
    question_type: 2,
    command_info: { question_info: {} },
    client_id: randomUUID(),
    model_info: {
      model_type: Number(model?.type ?? 0),
      model_id: String(model?.modelId ?? ""),
      enable_enhancement: false,
    },
    // Copilot 的客户端会带这两项；带空的与不带等价，但带上更接近官方请求
    ...(robot === 15 ? { history_info: {}, client_tools: [] } : {}),
  }
  return await postSSE(EP.qa, body, account, { signal, fetchImpl })
}

/**
 * 换一个新 access token。
 * refresh_token 长效（约一年），每次续期都会轮换，所以必须写回账号记录。
 */
export async function refreshToken(account, { fetchImpl } = {}) {
  const refresh = String(account?.refresh || "")
  if (!refresh) throw Object.assign(new Error("ima 的登录态没有 refresh_token"), { auth: true, code: 41 })
  const env = await postJson(
    EP.refresh,
    { refresh_token: refresh, user_id: String(account?.uid || ""), registration_id: "" },
    { ...account, access: account.access || refresh },
    { timeout: 15_000, fetchImpl },
  )
  const data = env?.data ?? {}
  const token = String(env.token || env.Token || env.access_token || data.token || data.access_token || "")
  // 200/code 0 但没有 token 是形状漂移，不是服务端拒绝登录；不能误标 41/expired。
  if (!token) throw new ImaError("ima 的续期响应没有 token", { kind: "shape" })
  const raw = numericLike(
    env.token_valid_time ?? env.TokenValidTime ?? env.expires_in ?? data.token_valid_time ?? data.expires_in,
  ) || 7200
  const expires = raw > 1e12 ? raw : raw > 1e9 ? raw * 1000 : Date.now() + raw * 1000
  const next = applyTokens(account, {
    access: token,
    refresh: String(env.refresh_token || env.RefreshToken || env.refreshToken || data.refresh_token || data.refreshToken || refresh),
    expires,
  })
  return next
}
