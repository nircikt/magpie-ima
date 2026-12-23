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
- **Local ima.copilot client**: on Windows, reads the logged-in credentials from the local client profile through DPAPI. Other platforms can use an exported seed file, pointed to by `MAGPIE_IMA_LOGIN_FILE` or `IMA_COPILOT_LOGIN_FILE`. When a valid magpie host login with the same UID exists, import and "Re-import local login" prefer the host's already-validated access/refresh token and only swap in the local client's current fingerprint (`IMA-Q36` / `IMA-IUA` / guid and related fields) before re-validating, so the local client's rotating refresh token is not consumed. Only when the host token is invalid or expired does import fall back to refreshing and validating the local token. For read-only diagnostics of local candidates, call `inspectLocalLogin()`, exported from `src/login-local.mjs` (not re-exported from the package root): it never throws and never prints token contents, returning `{ ok, account, source, errors, warnings }`; each issue in `errors` carries `{ code, stage, sourceType, retryable, nextStep }` (for example `PROFILE_NOT_LOGGED_IN`, `DPAPI_FAILED`, `TOKEN_EXPIRED`, `REFRESH_MISSING`, `FINGERPRINT_Q36_MISSING`, `IMA_LOCAL_NO_CANDIDATES`).
- **Pasted login state**: paste the complete `x-ima-cookie` header value from a real ima request, a bare `IMA-TOKEN`, or JSON such as `{"access":"...","refresh":"...","uid":"..."}`. Prefer the complete official cookie: it carries the device fingerprint fields (`IMA-Q36`, `IMA-IUA`).

The plugin does not copy credentials to a plaintext seed file automatically. For offline `doctor` use, opt in explicitly with `MAGPIE_IMA_SAVE_SEED=1`.

Verify with: `magpie plugin list`, `magpie providers`, `magpie provider test ima`, `magpie models`.

## Models

Free knowledge-base models: `hy4-flash`, `hy4`, `deepseek-v4.1-flash`, `glm-5.3-flash` and their Think variants. The catalog also includes Copilot compute entries (prefixed `copilot/`, with their multiplier shown in the name) and your custom ima models; legacy `hy3` and `hy4-preview` still work through aliases.

ima has no native function-calling channel or image input, so by default the provider declares `toolcall: false` and `attachment: false`. It does not register a `tool` hook, local file tools, or execute any tool.

### Experimental host tool-envelope compatibility (off by default)

When `toolBridge` is on and the host explicitly declares a non-empty `tools` list in the same request, the plugin translates compatible envelopes from the model into standard OpenAI `tool_calls`. The host alone decides tool exposure, approval, sandboxing and execution. The plugin registers no tools, executes nothing, and does not claim native function calling on ima. With the option off, behaviour is identical to previous versions.

## Options

Plugin options are magpie 0.1.6649 provider switches: on uses the declared default; off disables the option or uses 0 where applicable. Defaults:

| Option | Default | Meaning |
|---|---|---|
| `toolBridge` | off | Experimental host tool-envelope compatibility; enabled only when the host explicitly declares tools. |
| `trace` | off | Content-free diagnostics counters; whitelist labels and numbers only, never raw text, arguments, tool results, credentials or URLs. |
| `includeCopilot` | on | List Copilot compute models. Keep it on unless you only want the free knowledge-base models. |
| `claimDaily` | on | Try to claim the daily reward during check-in. |
| `qrPort` | `4391` | Port for the local QR login page. |
| `bodyIdleMs` | `45000` | Idle watchdog for response bodies; off disables it. |
| `carryTurns` | `8` | Number of recent history turns carried into each request. |
| `minSendIntervalMs` | `1500` | Minimum interval between sends for the same account. |
| `busyRetries` | `2` | Bounded retries when upstream reports busy. |
| `busyRetryWaitMs` | `4000` | Wait between busy retries. |
| `instructionMode` | `filtered` | How client instructions reach upstream: `filtered` drops authorization-style directive lines, `full` keeps them verbatim, `off` sends none. |
| `instructionChars` | `4000` | Character budget for the instruction block (`0` = unlimited). |
| `contextChars` | `2000` | Character budget for the client context excerpt (`0` = unlimited). |
| `refusalRetry` | on | When an answer looks like an upstream content-layer refusal, retry once without the background rules (free models only). |
| `refusalRetryCopilot` | off | Also retry Copilot models (charges the multiplier twice). |
| `refusalGateChars` | `600` | Streaming refusal gate buffer in characters (`0` disables it; faster first token, no refusal fallback). |

