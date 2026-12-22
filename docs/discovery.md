# ima 模型与协议发现矩阵

状态含义：

- `verified`：本仓库代码、mock 与真实客户端/抓包证据一致；
- `candidate`：看到入口或可能有支持，但未完成真机验证，不能默认启用；
- `unsupported`：已确认当前 Magpie/插件适配层不支持；
- `blocked`：上游明确拒绝或当前账号无权限。

## 已验证

| 面 | 证据 | 状态 |
|---|---|---|
| 免费目录 | `POST /cgi-bin/model_manage/get_models` body `{}` | verified |
| Copilot 目录 | 同端点 body `{"scene":1}`，模型行带算力倍率 | verified |
| 文本问答 | `POST /cgi-bin/assistant/qa`，`question` 单字符串 | verified |
| 思考流 | SSE `THINKING` / `STRUCTURED_BLOCK.thinking_message` | verified |
| 正文流 | SSE `MESSAGE` / `STRUCTURED_BLOCK.text_message` | verified |
| 会话 | `POST /cgi-bin/session_logic/init_session`，`session_id` 在信封顶层 | verified |
| 额度 | `get_balance`、`get_history`、`get_activity_info` | verified |
| 登录 | 微信扫码、本机客户端导入、粘贴 cookie/JSON | verified |
| 续期 | `/auth_login/refresh`，refresh token 轮换 | verified |
| 奖励位发现 | `activity_tab/query_res_slots`（及 `_nl`），只读 `slot_data` | verified |
| 活动列表只读发现 | `activity_tab/get_available_activities`（及 `_nl`）：2026-12-19 活体返回 `code:0` + `activities:[{activity_id,activity_type,status,user_type,need_red_dot,rule,infos:{0:{entrance_text,jump_type,jump_url},…}}]` | verified |
| 静态兜底目录 | 与 live 免费 8 模型同步：hy4-flash/hy4/deepseek-v4.1-flash/glm-5.3-flash 及 Think；legacy hy3/hy4-preview 走别名 | verified |
| 宿主工具信封兼容（opt-in） | 1.0.27 本地协议转换：`src/toolbridge.mjs` + `src/projection.mjs` + `src/observability.mjs`，`tests/bridge-e2e.test.mjs` 对照假 ima 全绿；默认关，宿主负责工具执行 | verified（本地协议）/ candidate（真机工具链端到端） |

## 候选与边界

| 面 | 当前判断 | 处理 |
|---|---|---|
| 图像输入/图像理解 | candidate：未抓包验证模型可接收图片 | 不声明 `attachment`，不发送图片 |
| 图像生成/视频/音乐 | candidate：当前问答端点无媒体产物 | 不新增 provider 媒体模型，等实测 |
| 音频 TTS/ASR | candidate：未发现音频端点 | 不包装成 tool，也不声明音频模态 |
| embeddings / rerank | candidate：未发现独立端点 | 不暴露到 chat 模型列表 |
| OpenAI Responses / Anthropic Messages / Gemini | unsupported：ima 不是这些协议 | 只由 `assistant/qa` 适配层翻译 |
| WebSocket / AG-UI / 私有 RPC | candidate：未见公开入口 | 若后续抓包发现，另建协议适配器 |
| 原生 tools / function calling | unsupported：问答仅收单字符串 | 默认 `toolcall:false`；opt-in 兼容信封不是上游原生工具调用 |
| 会话历史读取 | candidate：`session_logic/get_session` 路由存在，需有效 session_id 验形状 | 当前仍由客户端拼历史，不默认启用 |
| 每日福利 `check_in` | verified：`{"type":1}` + 有效宿主登录态 HTTP 200 `code:0`、`reward_received:50`；重复 `code:1002` | 宿主签到与卡片「立即签到」直接领取，流水复核到账 |
| 周奖励 / 连签奖励领取 | unsupported：日历有明确的连签/周奖励行（如 `连续7天签到解锁`）可只读看到，但 `check_in` `type:2`（WeeklyBonus）未验证 | 只读呈现日历行，不调用 `type:2`，不自动领 |
| 其它活动写端点 | candidate/unsupported：`complete_activity`、`report_activity` 等未验证 | 只读发现 + 打开官方福利页，不自动领，不宣称支持未验证写端点 |
| Copilot 健康复检 | candidate/unsupported：卡片动作只强制重读已验证的 `get_balance`；未发现独立健康端点，余额恢复不等于 Copilot 推理可用 | 仅作余额提示；实际可用性以真实 `init_session` / `qa` 成功或 `300104` 为准，不新增探活写入 |

## 升级后的复验

Magpie 或 ima 客户端升级后重新执行：

1. 免费与 Copilot 目录各拉一次，记录模型 id、类型、倍率、上下文/模态；
2. 对新增候选模型做一次最小真实 chat，不把“目录存在”当“聊天可用”；
3. 检查 SSE 是否新增事件、终帧或错误信封；
4. 更新本矩阵后再改模型能力位，不根据网页 bundle 里的字符串直接宣称支持。
