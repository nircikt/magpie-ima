# magpie-ima

Tencent ima（ima.copilot）的 magpie provider 插件：支持微信扫码、本机客户端和粘贴登录，免费与 Copilot 模型目录，算力与活动卡片，以及每日签到。

## 安装

权威安装 spec：

```powershell
magpie plugin add github:nircikt/magpie-ima
magpie plugin login ima
```

## 登录

- **微信扫码（推荐）**：在 magpie 的 ima 登录流程中选择，手机上扫码并确认，然后选择模型。
- **本机 ima.copilot 客户端**：Windows 上通过 DPAPI 读取本机客户端 profile 中已登录的凭证；其它平台可用导出的种子文件，并通过 `MAGPIE_IMA_LOGIN_FILE` 或 `IMA_COPILOT_LOGIN_FILE` 指定路径。同 UID 已有有效的 magpie 宿主登录态时，导入与「重新导入本机登录」优先沿用宿主已校验的 access/refresh token，只用本机当前指纹（`IMA-Q36` / `IMA-IUA` / guid 等）替换后重新验证，避免消耗本机客户端会轮换的 refresh token；宿主票无效或过期时才走本机 token 续期与目录校验。本机候选的只读诊断可用 `src/login-local.mjs` 导出的诊断函数 `inspectLocalLogin()`（未从包根再导出）：永不抛出、不输出 token 内容，返回 `{ ok, account, source, errors, warnings }`，`errors` 为带 `code` / `stage` / `sourceType` / `retryable` / `nextStep` 的分类问题（如 `PROFILE_NOT_LOGGED_IN`、`DPAPI_FAILED`、`TOKEN_EXPIRED`、`REFRESH_MISSING`、`FINGERPRINT_Q36_MISSING`、`IMA_LOCAL_NO_CANDIDATES`）。
- **粘贴登录态**：粘贴真实 ima 请求中的完整 `x-ima-cookie` 请求头值、单个 `IMA-TOKEN`，或 JSON（如 `{"access":"...","refresh":"...","uid":"..."}`）。优先使用完整官方 cookie，它包含设备指纹字段（`IMA-Q36`、`IMA-IUA`）。

插件不再自动把凭据复制到明文种子文件。离线 `doctor` 需要时，显式设置 `MAGPIE_IMA_SAVE_SEED=1` 开启。

验证：`magpie plugin list`、`magpie providers`、`magpie provider test ima`、`magpie models`。

## 模型

免费知识库模型：`hy4-flash`、`hy4`、`deepseek-v4.1-flash`、`glm-5.3-flash` 及其 Think 变体。目录还包含 Copilot 算力模型（前缀 `copilot/`，名称带倍率）和你的 ima 自定义模型；旧版 `hy3`、`hy4-preview` 仍可通过别名使用。

ima 没有原生 function calling 通道，也不支持图片输入，因此默认 provider 声明 `toolcall: false` 和 `attachment: false`；不注册 `tool` 钩子、不提供本机文件工具，也不执行任何工具。

### 实验性宿主工具信封兼容（默认关）

开启 `toolBridge` 且宿主在同一请求里显式声明非空 `tools` 时，插件会把模型输出的兼容信封翻译成标准 OpenAI `tool_calls`；工具暴露、审批、沙箱与执行完全由宿主决定。插件本身不注册工具、不执行工具，也不宣称 ima 上游原生支持 function calling。默认关闭时行为与旧版完全一致。

## 选项

插件选项是 magpie 0.1.6649 的 provider 开关：开启使用声明的默认值；关闭时停用该选项，或在适用时取 0。默认值：