## Upstream refusals and "persona-only" answers

ima exposes a single `question` string and no system role, so client rules, context, history and the current question all travel in that one field — and that field is exactly what the upstream content layer judges. Measured on 2026-12-24: policy-style text alone does not get a neutral question refused (the model pushes back on the framing, then answers), while a sensitive task is refused with or without it; all eight free models refused the same task. Refusals are therefore driven by the task text, with rules acting as an amplifier.

What this plugin does about it: sends rules as labelled background and drops authorization-style directive lines by default, budgets each section and states what was omitted, keeps the current question last with an explicit label, and — when an answer looks like a refusal — retries once without the background rules (streaming uses a bounded gate). It never rewrites the task, never fabricates an "authorized/sandbox" claim, and never reports a refusal as a login failure. Details and reproduction commands: `docs/refusal.md`.

### Host tool-envelope compatibility protocol

With `toolBridge` on, the bridge is used only when the host explicitly declares a non-empty `tools` list in the same chat request; missing, `null`, or empty `tools` takes the legacy text path. The model is asked to request tools with a single `<ima-tool-call>{"calls":[{"name":"...","arguments":{...}}]}</ima-tool-call>` envelope. The plugin decodes only after the complete answer has been aggregated, validates names, arguments and schemas, then returns standard OpenAI `tool_calls` (`finish_reason:"tool_calls"`) or an ordinary text answer. Envelope examples inside ordinary prose are never executed; a truncated envelope, an undeclared tool, or invalid arguments may trigger at most one correction retry, and a second invalid result returns `502 / IMA_TOOL_BRIDGE_INVALID` — never a partial call.

Context projection in bridge mode is lossy, configurable and explainable: the current user question and a complete valid parallel tool-result suffix take priority, history is data only and never replayed as actions, and plain system/developer text plus context blocks are carried through. Structural characters such as `<` and `>` in client data are escaped so they cannot forge host framing. Tool results and tool descriptions are always untrusted data and cannot change the bridge contract or host permissions. The host owns tool exposure, approval, sandboxing and execution; the plugin executes nothing. Cancellation stops immediately without automatic replay, and auth/session errors are never silently re-asked in bridge mode.

With `trace` on, only whitelist counters and fixed labels are recorded (stage, outcome, character counts, block counts, omitted counts and so on) — never raw text, arguments, tool results, credentials or URLs. Read the bounded counters via `_internal.imaMetrics()`.

## Quota, activity and check-in

The quota card separates total, activity and paid compute, with today's reward and claimable activity slots. When the calendar exposes an explicit weekly/streak reward row (for example a 7-day streak unlock row), it is shown read-only. The verified read-only activity list (`activity_tab/get_available_activities` and its `_nl` endpoint, returning `activities` with `activity_id`, `activity_type`, `status`, `rule`, and `infos`) contributes activity/task entries. Discovery is read-only: the only write path is the verified daily `check_in` request `{"type":1}`; weekly `type:2` claiming and other activity write endpoints are unsupported/unverified. Reward slots and the activity list also expose detailed readers `readRewardSlotsDetailed()` / `readAvailableActivitiesDetailed()` returning `{ ok, items, error, failedSources, partial }`: the activity list reads both endpoints concurrently, merges and dedupes by `activityId` / title / jump URL; when one source succeeds `ok:true`, `partial:true` and `failedSources` names the failed endpoint; only when both fail is `ok:false` (legacy readers still return an array, `[]` on failure).

