// src/constants.mjs —— 常量、端点、静态兜底目录
//
// 一份文件集中放「会随 ima 版本变的东西」：域名、客户端指纹、端点路径、
// 兜底模型表。改版本只需要动这里。
//
// 环境变量（测试与自建网关用，正常使用不需要设）：
//   MAGPIE_IMA_HOST   覆盖 https://ima.qq.com
//   MAGPIE_IMA_CLIENT_TYPE  覆盖 CLIENT-TYPE 指纹

export const PROVIDER = "ima"
export const PROVIDER_NAME = "ima"
export const SDK = "@ai-sdk/openai-compatible"

const env = (key) => {
  try {
    return String(process.env[key] ?? "").trim()
  } catch {
    return ""
  }
}

/** ima 的站点根。测试把它指向本地 mock。 */
export const HOST = (env("MAGPIE_IMA_HOST") || env("IMA_HOST") || "https://ima.qq.com").replace(/\/+$/, "")
export const BASE = HOST + "/cgi-bin"

/** 端点表。全部相对 BASE，登录续期是唯一的站点根例外。 */
export const EP = {
  models: BASE + "/model_manage/get_models",
  initSession: BASE + "/session_logic/init_session",
  qa: BASE + "/assistant/qa",
  balance: BASE + "/token_manager/get_balance",
  history: BASE + "/token_manager/get_history",
  activityInfo: BASE + "/daily_login_activity/get_activity_info",
  checkIn: BASE + "/daily_login_activity/check_in",
  login: BASE + "/auth_login/login",
  refresh: HOST + "/auth_login/refresh",
  // 只读奖励位发现（实测存在）：activity_tab / 免登录前缀两套。
  rewardSlots: BASE + "/activity_tab/query_res_slots",
  rewardSlotsNl: BASE + "/activity_tab_nl/query_res_slots",
  // 只读活动列表发现（候选路由：真实响应形状以活体探测为准，不接写端点）。
  availableActivities: BASE + "/activity_tab/get_available_activities",
  availableActivitiesNl: BASE + "/activity_tab_nl/get_available_activities",
  // 会话详情（路由存在，参数校验明确）；只读，用于补历史形状验证。
  getSession: BASE + "/session_logic/get_session",
}

/**
 * 客户端指纹。
 *
 * CLIENT-TYPE 决定服务端拿哪一套模型目录回答：桌面客户端（256021）会带上
 * Copilot 的算力目录，网页版只会给网页能用的那部分。插件默认用桌面文档
 * 指纹取目录，失败时自动退回账号登录时自带的值（见 models.mjs）。
 */
export const CLIENT_TYPE = env("MAGPIE_IMA_CLIENT_TYPE") || "256021"
export const CLIENT_TYPE_WEB = "256053"
// 2026-12-18 从本机 2.7.0.5512 客户端的 x-ima-cookie 实测：
// PLATFORM=H5; CLIENT-TYPE=256021; WEB-VERSION=5.25.17
export const CLIENT_VERSION = "5.25.17"
export const WEB_VERSION = "999.999.999"

/** 桌面客户端的 QUA。账号没有自带 IUA 时用它。 */
export const IMA_APP_VERSION = env("MAGPIE_IMA_APP_VERSION") || "2.7.0.5512"
export const IMA_CHROMIUM_VERSION = env("MAGPIE_IMA_CHROMIUM_VERSION") || "150.0.7871.5701"

/** ima 自己要的 UA：Android 客户端的 okhttp。 */
export const API_UA = "okhttp/4.12.0"
export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 IMA/150.0.7871.5701"

/** 业务码。41/600001 = 登录问题；5/51 = 会话问题；3 = 限流忙；1411 = 模型不可用；300104 = Copilot 通道拒绝。 */
export const AUTH_CODES = new Set([41, 600001])
export const SESSION_CODES = new Set([5, 51])
export const BUSY_CODE = 3
export const NOT_ALLOWED_CODE = 1411
/** 实测：算力余额为 0 / Copilot 权益未开通时，robot_type=15 的 init_session/qa 回 200 + 300104。 */
export const COPILOT_DENIED_CODE = 300104
/** 终局文案：非流式 402 与流式错误帧共用，避免宿主把 300104 当可重试故障。 */
export const COPILOT_ZERO_MSG =
  "ima: Copilot 通道被拒绝（code 300104）：当前账号算力余额不足或 Copilot 权益未开通。请先在 ima 客户端领取每日福利/充值后重试；免费知识库模型仍可用。"
export const COPILOT_DENIED_HINT =
  "（Copilot 算力余额不足/额度不足或权益未开通；无需重试；免费知识库模型仍可用）"

/** 服务端实测：GetHistoryReq.PageSize 上限 20，超过直接报错（code 51）。 */
export const HISTORY_MAX_PAGE_SIZE = 20