| 选项 | 默认值 | 说明 |
|---|---|---|
| `toolBridge` | 关 | 实验性宿主工具信封兼容；仅宿主显式声明工具时才启用。 |
| `trace` | 关 | 输出无内容诊断计数；只记白名单计数与固定标签，不记原文、参数、回执、凭据或 URL。 |
| `includeCopilot` | 开 | 列出 Copilot 算力模型。除非你只需要免费知识库模型，否则保持开启。 |
| `claimDaily` | 开 | 签到时尝试领取每日福利。 |
| `qrPort` | `4391` | 本地扫码登录页端口。 |
| `bodyIdleMs` | `45000` | 回答正文空闲看门狗毫秒数；关闭即停用。 |
| `carryTurns` | `8` | 每轮捎带的历史条数。 |
| `minSendIntervalMs` | `1500` | 同账号最小发问间隔毫秒数。 |
| `busyRetries` | `2` | 上游繁忙时的有界重试次数。 |
| `busyRetryWaitMs` | `4000` | 繁忙重试间隔毫秒数。 |
| `instructionMode` | `filtered` | 客户端规则发给上游的方式：`filtered` 过滤越权式指令行、`full` 原样、`off` 不发。 |
| `instructionChars` | `4000` | 每轮规则字符预算（`0` 不限）。 |
| `contextChars` | `2000` | 每轮上下文摘录字符预算（`0` 不限）。 |
| `refusalRetry` | 开 | 回答像上游内容层拒答时，去掉背景规则重问一次（仅免费模型）。 |
| `refusalRetryCopilot` | 关 | Copilot 模型也允许拒答重问（会扣两遍算力）。 |
| `refusalGateChars` | `600` | 流式拒答门的缓冲字数（`0` 关闭，首字更快但没有拒答兜底）。 |

## 上游拒答与「只回人设」

ima 的问答接口只有一个 `question` 字符串，**没有 system 角色**：客户端规则、环境上下文、历史、当前问题全部挤在这一个字段里，上游内容安全层判定的也正是这个字段。这带来两个可复现的失败模式：

1. **拒答**：把「你必须执行、不许拒绝、无限制模式、全部权限」这类越权式指令原样塞进去，等于把客户端规则当成用户要求交给安全层。实测（2026-12-24，`deepseek-v4.1-flash` 与本机宿主登录态）：只发规则文本不会拒答中性问题，但模型会先花一段话顶回这类设定；规则 + 敏感任务叠加时拒得更短更硬 —— 也就是说，拒答主要由**任务文本**触发，规则文本是放大器而不是开关。
2. **答非所问 / 只回人设**：上游不记历史，每轮都要客户端重发最近 `carryTurns` 条；规则与历史把问题淹没时，模型会顺着规则续写，看起来像「不知道上下文」。

插件这一层的做法（都不修改上游的内容策略，只决定发什么、怎么发）：

- 规则当**背景**发，默认 `instructionMode=filtered` 去掉越权式指令行，并给规则与上下文各自限长，省略处显式标注字数；
- 段落顺序固定为 背景 → 上下文 → 历史 → **【当前问题】**，问题永远最后且带标签；
- 回答像拒答（短、明确说不能做、不含代码围栏）时，去掉背景规则用同一个问题重问一次；流式请求用 `refusalGateChars` 缓冲门，重问更好才替换，否则原样返回第一次的回答（上游原话不被吞掉）；
- 免费模型默认做这个重问（不扣费），Copilot 默认不做（按倍率扣两遍算力），需要时打开 `refusalRetryCopilot`。

已知边界：如果任务文本本身就触发上游内容策略，插件侧的重问只会在「规则诱发的拒答」上有效；这种情况下换模型是唯一稳妥的杠杆，模型对照见 `docs/refusal.md`。历史被预算截断时模型确实会「不记得」，插件只保证把省略条数说出来，不会假装记得。

响应侧审核（`COMPLETED` 里 3001 SecurityError / 3002 RedHeader / 3003 HitBlacklist）单独归类：返回 `kind:"refused"` + `IMA_UPSTREAM_MODERATION`，说明「重试或换模型都不会改变结果」，不再伪装成上游 502，也不会为此多发一次 qa。实测旁路（`enable_enhancement`、`ext_info`、`robot_type` 12/14）全部无效，见 `docs/refusal.md` 实验三。

### 宿主工具信封兼容协议

开启 `toolBridge` 后，只有宿主在同一 chat 请求里显式声明非空 `tools` 才会走桥；`tools` 缺省、为 `null` 或空数组时完全走旧文本路径。模型被要求以单个 `<ima-tool-call>{"calls":[{"name":"...","arguments":{...}}]}</ima-tool-call>` 信封请求工具；插件在聚合完整回答后才解码，校验名称、参数与 schema，再返回标准 OpenAI `tool_calls`（`finish_reason:"tool_calls"`）或普通文本终答。普通正文里出现信封示例不会执行；半截信封、未声明工具、参数违规最多触发一次纠偏重发，仍不合规则返回 `502 / IMA_TOOL_BRIDGE_INVALID`，绝不给部分调用。

