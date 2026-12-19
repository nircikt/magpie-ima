# magpie-ima

Tencent ima (ima.copilot) provider plugin for magpie. It supports WeChat QR, local-client, and pasted login; free and Copilot model catalogs; a compute and activity card; and daily check-in.

## Installation

Authoritative install spec:

```powershell
magpie plugin add github:nircikt/magpie-ima
magpie plugin login ima
```

## Login

- **WeChat QR (recommended)**: choose it in the magpie ima login flow, scan and confirm on your phone, then pick a model.
- **Local ima.copilot client**: on Windows, reads the logged-in credentials from the local client profile through DPAPI. Other platforms can use an exported seed file, pointed to by `MAGPIE_IMA_LOGIN_FILE` or `IMA_COPILOT_LOGIN_FILE`. When a valid magpie host login with the same UID exists, import reuses its device fingerprint and raw cookie.
- **Pasted login state**: paste the complete `x-ima-cookie` header value from a real ima request, a bare `IMA-TOKEN`, or JSON such as `{"access":"...","refresh":"...","uid":"..."}`. Prefer the complete official cookie: it carries the device fingerprint fields (`IMA-Q36`, `IMA-IUA`).

The plugin does not copy credentials to a plaintext seed file automatically. For offline `doctor` use, opt in explicitly with `MAGPIE_IMA_SAVE_SEED=1`.

Verify with: `magpie plugin list`, `magpie providers`, `magpie provider test ima`, `magpie models`.

## Models

Free knowledge-base models: `hy4-flash`, `hy4`, `deepseek-v4.1-flash`, `glm-5.3-flash` and their Think variants. The catalog also includes Copilot compute entries (prefixed `copilot/`, with their multiplier shown in the name) and your custom ima models; legacy `hy3` and `hy4-preview` still work through aliases.

ima has no native function-calling channel or image input, so the provider declares `toolcall: false` and `attachment: false`. It does not register a `tool` hook, local file tools, or a text-to-tool-call bridge.

## Options

Plugin options are magpie 0.1.6649 provider switches: on uses the declared default; off disables the option or uses 0 where applicable. Defaults:

| Option | Default | Meaning |
|---|---|---|
| `includeCopilot` | on | List Copilot compute models. Keep it on unless you only want the free knowledge-base models. |
| `claimDaily` | on | Try to claim the daily reward during check-in. |
| `qrPort` | `4391` | Port for the local QR login page. |
| `bodyIdleMs` | `45000` | Idle watchdog for response bodies; off disables it. |
| `carryTurns` | `8` | Number of recent history turns carried into each request. |
| `minSendIntervalMs` | `1500` | Minimum interval between sends for the same account. |
| `busyRetries` | `2` | Bounded retries when upstream reports busy. |
| `busyRetryWaitMs` | `4000` | Wait between busy retries. |

## Quota, activity and check-in

The quota card separates total, activity and paid compute, with today's reward and claimable activity slots. When the calendar exposes an explicit weekly/streak reward row (for example a 7-day streak unlock row), it is shown read-only. The verified read-only activity list (`activity_tab/get_available_activities`, returning `activities` with `activity_id`, `activity_type`, `status`, `rule`, and `infos`) contributes activity/task entries. Discovery is read-only: the only write path is the verified daily `check_in` request `{"type":1}`; weekly `type:2` claiming and other activity write endpoints are unsupported/unverified.

Activity and check-in read the calendar and income ledger before claiming, then report the real outcome (`claimed`, `done` for already checked in, `ineligible`, `captcha`, or the exact failure). Hosts that support `magpie.cardActions` get state-aware actions on the quota card: "Claim now (direct check-in)" when today's daily reward is claimable, "Open ima client", "Re-import local login", "Open rewards page", and "Check Copilot health" when Copilot models are enabled and either the total compute balance is 0 or a Copilot request was terminal-denied with 300104. "Claim now" sends the real `check_in` request `{"type":1}` through the same code path as scheduled check-in.

A valid host login (for example QR login or a complete official `x-ima-cookie`) is required. HTTP 403 means the device fingerprint (`IMA-Q36` / `IMA-IUA`) is missing or mismatched and can be fixed by logging in again. The Copilot health action only force-refreshes the balance to report whether compute has recovered; it is a balance hint, not a verified Copilot inference check.

## Development

`node scripts/check.mjs && node --test tests/*.test.mjs`

Read-only end-to-end checkup: `node scripts/doctor.mjs` (add `--checkin` to really try the daily claim).

## Troubleshooting

- **HTTP 403 on check-in (client fingerprint mismatch)**: HTTP 403 from `check_in` means `IMA-Q36` / `IMA-IUA` is missing or does not match the current login state; it does not mean only the official client may claim. Log in again with WeChat QR in magpie, or paste the complete official `x-ima-cookie` from a real request, then retry. The plugin sends one write request, returns `failed` with `refused: true`, and keeps a 30-minute local cooldown; it does not lock the day until midnight or return `action_required` / `inactive`.
- **Code 1002, `today already checked in`**: The daily reward was already claimed today. The plugin normalizes this to `done` ("already checked in today"), not a failure; the card action reports that today is already checked in and no repeat claim is needed. Do not retry or log in again for this code.
- **Stale `action_required` / host check-in state**: Builds before 1.0.24 misread 403 as `action_required` and could cache it until the next midnight. 1.0.24 clears the plugin's cross-reload check-in memo on load when its claim policy version changes. If magpie's own persisted check-in state (`plugin-checkin.json`) still shows the old result, run `node scripts/doctor.mjs --explain-checkin` to compare today's ledger, calendar, host state, and fingerprints. When today's income ledger already contains the daily reward, run `node scripts/doctor.mjs --fix-checkin-state` to rewrite the host record to `done` (the file is backed up first; the command refuses to overwrite when today's ledger has no daily reward). You can also press "Claim now (direct check-in)" once to get a live result.
- **Copilot code 300104 (terminal state)**: When compute balance is 0 or Copilot entitlement is not enabled, `init_session` / `qa` return HTTP 200 with `code: 300104`. The plugin maps this to HTTP 402 with `X-Magpie-Sign-In: kept`, without `Retry-After`; it does not retry, mark the account signed out, or back off the whole account. When the balance is already known to be 0 it returns 402 locally without calling upstream, and a 300104 or zero-balance gate is remembered locally as Copilot-denied. Claim the daily reward, top up, or enable the entitlement, then retry; free knowledge-base models remain usable. The "Check Copilot health" card action force-re-reads the balance, reports whether compute has recovered, and clears the local denied marker when it has.
- **Local import with an expired token**: When the local ima.copilot client profile or seed file carries an expired access token, import refreshes it with the refresh token first and then validates. If there is no refresh token or refresh fails, sign in again in the official client and re-import, or use WeChat QR. `doctor` prefers a valid magpie host login for the same UID. A network error during import validation does not mean the login is invalid; a 403 during import means the fingerprint does not match.

## License

MIT. ima / ima.copilot are Tencent products; this is an unofficial third-party plugin.
