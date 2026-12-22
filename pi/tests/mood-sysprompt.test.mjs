// 心情工具 + 系统提示词注入 + 记忆页布局回归
// 跑法：node pi/tests/mood-sysprompt.test.mjs
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const EXT = readFileSync(join(HERE, "..", "ext", "life-world.ts"), "utf8")
const LWBOARD = readFileSync(join(HERE, "..", "bin", "lwboard.mjs"), "utf8")
const BOARD = readFileSync(join(HERE, "..", "bin", "board.html"), "utf8")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failed = 0
const good = (name, cond, detail = "") => {
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : " → " + detail}`)
  if (!cond) failed++
}

// —— 源码断言：mood 工具 & 心情注入 ——
good("心情：mood 工具存在", /name:\s*"mood"/.test(EXT) && EXT.includes("moodTool(params)"))
good("心情：mood 工具不在群聊注册", /if\s*\(CHANNEL !== "group"\)\s*addTool\(pi,\s*\{\s*name:\s*"mood"/.test(EXT))
good("心情：支持 list/set/new 三个动作", /enum:\s*\["list",\s*"set",\s*"new"\]/.test(EXT) && EXT.includes('action === "list"') && EXT.includes('action !== "set" && action !== "new"'))
good("心情：minutes 要求整数", EXT.includes("Number.isInteger(rawMinutes)"))
good("心情：状态存 心情.json，展示文档单个 心情.md", EXT.includes('const MOOD_STATE_FILE = join(IDENTITY_DIR, "心情.json")') && EXT.includes("function writeMoodState") && EXT.includes("renderMoodDoc"))
good("心情：moodLine 读状态而不是整篇 心情.md", (() => {
  const i = EXT.indexOf("function moodLine(")
  const j = EXT.indexOf("\n}", i)
  const fn = i >= 0 && j > i ? EXT.slice(i, j) : ""
  return fn.includes("readMoodState()") && fn.includes("activeMood(") && !fn.includes("readText(MOOD_FILE)")
})())
good("心情：不再引用 心情-存档", !EXT.includes("心情-存档") && !LWBOARD.includes("心情-存档"))
good("心情：到期自动失效", EXT.includes("endsMs <= now") || EXT.includes("endsMs <= Date.now()") || EXT.includes("end <= Date.now()"))

// —— 源码断言：系统提示词 ——
good("系统提示词：常量与注入标签", EXT.includes('const SYSTEM_PROMPT_FILE = join(IDENTITY_DIR, "系统提示词.md")') && EXT.includes('const SYSTEM_PROMPT_MARK = "## 系统提示词"'))
good("系统提示词：before_agent_start 注入 systemPrompt", (() => {
  const i = EXT.indexOf('pi.on("before_agent_start"')
  const j = EXT.indexOf('pi.on("input"', i)
  const block = i >= 0 && j > i ? EXT.slice(i, j) : ""
  return block.includes("systemPromptDocText()") && block.includes("SYSTEM_PROMPT_MARK") && block.includes("patch.systemPrompt")
})())
good("系统提示词：lwboard 读写接口", LWBOARD.includes('url.pathname === "/api/system-prompt"') && LWBOARD.includes("SYSTEM_PROMPT_MAX_CHARS") && LWBOARD.includes("writeAtomic(SYSTEM_PROMPT_FILE"))
good("看板：记忆页有系统提示词编辑器与独立日记行", ["sysprompt-text", "sysprompt-save", "sysprompt-count", "sysprompt-hint", "diary-panel"].every((id) => BOARD.includes(`id="${id}"`) || BOARD.includes(`class="${id}"`)) && BOARD.includes('class="sysprompt-panel"') && BOARD.includes("loadSystemPrompt()"))
good("看板：系统提示词未加载成功时禁止保存", BOARD.includes("sysPromptLoaded") && BOARD.includes('id="sysprompt-save" disabled'))
good("看板：概览心情空值降级为平静", BOARD.includes("平静（当前没有设定心情）"))

// —— 运行时：lwboard 的 /api/system-prompt 与概览 mood ——
const root = mkdtempSync(join(tmpdir(), "lw-mood-sysprompt-"))
mkdirSync(join(root, "status"), { recursive: true })
const identity = join(root, "worlds", "default", "identity")
mkdirSync(identity, { recursive: true })
writeFileSync(join(root, "life-world.json"), JSON.stringify({ board: { host: "127.0.0.1" }, world: { enabled: true } }))
const port = 18700 + Math.floor(Math.random() * 400)
const child = spawn(process.execPath, [join(HERE, "..", "bin", "lwboard.mjs")], {
  env: { ...process.env, LIFE_WORLD_ROOT: root, LW_BOARD_HOST: "127.0.0.1", LW_BOARD_PORT: String(port) },
  stdio: ["ignore", "ignore", "pipe"],
})
let stderr = ""
child.stderr.on("data", (d) => { stderr += String(d) })
const base = `http://127.0.0.1:${port}`
const get = async (p) => (await fetch(base + p)).json()
const post = async (p, data) => (await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) })).json()

