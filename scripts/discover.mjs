import { existsSync, readFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

import { buildCatalog } from "../src/models.mjs"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const args = process.argv.slice(2)
const opt = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

function checkMatrix() {
  const file = join(ROOT, "docs", "discovery.md")
  if (!existsSync(file)) throw new Error("docs/discovery.md missing")
  const text = readFileSync(file, "utf8")
  const required = ["verified", "candidate", "unsupported", "model_manage/get_models", "assistant/qa"]
  const missing = required.filter((word) => !text.includes(word))
  if (missing.length) throw new Error(`discovery matrix missing: ${missing.join(", ")}`)
  console.log("discovery matrix ok")
}

function readCatalog(file) {
  const doc = JSON.parse(readFileSync(file, "utf8"))
  if (Array.isArray(doc)) return { free: doc, copilot: [] }
  return {
    free: Array.isArray(doc.free) ? doc.free : [],
    copilot: Array.isArray(doc.copilot) ? doc.copilot : [],
  }
}

function matrix(rows) {
  const built = buildCatalog(rows.free, rows.copilot, { includeCopilot: true })
  return Object.values(built.models).map((model) => ({
    id: model.id,
    wireId: model.api?.id ?? "",
    free: model.free === true,
    rate: model.rate ?? null,
    reasoning: model.capabilities?.reasoning === true,
    toolcall: model.capabilities?.toolcall === true,
  }))
}

try {
  if (args.includes("--check")) checkMatrix()
  const file = opt("--catalog")
  if (file) {
    const rows = matrix(readCatalog(file))
    if (args.includes("--json")) console.log(JSON.stringify(rows, null, 2))
    else {
      console.log("| model id | wire id | free | rate | reasoning | toolcall |")
      console.log("|---|---|---|---|---|---|")
      for (const row of rows) {
        console.log(`| ${row.id} | ${row.wireId} | ${row.free} | ${row.rate ?? ""} | ${row.reasoning} | ${row.toolcall} |`)
      }
    }
  }
} catch (e) {
  console.error(String(e?.message ?? e))
  process.exit(1)
}