/** 会话与目录的本地缓存参数。 */
export const SESSION_TTL_MS = 30 * 60 * 1000
export const SESSION_ROTATE_TURNS = 60
export const SESSION_CARRY_TURNS = 8
export const CATALOG_TTL_MS = 10 * 60 * 1000
// 目录没拉到（网络/代理抖动）不该按 10 分钟算“已缓存”：30s 后重试，
// 否则模型列表会一直停在兜底表上。
export const CATALOG_FAIL_TTL_MS = 30 * 1000
export const USAGE_TTL_MS = 60 * 1000
// 额度失败只短暂记住：连续打开额度面板时不必每次都打三个请求，但也不能
// 让一次抖动糊一分钟。
export const USAGE_FAIL_TTL_MS = 5 * 1000
export const ACTIVITY_TTL_MS = 5 * 60 * 1000
// 日历读失败只记 30 秒：一次代理抖动不该让「签到日历」消失 5 分钟。
export const ACTIVITY_FAIL_TTL_MS = 30 * 1000
export const REFRESH_LEAD_MS = 10 * 60 * 1000
export const TOKEN_TTL_SECONDS = 7200

/** 免费模型上游安全并发=1（实测 2 并发即 code3）。宿主并发上限降到 1。 */
export const MAX_CONCURRENCY = 1
/** 同账号+robot 最小发问间隔：吸收串行连问触发的 code3。 */
export const MIN_SEND_INTERVAL_MS = 1500
/** code3 瞬态限流内部有界重试：等待后再试，最多 2 次，仍忙才 surfaced。 */
export const BUSY_RETRY_MAX = 2
export const BUSY_RETRY_WAIT_MS = 4000
/** 历史捎带总字符预算（按轮整条丢最早，最新保底），替代纯条数截断。 */
export const CARRY_CHAR_BUDGET = 6000

/** 机器人：10000 = 知识库问答（免费），15 = Copilot（算力）。 */
export const ROBOT = { KB: 10000, COPILOT: 15 }

/** Copilot 模型 id 前缀，避免与免费目录同名模型撞车。 */
export const COPILOT_PREFIX = "copilot/"

/** 二维码页默认端口，被占就换随机端口。 */
export const QR_PORT = Number(env("MAGPIE_IMA_QR_PORT")) || 4391

export const ICON =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHJlY3Qgd2lkdGg9IjI0IiBoZWlnaHQ9IjI0IiByeD0iNiIgZmlsbD0iIzBkMTExNyIvPjxjaXJjbGUgY3g9IjguNSIgY3k9IjE0LjgiIHI9IjMuNCIgZmlsbD0iIzRkZWU5ZSIvPjxjaXJjbGUgY3g9IjE1LjYiIGN5PSI5LjYiIHI9IjQuMiIgZmlsbD0iI2Q2ZTgwNyIvPjxjaXJjbGUgY3g9IjExLjYiIGN5PSIxMi4yIiByPSIyLjIiIGZpbGw9IiNmZmYiLz48L3N2Zz4="

/**
 * 老版本目录里的模型 id → 现目录的等价物。
 *
 * ima 改过目录命名：`hy4-preview` 现在叫 `hy4`；`hy3` 在新目录里不再列出但
 * 服务端仍然接受（实测 model_type 0 / official_0 正常回答）。老会话里选过的
 * 模型 id 不能因为目录改名就 404，所以在这里映射。
 *
 *   字符串 → 现目录里的另一个 id
 *   [type, model_id, thinking] → 服务端仍接受但目录不列的模型
 */
export const LEGACY_ALIASES = {
  "hy4-preview": "hy4",
  "hy4-preview-think": "hy4-think",
  hy3: [0, "official_0", false],
  "hy3-think": [2, "official_2", true],
}

/**
 * 未登录 / 目录拉取失败时的兜底表。
 *
 * [id, 显示名, model_type, model_id, thinking]
 * 这些是免费知识库那一套；Copilot 目录按账号不同，登录后整份替换。
 */
export const STATIC_MODELS = [
  // 与 live 免费目录对齐（2026-12-18 实测）；legacy hy3/hy4-preview 走 LEGACY_ALIASES。
  ["hy4-flash", "Hy4 flash", 1003, "official_1003", false],
  ["hy4-flash-think", "Hy4 flash Think", 1004, "official_1004", true],
  ["hy4", "Hy4", 1001, "official_1001", false],
  ["hy4-think", "Hy4 Think", 1002, "official_1002", true],
  ["deepseek-v4.1-flash", "DeepSeek-V4.1-Flash", 3, "official_3", false],
  ["deepseek-v4.1-flash-think", "DeepSeek-V4.1-Flash Think", 1, "official_1", true],
  ["glm-5.3-flash", "GLM-5.3-Flash", 3000, "official_3000", false],
  ["glm-5.3-flash-think", "GLM-5.3-Flash Think", 3001, "official_3001", true],
]
