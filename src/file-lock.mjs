// src/file-lock.mjs —— 本机跨进程续期锁
//
// 宿主 auth.lock 缺失（或在旧宿主上是从不调用 fn 的 stub）时的兜底：同一个
// 一次性 refresh_token 只允许一个进程消费。
//
// 三条纪律，都是被实测打出来的：
//   ① 持锁期间心跳刷新 mtime。「陈旧」必须衡量「心跳停了多久」，而不是「这次
//      续期总共花了多久」—— 否则临界区超过 staleMs（宿主 auth.set 慢、休眠恢复、
//      AV 扫描）就会被别的进程抢走活锁，两个进程同时花同一张旧票。
//   ② 持有者进程已经死了就速速接手（等 1 秒避开刚写入的竞争），不要让所有续期
//      在 timeoutMs 里空等到 staleMs 才恢复。
//   ③ 每个账号一把锁：A 账号的慢续期不该把 B 账号挡在门外。
import { createHash, randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const lockBase = () =>
  process.env.MAGPIE_IMA_LOCK_FILE ||
  join(homedir(), ".cache", "magpie", "ima", "refresh.lock")

const lockPathFor = (key) => {
  const base = lockBase()
  if (!key) return base
  const tag = createHash("sha256").update(String(key)).digest("hex").slice(0, 16)
  return `${base}.${tag}`
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** pid 还活着吗（Windows/Linux/macOS 都支持 kill(pid, 0)）。 */
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e?.code === "EPERM"
  }
}

const readHeld = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

/**
 * @param {() => Promise<any>} fn 临界区
 * @param {{key?: string, timeoutMs?: number, staleMs?: number}} [opts]
 *   key      账号键：给了就按账号分锁（推荐）
 *   staleMs  多久没有心跳算「陈旧」，默认 10s（< timeoutMs，否则永远等不到接手）
 */
export async function withRefreshLock(fn, { key, timeoutMs = 30_000, staleMs = 10_000 } = {}) {
  const file = lockPathFor(key)
  mkdirSync(join(file, ".."), { recursive: true })
  const nonce = randomBytes(12).toString("hex")
  const start = Date.now()
  let acquired = false
  let held = null

  while (!acquired) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now(), nonce }), {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      })
      acquired = true
      break
    } catch (e) {
      if (e?.code !== "EEXIST") throw e
    }

    held = readHeld(file)
    let age = 0
    try {
      age = Date.now() - statSync(file).mtimeMs
    } catch {
      age = 0
    }
    const holderAlive = held ? alive(Number(held.pid)) : true
    // 死进程：1 秒后直接接手。活进程：只有心跳真的停了（staleMs）且超过 4 倍窗口
    // 才抢，避免把「慢但活着」的持有者踢出去。
    const dead = !!held && !holderAlive && age > 1_000
    const starving = age > staleMs * 4 && !holderAlive
    if (dead || starving) {
      try {
        const stale = `${file}.stale.${process.pid}.${randomBytes(4).toString("hex")}`
        renameSync(file, stale)
        try { unlinkSync(stale) } catch {}
      } catch {}
      continue
    }
    if (Date.now() - start > timeoutMs) {
      throw Object.assign(
        new Error(`ima 续期锁等待超时（持有者 pid=${held?.pid ?? "?"}，已等 ${Math.round((Date.now() - start) / 1000)}s）`),
        { retryable: true, network: false },
      )
    }
    await sleep(50 + Math.floor(Math.random() * 100))
  }

  // 心跳：持锁期间持续刷新 mtime，让 staleMs 只衡量「心跳停了多久」。
  const beat = setInterval(() => {
    try {
      const cur = readHeld(file)
      if (cur?.nonce !== nonce) return
      const now = new Date()
      utimesSync(file, now, now)
    } catch {}
  }, Math.max(500, Math.floor(staleMs / 3)))
  beat.unref?.()

  try {
    return await fn()
  } finally {
    clearInterval(beat)
    try {
      const cur = readHeld(file)
      if (cur?.nonce === nonce) unlinkSync(file)
    } catch {}
  }
}

export const _lock = { alive, lockPathFor }
