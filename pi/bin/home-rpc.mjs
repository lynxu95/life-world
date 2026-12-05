#!/usr/bin/env node
/**
 * life-world · pi home session (RPC 常驻，跑定时器)
 *
 * 用途：测试/部署时给「家会话」一个不带 TUI 的常驻进程。
 * 扩展在 LIFE_WORLD_ROLE=home 下每 30 秒检查闹钟/回顾/兜底，并通过
 * pi.sendMessage(triggerTurn) 唤醒自己；这里把 assistant 文本打到日志。
 *
 * 用法：
 *   TZ=Asia/Shanghai node home-rpc.mjs
 *   TEST_MS=90000 node home-rpc.mjs    # 测试时自动退出
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { homedir } from "node:os"
import { spawn } from "node:child_process"
import { isMessageEnd, isAgentStart, isAgentSettled, isExtensionUIRequest, isAssistant, textOf, reqExtensionUIResponse } from "./rpc-adapter.mjs"

const ROOT = process.env.LIFE_WORLD_ROOT || join(homedir(), ".local/share/life-world")
// pi 会话的工作目录：相对路径（diary/tmp/skills）必须落在世界目录，而不是插件根目录
const WORLD = join(ROOT, "worlds/default")
const LOG = join(ROOT, "home-rpc.log")
const HERE = dirname(fileURLToPath(import.meta.url))
const PI = process.env.PI_BIN || "pi"
const EXT = process.env.LIFE_WORLD_EXT || join(HERE, "../ext/life-world.ts")
let model = process.env.LIFE_WORLD_MODEL || "deepseek-flash"
const TZ = process.env.TZ || "Asia/Shanghai"
const SESSION_DIR = join(ROOT, "pi-sessions")
mkdirSync(SESSION_DIR, { recursive: true })

// ———————————————— 会话轮换 ————————————————
// 和 QQ 桥接共用 life-world.json 的 session 段；看板改完下一轮生效，不写死。
const CONFIG_FILE = join(ROOT, "life-world.json")
const ROTATE_MARKER = join(ROOT, "session-rotate-home.json")
function sessionCfgLive() {
  try { return JSON.parse(readFileSync(CONFIG_FILE, "utf8")).session || {} } catch { return {} }
}
function idleRefreshMs() {
  const raw = sessionCfgLive().idleRefreshMinutes
  // 缺省跟扩展/看板一致用 30；显式 0 或负数表示关闭
  if (raw === undefined || raw === null || raw === "") return 30 * 60_000
  const n = Number(raw)
  if (!Number.isFinite(n)) return 30 * 60_000
  if (n <= 0) return 0
  return Math.max(1, Math.min(1440, Math.round(n))) * 60_000
}
function refreshHomeEnabled() {
  return sessionCfgLive().refreshHome !== false
}
// 日志超过 5MB 就轮转
try {
  if (existsSync(LOG) && statSync(LOG).size > 5 * 1024 * 1024) {
    try { if (existsSync(`${LOG}.1`)) renameSync(`${LOG}.1`, `${LOG}.2`) } catch { /* ignore */ }
    renameSync(LOG, `${LOG}.1`)
  }
} catch { /* ignore */ }

