// P1 回归：authorize() 必须立刻返回，不因外网/代理卡住（二维码在后台取）
import test from "node:test"
import assert from "node:assert/strict"

const { startQrLogin } = await import("../src/login-qr.mjs")

/** 只拦外网，本地 127.0.0.1 仍走真 fetch（否则连本地页也测不了）。 */
function stubExternal(handler) {
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input?.url ?? String(input)
    if (/^https?:\/\/127\.0\.0\.1[:/]/.test(url)) return real(input, init)
    return handler(url, init)
  }
  return () => { globalThis.fetch = real }
}

test("P1: startQrLogin 不等待外网——stub 慢 800ms 也要 <300ms 返回并给本地页", async () => {
  const restore = stubExternal(async () => {
    await new Promise((r) => setTimeout(r, 800))
    return new Response(JSON.stringify({ code: 0, data: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  })
  const t0 = Date.now()
  let qr
  try {
    qr = await startQrLogin({ open: false, port: 0 })
    const dt = Date.now() - t0
    assert.ok(dt < 300, `authorize 阶段应秒回，实际 ${dt}ms`)
    assert.match(qr.url, /^http:\/\/127\.0\.0\.1:\d+\/q\?sid=/)
    const page = await fetch(qr.url)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /<html|扫码|微信/i)
  } finally {
    try { qr?.close() } catch {}
    restore()
  }
})

test("P1: 二维码后台失败时，页面 /q/qr 给出可见错误而不是空白", async () => {
  const restore = stubExternal(async () => {
    throw new Error("connect ENETUNREACH（模拟代理死掉）")
  })
  let qr
  try {
    qr = await startQrLogin({ open: false, port: 0 })
    const r = await fetch(qr.url.replace("/q?", "/q/qr?"))
    const doc = await r.json()
    assert.ok(doc.error, "应带错误信息")
    assert.match(doc.error, /二维码拿不到/)
  } finally {
    try { qr?.close() } catch {}
    restore()
  }
})