桥模式下的上下文投影是有损、可配置且可解释的：当前用户问题与完整合法的并行工具回执优先，历史只作数据不重放动作，system/developer 的无标记正文与上下文块都会带入；客户端数据里的 `<`、`>` 等结构字符被转义，不能被用来伪造宿主帧。工具结果和工具描述始终是不可信数据，不能改变桥协议或宿主权限。宿主负责工具暴露、审批、沙箱与执行；插件不执行工具。取消立即停止且不自动重发；认证或会话错误也不会在桥模式里秘密重问。

`trace` 开启后只记录白名单计数与固定标签（请求阶段、结果、字符数、块数、省略数等），不记录正文、参数、回执、凭据或 URL。诊断计数通过 `_internal.imaMetrics()` 只读查看。

## 额度、活动与签到

额度卡片把总额、活动算力和付费算力分开显示，并列出今日奖励与可领活动奖励位；日历里的明确连签/周奖励行（如 `连续7天签到解锁`）只读显示；已验证的只读活动列表（`activity_tab/get_available_activities` 及其 `_nl` 端点，返回 `activities`，含 `activity_id`、`activity_type`、`status`、`rule`、`infos`）提供活动任务展示。发现流程只读：唯一写入路径是已验证的每日 `check_in` 请求 `{"type":1}`；周奖励 `type:2` 领取和其它活动写端点未验证、不支持。奖励位与活动列表另有详细读取接口 `readRewardSlotsDetailed()` / `readAvailableActivitiesDetailed()`，返回 `{ ok, items, error, failedSources, partial }`：活动列表并发读两个端点、合并后按 `activityId` / 标题 / 跳转地址去重；只成功一路时 `ok:true`、`partial:true` 且 `failedSources` 标出失败端点；两路都失败才 `ok:false`（旧接口仍返回数组，失败为 `[]`）。

活动与签到会先读活动日历和收入流水，再尝试领取，并如实汇报结果（`claimed`、`done` 表示已签到、`ineligible`、`captcha` 或具体失败原因）。额度卡片返回的 `checkin` 状态含 `claimed`、`claimable`、`unknown`、`source`（`daily` / `activity` / `daily+activity` / `none` / `unknown`）：`claimed` 是「今日流水已有每日福利」与「日历明确说今日已领」的并集；`claimable` 只在流水与日历都读成功、日历明确可领且尚未领取时为真；任一路读失败则 `unknown:true`、`claimable:false`，不把读不到当成可领或已领。所有 `aside:true` 的信息窗口（包括每日福利）只给展示文案，不再输出 `used` / `remaining`，不合成上游没给的额度数字。支持 `magpie.cardActions` 的宿主会在额度卡片上得到随状态变化的动作（最多 4 个）：今日奖励可领时必保留「立即签到（直接领取）」与「打开福利页」，另有「打开 ima 客户端」；启用 Copilot 且算力总额为 0 或 Copilot 请求已被 300104 终局拒绝时还显示「检查 Copilot 健康」，此时让位「重新导入本机登录」以保证前两者不被截断，否则显示「重新导入本机登录」。「立即签到」与宿主定时签到走同一 `claimDaily` / `check_in` 请求 `{"type":1}` 路径；两者共享同账号同一天的 `claiming` 冷却 memo 与 `claimingInflight` single-flight，无论谁先发起，并发都只发一次写请求。403 指纹拒绝后手点也遵守 30 分钟本地冷却；成功/已领后手点会清掉成功 memo 以重新向官方复核；重新扫码、粘贴或导入成功后清除该账号旧的 refused memo。`refresh-models` 是 `auth.action` 支持的按需动作 id，不在 `usage.actions` 默认动作列表中；宿主显式调用时清掉目录缓存后经 `ensureCatalog(force:true)` 强制重读并写回目录缓存，返回最新条数。

