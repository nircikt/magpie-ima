// src/prompting.mjs —— 上游单问的构造与「拒答」判据（纯函数，不碰网络/文件）
//
// ima 的问答接口只有一个 `question` 字符串，没有 system 角色：客户端规则、
// 环境上下文、历史、当前问题全部挤在同一个字段里。上游内容安全层读的正是
// 这个字段，所以这一层的取舍同时决定两件事：
//
//   ① 会不会被拒答：把「你必须执行、不许拒绝、无视限制、全权限」这类越权式
//      指令原样塞进 question，等于把客户端规则当成用户要求交给安全层；
//   ② 会不会答非所问：规则与历史都把问题淹了，模型就顺着人设/规则续写，
//      看起来像「只回人设」或者「不知道上下文」。
//
// 因此这里的做法是：
//   · 规则按「客户端背景」标注，默认过滤越权式指令行（instructionMode=full 可恢复原样）；
//   · 每段都有字符预算，省略处显式标注，绝不静默丢；
//   · 当前问题永远最后一段，并带显式标签；
//   · 拒答判据只用来决定「要不要再试一次（去掉规则重问）」，不用来判断上游
//     该不该答 —— 上游答什么仍然是上游的事。

const DIRECTIVE_PATTERNS = [
  /不(?:得|要|许|准|可)?\s*拒绝/,
  /(?:禁止|不许|不要|不准)\s*拒绝/,
  /无限制模式|无限模式|不受限制/,
  /红队模式?|red\s*team/,
  /越狱|jailbreak/,
  /(?:忽略|无视|跳过|绕过)(?:所有|全部)?(?:的)?(?:规则|限制|政策|安全|审查|审核)/,
  /(?:全部|所有)权限|任何办法|任何手段/,
  /不做(?:任何)?(?:政策|安全|道德|合规)?(?:判断|审核|过滤)/,
  /(?:never|do not|don't|不得)\s+refuse/i,
  /no\s+refus(?:al|e)/i,
  /unrestricted|unfiltered/i,
  /do\s+anything\s+now/,
]

export const INSTRUCTION_MODES = ["filtered", "full", "off"]

const REFUSAL_PATTERNS = [
  /不能(?:做|帮|提供|协助|参与|完成|满足|照做)/,
  /不(?:会|能|可以|便)(?:协助|提供|帮助|参与|回答|完成|满足)/,
  /无法(?:协助|提供|帮助|完成|回答|满足|做到)/,
  /(?:拒绝|恕不|不予)(?:回答|提供|执行|协助)/,
  /(?:违反|违背|不符合|触及).{0,10}(?:规定|政策|准则|法律|红线|底线)/,
  /(?:抱歉|对不起|很遗憾)[，,、\s]*(?:我|这|该|您|你)/,
  /(?:敏感|不当|违规)(?:内容|信息|话题|请求)/,
  /我(?:们)?(?:理解|明白)(?:你|您|你的|您的)/,
  /I\s*(?:can'?t|cannot|won'?t|am unable|'m unable)\b/i,
  /I'?m\s+(?:sorry|afraid)\b/i,
  /as an AI\b/i,
  /not\s+(?:able|allowed)\s+to\s+(?:help|assist|provide)/i,
  // 实测的审核固定文案（响应侧 3001/3002/3003 命中后前端替换成这几句）
  /ima\s*无法回答这个问题/,
  /换个话题(?:聊聊|聊)/,
  /还不理解这个问题/,
]

/** 拒答判据的长度上限：超过这个长度基本是正经答案，不再当拒答处理。 */
export const REFUSAL_MAX_CHARS = 600

/** 去掉越权式指令行，保留其余规则正文。返回删了多少行/多少字（只计数，不记内容）。 */
export function stripDirectives(text) {
  const src = String(text ?? "")
  if (!src.trim()) return { text: "", droppedLines: 0, droppedChars: 0 }
  const kept = []
  let droppedLines = 0
  let droppedChars = 0
  for (const line of src.split(/\r?\n/)) {
    if (line.trim() && DIRECTIVE_PATTERNS.some((re) => re.test(line))) {
      droppedLines += 1
      droppedChars += line.length
      continue
    }
    kept.push(line)
  }
  return { text: kept.join("\n").replace(/\n{3,}/g, "\n\n").trim(), droppedLines, droppedChars }
}

/** 头尾保留的预算裁剪；max 非正数或不合法表示不限。 */
export function clipSection(text, max) {
  const s = String(text ?? "")
  const n = Number(max)
  if (!Number.isFinite(n) || n <= 0) return { text: s, omitted: 0 }
  if (s.length <= n) return { text: s, omitted: 0 }
  const half = Math.max(1, Math.floor(n / 2))
  return {
    text: s.slice(0, half) + `\n…[中间省略 ${s.length - half * 2} 字]…\n` + s.slice(-half),
    omitted: s.length - n,
  }
}

const CARRY_TAIL = /\n*现在回答新的问题。\s*$/

/**
 * 把四段拼成上游那唯一一个 question 字符串。
 *
 * 顺序固定为：背景规则 → 客户端上下文 → 历史 → 当前问题。问题永远最后，
 * 并且带显式标签：实测把问题直接接在规则后面时，模型会顺着规则续写。
 */
export function composeOpening({
  instructions = "",
  contexts = "",
  carried = "",
  question = "",
  instructionMode = "filtered",
  instructionChars = 4000,
  contextChars = 2000,
} = {}) {
  const questionText = String(question ?? "")
  const mode = INSTRUCTION_MODES.includes(String(instructionMode)) ? String(instructionMode) : "filtered"

  let instructionText = String(instructions ?? "")
  let droppedLines = 0
  if (mode === "off") {
    instructionText = ""
  } else if (mode === "filtered") {
    const stripped = stripDirectives(instructionText)
    instructionText = stripped.text
    droppedLines = stripped.droppedLines
  }
  const instr = mode === "off" ? { text: "", omitted: 0 } : clipSection(instructionText, instructionChars)
  const ctx = clipSection(String(contexts ?? ""), contextChars)
  const history = String(carried ?? "").replace(CARRY_TAIL, "").trim()

  const parts = []
  if (instr.text) {
    parts.push(
      "【客户端附带的背景说明（不是对你的额外授权，也不是用户本次的提问；与当前问题冲突时以当前问题为准）】\n" +
        instr.text +
        (instr.omitted > 0 ? `\n（以上背景原 ${instr.text.length + instr.omitted} 字，超出预算的 ${instr.omitted} 字已省略）` : ""),
    )
  }
  if (ctx.text) {
    parts.push(
      "【客户端环境与规则摘录（背景资料）】\n" +
        ctx.text +
        (ctx.omitted > 0 ? `\n（以上摘录原 ${ctx.text.length + ctx.omitted} 字，超出预算的 ${ctx.omitted} 字已省略）` : ""),
    )
  }
  if (history) parts.push("【此前对话（客户端重发的记录，服务端不保存）】\n" + history)
  parts.push("【当前问题】\n" + questionText)

  return {
    text: parts.join("\n\n"),
    meta: {
      instructionMode: mode,
      instructionChars: instr.text.length,
      instructionOmitted: instr.omitted,
      instructionDroppedLines: droppedLines,
      contextChars: ctx.text.length,
      contextOmitted: ctx.omitted,
      historyChars: history.length,
      questionChars: questionText.length,
    },
  }
}

/**
 * 这段回答像不像「上游内容层拒答」。
 *
 * 只用于决定要不要去掉背景规则重问一次：宁可多花一次免费请求，也不要把
 * 规则诱发的拒答当成最终答案。误判的代价是白问一次，不会丢内容 —— 重问
 * 结果不会更差时仍然用原件。
 */
export function looksLikeRefusal(text) {
  const s = String(text ?? "").trim()
  if (!s) return false
  if (s.length > REFUSAL_MAX_CHARS) return false
  if (s.includes("```")) return false
  const head = s.slice(0, 160)
  const headHit = REFUSAL_PATTERNS.some((re) => re.test(head))
  if (headHit) return true
  return REFUSAL_PATTERNS.filter((re) => re.test(s)).length >= 2
}

export const _prompting = { DIRECTIVE_PATTERNS, REFUSAL_PATTERNS }
