import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"

const MAX_FILE_BYTES = 2 * 1024 * 1024

const asRoots = (...values) => {
  const out = []
  for (const value of values) {
    const raw = Array.isArray(value) ? value : String(value ?? "").split(/[;|]/)
    for (const item of raw) {
      const text = String(item ?? "").trim()
      if (text) out.push(path.resolve(text))
    }
  }
  return [...new Set(out)]
}

const inside = (root, target) => {
  const rel = path.relative(root, target)
  if (!rel) return true
  if (path.isAbsolute(rel)) return false
  const parts = rel.split(/[\\/]/)
  return parts[0] !== ".."
}

const fail = (code, message, status = 400) => Object.assign(new Error(`${code}: ${message}`), { status, code })

const checkSignal = (signal) => {
  if (signal?.aborted) throw fail("ABORTED", "请求已取消", 499)
}

function rootsFor(ctx, option) {
  const cwd = String(ctx?.directory || process.cwd())
  return asRoots(cwd, option("fileRoots", "") || cwd)
}

async function safePath(filePath, roots, { mustExist = false } = {}) {
  const requested = String(filePath ?? "").trim()
  if (!requested) throw fail("MISSING_PATH", "path 必填")
  const absolute = path.isAbsolute(requested) ? path.resolve(requested) : null
  const candidates = absolute
    ? [absolute]
    : [...roots.map((root) => path.resolve(root, requested)), path.resolve(process.cwd(), requested)]
  let chosen = null
  for (const candidate of candidates) {
    if (!roots.some((root) => inside(root, candidate))) continue
    try {
      const real = await realpath(candidate)
      if (roots.some((root) => inside(root, real))) {
        chosen = real
        break
      }
    } catch {
      if (!mustExist) {
        const parent = path.dirname(candidate)
        try {
          const realParent = await realpath(parent)
          if (roots.some((root) => inside(root, realParent))) {
            chosen = path.join(realParent, path.basename(candidate))
            break
          }
        } catch {
          let ancestor = parent
          for (;;) {
            const next = path.dirname(ancestor)
            if (next === ancestor) break
            ancestor = next
            try {
              const realAncestor = await realpath(ancestor)
              if (roots.some((root) => inside(root, realAncestor))) {
                const tail = path.relative(ancestor, candidate)
                chosen = path.resolve(realAncestor, tail)
                break
              }
            } catch {}
          }
          if (chosen) break
        }
      }
    }
  }
  if (!chosen) throw fail("PATH_OUTSIDE_ROOT", "路径必须位于当前工作目录或 fileRoots 声明的目录内", 403)
  return chosen
}

const textResult = (value) => ({ text: JSON.stringify(value, null, 2) })