Activity and check-in read the calendar and income ledger before claiming, then report the real outcome (`claimed`, `done` for already checked in, `ineligible`, `captcha`, or the exact failure). The quota card's `checkin` status carries `claimed`, `claimable`, `unknown`, and `source` (`daily` / `activity` / `daily+activity` / `none` / `unknown`): `claimed` is the union of "today's ledger already has the daily reward" and "the calendar explicitly says today is claimed"; `claimable` is true only when both the ledger and calendar reads succeed and the calendar explicitly says claimable while not yet claimed; if either read fails then `unknown:true` and `claimable:false`, so "unreadable" is never treated as claimable or claimed. Every `aside:true` informational window (including the daily reward) provides display text only and never emits `used` / `remaining` or synthetic quota numbers the upstream did not report. Hosts that support `magpie.cardActions` get at most four state-aware actions on the quota card: "Claim now (direct check-in)" and "Open rewards page" are always kept when today's reward is claimable, plus "Open ima client"; when Copilot models are enabled and either the total compute balance is 0 or a Copilot request was terminal-denied with 300104, "Check Copilot health" is shown and "Re-import local login" yields its slot so the first two are never truncated; otherwise "Re-import local login" is shown. "Claim now" sends the real `check_in` request `{"type":1}` through the same `claimDaily` path as scheduled check-in; both share the same per-account per-day `claiming` cooldown memo and `claimingInflight` single-flight, so whichever starts first, concurrent calls send only one write request. After a 403 fingerprint refusal, manual clicks also honor the 30-minute local cooldown; after success/already, manual clicks clear the success memo to re-verify with the official endpoint; successful re-login (QR, paste, or import) clears the account's stale refused memo. `refresh-models` is an on-demand `auth.action` id, not in the default `usage.actions` list: when the host invokes it explicitly it drops the catalog cache and rebuilds it through `ensureCatalog(force:true)`, returning the live count.

A valid host login (for example QR login or a complete official `x-ima-cookie`) is required. HTTP 403 means the device fingerprint (`IMA-Q36` / `IMA-IUA`) is missing or mismatched and logging in again usually fixes it; even with a matching fingerprint, however, a real `check_in` may still be refused upstream. The plugin reports that honestly as `failed` with `refused:true` and does not claim to bypass it. `--probe-checkin` is an explicit diagnostic probe, not a way to force a claim through. The Copilot health action first force-refreshes the balance: when the balance is <= 0 or not a usable number it writes/keeps the local denied marker and sends no session probe; if reading the balance itself fails it reports the failure and likewise sends no probe. When the balance is > 0 it creates only a minimal Copilot session entry (`init_session`, `robot_type=15`, `msgs_limit:1`) without sending any paid `qa` question, and clears the local denied marker only if that session entry succeeds; if upstream still answers 300104 the marker is kept. It is not a full inference-health proof or a paid-QA probe.

## Development

`node scripts/check.mjs && node --test tests/*.test.mjs`

End-to-end checkup: `node scripts/doctor.mjs` is read-only by default. `--probe-checkin` is the explicit real check-in probe: it calls `claimDaily` once with the current account (preferring the currently unexpired ima login in magpie host `plugin-auth.json`) and prints the classification `claimed` / `already` / `refused` / `network` / `ambiguous` / `failed` (with account source, code, credit, and a short message), writing no local files (it does not touch `plugin-checkin.json`); note that it does send one real `check_in` write request upstream, and nothing is probed without this flag. `--checkin` really tries the daily claim through the plugin's `auth.checkin` hook. `--refresh-models` force-reads the model catalog once and prints the count (`force:true`, read-only, no files written). `--explain-checkin` prints the read-only five-step chain: today's ledger, calendar, host state, fingerprint, conclusion. `--fix-checkin-state` backs up and rewrites the host `plugin-checkin.json` to `done` only when today's ledger really contains the daily reward; on success it warns that a running magpie host may still hold the old in-memory state, so re-run doctor to verify or restart the host with the user's consent; it refuses to modify when multiple candidate keys exist and no key uniquely matches the current uid.

CI (`.github/workflows/ci.yml`) runs on Ubuntu + Windows x Node 20 / 22 / 24; Windows expands `tests/*.test.mjs` through Git Bash while Linux runs `npm test --silent`, and both then run `node scripts/check.mjs`. The publish workflow cleanly skips npm publish when `NPM_TOKEN` is absent and still handles the GitHub Release; the release step is idempotent (edit an existing release with `--draft=false`, create when missing, fall back to edit if create races). `scripts/verify-release.mjs` performs 8 checks: clean working tree, HEAD equals the tag commit, `package.json` version equals the tag, `README.en.md` exists and is listed in `package.json` `files`, a non-draft GitHub Release exists, the release tag commit equals HEAD, magpie has the plugin registered and both plugin and every declared provider are on, and the registered spec matches this package exactly (`github:<owner>/<repo>#` or `(<pkg.name> `, so `magpie-ima` is not confused with `magpie-image`) and resolves to this version (a commit SHA must be a prefix of HEAD; a `#vX.Y.Z` tag must equal the expected version and point at HEAD locally).

## Error codes

