// src/login-qr.mjs —— 微信扫码登录
//
// 三步，全部是公开的网页流程：
//   ① GET  open.weixin.qq.com/connect/qrconnect?appid=…&scope=snsapi_login
//          → HTML 里能抠出 uuid
//   ② GET  open.weixin.qq.com/connect/qrcode/<uuid>           二维码图片
//      GET  long.open.weixin.qq.com/connect/l/qrconnect?uuid=  wx_errcode 408 等待 /
//                                                              404 已扫 / 405 成功 / 403 取消 / 402 过期
//   ③ POST ima.qq.com/cgi-bin/auth_login/login { client_info, account_type: 2, code }
//          → { token, refresh_token, user_id, token_valid_time }
//
// 拿到 token 后自己拼 x-ima-cookie：ima 的令牌是 HttpOnly，浏览器里读不到，
// 而服务端校验的是这个头里的字段。
//
// 页面由插件进程内的 HTTP 服务托管，扫完自动关掉，不在服务器上留任何凭据。

import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { spawn } from "node:child_process"
import { BROWSER_UA, CLIENT_TYPE_WEB, HOST, QR_PORT, WEB_VERSION } from "./constants.mjs"
import { accountFromCookie } from "./account.mjs"

const WX_APPID = "wx0d63f5de059f1d52"
const WX_REDIRECT = "https://ima.qq.com/wikis"
const timed = (ms) => AbortSignal.timeout(ms)
const QR_TTL_MS = 5 * 60_000

/** 32 位十六进制的设备号（qimei36 形态）。 */
export function makeQimei() {
  let s = ""
  for (let i = 0; i < 32; i++) s += "0123456789abcdef"[Math.floor(Math.random() * 16)]
  return s
}

/** ① 申请二维码。返回 { uuid, qr(data URI), qimei } */
export async function startQr({ host = HOST, fetchImpl } = {}) {
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : fetch
  const state = randomUUID()
  const u = new URL("https://open.weixin.qq.com/connect/qrconnect")
  u.search = new URLSearchParams({
    appid: WX_APPID,
    redirect_uri: WX_REDIRECT,
    response_type: "code",
    scope: "snsapi_login",
    state,
  }).toString()

  let res
  try {
    res = await doFetch(u, {
      headers: { "User-Agent": BROWSER_UA, Referer: host + "/", Accept: "*/*" },
      signal: timed(15_000),
    })
  } catch (e) {
    throw new Error(/timeout|abort/i.test(String(e?.name ?? e?.message ?? e)) ? "微信二维码申请超时，请检查代理后重试" : "微信二维码申请网络失败，请检查代理后重试")
  }
  if (!res.ok) throw new Error(`微信二维码申请失败（HTTP ${res.status}）`)
  const html = await res.text()
  const uuid = /(?:uuid=|connect\/qrcode\/)([A-Za-z0-9_-]+)/.exec(html)?.[1]
  if (!uuid) throw new Error("微信没有返回可用二维码，请重试")

  let img
  try {
    img = await doFetch(`https://open.weixin.qq.com/connect/qrcode/${uuid}`, {
      headers: { "User-Agent": BROWSER_UA, Referer: host + "/", Accept: "*/*" },
      signal: timed(15_000),
    })
  } catch (e) {
    throw new Error(/timeout|abort/i.test(String(e?.name ?? e?.message ?? e)) ? "二维码图片加载超时" : "二维码图片加载网络失败")
  }
  const ct = img.headers.get("content-type") || ""
  if (!img.ok || !ct.startsWith("image/")) throw new Error("二维码图片加载失败")
  const qr = `data:${ct};base64,${Buffer.from(await img.arrayBuffer()).toString("base64")}`
  return { uuid, qr, qimei: makeQimei(), expiresAt: Date.now() + QR_TTL_MS }
}

/**
 * ② 轮询扫码状态。长连接一次最多挂 25 秒。
 * @returns {{status:"waiting"|"scanned"|"success"|"cancelled"|"expired", code?:string}}
 */
