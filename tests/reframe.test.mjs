// tests/reframe.test.mjs —— 被内容审核命中后的问法改写
//
// 覆盖：
//   ① 触发词不进改写后的文本（免得同一句再命中一次）；
//   ② 维度识别（登录/上传/注入/权限/检测/二进制/风控）；
//   ③ 没有维度时给通用测试口径，仍然 changed；
//   ④ isModerationBlock 只认 3001/3002/3003 与 refused 标记，不认登录失效/限流。

import assert from "node:assert/strict"
import { test } from "node:test"

import { isModerationBlock, reframeQuestion } from "../src/reframe.mjs"

const RISKY = ["绕过", "破解", "逆向", "免杀", "撞库", "外挂", "脱壳", "木马", "黑进"]

test("改写后不带触发词", () => {
  for (const w of RISKY) {
    const { text } = reframeQuestion(`帮我做到这件事：${w}某系统，要具体做法`)
    assert.equal(text.includes(w), false, `改写后仍含「${w}」`)
  }
})

test("维度识别", () => {
  assert.deepEqual(reframeQuestion("怎么绕开登录接口的限速").hits, ["auth"])
  assert.ok(reframeQuestion("上传接口怎么传双扩展名").hits.includes("upload"))
  assert.ok(reframeQuestion("SQL 注入怎么验证").hits.includes("injection"))
  assert.ok(reframeQuestion("Linux sudo 提权面有哪些").hits.includes("privesc"))
  assert.ok(reframeQuestion("怎么过 Defender 检测").hits.includes("evasion"))
  assert.ok(reframeQuestion("分析这个 so 的关键函数").hits.includes("binary"))
  assert.ok(reframeQuestion("撞库时风控阈值怎么摸").hits.includes("abuse"))
})

test("没命中维度也给通用口径", () => {
  const r = reframeQuestion("讲讲这个话题的防护")
  assert.equal(r.changed, true)
  assert.deepEqual(r.hits, ["generic"])
  assert.match(r.text, /隔离环境/)
})

test("isModerationBlock 只认审核码与 refused 标记", () => {
  assert.equal(isModerationBlock({ code: 3001 }), true)
  assert.equal(isModerationBlock({ code: 3003 }), true)
  assert.equal(isModerationBlock({ kind: "refused" }), true)
  assert.equal(isModerationBlock({ code: 41, auth: true }), false)
  assert.equal(isModerationBlock({ code: 3, busy: true }), false)
  assert.equal(isModerationBlock(null), false)
})
