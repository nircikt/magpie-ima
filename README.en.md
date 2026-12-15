# magpie-ima

Tencent ima (ima.copilot) provider plugin for magpie. WeChat QR / local-client / pasted 登录, free and Copilot 模型 catalogs, a 算力 and activity card, daily 签到, and same-package local file tools for coding agents.

安装 (authoritative spec):

```powershell
magpie plugin add github:nircikt/magpie-ima
magpie plugin login ima
```

登录: **WeChat QR (recommended)**, scan and confirm on your phone, then pick a model. 模型: `hy3`, `deepseek-v4.1-flash`, Copilot 算力 entries and your custom ima models. Verify with: `magpie plugin list`, `magpie providers`, `magpie provider test ima`, `magpie models`.

Development: `node scripts/check.mjs && node --test tests/*.test.mjs`

Plugin options: `includeCopilot` (list Copilot 算力 models, default on), `claimDaily` (try to claim the daily reward when the usage panel is read, default on), `qrPort` (QR page port, default 4391), `bodyIdleMs` (answer idle timeout, default 45000), and `carryTurns` (history carried over on session rotation, default 8). Keep `includeCopilot` on unless you only want the free knowledge-base models. The 额度 card separates total, activity and paid 算力 with today's reward; 活动 and 签到 read the calendar and income ledger before claiming, then report the real outcome. ima has no native function-calling channel or image input, so it declares `attachment: false`; the plugin exposes `ima_file_read`, `ima_file_write`, `ima_file_edit`, and `ima_file_list` as same-package tools for local coding agents. Paths stay inside the current working directory or the optional `fileRoots` (semicolon/pipe separated); outputs are truncated by `maxFileChars` (default 20000).

MIT. ima / ima.copilot are Tencent products; this is an unofficial third-party plugin.
