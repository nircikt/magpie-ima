import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { ImaPlugin } from "../index.mjs"

const temp = mkdtempSync(join(tmpdir(), "ima-file-tools-"))

test.after(() => {
  try { rmSync(temp, { recursive: true, force: true }) } catch {}
})

const plugin = await ImaPlugin({})
const tools = plugin.tool

test("同包文件工具：read/write/edit/list 都在，且名称带 ima_ 前缀", () => {
  assert.deepEqual(Object.keys(tools).sort(), ["ima_file_edit", "ima_file_list", "ima_file_read", "ima_file_write"])
  for (const tool of Object.values(tools)) {
    assert.equal(typeof tool.execute, "function")
    assert.equal(tool.args.type, "object")
    assert.equal(tool.args.additionalProperties, false)
  }
})

test("文件工具只能在 ctx.directory 内读写", async () => {
  const target = "nested/hello.txt"
  const written = await tools.ima_file_write.execute({ path: target, content: "alpha\nbeta\n" }, { directory: temp })
  const parsed = JSON.parse(written.text)
  assert.equal(parsed.wrote, true)
  const read = await tools.ima_file_read.execute({ path: target }, { directory: temp })
  assert.equal(JSON.parse(read.text).content, "alpha\nbeta\n")
  const edited = await tools.ima_file_edit.execute({ path: target, old_text: "alpha", new_text: "gamma" }, { directory: temp })
  assert.equal(JSON.parse(edited.text).replacements, 1)
  const listed = await tools.ima_file_list.execute({}, { directory: temp })
  const entries = JSON.parse(listed.text).entries
  assert.ok(entries.some((entry) => entry.name === "nested"))
  await assert.rejects(
    tools.ima_file_read.execute({ path: resolve(temp, "..", "secret.txt") }, { directory: temp }),
    /PATH_OUTSIDE_ROOT/,
  )
})

test("fileTools 关闭后工具不可用", async () => {
  const disabled = await ImaPlugin({ magpie: { option: (_provider, key) => (key === "fileTools" ? false : undefined) } })
  await assert.rejects(
    disabled.tool.ima_file_read.execute({ path: "whatever.txt" }, { directory: temp }),
    /FILE_TOOLS_DISABLED|PATH_OUTSIDE_ROOT/,
  )
})

test("fileTools 也读取宿主注入的插件 options（magpie tool CLI 路径）", async () => {
  const injected = await ImaPlugin({ options: { fileRoots: temp } }, { fileTools: true })
  const result = await injected.tool.ima_file_write.execute({ path: "from-options.txt", content: "ok" }, {})
  assert.equal(JSON.parse(result.text).wrote, true)
})

test("magpie.option 返回 false 字符串时不误关文件工具", async () => {
  const injected = await ImaPlugin(
    { options: { fileRoots: temp }, magpie: { option: () => "false" } },
    {},
  )
  const result = await injected.tool.ima_file_write.execute({ path: "string-false.txt", content: "ok" }, {})
  assert.equal(JSON.parse(result.text).wrote, true)
})