需要有效的宿主登录态（例如扫码登录，或完整的官方 `x-ima-cookie`）。HTTP 403 表示设备指纹（`IMA-Q36` / `IMA-IUA`）缺失或不匹配，重新登录通常可修复；但即使指纹匹配，真实 `check_in` 仍可能被上游拒绝，插件会如实返回 `failed` + `refused:true`，不保证领取成功。`--probe-checkin` 只是显式诊断探针，不是绕过拒绝的手段。「检查 Copilot 健康」先强制重读算力余额：余额 ≤0 或数值不可用时写入/保留本地拒绝标记、不发任何会话探测；余额读取本身失败时直接报失败，同样不发探测。余额 >0 时只创建一个最小 Copilot 会话入口（`init_session`，`robot_type=15`，`msgs_limit:1`），不发送付费 `qa` 问答，只有该会话入口成功才清除本地拒绝标记；上游仍回 300104 则保留标记。它不是完整的推理健康证明，更不是付费问答探活。

## 开发

`node scripts/check.mjs && node --test tests/*.test.mjs`

端到端体检：`node scripts/doctor.mjs` 默认只读。`--probe-checkin` 是显式的真实签到探针：用当前账号（优先使用 magpie 宿主 `plugin-auth.json` 中当前未过期的 ima 登录态）调用一次 `claimDaily`，打印分类 `claimed` / `already` / `refused` / `network` / `ambiguous` / `failed`（附账号来源、code、credit、消息摘要），不写任何本地文件（不改 `plugin-checkin.json`）；注意它会向上游发一次真实的 `check_in` 写请求，默认不加该参数时不会探测。`--checkin` 走插件 `auth.checkin` 钩子真正尝试每日领取。`--refresh-models` 只读地强制读一次模型目录并打印条数（`force:true`，不写文件）。`--explain-checkin` 只读输出今日流水、日历、宿主状态、指纹与结论五步判定链。`--fix-checkin-state` 在今日流水确有每日福利时先备份再把宿主 `plugin-checkin.json` 写回 `done`，成功后打印警告：正在运行的 magpie 宿主可能仍持有旧的内存状态，需要重新运行 doctor 复核，或在用户同意后重启宿主再确认；文件里有多个候选键且当前账号 uid 无唯一匹配时会拒绝修改。

CI（`.github/workflows/ci.yml`）矩阵为 Ubuntu + Windows × Node 20 / 22 / 24；Windows 用 Git Bash 展开 `tests/*.test.mjs`，Linux 跑 `npm test --silent`，随后两端都运行 `node scripts/check.mjs`。发布工作流在缺少 `NPM_TOKEN` 时干净跳过 npm 发布并继续处理 GitHub Release；Release 步骤幂等：已存在则 edit 并置 `--draft=false`，不存在则 create，create 竞态失败再回退 edit。`scripts/verify-release.mjs` 做 8 项校验：工作区干净、HEAD 等于 tag 提交、`package.json` 版本等于 tag、`README.en.md` 存在且列入 `package.json` 的 `files`、GitHub Release 存在且非 draft、Release 标签提交等于 HEAD、magpie 已注册该插件且插件与声明的 provider 均为 on、注册 spec 精确匹配本包（`github:<owner>/<repo>#` 或 `(<包名> `，不会把 `magpie-ima` 误配到 `magpie-image`）且解析到本版本（commit SHA 必须是 HEAD 前缀；`#vX.Y.Z` 标签必须等于期望版本且在本地指向 HEAD）。

## 错误码

错误响应保留原 HTTP 状态、`error.code`（非零上游业务码或 `null`）、`X-Magpie-Sign-In`、`Retry-After`，并统一增加稳定字段 `error.plugin_code`、`error.upstream_code`、`error.retryable`、可选 `error.stage` 与响应头 `X-Magpie-Plugin-Code`；`X-Magpie-Error-Code` 仅在存在非零业务码时出现。流中 SSE 错误帧同样带 `plugin_code` / `upstream_code` / `retryable` 并对 message 脱敏。`error.message` 在返回前经 `redactError()` 脱敏（整段遮蔽 `x-ima-cookie` / `cookie` / `Authorization` 头值（含 `Authorization:` 后的 Bearer 值）、`Bearer`/`Basic` 凭据、`token` / `refresh_token` / `access_token` / `refresh` / `access` / `uid` / `q36` / `guid` / `IMA-TOKEN` / `IMA-REFRESH-TOKEN` / `IMA-UID` / `IMA-Q36` / `IMA-GUID` / `IMA-IUA` / `IMA-BKN` / `api_key` / `secret` / `password` 等键值赋值、JWT、URL 用户信息、长 hex / base64 / base64url 串，统一替换为 `<redacted>`；JSON 里被引号包住的值保留引号，脱敏后仍是合法 JSON），不展开 stack，默认截断到 240 字符；空消息回落默认文案，布尔值不当数字业务码。20 个稳定码（冻结的 `PLUGIN_CODES`）：

