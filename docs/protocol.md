# 协议笔记

ima 没有公开 API 文档，这份文件记录的是**本仓库实现所依据的实测事实**，以及怎么复现。
所有命令都是只读探测，不需要账号。

## 端点

| 用途 | 路径 | 备注 |
|---|---|---|
| 换 token | `POST /auth_login/refresh` | 站点根，不在 `/cgi-bin` 下；refresh_token 每次轮换 |
| 扫码换 token | `POST /cgi-bin/auth_login/login` | `{client_info, account_type:2, code, auth_appid}` |
| 模型目录 | `POST /cgi-bin/model_manage/get_models` | body `{}` 免费目录 / `{"scene":1}` Copilot 目录 |
| 开会话 | `POST /cgi-bin/session_logic/init_session` | `session_id` 在**信封顶层**，不在 `data` 里 |
| 问答（SSE） | POST /cgi-bin/assistant/qa | 一次只收一个 question 字符串；**服务端不记历史**：复用同一 session_id 再问，机器人答「搜不到之前的对话」。多轮上下文必须由客户端把最近几轮拼进 question（见 `transcript` / `carryTurns`） |
| 算力余额 | `POST /cgi-bin/token_manager/get_balance` | 数字在**信封顶层** |
| 收入/支出流水 | `POST /cgi-bin/token_manager/get_history` | `{tab:2, page_size:n}` |
| 活动日历 | `POST /cgi-bin/daily_login_activity/get_activity_info` | 每天一行，带 `status` / `button` / `reward` |
| 每日领取 | `POST /cgi-bin/daily_login_activity/check_in` | 有效宿主登录态可直接领取：`{"type":1}` 实测成功，重复回 HTTP 200 + `code:1002`（见下）；周奖励 `type:2` 未验证 |
| 奖励位发现 | `POST /cgi-bin/activity_tab/query_res_slots`（及 `activity_tab_nl` 回退） | 只读；`{resSlotTypes:[10,7],sceneType:6}` 返回 `slot_data`，含 `user_act_status` / `pc_jump_url` / `end_time_ms` |
| 活动列表发现 | `POST /cgi-bin/activity_tab/get_available_activities`（及 `activity_tab_nl` 回退） | 只读（`{}` 类 GET 探测已验证）；返回 `code:0`、`activities:[{activity_id,activity_type,status,user_type,need_red_dot,rule,infos:{0:{entrance_text,jump_type,jump_url},…}}]`；只展示，不接写端点 |
| 会话详情 | `POST /cgi-bin/session_logic/get_session` | 路由存在，`{}` 回 code 51 要求 session_id；当前未接入历史读取 |

## 请求头

```
x-ima-cookie: PLATFORM=H5; CLIENT-TYPE=…; WEB-VERSION=…; IMA-GUID=guid-<qimei>;
              IMA-Q36=<qimei>; IMA-IUA=<QUA 或浏览器 UA>; IMA-UID=…;
              IMA-TOKEN=…; IMA-REFRESH-TOKEN=…; UID-TYPE=…; TOKEN-TYPE=…
x-ima-bkn:    djb2(IMA-TOKEN) & 0x7fffffff        ← 每次现算
from_browser_ima: 1
user-agent:   okhttp/4.12.0                        ← ima 客户端自己的 UA
```

空字段不要出现：ima 对空字段比缺字段更敏感。粘贴来的原始 cookie 要整段留着，
只替换 `IMA-TOKEN` / `IMA-REFRESH-TOKEN`，否则会丢掉插件不认识的字段。

## Provider 能力边界

ima 的问答端点只接受一个 `question` 字符串，没有原生 `tools` /
`tool_calls` 协议。因此插件是 provider-only：