try {
  let up = false
  for (let i = 0; i < 40 && !up; i++) {
    try { await get("/api/overview"); up = true } catch { await sleep(100) }
  }
  good("lwboard：启动", up, stderr.slice(0, 300))

  const calm = await get("/api/overview")
  good("概览心情：无状态时显示平静", String(calm.mood || "").includes("平静"), JSON.stringify(calm.mood))

  const now = Date.now()
  const moodFile = join(identity, "心情.json")
  writeFileSync(moodFile, JSON.stringify({
    version: 1,
    moods: [{ name: "午后慵懒", effect: "做什么都慢半拍，想窝着", createdAt: new Date(now - 3600_000).toISOString(), lastUsedAt: new Date(now).toISOString(), uses: 1 }],
    current: { name: "午后慵懒", startedAt: new Date(now).toISOString(), endsAt: new Date(now + 90 * 60_000).toISOString(), minutes: 90 },
  }, null, 2))
  const active = await get("/api/overview")
  good("概览心情：显示名字/效果/剩余时间", String(active.mood).includes("午后慵懒") && String(active.mood).includes("做什么都慢半拍") && String(active.mood).includes("还剩"), JSON.stringify(active.mood))

  writeFileSync(moodFile, JSON.stringify({
    version: 1,
    moods: [{ name: "午后慵懒", effect: "做什么都慢半拍，想窝着", createdAt: new Date(now - 7200_000).toISOString(), lastUsedAt: new Date(now - 3600_000).toISOString(), uses: 1 }],
    current: { name: "午后慵懒", startedAt: new Date(now - 7200_000).toISOString(), endsAt: new Date(now - 60_000).toISOString(), minutes: 120 },
  }, null, 2))
  const expired = await get("/api/overview")
  good("概览心情：过期后回到平静", String(expired.mood || "").includes("平静"), JSON.stringify(expired.mood))

  writeFileSync(moodFile, JSON.stringify({
    version: 1,
    moods: [],
    current: { name: "不存在的心情", startedAt: new Date(now).toISOString(), endsAt: new Date(now + 60_000).toISOString(), minutes: 1 },
  }, null, 2))
  const orphan = await get("/api/overview")
  good("概览心情：current 不在心情库时按平静处理", String(orphan.mood || "").includes("平静"), JSON.stringify(orphan.mood))

  const empty = await get("/api/system-prompt")
  good("系统提示词：空文件读取", empty.ok === true && empty.text === "" && empty.maxChars === 4000, JSON.stringify(empty))

  const saved = await post("/api/system-prompt", { text: "第一行\n第二行  \n\n" })
  good("系统提示词：保存成功", saved.ok === true && saved.count === 7, JSON.stringify(saved))
  const spFile = join(identity, "系统提示词.md")
  good("系统提示词：落盘并去掉尾部空白", existsSync(spFile) && readFileSync(spFile, "utf8") === "第一行\n第二行", JSON.stringify(existsSync(spFile) ? readFileSync(spFile, "utf8") : null))
  const loaded = await get("/api/system-prompt")
  good("系统提示词：保存后可读回", loaded.text === "第一行\n第二行" && Array.from(loaded.text).length === 7, JSON.stringify(loaded.text))

  const exact = "字".repeat(4000)
  const savedMax = await post("/api/system-prompt", { text: exact })
  const loadedMax = await get("/api/system-prompt")
  good("系统提示词：正好 4000 字可保存且计数一致", savedMax.ok === true && loadedMax.text.length === 4000 && readFileSync(spFile, "utf8") === exact, JSON.stringify(savedMax))
  const tooLong = await post("/api/system-prompt", { text: "字".repeat(4001) })
  good("系统提示词：超 4000 字拒绝且不覆盖", tooLong.ok === false && readFileSync(spFile, "utf8") === exact, JSON.stringify(tooLong))

  await post("/api/system-prompt", { text: "第一行\n第二行" })
  const node = await get("/api/node?id=" + encodeURIComponent("doc-系统提示词.md"))
  good("星图节点：系统提示词可读", node.content === "第一行\n第二行", JSON.stringify(node))
  const resOld = await fetch(base + "/api/node?id=" + encodeURIComponent("doc-心情-存档.md"))
  good("星图节点：心情-存档不再暴露", resOld.status === 404)

  // 清空
  const cleared = await post("/api/system-prompt", { text: "   " })
  good("系统提示词：清空成功", cleared.ok === true && readFileSync(spFile, "utf8") === "", JSON.stringify(cleared))
} finally {
  try { child.kill("SIGTERM") } catch { /* ignore */ }
  await sleep(200)
  rmSync(root, { recursive: true, force: true })
}

process.exit(failed ? 1 : 0)
