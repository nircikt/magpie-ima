// tests/mock-ima.mjs —— 本地假 ima，按真实信封回话
//
// 只实现插件会打的端点，形状照实测抄：HTTP 200 + {code,msg}，session_id 在顶层，
// 余额数字在顶层，活动按天一行。测试想改行为就改 state。

import { createServer } from "node:http"

const json = (res, obj, status = 200) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(obj))
}

const readBody = (req) =>
  new Promise((resolve) => {
    let raw = ""
    req.on("data", (c) => (raw += c))
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        resolve({})
      }
    })
  })

export const FREE_ROWS = [
  { model_type: 3, model_id: "official_3", model_name: "DeepSeek-V4.1-Flash", sub_model_infos: { "0": { model_type: 1, model_id: "official_1" } } },
  { model_type: 0, model_id: "official_0", model_name: "Hy3" },
  { model_type: 3000, model_id: "official_3000", model_name: "GLM-5.3-Flash" },
]

export const COPILOT_ROWS = [
  { model_type: 2001, model_id: "official_paid_hy3", model_name: "Hy3", model_token_copywriting: "×0.2" },
  { model_type: 2002, model_id: "official_paid_ds", model_name: "DeepSeek-V4.1-Flash", model_token_copywriting: "×0.4 峰时" },
  { model_type: 2003, model_id: "official_paid_kimi", model_name: "Kimi-K3", model_token_copywriting: "×4.5 闲时" },
]

export async function startMock(overrides = {}) {
  const state = {
    freeRows: FREE_ROWS,
    copilotRows: COPILOT_ROWS,
    checkin: "ok", // ok | refused | already | already1002 | missing
    balance: { balance: "279", display_amount: "279.4", display_activity_amount: "279.4", display_paid_amount: "0", real_balance: "0" },
    grants: [],
    activityRows: [],
    rewardSlots: [],
    availableActivities: [],
    qaEvents: [
      ["MESSAGE", { Text: "你好" }],
      ["THINKING", { Message: "想一想", Status: 1 }],
      ["MESSAGE", { Text: "，世界" }],
      ["COMPLETED", { Code: 0 }],
    ],
    tokenLive: true,
    refreshAuth: "ok", // ok | reject：refresh 端点会不会回业务码 41
    refreshCount: 0,
    checkinCalls: 0,
    checkinDelayMs: 0,
    initCalls: 0,
    calls: [],
    ...overrides,
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1")
    const path = url.pathname.replace(/^\/cgi-bin\//, "/cgi-bin/")
    const cookie = String(req.headers["x-ima-cookie"] ?? "")
    const token = /IMA-TOKEN=([^;]*)/.exec(cookie)?.[1] ?? ""
    const body = await readBody(req)
    state.calls.push({ path: url.pathname, body, cookie, ua: req.headers["user-agent"] })

    // 统一鉴权：没有 token 或 token 过期就 41，与真实服务端一致
    const needsAuth = !url.pathname.endsWith("/auth_login/login") && url.pathname !== "/auth_login/refresh"
    if (needsAuth && (!token || !state.tokenLive || token === "bad")) {
      // 问答流在真机上也是 200 + 业务码；这里给 401 是为了让插件走到「续期/报 expired」的分支
      if (url.pathname.endsWith("/assistant/qa")) return json(res, { error: { message: "ima 登录过期" } }, 401)
      return json(res, { code: 41, msg: "登录失败，请重新登录" })
    }

    switch (url.pathname) {
      case "/cgi-bin/model_manage/get_models":
        return json(res, { code: 0, models: body?.scene === 1 ? state.copilotRows : state.freeRows })

      case "/cgi-bin/session_logic/init_session":
        state.initCalls += 1
        return json(res, { code: 0, session_id: "sess-1" })

      case "/cgi-bin/token_manager/get_balance":
        return json(res, { code: 0, ...state.balance })

      case "/cgi-bin/token_manager/get_history":
        return json(res, { code: 0, records: state.grants })

      case "/cgi-bin/daily_login_activity/get_activity_info":
        return json(res, { code: 0, data: { activities: state.activityRows } })

      case "/cgi-bin/activity_tab/query_res_slots":
        return json(res, { code: 0, slot_data: state.rewardSlots })

      case "/cgi-bin/activity_tab/get_available_activities":
        return json(res, { code: 0, activities: state.availableActivities })

      case "/cgi-bin/daily_login_activity/check_in": {
        state.checkinCalls += 1
        if (state.checkinDelayMs > 0) await new Promise((r) => setTimeout(r, state.checkinDelayMs))
        if (state.checkin === "refused") {
          res.writeHead(403, { "content-type": "text/plain" })
          return res.end("forbidden")
        }
        if (state.checkin === "missing") {
          res.writeHead(404)
          return res.end()
        }
        if (state.checkin === "already") return json(res, { code: 0, msg: "今日已签到" })
        if (state.checkin === "already1002") return json(res, { code: 1002, msg: "today already checked in" })
        return json(res, { code: 0, reward: 50, msg: "签到成功" })
      }

      case "/cgi-bin/assistant/qa": {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
        const enc = (s) => res.write(Buffer.from(s, "utf8"))
        const events = typeof state.qaEvents === "function" ? state.qaEvents(state.calls.length, body) : state.qaEvents
        for (const [name, data] of events) {
          enc(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
        }
        return res.end()
      }

      case "/auth_login/refresh": {
        state.refreshCount += 1
        // refreshAuth: "ok"（默认）| "reject"（服务端明说这个 refresh_token 不行，业务码 41）
        if (state.refreshAuth === "reject") return json(res, { code: 41, msg: "refresh_token 失效，请重新登录" })
        // 按旧 token 区分：并发续期时只该有一个真的换到新票
        const newToken = `tok-${state.refreshCount}`
        return json(res, { code: 0, token: newToken, refresh_token: `ref-${state.refreshCount}`, token_valid_time: 7200 })
      }

      case "/cgi-bin/auth_login/login":
        return json(res, { code: 0, data: { token: "qr-token", refresh_token: "qr-refresh", user_id: "u-qr", token_type: 14 } })

      default:
        res.writeHead(404)
        return res.end()
    }
  })

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}
