// tests/page.test.mjs —— P3 page 页面插件契约测试（直接 import 真实源码）
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..")
const read = (name) => readFile(join(root, name), "utf8")
const pageModule = await import("../page.mjs")

test("page.mjs 只导出 host part 形状：default = { id, server }", () => {
  assert.deepEqual(Object.keys(pageModule).sort(), ["default"])
  const plugin = pageModule.default
  assert.ok(plugin && typeof plugin === "object")
  assert.equal(plugin.id, "ima")
  assert.equal(typeof plugin.server, "function")
  assert.equal(plugin.server.constructor.name, "AsyncFunction")
  // 顶层零副作用：除 default 外不该挂 config/auth/provider 之类钩子
  for (const hook of ["config", "auth", "provider", "tool", "page"]) {
    assert.ok(!(hook in plugin), `page.mjs 不应导出 ${hook}`)
  }
})

test("ui.html 自包含：inline CSS/JS，唯一外引是宿主 bridge.js", async () => {
  const html = await read("ui.html")
  assert.match(html, /<!doctype html>/i)
  assert.match(html, /<style>[\s\S]+<\/style>/i)
  assert.match(html, /<script src="_magpie\/bridge\.js"><\/script>/i)
  assert.match(html, /<script>[\s\S]+<\/script>/i)
  assert.doesNotMatch(html, /(?:src|href)\s*=\s*["']https?:/i)
  assert.doesNotMatch(html, /https?:\/\//, "页面不应含任何网络地址")
})

test("页面脚本不读凭据、不输出 token/cookie", async () => {
  const html = await read("ui.html")
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1]).join("\n")
  for (const bad of ["document.cookie", "localStorage", "sessionStorage", "indexedDB", "fetch(", "XMLHttpRequest", "console.log"]) {
    assert.ok(!scripts.includes(bad), `页面脚本出现 ${bad}`)
  }
  const src = await read("page.mjs")
  for (const bad of ["console.log", "console.error", "writeFile", "appendFile"]) {
    assert.ok(!src.includes(bad), `page.mjs 出现 ${bad}`)
  }
})

test("bridge 方法名与读权限名严格匹配宿主契约", async () => {
  const html = await read("ui.html")
  for (const name of [
    "magpie.ready", "magpie.theme", "magpie.visible", "magpie.onVisibility",
    "magpie.options.get", "magpie.read", "magpie.service",
  ]) {
    assert.ok(html.includes(name), `缺 bridge 方法 ${name}`)
  }
  // permissions：主代理会在 package.json 的 magpie.permissions 里声明这两项
  for (const perm of ["providers:list", "usage:summary"]) {
    assert.ok(html.includes(perm), `缺读权限 ${perm}`)
  }
  assert.ok(!html.includes("magpie.ask("), "page 不触发 ask")
  assert.ok(!html.includes("magpie.options.set("), "page 不写配置")
})

test("错误话术统一为「读不到」，版本与 package.json 一致", async () => {
  const html = await read("ui.html")
  assert.match(html, /读不到/)
  const pkg = JSON.parse(await read("package.json"))
  assert.ok(html.includes("v" + pkg.version), "页面版本号须与 package.json 同步")
  assert.doesNotMatch(html, /没有额度|没有签到/, "不要把读不到写成没有")
})

test("host part server：await 监听、ACAO:*、per-start token、读不到兜底", async () => {
  let handle
  try {
    handle = await pageModule.default.server({}, { port: 0, token: "unit-token" })
    assert.ok(Number.isInteger(handle.port) && handle.port > 0, "server 必须真正监听后再返回")
    assert.equal(typeof handle.token, "string")
    assert.equal(typeof handle.close, "function")

    const base = "http://127.0.0.1:" + handle.port
    const health = await fetch(base + "/health")
    assert.equal(health.status, 200)
    assert.equal(health.headers.get("access-control-allow-origin"), "*")
    const h = await health.json()
    assert.equal(h.ok, true)
    assert.equal(h.id, "ima")
    assert.ok(!JSON.stringify(h).match(/token|cookie/i), "探活响应不含凭据字样")

    const denied = await fetch(base + "/api/summary")
    assert.equal(denied.status, 401, "摘要端点须校验 per-start token")

    const ok = await fetch(base + "/api/summary", { headers: { "X-Magpie-Token": handle.token } })
    assert.equal(ok.status, 200)
    const summary = await ok.json()
    assert.equal(summary.plugin, "ima")
    for (const secret of ["token", "cookie", "access", "key"]) {
      assert.ok(!(secret in summary), `摘要不应含 ${secret} 字段`)
    }

    const missing = await fetch(base + "/nope", { headers: { "X-Magpie-Token": handle.token } })
    assert.equal(missing.status, 404)
    assert.equal((await missing.json()).error, "读不到")
  } finally {
    if (handle) await handle.close()
  }
})
