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
- **本机 ima.copilot 客户端**：Windows 上通过 DPAPI 读取本机客户端 profile 中已登录的凭证；其它平台可用导出的种子文件，并通过 `MAGPIE_IMA_LOGIN_FILE` 或 `IMA_COPILOT_LOGIN_FILE` 指定路径。同 UID 已有有效的 magpie 宿主登录态时，导入会沿用其设备指纹与原始 cookie。
- **粘贴登录态**：粘贴真实 ima 请求中的完整 `x-ima-cookie` 请求头值、单个 `IMA-TOKEN`，或 JSON（如 `{"access":"...","refresh":"...","uid":"..."}`）。优先使用完整官方 cookie，它包含设备指纹字段（`IMA-Q36`、`IMA-IUA`）。

插件不再自动把凭据复制到明文种子文件。离线 `doctor` 需要时，显式设置 `MAGPIE_IMA_SAVE_SEED=1` 开启。

验证：`magpie plugin list`、`magpie providers`、`magpie provider test ima`、`magpie models`。

## 模型

免费知识库模型：`hy4-flash`、`hy4`、`deepseek-v4.1-flash`、`glm-5.3-flash` 及其 Think 变体。目录还包含 Copilot 算力模型（前缀 `copilot/`，名称带倍率）和你的 ima 自定义模型；旧版 `hy3`、`hy4-preview` 仍可通过别名使用。

ima 没有原生 function calling 通道，也不支持图片输入，因此 provider 声明 `toolcall: false` 和 `attachment: false`；不注册 `tool` 钩子、不提供本机文件工具，也不做文本转工具调用桥。

## 选项

插件选项是 magpie 0.1.6649 的 provider 开关：开启使用声明的默认值；关闭时停用该选项，或在适用时取 0。默认值：

| 选项 | 默认值 | 说明 |
|---|---|---|
| `includeCopilot` | 开 | 列出 Copilot 算力模型。除非你只需要免费知识库模型，否则保持开启。 |
| `claimDaily` | 开 | 签到时尝试领取每日福利。 |
| `qrPort` | `4391` | 本地扫码登录页端口。 |
| `bodyIdleMs` | `45000` | 回答正文空闲看门狗毫秒数；关闭即停用。 |
| `carryTurns` | `8` | 每轮捎带的历史条数。 |
| `minSendIntervalMs` | `1500` | 同账号最小发问间隔毫秒数。 |
| `busyRetries` | `2` | 上游繁忙时的有界重试次数。 |
| `busyRetryWaitMs` | `4000` | 繁忙重试间隔毫秒数。 |

## 额度、活动与签到

额度卡片把总额、活动算力和付费算力分开显示，并列出今日奖励与可领活动奖励位；日历里的明确连签/周奖励行（如 `连续7天签到解锁`）只读显示；已验证的只读活动列表（`activity_tab/get_available_activities`，返回 `activities`，含 `activity_id`、`activity_type`、`status`、`rule`、`infos`）提供活动任务展示。发现流程只读：唯一写入路径是已验证的每日 `check_in` 请求 `{"type":1}`；周奖励 `type:2` 领取和其它活动写端点未验证、不支持。

活动与签到会先读活动日历和收入流水，再尝试领取，并如实汇报结果（`claimed`、`done` 表示已签到、`ineligible`、`captcha` 或具体失败原因）。支持 `magpie.cardActions` 的宿主会在额度卡片上得到随状态变化的动作：今日奖励可领时显示「立即签到（直接领取）」，另有「打开 ima 客户端」「重新导入本机登录」「打开福利页」，启用 Copilot 且算力总额为 0 或 Copilot 请求已被 300104 终局拒绝时还会显示「检查 Copilot 健康」。「立即签到」与宿主定时签到走同一代码路径，发送真实的 `check_in` 请求 `{"type":1}`。

需要有效的宿主登录态（例如扫码登录，或完整的官方 `x-ima-cookie`）。HTTP 403 表示设备指纹（`IMA-Q36` / `IMA-IUA`）缺失或不匹配，重新登录即可修复。「检查 Copilot 健康」只强制重读算力余额，报告算力是否已恢复；它是余额提示，不是经过验证的 Copilot 推理请求。

## 开发

`node scripts/check.mjs && node --test tests/*.test.mjs`

端到端只读体检：`node scripts/doctor.mjs`（加 `--checkin` 会真正尝试每日领取）。

## 故障排查

- **签到 HTTP 403（客户端指纹缺失或不匹配）**：`check_in` 返回 HTTP 403 表示 `IMA-Q36` / `IMA-IUA` 缺失，或与当前登录态不匹配，不是「只有官方客户端才能领取」。在 magpie 的 ima 登录页重新微信扫码，或粘贴真实请求里的完整官方 `x-ima-cookie` 后重试。插件只发一次写请求，返回 `failed` 且 `refused: true`，本地冷却 30 分钟；不会锁到次日，也不返回 `action_required` / `inactive`。
- **业务码 1002 `today already checked in`**：今天已经领过每日福利。插件归一为 `done`（今日已签到），不是失败；卡片动作会提示今日已签到、无需重复领取。这个业务码不需要重试或重新登录。
- **残留的 `action_required` / 宿主签到状态**：1.0.24 之前把 403 误判为 `action_required`，并可能缓存到次日零点。1.0.24 起加载时会按签到判据版本清掉插件跨热重载的签到 memo。如果 magpie 自己持久化的签到状态（`plugin-checkin.json`）仍显示旧结果，先运行 `node scripts/doctor.mjs --explain-checkin` 核对今日流水、日历、宿主状态和指纹；今日收入流水已有每日福利时，可运行 `node scripts/doctor.mjs --fix-checkin-state` 把宿主记录写回 `done`（修改前自动备份原文件；今日流水没有每日福利时命令不会覆盖旧状态）。也可以点一次「立即签到（直接领取）」获取实时结果。
- **Copilot 业务码 300104（终局状态）**：算力余额为 0 或 Copilot 权益未开通时，`init_session` / `qa` 返回 HTTP 200 + `code: 300104`。插件映射为 HTTP 402 + `X-Magpie-Sign-In: kept`，不带 `Retry-After`；不重试、不标记账号退出登录，也不触发整账号退避。余额已知为 0 时直接在本地返回 402，不再请求上游；300104 或零余额闸门会在本地记为 Copilot 已拒绝。领取每日福利、充值或开通权益后重试；免费知识库模型仍可用。「检查 Copilot 健康」卡片动作会强制重读余额，报告算力是否已恢复，并在恢复后清除本地拒绝标记。
- **本机导入时 token 已过期**：本机 ima.copilot 客户端 profile 或种子文件里的 access token 过期时，导入会先用 refresh_token 刷新再校验。没有 refresh_token 或刷新失败时，在官方客户端重新登录后再导入，或改用微信扫码。`doctor` 会优先使用同 UID 的 magpie 宿主有效登录态。导入校验时的网络错误不代表登录态失效；导入时的 403 表示指纹不匹配。

## 许可

MIT。ima / ima.copilot 是腾讯的产品；这是非官方第三方插件。