export async function pollQr(uuid, { host = HOST, fetchImpl } = {}) {
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : fetch
  const url = `https://long.open.weixin.qq.com/connect/l/qrconnect?uuid=${uuid}&_=${Date.now()}`
  let body = ""
  try {
    const res = await doFetch(url, {
      headers: { "User-Agent": BROWSER_UA, Referer: host + "/", Accept: "text/plain" },
      signal: timed(35_000),
    })
    body = await res.text()
  } catch {
    return { status: "waiting" } // 没人扫就是超时，正常
  }
  const errcode = Number(/wx_errcode=(\d+)/.exec(body)?.[1] ?? 0)
  const code = /wx_code='([^']*)'/.exec(body)?.[1] ?? ""
  if (errcode === 405 && code) return { status: "success", code }
  if (errcode === 404) return { status: "scanned" }
  if (errcode === 403) return { status: "cancelled" }
  if (errcode === 402) return { status: "expired" }
  return { status: "waiting" }
}

/** ③ 用微信 code 换 ima 的 token，并拼出 x-ima-cookie。 */
export async function exchangeLogin(code, qimei, { host = HOST, fetchImpl } = {}) {
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : fetch
  const body = {
    client_info: { platform: "H5", qimei36: qimei, client_type: Number(CLIENT_TYPE_WEB), web_version: WEB_VERSION },
    account_type: 2, // LoginCodeTypeWxOauth
    code,
    auth_appid: WX_APPID,
  }
  let res
  try {
    res = await doFetch(`${host}/cgi-bin/auth_login/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json, text/plain, */*",
        "User-Agent": BROWSER_UA,
        Origin: host,
        Referer: host + "/",
        from_browser_ima: "1",
      },
      body: JSON.stringify(body),
      signal: timed(30_000),
    })
  } catch (e) {
    throw new Error(/timeout|abort/i.test(String(e?.name ?? e?.message ?? e)) ? "ima 扫码登录超时，请重试" : "ima 扫码登录网络失败，请检查代理后重试")
  }
  const text = await res.text()
  let j = {}
  try {
    j = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`ima 扫码登录返回了非 JSON 响应（HTTP ${res.status}）`)
  }
  if (!res.ok) throw new Error(`ima 扫码登录失败（HTTP ${res.status}${j?.msg ? `：${j.msg}` : ""}）`)
  if (Number(j?.code) !== 0) {
    throw new Error(`ima 不接受这次扫码登录：code=${j?.code ?? "?"} ${j?.msg ?? ""}`.trim())
  }
  const d = j.data ?? j
  const token = String(d.token ?? "")
  const refresh = String(d.refresh_token ?? d.refreshToken ?? "")
  const uid = String(d.user_id ?? d.userId ?? "")
  if (!token || !uid) throw new Error("ima 的登录响应里没有 token/user_id")

  const tokenType = Number(d.token_type ?? d.tokenType ?? 14)
  const ttl = Number(d.token_valid_time ?? 0)
  const expires = ttl > 1e12 ? ttl : ttl > 1e9 ? ttl * 1000 : ttl > 0 ? Date.now() + ttl * 1000 : Date.now() + 7200_000

  const cookie = [
    "PLATFORM=H5",
    `CLIENT-TYPE=${CLIENT_TYPE_WEB}`,
    `WEB-VERSION=${WEB_VERSION}`,
    `IMA-GUID=guid-${qimei}`,
    `IMA-Q36=${qimei}`,
    `IMA-IUA=${BROWSER_UA}`,
    `IMA-UID=${uid}`,
    `IMA-TOKEN=${token}`,
    `IMA-REFRESH-TOKEN=${refresh}`,
    "UID-TYPE=2",
    `TOKEN-TYPE=${tokenType}`,
  ].join("; ")

  const account = accountFromCookie(cookie, { source: "qr" })
  if (!account) throw new Error("扫码成功但拼不出登录态")
  return { ...account, expires, tokenType: String(tokenType) }
}

// ─────────────────────────────────────────────────────────────────────────────
// 二维码页面
// ─────────────────────────────────────────────────────────────────────────────

const PAGE = (sid) => `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ima 扫码登录</title>
<style>
 :root{color-scheme:dark}
 body{font:15px/1.6 system-ui,"Segoe UI",sans-serif;margin:0;padding:32px;background:#0d1117;color:#e6e8ee;display:flex;justify-content:center}
 .card{max-width:430px;text-align:center}
 h1{font-size:19px;margin:0 0 6px;font-weight:600}
 p{color:#8b949e;margin:6px 0 18px;font-size:13px}
 img{width:264px;height:264px;background:#fff;border-radius:14px;padding:10px}
 .s{margin-top:16px;font-size:14px;min-height:22px}
 .ok{color:#3fb950}.bad{color:#f85149}.warn{color:#d29922}
 button{margin-top:14px;background:#238636;color:#fff;border:0;border-radius:8px;padding:9px 18px;font-size:14px;cursor:pointer;display:none}
 code{background:#161b22;padding:2px 6px;border-radius:4px;color:#79c0ff}
</style>
<div class="card">
  <h1>用微信扫码登录 ima</h1>
  <p>扫完在手机上点「确认登录」，本页会自动完成</p>
  <img id="qr" alt="二维码">
  <div class="s" id="s">正在获取二维码…</div>
  <button id="re">换一张</button>
  <p style="margin-top:20px;font-size:12px">二维码只在本机显示，登录成功后页面自动关闭</p>
</div>
<script>
let sid=${JSON.stringify(sid)},done=false
const S=document.getElementById('s'),Q=document.getElementById('qr'),R=document.getElementById('re')
const show=(t,c)=>{S.textContent=t;S.className='s '+(c||'')}
async function load(){
  show('正在获取二维码…')
  const r=await fetch('/q/qr?sid='+encodeURIComponent(sid)).then(x=>x.json()).catch(()=>({}))
  if(r.qr){Q.src=r.qr;show('请用微信扫码','warn');tick()}
  else{show(r.error||'二维码获取失败','bad');R.style.display='inline-block'}
}
function tick(){
  if(done)return
  fetch('/q/poll?sid='+encodeURIComponent(sid)).then(x=>x.json()).then(r=>{
    if(r.status==='success'){done=true;show('✅ 登录成功，可以关掉这个页面了','ok');setTimeout(()=>window.close(),1500);return}
    if(r.status==='dead'){done=true;show('这个二维码已失效，回 magpie 重新点一次「扫码登录」','bad');R.style.display='inline-block';return}
    if(r.status==='scanned')show('已扫码，请在手机上确认','warn')
    else if(r.status==='expired'){show('二维码已过期，正在换一张…','warn');fetch('/q/refresh?sid='+encodeURIComponent(sid),{method:'POST'})
      .then(()=>{done=false;load()}).catch(()=>{show('二维码已过期','bad');R.style.display='inline-block'});return}
    else if(r.status==='cancelled'){show('手机上取消了登录','bad');R.style.display='inline-block';return}
    else if(r.status==='error'){show(r.error||'登录失败','bad');R.style.display='inline-block';return}
    setTimeout(tick,1200)
  }).catch(()=>setTimeout(tick,2500))
}
R.onclick=()=>{R.style.display='none';done=false;fetch('/q/refresh?sid='+encodeURIComponent(sid),{method:'POST'}).then(()=>load()).catch(()=>show('换码失败','bad'))}
load()
</script>`

const DEAD = `<!doctype html><meta charset="utf-8"><title>ima 扫码登录</title>
<body style="font:15px/1.7 system-ui,sans-serif;background:#0d1117;color:#e6e8ee;padding:40px;text-align:center">
<h1 style="font-size:18px;color:#d29922">这个二维码已经失效</h1>
<p style="color:#8b949e">它属于上一次登录尝试。回 magpie → ima → 登录，重新点一次「微信扫码登录」。</p>
</body>`

/** 用系统默认浏览器打开一个地址。 */
export function openBrowser(url) {
  try {
    const comspec = process.env.ComSpec || `${process.env.SystemRoot || "C:\\Windows"}\\System32\\cmd.exe`
    const cmd =
      process.platform === "win32"
        ? [comspec, ["/c", "start", "", url]]
        : process.platform === "darwin"
          ? ["open", [url]]
          : ["xdg-open", [url]]
    const child = spawn(cmd[0], cmd[1], { detached: true, stdio: "ignore", windowsHide: true })
    // spawn 找不到可执行文件时不同步抛错，而是在下一 tick 发 'error' 事件；
    // 没有监听器就是 Unhandled 'error'，直接把宿主进程带走。
    child.on("error", () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

/**
 * 起一个扫码登录会话：页面地址 + 等结果。
 *
 * @returns {Promise<{url:string, sid:string, wait:()=>Promise<object>, close:()=>void}>}
 */
export async function startQrLogin({ port = QR_PORT, timeoutMs = QR_TTL_MS + 60_000, open = true, fetchImpl } = {}) {
  const sessions = new Map()
  const sid = randomUUID()

  // 二维码要外网拿，但 authorize() 必须立刻返回（宿主会卡在登录 UI 上）。
  // 所以先起本地页，二维码在后台拿；页面 /q/qr 自己等这一份。
  const state = { qr: "", expiresAt: 0, phase: "waiting", result: null, error: null, phaseAt: Date.now() }
  sessions.set(sid, state)

  const fetchQr = async (s) => {
    try {
      Object.assign(s, await startQr({ fetchImpl }), { phase: "waiting", result: null, error: null, phaseAt: Date.now() })
    } catch (e) {
      s.error = `二维码拿不到：${e?.message ?? e}`
      s.phase = "error"
    }
  }
  let ready = fetchQr(state)

  const server = createServer((req, res) => {
    // 监听器里任何一个未捕获异常都会终止整个 magpie 宿主（所有 provider 一起断），
    // 所以这里必须自己兜住：畸形请求目标、上游异常、写回失败都不许冒出去。
    handle(req, res).catch(() => {
      try {
        if (!res.headersSent) res.writeHead(400, { "content-type": "text/plain; charset=utf-8" })
        res.end("bad request")
      } catch {}
    })
  })
  const handle = async (req, res) => {
    let u
    try {
      // absolute-form 请求目标（`GET http://[::1 HTTP/1.1`）会让 new URL 抛错。
      u = new URL(String(req.url ?? "/"), "http://127.0.0.1")
    } catch {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" })
      return res.end("bad request")
    }
    const host = String(req.headers.host ?? "").toLowerCase()
    const s = sessions.get(u.searchParams.get("sid") || "")
    res.setHeader("cache-control", "no-store")
    res.setHeader("referrer-policy", "no-referrer")
    res.setHeader("x-content-type-options", "nosniff")
    res.setHeader("x-frame-options", "DENY")
    res.setHeader(
      "content-security-policy",
      "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    )
    // 只接受本机回环 Host，阻断 DNS rebinding 把本地登录页映射到外部域名。
    if (!/^127\.0\.0\.1(?::\d+)?$/.test(host)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" })
      return res.end("forbidden")
    }
    const json = (obj) => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
      res.end(JSON.stringify(obj))
    }
    if (u.pathname === "/" || u.pathname === "/q") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      return res.end(s ? PAGE(sid) : DEAD)
    }
    if (u.pathname === "/q/qr") {
      if (s && !s.qr) await ready
      return json(s ? { qr: s.qr, expiresAt: s.expiresAt, error: s.phase === "error" ? s.error : undefined } : { dead: true })
    }
    if (u.pathname === "/q/poll") {
      if (!s) return json({ status: "dead" })
      if (s.result) return json({ status: "success" })
      if (s.error) return json({ status: "error", error: s.error })
      if (s.phase === "expired") return json({ status: "expired" })
      if (s.phase === "cancelled") return json({ status: "cancelled" })
      return json({ status: s.phase })
    }
    if (u.pathname === "/q/refresh" && req.method === "POST") {
      if (!s) return json({ ok: false, error: "会话已失效" })
      const origin = String(req.headers.origin ?? "")
      if (origin && origin !== `http://${host}`) {
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8" })
        return res.end("forbidden")
      }
      try {
        ready = fetchQr(s)
        await ready
        if (s.phase === "error") return json({ ok: false, error: s.error })
        return json({ ok: true })
      } catch (e) {
        return json({ ok: false, error: String(e?.message ?? e) })
      }
    }
    res.writeHead(404)
    res.end()
  }

  let actualPort = 0
  for (const p of [port, 0]) {
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject)
        server.listen(p, "127.0.0.1", resolve)
      })
      actualPort = server.address().port
      break
    } catch {
      /* 换下一个端口 */
    }
  }
  if (!actualPort) throw new Error("扫码页面起不来（端口都被占用）")
  server.unref?.()

  const url = `http://127.0.0.1:${actualPort}/q?sid=${sid}`
  if (open) openBrowser(url)

  // 唯一的推进循环：页面只读状态，不并发轮询。
  // 循环是常驻状态机：过期/失败只改 phase，不 return；否则「换一张」后
  // 新二维码再也没人轮询。每轮退避，避免上游秒回 402/网络失败时打成请求洪水。
  let stopped = false
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  // 宿主不一定会调 close()（登录 UI 被替换、authorize 被连点）：状态机自己也要有
  // 绝对期限，否则 loop 的定时器一直 ref 着，进程永远不退、端口一直占着。
  const deadline = Date.now() + timeoutMs + 30_000
  const loop = (async () => {
    while (!stopped) {
      if (Date.now() > deadline) {
        try { close() } catch {}
        return
      }
      const s = sessions.get(sid)
      if (!s || s.result) return
      if (s.phase === "cancelled") return
      if (s.phase === "error" || s.phase === "expired") {
        await sleep(500)
        continue
      }
      if (!s.uuid) {
        // 二维码还没到：等后台那一份，别空转轮询
        await ready
        if (s.phase === "error") continue
        await sleep(500)
        continue
      }
      if (Date.now() - s.phaseAt > QR_TTL_MS) {
        s.phase = "expired"
        await sleep(500)
        continue
      }
      let r
      try {
        r = await pollQr(s.uuid, { fetchImpl })
      } catch (e) {
        s.phase = "waiting"
        await sleep(800)
        continue
      }
      if (r.status === "success") {
        try {
          s.phase = "exchanging"
          s.result = await exchangeLogin(r.code, s.qimei, { fetchImpl })
        } catch (e) {
          s.error = String(e?.message ?? e)
          s.phase = "error"
          await sleep(500)
          continue
        }
        return
      }
      if (r.status === "scanned") s.phase = "scanned"
      else if (r.status === "expired") s.phase = "expired"
      else if (r.status === "cancelled") s.phase = "cancelled"
      else s.phase = s.phase === "scanned" ? "scanned" : "waiting"
      await sleep(800)
    }
  })()

  const close = () => {
    stopped = true
    try {
      server.close()
    } catch {}
    // keep-alive 连接会把事件循环钉住，主动断掉。
    try { server.closeAllConnections?.() } catch {}
    sessions.delete(sid)
  }

  const wait = async () => {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      const s = sessions.get(sid)
      if (!s) return { ok: false, error: "扫码会话已结束，请重新点登录" }
      if (s.result) return { ok: true, account: s.result }
      if (s.phase === "cancelled") return { ok: false, error: "手机上取消了登录" }
      // error / expired 不提前结束：页面可以「换一张」继续同一会话；
      // 宿主 callback 若在这里就返回失败，finally 会 close 掉会话，换码变成死路。
      await new Promise((r) => setTimeout(r, 700))
    }
    // 超时即自清理：不留端口、不留持有 token 的会话状态。
    close()
    return { ok: false, error: "扫码超时，请重新点登录" }
  }

  return { url, sid, wait, close, _loop: loop }
}

export const _qr = { WX_APPID, WX_REDIRECT, PAGE, DEAD }
