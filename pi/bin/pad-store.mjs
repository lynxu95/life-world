// PAD 情绪状态存盘（扩展 life-world.ts 与 inner 旁路共用）
// 状态文件 identity/情绪.json；展示文档 identity/心情.md；轨迹 identity/情绪-历史.jsonl。
// 读改写统一走 ROOT/.world.lock，和扩展 / inner / 其它窗口跨进程互斥。
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { homedir } from "node:os"
import { emptyPadState, normalizePadState, renderPadDoc, PAD_RELEASE_TIMEOUT_MS } from "./pad-state.mjs"

const ROOT = process.env.LIFE_WORLD_ROOT || join(homedir(), ".local/share/life-world")
const WORLD = join(ROOT, "worlds/default")
const IDENTITY_DIR = join(WORLD, "identity")
const LOG_FILE = join(ROOT, "debug.log")

export const EMOTION_STATE_FILE = join(IDENTITY_DIR, "情绪.json")
export const MOOD_FILE = join(IDENTITY_DIR, "心情.md")
export const EMOTION_HISTORY_FILE = join(IDENTITY_DIR, "情绪-历史.jsonl")

function log(text) {
  try {
    mkdirSync(ROOT, { recursive: true })
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${text}\n`, { mode: 0o600 })
  } catch { /* ignore */ }
}

export function atomicWrite(path, text, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, text, { mode })
  renameSync(tmp, path)
}

function lockHolderPid(lock) {
  try { return Number(readFileSync(lock, "utf8").trim()) || 0 } catch { return 0 }
}
function procAlive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch (e) { return e?.code === "EPERM" }
}

/** world.json / 情绪状态 跨进程读改写的轻量锁（home/qq/cli/inner 会同时读改写） */
export function withWorldLock(fn) {
  const lock = join(ROOT, ".world.lock")
  const pause = () => {
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5) }
    catch { const end = Date.now() + 5; while (Date.now() < end) { /* spin */ } }
  }
  for (let i = 0; i < 60; i++) {
    let fd
    try { fd = openSync(lock, "wx", 0o600) }
    catch {
      try {
        // 只有「超过 10 秒且持有者确实不在」才抢锁；活着的进程卡顿再久也不能抢
        if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > 10_000) {
          const holder = lockHolderPid(lock)
          if (!procAlive(holder)) { unlinkSync(lock); continue }
        }
      } catch { /* ignore */ }
      pause()
      continue
    }
    try {
      try { writeFileSync(fd, String(process.pid)); closeSync(fd) } catch (e) { try { closeSync(fd) } catch { /* ignore */ } throw e }
      return fn()
    } finally {
      // 只在锁还是自己的时候删，避免删掉别人抢到的锁
      try { if (lockHolderPid(lock) === process.pid) unlinkSync(lock) } catch { /* ignore */ }
    }
  }
  log("world lock timeout")
  return undefined
}

/** 严格读：文件存在但解析失败返回 ok=false（读-改-写路径宁可不写）。
 *  返回未衰减的原始状态（保留真实 updatedAt）；写入/展示前由 pad-state 的函数各自衰减。 */
export function readEmotionStateStrict(now = Date.now()) {
  if (!existsSync(EMOTION_STATE_FILE)) return { ok: true, state: emptyPadState(now) }
  try {
    const raw = JSON.parse(readFileSync(EMOTION_STATE_FILE, "utf8"))
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, msg: "情绪状态文件结构不对，没改（identity/情绪.json）。" }
    return { ok: true, state: normalizePadState(raw, now) }
  } catch { return { ok: false, msg: "情绪状态文件解析失败，没改（identity/情绪.json）。" } }
}

export function appendEmotionHistory(state, kind = "") {
  try {
    mkdirSync(IDENTITY_DIR, { recursive: true, mode: 0o700 })
    const entry = { t: state.updatedAt, fast: state.fast, slow: state.slow, ...(kind ? { kind } : {}) }
    if (state.pendingRelease) {
      const lastAt = Date.parse(state.pendingRelease.lastAt || state.pendingRelease.calledAt)
      if (Number.isFinite(lastAt)) entry.holdUntil = new Date(lastAt + PAD_RELEASE_TIMEOUT_MS).toISOString()
      if (!entry.kind) entry.kind = "release-hold"
    }
    appendFileSync(EMOTION_HISTORY_FILE, JSON.stringify(entry) + "\n", { mode: 0o600 })
    // 定期裁剪：文件超过 256KB 时只保留最近 14 天 / 最后 2000 条
    if (statSync(EMOTION_HISTORY_FILE).size > 256 * 1024) {
      const cutoff = Date.now() - 14 * 86_400_000
      const keep = []
      for (const line of readFileSync(EMOTION_HISTORY_FILE, "utf8").split("\n")) {
        if (!line.trim()) continue
        try {
          const e = JSON.parse(line)
          const t = Date.parse(String(e?.t || ""))
          if (Number.isFinite(t) && t >= cutoff) keep.push(line)
        } catch { /* ignore */ }
      }
      atomicWrite(EMOTION_HISTORY_FILE, keep.slice(-2000).join("\n") + (keep.length ? "\n" : ""))
    }
  } catch (e) { log(`emotion history append failed · ${String(e)}`) }
}

export function persistEmotionState(state, kind = "") {
  mkdirSync(IDENTITY_DIR, { recursive: true, mode: 0o700 })
  atomicWrite(EMOTION_STATE_FILE, JSON.stringify(state, null, 2))
  atomicWrite(MOOD_FILE, renderPadDoc(state))
  appendEmotionHistory(state, kind)
}