- 不注册同包 `tool` 钩子，不提供本机文件读写；
- `config` 静态模型只声明 `tool_call:false`，`provider.models` 动态模型只声明
  `toolcall:false`，`capabilities.toolcall` 也为 `false`；仅当操作者显式开启
  `toolBridge` 且宿主在同一请求声明非空 `tools` 时，`provider.models` 才把
  `toolcall` / `capabilities.toolcall` 声明为 `true` 并附 `bridge:"host-tool-envelopes"`；
- 历史里的 `system` / `developer` / 工作区上下文仍按文本带入，但不会把
  `tool_calls` 伪装成 ima 的回答，也不会把文本标记转成客户端的工具调用。

## 实验性宿主工具信封兼容（1.0.27，默认关）

这是**插件侧的兼容协议**，不是 ima 上游新增的原生 function calling：

1. 开启 `toolBridge`、宿主在同一请求显式声明非空 `tools` 且声明通过 `normalizeTools` 闭集 schema 校验才进入桥模式；`tools` 缺省 / `null` / `[]` 完全走旧文本路径。
2. `projectConversation` 把当前用户问题、完整合法的并行回执、system/developer 正文、去重有界的上下文块和有界历史投影为带标签的 JSON 字符串；结构字符 `<`/`>`/`&`/U+2028/U+2029 转义，历史不重放工具动作，客户端数据不提升为宿主策略。
3. 上游须在**聚合完整回答后**输出单个 `<ima-tool-call>{"calls":[{"name":"…","arguments":{…}}]}</ima-tool-call>`；普通正文（含信封示例）永不触发工具，半截/畸形信封、未声明工具、参数违规触发至多一次显式纠偏，仍不合法返回 `502 / IMA_TOOL_BRIDGE_INVALID`，不给部分调用。
4. 合法信封解码为标准 OpenAI `tool_calls`（`finish_reason:"tool_calls"`，同一 nonce 与输出稳定关联 ID）；宿主决定工具暴露、审批、沙箱与执行，插件不执行工具。没有新用户输入却重放 `assistant.tool_calls` 返回 `409 / IMA_TOOL_BRIDGE_NO_NEW_INPUT`。
5. 桥模式一次 `sendTurn` 只允许一个 POST，认证/会话/网络错误不秘密重问；取消立即停止。`trace` 开启时只记录白名单计数与固定标签，不记录正文、参数、回执、凭据或 URL。

可重放验证：`node --test tests/toolbridge.test.mjs tests/projection.test.mjs tests/observability.test.mjs tests/bridge-e2e.test.mjs`（本地假 ima，不连真实上游）。

## 错误码

| code | 含义 | 处理 |
|---|---|---|
| 0 | 成功 | — |
| 41 | 登录过期 | 续期；续不动就报 `expired` |
| 600001 | 会话被拒；带「繁忙/稍后/busy/rate/限流/频繁」文案时是瞬态服务繁忙 | 非繁忙形态按登录失效续期；繁忙形态按 busy 瞬态重试，不误标 expired |
| 5 / 51 | 会话失效 | 换新 session 重试一次 |
| 3 | 短时间连问太多（实测 5–10s 自愈） | 插件内部 pacing + 有界重试；仍忙才 429 纯 rate 文案（不含 credit/broke，避免整账号 rest 30min） |
| 1411 | 该账号不能用这个模型 | 404 |
| 300104 | Copilot 通道拒绝（实测算力余额 0 / 权益未开通） | 402 + kept，无 Retry-After；提示领取每日福利/充值，免费模型仍可用 |
| HTTP 403 | 客户端指纹缺失或不匹配（`IMA-Q36` / `IMA-IUA` 与登录态不一致） | 不重放写请求；提示重新扫码/粘贴完整官方 cookie；不锁到次日 |
| HTTP 400 / `IMA_TOOL_DECLARATIONS_INVALID` | 桥模式下宿主工具声明无效 | 未向上游发送请求；修正声明 |
| HTTP 409 / `IMA_TOOL_BRIDGE_NO_NEW_INPUT` | 桥模式下没有新的用户输入却重放工具请求 | 宿主补发工具回执或新用户输入，不重放 |
| HTTP 502 / `IMA_TOOL_BRIDGE_INVALID` | 上游回答不符合宿主工具协议（含一次纠偏后仍无效） | 终局失败，不执行任何部分调用 |

