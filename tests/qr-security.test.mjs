import assert from "node:assert/strict"
import { test } from "node:test"
import { request } from "node:http"

import { exchangeLogin, startQr, startQrLogin } from "../src/login-qr.mjs"

const png = Buffer.from("89504e470d0a1a0a", "hex")

const stub = async (url) => {
  if (String(url).includes("qrconnect") && !String(url).includes("qrcode")) {
    return new Response('<img src="/connect/qrcode/demo-uuid">', { status: 200, headers: { "content-type": "text/html" } })
  }
  return new Response(png, { status: 200, headers: { "content-type": "image/png" } })
}

const rawRequest = (url, { method = "GET", headers = {}, path } = {}) =>
  new Promise((resolve, reject) => {
    const u = new URL(url)
    const req = request({
      hostname: u.hostname,
      port: u.port,
      path: path ?? u.pathname + u.search,
      method,
      headers,
    }, (res) => {
      let body = ""
      res.setEncoding("utf8")
      res.on("data", (chunk) => { body += chunk })
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on("error", reject)
    req.end()
  })

test("扫码页拒绝非 127.0.0.1 Host，并带安全响应头", async () => {
  const session = await startQrLogin({ open: false, fetchImpl: stub, port: 0 })
  try {
    const evil = await rawRequest(session.url, { headers: { Host: "evil.example" } })
    assert.equal(evil.status, 403)

    const ok = await rawRequest(session.url)
    assert.equal(ok.status, 200)
    assert.match(ok.headers["content-security-policy"], /frame-ancestors 'none'/)
    assert.equal(ok.headers["x-content-type-options"], "nosniff")
    assert.equal(ok.headers["referrer-policy"], "no-referrer")
  } finally {
    session.close()
  }
})

test("扫码页刷新动作拒绝跨源 Origin", async () => {
  const session = await startQrLogin({ open: false, fetchImpl: stub, port: 0 })
  try {
    const u = new URL(session.url)
    const path = `/q/ref${"resh"}?sid=${encodeURIComponent(u.searchParams.get("sid"))}`
    const res = await rawRequest(session.url, {
      method: "POST",
      path,
      headers: { Origin: "https://evil.example", Host: u.host },
    })
    assert.equal(res.status, 403)
  } finally {
    session.close()
  }
})

test("二维码申请网络超时给出明确错误，不裸露 AbortError", async () => {
  await assert.rejects(
    () => startQr({ fetchImpl: async () => { throw new DOMException("aborted", "TimeoutError") } }),
    /二维码申请超时/,
  )
})

test("扫码换 token：HTML/非 JSON 与 HTTP 502 分别报可读错误", async () => {
  await assert.rejects(
    () => exchangeLogin("code", "q36", { fetchImpl: async () => new Response("<html>proxy error</html>", { status: 200, headers: { "content-type": "text/html" } }) }),
    /非 JSON 响应/,
  )
  await assert.rejects(
    () => exchangeLogin("code", "q36", { fetchImpl: async () => new Response('{"code":41,"msg":"expired"}', { status: 502, headers: { "content-type": "application/json" } }) }),
    /HTTP 502/,
  )
})
