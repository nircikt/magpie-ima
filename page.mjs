// page.mjs —— ima 页面插件的 host part
//
// 契约依据：contract.md §P8（页面 / agent 插件骨架）+ magpie.exe 内嵌 bridge 注释。
// page 插件由 package.json 的 magpie.page / magpie.permissions 声明（主代理统一加），
// 本文件只负责"宿主侧"那段：export default { id, server }。
//
// 铁律（与 index.mjs 的 provider 路线一致）：
//   - 顶层零副作用；import 本文件不监听、不读盘、不打印任何东西。
//   - server() 必须 await 到真正监听完成才返回。
//   - 端口单一真源：package.json 的 magpie.page.service.option 注入 options.port。
//   - 只读摘要：不弹登录、不触发 ask、不写凭据、响应里绝不出现 token/cookie。
//   - 读不到就说"读不到"，不编数字、不猜状态。

import { createServer } from "node:http"
import { randomUUID } from "node:crypto"

export default {
  id: "ima",

  /**
   * @param {object} input   宿主传入（含 directory / 账号目录等上下文，这里只读取、不写）
   * @param {object} options 宿主注入；options.port 来自 magpie.page.service.option
   */
  async server(input = {}, options = {}) {
    const portArg = Number(options?.port)
    const port = Number.isInteger(portArg) ? portArg : 3455
    const host = "127.0.0.1"

    // per-start token：宿主注入优先，否则本次启动生成一个。只在内存里，
    // 不落盘、不进日志、不回显给页面正文。
    const token = String(options?.token ?? input?.token ?? randomUUID()).slice(0, 200)
    const fetchImpl = typeof options?.fetch === "function" ? options.fetch : globalThis.fetch
    const startedAt = Date.now()

    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "X-Magpie-Token, Content-Type",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Cache-Control": "no-store",
    }

    const json = (res, status, body) => {
      res.writeHead(status, { ...cors, "Content-Type": "application/json; charset=utf-8" })
      res.end(JSON.stringify(body))
    }

    // 摘要纯函数：只从宿主网关已给的 JSON 里摘字段，缺字段一律 null（= 读不到）
    const summarize = (quotas, accounts) => {
      const pick = (v) => (v === undefined || v === null || v === "" ? null : v)
      const providers = Array.isArray(accounts) ? accounts : Array.isArray(accounts?.providers) ? accounts.providers : []
      const ima = providers.find((p) => p && (p.id === "ima" || p.provider === "ima"))
      return {
        plugin: "ima",
        provider: ima ? { enabled: pick(ima.enabled ?? ima.on), name: pick(ima.name) } : null,
        quotas: quotas && typeof quotas === "object" ? { plan: pick(quotas.plan), detail: pick(quotas.summary ?? quotas.balance) } : null,
        // 不返回任何 token / cookie / access 字段；只给状态布尔与展示文案
        note: "摘要只读；详细数值以宿主用量卡片为准。",
      }
    }

    const readGateway = async () => {
      try {
        const base = "http://127.0.0.1:3425/v1/magpie"
        const [qRes, aRes] = await Promise.all([
          fetchImpl(`${base}/quotas`, { headers: { Accept: "application/json" } }),
          fetchImpl(`${base}/accounts`, { headers: { Accept: "application/json" } }),
        ])
        const quotas = qRes?.ok ? await qRes.json() : null
        const accounts = aRes?.ok ? await aRes.json() : null
        return summarize(quotas, accounts)
      } catch {
        // 网关不在、形状不对、JSON 解不开：统一说读不到，不写"没有"
        return { plugin: "ima", error: "读不到", note: "宿主网关暂时读不到摘要。" }
      }
    }

    const http = createServer(async (req, res) => {
      if (req.method === "OPTIONS") {
        res.writeHead(204, cors)
        res.end()
        return
      }
      let pathname = "/"
      try {
        pathname = new URL(req.url || "/", `http://${host}`).pathname
      } catch {
        json(res, 400, { error: "读不到" })
        return
      }
      // 探活端点不带 token 也能读（只回布尔，不含任何凭据）
      if (pathname === "/health") {
        json(res, 200, { ok: true, id: "ima", at: startedAt })
        return
      }
      // 摘要端点按 per-start token 校验；token 不对就说读不到，不泄漏原因
      if (req.headers?.["x-magpie-token"] !== token) {
        json(res, 401, { error: "读不到" })
        return
      }
      if (pathname === "/api/summary") {
        json(res, 200, await readGateway())
        return
      }
      json(res, 404, { error: "读不到" })
    })

    await new Promise((resolve, reject) => {
      http.once("error", reject)
      http.listen(port, host, () => {
        http.off("error", reject)
        resolve()
      })
    })

    return {
      port: http.address()?.port ?? port,
      token,
      async close() {
        await new Promise((resolve) => http.close(resolve))
      },
    }
  },
}