// 长期不重启也要轮转
setInterval(() => {
  try {
    if (existsSync(LOG) && statSync(LOG).size > 5 * 1024 * 1024) {
      try { if (existsSync(`${LOG}.1`)) renameSync(`${LOG}.1`, `${LOG}.2`) } catch { /* ignore */ }
      renameSync(LOG, `${LOG}.1`)
    }
  } catch { /* ignore */ }
}, 6 * 60 * 60_000).unref?.()

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`
  try { appendFileSync(LOG, line + "\n", { mode: 0o600 }) } catch { /* ignore */ }
  if (process.stdout.isTTY) console.log(line)
}

// builtin:mcp 必须显式加回来：--no-extensions 会连 pi 内置扩展一起关掉；
// 默认 exposure=codemode，还要带上 codemode/tool-search 才够得着 MCP 工具。
// 每次拉起子进程都重新拼 args：看板/switch_model 切过模型后，重启不能用旧 --model。
function piArgs() {
  return ["--mode", "rpc", "--model", model, "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-extensions", "-e", EXT, "-e", "builtin:mcp", "-e", "builtin:codemode", "-e", "builtin:tool-search", "--session-dir", SESSION_DIR, "--name", "home"]
}
let child = null
let buf = ""
let stopping = false
let backoffMs = 2000
let startedAt = 0
/** 当前子进程是否在跑一轮：忙的时候不能换会话 */
let busy = false
/** 上一次回合结束的时间：空闲够久就主动换一个干净会话 */
let lastSettledAt = 0
/** 防止刚换完又立刻触发第二次 */
let lastRotateAt = 0
let reqId = 0
const pending = new Map()

function modelIdOfState(data) {
  const m = data?.model
  if (typeof m === "string") return m
  return m?.provider && m?.id ? `${m.provider}/${m.id}` : ""
}
/** 向 home 子进程要一次状态；只用于同步模型，超时就放弃 */
function requestChild(c, type, extra = {}, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    if (!c || c !== child || c.exitCode !== null || c.signalCode !== null) return reject(new Error("no child"))
    const id = `h-${++reqId}`
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${type} timeout`)) }, timeoutMs)
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v) },
      reject: (e) => { clearTimeout(timer); reject(e) },
    })
    try { c.stdin.write(JSON.stringify({ id, type, ...extra }) + "\n") } catch (e) { clearTimeout(timer); pending.delete(id); reject(e) }
  })
}
/** 空闲/轮换前同步：看板或 switch_model 切过模型后，重启子进程要用新模型 */
async function syncModel(c) {
  try {
    const res = await requestChild(c, "get_state")
    if (c !== child) return
    const id = modelIdOfState(res?.data || {})
    if (id && id !== model) {
      log("home model synced", `${model} → ${id}`)
      model = id
    }
  } catch { /* 超时就沿用旧值 */ }
}

/** 拉起 home 子进程；异常退出后自动重启（指数退避，稳定跑满 1 分钟就重置） */
function startChild() {
  if (stopping) return
  buf = ""
  try { mkdirSync(WORLD, { recursive: true }) } catch { /* ignore */ }
  const c = spawn(PI, piArgs(), {
    cwd: WORLD,
    env: { ...process.env, TZ, LIFE_WORLD_ROOT: ROOT, LIFE_WORLD_ROLE: "home", LIFE_WORLD_CHANNEL: "cli" },
    stdio: ["pipe", "pipe", "pipe"],
  })
  child = c
  startedAt = Date.now()
  log("home rpc start", c.pid)
  c.stdout.on("data", (d) => {
    if (c !== child) return
    buf += String(d)
    let i
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "")
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.type === "response" && msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.success === false) p.reject(new Error(String(msg.error || "command failed")))
        else p.resolve(msg)
        continue
      }
      if (isAgentStart(msg)) {
        busy = true
        continue
      }
      if (isMessageEnd(msg) && isAssistant(msg)) {
        const text = textOf(msg)
        if (text) log("assistant", text.slice(0, 300))
      } else if (isAgentSettled(msg)) {
        busy = false
        lastSettledAt = Date.now()
        log("agent settled")
        void syncModel(c)
      } else if (isExtensionUIRequest(msg)) {
        // 无头会话没人能点面板：立即回 cancelled，避免整轮 agent 卡死
        try { c.stdin.write(JSON.stringify(reqExtensionUIResponse(msg.id)) + "\n") } catch { /* ignore */ }
      }
    }
  })
  c.stderr.on("data", (d) => { if (c === child) log("stderr", String(d).slice(0, 300)) })
  c.on("error", (e) => {
    log("home rpc spawn error", String(e))
    // spawn 失败时不一定有 exit，自己安排重启
    if (c !== child) return
    child = null
    busy = false
    lastSettledAt = 0
    for (const p of pending.values()) p.reject(new Error("child exited"))
    pending.clear()
    if (stopping) return
    const wait = backoffMs
    backoffMs = Math.min(60_000, backoffMs * 2)
    log(`home rpc restart in ${wait}ms`)
    setTimeout(startChild, wait)
  })
  c.on("exit", (code, signal) => {
    if (c !== child) return
    child = null
    busy = false
    lastSettledAt = 0
    for (const p of pending.values()) p.reject(new Error("child exited"))
    pending.clear()
    log("home rpc exit", code, signal)
    if (stopping) { process.exit(code || 0); return }
    if (Date.now() - startedAt > 60_000) backoffMs = 2000
    const wait = backoffMs
    backoffMs = Math.min(60_000, backoffMs * 2)
    log(`home rpc restart in ${wait}ms`)
    // 不能 unref：没有子进程时靠这个定时器把进程撑住，否则会直接退出
    setTimeout(startChild, wait)
  })
}

