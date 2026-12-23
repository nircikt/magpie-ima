// scripts/check.mjs —— 发版前的静态自检，不连网
//
// 检查「会静默出错」的那些点：
//   ① 钩子形状是否还对（magpie 只认形状）；
//   ② 每个打上游的请求是否显式带 User-Agent；
//   ③ 模型条目字段齐全、没有 NaN；
//   ④ 签到 outcome 是否都在契约的六个值里；
//   ⑤ 仓库里有没有把真 token 写进代码或文档；
//   ⑥ 源码/文档有没有 U+FFFD 或异常控制字符；
//   ⑦ README 是否只讲功能、该有的小节都在；
//   ⑧ provider-only，不挂同包 tool 钩子。
//
// 退出码 0 = 全过。

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { join, dirname, extname } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const problems = []
const passes = []
const ok = (name, extra = "") => passes.push(extra ? `${name} — ${extra}` : name)
const fail = (name, why) => problems.push(`${name} — ${why}`)
const read = (rel) => readFileSync(join(ROOT, rel), "utf8")

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === ".git" || name === "node_modules") continue
    const p = join(dir, name)
    const s = statSync(p)
    if (s.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

// ① 钩子形状
const { ImaPlugin } = await import(pathToFileURL(join(ROOT, "index.mjs")).href)
const plugin = await ImaPlugin({ client: { app: { log: () => {} } }, magpie: { option: () => undefined } })
if (plugin.tool === undefined) ok("tool 钩子", "未注册")
else fail("tool 钩子", "provider 不应返回 tool 对象")

const hooks = [
  ["config", typeof plugin.config === "function"],
  ["provider.id", plugin.provider?.id === "ima"],
  ["provider.models", typeof plugin.provider?.models === "function"],
  ["auth.provider", plugin.auth?.provider === "ima"],
  ["auth.methods", Array.isArray(plugin.auth?.methods) && plugin.auth.methods.length >= 3],
  ["auth.loader", typeof plugin.auth?.loader === "function"],
  ["auth.usage", typeof plugin.auth?.usage === "function"],
  ["auth.checkin", typeof plugin.auth?.checkin === "function"],
  ["auth.refresh", typeof plugin.auth?.refresh === "function"],
  ["chat.headers", typeof plugin["chat.headers"] === "function"],
]
for (const [name, good] of hooks) {
  if (good) ok(`钩子 ${name}`)
  else fail(`钩子 ${name}`, "形状不对，magpie 不会调用它")
}

for (const m of plugin.auth?.methods ?? []) {
  if (!m.label || typeof m.authorize !== "function") {
    fail("登录方式", `「${m.label ?? "(无标签)"}」缺 label 或 authorize`)
  }
}
if ((plugin.auth?.methods ?? []).length >= 3) {
  ok("登录方式", plugin.auth.methods.map((m) => m.label).join(" / "))
}

const cfg = {}
plugin.config(cfg)
if (cfg.provider?.ima?.api && Object.keys(cfg.provider.ima.models ?? {}).length > 0) {
  ok("config 表", `${Object.keys(cfg.provider.ima.models).length} 个兜底模型`)
} else {
  fail("config 表", "缺 api 或 models，未登录时模型选择器会是空的")
}
if (Object.values(cfg.provider?.ima?.models ?? {}).every((m) => m.tool_call === false && m.toolcall === undefined && m.capabilities?.toolcall === false)) {
  ok("静态能力声明", "config 表只写 tool_call=false，不混写动态形态")
} else {
  fail("静态能力声明", "config 静态模型必须 tool_call=false、capabilities.toolcall=false，且不写 toolcall")
}

// ② 出站请求都带 UA
for (const file of walk(join(ROOT, "src")).filter((f) => extname(f) === ".mjs")) {
  const text = readFileSync(file, "utf8")
  const fetches = [...text.matchAll(/\bfetch\(/g)].length
  if (!fetches) continue
  const rel = file.slice(ROOT.length + 1)
  if (/user-agent/i.test(text)) ok(`User-Agent ${rel}`)
  else fail("User-Agent", `${rel} 有 ${fetches} 个 fetch 却没有显式 UA`)
}
if (/["']user-agent["']\s*:/.test(readFileSync(join(ROOT, "src", "http.mjs"), "utf8"))) {
  ok("UA 值形态", "走 headersFor 统一补")
} else {
  fail("UA 值形态", "headersFor 里没有 user-agent")
}

// ③ 模型条目
const { buildCatalog } = await import(pathToFileURL(join(ROOT, "src", "models.mjs")).href)
const sample = [
  { model_type: 3, model_id: "official_3", model_name: "DeepSeek-V4.1-Flash", sub_model_infos: { "0": { model_type: 1, model_id: "official_1" } } },
  { model_type: 2001, model_id: "official_paid_hy3", model_name: "Hy3", model_token_copywriting: "×0.2" },
]
const built = buildCatalog(sample, sample)
const required = ["id", "name", "api", "status", "cost", "limit", "capabilities"]
const badEntry = Object.entries(built.models).find(([, m]) => required.some((k) => m[k] === undefined))
if (badEntry) fail("模型条目", `${badEntry[0]} 缺字段`)
else ok("模型条目", `${Object.keys(built.models).length} 条字段齐全`)

const badNumber = Object.entries(built.models).find(([, m]) => Number.isNaN(Number(m.limit?.context)) || Number.isNaN(Number(m.limit?.output)))
if (badNumber) fail("模型 limit", `${badNumber[0]} 里有 NaN`)
else ok("模型 limit", "全是数字（未知名写 0）")

if (Object.values(built.models).every((m) => m.capabilities.toolcall === false && m.toolcall === false && m.tool_call === undefined)) {
  ok("能力声明", "动态目录 toolcall=false，未伪造上游原生工具")
} else {
  fail("能力声明", "动态模型条目必须 toolcall=false 且不混写静态形态 tool_call")
}

// ④ 签到 outcome
const { summarizeCheckin } = await import(pathToFileURL(join(ROOT, "src", "activity.mjs")).href)
const LEGAL = new Set(["claimed", "done", "ineligible", "inactive", "captcha", "action_required", "failed"])
const cases = [
  summarizeCheckin({ grants: [{ title: "每日登录福利", amount: 50, ts: Date.now() }] }),
  summarizeCheckin({ claim: { ok: true, credit: 50 } }),
  summarizeCheckin({ claim: { ok: false, refused: true } }),
  summarizeCheckin({ activity: { ok: true, days: [1], today: { button: "已领取" }, claimable: [], claimed: [1] } }),
  summarizeCheckin({ activity: { ok: true, days: [1], today: { button: "已过期" }, claimable: [], claimed: [] } }),
  summarizeCheckin({}),
]
const illegal = cases.filter((c) => !LEGAL.has(c.outcome))
if (illegal.length) fail("签到 outcome", `出现契约外取值：${illegal.map((c) => c.outcome).join(",")}`)
else ok("签到 outcome", [...new Set(cases.map((c) => c.outcome))].join(" / "))

// ⑤ 真 token 泄漏
const leaks = []
const TESTISH = /^(qr-token|tok-|test|new-|ref-|sample|t2$)/
for (const file of walk(ROOT)) {
  if (![".mjs", ".js", ".json", ".md", ".yml"].includes(extname(file))) continue
  const text = readFileSync(file, "utf8")
  for (const m of text.matchAll(/IMA-(?:REFRESH-)?TOKEN=([A-Za-z0-9_.-]{20,})/g)) {
    if (!TESTISH.test(m[1])) leaks.push(file.slice(ROOT.length + 1))
  }
}
if (leaks.length) fail("凭据泄漏", `疑似真 token：${[...new Set(leaks)].join(", ")}`)
else ok("凭据泄漏", "没有长 token")

// ⑥ 编码纪律：U+FFFD / 异常控制字符（覆盖源码注释、测试与文档）
const encodingBad = []
for (const file of walk(ROOT)) {
  if (![".mjs", ".js", ".json", ".md", ".yml", ".yaml", ".html", ".py"].includes(extname(file))) continue
  const text = readFileSync(file, "utf8")
  const rel = file.slice(ROOT.length + 1)
  if (text.includes("\uFFFD")) encodingBad.push(`${rel}: U+FFFD`)
  const ctrl = [...text].findIndex((ch) => {
    const c = ch.codePointAt(0)
    return c < 32 && c !== 9 && c !== 10 && c !== 13
  })
  if (ctrl >= 0) encodingBad.push(`${rel}: 控制字符 @${ctrl}`)
}
if (encodingBad.length) fail("编码纪律", encodingBad.join("; "))
else ok("编码纪律", "无 U+FFFD / 异常控制字符")

// ⑦ README
const readme = read("README.md")
if (/fork|分支自|与其他插件|插件对比|优缺点对比/i.test(readme)) {
  fail("README 表述", "出现 fork / 对比 / 与其他插件差异这类不该写的内容")
} else {
  ok("README 表述", "只讲功能")
}
const sections = ["登录", "模型", "额度", "活动", "签到", "安装"]
const missing = sections.filter((s) => !readme.includes(s))
if (missing.length) fail("README 覆盖", `缺「${missing.join(" / ")}」`)
else ok("README 覆盖", sections.join(" / "))
if (existsSync(join(ROOT, "docs", "discovery.md"))) {
  const discovery = read("docs/discovery.md")
  const words = ["verified", "candidate", "unsupported"]
  if (words.every((w) => discovery.includes(w))) ok("发现矩阵", "docs/discovery.md 状态分层完整")
  else fail("发现矩阵", `缺状态词：${words.filter((w) => !discovery.includes(w)).join(", ")}`)
} else {
  fail("发现矩阵", "缺 docs/discovery.md")
}

// ⑧ provider-only：不挂同包 tool 钩子，也没有独立 ./tools 入口或 tools.mjs
const pkg = JSON.parse(read("package.json"))
const toolsExport = typeof pkg.exports === "object" ? pkg.exports?.["./tools"] : undefined
if (toolsExport || pkg.files?.includes("tools.mjs") || /ImaToolsPlugin/.test(read("index.mjs"))) {
  fail("tools 子入口", "包又带上了独立 tools 子入口或第二工厂")
} else {
  ok("tools 子入口", "没有独立 tools 子入口")
}

const indexText = read("index.mjs")
if (/\btool:\s*/.test(indexText) || /createImaFileTools/.test(indexText) || existsSync(join(ROOT, "src", "file-tools.mjs"))) {
  fail("tool 钩子", "provider 不应注册 tool 钩子或文件工具")
} else {
  ok("tool 钩子", "未注册 tool 钩子 / 文件工具")
}

// 显式 opt-in 的宿主工具信封兼容：只是模型协议转换，不注册工具、不执行工具。
const bridgeFiles = ["src/toolbridge.mjs", "src/projection.mjs", "src/observability.mjs", "src/prompting.mjs"]
const bridgePresent = bridgeFiles.every((f) => existsSync(join(ROOT, f)))
const bridgePure = bridgePresent && bridgeFiles.every((f) => {
  const text = read(f)
  return !/\bfetch\s*\(|node:child_process|node:fs|require\s*\(/.test(text)
})
const optInGuarded = /boolOption\("toolBridge",\s*false\)/.test(indexText) && /boolOption\("trace",\s*false\)/.test(indexText)
if (!bridgePresent || !bridgePure || !optInGuarded) {
  fail("显式 opt-in 工具桥", "四个模块需齐全、纯协议/计量且默认关闭")
} else {
  ok("显式 opt-in 工具桥", "默认关闭；协议/投影/计数模块无网络、进程或文件系统能力")
}
const offPlugin = await ImaPlugin({ magpie: { option: () => false } })
const onPlugin = await ImaPlugin({ magpie: { option: (_p, key) => key === "toolBridge" } })
const cfgOff = {}
offPlugin.config(cfgOff)
const offModels = Object.values(cfgOff.provider?.ima?.models ?? {})
const onModels = Object.values(await onPlugin.provider.models(null, { auth: null }))
if (offModels.every((m) => m.tool_call === false && m.toolcall === undefined && m.capabilities?.toolcall === false) &&
    onModels.length > 0 && onModels.every((m) => m.toolcall === true && m.capabilities?.toolcall === true && m.bridge === "host-tool-envelopes")) {
  ok("能力位 opt-in 一致", "默认 toolcall=false；显式开启才声明兼容信封能力")
} else {
  fail("能力位 opt-in 一致", "模型能力与 opt-in 开关不一致")
}

// 汇报
console.log("magpie-ima（ima）· check\n")
for (const p of passes) console.log(`  ok   ${p}`)
if (problems.length) {
  console.log("")
  for (const p of problems) console.log(`  FAIL ${p}`)
  console.log(`\n${problems.length} 项未过`)
  process.exit(1)
}
console.log(`\n全部通过（${passes.length} 项）`)