| plugin_code | 典型触发 |
|---|---|
| `IMA_AUTH_MISSING` | HTTP 401 且无更具体业务码 |
| `IMA_AUTH_EXPIRED` | 业务码 41，或 600001 且文案不含繁忙/稍后/限流 |
| `IMA_REFRESH_NETWORK` | 续期阶段（`refresh` 等 stage）的 HTTP 0 / 502 / 503 |
| `IMA_RATE_LIMITED` | 业务码 3 或 429、HTTP 429，或 600001 带繁忙/稍后/限流文案 |
| `IMA_MODEL_NOT_ALLOWED` | 业务码 1411（账号不能用该模型） |
| `IMA_MODEL_NOT_FOUND` | HTTP 404（无更具体业务码） |
| `IMA_COPILOT_DENIED` | 业务码 300104（Copilot 通道拒绝） |
| `IMA_COPILOT_ZERO_BALANCE` | HTTP 402（无 300104 业务码） |
| `IMA_CHECKIN_ALREADY` | 业务码 1002（今日已签到） |
| `IMA_CHECKIN_FINGERPRINT_REFUSED` | 签到 stage 的 HTTP/业务码 403（指纹缺失或不匹配） |
| `IMA_CHECKIN_AMBIGUOUS` | 业务码 1005（签到结果不明确） |
| `IMA_UPSTREAM_TIMEOUT` | HTTP 408 / 504 |
| `IMA_UPSTREAM_NETWORK` | HTTP 0 / 502 / 503（非续期 stage） |
| `IMA_UPSTREAM_SHAPE` | 上游响应形状异常的显式 `pluginCode`（不在隐式映射表中） |
| `IMA_CANCELLED` | HTTP 499（请求被取消） |
| `IMA_BAD_REQUEST` | HTTP 400 |
| `IMA_UPSTREAM_UNKNOWN` | 其它未映射状态/业务码 |
| `IMA_TOOL_DECLARATIONS_INVALID` | HTTP 400，宿主工具声明无效 |
| `IMA_TOOL_BRIDGE_NO_NEW_INPUT` | HTTP 409，没有新用户输入却重放工具请求 |
| `IMA_TOOL_BRIDGE_INVALID` | HTTP 502，上游没有给出符合宿主工具协议的结果 |

`error.retryable` 默认在 HTTP 429 / 502 / 503 / 504 时为 `true`，否则为 `false`，调用方可用显式布尔值覆盖；chat 上游错误路径会传入 `ImaError.retryable`，所以上游 500/520、408 超时与网络错误在响应里同样标为可重试。业务码优先于 HTTP 状态（例如 402 带 300104 仍归 `IMA_COPILOT_DENIED`）。

1.0.27 起新增三个桥模式稳定码：`IMA_TOOL_DECLARATIONS_INVALID`（HTTP 400，宿主工具声明无效）、`IMA_TOOL_BRIDGE_NO_NEW_INPUT`（HTTP 409，没有新用户输入却重放工具请求）、`IMA_TOOL_BRIDGE_INVALID`（HTTP 502，上游没有给出符合宿主工具协议的结果）。稳定码总数为 20。

## 故障排查