startChild()

/**
 * 换会话：扩展只落标记（事件上下文不能换会话），真正切换在这里做。
 * 空闲到期也主动换——重启子进程就是新会话，下一次唤醒不会再用长上下文。
 */
async function maybeRotateHome() {
  if (stopping || !child || busy) return
  let marker = null
  try {
    if (existsSync(ROTATE_MARKER)) {
      try { marker = JSON.parse(readFileSync(ROTATE_MARKER, "utf8")) } catch { marker = { at: Date.now(), reason: "marker" } }
    }
  } catch { /* ignore */ }
  // 刚落的标记先等 3 秒：给排队的 follow-up / 下一轮 agent_start 一个先到的机会，
  // 避免在唤醒轮开始的空窗里把子进程杀掉。
  if (marker && Number(marker.at) > 0 && Date.now() - Number(marker.at) < 3000) return
  const idle = idleRefreshMs()
  const idleDue = refreshHomeEnabled() && idle > 0 && lastSettledAt > 0 && Date.now() - lastSettledAt >= idle
  if (!marker && !idleDue) return
  if (lastRotateAt && Date.now() - lastRotateAt < 5000) return
  lastRotateAt = Date.now()
  const detail = marker?.detail || (idleDue ? `${Math.round((Date.now() - lastSettledAt) / 60000)}m` : "")
  // 空闲期间可能被看板/switch_model 切过模型：重启前先同步，别用旧 --model 重开
  await syncModel(child)
  // syncModel 最长等 1.5 秒，这期间可能刚好起了一轮：重新确认再杀
  if (stopping || !child || busy) {
    lastRotateAt = 0
    log("session rotate deferred · busy")
    return
  }
  log("session rotate ·", marker?.reason || "idle", detail)
  // 删不掉就先不换，避免标记残留导致 5 秒后又重启一次
  try { if (marker) unlinkSync(ROTATE_MARKER) } catch (e) { log("rotate marker unlink failed", String(e)); return }
  lastSettledAt = 0
  // 子进程退出后由 exit 钩子自动拉起；home 每次启动都是 --name home，新进程就是新会话
  try { child.kill("SIGTERM") } catch { /* ignore */ }
}
setInterval(() => { void maybeRotateHome() }, 5000).unref?.()

function shutdown(code = 0) {
  stopping = true
  try { child?.kill("SIGTERM") } catch { /* ignore */ }
  process.exit(code)
}
process.on("exit", () => { try { child?.kill("SIGTERM") } catch { /* ignore */ } })
process.on("SIGTERM", () => shutdown(0))
process.on("SIGINT", () => shutdown(0))
if (process.env.TEST_MS) setTimeout(() => { log("test done"); shutdown(0) }, Number(process.env.TEST_MS))
