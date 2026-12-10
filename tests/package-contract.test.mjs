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

test("P3 契约：page 页面文件与读权限在清单里；工具工厂从主入口导出", () => {
  assert.ok(pkg.files?.includes("ui.html"), "files 漏了 ui.html")
  const page = pkg.magpie?.page
  assert.equal(page?.file, "./ui.html")
  // 宿主入口查找只认主入口导出函数，不解析 ./tools / ./page 子路径，
  // 也不启动 magpie.page.service；页面只走 bridge，工具必须从 index 再导出。
  assert.equal(page?.service, undefined, "不要声明宿主不会启动的 page.service")
  const perms = pkg.magpie?.permissions ?? []
  for (const p of ["usage:summary", "providers:list"]) assert.ok(perms.includes(p), `缺读权限 ${p}`)
  assert.match(indexSrc, /export \{ ImaToolsPlugin \} from "\.\/tools\.mjs"/, "工具工厂必须从主入口导出，否则宿主不加载")
})

test("P2 契约：package.json 与 auth.options 的同名选项默认值必须一致（防配置漂移）", () => {
  // 1.0.11 把默认捎带轮数提到 8（auth.options 已改），package.json 的 GUI 默认
  // 还停在 4 —— 宿主按 package.json 的 default 填值，代码按它读，两处不一致
  // 会让 GUI 显示与实际生效各说各话。这里把每一处同名选项的默认值钉死对齐。
  const authDefaults = new Map()
  for (const m of indexSrc.matchAll(/key:\s*"([A-Za-z]+)"[\s\S]*?default:\s*(\d+|true|false)/g)) {
    authDefaults.set(m[1], m[2])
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