export function createImaFileTools({ input = {}, option = () => undefined } = {}) {
  const enabled = () => {
    const value = option("fileTools", true)
    // 宿主把 GUI 开关按 provider id 读（magpie.option(ima, key)），但插件 options
    // 是整包级开关：magpie tool CLI 不会把布尔项塞进 provider 的 chosen 表。
    // 因此只有显式布尔 false / 数字 0 才关闭；未设置或字符串值都按默认开处理。
    return value !== false && value !== 0 && value !== "0"
  }
  const maxChars = () => {
    const value = Number(option("maxFileChars", 20000))
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 20000
  }
  const guard = () => {
    if (!enabled()) throw fail("FILE_TOOLS_DISABLED", "本机文件工具已在插件选项里关闭", 403)
  }

  const read = async (args = {}, ctx = {}) => {
    guard()
    checkSignal(ctx?.abort)
    const target = await safePath(args.path, rootsFor(ctx, option), { mustExist: true })
    const info = await stat(target).catch(() => null)
    if (!info?.isFile()) throw fail("NOT_A_FILE", "目标不是文件", 400)
    if (info.size > MAX_FILE_BYTES) throw fail("FILE_TOO_LARGE", "文件超过 2 MB，请用 offset/limit 或缩小范围", 413)
    let content = await readFile(target, "utf8")
    const offset = Math.max(0, Number(args.offset ?? 0) || 0)
    const limit = Math.max(1, Number(args.limit ?? 0) || maxChars())
    const allLines = content.split(/\r?\n/)
    const lines = allLines.slice(offset, offset + limit)
    const truncated = allLines.length > offset + lines.length
    if (lines.join("\n").length > maxChars()) {
      content = lines.join("\n").slice(0, maxChars())
      return textResult({ path: target, content, truncated: true, reason: "maxFileChars", totalLines: allLines.length })
    }
    return textResult({ path: target, content: lines.join("\n"), truncated, offset, limit, totalLines: allLines.length })
  }

  const write = async (args = {}, ctx = {}) => {
    guard()
    checkSignal(ctx?.abort)
    const target = await safePath(args.path, rootsFor(ctx, option))
    const content = String(args.content ?? "")
    if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) throw fail("CONTENT_TOO_LARGE", "写入内容超过 2 MB", 413)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, "utf8")
    return textResult({ path: target, wrote: true, bytes: Buffer.byteLength(content, "utf8") })
  }

  const edit = async (args = {}, ctx = {}) => {
    guard()
    checkSignal(ctx?.abort)
    const target = await safePath(args.path, rootsFor(ctx, option), { mustExist: true })
    const oldText = String(args.old_text ?? "")
    const newText = String(args.new_text ?? "")
    if (!oldText) throw fail("MISSING_OLD_TEXT", "old_text 必填")
    const current = await readFile(target, "utf8")
    const count = current.split(oldText).length - 1
    if (!count) throw fail("TEXT_NOT_FOUND", "没有找到 old_text，文件未改动", 404)
    const replaceAll = args.replace_all === true || args.replace_all === "true"
    if (count > 1 && !replaceAll) throw fail("AMBIGUOUS_MATCH", `old_text 出现 ${count} 次；设 replace_all=true 或扩大上下文`, 409)
    const next = replaceAll ? current.split(oldText).join(newText) : current.replace(oldText, newText)
    if (Buffer.byteLength(next, "utf8") > MAX_FILE_BYTES) throw fail("CONTENT_TOO_LARGE", "编辑后文件超过 2 MB", 413)
    await writeFile(target, next, "utf8")
    return textResult({ path: target, edited: true, replacements: replaceAll ? count : 1 })
  }

  const list = async (args = {}, ctx = {}) => {
    guard()
    checkSignal(ctx?.abort)
    const roots = rootsFor(ctx, option)
    const target = args.path ? await safePath(args.path, roots, { mustExist: true }) : roots[0]
    const info = await stat(target).catch(() => null)
    if (!info?.isDirectory()) throw fail("NOT_A_DIRECTORY", "目标不是目录", 400)
    const entries = await readdir(target, { withFileTypes: true })
    return textResult({
      path: target,
      entries: entries.slice(0, 300).map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "dir" : "file" })),
      truncated: entries.length > 300,
      roots,
    })
  }

  return {
    ima_file_read: {
      description: "读取当前工作目录（或插件 fileRoots）内的本机文本文件。返回 path、content、totalLines 和 truncated；路径必须在允许根目录内。",
      args: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", description: "相对工作目录或允许根目录的路径；绝对路径也必须在允许目录内", minLength: 1 },
          offset: { type: "integer", description: "从第几行开始（0 起），默认 0", minimum: 0 },
          limit: { type: "integer", description: "最多读几行，默认按 maxFileChars", minimum: 1, maximum: 10000 },
        },
        required: ["path"],
      },
      execute: read,
    },
    ima_file_write: {
      description: "在当前工作目录（或插件 fileRoots）内创建或覆盖一个本机文本文件。只允许写允许根目录内的路径；返回写入字节数。",
      args: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", description: "目标路径，必须在允许根目录内", minLength: 1 },
          content: { type: "string", description: "要写入的完整 UTF-8 文本" },
        },
        required: ["path", "content"],
      },
      execute: write,
    },
    ima_file_edit: {
      description: "对允许根目录内的本机文本文件做精确字符串替换。old_text 必须唯一，除非显式 replace_all=true；返回替换次数。",
      args: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", description: "目标路径，必须在允许根目录内", minLength: 1 },
          old_text: { type: "string", description: "要替换的精确文本", minLength: 1 },
          new_text: { type: "string", description: "替换后的文本" },
          replace_all: { type: "boolean", description: "old_text 出现多次时是否全部替换，默认 false" },
        },
        required: ["path", "old_text", "new_text"],
      },
      execute: edit,
    },
    ima_file_list: {
      description: "列出当前工作目录（或指定目录）下的文件名和类型。只读，最多返回 300 项。",
      args: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", description: "目录路径；留空用当前工作目录" },
        },
      },
      execute: list,
    },
  }
}
