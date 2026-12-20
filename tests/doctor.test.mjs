// tests/doctor.test.mjs —— 体检脚本本身也要能跑通
//
// doctor 的 main() 在**进程内**直接跑（沙箱里子进程连不进父进程的监听端口，
// 普通机器上 node scripts/doctor.mjs 没有这个限制）。
// 这一步能挡住「hook 形状变了但 doctor 没跟上」这类只在用户机器上才发现的错。

import assert from "node:assert/strict"
import { test, after } from "node:test"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"

import { startMock } from "./mock-ima.mjs"

// USERPROFILE/HOME 必须在导入插件模块之前改：SEED_FILE 等路径取自 homedir()
const home = mkdtempSync(join(tmpdir(), "magpie-ima-doctor-"))
process.env.USERPROFILE = home
process.env.HOME = home
process.env.LOCALAPPDATA = join(home, "AppData", "Local")

const mock = await startMock()
process.env.MAGPIE_IMA_HOST = mock.url

// 进程内导入：所有 EP 都指向 mock
const { main } = await import("../scripts/doctor.mjs")
const { SEED_FILE, beijingMidnight } = await import("../src/account.mjs")
const todayTs = () => Math.max(beijingMidnight() + 1000, Date.now() - 60_000)

after(async () => {
  await mock.close()
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {}
})

function writeSeed(overrides = {}) {
  mkdirSync(dirname(SEED_FILE), { recursive: true })
  writeFileSync(
    SEED_FILE,
    JSON.stringify({
      access: "tok-doctor",
      refresh: "ref-doctor",
      expires: Date.now() + 3600_000,
      uid: "u-doctor",
      guid: "g-doctor",
      q36: "q-doctor",
      clientType: "256021",
      extensionVersion: "5.16.12",
      cookie: "PLATFORM=H5; CLIENT-TYPE=256021; WEB-VERSION=5.16.12; IMA-UID=u-doctor; IMA-TOKEN=tok-doctor; IMA-REFRESH-TOKEN=ref-doctor",
      ...overrides,
    }),
    "utf8",
  )
}

function clearSeed() {
  rmSync(SEED_FILE, { force: true })
}

const run = async ({ args = [], grants = [], activityRows = [], checkin = "ok" } = {}) => {
  mock.state.grants = grants
  mock.state.activityRows = activityRows
  mock.state.checkin = checkin
  let out = ""
  const code = await main({
    argv: args,
    write: (s) => {
      out += s
    },
  })
  return { code, out }
}

test("没有登录态时给出可执行的下一步，退出码 1", async () => {
  clearSeed()
  const { code, out } = await run()
  assert.equal(code, 1)
  assert.match(out, /没有可用登录态/)
  assert.match(out, /扫码登录/)
})

test("有登录态时把登录态、目录、算力、流水、usage 全读出来", async () => {
  writeSeed()
  const { code, out } = await run({
    grants: [{ title: "每日登录福利", amount: 50, ts: todayTs() }],
    activityRows: [{ date: new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10), status: 4, button: "已领取", reward: 50 }],
  })
  assert.equal(code, 0, `异常输出：` + out)
  assert.match(out, /登录态.*u-doctor/)
  assert.match(out, /免费目录.*3 条/)
  assert.match(out, /Copilot 目录.*3 条/)
  assert.match(out, /算力.*279/)
  assert.match(out, /每日福利 50 算力/)
  assert.match(out, /usage 钩子/)
  assert.match(out, /没有异常/)
})

test("--json 输出可解析，且步骤里各阶段都是 ok", async () => {
  const { code, out } = await run({ args: ["--json"] })
  assert.equal(code, 0, `--json 退出码异常，报告：\n${out}`)
  const report = JSON.parse(out)
  assert.equal(report.host, mock.url)
  const byName = new Map(report.steps.map((s) => [s.name.trim(), s]))
  assert.equal(byName.get("登录态").ok, true)
  assert.equal(byName.get("免费目录").ok, true)
  assert.equal(byName.get("算力").ok, true)
  assert.equal(byName.get("今日流水").ok, true)
  assert.equal(byName.get("usage 钩子").ok, true)
})

test("输出里不会出现完整 token", async () => {
  const { out } = await run()
  assert.ok(!out.includes("tok-doctor"), "access 要打码")
  assert.ok(!out.includes("ref-doctor"), "refresh 要打码")
})

test("登录态过期时相关步骤标为异常而不是挂死", async () => {
  writeSeed({ access: "bad" })
  const { code, out } = await run()
  assert.equal(code, 1)
  assert.match(out, /✗ 免费目录/)
  assert.match(out, /异常/)
})