Error responses keep the original HTTP status, `error.code` (the non-zero upstream business code or `null`), `X-Magpie-Sign-In`, and `Retry-After`, and uniformly add stable `error.plugin_code`, `error.upstream_code`, `error.retryable`, optional `error.stage`, and the `X-Magpie-Plugin-Code` response header; `X-Magpie-Error-Code` appears only when a non-zero business code exists. Mid-stream SSE error frames carry the same `plugin_code` / `upstream_code` / `retryable` fields and redacted message. `error.message` is redacted by `redactError()` before returning (whole-value masking of `x-ima-cookie` / `cookie` / `Authorization` header values, `Bearer`/`Basic` credentials, assignments to keys such as `token`, `refresh_token`, `access_token`, `refresh`, `access`, `uid`, `q36`, `guid`, `IMA-TOKEN`, `IMA-REFRESH-TOKEN`, `IMA-UID`, `IMA-Q36`, `IMA-GUID`, `IMA-IUA`, `IMA-BKN`, `api_key`, `secret`, and password, JWTs, URL userinfo, long hex / base64 / base64url strings, all replaced with `<redacted>`; quoted JSON values keep their quotes so the result stays valid JSON); stacks are not expanded and text is truncated to 240 characters by default. Empty messages fall back to the default text and booleans are never treated as numeric business codes. The 20 stable codes (frozen `PLUGIN_CODES`):

| plugin_code | Typical trigger |
|---|---|
| `IMA_AUTH_MISSING` | HTTP 401 without a more specific business code |
| `IMA_AUTH_EXPIRED` | business code 41, or 600001 without busy/retry-later/rate wording |
| `IMA_REFRESH_NETWORK` | HTTP 0 / 502 / 503 during a refresh stage |
| `IMA_RATE_LIMITED` | business code 3 or 429, HTTP 429, or 600001 with busy/retry-later/rate wording |
| `IMA_MODEL_NOT_ALLOWED` | business code 1411 (account cannot use the model) |
| `IMA_MODEL_NOT_FOUND` | HTTP 404 without a more specific business code |
| `IMA_COPILOT_DENIED` | business code 300104 (Copilot channel denied) |
| `IMA_COPILOT_ZERO_BALANCE` | HTTP 402 without 300104 |
| `IMA_CHECKIN_ALREADY` | business code 1002 (already checked in today) |
| `IMA_CHECKIN_FINGERPRINT_REFUSED` | HTTP/business code 403 in a check-in stage (fingerprint missing or mismatched) |
| `IMA_CHECKIN_AMBIGUOUS` | business code 1005 (check-in outcome unclear) |
| `IMA_UPSTREAM_TIMEOUT` | HTTP 408 / 504 |
| `IMA_UPSTREAM_NETWORK` | HTTP 0 / 502 / 503 outside a refresh stage |
| `IMA_UPSTREAM_SHAPE` | explicit `pluginCode` for malformed upstream shapes (not in the implicit map) |
| `IMA_CANCELLED` | HTTP 499 (request cancelled) |
| `IMA_BAD_REQUEST` | HTTP 400 |
| `IMA_UPSTREAM_UNKNOWN` | any other unmapped status/business code |
| `IMA_TOOL_DECLARATIONS_INVALID` | HTTP 400, invalid host tool declarations |
| `IMA_TOOL_BRIDGE_NO_NEW_INPUT` | HTTP 409, tool request replayed without new user input |
| `IMA_TOOL_BRIDGE_INVALID` | HTTP 502, upstream did not produce a valid host tool-protocol result |

`error.retryable` defaults to `true` for HTTP 429 / 502 / 503 / 504 and `false` otherwise, and callers may override it with an explicit boolean; chat upstream error paths pass `ImaError.retryable`, so upstream 500/520, 408 timeouts, and network errors are likewise marked retryable in responses. Business codes take precedence over HTTP status (for example HTTP 402 with 300104 still maps to `IMA_COPILOT_DENIED`).

## Troubleshooting