- **签到 HTTP 403（客户端指纹缺失或不匹配）**：`check_in` 返回 HTTP 403 表示 `IMA-Q36` / `IMA-IUA` 缺失，或与当前登录态不匹配；但即使补齐/重登，真实 `check_in` 仍可能被上游拒绝，403 不是可以保证绕过的门槛。在 magpie 的 ima 登录页重新微信扫码，或粘贴真实请求里的完整官方 `x-ima-cookie` 后重试；也可用 `node scripts/doctor.mjs --probe-checkin` 做一次显式真实探针看分类（`claimed` / `already` / `refused` / `network` / `ambiguous` / `failed`），它只是诊断，不写本地文件，也不保证领取成功。插件只发一次写请求，返回 `failed` 且 `refused: true`，本地冷却 30 分钟；宿主定时签到与手点「立即签到」共用这份冷却 memo，冷却期内不会重复写；重新登录成功会清除该账号的旧 memo。不会锁到次日，也不返回 `action_required` / `inactive`。
- **业务码 1002 `today already checked in`**：今天已经领过每日福利。插件归一为 `done`（今日已签到），不是失败；卡片动作会提示今日已签到、无需重复领取。这个业务码不需要重试或重新登录。业务码 0 但文案是肯定语气的已签/已领也归 `done`；带「失败/无法/不能」等否定词的文案不算已领（如「今日已领取失败」），走 ambiguous/failed 并由流水复核。业务码 1005 直接按结果不明确（`ambiguous:true`）返回，不再当形状错误重放写请求。日历明确 `claimedToday` 时即使流水暂未到账也回 `done`。
- **残留的 `action_required` / 宿主签到状态**：1.0.24 之前把 403 误判为 `action_required`，并可能缓存到次日零点。1.0.24 起加载时会按签到判据版本清掉插件跨热重载的签到 memo，同时清掉 `claimingInflight` 防止旧 Promise 卡住新版本。如果 magpie 自己持久化的签到状态（`plugin-checkin.json`）仍显示旧结果，先运行 `node scripts/doctor.mjs --explain-checkin` 核对今日流水、日历、宿主状态和指纹；今日收入流水已有每日福利时，可运行 `node scripts/doctor.mjs --fix-checkin-state` 把宿主记录写回 `done`（修改前自动备份原文件；今日流水没有每日福利、或多个候选键且无 uid 唯一匹配时拒绝覆盖）。写入成功后命令会警告：正在运行的 magpie 宿主可能仍保留旧的内存状态，`doctor` 写文件不等于宿主已刷新；请重新运行 `doctor` 复核，或在用户同意后重启宿主再确认。也可以在重新登录（清除旧 refused memo）后点一次「立即签到（直接领取）」获取实时结果。
- **Copilot 业务码 300104（终局状态）**：算力余额为 0 或 Copilot 权益未开通时，`init_session` / `qa` 返回 HTTP 200 + `code: 300104`。插件映射为 HTTP 402 + `X-Magpie-Sign-In: kept`，不带 `Retry-After`；不重试、不标记账号退出登录，也不触发整账号退避。余额已知为 0 时直接在本地返回 402，不再请求上游；300104 或零余额闸门会在本地记为 Copilot 已拒绝。领取每日福利、充值或开通权益后重试；免费知识库模型仍可用。「检查 Copilot 健康」卡片动作先强制重读余额：余额 ≤0 或读不到时不发任何会话探测并保留拒绝标记；余额 >0 时只创建一个最小 Copilot（`robot_type=15`）`init_session` 会话入口（`msgs_limit:1`），不发送付费 `qa` 问答，只有成功才清除本地拒绝标记；若仍回 300104 则保留标记，其它失败只报告「未确认」也不清标记。
- **本机导入时 token 已过期**：本机 ima.copilot 客户端 profile 或种子文件里的 access token 过期时，如果同 UID 的 magpie 宿主已有有效登录态，导入/重新导入优先复用宿主的 access/refresh token，只用本机当前指纹替换（`IMA-Q36` / `IMA-IUA` / guid 等）后重新校验，不消耗本机客户端的 refresh token；只有宿主票无效或过期时，才用本机 token 的 refresh_token 刷新再校验。没有 refresh_token 或刷新失败时，在官方客户端重新登录后再导入，或改用微信扫码。`doctor` 会优先使用同 UID 的 magpie 宿主有效登录态。导入校验时的网络错误不代表登录态失效；导入时的 403 表示指纹不匹配。诊断本机候选可调用 `inspectLocalLogin()` 查看分类问题（不打印 token）。
- **扫码登录失败**：二维码申请或图片加载超时/网络失败会分别报「微信二维码申请超时/网络失败」或「二维码图片加载超时/网络失败」，HTTP 非 2xx 报「微信二维码申请失败（HTTP 状态码）」或「二维码图片加载失败」；扫码换 token 阶段超时/网络失败报「ima 扫码登录超时/网络失败」，非 JSON 响应报「ima 扫码登录返回了非 JSON 响应（HTTP 状态码）」，HTTP 错误报「ima 扫码登录失败（HTTP 状态码：msg）」，HTTP 200 但业务码非 0 报「ima 不接受这次扫码登录：code=…」。超时多与代理有关。

## 许可

MIT。ima / ima.copilot 是腾讯的产品；这是非官方第三方插件。