test("--fix-checkin-state：有今日流水才备份并修成 done，清掉 until", async () => {
  writeSeed()
  const dir = join(home, ".config", "magpie")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "plugin-checkin.json")
  const stale = {
    "ima|ima": {
      day: new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10),
      outcome: "action_required",
      until: Date.now() + 86_400_000,
      actionRequired: true,
      refused: true,
      code: 403,
      msg: "旧版误判：只允许官方客户端领取",
      past: [],
    },
  }
  writeFileSync(file, JSON.stringify(stale), "utf8")
  const { code, out } = await run({
    args: ["--fix-checkin-state"],
    grants: [{ title: "每日登录福利", amount: 50, ts: todayTs() }],
  })
  assert.equal(code, 0, out)
  assert.match(out, /修复签到状态.*done/)
  const next = JSON.parse(readFileSync(file, "utf8"))["ima|ima"]
  assert.equal(next.outcome, "done")
  assert.equal(next.until, undefined)
  assert.equal(next.actionRequired, undefined)
  assert.equal(next.refused, undefined)
  assert.equal(next.code, undefined)
  assert.match(next.msg, /每日登录福利 \+50/)
  const backups = readdirSync(dir).filter((n) => n.startsWith("plugin-checkin.json.bak-"))
  assert.equal(backups.length, 1)
  assert.match(backups[0], /^plugin-checkin\.json\.bak-\d{14}-[0-9a-f]{8}$/)
  assert.match(out, /magpie 宿主可能仍持有旧的内存状态/)
  assert.match(out, /重新运行 doctor 复核/)
  assert.match(out, /重启 magpie 宿主/)
})

test("--fix-checkin-state：今日没有每日福利流水时不覆盖旧状态", async () => {
  writeSeed()
  const dir = join(home, ".config", "magpie")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "plugin-checkin.json")
  const stale = { "ima|ima": { day: "2026-12-19", outcome: "action_required", until: 123, msg: "keep" } }
  writeFileSync(file, JSON.stringify(stale), "utf8")
  const { code, out } = await run({ args: ["--fix-checkin-state"], grants: [] })
  assert.equal(code, 1)
  assert.match(out, /今日流水没有每日福利/)
  const next = JSON.parse(readFileSync(file, "utf8"))["ima|ima"]
  assert.equal(next.outcome, "action_required")
  assert.equal(next.until, 123)
})

test("--explain-checkin：打印判定链和宿主旧状态，不泄露 token", async () => {
  writeSeed({ iua: "iua-doctor" })
  const dir = join(home, ".config", "magpie")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "plugin-checkin.json")
  writeFileSync(file, JSON.stringify({ "ima|ima": { outcome: "action_required", code: 403, until: 999, msg: "old" } }), "utf8")
  const { code, out } = await run({
    args: ["--explain-checkin"],
    grants: [{ title: "每日登录福利", amount: 50, ts: todayTs() }],
    activityRows: [{ date: new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10), status: 4, button: "已领取", reward: 50 }],
  })
  assert.equal(code, 0, out)
  assert.match(out, /签到解释/)
  assert.match(out, /流水：今日已到账 \+50/)
  assert.match(out, /宿主持久化：action_required · code=403 · until=999/)
  assert.match(out, /指纹：cookie=有 · Q36=有 · IUA=有/)
  assert.ok(!out.includes("tok-doctor"))
  assert.ok(!out.includes("ref-doctor"))
  assert.ok(existsSync(file))
})

test("--fix-checkin-state：多个候选时按当前 uid 精确选 key，不动其他账号，备份名带随机后缀", async () => {
  writeSeed({ uid: "u-doctor" })
  const dir = join(home, ".config", "magpie")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "plugin-checkin.json")
  for (const n of readdirSync(dir).filter((n) => n.startsWith("plugin-checkin.json.bak-"))) rmSync(join(dir, n), { force: true })
  const stale = {
    "ima|someone-else": { day: "2026-12-19", outcome: "failed", until: 111, msg: "other" },
    "ima|u-doctor": { day: "2026-12-19", outcome: "action_required", until: 222, msg: "mine" },
  }
  writeFileSync(file, JSON.stringify(stale), "utf8")
  const { code, out } = await run({
    args: ["--fix-checkin-state"],
    grants: [{ title: "每日登录福利", amount: 50, ts: todayTs() }],
  })
  assert.equal(code, 0, out)
  const next = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(next["ima|u-doctor"].outcome, "done")
  assert.equal(next["ima|u-doctor"].until, undefined)
  assert.equal(next["ima|someone-else"].outcome, "failed")
  assert.equal(next["ima|someone-else"].until, 111)
  const backups = readdirSync(dir).filter((n) => n.startsWith("plugin-checkin.json.bak-"))
  assert.equal(backups.length, 1)
  assert.match(backups[0], /^plugin-checkin\.json\.bak-\d{14}-[0-9a-f]{8}$/)
})

