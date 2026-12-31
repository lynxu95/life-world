#!/usr/bin/env node
/**
 * life-world · inner 旁路常驻会话
 *
 * 盯全局时间线 timeline.jsonl：每次「真实用户轮的 AI 最终回复」写入时间线后，
 * 取同一窗口最近 3 条事件，起一轮全新的单轮 pi 判定（不继承人格、跟随触发窗口的模型）。
 * 解析行式输出 p/a/d/reason/attune：
 *   - p/a/d → 写入 identity/情绪.json（释放冻结期忽略）
 *   - attune=no → 后台手动往时间线插一条提醒事件（旁路原文不进时间线）
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { spawn } from "node:child_process"
import { applyPadDelta } from "./pad-state.mjs"
import { atomicWrite, withWorldLock, readEmotionStateStrict, persistEmotionState } from "./pad-store.mjs"
import { INNER_SYSTEM_PROMPT, INNER_HINT_TEXT, pickWindow, formatInnerInput, parseInnerOutput } from "./inner-core.mjs"

const ROOT = process.env.LIFE_WORLD_ROOT || join(homedir(), ".local/share/life-world")
const WORLD = join(ROOT, "worlds/default")
const TIMELINE_FILE = join(ROOT, "timeline.jsonl")
const STATE_FILE = join(ROOT, "inner-state.json")
const STATUS_DIR = join(ROOT, "status")
const CONFIG_FILE = join(ROOT, "life-world.json")
const LOG_FILE = join(ROOT, "inner.log")
const PI_BIN = process.env.PI_BIN || "pi"
const TZ = process.env.TZ || "Asia/Shanghai"
const POLL_MS = Math.max(200, Number(process.env.LW_INNER_POLL_MS) || 1500)
const TIMEOUT_MS = Math.max(1000, Number(process.env.LW_INNER_TIMEOUT_MS) || 60_000)
const TIMELINE_KEEP_MS = 48 * 3_600_000
const STATUS_FILE = join(STATUS_DIR, `inner-${process.pid}.json`)
const LOCK_FILE = join(ROOT, ".inner.lock")

// 日志超过 5MB 轮转一次（启动时 + 定时检查，长期常驻也要轮转）
function rotateLogIfNeeded() {
  try {
    if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > 5 * 1024 * 1024) {
      try { if (existsSync(`${LOG_FILE}.1`)) renameSync(`${LOG_FILE}.1`, `${LOG_FILE}.2`) } catch { /* ignore */ }
      renameSync(LOG_FILE, `${LOG_FILE}.1`)
    }
  } catch { /* ignore */ }
}
rotateLogIfNeeded()
setInterval(rotateLogIfNeeded, 6 * 60 * 60_000).unref?.()

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`
  try { appendFileSync(LOG_FILE, line + "\n", { mode: 0o600 }) } catch { /* ignore */ }
}

/** 单实例锁：同一时间只允许一个 inner 进程，避免重复判定记两遍 PAD / 插两条提醒 */
function acquireSingleInstance() {
  try { mkdirSync(ROOT, { recursive: true }) } catch { /* ignore */ }
  for (let i = 0; i < 5; i++) {
    try {
      const fd = openSync(LOCK_FILE, "wx", 0o600)
      try { writeFileSync(fd, String(process.pid)); closeSync(fd) } catch (e) { try { closeSync(fd) } catch { /* ignore */ } throw e }
      return true
    } catch {
      try {
        if (!existsSync(LOCK_FILE)) continue
        const holder = Number(readFileSync(LOCK_FILE, "utf8").trim()) || 0
        let alive = false
        if (holder) { try { process.kill(holder, 0); alive = true } catch (e) { alive = e?.code === "EPERM" } }
        if (!alive && Date.now() - statSync(LOCK_FILE).mtimeMs > 3000) { unlinkSync(LOCK_FILE); continue }
        if (alive) return false
      } catch { /* ignore */ }
      return false
    }
  }
  return false
}
function releaseSingleInstance() {
  try { if (existsSync(LOCK_FILE) && Number(readFileSync(LOCK_FILE, "utf8").trim()) === process.pid) unlinkSync(LOCK_FILE) } catch { /* ignore */ }
}

function configModel() {
  try {
    const c = JSON.parse(readFileSync(CONFIG_FILE, "utf8"))
    return String(c?.models?.local || c?.models?.cloud || "")
  } catch { return "" }
}
let currentModel = configModel() || process.env.LIFE_WORLD_MODEL || "auto"
let busySince = 0
let activeChild = null

function writeStatus() {
  try {
    mkdirSync(STATUS_DIR, { recursive: true, mode: 0o700 })
    const payload = {
      role: "inner",
      roleKey: "inner",
      channel: "inner",
      pid: process.pid,
      model: currentModel,
      updated: new Date().toISOString(),
      busy: busySince ? { since: busySince, tool: null, phase: null } : null,
      thinking: "",
    }
    atomicWrite(STATUS_FILE, JSON.stringify(payload, null, 2))
  } catch { /* ignore */ }
}

function readTimeline() {
  try {
    if (!existsSync(TIMELINE_FILE)) return []
    const cutoff = Date.now() - TIMELINE_KEEP_MS
    const out = []
    for (const line of readFileSync(TIMELINE_FILE, "utf8").split("\n")) {
      if (!line.trim()) continue
      try {
        const e = JSON.parse(line)
        if (!e?.t || !e.roleKey || !e.text) continue
        const ts = Date.parse(e.t)
        if (!Number.isFinite(ts) || ts < cutoff) continue
        out.push(e)
      } catch { /* 跳过坏行 */ }
    }
    return out.sort((a, b) => String(a.t).localeCompare(String(b.t)))
  } catch { return [] }
}

function loadCursor() {
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, "utf8"))
    if (raw && typeof raw.t === "string" && Number.isFinite(Number(raw.n))) return { t: raw.t, n: Number(raw.n) || 0 }
  } catch { /* ignore */ }
  return null
}
function saveCursor(cursor) {
  try { atomicWrite(STATE_FILE, JSON.stringify(cursor, null, 2)) } catch (e) { log("save cursor failed", String(e)) }
}
function cursorFor(events, index) {
  const e = events[index]
  const n = events.slice(0, index + 1).filter((x) => x.t === e.t).length
  return { t: e.t, n }
}
function afterCursor(events, cursor) {
  if (!cursor?.t) return events.slice()
  const i = events.findIndex((e) => e.t >= cursor.t)
  if (i < 0) return []
  const rest = events.slice(i)
  let skipped = 0
  while (skipped < (cursor.n || 0) && rest.length && rest[0].t === cursor.t) { rest.shift(); skipped++ }
  return rest
}

function appendHint() {
  const ev = { t: new Date().toISOString(), roleKey: "inner", who: "内心", text: INNER_HINT_TEXT, full: INNER_HINT_TEXT, kind: "hint" }
  const write = () => {
    mkdirSync(ROOT, { recursive: true })
    appendFileSync(TIMELINE_FILE, JSON.stringify(ev) + "\n", { mode: 0o600 })
  }
  try {
    const locked = withWorldLock(() => { write(); return true })
    if (locked !== true) write()
  } catch { write() }
}

function runPi(model, input) {
  return new Promise((resolve, reject) => {
    let out = ""
    let err = ""
    let settled = false
    const args = [
      "-p", "--model", model, "--no-session", "--no-skills", "--no-prompt-templates",
      "--no-extensions", "--no-context-files", "--no-tools", "--thinking", "off",
      "--system-prompt", INNER_SYSTEM_PROMPT,
    ]
    let child
    try {
      child = spawn(PI_BIN, args, { cwd: WORLD, env: { ...process.env, TZ }, stdio: ["pipe", "pipe", "pipe"] })
    } catch (e) { reject(e); return }
    activeChild = child
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (activeChild === child) activeChild = null
      fn(value)
    }
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL") } catch { /* ignore */ }
      finish(reject, new Error("timeout"))
    }, TIMEOUT_MS)
    child.stdin.on("error", () => { /* 子进程提前退出时写 stdin 会 EPIPE：忽略，等 close/error 收尾 */ })
    child.stdout.on("data", (d) => { out += String(d) })
    child.stderr.on("data", (d) => { err += String(d) })
    child.on("error", (e) => finish(reject, e))
    child.on("close", (code) => {
      if (code === 0 || out.trim()) finish(resolve, out)
      else finish(reject, new Error(`pi exit ${code} ${err.slice(0, 200)}`))
    })
    // pi -p 要等 stdin EOF 才开始跑
    child.stdin.end(input + "\n")
  })
}

async function judge(events, idx, ev) {
  const model = String(ev.model || "").trim() || currentModel
  if (model && model !== currentModel) { currentModel = model; writeStatus() }
  const windowEvents = pickWindow(events, idx, 3)
  const input = formatInnerInput(windowEvents)
  busySince = Date.now()
  writeStatus()
  log(`judge start · window=${ev.roleKey} · model=${model} · msgs=${windowEvents.length}`)
  try {
    const out = await runPi(model, input)
    const parsed = parseInnerOutput(out)
    if (!parsed) { log(`parse failed · ${String(out).replace(/\s+/g, " ").slice(0, 200)}`); return }
    if (parsed.pad) {
      if (ev.hold === true) {
        // 这一轮回复时释放冻结还开着（哪怕同步轮次已经完成释放）：按冻结语义忽略偏移
        log(`pad skipped (release-hold event) · p=${parsed.pad.p} a=${parsed.pad.a} d=${parsed.pad.d}`)
      } else {
        const done = withWorldLock(() => {
          const loaded = readEmotionStateStrict()
          if (!loaded.ok || !loaded.state) return { ok: false, msg: loaded.msg }
          if (loaded.state.pendingRelease) return { ok: true, skipped: "release-hold" }
          persistEmotionState(applyPadDelta(loaded.state, parsed.pad, Date.now()))
          return { ok: true }
        })
        if (done?.ok) log(`pad ${done.skipped ? `skipped (${done.skipped})` : "applied"} · p=${parsed.pad.p} a=${parsed.pad.a} d=${parsed.pad.d} · ${parsed.reason}`)
        else log(`pad apply failed · ${done?.msg || "lock timeout"}`)
      }
    }
    if (parsed.attune === "no") {
      appendHint()
      log(`hint inserted · attune=no · window=${ev.roleKey}`)
    } else if (parsed.attune === "yes") {
      log(`attune=yes · window=${ev.roleKey}`)
    }
  } catch (e) {
    log(`judge failed · ${String(e).slice(0, 200)}`)
  } finally {
    busySince = 0
    writeStatus()
  }
}

let ticking = false
async function tick() {
  if (ticking) return
  ticking = true
  try {
    const events = readTimeline()
    let cursor = loadCursor()
    if (!cursor) {
      // 首次启动不补算历史：有历史时从当前末尾开始；还没有时间线时从零开始等新事件
      if (events.length) saveCursor(cursorFor(events, events.length - 1))
      else saveCursor({ t: "1970-01-01T00:00:00.000Z", n: 0 })
      log(`initialized cursor (${events.length} events)`)
      return
    }
    const pending = afterCursor(events, cursor)
    for (const ev of pending) {
      const idx = events.indexOf(ev)
      if (idx < 0) continue
      // 先推进游标再判定：宁可进程崩溃时漏一单，也不重复记 PAD
      saveCursor(cursorFor(events, idx))
      if (ev.roleKey === "inner") continue
      if (ev.who !== "我" || ev.real !== true) continue
      await judge(events, idx, ev)
    }
  } catch (e) {
    log(`tick failed · ${String(e).slice(0, 200)}`)
  } finally {
    ticking = false
  }
}

function shutdown(code = 0) {
  try { activeChild?.kill("SIGTERM") } catch { /* ignore */ }
  try { activeChild?.kill("SIGKILL") } catch { /* ignore */ }
  try { if (existsSync(STATUS_FILE)) unlinkSync(STATUS_FILE) } catch { /* ignore */ }
  releaseSingleInstance()
  process.exit(code)
}
process.on("exit", () => { try { activeChild?.kill("SIGTERM") } catch { /* ignore */ } try { releaseSingleInstance() } catch { /* ignore */ } })
process.on("SIGTERM", () => shutdown(0))
process.on("SIGINT", () => shutdown(0))
if (process.env.TEST_MS) setTimeout(() => { log("test done"); shutdown(0) }, Number(process.env.TEST_MS))

if (!acquireSingleInstance()) {
  log("another inner is running; exit")
  process.exit(0)
}
writeStatus()
setInterval(writeStatus, 5000)
const loop = () => {
  tick().finally(() => { setTimeout(loop, POLL_MS) })
}
loop()
log(`inner started pid=${process.pid} model=${currentModel} poll=${POLL_MS}ms`)
