# 维护者笔记

这份文件给改代码的人看；用户看的是 `README.md`。

## 目录

```
index.mjs            九个钩子的装配处，只做编排
src/constants.mjs    域名、端点、客户端指纹、兜底模型表
src/http.mjs         cookie 拼装、bkn、信封解析、UA、ImaError
src/account.mjs      账号 ↔ magpie 账号记录、种子文件、北京时间
src/endpoints.mjs    六个具体接口，一个函数一个端点
src/login-qr.mjs     微信扫码三步 + 本机登录页
src/login-local.mjs  本机客户端 profile（DPAPI）+ 种子文件
src/models.mjs       两套目录 → magpie 模型条目
src/chat.mjs         OpenAI ↔ ima 单问会话、SSE 事件翻译
src/activity.mjs     余额、活动日历、流水、领取、签到判定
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
2. `npm test`（125 个用例，含对假 ima 的端到端、包契约守卫与本轮回归锁；1.0.14 移除 page 面板后少 9 条，1.0.15 移除 tools/MCP 子入口后少 13 条）；
3. `npm run check`（21 项静态自检，退出码必须 0）；
4. 改了协议事实，同步 `docs/protocol.md` 与 `NOTICE.md`；
5. 发版：`CHANGELOG.md` 记一条，`package.json` 提版本，tag 后推送。

## 不要做的事

- 不要给请求头写 `<包名>/<版本>` 或 `node`：ima 按 UA 认客户端，会回「网络繁忙」；
- 不要 `console.log` token 或 cookie；
- 不要把「读不到」写成「没有」：签到、额度、目录都一样，读不到就说读不到；
- 不要在 `usage` 里画一个上游没给的占比窗口（`aside: true` 才是诚实的画法）。

## 上下文与本机文件工具

- system/developer 里的 `<system-reminder>`、技能目录、工作区规则是任务事实，必须原样带入 ima 的单问请求，不能当噪声删掉；
- tool/tool_calls 消息要翻成纯文本标记，明确告诉模型「工具已执行、结果在下一条」，否则 ima 会答「无法访问文件」；
- 同包 `tool` 钩子暴露本机文件读写，路径必须限制在 `ctx.directory` 或 `fileRoots` 内；宿主调用时先传当前工作目录，别让模型自己猜绝对路径；
- `toolcall:true` 只表示宿主可把同包工具交给 agent；ima 上游仍然只有单问字符串，没有原生 function calling。
