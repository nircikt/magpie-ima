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
- **活动日历**：适配真实信封（infos 按天、op 是「今日/周二/…」、reward 形如 50算力、汇总字段 checkin_days / total_reward_points）；额度卡片显示已签天数、今日可领金额。
- **签到**：实测所有合法 reward_type 枚举都被服务端 403（只放官方客户端领取）；插件照常尝试并把日历显示的可领金额写进汇报里，指路去客户端点。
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
## 1.0.5 — 2026-12-10

全面自检后的修复批次（P0 → P3），每项都带离线回归。

- **P0 空回答被当成成功**：ima 问答流在限流/额度不足/登录失效时会回 `200 + 业务 JSON`（不是 SSE），旧代码把它当流读完，结果是一条 `content:""`、`finish_reason:"stop"`、紧跟 `[DONE]` 的「成功」回答，错误信息全被吞掉。现在先看 `content-type`：SSE 原样透传，`json` 一律走 `envelopeToSSE()` 归一成流——非 0 业务码抛错，并按 THINKING / MESSAGE / COMPLETED 正确出帧。实测：同一份 `{"code":41,...}` 响应，修复前空回答 + `stop`，修复后流里带错误帧与 `signIn:"expired"`。
- **流式看门狗**：上游只发心跳不吐字时，旧代码会一直挂着（宿主侧表现为「卡住不结束」）。现在按「真实内容行」计时（心跳/注释行不续期，默认 45s，选项「回答空闲超时（毫秒）」），超时给出可读错误并收尾。
- **取消能传到上游**：下游 `reader.cancel()` / 宿主 abort 现在会真的中止上游请求（`AbortController` 串起来），并且已经取消的请求不再白发一次 `fetch`。实测：取消后上游 81ms 内看到 abort，`fetch` 调用次数 0。
- **一次提问只计一次费**：流中途失败（例如已经吐了半句才报 41）只发一次上游请求，错误写进流里并补 `[DONE]`，不重放。
- **扫码登录不再卡登录窗**：`authorize()` 以前要先联网取二维码才返回，代理一慢整个登录窗口就空转；现在先起本地页、二维码后台取，`/q/qr` 等这一份，取不到时页面直接显示原因。实测：外网 stub 800ms 时，旧实现 812ms，现在 28ms。
- **目录并发合并**：模型列表与对话页并发问同一账号时，以前每个请求各打一轮上游（4 并发 = 8 次），现在按账号 inflight 合并（实测 4 并发 ≤ 2 次上游），冷启动对话也不再无条件多付一次目录往返。
- **目录失败 30s 重试**：拉不到目录时不再按 10 分钟 TTL 把兜底表钉死，30s 后重试；兜底表照常显示（绝不出现空模型列表）。
- **额度卡片更快更真**：余额 / 活动 / 流水三个请求并发发出（串行 3 次往返 → 1 次，实测峰值并发 ≥2、耗时 <240ms）；失败结果只缓存 5s（一次抖动不再糊一分钟），成功仍缓存 60s。
- **模型能力声明补全**：`input` / `output` 五个模态布尔值全部显式声明（宿主判定「插件说过能力」的规则是 `output:{text:true}` 等于什么都没说），`toolcall:false`、`temperature:false` 保持原意。
- **429 自带 `Retry-After`**：宿主只透传厂商的 `retry-after` / `x-ratelimit-*`，插件自己合成的「算力额度不足/请求过于频繁」必须自带 `Retry-After: 5`，否则客户端立即重试。
- **包元数据**：`package.json` 补 `magpie.icon`（ima 图标）与 `magpie.maxConcurrency: 2`（宿主真实读取的两个字段，已按 magpie 二进制核实）。
- 文档：`NOTICE.md` 与 `scripts/check.mjs` 的包名、`AGENTS.md` / `README.en.md` 的用例数（40 → 74）、`CHANGELOG.md` 里被游离制表符吃掉的 `total_reward_points` / `reward_type` 全部改正。
- **选项终于能设了**：`qrPort` / `bodyIdleMs` / `carryTurns` / `includeCopilot` / `claimDaily` 五个开关代码里一直在读，但 `package.json` 没声明，`magpie plugin options ima` 一直回「No options set」——GUI 和 CLI 都改不了。现在按宿主字段声明（`type` / `title` / `default`），并加了守卫用例：代码里读的每个 `option()` 都必须在 `magpie.options` 里出现。
- **用例 74 → 78**：新增 4 条包契约守卫（选项声明、默认值类型、icon 与 maxConcurrency 形状、包名 / `magpie.name` / provider id 三处一致）。
- **热重载不再重复拉上游**：目录/会话/单飞/签到状态与额度缓存原来挂在模块局部变量，宿主 `plugin off/on` 后两套实例并存会各拉一轮。现在按 `Symbol.for` 挂到 `globalThis`，重新 `import index.mjs?reload=1` 后仍复用旧目录。实测（旧版备份 1.0.4）：热重载上游 4 次 → 现在 2 次。
- **额度 inflight 去重**：四个面板并发问同一账号，旧版每个调用各发一轮 3 个端点（4 次余额请求，重载后累计 18 次上游）；现在同一 uid 合并成一份 Promise，3 个端点各 1 次，四个调用共享同一结果对象。实测旧版失败 `actual:4/18`，新版 3 条回归全绿。

## 1.0.6 — 2026-12-10

- **只读 tools 子入口**：新增 `./tools`，提供 `ima_quota` / `ima_checkin_status` / `ima_probe` 三个短名工具，JSON Schema 齐全，读同一份 magpie 账号池；只做只读查询，不发问答、不开会话、不领取、不写凭据；`ctx.abort` 透到底层。
- **状态页面子入口**：新增 `./page` 与 `ui.html`（pageinline 单文档，唯一外引是宿主 `_magpie/bridge.js`），`magpie.page` / `magpie.permissions` 按宿主契约声明；host part 起本地摘要服务（ACAO:* + per-start token），读不到统一显示「读不到」，不弹登录、不写配置。
- **端口可设**：`pagePort` 作为 `magpie.options` 与 `magpie.page.service.option` 的单一真源，默认 3455；README 补工具与空闲超时说明。
- **回归 88 → 96**：新增 tools 7 条、page 6 条、包契约 page/tools 2 条守卫；`npm test` 96/96，`npm run check` 22/22。
