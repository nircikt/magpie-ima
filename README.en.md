# magpie-ima

**Tencent ima (ima.copilot) in magpie: QR sign-in, free and Copilot models, a 算力 / activity card, and daily-reward check-in — one plugin.**

```text
login      WeChat QR / local client import / paste — auto-renewed
models     free knowledge-base catalog + Copilot catalog (with 算力 multipliers) + your custom models
chat       real multi-turn: magpie session ↔ ima session, SSE, thinking split
usage      total / activity 算力 / paid 算力 / today's rewards in one card
activity   daily reward arrival, activity rewards, check-in calendar
check-in   read the ledger first, try to claim, then report what actually happened
```

## Features

### Login
- **WeChat QR (recommended)** — the plugin serves a small page on `127.0.0.1`, you scan it, confirm on the phone, the page closes and the sign-in is saved.
- **Use the local ima.copilot client** — reads the credentials the desktop app already wrote (DPAPI on Windows). The client does not need to stay open.
- **Paste** — a whole `x-ima-cookie` value, a bare `IMA-TOKEN`, or a JSON blob. Verified against the API before it is saved.
- **Automatic renewal** — 2-hour access tokens, rotating refresh tokens, single-flight renewal, written back immediately.
- **Multiple accounts** — each account keeps its own catalog, balance and check-in state.

### Models
- Free knowledge-base models with their think variants, as listed by the account.
- Copilot 算力 models prefixed `copilot/`, with the multiplier in the display name (`Hy3 ×0.2`).
- Your own custom ima models, deduplicated across both catalogs.
- Live catalog after sign-in, built-in fallback before it.

### Chat
- One magpie conversation maps to one ima session (30-minute TTL, rotation at 60 turns, last 4 turns carried over).
- Thinking goes to `reasoning_content`, text to `content`.
- SSE increments, `finish_reason: "stop"` before the stream closes.
- Client-injected runtime context in user messages is filtered out.
- Error semantics: 401 + `X-Magpie-Sign-In: expired`, 429 on rate limit, 404 on unknown model.

### Usage
- Total, activity 算力 and paid 算力 listed separately.
- Today's daily reward, with arrival time and amount.
- No invented percentage windows — ima publishes none, so every row is informational (`aside`).

### Activity
- Daily reward arrival confirmed from the income ledger (Beijing-time day boundary).
- Today's activity/task rewards itemised.
- Check-in calendar: days claimed / days claimable, plus today's button state.

### Check-in
- Reads evidence first: if the ledger already shows today's reward, it reports `done` with the amount from the ledger.
- Otherwise it tries ima's claim endpoint (several body shapes).
- If the server only allows its own client (403), it reports `failed` and says to tap check-in in the app — the plugin re-checks the ledger afterwards.
- Per-day cooldown, and a 30-second failure cooldown so a transient network error does not block the day's claim.

### Diagnostics
- `npm run doctor` — sign-in state, both catalogs, balance, activity calendar, today's ledger, the usage card; `--checkin` also claims.
- `npm run check` — static self-check (hook shapes, User-Agent, model fields, outcome values, credential leaks).
- `npm test` — 147 cases against a local fake ima.

## Install

```bash
magpie plugin add github:nircikt/magpie-ima
magpie plugin login ima
```

Then **login → WeChat QR**, scan, confirm. Pick `hy3` or `deepseek-v4.1-flash` and start chatting.

## Options

| Option | Default | Meaning |
|---|---|---|
| List Copilot 算力 models | on | off = free knowledge-base models only |
| Try to claim on check-in | on | off = read-only reporting |
| Turns carried into a new session | 4 | context kept across session rotation |
| QR page port | 4391 | random port if taken |
| Answer idle timeout (ms) | 45000 | error out when upstream only sends heartbeats |

## Tools

The chat models still declare `toolcall: false` — ima's Q&A endpoint has no tool channel. A separate tools sub-entry ships with the package:

- `ima_quota` — balance, activity credit, paid credit and today's reward summary;
- `ima_checkin_status` — read-only check-in state, never claims;
- `ima_probe` — validates the sign-in via the balance endpoint only; no chat request and no credit spent.

All three read the same magpie account pool, forward `ctx.abort`, and return structured errors instead of calling a missing quota "zero". The tools factory is re-exported from the main entry because the host only loads functions exported there. The plugin also ships a read-only status panel (`ui.html`); it talks only through the host bridge with `usage:summary` / `providers:list` permissions and needs no local service port.

## Boundaries

- **Tools**: ima's Q&A endpoint takes a single question string and has no tool channel, so every model declares `toolcall: false`. Read-only capabilities are exposed by the separate tools sub-entry above.
- **Images**: not supported (`attachment: false`).
- **Context window**: ima does not publish one; the plugin writes 0 and lets the host use its own table.
- **Check-in**: ima's claim endpoint is client-only (403 from outside). The plugin still tries and reports exactly what happened; the reward itself is granted server-side and the ledger proves it.

MIT. ima / ima.copilot are Tencent products; this is an unofficial third-party plugin.
