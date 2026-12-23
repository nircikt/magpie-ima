// Whitelist-only operational telemetry. Content, credentials, headers, tool
// arguments and tool results never enter this module: only counts and closed
// enum labels are accepted.

const LABEL = /^[a-z][a-z0-9_.-]{0,31}$/
const LABELS = new Set([
  "kind", "stage", "role", "outcome", "reason", "category", "modelClass",
  "mode", "schema", "finish", "source",
])
const NUMBERS = new Set([
  "chars", "questionChars", "instructionChars", "contextChars", "selectedChars",
  "historyChars", "carriedChars", "toolChars", "omittedChars", "systemChars",
  "messages", "userMessages", "assistantMessages", "toolMessages", "systemMessages",
  "developerMessages", "otherMessages", "contextBlocks", "selectedBlocks",
  "droppedBlocks", "stableBlocks", "volatileBlocks", "images",
  "historyTurns", "droppedTurns", "historyOmittedChars", "historyImages",
  "instructionOmitted", "instructionDroppedLines",
  "attempt", "retry", "status", "elapsedMs", "ttftMs", "bytes", "tools",
  "calls", "invalid", "count",
])
const MAX_RECENT = 96
let latest = null

function number(v) {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.round(v)) : undefined
}

export function createObserver({ log, trace = false, now = () => Date.now() } = {}) {
  const totals = Object.create(null)
  const recent = []
  let dropped = 0
  const emit = (kind, fields = {}) => {
    if (!LABEL.test(String(kind))) return
    const row = { kind }
    for (const [key, value] of Object.entries(fields)) {
      if (!Object.hasOwn(fields, key)) continue
      if (LABELS.has(key) && typeof value === "string" && LABEL.test(value)) row[key] = value
      else if (NUMBERS.has(key) && number(value) !== undefined) row[key] = number(value)
      else if (key === "stream" && typeof value === "boolean") row.stream = value
      else if (key === "ok" && typeof value === "boolean") row.ok = value
      else if (key === "hasResults" && typeof value === "boolean") row.hasResults = value
    }
    const at = Number(now())
    if (Number.isFinite(at)) row.at = Math.round(at)
    const bucket = `${kind}:${row.stage ?? "-"}:${row.outcome ?? "-"}`
    totals[bucket] = (totals[bucket] ?? 0) + 1
    if (recent.length >= MAX_RECENT) { recent.shift(); dropped += 1 }
    recent.push(row)
    if (trace) {
      try { log?.(`ima ${JSON.stringify(row)}`, "debug") } catch {}
    }
    return row
  }
  const observer = {
    emit,
    snapshot() {
      return { totals: { ...totals }, recent: recent.map((r) => ({ ...r })), dropped, trace: !!trace }
    },
    reset() {
      for (const k of Object.keys(totals)) delete totals[k]
      recent.length = 0
      dropped = 0
    },
  }
  latest = observer
  return observer
}

/** Last loaded plugin instance's bounded, content-free operational counters. */
export function imaMetrics(reset = false) {
  const out = latest ? latest.snapshot() : { totals: {}, recent: [], dropped: 0, trace: false }
  if (reset) latest?.reset()
  return out
}

export const _observer = { LABELS, NUMBERS, MAX_RECENT }
