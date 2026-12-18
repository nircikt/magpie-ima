// package.json 与代码的契约：宿主真正读取的字段必须存在且自洽
import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync, existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
const { ImaPlugin } = await import("../index.mjs")

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const indexSrc = readFileSync(join(root, "index.mjs"), "utf8")
const constSrc = readFileSync(join(root, "src/constants.mjs"), "utf8")

const usedOptions = [
  ...new Set([...indexSrc.matchAll(/(?:option|boolOption|numOption)\("([A-Za-z]+)"/g)].map((m) => m[1])),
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
  assert.equal(mc, 1, "免费模型上游安全并发=1，package 与 auth 必须同步为 1")
})

test("P3 契约：provider 不注册任何 tool 钩子或工具子入口", () => {
  // ima 上游只有单问字符串，没有原生工具协议。provider-only 插件默认不挂
  // 同包 tool；独立 ./tools 入口和 tools.mjs 更会把宿主当成第二个插件。
  assert.equal(pkg.exports?.["./tools"], undefined, "exports 不应再留 ./tools 子路径")
  assert.ok(!pkg.files?.includes("tools.mjs"), "files 不应再带 tools.mjs")
  assert.doesNotMatch(indexSrc, /ImaToolsPlugin/, "主入口不应再导出工具工厂")
  assert.ok(!existsSync(join(root, "tools.mjs")), "tools.mjs 应已删除")
  assert.doesNotMatch(indexSrc, /createImaFileTools|\btool:\s*/, "主入口不应装配 tool 钩子")
  assert.ok(!existsSync(join(root, "src/file-tools.mjs")), "文件工具源码应已删除")
  assert.equal(pkg.magpie?.options?.fileTools, undefined, "fileTools 选项应已删除")
  assert.equal(pkg.magpie?.options?.fileRoots, undefined, "fileRoots 选项应已删除")
  assert.equal(pkg.magpie?.options?.maxFileChars, undefined, "maxFileChars 选项应已删除")
})

test("P3 契约：运行时插件对象没有 tool 钩子，refresh 标记为 rotating", async () => {
  const plugin = await ImaPlugin({})
  assert.equal(plugin.tool, undefined)
  assert.equal(plugin.auth.maxConcurrency, 1, "运行时 auth.maxConcurrency 必须与 package 一致")
  assert.equal(plugin.auth?.rotating, true)
})

test("P3 契约：page 面板已移除（1.0.14）", () => {
  // 用户要求去掉「ima 状态」页面卡片：page 声明/子入口/面板文件都不应再存在，
  // 否则宿主仍会渲染卡片或加载已删除的 page.mjs 报错。
  assert.equal(pkg.magpie?.page, undefined, "magpie.page 应已移除")
  assert.equal(pkg.magpie?.permissions, undefined, "page 读权限应随面板一起移除")
  assert.equal(pkg.exports?.["./page"], undefined, "exports 不应再留 ./page 子路径")
  assert.ok(!pkg.files?.includes("ui.html"), "files 不应再带 ui.html")
  assert.ok(!pkg.files?.includes("page.mjs"), "files 不应再带 page.mjs")
})

test("P2 契约：package.json 与 auth.options 的同名选项默认值必须一致（防配置漂移）", () => {
  // 1.0.11 把默认捎带轮数提到 8（auth.options 已改），package.json 的 GUI 默认
  // 还停在 4 —— 宿主按 package.json 的 default 填值，代码按它读，两处不一致
  // 会让 GUI 显示与实际生效各说各话。这里把每一处同名选项的默认值钉死对齐。
  const authDefaults = new Map()
  for (const m of indexSrc.matchAll(/key:\s*"([A-Za-z]+)"[\s\S]*?default:\s*(\d+|true|false|"[^"]*")/g)) {
    const raw = m[2]
    authDefaults.set(m[1], raw.startsWith('"') ? raw.slice(1, -1) : raw)
  }
  assert.ok(authDefaults.size >= 5, "auth.options 至少要解析出 5 个选项，正则可能失准")
  for (const [k, v] of Object.entries(pkg.magpie?.options ?? {})) {
    const auth = authDefaults.get(k)
    assert.ok(auth !== undefined, `${k} 在 auth.options 里没有同名项，无法对齐`)
    assert.equal(
      String(v.default),
      String(auth),
      `${k} 的默认值漂移：package.json=${v.default}，auth.options=${auth}（GUI 默认与代码默认必须一致）`,
    )
    if (typeof v.default === "string" && /\d/.test(v.default)) {
      assert.ok(v.title?.includes(v.default), `${k} 的 title「${v.title}」没写出默认值 ${v.default}`)
    }
  }
})

test("P2 契约：provider id 与包名、magpie.name 三处一致", () => {
  assert.equal(pkg.magpie?.name, "ima")
  assert.equal(pkg.name, "magpie-ima")
  assert.match(constSrc, /const PROVIDER = "ima"/, "constants.mjs 里 PROVIDER 必须还是 ima（凭据按它存）")
})
