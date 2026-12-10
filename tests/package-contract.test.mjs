// package.json 与代码的契约：宿主真正读取的字段必须存在且自洽
import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const indexSrc = readFileSync(join(root, "index.mjs"), "utf8")
const constSrc = readFileSync(join(root, "src/constants.mjs"), "utf8")

const usedOptions = [
  ...new Set([...indexSrc.matchAll(/option\("([A-Za-z]+)"/g)].map((m) => m[1])),
]

test("P2 契约：代码里读的每个选项都在 magpie.options 声明过（否则 GUI/CLI 都设不了）", () => {
  assert.ok(usedOptions.length > 0, "至少要读到一个选项，否则这条守卫是空转")
  const declared = Object.keys(pkg.magpie?.options ?? {})
  const missing = usedOptions.filter((k) => !declared.includes(k))
  assert.deepEqual(missing, [], `这些选项没声明：${missing.join(", ")}`)
})

test("P2 契约：声明的选项都有 default，且类型合法", () => {
  for (const [k, v] of Object.entries(pkg.magpie?.options ?? {})) {
    assert.ok(v && typeof v === "object", `${k} 应是对象（type/title/default）`)
    assert.ok(v.default !== undefined, `${k} 缺 default，宿主会显示空值`)
    assert.ok(["string", "boolean", "number"].includes(v.type), `${k} 的 type 不合法：${v.type}`)
    if (v.type === "boolean") assert.equal(typeof v.default, "boolean", `${k} 的 default 应是布尔`)
    if (v.type === "string") assert.equal(typeof v.default, "string", `${k} 的 default 应是字符串`)
  }
})

test("P2 契约：icon 与 maxConcurrency 是宿主能接受的形状", () => {
  const icon = pkg.magpie?.icon
  assert.ok(typeof icon === "string", "缺 magpie.icon")
  assert.match(icon, /^(https:\/\/|data:image\/)/i, "icon 只能是 https 图或 data:image")
  assert.ok(icon.length <= 3 << 19, "icon 不能超过宿主上限")
  const mc = pkg.magpie?.maxConcurrency
  assert.ok(Number.isInteger(mc) && mc > 0, `maxConcurrency 必须是正整数，现在是 ${mc}`)
})

test("P3 契约：tools 子入口已导出且会随包发布", () => {
  assert.equal(pkg.exports?.["./tools"], "./tools.mjs", "宿主按 ./tools 子路径加载工具插件")
  assert.ok(pkg.files?.includes("tools.mjs"), "files 里漏了 tools.mjs，npm 包里会没有工具入口")
  const toolsSrc = readFileSync(join(root, "tools.mjs"), "utf8")
  assert.match(toolsSrc, /export const ImaToolsPlugin/, "tools.mjs 必须导出工具工厂")
  for (const name of ["ima_quota", "ima_checkin_status", "ima_probe"]) {
    assert.ok(toolsSrc.includes(name), `tools.mjs 缺工具 ${name}`)
  }
})

test("P3 契约：page 子入口、页面文件、权限与端口选项都在清单里", () => {
  assert.equal(pkg.exports?.["./page"], "./page.mjs", "宿主按 ./page 子路径加载 host part")
  assert.ok(pkg.files?.includes("page.mjs") && pkg.files?.includes("ui.html"), "files 漏了 page.mjs/ui.html")
  const page = pkg.magpie?.page
  assert.equal(page?.file, "./ui.html")
  assert.equal(page?.service?.option, "pagePort")
  assert.ok(Number.isInteger(page?.service?.port) && page.service.port > 0)
  const perms = pkg.magpie?.permissions ?? []
  for (const p of ["usage:summary", "providers:list"]) assert.ok(perms.includes(p), `缺读权限 ${p}`)
  assert.equal(pkg.magpie?.options?.pagePort?.default, "3455")
  assert.ok(page.service.port === Number(pkg.magpie.options.pagePort.default), "端口默认值要一致")
})

test("P2 契约：provider id 与包名、magpie.name 三处一致", () => {
  assert.equal(pkg.magpie?.name, "ima")
  assert.equal(pkg.name, "magpie-ima")
  assert.match(constSrc, /const PROVIDER = "ima"/, "constants.mjs 里 PROVIDER 必须还是 ima（凭据按它存）")
})
