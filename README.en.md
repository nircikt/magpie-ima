# magpie-ima

Tencent ima (ima.copilot) provider plugin for magpie. WeChat QR / local-client / pasted 登录, free and Copilot 模型 catalogs, a 算力 and activity card, and daily 签到.

安装 (authoritative spec):

```powershell
magpie plugin add github:nircikt/magpie-ima
magpie plugin login ima
```

登录: **WeChat QR (recommended)**, scan and confirm on your phone, then pick a model. 模型: `hy3`, `deepseek-v4.1-flash`, Copilot 算力 entries and your custom ima models. Verify with: `magpie plugin list`, `magpie providers`, `magpie provider test ima`, `magpie models`.

Development: `node scripts/check.mjs && node --test tests/*.test.mjs`

Plugin options: `includeCopilot` (list Copilot 算力 models, default on), `claimDaily` (try to claim the daily reward during check-in, default on), `qrPort` (QR page port, default 4391), `bodyIdleMs` (answer idle timeout, default 45000), and `carryTurns` (history carried over on session rotation, default 8). Keep `includeCopilot` on unless you only want the free knowledge-base models. The 额度 card separates total, activity and paid 算力 with today's reward; 活动 and 签到 read the calendar and income ledger before claiming, then report the real outcome. ima has no native function-calling channel or image input, so the provider declares `toolcall: false` and `attachment: false`. It does not register a `tool` hook, local file tools, or a text-to-tool-call bridge.

The plugin no longer copies credentials to a plaintext seed file automatically. For offline `doctor` use, opt in explicitly with `MAGPIE_IMA_SAVE_SEED=1`.
On hosts that support `magpie.cardActions`, the quota card also exposes “打开 ima 客户端” and “重新导入本机登录”.

MIT. ima / ima.copilot are Tencent products; this is an unofficial third-party plugin.
