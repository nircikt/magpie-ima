// tests/regression7.test.mjs —— 第七轮（1.0.12）回归锁
//
// 本轮确认两处真 bug：
//   1. tools.mjs 的 usable()/expiresOf() 读**原始 record.expires**，而 1.0.10 起
//      account.normalize 才做秒→毫秒归一。老记录/粘贴记录里 expires=7200（秒）时，
//      tools 判它「1970 年就过期」→ 无 refresh 的死票 → 明明 provider 能用，
//      三个只读工具却回 401「没有可用登录态」。
//   2. ui.html 的 render() 直接裸读全局 magpie（magpie.theme / magpie.visible /
//      magpie.options / magpie.read），bridge.js 没加载或被沙箱挡掉时抛
//      ReferenceError，async render 的 rejection 没人接 → 整块面板空白，
//      而不是契约要求的「读不到」。

import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import vm from "node:vm"
import { fileURLToPath } from "node:url"

import { startMock } from "./mock-ima.mjs"

const TEST_HOME = mkdtempSync(join(tmpdir(), "ima-reg7-"))
process.env.USERPROFILE = TEST_HOME
process.env.HOME = TEST_HOME
const mock = await startMock()
process.env.MAGPIE_IMA_HOST = mock.url

const CFG_DIR = join(TEST_HOME, ".config", "magpie")
mkdirSync(CFG_DIR, { recursive: true })

const { ImaToolsPlugin } = await import("../tools.mjs")

after(async () => {
  await mock.close()
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

const record = (extra = {}) => ({
  type: "oauth",
  access: JSON.stringify({
    access: "tok-reg7", refresh: "", expires: 7200, uid: "u7", guid: "u7", q36: "u7",
    clientType: "256021", extensionVersion: "5.16.12", source: "reg7",
  }),
  refresh: "", expires: 7200, accountId: "u7", ...extra,
})

function writeAuth(store) {
  writeFileSync(join(CFG_DIR, "plugin-auth.json"), JSON.stringify(store), "utf8")
}

test("tools：expires 为秒的老记录不该被判死票（probe 应成功）", async () => {
  writeAuth({ ima: record() })
  const plugin = await ImaToolsPlugin({}, {})
  const out = await plugin.tool.ima_probe.execute({}, { directory: TEST_HOME })
  assert.equal(out.ok, true, `秒级 expires 的有效账号被误判：${JSON.stringify(out).slice(0, 200)}`)
  assert.equal(out.signedIn, true)
})

test("tools：expires 为秒的老记录 quota 也应读到余额", async () => {
  writeAuth({ ima: record() })
  const plugin = await ImaToolsPlugin({}, {})
  const out = await plugin.tool.ima_quota.execute({}, { directory: TEST_HOME })
  assert.equal(out.ok, true, `quota 误判登录态：${JSON.stringify(out).slice(0, 200)}`)
  assert.ok(String(out.balance).includes("279"), `余额应来自 mock：${out.balance}`)
})

test("tools：真死票（过期且无 refresh，毫秒口径）仍要拒", async () => {
  writeAuth({ ima: record({ expires: Date.now() - 1000, access: JSON.stringify({ access: "tok-reg7", refresh: "", expires: Date.now() - 1000, uid: "u7", guid: "u7", q36: "u7", clientType: "256021", extensionVersion: "5.16.12" }) }) })
  const plugin = await ImaToolsPlugin({}, {})
  const out = await plugin.tool.ima_probe.execute({}, { directory: TEST_HOME })
  assert.equal(out.ok, false)
  assert.equal(out.error.status, 401)
})

// ── ui.html：bridge 缺失时必须降级成「读不到」，不能整页空白 ──────────────────
const HERE = fileURLToPath(new URL(".", import.meta.url))
const UI = readFileSync(join(HERE, "..", "ui.html"), "utf8")
const inline = UI.slice(UI.lastIndexOf("<script>") + "<script>".length, UI.lastIndexOf("</script>"))

function fakeDoc() {
  const nodes = new Map()
  const mk = (id) => ({ id, textContent: "", className: "", dataset: {}, style: {} })
  for (const id of ["ver", "provider", "usage", "checkin", "service", "foot"]) nodes.set(id, mk(id))
  return {
    nodes,
    readyState: "complete",
    getElementById: (id) => nodes.get(id) ?? null,
    addEventListener: () => {},
    body: { dataset: {} },
  }
}

async function runPage(sandboxExtra) {
  const doc = fakeDoc()
  const rejections = []
  const onRej = (e) => rejections.push(e)
  process.on("unhandledRejection", onRej)
  const ctx = vm.createContext({ document: doc, setTimeout, clearTimeout, console, ...sandboxExtra })
  try {
    vm.runInContext(inline, ctx, { timeout: 5000 })
    await new Promise((r) => setTimeout(r, 80))
  } finally {
    process.off("unhandledRejection", onRej)
  }
  return { doc, rejections }
}

test("ui.html：没有 magpie 全局时降级为「读不到」，不空白、不未处理 rejection", async () => {
  const { doc, rejections } = await runPage({})
  assert.equal(rejections.length, 0, `render 的 rejection 没人接：${rejections[0]?.message}`)
  for (const id of ["provider", "usage", "checkin"]) {
    assert.ok(String(doc.nodes.get(id).textContent).includes("读不到"), `${id} 应显示读不到，实际「${doc.nodes.get(id).textContent}」`)
  }
  assert.ok(doc.nodes.get("ver").textContent.startsWith("v"), "版本号仍应显示")
})

test("ui.html：magpie.read 全部拒绝时也降级为「读不到」", async () => {
  const magpie = {
    ready: () => Promise.resolve(),
    theme: { dark: true },
    visible: true,
    options: { get: () => Promise.reject(new Error("denied")) },
    read: () => Promise.reject(new Error("denied")),
    service: () => Promise.resolve(""),
  }
  const { doc, rejections } = await runPage({ magpie })
  assert.equal(rejections.length, 0)
  assert.ok(String(doc.nodes.get("provider").textContent).includes("读不到"))
  assert.ok(String(doc.nodes.get("usage").textContent).includes("读不到"))
  assert.ok(String(doc.nodes.get("checkin").textContent).includes("读不到"))
})

test("ui.html：正常桥接时显示已启用与余额", async () => {
  const magpie = {
    ready: () => Promise.resolve(),
    theme: { dark: false },
    visible: true,
    options: { get: () => Promise.resolve({}) },
    read: (kind) => Promise.resolve(
      kind === "providers:list"
        ? { providers: [{ id: "ima", enabled: true }] }
        : { balance: "279 算力", windows: [{ name: "签到日历", display: "已签 3 天 · 今日已领" }] },
    ),
    service: () => Promise.resolve("http://127.0.0.1:1/q?token=secret"),
  }
  const { doc, rejections } = await runPage({ magpie })
  assert.equal(rejections.length, 0)
  assert.equal(doc.nodes.get("provider").textContent, "已启用")
  assert.equal(doc.nodes.get("usage").textContent, "279 算力")
  assert.equal(doc.nodes.get("checkin").textContent, "已签 3 天 · 今日已领")
  assert.ok(!JSON.stringify([...doc.nodes.values()].map((n) => n.textContent)).includes("secret"), "服务地址里的 token 不该出现")
})