test("--fix-checkin-state：多个候选且没有 uid 匹配时拒绝修改", async () => {
  writeSeed({ uid: "u-doctor" })
  const dir = join(home, ".config", "magpie")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "plugin-checkin.json")
  for (const n of readdirSync(dir).filter((n) => n.startsWith("plugin-checkin.json.bak-"))) rmSync(join(dir, n), { force: true })
  const raw = JSON.stringify({
    "ima|alice": { day: "2026-12-19", outcome: "action_required", until: 111, msg: "a" },
    "ima|bob": { day: "2026-12-19", outcome: "failed", until: 222, msg: "b" },
  })
  writeFileSync(file, raw, "utf8")
  const { code, out } = await run({
    args: ["--fix-checkin-state"],
    grants: [{ title: "每日登录福利", amount: 50, ts: todayTs() }],
  })
  assert.equal(code, 1)
  assert.match(out, /✗ 修复签到状态/)
  assert.match(out, /没有唯一匹配|拒绝修改/)
  assert.equal(readFileSync(file, "utf8"), raw, "拒绝时文件内容必须原样保留")
  assert.equal(readdirSync(dir).filter((n) => n.startsWith("plugin-checkin.json.bak-")).length, 0, "拒绝时不应生成备份")
})

const checkinCalls = () => mock.state.calls.filter((c) => c.path.endsWith("/daily_login_activity/check_in"))

test("--probe-checkin：默认不探测；显式标志只调一次 claimDaily，打印 claimed 且不写文件", async () => {
  writeSeed()
  const dir = join(home, ".config", "magpie")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "plugin-checkin.json")
  const before = existsSync(file) ? readFileSync(file, "utf8") : null
  const backupsBefore = readdirSync(dir).filter((n) => n.startsWith("plugin-checkin.json.bak-")).length

  mock.state.calls.length = 0
  const plain = await run()
  assert.ok(!plain.out.includes("签到探针"), "默认只读，不应出现签到探针")
  assert.equal(checkinCalls().length, 0, "默认只读不应打 check_in")

  mock.state.calls.length = 0
  const probed = await run({ args: ["--probe-checkin"], checkin: "ok" })
  assert.match(probed.out, /签到探针/)
  assert.match(probed.out, /分类=claimed/)
  assert.equal(checkinCalls().length, 1, "--probe-checkin 只能调用一次 claimDaily")
  const after = existsSync(file) ? readFileSync(file, "utf8") : null
  assert.equal(after, before, "探针不能改 plugin-checkin.json")
  assert.equal(readdirSync(dir).filter((n) => n.startsWith("plugin-checkin.json.bak-")).length, backupsBefore, "探针不能生成备份")
})

test("--probe-checkin：already / refused 分类正确，各只请求一次 check_in", async () => {
  writeSeed()
  mock.state.calls.length = 0
  let r = await run({ args: ["--probe-checkin"], checkin: "already" })
  assert.match(r.out, /分类=already/)
  assert.equal(checkinCalls().length, 1)

  mock.state.calls.length = 0
  r = await run({ args: ["--probe-checkin"], checkin: "refused" })
  assert.match(r.out, /分类=refused/)
  assert.equal(checkinCalls().length, 1)
})

test("--refresh-models：只读强制读一次目录并打印条数，不改文件", async () => {
  writeSeed()
  const dir = join(home, ".config", "magpie")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "plugin-checkin.json")
  const before = existsSync(file) ? readFileSync(file, "utf8") : null
  mock.state.calls.length = 0
  const { code, out } = await run({ args: ["--refresh-models"] })
  assert.equal(code, 0, out)
  assert.match(out, /刷新目录.*force:true.*免费目录 3 条/)
  const modelCalls = mock.state.calls.filter((c) => c.path.endsWith("/model_manage/get_models"))
  assert.ok(modelCalls.length >= 3, `预期额外一次目录请求，实际 ${modelCalls.length}`)
  const after = existsSync(file) ? readFileSync(file, "utf8") : null
  assert.equal(after, before)
  assert.ok(!out.includes("tok-doctor") && !out.includes("ref-doctor"), "不能泄露 token")
})
