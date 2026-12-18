# NOTICE

`magpie-ima`（ima）是第三方插件，与腾讯无关。代码为本仓库自行实现；
下面列出的是**协议事实**（端点、字段、参数形状）的核实方式，因为 ima 没有公开文档。

## 协议事实来源

| 事实 | 怎么核实的 |
|---|---|
| `x-ima-cookie` / `x-ima-bkn` 的字段构成 | 从 ima 网页版前端脚本（`fe-static.ima.myqcloud.com` 的 chat bundle）里读到 `cookieService.encodeCookie()` 与 `x-ima-bkn` 的拼装代码 |
| 模型目录、`session_logic/init_session`、`assistant/qa` 的请求与事件形状 | 本机抓包 + 本仓库 `tests/mock-ima.mjs` 按同一形状复刻 |
| `daily_login_activity/get_activity_info`、`daily_login_activity/check_in` 路由存在 | 2026-12-07 直接探测：未登录时两条都回 `HTTP 200 {"code":41}`，而同前缀下的 `claim_reward`/`sign`/`list` 一律 `404`（详见 `docs/protocol.md`） |
| `token_manager/get_balance` / `get_history` 的字段位置 | 字段在信封顶层（不在 `data` 里），按此实现 |
| Copilot `robot_type=15` 在算力余额 0 时回 `200 + code 300104` | 2026-12-18 本机账号实测：`get_balance` 总额 0，`init_session`/`qa` 对 `copilot/*` 一律 300104；免费 `robot_type=10000` 正常。映射 402 + kept，见 `docs/protocol.md` |
| 微信扫码三步流程 | `open.weixin.qq.com/connect/qrconnect` → `connect/qrcode/<uuid>` → `ima.qq.com/cgi-bin/auth_login/login`，全部是公开网页流程 |
| 登录态存在客户端 `Preferences` 的 `tencent.wxlogin` 段（DPAPI 加密） | 读取本机 profile 的实现见 `src/login-local.mjs` |

## 商标

ima、ima.copilot、腾讯、微信、DeepSeek、GLM 等名称与商标归各自所有者。本项目仅做协议接入。