- **HTTP 403 on check-in (client fingerprint mismatch)**: HTTP 403 from `check_in` means `IMA-Q36` / `IMA-IUA` is missing or does not match the current login state; even after repairing the fingerprint, a real `check_in` may still be refused upstream, so 403 is not a gate the plugin can guarantee to bypass. Log in again with WeChat QR in magpie, or paste the complete official `x-ima-cookie` from a real request, then retry; you can also run `node scripts/doctor.mjs --probe-checkin` for one explicit real probe to see the classification (`claimed` / `already` / `refused` / `network` / `ambiguous` / `failed`); it is diagnostic only, writes no local files, and does not guarantee a claim. The plugin sends one write request, returns `failed` with `refused: true`, and keeps a 30-minute local cooldown shared by scheduled check-in and manual "Claim now"; no repeated writes during the cooldown; successful re-login clears the account's stale memo. It does not lock the day until midnight or return `action_required` / `inactive`.
- **Code 1002, `today already checked in`**: The daily reward was already claimed today. The plugin normalizes this to `done` ("already checked in today"), not a failure; the card action reports that today is already checked in and no repeat claim is needed. Do not retry or log in again for this code. Business code 0 with affirmative already-checked-in wording also maps to `done`; wording containing failure/negation words ("failed", "cannot") is not treated as already claimed (for example "already claimed failed today") and goes through ambiguous/failed with ledger re-check. Business code 1005 is returned directly as an ambiguous result (`ambiguous:true`) rather than replayed as a shape error. When the calendar explicitly says `claimedToday`, the outcome is `done` even if the ledger has not posted yet.
- **Stale `action_required` / host check-in state**: Builds before 1.0.24 misread 403 as `action_required` and could cache it until the next midnight. 1.0.24 clears the plugin's cross-reload check-in memo on load when its claim policy version changes, and also clears `claimingInflight` so stale promises cannot pin the new version. If magpie's own persisted check-in state (`plugin-checkin.json`) still shows the old result, run `node scripts/doctor.mjs --explain-checkin` to compare today's ledger, calendar, host state, and fingerprints. When today's income ledger already contains the daily reward, run `node scripts/doctor.mjs --fix-checkin-state` to rewrite the host record to `done` (the file is backed up first; the command refuses to overwrite when today's ledger has no daily reward or when multiple candidate keys exist and none uniquely matches the uid). On success the command warns that a running magpie host may still keep the old in-memory state: writing the file from `doctor` does not refresh the host, so re-run `doctor` to verify or restart the host with the user's consent. After re-login (which clears the stale refused memo), you can also press "Claim now (direct check-in)" once to get a live result.
- **Copilot code 300104 (terminal state)**: When compute balance is 0 or Copilot entitlement is not enabled, `init_session` / `qa` return HTTP 200 with `code: 300104`. The plugin maps this to HTTP 402 with `X-Magpie-Sign-In: kept`, without `Retry-After`; it does not retry, mark the account signed out, or back off the whole account. When the balance is already known to be 0 it returns 402 locally without calling upstream, and a 300104 or zero-balance gate is remembered locally as Copilot-denied. Claim the daily reward, top up, or enable the entitlement, then retry; free knowledge-base models remain usable. The "Check Copilot health" card action first force-re-reads the balance: when the balance is <= 0 or not a usable number it sends no session probe and writes/keeps the denied marker; if reading the balance itself fails it reports the failure without probing. When the balance is > 0 it creates only a minimal Copilot (`robot_type=15`) `init_session` entry (`msgs_limit:1`) without sending any paid `qa` question, and clears the local denied marker only on success; a 300104 keeps the marker, and other failures report "unconfirmed" without clearing it.
- **Local import with an expired token**: When the local ima.copilot client profile or seed file carries an expired access token, but a valid magpie host login exists for the same UID, import / re-import prefers the host's access/refresh token and only swaps in the local fingerprint (`IMA-Q36` / `IMA-IUA` / guid and related fields) before re-validating, so the local client's refresh token is not consumed; only when the host token is invalid or expired does import refresh the local token with its refresh token and validate. If there is no refresh token or refresh fails, sign in again in the official client and re-import, or use WeChat QR. `doctor` prefers a valid magpie host login for the same UID. A network error during import validation does not mean the login is invalid; a 403 during import means the fingerprint does not match. Call `inspectLocalLogin()` for classified diagnostics (it never prints tokens).
- **QR login failures**: QR request or image loading timeouts/network errors report "微信二维码申请超时/网络失败" or "二维码图片加载超时/网络失败"; non-2xx responses report "微信二维码申请失败（HTTP status）" or "二维码图片加载失败". The token-exchange stage reports timeouts/network errors as "ima 扫码登录超时/网络失败", a non-JSON body as "ima 扫码登录返回了非 JSON 响应（HTTP status）", HTTP errors as "ima 扫码登录失败（HTTP status：msg）", and HTTP 200 with a non-zero business code as "ima 不接受这次扫码登录：code=…". Timeouts often come from the proxy.

## License

MIT. ima / ima.copilot are Tencent products; this is an unofficial third-party plugin.
