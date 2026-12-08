# CHANGELOG

## 1.0.0 — 2026-12-07

首个版本。

- 登录：微信扫码（本机登录页，扫完自动完成）、本机 ima.copilot 客户端导入（Windows DPAPI）、粘贴 cookie / token / JSON；保存前实测一次。
- 续期：单飞、轮换写回、失败但未到期时继续用旧票。
- 模型：免费知识库目录 + Copilot 算力目录（`copilot/` 前缀，名字带倍率）+ 账号自定义模型；两套目录去重；兜底表。
- 对话：magpie 会话 ↔ ima session（30 分钟 TTL / 60 轮轮换 / 捎带最近 4 轮），SSE 正文与思考分流，客户端上下文过滤，会话头 `x-magpie-ima-session`。
- 额度：总额 / 活动算力 / 付费算力 / 现金余额；全部 `aside`，不画假占比。
- 活动：每日福利到账时间与金额、今日活动奖励明细、签到日历（已领 / 可领）。
- 签到：流水实证 → 日历判定 → 尝试领取 → 如实汇报；当天冷却，失败 30 分钟内不重复打上游。
- 工具：`npm run doctor`（只读体检，`--checkin` 实跑）、`npm run check`（静态自检）、`npm test`（本地假 ima 端到端）。
- 文档：`docs/protocol.md` 记录实测协议事实与复现命令。

## 1.0.1 — 2026-12-07

真实账号实测修正。

- **流水**：page_size 超过服务端上限 20 会报错（code 51），现在按上限裁剪。
- **活动日历**：适配真实信封（infos 按天、	op 是「今日/周二/…」、reward 形如 50算力、汇总字段 checkin_days / 	otal_reward_points）；额度卡片显示已签天数、今日可领金额。
- **签到**：实测所有合法 eward_type 枚举都被服务端 403（只放官方客户端领取）；插件照常尝试并把日历显示的可领金额写进汇报里，指路去客户端点。
- **旧模型 id 兼容**：目录改名不 404 —— hy4-preview→hy4，hy3（目录不再列出但服务端仍接受）照常可答。
- 实测记录：免费模型首字节 6–8 秒是 ima 服务端节奏，不是无响应。

## 1.0.2 — 2026-12-07

只改名，不动逻辑。

- `package.json` 加 `magpie.name = "ima"`：magpie 插件列表与 provider 面板的显示名从 `magpie-ima` 变成 `ima`。包名、provider id（`ima`）、登录凭据、安装 spec 全都不变。
## 1.0.3 — 2026-12-08

**「已退出登录」不再由网络故障引起。** 实机事故：magpie 把 `settings.json` 的代理注入成 `HTTPS_PROXY` 给每个插件进程，代理一死，续期请求 `ECONNREFUSED`，旧代码把它当登录失效 → 宿主写 `sign-in alert: lapsed ima …`，卡片变红，而令牌其实完好（直连续期一次即成功、`refresh_token` 未轮换）。

- **错误分类**：新增 `isAuthFailure()`。只有业务码 `41` / `600001`、HTTP 401 才算登录失效；网络/代理不通、上游 5xx、限流（`3`）、403 都不算。
- **网络层包装**：`fetch` 抛的 `TypeError` 统一包成 `ImaError(kind:"network")`，消息里点明「网络不通，不是登录失效」并带上当前代理地址。
- **续期**：`ensureFresh()` 在令牌已过期但原因是网络问题时抛可重试错误（`auth:false, retryable:true`），不再抛 `auth:true`；`auth.refresh()` 只有服务端真拒绝时才给 `signIn:"expired"`。
- **对话**：续期遇到网络问题回 `503` + `X-Magpie-Sign-In: kept`（原来一律 `401 expired`）。
- **目录**：网络问题退回兜底表并记 warn，不打红卡片；服务端说登录失效时照旧抛 `signIn:"expired"`。
- **doctor**：新增「代理」「直连 ima」两行 TCP 探测 —— 代理连不上时直接提示「卡片上的已退出登录多半是假的」。
- **测试**：新增 `tests/auth-classify.test.mjs`（7 例，含假代理抛 `ECONNREFUSED` 的完整链路：`auth.refresh` / `loader` / `provider.models`）；顺手修掉 e2e 写死日期导致的次日假失败（活动日历用例改用北京时间现算）。全套 52 例通过。
## 1.0.4 — 2026-12-08

- **doctor 结论更准**：目录 0 条时，如果异常详情里带「网络不通」，提示改成「先修通路（代理 / DNS），登录态大概率没坏，别急着重登」；只有真的是 41 / 600001 才指向重登。实测：HTTPS_PROXY=http://127.0.0.1:9 bun scripts/doctor.mjs → 代理行报 ECONNREFUSED、每步都写「网络不通，不是登录失效」。