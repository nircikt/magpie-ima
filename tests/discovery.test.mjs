import assert from "node:assert/strict"
import { test } from "node:test"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const root = dirname(dirname(fileURLToPath(import.meta.url)))

test("发现矩阵自动化检查可执行", () => {
  const out = execFileSync(process.execPath, [join(root, "scripts", "discover.mjs"), "--check"], {
    cwd: root,
    encoding: "utf8",
  })
  assert.match(out, /discovery matrix ok/)
})
