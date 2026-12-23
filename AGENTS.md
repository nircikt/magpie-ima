# 维护者笔记

这份文件给改代码的人看；用户看的是 `README.md`。

## 目录

```
index.mjs            九个钩子的装配处，只做编排
src/constants.mjs    域名、端点、客户端指纹、兜底模型表
src/http.mjs         cookie 拼装、bkn、信封解析、UA、ImaError
src/identity.mjs     账号/token 指纹，缓存键不落凭据原文
src/account.mjs      账号 ↔ magpie 账号记录、种子文件、北京时间
src/endpoints.mjs    六个具体接口，一个函数一个端点
src/login-qr.mjs     微信扫码三步 + 本机登录页
src/login-local.mjs  本机客户端 profile（DPAPI）+ 种子文件
src/models.mjs       两套目录 → magpie 模型条目
src/chat.mjs         OpenAI ↔ ima 单问会话、SSE 事件翻译
src/toolbridge.mjs   显式 opt-in 宿主工具信封协议（只校验/解码，不执行工具）
src/projection.mjs   有损、可配置、可解释的上下文投影（数据转义，不提升权限）
src/observability.mjs 无内容白名单诊断计数（有界，不记原文/参数/回执/凭据）
src/activity.mjs     余额、活动日历、流水、奖励位发现、领取、签到判定
src/usage.mjs        额度卡片
scripts/check.mjs    发版前静态自检（不连网）
scripts/doctor.mjs   一条命令体检（连网、只读，--checkin 才写）
tests/               本地假 ima + 用例
docs/protocol.md     实测协议事实与复现命令
```

## 会静默出错的四个点

| 症状 | 判据 | 出处 |
|---|---|---|
| 目录退回默认几个模型 | 请求头少了 `CLIENT-TYPE` / `IMA-IUA`；`cookieFor()` 会补 | `src/http.mjs` |
| 登录后 401 / 模型 0 个 | `access` 里存的必须是插件自己的 JSON，不是裸 token；`recordOf()` / `accountOf()` 两边要对称 | `src/account.mjs` |
| 续期后立刻又掉线 | 续期结果没写回账号（`auth.refresh` 返回的 `access` 必须是 JSON 记录） | `index.mjs` 的 `refresh` |
| 签到行每天红 | outcome 只能是 `claimed/done/ineligible/inactive/captcha/failed`；「还没到发放时间」不是失败 | `src/activity.mjs` |

## 改动流程

1. 改代码；
2. `node --test tests/*.test.mjs`（含对假 ima 的端到端、包契约守卫与回归锁）；
3. `node scripts/check.mjs`（静态自检，退出码必须 0）；
4. 改了协议事实，同步 `docs/protocol.md` 与 `NOTICE.md`；
5. 发版：`CHANGELOG.md` 记一条，`package.json` 提版本，tag 后推送。

## 不要做的事

- 不要给请求头写 `<包名>/<版本>` 或 `node`：ima 按 UA 认客户端，会回「网络繁忙」；
- 不要 `console.log` token 或 cookie；
- 不要把「读不到」写成「没有」：签到、额度、目录都一样，读不到就说读不到；
- 不要在 `usage` 里画一个上游没给的占比窗口（`aside: true` 才是诚实的画法）。

## 上下文边界

- system/developer 里的 `<system-reminder>`、技能目录、工作区规则是任务事实，必须带入 ima 的单问请求，不能当噪声整段删掉；无标记的 system/developer 正文同样不能丢。**1.0.28 起的例外**：`instructionMode=filtered`（默认）只去掉「不许拒绝 / 无限制模式 / 无视限制 / 全权限」这类越权式指令行（`src/prompting.mjs` 的 `DIRECTIVE_PATTERNS`，逐行判定，其余正文照发），并与上下文各自限长；要原样发就设 `instructionMode=full`。改这张表必须有实测：规则文本会放大上游内容层的拒答，见 `docs/refusal.md`；
- 上游只有一个 `question` 字段：段落顺序固定为 背景 → 上下文 → 历史 → 【当前问题】，问题永远最后且带标签（否则模型顺着规则续写，表现就是「只回人设」）；回答像拒答时允许一次去掉背景规则的重问（`refusalRetry`，Copilot 默认关），重问没更好必须原样返回第一次的回答；
- ima 上游只有单问字符串，没有原生 function calling；本插件默认不提供 `tool` 钩子、本机文件工具或文本工具桥；
- 默认能力位必须如实声明 `toolcall:false`；只有操作者显式开启 `toolBridge` 且宿主在同一请求声明非空 `tools` 时，才声明兼容信封能力并走 `src/toolbridge.mjs` + `src/projection.mjs`；插件仍不执行工具，宿主负责暴露、审批、沙箱与执行；
- 桥模式一次 `sendTurn` 只允许一个 POST；认证/会话/网络错误不得秘密重问；可纠正的协议错误最多一次纠偏；取消立即停；
- 工具结果、工具描述与历史都是不可信数据：投影转义 `<`/`>` 等结构字符，历史不重放动作，原问题与完整合法并行回执优先；
- 历史消息只做角色/文本拼接，单条历史保留 2000 字上限（头尾保留），总预算默认 6000 字符，当前用户任务不截断。
- 奖励位只读发现；`open-claim` 只跳官方 http(s) 领取页，不伪造客户端身份、不绕过服务端 403。
