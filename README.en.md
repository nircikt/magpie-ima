# magpie-ima

Tencent ima (ima.copilot) provider plugin for magpie. WeChat QR / local-client / pasted 登录, free and Copilot 模型 catalogs, a 算力 and activity card, and daily 签到.

安装 (authoritative spec):

```powershell
magpie plugin add github:nircikt/magpie-ima
magpie plugin login ima
```

登录: **WeChat QR (recommended)**, scan and confirm on your phone, then pick a model. 模型: `hy4-flash`, `hy4`, `deepseek-v4.1-flash`, `glm-5.3-flash` (and Think variants), Copilot 算力 entries and your custom ima models; legacy `hy3`/`hy4-preview` still work. Verify with: `magpie plugin list`, `magpie providers`, `magpie provider test ima`, `magpie models`.

Development: `node scripts/check.mjs && node --test tests/*.test.mjs`

Plugin options are magpie 0.1.6649 provider switches: on uses the declared default, off disables/0 where applicable. Defaults: `includeCopilot` on (list Copilot compute models), `claimDaily` on (try to claim the daily reward during check-in), `qrPort` 4391, `bodyIdleMs` 45000 (off disables the idle watchdog), `carryTurns` 8, `minSendIntervalMs` 1500, `busyRetries` 2, `busyRetryWaitMs` 4000. Keep `includeCopilot` on unless you only want the free knowledge-base models. The quota card separates total, activity and paid compute with today's reward and claimable activity slots; activity and check-in read the calendar and income ledger before claiming, then report the real outcome. ima has no native function-calling channel or image input, so the provider declares `toolcall: false` and `attachment: false`. It does not register a `tool` hook, local file tools, or a text-to-tool-call bridge.

The plugin no longer copies credentials to a plaintext seed file automatically. For offline `doctor` use, opt in explicitly with `MAGPIE_IMA_SAVE_SEED=1`.
On hosts that support `magpie.cardActions`, the quota card exposes “立即签到（直接领取）”, “打开 ima 客户端”, “打开福利页” and “重新导入本机登录”. “立即签到” sends the real `check_in` request `{"type":1}` through the same code path as scheduled check-in and reports `claimed` / already checked in / the exact failure. A valid host login (for example QR login or a complete official `x-ima-cookie`) is required; HTTP 403 means the device fingerprint (`IMA-Q36` / `IMA-IUA`) is missing or mismatched and can be fixed by logging in again.

MIT. ima / ima.copilot are Tencent products; this is an unofficial third-party plugin.