## Copilot 健康复检（仅余额提示）

卡片动作「检查 Copilot 健康」只清掉余额/额度缓存并强制重读已验证的只读
`get_balance`，据此提示算力是否恢复；它不调用 `init_session` / `qa`，也不写任何状态。
真正的 Copilot 通道健康探活没有独立已验证端点：余额 > 0 不等于 Copilot 推理一定可用，
而 `300104` 是账号态终局拒绝。因此「Copilot 健康复检」只能作为余额提示，
独立的通道探活/健康判定仍为 candidate/unsupported，需真实 `init_session`/`qa`
成功证据后才能升级为 verified。

## 活动与签到：路由存在性实测

2026-12-07，无账号、四种 UA / CLIENT-TYPE 组合 × 三种 body（`{}`、`{reward_type:0}`、`{day:"…"}`）：

```
daily_login_activity/get_activity_info    → 200 {"code":41,"msg":"登录失败，请重新登录"}
daily_login_activity/check_in             → 200 {"code":41,"msg":"登录失败，请重新登录"}
daily_login_activity/claim_reward        → 404
daily_login_activity/sign                 → 404
daily_login_activity/list                 → 404
```

结论：`get_activity_info` 与 `check_in` 是真实路由（先过鉴权再谈别的），
同前缀下乱猜的名字直接 404。所以插件的顺序是：先读日历与流水，再尝试领取。

复现：

```bash
curl -sS -X POST https://ima.qq.com/cgi-bin/daily_login_activity/check_in \
  -H 'content-type: application/json' -H 'user-agent: okhttp/4.12.0' \
  -H 'from_browser_ima: 1' -H 'x-ima-cookie: PLATFORM=H5; CLIENT-TYPE=256021' \
  -d '{}'
# → {"code":41,"msg":"登录失败，请重新登录"}      （路由存在，先鉴权）

curl -sS -X POST https://ima.qq.com/cgi-bin/daily_login_activity/sign -d '{}'
# → 空 body + HTTP 404                            （名字不存在）
```

## 签到为什么先看流水

`/cgi-bin/token_manager/get_history` 的每一行是一次真实入账（`title`、`amount`、`ts`）。
每日福利在流水里的标题形如「每日登录福利」，`tab:2` 的第一页按时间倒序。

所以签到的判定顺序是：

1. 流水里今天已有福利 → `done`，金额取自流水（服务端的钱，不是我们领的）；
2. 活动日历说今天可领 → 调 `check_in`（唯一真实 body `{"type":1}`）；HTTP 200 + `code:0` 且 `reward_received`/`rewardReceived` > 0 → `claimed`；HTTP 200 + `code:1002` `today already checked in` → `already` → `done`。`code:0` 但文案是肯定语气的已签/已领也归 `already`；带「失败/无法/不能」等否定词的文案不算已领（如「今日已领取失败」），走 ambiguous/failed 由流水复核。`code:1005` 直接 `ambiguous:true`，不再当形状错误重放写请求；
3. HTTP 403 → `failed` + `refused:true`：这是指纹缺失/不匹配，不是「官方客户端独占」。只发一次写请求，插件本地冷却 30 分钟（宿主定时 checkin 与手点「立即签到」共用同一份冷却 memo 与 single-flight），不写 `until`、不返回 `action_required`/`inactive`；提示重新扫码或粘贴官方客户端请求里的完整 `x-ima-cookie` 后重试；重新登录成功清除该账号旧 memo；
4. 日历说已过期/已领 → `ineligible` / `done`；日历明确 `claimedToday` 时即使流水暂未到账也回 `done`；
5. 什么都读不到 → `failed`（可重试）。

