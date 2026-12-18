// src/models.mjs —— ima 的模型目录 → magpie 的模型条目
//
// 目录来源 `/cgi-bin/model_manage/get_models`，同一个端点在两个 scene 下给两套表：
//   {}          免费知识库问答（不扣算力）
//   {"scene":1} Copilot（按倍率扣算力，名字里带 ×0.2 这类倍率）
// 两套里都可能带账号自己的自定义模型，所以按 (model_type, model_id) 去重。
//
// 免费 / 收费不靠猜：
//   model_token_copywriting 为空          → 免费
//   "×0.2" / "×4.5 闲时"                  → 收费，倍率可解析
// 解析不出来的收费说明照样标成收费（rate 留空），不会说成免费。

import { BASE, COPILOT_PREFIX, ROBOT, SDK, STATIC_MODELS } from "./constants.mjs"
import { numericLike } from "./http.mjs"

export const slug = (name) =>
  String(name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "") || "model"

export const isThinkingName = (name) => /think|思考/i.test(String(name ?? ""))

/** "×0.2" / "×4.5 闲时" → 0.2 / 4.5；解析不到返回 null（不猜） */
export function rateOf(copy) {
  const m = String(copy ?? "").match(/[×x]\s*(\d+(?:\.\d+)?)/i)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) ? n : null
}

/** 厂商自己声明的免费：倍率说明为空，或明确 ×0 */
export function isFree(copy) {
  const s = String(copy ?? "").trim()
  if (!s) return true
  const r = rateOf(s)
  return r !== null && r === 0
}

function entry(id, name, thinking, { free, rate }, { staticConfig = false, wireId = id } = {}) {
  return {
    id,
    name,
    api: { id: wireId, url: BASE, npm: SDK },
    status: "active",
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    // ima 的目录不下发上下文窗口。填 0 让宿主用它自己的模型库，
    // 写一个猜的数字会让 agent 提前压缩或超长报错。
    limit: { context: 0, output: 0 },
    // 契约按位置二选一：config 静态表读 tool_call，provider.models 动态表读
    // toolcall。ima 的问答接口只有单个 question 字符串，没有原生工具通道。
    ...(staticConfig ? { tool_call: false } : { toolcall: false }),
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      temperature: false,
      reasoning: !!thinking,
      // 能力位只描述宿主能否向该模型透传工具参数；ima 上游没有工具协议。
      toolcall: false,
      attachment: false,
      // 五类都要显式写：宿主对 output:{text:true} 判为「没说」
      // （inputSaid/outputsSaid 要求至少两类或有 false），
      // 于是仍按“未知”处理；写明 false 才是真的把能力说清楚。
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
    ...(free ? { free: true } : {}),
    ...(!free && rate !== null ? { rate } : {}),
  }
}

const rowKey = (row) => `${numericLike(row?.model_type ?? row?.type) ?? ""}:${String(row?.model_id ?? row?.id ?? "")}`
const rowsOf = (rows) => (Array.isArray(rows) ? rows : [])

/**
 * 两套目录 → { models, index }。
 *
 * models —— magpie 的 id → 条目
 * index  —— magpie 的 id → { type, modelId, robot, thinking, free, rate }
 */
export function buildCatalog(kbRows = [], copilotRows = [], { includeCopilot = true } = {}) {
  const models = {}
  const index = new Map()
  const byWire = new Map()
  // wire id 反查先到先得（免费 KB 先跑）：同 wire 跨 type 时不让 copilot 覆盖 free。
  const putWire = (id, v) => { if (!byWire.has(id)) byWire.set(id, v) }
  const used = new Set()
  // 两套目录里会重复出现同一个账号自定义模型：先到先得（免费目录先跑），只列一次
  const taken = new Set()

  const take = (rows, { robot, prefix }) => {
    const seen = new Set()
    for (const row of Array.isArray(rows) ? rows : []) {
      const type = numericLike(row?.model_type ?? row?.type)
      const modelId = String(row?.model_id ?? row?.id ?? "")
      const rawName = String(row?.model_name ?? row?.name ?? modelId ?? "").trim()
      if (!Number.isInteger(type) || !modelId || !rawName) continue
      const key = rowKey(row)
      if (seen.has(key) || taken.has(key)) continue
      const status = String(row?.service_status ?? row?.status ?? "").toLowerCase()
      if (row?.disabled === true || row?.enabled === false || ["disabled", "offline", "unavailable", "removed"].includes(status)) continue
      seen.add(key)
      taken.add(key)

      const copy = row?.model_token_copywriting
      const free = isFree(copy)
      const rate = free ? null : rateOf(copy)
      const thinking = isThinkingName(rawName)
      const shown = !free && rate !== null ? `${rawName} ×${rate}` : rawName

      const base = prefix + slug(rawName)
      let id = base
      if (used.has(id)) {
        id = `${base}-${type}`
        let n = 1
        while (used.has(id)) id = `${base}-${type}-${++n}`
      }
      used.add(id)
      models[id] = entry(id, shown, thinking, { free, rate }, { wireId: modelId })
      index.set(id, { id, name: shown, type, modelId, robot, thinking, free, rate })
      putWire(modelId, { id, name: shown, type, modelId, robot, thinking, free, rate })

      // 免费模型用 sub_model_infos 带一个深度思考变体，独立成模型用户才能选。
      for (const sub of Object.values(row?.sub_model_infos ?? {})) {
        const subType = numericLike(sub?.model_type)
        const subModelId = String(sub?.model_id ?? "")
        if (!Number.isInteger(subType) || !subModelId) continue
        if (subType === type && subModelId === modelId) continue
        const subKey = `${subType}:${subModelId}`
        if (seen.has(subKey)) continue
        seen.add(subKey)
        const subBase = `${prefix}${slug(rawName)}-think`
        let subId = subBase
        if (used.has(subId)) {
          subId = `${subBase}-${subType}`
          let n = 1
          while (used.has(subId)) subId = `${subBase}-${subType}-${++n}`
        }
        used.add(subId)
        const subName = `${shown} Think`
        models[subId] = entry(subId, subName, true, { free, rate }, { wireId: subModelId })
        index.set(subId, { id: subId, name: subName, type: subType, modelId: subModelId, robot, thinking: true, free, rate })
        putWire(subModelId, { id: subId, name: subName, type: subType, modelId: subModelId, robot, thinking: true, free, rate })
      }
    }
  }

  take(rowsOf(kbRows), { robot: ROBOT.KB, prefix: "" })
  if (includeCopilot) take(rowsOf(copilotRows), { robot: ROBOT.COPILOT, prefix: COPILOT_PREFIX })

  return { models, index, byWire }
}

/** 未登录 / 拉取失败时的兜底目录（免费那一套）。 */
export function staticModels({ staticConfig = false } = {}) {
  const models = {}
  const index = new Map()
  const byWire = new Map()
  for (const [id, name, type, modelId, thinking] of STATIC_MODELS) {
    models[id] = entry(id, name, thinking, { free: true, rate: null }, { staticConfig, wireId: modelId })
    index.set(id, { id, name, type, modelId, robot: ROBOT.KB, thinking, free: true, rate: null })
    if (!byWire.has(modelId)) byWire.set(modelId, { id, name, type, modelId, robot: ROBOT.KB, thinking, free: true, rate: null })
  }
  return { models, index, byWire }
}

export const _models = { entry, rowKey }
