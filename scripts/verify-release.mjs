#!/usr/bin/env node
// verify-release.mjs — one-command proof that a plugin release is real.
// See references/battle-tested.md V1: never claim "merged / tagged / installed"
// without this passing with exit 0.
//
//   node scripts/verify-release.mjs <repoDir> <tag> [magpieSpecSubstring]
//
// Checks, all against live state:
//   1. working tree clean
//   2. HEAD == the tag's commit                 (tag points at the real code)
//   3. package.json version == tag minus "v"    (no version drift)
//   4. README.en.md exists in the repo and is listed in package.json "files"
//   5. GitHub Release exists and is not a draft
//   6. the Release tag commit == local HEAD     (Release built from that code)
//   7. magpie has the plugin registered, on, and every declared provider switched on
//      (trap #6: plugin on != provider on; provider off means every request 404s)
//   8. the registered spec is this package exactly (github:owner/<repo># or
//      "(<pkg.name> ...") and resolves to this version: a commit sha must be a
//      prefix of HEAD; a tag spec #vX.Y.Z must exist locally and point at HEAD
// Exit 0 only when every check passes.

import { execFileSync } from "node:child_process"
import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"

const [repoDir, tag, specNeedle] = process.argv.slice(2)
if (!repoDir || !tag) {
  console.error("usage: node scripts/verify-release.mjs <repoDir> <tag> [magpieSpecSubstring]")
  process.exit(2)
}

const fails = []
const ok = (m) => console.log("  ok   " + m)
const bad = (m) => { fails.push(m); console.log("  FAIL " + m) }
const check = (cond, m) => (cond ? ok(m) : bad(m))

const git = (...a) => execFileSync("git", a, { cwd: repoDir, encoding: "utf8" }).trim()
// api.github.com usually works without the proxy while codeload/github.com git
// transport is flaky; clear the proxy so gh reads the live refs directly.
const sh = (cmd, args) =>
  execFileSync(cmd, args, { encoding: "utf8", env: { ...process.env, HTTPS_PROXY: "", HTTP_PROXY: "", ALL_PROXY: "" } }).trim()

console.log("== 1. working tree ==")
const dirty = git("status", "--porcelain")
check(dirty === "", dirty === "" ? "clean" : "dirty:\n" + dirty)

console.log("== 2. tag points at HEAD ==")
const head = git("rev-parse", "HEAD")
let tagSha = ""
try { tagSha = git("rev-list", "-n1", tag) } catch { bad("tag missing locally: " + tag) }
check(tagSha === head, `HEAD ${head.slice(0, 7)} == ${tag} ${tagSha.slice(0, 7)}`)

console.log("== 3. version agrees ==")
const pkg = JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8"))
const want = tag.replace(/^v/, "")
check(pkg.version === want, `package.json ${pkg.version} == ${want}`)

console.log("== 4. README.en.md ==")
const readmeEn = join(repoDir, "README.en.md")
let readmeEnExists = false
try { readmeEnExists = statSync(readmeEn).isFile() } catch {}
if (readmeEnExists) ok("README.en.md exists in repo")
else bad("README.en.md missing from repo: " + readmeEn)
const shippedFiles = Array.isArray(pkg.files) ? pkg.files : []
if (shippedFiles.includes("README.en.md")) ok('package.json "files" includes README.en.md')
else bad('package.json "files" does not include README.en.md')

console.log("== 5/6. GitHub Release ==")
let remote = ""
try { remote = git("config", "--get", "remote.origin.url") } catch { bad("remote.origin missing") }
const slug = (remote.match(/github\.com[:/]([^/]+\/[^/.]+)/) || [])[1]
let rel = null
if (!slug) {
  if (remote) bad("cannot parse GitHub slug from remote: " + remote)
} else {
try {
  rel = JSON.parse(sh("gh", ["release", "view", tag, "--repo", slug, "--json", "tagName,isDraft,url"]))
} catch (e) { bad("gh release view failed: " + String(e.message).split("\n")[0]) }
if (rel) {
  check(rel.isDraft === false, "release published (not draft): " + rel.url)
  try {
    const ref = JSON.parse(sh("gh", ["api", `repos/${slug}/git/ref/tags/${tag}`]))
    let remoteSha = ref.object.sha
    if (ref.object.type === "tag") {
      remoteSha = JSON.parse(sh("gh", ["api", `repos/${slug}/git/tags/${remoteSha}`])).object.sha
    }
    check(remoteSha === head, `remote tag commit ${remoteSha.slice(0, 7)} == local HEAD`)
  } catch (e) { bad("remote tag lookup failed: " + String(e.message).split("\n")[0]) }
}
}