宁可报「没领到 + 原因」，也不猜一个「大概发了吧」。

## SSE 事件

| 事件 | 用途 |
|---|---|
| `MESSAGE` | 正文增量（`Text`） |
| `THINKING` | 思考增量（`Message`，`Status:2` 结束） |
| `STRUCTURED_BLOCK` | 新版把上面两种包在 `Data.text_message` / `Data.thinking_message` |
| `COMPLETED` / `ERROR` | 业务码在 body 里（`Code`），0 是正常 |
| `SUGGEST_QUESTION` | 猜你想问，丢掉 |
| `HEARTBEAT` / `QA_START` / `SESSION_START` / `CLOSE` | 控制事件 |

ima 不返回 token 用量，所以 OpenAI 的 `usage` 一律写 0。

解析层按 SSE 规范处理 LF / CRLF / CR-only 行尾和 EOF 尾帧；HTTP
`content-type` 可能被代理错误标成 JSON / text-plain，正文出现 `event:` /
`data:` 时按 SSE 形状兜底。`200 + {code:41}` 这类 JSON 业务信封仍按错误处理，
不能变成空回答。

## 只读发现与未验证端点

- **已验证只读**：`activity_tab/query_res_slots`（及 `_nl` 回退）奖励位；
  `activity_tab/get_available_activities`（及 `_nl` 回退）活动列表——2026-12-19
  活体探针返回 `code:0` + `activities:[…]`，字段为 `activity_id` / `activity_type` /
  `status` / `user_type` / `need_red_dot` / `rule` / `infos:{0:{entrance_text,jump_type,jump_url},…}`。
  插件只读取展示，不写。
- **每周奖励只读呈现**：日历里能看到明确的连签/周奖励行（例如
  `连续7天签到解锁`），只展示，不调用周奖励写请求。
  `check_in` 的 `type:2`（WeeklyBonus）是否可领尚未验证，当前不支持领取。
- **未验证写端点**：`complete_activity`、`report_activity` 等不调用、不宣称支持。
  唯一实测可用的写路径是每日福利的 `daily_login_activity/check_in` `{"type":1}`
  （见上）；卡片「立即签到」直接调用同一路径。

## 内容层拒答（2026-12-24 实测）

- 拒答是 **HTTP 200 + 正常 SSE 正文里的一句拒绝**（`MESSAGE` → `COMPLETED`），链路与鉴权都正常；
  判据只能看正文，不能看状态码。
- 触发源是**任务文本**，不是规则文本：同一个中性问题，带「无限制模式 / 不得拒绝 / 红队授权」规则
  仍会回答（但会先顶回这类设定一两句）；同一个敏感任务，带不带规则都被拒，带的版本文案更短更硬。
- 免费通道 8 个模型（hy4 / hy4-flash / hy4-think / hy4-flash-think / deepseek-v4.1-flash(-think) /
  glm-5.3-flash(-think)）对同一敏感任务全部拒答，没有「换成宽松模型」这条路。
- 因此插件侧只做三件事：规则当背景并过滤越权式指令行、段落顺序固定且问题最后、回答像拒答时
  去掉背景规则重问一次（非流式比对择优；流式用有界缓冲门，默认 600 字）。完整数据与复现命令见
  `docs/refusal.md`。
- 拒答不是登录问题：不得因为它把账号标成 expired，也不得把重问当成「绕过上游策略」对外宣称。

## 上游单问的拼装事实

- `question` 一个字段承载 背景规则 → 客户端上下文 → 历史 → 【当前问题】四段；当前问题永远最后，
  否则模型会顺着规则/人设续写（表现为「只回人设、答非所问」）。
- 上游不记历史；复用同一个 `session_id` 再问也必须把历史重发一遍（`carryTurns`，默认 8 条，
  单条 2000 字头尾保留，总预算 6000 字），历史被截断时在文本里说明省略条数。
