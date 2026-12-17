import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { randomBytes } from "node:crypto"

const lockFile = () =>
  process.env.MAGPIE_IMA_LOCK_FILE ||
  join(homedir(), ".cache", "magpie", "ima", "refresh.lock")

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 本机跨进程续期锁。宿主 auth.lock 缺失或在旧宿主上是 stub 时的兜底，
 * 避免两个进程同时消费同一个一次性 refresh token。
 */
export async function withRefreshLock(fn, { timeoutMs = 15_000, staleMs = 60_000 } = {}) {
  const file = lockFile()
  mkdirSync(join(file, ".."), { recursive: true })
  const nonce = randomBytes(12).toString("hex")
  const start = Date.now()
  let acquired = false
  while (!acquired) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now(), nonce }), {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      })
      acquired = true
    } catch (e) {
      if (e?.code !== "EEXIST") throw e
      try {
        if (Date.now() - statSync(file).mtimeMs > staleMs) {
          // 原子搬走陈旧锁；两个竞争者只有一个能 rename 成功。
          const stale = `${file}.stale.${process.pid}.${randomBytes(4).toString("hex")}`
          renameSync(file, stale)
          try { unlinkSync(stale) } catch {}
        }
      } catch {}
      if (Date.now() - start > timeoutMs) {
        throw Object.assign(new Error("ima 续期锁等待超时"), { retryable: true, network: false })
      }
      await sleep(50 + Math.floor(Math.random() * 100))
    }
  }

  try {
    return await fn()
  } finally {
    try {
      const held = JSON.parse(readFileSync(file, "utf8"))
      if (held?.nonce === nonce) unlinkSync(file)
    } catch {}
  }
}