console.log("== 7/8. magpie install ==")
try {
  const list = sh("magpie", ["plugin", "list"])
  const lines = list.split(/\r?\n/)
  // Match the package exactly: `magpie-ima` must not match `magpie-image`.
  // A github spec is `github:<owner>/<repo>#<ref>`; a local path spec ends
  // with `(<pkg.name> <version>)`.
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const repoName = (slug ? slug.split("/")[1] : "") || pkg.name
  const githubSpec = new RegExp(`github:[^/\\s]+/${esc(repoName)}#`)
  const specLabel = specNeedle
    ? `spec containing "${specNeedle}"`
    : `github spec github:<owner>/${repoName}# or "(${pkg.name} "`
  const idx = lines.findIndex((l) => {
    if (!l || l.includes("keepalive")) return false
    if (specNeedle) return l.includes(specNeedle)
    return githubSpec.test(l) || l.includes(`(${pkg.name} `)
  })
  if (idx < 0) bad("plugin not registered: no magpie plugin list line matches " + specLabel)
  else {
    const line = lines[idx]
    check(/\bon\b/.test(line), "registered and on: " + line.trim())
    // the spec may contain spaces (local path); the tail is "[ (pkgname x.y.z) ] on|off"
    const parsed = line.trim().match(/^(.*?)(?:\s+\(([^)]*)\))?\s+(on|off)\s*$/)
    const spec = parsed ? parsed[1].trim() : line.trim()
    const shown = parsed && parsed[2] ? (parsed[2].match(/(\d+\.\d+\.\d+)/) || [])[1] : undefined
    if (shown) check(shown === want, `magpie reports version ${shown} == ${want}`)
    if (/^[A-Za-z]:[\\/]/.test(spec)) {
      const installed = JSON.parse(readFileSync(join(spec, "package.json"), "utf8"))
      check(installed.version === want, `local-path spec version ${installed.version} == ${want}`)
      const installedHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: spec, encoding: "utf8" }).trim()
      check(installedHead === head, "installed tree == released commit")
    } else {
      const ref = (spec.match(/#([^#\s]+)\s*$/) || [])[1] || ""
      const lowerRef = ref.toLowerCase()
      if (/^[0-9a-f]{7,40}$/.test(lowerRef)) {
        check(head.startsWith(lowerRef), `github spec sha ${lowerRef} matches HEAD ${head.slice(0, 7)}`)
      } else if (/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(ref)) {
        check(ref.slice(1) === want, `github spec tag ${ref} == expected v${want}`)
        let tagCommit = ""
        try { tagCommit = git("rev-list", "-n1", ref) } catch { bad(`github spec tag ${ref} not found locally in ${repoDir}`) }
        if (tagCommit) check(tagCommit === head, `github spec tag ${ref} resolves to ${tagCommit.slice(0, 7)} == HEAD ${head.slice(0, 7)}`)
      } else {
        bad(`github spec must pin a commit sha or a #vX.Y.Z tag: ${spec}`)
      }
      const pj = join(process.env.USERPROFILE || process.env.HOME, ".config", "magpie", "plugins", "node_modules", pkg.name, "package.json")
      try {
        const installed = JSON.parse(readFileSync(pj, "utf8"))
        check(installed.version === want, `installed package version ${installed.version} == ${want}`)
      } catch { bad("installed package.json unreadable: " + pj) }
    }
    const provider = lines.slice(idx + 1).find((l) => /^\s+\S+\s+\(/.test(l))
    if (provider) ok("provider: " + provider.trim())
    // 陷阱 #6：plugin on ≠ provider on（provider off → 请求全 404）。逐个核对声明的 provider 运行态开关。
    const providerIds = Object.keys(pkg.magpie?.providers ?? { ima: {} })
    try {
      const provLines = sh("magpie", ["providers"]).split(/\r?\n/)
      for (const id of providerIds) {
        const pl = provLines.find((l) => new RegExp(`\\s${id}\\s`).test(l))
        if (!pl) bad(`provider ${id} not listed by magpie providers`)
        else check(!/switched off/.test(pl), `provider ${id} switched on`)
      }
    } catch (e) { bad("magpie providers failed: " + String(e.message).split("\n")[0]) }
  }
} catch (e) { bad("magpie plugin list failed: " + String(e.message).split("\n")[0]) }

console.log("")
console.log(`RESULT: ${fails.length} fail`)
process.exit(fails.length ? 1 : 0)
