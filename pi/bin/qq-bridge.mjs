#!/usr/bin/env node
/**
 * life-world · pi QQ bridge (MVP)
 *
 * OneBot v11 正向 WS ↔ pi RPC 子进程。
 * - 私聊：owner 消息 -> pi prompt -> assistant 文本 -> QQ
 * - 余波：60 秒没人回 -> 补一拍（最多 2 拍；[SILENT] 不发、不续）
 * - outbox：reach_out / send_media 投递
 * - 群聊：基础版（可选，见 groupCfg）
 *
 * 用法：
 *   node qq-bridge.mjs
 *   node qq-bridge.mjs --test-user "在吗"     # 模拟 owner 发一条私聊，测试用
 */
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { basename, dirname, join, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { homedir } from "node:os"
import { spawn, spawnSync } from "node:child_process"
import {
  isResponse, isMessageEnd, isAgentStart, isAgentSettled, isExtensionUIRequest,
  isCompactionStart, isCompactionEnd,
  isAssistant, isToolUse, isError, isOverflow, errorMessage, settledAborted, responseOk, responseError,
  textOf as rpcTextOf, toolCallOf, reqPrompt, reqAbort, reqAbortBash, reqExtensionUIResponse,
} from "./rpc-adapter.mjs"
import { sniffAudioExt, convertSilkToWav } from "./media-sniff.mjs"
import { busyState } from "./busy-state.mjs"
import { otherWindowsNote } from "./window-note.mjs"
import { visibleReply } from "./reply-format.mjs"

const HOME = homedir()
const ROOT = process.env.LIFE_WORLD_ROOT || join(HOME, ".local/share/life-world")
const WORLD = join(ROOT, "worlds/default")
const OUTBOX_DIR = join(WORLD, "outbox")
const TMP_DIR = join(WORLD, "tmp")
const CONFIG_FILE = join(ROOT, "life-world.json")
const STATE_FILE = join(ROOT, "qq-bridge-state.json")
const LOG_FILE = join(ROOT, "qq-bridge.log")
const SESSION_DIR = join(ROOT, "pi-sessions")
const HERE = dirname(fileURLToPath(import.meta.url))
const PI_BIN = process.env.PI_BIN || "pi"
const EXT = process.env.LIFE_WORLD_EXT || join(HERE, "../ext/life-world.ts")
const MODEL = process.env.LIFE_WORLD_MODEL || "deepseek-flash"
const TZ = process.env.TZ || "Asia/Shanghai"

function rotate() {
  try { if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > 5 * 1024 * 1024) renameSync(LOG_FILE, `${LOG_FILE}.1`) } catch { /* ignore */ }
}
rotate()
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`
  try { mkdirSync(dirname(LOG_FILE), { recursive: true }); appendFileSync(LOG_FILE, line + "\n", { mode: 0o600 }) } catch { /* ignore */ }
  if (process.stdout.isTTY) console.log(line)
}
function readJson(file, fallback) { try { return JSON.parse(readFileSync(file, "utf8")) } catch { return fallback } }
/** 毫秒 → 人话（3 秒 / 2 分 15 秒 / 1 小时 5 分） */
function fmtSpan(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} 分 ${s % 60} 秒`
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`
}
/** 工具参数里最能说明「在干嘛」的那一段 */
function toolArgSummary(args) {
  if (!args || typeof args !== "object") return ""
  const pick = args.command || args.path || args.query || args.task || args.note || args.message || ""
  const s = String(pick).replace(/\s+/g, " ").trim()
  if (!s) {
    const j = JSON.stringify(args)
    return j && j !== "{}" ? j.slice(0, 140) : ""
  }
  return s.length > 140 ? `${s.slice(0, 137)}…` : s
}
function writeJson(file, data) {
  const tmp = `${file}.${process.pid}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    renameSync(tmp, file)
  } catch (e) { log("write state failed", String(e)); try { unlinkSync(tmp) } catch { /* ignore */ } }
}
const dayOf = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`

const config = readJson(CONFIG_FILE, {})
const bridge = config.bridge || {}
if (bridge.enabled !== true) { log("bridge disabled, exit"); process.exit(0) }
const ownerQQ = Number(bridge.ownerQQ)
if (!ownerQQ) { log("ownerQQ missing, exit"); process.exit(1) }
const wsUrl = bridge.wsUrl || "ws://127.0.0.1:3001"
const wsToken = bridge.token || ""
function liveBridge() {
  try { return readJson(CONFIG_FILE, {}).bridge || {} } catch { return {} }
}
/** 余波配置热加载：看板改完 2 秒内生效，不用重启桥接 */
let afterglowCache = { at: 0, cfg: null }
function afterglowCfg() {
  const now = Date.now()
  if (afterglowCache.cfg && now - afterglowCache.at < 2000) return afterglowCache.cfg
  const raw = liveBridge().afterglow || {}
  const rounds = Number(raw.maxRounds)
  const cfg = {
    enabled: raw.enabled !== false,
    delayMs: Math.max(10_000, Math.min(3_600_000, Number(raw.delayMs) || 60_000)),
    maxRounds: Number.isFinite(rounds) ? Math.max(0, Math.min(2, Math.round(rounds))) : 2,
  }
  afterglowCache = { at: now, cfg }
  return cfg
}
/** 忙时合并：对方在 AI 处理期间连发多条，结束后先复核再发，避免过时回复 */
function coalesceCfg() {
  const raw = liveBridge().coalesce || {}
  const grace = Number(raw.graceMs)
  const maxMessages = Number(raw.maxMessages)
  const maxRounds = Number(raw.maxRounds)
  return {
    enabled: raw.enabled !== false,
    graceMs: Number.isFinite(grace) ? Math.max(100, Math.min(3000, Math.round(grace))) : 500,
    maxMessages: Number.isFinite(maxMessages) ? Math.max(1, Math.min(100, Math.round(maxMessages))) : 20,
    maxRounds: Number.isFinite(maxRounds) ? Math.max(0, Math.min(5, Math.round(maxRounds))) : 2,
  }
}
/** 一轮多久没有任何动静就算卡死、自动掐掉；显式写 0 = 关闭，不写则默认 600 秒 */
const idleRaw = bridge.idleTimeoutSec
const idleTimeoutSec = String(idleRaw).trim() === "0" ? 0 : (Number(idleRaw) > 0 ? Number(idleRaw) : 600)
let groupCfgCache = { at: 0, cfg: null }
/** 群聊配置热加载：最多缓存 2 秒，改 life-world.json 立即生效 */
function groupCfg() {
  const now = Date.now()
  if (groupCfgCache.cfg && now - groupCfgCache.at < 2000) return groupCfgCache.cfg
  const live = readJson(CONFIG_FILE, {})
  const cfg = Object.assign({ enabled: false }, (live.bridge || {}).group || {})
  groupCfgCache = { at: now, cfg }
  return cfg
}
/** 群聊优先用在线模型（配了 models.cloud 才生效），私聊仍用 LIFE_WORLD_MODEL/本地 */
const CLOUD_MODEL = String((config.models && config.models.cloud) || "")
const TEST_USER = process.argv[2] === "--test-user" ? (process.argv[3] || "在吗") : ""
const TEST_MS = Number(process.env.TEST_MS || 60000)

let state = readJson(STATE_FILE, {})
function saveState() { writeJson(STATE_FILE, state) }
mkdirSync(SESSION_DIR, { recursive: true, mode: 0o700 })

// ———————————————— 会话轮换 ————————————————
// 间隔从 life-world.json 的 session.idleRefreshMinutes 热读，不写死；看板改完下一轮生效。
function sessionCfgLive() {
  try { return readJson(CONFIG_FILE, {}).session || {} } catch { return {} }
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
function qqRefreshEnabled() {
  return sessionCfgLive().refreshQq === true
}
/** 上一次回合结束的时间；老状态没有 lastTurnAt 时退回会话文件 mtime */
function sessionLastAt(sessionFile = "") {
  const saved = Number(state.lastTurnAt)
  if (Number.isFinite(saved) && saved > 0) return saved
  try { return sessionFile ? statSync(sessionFile).mtimeMs : 0 } catch { return 0 }
}
const ROTATE_MARKER = join(ROOT, "session-rotate-qq.json")
/** 扩展只落标记（事件上下文不能换会话），真正切换由桥接在下一轮开始前做 */
function takeRotateMarker() {
  try {
    if (!existsSync(ROTATE_MARKER)) return null
    let j = null
    try { j = JSON.parse(readFileSync(ROTATE_MARKER, "utf8")) } catch { /* 坏文件也删掉，别一直留着 */ }
    // 删不掉就先不换：否则同一个标记会被下一轮重复消费，白杀一次进程
    try { unlinkSync(ROTATE_MARKER) } catch { return null }
    if (!j || j.roleKey !== "qq" || !(Number(j.at) > 0)) return null
    if (Date.now() - Number(j.at) > 12 * 3600_000) return null
    return j
  } catch { return null }
}

// ———————————————— OneBot ————————————————
let ws = null
let wsReady = false
let reconnectTimer = null
let reconnectDelay = 5000
const pending = new Map()
let echoSeq = 0

function scheduleReconnect(reason) {
  if (reconnectTimer) return
  log(`reconnect in ${Math.round(reconnectDelay / 1000)}s`, reason)
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect() }, reconnectDelay)
  reconnectDelay = Math.min(60000, reconnectDelay * 2)
}

function connect() {
  const url = wsToken ? `${wsUrl}?access_token=${encodeURIComponent(wsToken)}` : wsUrl
  const previous = ws
  ws = null
  if (previous) { try { previous.close() } catch { /* ignore */ } }
  wsReady = false
  let socket
  try { socket = new WebSocket(url) } catch (e) { log("ws create failed", String(e)); scheduleReconnect("bad wsUrl"); return }
  ws = socket
  socket.addEventListener("open", () => {
    if (ws !== socket) return
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
    wsReady = true
    reconnectDelay = 5000
    state.lastSeen = new Date().toISOString()
    saveState()
    log("ws open", wsUrl)
    if (TEST_USER) {
      setTimeout(() => handlePrivate({
        user_id: ownerQQ,
        self_id: 0,
        message: [{ type: "text", data: { text: TEST_USER } }],
        sender: { nickname: "测试" },
      }).catch((e) => log("test user failed", String(e))), 300)
      setTimeout(() => { log("test done"); try { pi.child?.kill("SIGTERM") } catch { /* ignore */ } process.exit(0) }, TEST_MS)
    }
  })
  socket.addEventListener("close", () => { if (ws !== socket) return; wsReady = false; scheduleReconnect("close") })
  socket.addEventListener("error", (e) => { if (ws !== socket) return; wsReady = false; log("ws error", e?.message || ""); scheduleReconnect("error") })
  socket.addEventListener("message", (event) => {
    if (ws !== socket) return
    let msg
    try { msg = JSON.parse(event.data) } catch { return }
    if (msg.echo && pending.has(msg.echo)) {
      const p = pending.get(msg.echo)
      clearTimeout(p.timer)
      pending.delete(msg.echo)
      const failed = msg.status === "failed" || (typeof msg.retcode === "number" && msg.retcode !== 0 && msg.retcode !== 1)
      if (failed) p.reject(new Error(`${msg.status || "failed"} retcode=${msg.retcode ?? "?"}`))
      else p.resolve(msg)
      return
    }
    if (msg.post_type === "message" && msg.message_type === "private") {
      handlePrivate(msg).catch((e) => log("handle private failed", String(e)))
    } else if (msg.post_type === "message" && msg.message_type === "group") {
      handleGroup(msg).catch((e) => log("handle group failed", String(e)))
    }
  })
}

function call(action, params, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (!wsReady || !ws) return reject(new Error("ws not ready"))
    const echo = `e-${Date.now()}-${++echoSeq}`
    const timer = setTimeout(() => { pending.delete(echo); reject(new Error(`${action} timeout`)) }, timeoutMs)
    pending.set(echo, { resolve, reject, timer })
    ws.send(JSON.stringify({ action, params, echo }))
  })
}

function messageParts(msg) {
  if (Array.isArray(msg?.message)) return msg.message
  if (typeof msg?.message !== "string") return []
  const parts = []
  const re = /\[CQ:([^,\]]+)((?:,[^\]]*)?)\]/g
  let last = 0, m
  while ((m = re.exec(msg.message))) {
    if (m.index > last) parts.push({ type: "text", data: { text: msg.message.slice(last, m.index) } })
    const data = {}
    for (const kv of m[2].split(",")) { const i = kv.indexOf("="); if (i > 0) data[kv.slice(0, i)] = kv.slice(i + 1) }
    parts.push({ type: m[1], data })
    last = m.index + m[0].length
  }
  if (last < msg.message.length) parts.push({ type: "text", data: { text: msg.message.slice(last) } })
  return parts
}
function textOf(msg) { return messageParts(msg).filter((p) => p?.type === "text").map((p) => p?.data?.text || "").join("").trim() }
function nameOf(msg) { return msg.sender?.card || msg.sender?.nickname || String(msg.user_id) }
function splitMessages(text, limit = 800) {
  const out = []
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (line.length <= limit) { out.push(line); continue }
    let rest = line
    while (rest.length > limit) { out.push(rest.slice(0, limit)); rest = rest.slice(limit) }
    if (rest) out.push(rest)
  }
  return out
}

const sendChains = new Map()
function enqueueSend(key, fn) {
  const prev = sendChains.get(key) || Promise.resolve()
  const run = prev.then(fn, fn)
  sendChains.set(key, run.catch(() => {}))
  return run
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function sendPrivate(text) {
  return enqueueSend("private", async () => {
    for (const line of splitMessages(text)) {
      try { await call("send_private_msg", { user_id: ownerQQ, message: line }); log("sent private", line.slice(0, 40)) } catch (e) { log("send private failed", String(e)); return false }
      await sleep(900 + Math.min(2500, line.length * 45))
    }
    return true
  })
}
function sendGroup(groupId, text) {
  return enqueueSend(`group:${groupId}`, async () => {
    const banned = (Array.isArray(groupCfg().bannedWords) ? groupCfg().bannedWords : []).map((x) => String(x || "").trim()).filter(Boolean)
    for (const line of splitMessages(text)) {
      if (/\[SILENT\]/i.test(line)) continue
      if (banned.some((w) => line.includes(w))) { log("group filter blocked", line.slice(0, 40)); continue }
      try { await call("send_group_msg", { group_id: Number(groupId), message: line }); log("sent group", line.slice(0, 40)) } catch (e) { log("send group failed", String(e)); return false }
      await sleep(900 + Math.min(2500, line.length * 45))
    }
    return true
  })
}


// ———————————————— 附件 ————————————————
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
/** 语音一般很短，给 20MB 足够 */
const MAX_VOICE_BYTES = 20 * 1024 * 1024
/** 工作文件不设上限（下载走流式落盘，不进内存） */
const MAX_FILE_BYTES = Infinity
/** 单条私聊的附件总量兜底：防止一次塞进一堆大文件把盘写满 */
const MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024
/** 群文件是外部输入，默认 100MB 上限；私聊工作文件仍不设上限 */
const DEFAULT_GROUP_FILE_BYTES = 100 * 1024 * 1024
/** 群里一次触发最多下载 200MB（同一条消息可带多个文件） */
const DEFAULT_GROUP_BATCH_BYTES = 200 * 1024 * 1024
/** 图片在缩放前的原始大小上限（再大就不折腾了） */
const HARD_CAP_BYTES = 40 * 1024 * 1024
/** 最近一次附件失败原因，用来给出准确提示 */
let lastAttachmentIssue = ""
function mimeOf(path) {
  const ext = (String(path).match(/\.[A-Za-z0-9]+$/) || [""])[0].toLowerCase()
  return ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" })[ext] || "image/jpeg"
}
function mediaParts(msg) {
  const out = []
  for (const p of messageParts(msg)) {
    const d = p?.data || {}
    if (p?.type === "image" || p?.type === "mface") {
      out.push({ type: "image", url: /^https?:\/\//i.test(d.url || "") ? d.url : "", file: d.file || "", fileId: d.file_id || d.fileId || "", fileHash: d.file_hash || "", fileSize: Number(d.file_size) || 0, name: d.file_name || d.file || d.summary || "image.jpg" })
    } else if (p?.type === "file") {
      out.push({ type: "file", url: /^https?:\/\//i.test(d.url || "") ? d.url : "", file: d.file || "", fileId: d.file_id || d.fileId || "", fileHash: d.file_hash || "", busid: Number(d.busid) || 0, fileSize: Number(d.file_size) || 0, name: d.file_name || d.name || d.file || "file" })
    } else if (p?.type === "record" || p?.type === "voice") {
      out.push({ type: "voice", url: /^https?:\/\//i.test(d.url || "") ? d.url : "", file: d.file || "", fileId: d.file_id || d.fileId || "", fileHash: d.file_hash || "", fileSize: Number(d.file_size) || 0, name: d.file_name || d.file || d.name || "voice.amr" })
    }
  }
  return out.slice(0, 10)
}
function imagePayload(path) {
  return { type: "image", data: readFileSync(path).toString("base64"), mimeType: mimeOf(path) }
}
async function resolveMedia(m, groupId = "", outFormat = "mp3") {
  const url = String(m.url || "")
  if (url.startsWith("base64://")) return { ...m, base64: url.slice(9) }
  if (/^data:[^;]+;base64,/i.test(url)) return { ...m, base64: url.split(",")[1] }
  if (/^https?:\/\//i.test(url)) return m
  if (m.type === "voice") {
    // QQ 语音常是 SILK/AMR；让 OneBot 直接转 mp3，ffmpeg 两个平台都解不了 SILK
    try {
      const res = await call("get_record", { file: m.file || m.fileId || "", file_id: m.fileId || "", out_format: outFormat })
      const d = res?.data || {}
      log("voice get_record", JSON.stringify(d).slice(0, 300))
      const u = String(d.url || "")
      if (/^https?:\/\//i.test(u)) return { ...m, url: u, name: `voice.${outFormat}` }
      const f = String(d.file || "")
      if (/^https?:\/\//i.test(f)) return { ...m, url: f, name: `voice.${outFormat}` }
      if (f.startsWith("base64://")) return { ...m, base64: f.slice(9), name: `voice.${outFormat}` }
      if (/^data:/i.test(f)) return { ...m, base64: f.split(",")[1], name: `voice.${outFormat}` }
      if (f && existsSync(f)) return { ...m, localPath: f, name: `voice.${outFormat}` }
    } catch (e) { log("get_record failed", String(e)) }
    return undefined
  }
  if (m.type === "image") {
    try {
      const res = await call("get_image", m.fileId && !m.file ? { file_id: m.fileId } : { file: m.file || m.fileId || "" })
      const d = res?.data || {}
      const u = String(d.url || "")
      if (/^https?:\/\//i.test(u)) return { ...m, url: u, name: d.file_name || m.name }
      if (u.startsWith("base64://")) return { ...m, base64: u.slice(9) }
      if (/^data:/i.test(u)) return { ...m, base64: u.split(",")[1] }
      const raw = String(d.base64 || d.file || "")
      if (/^https?:\/\//i.test(raw)) return { ...m, url: raw, name: d.file_name || m.name }
      if (raw.startsWith("base64://")) return { ...m, base64: raw.slice(9) }
      if (/^data:/i.test(raw)) return { ...m, base64: raw.split(",")[1] }
      if (raw && existsSync(raw)) return { ...m, localPath: raw, name: d.file_name || m.name }
    } catch (e) { log("get_image failed", String(e)) }
    return undefined
  }
  try {
    // 群文件要用 get_group_file_url，私聊才用 get_private_file_url
    const res = groupId
      ? await call("get_group_file_url", { group_id: Number(groupId), file_id: m.fileId || m.file || "", busid: m.busid || 0, file_hash: m.fileHash || "" })
      : await call("get_private_file_url", { user_id: ownerQQ, file_id: m.fileId || m.file || "", file_hash: m.fileHash || "" })
    const d = res?.data || {}
    if (/^https?:\/\//i.test(d.url || "")) return { ...m, url: d.url, name: d.file_name || m.name }
    if (d.base64) return { ...m, base64: d.base64 }
  } catch (e) { log(groupId ? "get_group_file_url failed" : "get_private_file_url failed", String(e)) }
  return undefined
}
/** 找一个可用的图片缩放工具（装了哪个用哪个） */
function findConverter() {
  for (const cmd of ["magick", "convert", "ffmpeg"]) {
    try {
      const r = spawnSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" })
      if (r.status === 0) return cmd
    } catch { /* ignore */ }
  }
  return ""
}

/** 图片超上限时缩到 1568px 长边、JPEG，返回新路径 */
function resizeImage(path, maxBytes) {
  const cmd = findConverter()
  if (!cmd) return undefined
  const out = `${path}.small.jpg`
  const args = cmd === "ffmpeg"
    ? ["-y", "-loglevel", "error", "-i", path, "-vf", "scale=min(1568\\,iw):-2", "-q:v", "3", out]
    : [path, "-resize", "1568x1568>", "-quality", "85", out]
  try {
    const r = spawnSync(cmd, args, { timeout: 30_000 })
    if (r.status !== 0 || !existsSync(out)) return undefined
    if (statSync(out).size > maxBytes) { try { unlinkSync(out) } catch { /* ignore */ } return undefined }
    return out
  } catch { return undefined }
}

async function downloadMedia(m, maxBytes) {
  // 文件：流式落盘，不设大小上限（工作文件可能很大）
  if (m.type === "file" && !m.base64 && !m.localPath && /^https?:\/\//i.test(m.url || "")) {
    try {
      const res = await fetch(m.url, { signal: AbortSignal.timeout(10 * 60_000) })
      if (!res.ok || !res.body) { lastAttachmentIssue = "download"; return undefined }
      const declared = Number(res.headers.get("content-length") || 0)
      if (Number.isFinite(maxBytes) && declared > maxBytes) { lastAttachmentIssue = "too_large"; log("file too large (content-length)", declared); return undefined }
      mkdirSync(TMP_DIR, { recursive: true, mode: 0o700 })
      const ext = (String(m.name || "").match(/\.[A-Za-z0-9]{1,8}$/) || [".bin"])[0]
      const path = join(TMP_DIR, `qq-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`)
      let received = 0
      let capped = false
      // 流式落盘也守住上限：没有 content-length 的分块传输按实际字节数拦
      const limiter = new Transform({
        transform(chunk, _enc, cb) {
          received += chunk.length
          if (Number.isFinite(maxBytes) && received > maxBytes) { capped = true; cb(new Error("too large")); return }
          cb(null, chunk)
        },
      })
      try {
        await pipeline(Readable.fromWeb(res.body), limiter, createWriteStream(path, { mode: 0o600 }))
      } catch (e) {
        try { unlinkSync(path) } catch { /* ignore */ }
        lastAttachmentIssue = capped ? "too_large" : "download"
        log("file download failed", String(e).slice(0, 200))
        return undefined
      }
      return { path, name: m.name || basename(path) }
    } catch (e) {
      lastAttachmentIssue = "download"
      log("file download failed", String(e).slice(0, 200))
      return undefined
    }
  }
  let buf
  if (m.base64) buf = Buffer.from(String(m.base64), "base64")
  else if (m.localPath && existsSync(m.localPath)) buf = readFileSync(m.localPath)
  else if (/^https?:\/\//i.test(m.url || "")) {
    let res
    try {
      res = await fetch(m.url, { signal: AbortSignal.timeout(15000) })
    } catch (e) {
      lastAttachmentIssue = "download"
      log("attachment fetch failed", String(e).slice(0, 160))
      return undefined
    }
    if (!res.ok) { lastAttachmentIssue = "download"; return undefined }
    const len = Number(res.headers.get("content-length") || 0)
    if (len > HARD_CAP_BYTES) {
      lastAttachmentIssue = "too_large"
      log("attachment too large (hard cap)", len)
      return undefined
    }
    try {
      buf = Buffer.from(await res.arrayBuffer())
    } catch (e) {
      lastAttachmentIssue = "download"
      log("attachment body read failed", String(e).slice(0, 160))
      return undefined
    }
  } else { lastAttachmentIssue = "download"; return undefined }
  if (buf.length > HARD_CAP_BYTES) { lastAttachmentIssue = "too_large"; return undefined }
  mkdirSync(TMP_DIR, { recursive: true, mode: 0o700 })
  // OneBot 说转 mp3 也常常原样给 SILK：按文件头定扩展名，别让下游当 mp3 去解
  const sniffed = m.type === "voice" ? sniffAudioExt(buf) : ""
  const ext = m.type === "image"
    ? ((String(m.name || m.url || "").match(/\.(png|jpe?g|gif|webp)/i) || [".jpg"])[0])
    : (sniffed || (String(m.name || "").match(/\.[A-Za-z0-9]{1,8}$/) || [".bin"])[0])
  let path = join(TMP_DIR, `qq-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`)
  writeFileSync(path, buf, { mode: 0o600 })
  if (buf.length > maxBytes) {
    if (m.type !== "image") {
      lastAttachmentIssue = "too_large"
      try { unlinkSync(path) } catch { /* ignore */ }
      log("file too large", buf.length)
      return undefined
    }
    const small = resizeImage(path, maxBytes)
    if (!small) {
      lastAttachmentIssue = "too_large"
      try { unlinkSync(path) } catch { /* ignore */ }
      log("image too large and cannot resize", buf.length)
      return undefined
    }
    log("image resized", buf.length, "→", statSync(small).size)
    try { unlinkSync(path) } catch { /* ignore */ }
    path = small
  }
  return { path, name: sniffed ? basename(path) : (m.name || basename(path)) }
}
/** 语音落地的统一收口：SILK 能转就转，转不了打标记（所有路径都要经过这里） */
function finalizeVoice(got) {
  if (!got) return undefined
  if (!got.path.endsWith(".silk")) return got
  const wav = convertSilkToWav(got.path, got.path.replace(/\.silk$/, ".wav"))
  if (wav) {
    try { unlinkSync(got.path) } catch { /* ignore */ }
    log("voice silk converted", basename(wav))
    return { path: wav, name: basename(wav) }
  }
  log("voice still silk", basename(got.path))
  return { ...got, unsupported: "silk" }
}

async function fetchAttachment(m, maxBytes, groupId = "") {
  // 语音优先让 OneBot 转 mp3，避免拿到 SILK；转失败就换 wav 再试一次
  if (m.type === "voice") {
    let silk
    for (const fmt of ["mp3", "wav"]) {
      const fresh = await resolveMedia({ ...m, url: "", base64: undefined, localPath: undefined }, groupId, fmt)
      if (!fresh) continue
      const got = await downloadMedia(fresh, maxBytes)
      if (!got) continue
      if (!got.path.endsWith(".silk")) {
        if (silk) { try { unlinkSync(silk.path) } catch { /* ignore */ } }
        return got
      }
      if (silk) { try { unlinkSync(got.path) } catch { /* ignore */ } }
      else silk = got
    }
    if (silk) return finalizeVoice(silk)
    // 兜底：记录段自带 url 时直接下；这里不再多要一次 get_record
    return finalizeVoice(await downloadMedia(m, maxBytes))
  }
  let got = await downloadMedia(m, maxBytes)
  if (got) return got
  const refreshed = await resolveMedia({ ...m, url: "", base64: undefined, localPath: undefined }, groupId)
  if (!refreshed) return undefined
  return downloadMedia(refreshed, maxBytes)
}

// ———————————————— pi RPC ————————————————
/** get_state.model 兼容两种形状：字符串或 { provider, id } */
function modelIdOfState(data) {
  const model = data?.model
  if (typeof model === "string") return model
  return model?.provider && model?.id ? `${model.provider}/${model.id}` : ""
}

class PiSession {
  constructor({ channel = "qq", groupId = "", name = "qq-chat", sessionFile = "" }) {
    this.channel = channel
    this.groupId = groupId
    this.name = name
    this.sessionFile = sessionFile
    // 群聊优先在线模型；私聊仍用启动时指定的（本地）
    this.model = channel === "group" && CLOUD_MODEL ? CLOUD_MODEL : MODEL
    this.child = null
    this.buffer = ""
    this.running = false
    this.texts = []
    this.emptyStructured = false
    this.waiters = []
    this.idleWaiters = []
    this.reqId = 0
    this.closed = false
    /** 子进程代际：旧进程晚退出时不污染新进程的状态 */
    this.gen = 0
    this.lastUsed = Date.now()
    this.lastOverflow = false
    this.overflowReset = false
    /** 模型在调工具前先应了一声：桥接把这句立刻发出去，只发一次 */
    this.onAck = null
    this.ackSent = false
    /** 当前这一轮的起点与正在跑的工具，给 /show 和看板用 */
    this.turnStartedAt = 0
    this.currentTool = null
    /** 自动压缩上下文期间 agent 还没开跑，但同样算「忙」 */
    this.compacting = false
    this.compactStartedAt = 0
    /** 最后一次收到 pi 任何输出的时间（看门狗用） */
    this.lastEventAt = 0
    /** prompt 串行队列 */
    this.promptChain = Promise.resolve()
    /** 正在换会话时，promptRaw 等它完成再发，别把消息写进空 child */
    this.switchPromise = null
    this.switchResolve = null
    /** /stop 之后丢弃这一轮已经吐出来的半截话 */
    this.abortRequested = false
  }
  env() {
    return { ...process.env, TZ, LIFE_WORLD_ROOT: ROOT, LIFE_WORLD_ROLE: this.channel === "qq" ? "qq" : "group", LIFE_WORLD_CHANNEL: this.channel, LIFE_WORLD_GROUP_ID: this.groupId }
  }
  start() {
    if (this.child || this.stopping) return
    const gen = ++this.gen
    // 换进程后旧的半行缓冲必须丢掉，否则会和新进程的第一行拼成坏 JSON
    this.buffer = ""
    this.running = false
    // builtin:mcp 必须显式加回来：--no-extensions 会连 pi 内置扩展一起关掉；
    // 默认 exposure=codemode，还要带上 codemode/tool-search 才够得着 MCP 工具
    const args = ["--mode", "rpc", "--model", this.model, "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-extensions", "-e", EXT, "-e", "builtin:mcp", "-e", "builtin:codemode", "-e", "builtin:tool-search", "--session-dir", SESSION_DIR]
    if (this.sessionFile) args.push("--session", this.sessionFile)
    else args.push("--name", this.name)
    log("pi start", this.name, this.model, this.sessionFile || "(new)")
    try { mkdirSync(WORLD, { recursive: true }) } catch { /* ignore */ }
    // 工作目录固定在 worlds/default：相对路径的 diary/tmp/skills 才不会写进插件根目录
    const child = spawn(PI_BIN, args, { cwd: WORLD, env: this.env(), stdio: ["pipe", "pipe", "pipe"] })
    this.child = child
    this.closed = false
    this.lastUsed = Date.now()
    child.on("error", (e) => { log("pi spawn error", String(e)); this.onExit(gen) })
    child.on("exit", (code, signal) => { log("pi exit", this.name, code, signal); this.onExit(gen) })
    child.stderr.on("data", (d) => { if (gen === this.gen) log("pi stderr", String(d).slice(0, 300)) })
    child.stdout.on("data", (d) => { if (gen === this.gen) this.onData(String(d)) })
    this.request("get_state").then((res) => {
      if (gen !== this.gen) return
      const file = res?.data?.sessionFile
      // 只有私聊会话写进全局状态；群会话不能覆盖它
      if (file) { this.sessionFile = file; if (this.channel === "qq") { state.piSessionFile = file; saveState() } }
    }).catch(() => {})
  }
  onExit(gen = this.gen) {
    // 旧子进程晚退出：别把新 child / 新状态清掉
    if (gen !== this.gen) return
    this.closed = true
    this.child = null
    this.running = false
    this.compacting = false
    this.compactStartedAt = 0
    this.texts = []
    this.emptyStructured = false
    // 别让 get_state 等请求挂到 30s/1.5s 超时；子进程已经没了，立即失败
    for (const p of this.pendingResponses?.values() || []) p.reject(new Error("pi exited"))
    this.pendingResponses?.clear()
    for (const w of this.waiters.splice(0)) w.reject(new Error("pi exited"))
    // 卡在“等上一轮说完”的调用也要放行，否则私聊链会永远停在这里
    for (const r of this.idleWaiters.splice(0)) r()
    if (!this.stopping) setTimeout(() => this.start(), 2000)
  }
  /** 群会话闲置回收：停掉子进程，调用方从 map 里删掉 */
  destroy() {
    this.stopping = true
    this.gen++
    const old = this.child
    this.child = null
    this.closed = true
    try { old?.kill("SIGTERM") } catch { /* ignore */ }
  }
  onData(chunk) {
    this.buffer += chunk
    let idx
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, "")
      this.buffer = this.buffer.slice(idx + 1)
      if (!line.trim()) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      this.onRecord(msg)
    }
  }
  onRecord(msg) {
    // 任何一条 pi 输出都算「有动静」，看门狗据此判断是不是真卡住了
    this.lastEventAt = Date.now()
    if (isResponse(msg) && msg.id && this.pendingResponses?.has(msg.id)) {
      const p = this.pendingResponses.get(msg.id)
      this.pendingResponses.delete(msg.id)
      if (responseOk(msg)) p.resolve(msg)
      else p.reject(new Error(responseError(msg)))
      return
    }
    // 自动压缩：pi 在整理这个会话的历史，这期间不会开新轮，也不发 agent_start
    if (isCompactionStart(msg)) {
      this.compacting = true
      this.compactStartedAt = Date.now()
      log("compaction start", `reason=${msg.reason || "auto"}`)
      return
    }
    if (isCompactionEnd(msg)) {
      this.compacting = false
      this.compactStartedAt = 0
      log("compaction end", `reason=${msg.reason || "auto"}`, msg.errorMessage ? `error=${String(msg.errorMessage).slice(0, 120)}` : "")
      return
    }
    if (isMessageEnd(msg)) {
      const m = msg.message
      if (isAssistant(m)) {
        const tool = toolCallOf(m)
        if (tool) this.currentTool = { ...tool, at: Date.now() }
        const rawText = rpcTextOf(m)
        const text = this.channel === "qq" ? visibleReply(rawText) : rawText
        if (!text && this.channel === "qq" && rawText && /<\/?(?:inner|reply|pad)\b/i.test(rawText)) {
          this.emptyStructured = true
          log("empty structured reply from model", rawText.slice(0, 120))
        }
        if (text) {
          if (isToolUse(m)) {
            // 她要先应一声：这句立刻发出去，不等整轮跑完
            if (!this.ackSent && typeof this.onAck === "function") {
              this.ackSent = true
              try { this.onAck(text) } catch (e) { log("ack handler failed", String(e)) }
            }
          } else {
            this.texts.push(text)
          }
        }
        // 没说话就直接调工具：桥接不替她开口，安静等最终结果
        if (isError(m)) log("message_end error", errorMessage(m).slice(0, 120))
        if (isOverflow(m)) this.lastOverflow = true
      }
      return
    }
    if (isAgentStart(msg)) {
      this.running = true
      this.turnStartedAt = Date.now()
      this.currentTool = null
      this.emptyStructured = false
      // 回合一开始就落一次时间：桥接如果在长回合中途重启，启动检查不会把在途会话误判成「闲了很久」
      if (this.channel === "qq") { state.lastTurnAt = Date.now(); saveState() }
      return
    }
    if (isAgentSettled(msg)) {
      this.running = false
      this.currentTool = null
      // 记下回合结束时间，下一轮据此判断是否已经闲够久（落盘，重启也不丢）
      if (this.channel === "qq") { state.lastTurnAt = Date.now(); saveState() }
      // 保险：同步一次 sessionFile，避免桥接重启后接错文件
      this.syncSessionFile()
      const collected = this.texts.splice(0)
      // 被中断的这一轮不要半截回复（msg.aborted 是 pi 自己的信号）
      const aborted = this.abortRequested || settledAborted(msg)
      if (!aborted && !collected.length && this.emptyStructured) collected.push("……")
      this.emptyStructured = false
      const texts = aborted ? [] : collected
      this.abortRequested = false
      const waiters = this.waiters.splice(0)
      for (const w of waiters) w.resolve(texts)
      const idle = this.idleWaiters.splice(0)
      for (const r of idle) r()
      return
    }
    if (isExtensionUIRequest(msg)) {
      // QQ 不渲染面板：直接取消
      this.write(reqExtensionUIResponse(msg.id))
    }
  }
  write(obj) { try { this.child?.stdin.write(JSON.stringify(obj) + "\n") } catch (e) { log("pi write failed", String(e)) } }
  /** 重新同步当前会话文件（扩展内部 newSession 后桥接不会收到通知） */
  syncSessionFile() {
    if (!this.child || this.closed) return
    const gen = this.gen
    this.request("get_state").then((res) => {
      if (gen !== this.gen) return // 旧子进程的迟到回包，别污染新会话
      const data = res?.data || {}
      this.applyModelFromState(data)
      const file = data.sessionFile
      if (!file || file === this.sessionFile) return
      this.sessionFile = file
      if (this.channel === "qq") { state.piSessionFile = file; saveState() }
      log("session file synced", String(file).slice(-48))
    }).catch(() => {})
  }
  applyModelFromState(data) {
    // 看板/switch_model 换过模型后，桥接自己的默认模型也要跟上；
    // 否则 newSession()（换会话、/new、溢出重置）会用启动时的旧模型重开。
    const id = modelIdOfState(data)
    if (this.channel === "qq" && id && id !== this.model) {
      log("session model synced", `${this.model} → ${id}`)
      this.model = id
    }
  }
  /** 切会话前主动问一次当前模型：空闲期间切了模型、还没产生 settle 时也能拿到新值 */
  async refreshModel(timeoutMs = 1500) {
    if (!this.child || this.closed) return
    const gen = this.gen
    try {
      const res = await this.request("get_state", {}, timeoutMs)
      if (gen !== this.gen) return
      this.applyModelFromState(res?.data || {})
    } catch { /* 超时就沿用当前值，别让 /new 卡住 */ }
  }

  request(type, extra = {}, timeoutMs = 30000) {
    if (!this.pendingResponses) this.pendingResponses = new Map()
    const id = `r-${++this.reqId}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pendingResponses.delete(id); reject(new Error(`${type} timeout`)) }, timeoutMs)
      this.pendingResponses.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v) }, reject: (e) => { clearTimeout(timer); reject(e) } })
      this.write({ id, type, ...extra })
    })
  }
  /** 等这一轮结束；超时返回 false */
  waitIdle(ms = 3000) {
    if (!this.running) return Promise.resolve(true)
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms)
      this.idleWaiters.push(() => { clearTimeout(timer); resolve(true) })
    })
  }

  /** 给人看的当前状态：/show 指令和看板都用它 */
  describeBusy() {
    if (!this.running && this.compacting) {
      return `正在整理上下文（压缩这个会话），已经 ${fmtSpan(Date.now() - (this.compactStartedAt || Date.now()))}，这一轮还没开跑。`
    }
    if (!this.running) {
      const idle = this.lastUsed ? Date.now() - this.lastUsed : -1
      return idle >= 0 ? `没在忙。上次动过是 ${fmtSpan(idle)} 前。` : "没在忙。"
    }
    const lines = [`正在忙，这一轮已经跑了 ${fmtSpan(Date.now() - (this.turnStartedAt || Date.now()))}`]
    if (this.currentTool) {
      const arg = toolArgSummary(this.currentTool.args)
      lines.push(`工具：${this.currentTool.name}${arg ? `\n${arg}` : ""}`)
      const spent = Date.now() - (this.currentTool.at || Date.now())
      if (spent > 3000) lines.push(`这个工具已经跑了 ${fmtSpan(spent)}`)
    } else {
      lines.push("在等模型回复")
    }
    return lines.join("\n")
  }

  prompt(text, images = [], timeoutMs = 0) {
    // 同一会话的 prompt 串行排队：agent_settled 会一次性放行所有 idle 等待者，
    // 不排队的话群聊密集时多个 prompt 会同时写入、回复串台
    const run = this.promptChain.then(() => this.promptRaw(text, images, timeoutMs))
    this.promptChain = run.catch(() => {})
    return run
  }

  // timeoutMs = 0：不限时（本地模型慢，等它说完）
  async promptRaw(text, images = [], timeoutMs = 0) {
    this.lastUsed = Date.now()
    this.lastOverflow = false
    this.ackSent = false
    // /new 换会话的 800ms 里进来的消息：等新子进程起来再发，别静默写进空 child
    while (this.stopping && this.switchPromise) {
      try { await this.switchPromise } catch { /* ignore */ }
    }
    if (this.closed || !this.child) this.start()
    if (this.running) {
      await new Promise((resolve) => this.idleWaiters.push(resolve))
    }
    // 等待期间进程可能崩了：重新拉起再写
    if (this.closed || !this.child) this.start()
    this.texts = []
    this.emptyStructured = false
    const wait = new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => { reject(new Error("prompt timeout")) }, timeoutMs) : null
      this.waiters.push({
        resolve: (v) => { if (timer) clearTimeout(timer); resolve(v) },
        reject: (e) => { if (timer) clearTimeout(timer); reject(e) },
      })
    })
    this.write(reqPrompt(undefined, text, images))
    return wait
  }
  overflowMarkerPath() {
    const key = this.channel === "qq" ? "qq" : `group-${this.groupId}`
    return join(ROOT, `context-overflow-${key.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`)
  }
  takeOverflowMarker() {
    const f = this.overflowMarkerPath()
    try {
      if (!existsSync(f)) return false
      const j = JSON.parse(readFileSync(f, "utf8"))
      unlinkSync(f)
      return !!j.at && Date.now() - j.at < 10 * 60_000
    } catch { return false }
  }
  /** 上下文超限：自动换新会话，并把同一条重发一次；其它错误不处理 */
  async promptWithRecovery(text, images = [], timeoutMs = 0) {
    this.overflowReset = false
    // 换会话请求：扩展落标记（空闲 / 上下文预算 / 压缩前），或桥接自己算到空闲到期。
    // 都在这一轮开始前切；如果还有回合在跑，先等它收尾，等不到就这轮先不切，别把在途回合杀掉。
    const canRotate = this.running ? await this.waitIdle(10000) : true
    if (!canRotate) log("session rotate deferred · still running", this.name)
    const rot = canRotate && this.channel === "qq" ? takeRotateMarker() : null
    const idleMs = canRotate && this.channel === "qq" ? idleRefreshMs() : 0
    const lastAt = canRotate && this.channel === "qq" ? sessionLastAt(this.sessionFile) : 0
    const idleDue = idleMs > 0 && qqRefreshEnabled() && lastAt > 0 && Date.now() - lastAt >= idleMs
    const overflow = canRotate ? this.takeOverflowMarker() : false
    if (rot || idleDue || overflow) {
      const why = rot?.reason || (overflow ? "overflow" : "idle")
      const detail = rot?.detail || (idleDue ? `${Math.round((Date.now() - lastAt) / 60000)}m` : "")
      log("session rotate ·", this.name, why, detail)
      await this.newSession()
      // 只有真超限才提示用户；空闲/预算换会话是静默的
      this.overflowReset = !!overflow
    }
    let texts = await this.prompt(text, images, timeoutMs)
    let hit = this.lastOverflow
    if (!hit) {
      // 标记可能比 agent_settled 稍晚落盘
      await sleep(250)
      hit = this.takeOverflowMarker()
    }
    if (!hit) return texts
    this.lastOverflow = false
    this.takeOverflowMarker()
    log("context overflow · reset session and retry", this.name)
    await this.newSession()
    this.overflowReset = true
    texts = await this.prompt(text, images, timeoutMs)
    return texts
  }
  async newSession() {
    // 已经在换会话：等它完成，别把前一个 switchPromise 覆盖掉导致两边都等不到。
    // 用 while：连续多个 /new 时，后一个要等前一个真正完成再开自己的 switch。
    while (this.stopping && this.switchPromise) {
      try { await this.switchPromise } catch { /* ignore */ }
    }
    // 先置 stopping：refreshModel 等待期间子进程若退出，onExit 不会再排一次旧会话的 start()
    this.stopping = true
    this.switchPromise = new Promise((resolve) => { this.switchResolve = resolve })
    try {
      // 空闲期间被切过模型时没有 settle：先问一次，别用旧模型起新会话
      if (this.channel === "qq") await this.refreshModel()
      // 先换代：旧子进程杀掉后晚到的 exit/data 回调全部作废
      this.gen++
      const old = this.child
      this.child = null
      this.closed = true
      try { old?.kill("SIGTERM") } catch { /* ignore */ }
      for (const w of this.waiters.splice(0)) w.reject(new Error("session reset"))
      for (const r of this.idleWaiters.splice(0)) r()
      await sleep(800)
      this.sessionFile = ""
      // 换会话后这些轮次状态必须归零，否则上一轮的「已中断」会吞掉新会话的第一条回复
      this.abortRequested = false
      this.ackSent = false
      this.lastOverflow = false
      this.running = false
      this.compacting = false
      this.compactStartedAt = 0
      this.currentTool = null
      this.texts = []
      this.emptyStructured = false
      delete state.piSessionFile
      // 新会话从零开始：清掉旧的回合时间，否则下一轮又会被判成「空闲到期」
      delete state.lastTurnAt
      // 已经换过会话了：残留的换会话/溢出标记一并清掉，避免下一轮再白换一次
      if (this.channel === "qq") { try { unlinkSync(ROTATE_MARKER) } catch { /* ignore */ } }
      try { unlinkSync(this.overflowMarkerPath()) } catch { /* ignore */ }
      saveState()
    } finally {
      this.stopping = false
      // 这 800ms 里进来的消息会在 promptRaw 里等 switchPromise；先拉起新子进程再放行。
      // start 失败也要 resolve，否则等待中的消息会永远挂着。
      try { this.start() } catch (e) { log("newSession start failed", String(e)) }
      const resolve = this.switchResolve
      this.switchResolve = null
      this.switchPromise = null
      try { resolve?.() } catch { /* ignore */ }
    }
  }
}

/** 启动时恢复会话：如果上次回合已经闲过配置的分钟数，就不 resume 旧文件，直接开新的 */
function resumeSessionFile() {
  const file = String(state.piSessionFile || "")
  if (!file) return ""
  const idle = idleRefreshMs()
  const lastAt = sessionLastAt(file)
  // 旧版本 state 没有 lastTurnAt：如果会话已经很大（升级前那种长会话），直接换新的，
  // 不再把几十 MB 的上下文接回来。
  let legacyHuge = false
  if (!(Number(state.lastTurnAt) > 0)) {
    try { legacyHuge = statSync(file).size > 2 * 1024 * 1024 } catch { legacyHuge = false }
  }
  // 迁移保护不受 refreshQq / idle 开关影响：旧版本没有 lastTurnAt 的大会话必须换掉，
  // 否则升级后第一条消息仍会把几十 MB 上下文接回来。
  if (legacyHuge || (idle > 0 && qqRefreshEnabled() && lastAt > 0 && Date.now() - lastAt >= idle)) {
    log("session stale at startup · new session", legacyHuge ? "legacy huge session" : `${Math.round((Date.now() - lastAt) / 60000)}m`)
    delete state.piSessionFile
    delete state.lastTurnAt
    saveState()
    return ""
  }
  return file
}

const pi = new PiSession({ channel: "qq", name: "qq-chat", sessionFile: resumeSessionFile() })

// ———————————————— typing ————————————————
let typingTimer = null
function startTyping() {
  if (typingTimer) return
  const ping = () => call("set_input_status", { user_id: ownerQQ, event_type: 1 }).catch(() => {})
  ping()
  typingTimer = setInterval(ping, 4000)
  typingTimer.unref?.()
}
function stopTyping() {
  if (typingTimer) { clearInterval(typingTimer); typingTimer = null }
  call("set_input_status", { user_id: ownerQQ, event_type: 0 }).catch(() => {})
}

// ———————————————— 余波 ————————————————
const afterglow = { timer: null, round: 0, seq: 0, userSeq: 0 }
function clearAfterglow() { if (afterglow.timer) { clearTimeout(afterglow.timer); afterglow.timer = null } }
function userReturned() { afterglow.userSeq++; afterglow.round = 0; clearAfterglow(); log("userReturned", afterglow.userSeq) }
function armAfterglow(round) {
  const ag = afterglowCfg()
  if (!ag.enabled || ag.maxRounds <= 0 || round < 1 || round > ag.maxRounds) return
  clearAfterglow()
  afterglow.round = round
  afterglow.seq = afterglow.userSeq
  afterglow.timer = setTimeout(async () => {
    afterglow.timer = null
    const live = afterglowCfg()
    if (!live.enabled || live.maxRounds <= 0 || round > live.maxRounds) { log("afterglow cancelled by config"); return }
    if (privateStopRequested || privateBusy) { log("afterglow skipped · private busy/stopped"); return }
    log("afterglow fire", round, "seq", afterglow.seq, "userSeq", afterglow.userSeq, "running", pi.running)
    if (afterglow.seq !== afterglow.userSeq || pi.running) return
    try {
      startTyping()
      const texts = await pi.promptWithRecovery([
        "【余波】对方还没回你，已经过了一会儿。",
        "不要假装他说话了，也不要重新打招呼。",
        "有真要补的就说一两句；没有就只回 [SILENT]。",
        "直接写正文，不要调用 reach_out。",
      ].join("\n"))
      stopTyping()
      // 生成期间对方回来了：这句余波就作废，别再追着发
      if (afterglow.seq !== afterglow.userSeq) { log("afterglow cancelled · user returned"); return }
      const text = texts.join("\n").trim()
      if (!text || /^\[SILENT\]$/i.test(text)) { afterglow.round = 0; return }
      const sent = await sendPrivate(text)
      // 没发出去就别继续下一拍
      if (sent && afterglow.seq === afterglow.userSeq) armAfterglow(round + 1)
    } catch (e) { log("afterglow failed", String(e)); stopTyping() }
  }, ag.delayMs)
  afterglow.timer.unref?.()
  log("afterglow armed", round, ag.delayMs)
}

/** 扩展写的唤醒（闹钟/心跳起源于这个私聊）：直接在本会话里跑一轮，回复发给他 */
async function wakeFromControl(text, id = "", wakeHint = "") {
  if (!text) return
  // 这是系统唤醒，不是他回话：别让上一轮的余波接着弹，也别让「先应一声」串到这条
  clearAfterglow()
  pi.onAck = null
  try {
    startTyping()
    const texts = await pi.promptWithRecovery(text + wakeHint)
    stopTyping()
    const reply = texts.join("\n").trim()
    if (reply && !/^\[SILENT\]$/i.test(reply)) await sendPrivate(reply)
    log("wake delivered", text.slice(0, 40))
  } catch (e) {
    stopTyping()
    log("wake failed", String(e).slice(0, 200))
    // 没跑成：回落到后台窗口，总比无声消失好
    wakeFallbackToHome({ id, text })
  }
}

// ———————————————— 私聊 ————————————————
/** 下载一条消息的附件；预算跨多条消息共用，避免合并时爆量 */
async function prepareIncoming(msg, budget = MAX_TOTAL_BYTES) {
  const text = textOf(msg)
  const media = mediaParts(msg)
  const attachments = []
  lastAttachmentIssue = ""
  let remain = budget
  for (const item of media) {
    if (privateStopRequested) break
    const cap = item.type === "image" ? MAX_IMAGE_BYTES : item.type === "voice" ? MAX_VOICE_BYTES : MAX_FILE_BYTES
    const max = Math.min(cap, remain)
    if (max <= 0) break
    const got = await fetchAttachment(item, max)
    if (!got) continue
    let size = 0
    try { size = statSync(got.path).size } catch { /* ignore */ }
    if (size > remain) { try { unlinkSync(got.path) } catch { /* ignore */ } continue }
    remain -= size
    attachments.push({ ...got, type: item.type })
  }
  return { text, media, attachments, remain, issue: lastAttachmentIssue }
}
function summarizeAttachments(attachments, media, maxImages = Infinity) {
  const imageAtts = attachments.filter((a) => a.type === "image")
  const take = Number.isFinite(maxImages) ? Math.max(0, maxImages) : imageAtts.length
  const images = imageAtts.slice(0, take).map((a) => imagePayload(a.path))
  const imagePaths = imageAtts.map((a) => a.path)
  const silkVoices = attachments.filter((a) => a.unsupported === "silk")
  const describe = (a) => a.type === "image" ? `[图片 ${basename(a.path)}]`
    : a.type === "voice"
      ? (a.unsupported === "silk" ? `[语音 ${basename(a.path)}：SILK 格式，本机解不了，听不到]` : `[语音 ${basename(a.path)}：${a.path}]`)
      : `[文件 ${basename(a.path)}：${a.path}]`
  const imgNote = imageAtts.length
    ? (images.length === imageAtts.length ? "图片已附在请求里。" : images.length ? "部分图片已附在请求里，其余路径见下面的补充说明。" : "图片路径见下面的补充说明。")
    : ""
  const noteTail = silkVoices.length
    ? `SILK 语音听不了：可以自己往插件 venv 装解码器（${join(ROOT, "venv/bin/python")} -m pip install pilk），装好让他重发一次；装不了就直说没听清。${imgNote}其它文件路径可直接用 read 工具读。`
    : `${imgNote}语音可以用 perceive({ path: "…", kind: "audio" }) 听，文件路径可直接用 read 工具读。`
  const notes = attachments.length
    ? `\n（对方发来 ${attachments.length} 个附件：${attachments.map(describe).join("、")}；${noteTail}）`
    : (media.length ? `\n（对方发了 ${media.length} 个附件，但都没下载下来。）` : "")
  return { images, imagePaths, notes }
}
/** AI 处理期间收到的私聊：只缓冲，不各自起一轮，避免过时回复 */
const privatePending = []
/** 主人按了 /stop：这一轮结束后不要复核、不要继续派发积压；下一条真实消息来了再清掉 */
let privateStopRequested = false
/** /new 的代数：在途的复核/发送发现代数变了就丢弃，避免旧消息跑到新会话里 */
let privateEpoch = 0
function bufferPrivate(msg) {
  userReturned() // 任何私聊（包括纯表情）都算她回来了：取消上一轮的余波
  const text = textOf(msg)
  const media = mediaParts(msg)
  if (!text && !media.length) return
  privatePending.push({ msg, at: Date.now() })
  const cap = Math.max(coalesceCfg().maxMessages * 2, 50)
  while (privatePending.length > cap) privatePending.shift()
  log("private buffered", text.slice(0, 50), privatePending.length)
}
/** 把忙时攒下的几条消息包成一次「投递复核」；有旧回复时只提示它还没发出去，不重复贴正文 */
async function buildPendingPrompt(batch, hasOld, oldTexts = [], mainText = "") {
  const cfg = coalesceCfg()
  const turnStart = Number(pi.turnStartedAt || 0)
  const ts = (x) => Number(x.msg.time) > 0 ? Number(x.msg.time) * 1000 : Number(x.at || 0)
  let take = [...batch].sort((a, b) => ts(a) - ts(b))
  let dropped = 0
  if (take.length > cfg.maxMessages) {
    dropped = take.length - cfg.maxMessages
    take = take.slice(-cfg.maxMessages)
  }
  let budget = MAX_TOTAL_BYTES
  let imageSlots = 6
  const images = []
  const extraImages = []
  const lines = []
  for (const item of take) {
    if (privateStopRequested) return null
    const prep = await prepareIncoming(item.msg, budget)
    budget = prep.remain
    const d = Number(item.msg.time) > 0 ? new Date(Number(item.msg.time) * 1000) : new Date(item.at || Date.now())
    const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
    const early = turnStart && ts(item) < turnStart ? "（更早）" : ""
    if (!prep.text && !prep.attachments.length) {
      if (prep.media.length) lines.push(`${lines.length + 1}. [${hm}]${early} （附件没下载下来）`)
      continue
    }
    const sum = summarizeAttachments(prep.attachments, prep.media, imageSlots)
    imageSlots -= sum.images.length
    images.push(...sum.images)
    for (const p of sum.imagePaths.slice(sum.images.length)) extraImages.push(p)
    lines.push(`${lines.length + 1}. [${hm}]${early} ${prep.text || "（只有附件，没有文字）"}${sum.notes}`)
  }
  if (!lines.length) return null
  const first = take[0]
  const header = `[私聊｜${nameOf(first.msg)}（QQ ${first.msg.user_id}）] `
  const mainOne = String(mainText || "").replace(/\s+/g, " ").trim().slice(0, 500)
  const oldOne = hasOld ? oldTexts.join(" ").replace(/\s+/g, " ").trim().slice(0, 800) : ""
  const ctx = [mainOne ? `上一条用户消息：「${mainOne}」` : "上一条是附件消息", oldOne ? `你上一条未发出的回复：「${oldOne}」` : ""].filter(Boolean).join("；")
  const lead = `（投递复核：${ctx}；对方在你处理上一条消息期间或之前又发来下面几条。）`
  const tail = hasOld
    ? "（投递复核：你上一条回复已经生成但还没有发到 QQ。请结合这些新消息，输出最终要发到 QQ 的内容：可以沿用/补充刚才的回复，也可以重写；不要解释这个过程，不要调用 reach_out；有新消息时不要用 [SILENT] 当默认。）"
    : "（投递复核：请直接回复这些消息；不要解释这个过程，不要调用 reach_out；有新消息时不要用 [SILENT] 当默认。）"
  const droppedNote = dropped ? `\n（投递复核：前面还有 ${dropped} 条更早的消息已折叠，只看了最近 ${take.length} 条。）` : ""
  const extraNote = extraImages.length ? `\n（投递复核：还有 ${extraImages.length} 张图片没附在请求里：${extraImages.join("、")}）` : ""
  return { prompt: `${header}${lead}\n${lines.join("\n")}${droppedNote}${extraNote}\n${tail}`, images, dropped }
}
async function reviewWithPending(initialTexts, epoch, mainText) {
  const cfg = coalesceCfg()
  let texts = initialTexts
  let droppedTotal = 0
  const cancelled = () => epoch !== privateEpoch
  for (let round = 0; round < cfg.maxRounds; round++) {
    if (privateStopRequested) break
    if (cancelled()) return { texts: initialTexts, cancelled: true, dropped: droppedTotal }
    if (!privatePending.length) break
    await sleep(cfg.graceMs)
    if (privateStopRequested) break
    if (cancelled()) return { texts: initialTexts, cancelled: true, dropped: droppedTotal }
    const batch = privatePending.splice(0)
    if (!batch.length) break
    const hasOld = texts.some((t) => String(t).trim() && !/^\[SILENT\]$/i.test(String(t).trim()))
    const prepared = await buildPendingPrompt(batch, hasOld, texts, mainText)
    if (!prepared) {
      if (privateStopRequested) { privatePending.unshift(...batch); break }
      continue
    }
    droppedTotal += prepared.dropped || 0
    if (privateStopRequested) { privatePending.unshift(...batch); break }
    if (cancelled()) return { texts: initialTexts, cancelled: true, dropped: droppedTotal }
    log("private review", `batch=${batch.length}`, `images=${prepared.images.length}`, `round=${round + 1}`)
    try {
      texts = await pi.promptWithRecovery(prepared.prompt, prepared.images)
    } catch (e) {
      log("private review failed", String(e).slice(0, 200))
      if (privateStopRequested) { privatePending.unshift(...batch); break }
      if (cancelled()) return { texts: initialTexts, cancelled: true, dropped: droppedTotal }
      try {
        // 复核失败：丢掉旧草稿，按普通新消息重答一次
        const fresh = await buildPendingPrompt(batch, false, [], mainText)
        if (!fresh) continue
        if (privateStopRequested) { privatePending.unshift(...batch); break }
        if (cancelled()) return { texts: initialTexts, cancelled: true, dropped: droppedTotal }
        texts = await pi.promptWithRecovery(fresh.prompt, fresh.images)
      } catch (e2) {
        log("private review fallback failed", String(e2).slice(0, 200))
        // 失败的消息放回队首，下一条真实消息来了还能继续复核，别静默丢
        privatePending.unshift(...batch)
        return { texts: [], failed: true, batch, dropped: droppedTotal }
      }
    }
    if (privateStopRequested) break
    if (cancelled()) return { texts: initialTexts, cancelled: true, dropped: droppedTotal }
  }
  return { texts, failed: false, dropped: droppedTotal }
}
async function handlePrivateNow(msg) {
  if (Number(msg.user_id) !== ownerQQ) return true
  userReturned() // 纯表情/空消息也算她回来了，先取消余波
  const epoch = privateEpoch
  // 没有文字也没有可下载附件：直接忽略，别误报「附件没下载下来」
  if (!textOf(msg) && !mediaParts(msg).length) return true
  const { text, media, attachments, issue } = await prepareIncoming(msg)
  if (privateStopRequested || epoch !== privateEpoch) return false
  if (!text && !attachments.length) {
    const hasVoice = media.some((m) => m.type === "voice")
    const tip = issue === "too_large"
      ? (hasVoice ? "（语音太大了：上限 20MB，发短一点的。）" : "（图片太大了：单张上限 8MB，缩一下或截小一点再发；装了 imagemagick 或 ffmpeg 的话我会自动缩。）")
      : hasVoice ? "（语音没下载下来，再发一次试试？）" : "（附件没下载下来，再发一次试试？）"
    await call("send_private_msg", { user_id: ownerQQ, message: tip }).catch(() => {})
    return true
  }
  const { images, notes } = summarizeAttachments(attachments, media)
  /** 读主动发送流水：对方隔很久才回时，让会话知道「我之前发过什么」 */
function recentProactiveNote(hours = 12, max = 5) {
  try {
    const dir = join(WORLD, "proactive")
    if (!existsSync(dir)) return ""
    const since = Date.now() - hours * 3600_000
    const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort().slice(-2)
    const items = []
    for (const f of files) {
      for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
        if (!line.trim()) continue
        let rec
        try { rec = JSON.parse(line) } catch { continue }
        const t = Date.parse(rec.t || "")
        if (!Number.isFinite(t) || t < since) continue
        items.push(rec)
      }
    }
    if (!items.length) return ""
    const label = (k) => (k === "image" ? "图片" : k === "voice" ? "语音" : k === "file" ? "文件" : k)
    const lines = items.slice(-max).map((r) => {
      const d = new Date(r.t)
      const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
      // 只做展示清洗；这些内容已经发到 QQ，对方看得到，云端读到不算新增泄露
      const body = r.kind === "reach"
        ? String(r.text || "").slice(0, 60).replace(/\s+/g, " ")
        : `[${label(r.kind)}] ${String(r.name || "").slice(0, 40)}${r.text ? `：${String(r.text).slice(0, 40).replace(/\s+/g, " ")}` : ""}`
      return `  ${hm} ${body}`
    })
    return `（你最近主动给他发过：\n${lines.join("\n")}\n）\n`
  } catch { return "" }
}

  const proactive = recentProactiveNote()
  const annotated = `[私聊｜${nameOf(msg)}（QQ ${msg.user_id}）] ${text || "（只有附件，没有文字）"}${notes}\n${proactive}${otherWindowsNote(WORLD)}\n（这是 QQ 私聊：按 system 里的规则回复；直接写正文，不要调用 reach_out。）`
  log("private in", text.slice(0, 60), "attachments", attachments.length)
  startTyping()
  // 她调工具前先应一声，就把那句立刻发出去；她闷头调工具就不代发，安静等结果
  let acked = false
  pi.onAck = (ack) => {
    if (acked) return
    const t = String(ack || "").trim()
    if (!t) return
    acked = true
    void sendPrivate(t)
  }
  let overflowNote = ""
  const takeOverflow = () => {
    if (!pi.overflowReset) return
    pi.overflowReset = false
    if (!overflowNote) overflowNote = pi.lastOverflow
      ? "上下文超了，开了新会话还是没接上，再发一次试试？"
      : "上下文超了，我开了个新会话，这条重新接上来了。"
  }
  try {
    if (privateStopRequested || epoch !== privateEpoch) { stopTyping(); return false }
    let texts = await pi.promptWithRecovery(annotated, images)
    takeOverflow()
    if (privateStopRequested || epoch !== privateEpoch) { stopTyping(); return false }
    const cfg = coalesceCfg()
    if (cfg.enabled && cfg.maxRounds > 0 && privatePending.length) {
      pi.onAck = null // 复核轮的工具前奏不代发，只发最终那份
      const r = await reviewWithPending(texts, epoch, text)
      texts = r.texts
      takeOverflow()
      if (r.cancelled || privateStopRequested || epoch !== privateEpoch) { stopTyping(); return false }
      if (r.dropped) {
        await sendPrivate(`（你前面还有 ${r.dropped} 条更早的消息折叠了，我只看了最近 ${cfg.maxMessages} 条。）`)
      }
      if (r.failed) {
        stopTyping()
        const n = privatePending.length
        await sendPrivate(n
          ? `（刚才没接上，你后面 ${n} 条我先记着了，下一条消息一起回。）`
          : "（刚才没接上，你后面几条我看到了，再发一次试试？）")
        return false
      }
    }
    if (privateStopRequested || epoch !== privateEpoch) { stopTyping(); return false }
    stopTyping()
    if (overflowNote) await sendPrivate(overflowNote)
    const reply = texts.join("\n").trim()
    const replied = !!reply && !/^\[SILENT\]$/i.test(reply)
    if (replied) await sendPrivate(reply)
    if (state.reachBuffer && state.reachBuffer.length) {
      const buffered = state.reachBuffer.splice(0)
      for (const line of buffered) await sendPrivate(line)
      saveState()
    }
    // 她选择 [SILENT] 就别 arm 余波：那不是「对方没回」，是她不想接
    const ag = afterglowCfg()
    if (replied && ag.enabled && ag.maxRounds > 0) armAfterglow(1)
    return true
  } catch (e) {
    stopTyping()
    const err = String(e)
    log("private prompt failed", err)
    if (privateStopRequested || epoch !== privateEpoch) return false
    const n = privatePending.length
    const watchdog = /watchdog timeout/i.test(err)
    // /new 换会话属于正常中止；watchdog 已经发过「卡住了」，n=0 时别再重复
    if (!/session reset/i.test(err) && !(watchdog && !n)) {
      await sendPrivate(n
        ? `（刚才那轮没跑完，你后面 ${n} 条我先记着了，下一条消息一起回。）`
        : "（我这边暂时没接上，稍后再发一次试试）")
    }
    return false
  } finally {
    pi.onAck = null
  }
}

let privateChain = Promise.resolve()
let privateBusy = false
function handlePrivate(msg) {
  // 指令不进串行链：正卡在一轮里的时候，/show /stop 也得能用
  const cmd = String(textOf(msg) || "").trim().toLowerCase()
  if (cmd === "/show" || cmd === "/stop" || cmd === "/new") return handleOwnerCommand(msg, cmd)
  if (Number(msg.user_id) !== ownerQQ) return Promise.resolve()
  // 新的一条真实消息：上一轮的 /stop 到此为止，允许之后的复核继续处理积压
  privateStopRequested = false
  const cfg = coalesceCfg()
  if (!cfg.enabled) {
    // 关掉合并：保持原来的逐条排队
    const run = privateChain.then(() => handlePrivateNow(msg)).catch((e) => log("handle private failed", String(e)))
    privateChain = run.catch(() => {})
    return run
  }
  // 忙时只缓冲；等这一轮（含复核）结束后再一起处理
  if (privateBusy) { bufferPrivate(msg); return Promise.resolve() }
  privateBusy = true
  const myEpoch = privateEpoch
  const run = privateChain.then(async () => {
    let ok = false
    try {
      ok = await handlePrivateNow(msg)
    } catch (e) {
      log("handle private failed", String(e))
    } finally {
      privateBusy = false
      // 复核轮数用完后还有积压：接着起下一轮，别把消息丢了。
      // /new 让代数变了也算：旧流程作废，但旧流程期间收到的新消息要接上。
      if ((ok || privateEpoch !== myEpoch) && coalesceCfg().enabled && privatePending.length) {
        const next = privatePending.shift()
        setTimeout(() => { void handlePrivate(next.msg) }, 0)
      }
    }
  })
  privateChain = run.catch(() => {})
  return run
}

/** 主人指令：/show 看她在干嘛，/stop 中断当前轮，/new 开新会话 */
async function handleOwnerCommand(msg, cmd) {
  if (Number(msg.user_id) !== Number(ownerQQ)) return
  const reply = (text) => call("send_private_msg", { user_id: ownerQQ, message: text }).catch(() => {})
  if (cmd === "/new") {
    privateEpoch++
    privatePending.length = 0
    privateStopRequested = false
    await pi.newSession()
    await reply("新对话已开。")
    return
  }
  if (cmd === "/show") {
    await reply(!pi.running && pi.compacting
      ? pi.describeBusy()
      : !pi.running && privateBusy ? "正在整理你刚发的几条消息（投递复核）。" : pi.describeBusy())
    return
  }
  if (cmd === "/stop") {
    // grace / 复核等待期间 pi.running 可能是 false，但这边还有待处理的积压
    if (!pi.running && pi.compacting) {
      privateStopRequested = true
      await reply(privateBusy
        ? "正在整理上下文（压缩会话），压缩本身停不了；等它走完，刚发的那条就不回了。"
        : "正在整理上下文（压缩会话），压缩本身停不了；这一轮跑完我再说。")
      return
    }
    if (!pi.running && !privateBusy) { await reply("没在忙，不用停。"); return }
    privateStopRequested = true
    if (!pi.running) { await reply("好，停了。"); return }
    log("owner stop · abort current turn")
    pi.abortRequested = true
    pi.write(reqAbort())
    let ok = await pi.waitIdle(3000)
    if (!ok) {
      pi.write(reqAbortBash())
      ok = await pi.waitIdle(4000)
    }
    await reply(ok ? "已停下。" : "中断发出去了，还没停住；再发一次 /stop 试试。")
  }
}

// ———————————————— 群聊（基础版） ————————————————
const groupSessions = new Map()
const groupBuffers = new Map()
function getGroupSession(groupId) {
  const key = String(groupId)
  let s = groupSessions.get(key)
  if (!s) {
    s = new PiSession({ channel: "group", groupId: key, name: `qq-group-${key}` })
    s.start()
    groupSessions.set(key, s)
  }
  return s
}
function isAtBot(msg) {
  return messageParts(msg).some((p) => p?.type === "at" && String(p?.data?.qq) === String(msg.self_id))
}
function groupTrigger(msg, text) {
  const kws = Array.isArray(groupCfg().keywords) ? groupCfg().keywords : []
  return isAtBot(msg) || kws.some((k) => String(k).trim() && text.includes(String(k).trim())) || /小铃|铃儿|@铃/.test(text)
}
const groupStates = new Map()
function groupState(key) {
  let st = groupStates.get(key)
  if (!st) { st = { lastReplyAt: 0, replies: [] }; groupStates.set(key, st) }
  return st
}
async function handleGroup(msg) {
  if (!groupCfg().enabled) return
  if (Number(msg.user_id) === Number(msg.self_id)) return
  const groupId = Number(msg.group_id)
  if (!groupId) return
  const text = textOf(msg)
  // 群里的图片和文件都收：图片进请求，文件落 tmp 后把路径给模型；群里没有 perceive，语音先不进
  const media = mediaParts(msg).filter((m) => m.type !== "voice")
  if (!text && !media.length) return
  const key = String(groupId)
  const buf = groupBuffers.get(key) || []
  const trigger = groupTrigger(msg, text)
  const mediaLabel = media.some((m) => m.type === "image") ? "[图片]" : "[文件]"
  buf.push({ sender: nameOf(msg), text: text || mediaLabel, media, trigger, at: Date.now() })
  // 群一直刷屏时防抖会一直重置，缓冲必须有上限；优先丢普通消息，别把 @ 点名挤掉
  while (buf.length > 50) {
    const idx = buf.findIndex((m) => !m.trigger)
    if (idx >= 0) buf.splice(idx, 1)
    else buf.shift()
  }
  log("group in", key, nameOf(msg), trigger ? "T" : "-", (text || "[图片]").slice(0, 40))
  groupBuffers.set(key, buf)
  if (buf.timer) clearTimeout(buf.timer)
  buf.timer = setTimeout(async () => {
    // 整个回调兜底：附件下载失败 / 判官异常都不能把桥接进程带走
    try {
    const current = groupBuffers.get(key) || []
    const batch = current.splice(0)
    // 清掉定时器标记，否则闲置回收会一直以为“还有防抖中的消息”
    current.timer = null
    if (!batch.length) return
    const st = groupState(key)
    const now = Date.now()
    const triggered = batch.some((m) => m.trigger)
    const cooldown = Number(groupCfg().cooldownMs ?? 8000)
    if (!triggered && cooldown > 0 && now - st.lastReplyAt < cooldown) { log("group cooldown"); return }
    const cap = Number(groupCfg().maxPer10Min ?? 0)
    st.replies = st.replies.filter((t) => now - t < 600000)
    if (!triggered && cap > 0 && st.replies.length >= cap) { log("group rate limit"); return }
    if (!triggered && Math.random() >= (groupCfg().interjectChance ?? 0.05)) { log("group skip probability"); return }
    const judge = await judgeGroup(key, batch)
    if (judge !== "REPLY") { log("judge SKIP"); return }
    const images = []
    const files = []
    const groupFileCap = Number(groupCfg().maxFileBytes) || DEFAULT_GROUP_FILE_BYTES
    const groupBatchCap = Number(groupCfg().maxBatchBytes) || DEFAULT_GROUP_BATCH_BYTES
    let budget = Math.min(MAX_TOTAL_BYTES, groupBatchCap)
    for (const m of batch) {
      for (const item of m.media || []) {
        const isImage = item.type === "image"
        const got = await fetchAttachment(item, Math.min(isImage ? MAX_IMAGE_BYTES : groupFileCap, budget), key)
        if (!got) continue
        let size = 0
        try { size = statSync(got.path).size } catch { /* ignore */ }
        if (size > budget) { try { unlinkSync(got.path) } catch { /* ignore */ } continue }
        budget -= size
        if (isImage) images.push(imagePayload(got.path))
        else files.push(got.path)
      }
    }
    const session = getGroupSession(key)
    const fileNote = files.length
      ? `\n（群友发来文件：${files.map((p) => `${basename(p)} → ${p}`).join("、")}；路径可直接用 read 工具读。）`
      : ""
    const prompt = `[群聊｜群号 ${key}]\n最近消息：\n${batch.map((m) => `${m.sender}：${m.text}`).join("\n")}${fileNote}\n（这是 QQ 群聊：按 system 里的群聊规则回复；不适合接就只回 [SILENT]。）`
    try {
      const texts = await session.promptWithRecovery(prompt, images)
      const reply = texts.join("\n").trim()
      if (reply && !/^\[SILENT\]$/i.test(reply)) {
        const ok = await sendGroup(key, reply)
        if (ok) { st.lastReplyAt = Date.now(); st.replies.push(Date.now()) }
      }
    } catch (e) { log("group prompt failed", String(e)) }
    } catch (e) {
      log("group batch failed", String(e))
    }
  }, 3000)
}

function judgeGroup(groupId, batch) {
  return new Promise((resolve) => {
    const prompt = ["你是群聊读空气判断器。只输出 REPLY 或 SKIP。", `群号：${groupId}`, "最近消息：", ...batch.map((m) => `${m.sender}：${m.trigger ? "【@/点名】" : ""}${m.text}`), "规则：@/点名/关键词倾向 REPLY；闲聊/广告/敏感 SKIP。"].join("\n")
    // 判官用在线模型（更快）：配了 models.cloud 就用它
    const judgeModel = CLOUD_MODEL || MODEL
    const child = spawn(PI_BIN, ["-p", "--model", judgeModel, "--no-session", "--no-skills", "--no-prompt-templates", "--no-extensions", "--no-context-files", "--no-tools", "--system-prompt", "你是群聊读空气判断器，只输出 REPLY 或 SKIP。"], { cwd: WORLD, env: { ...process.env, TZ }, stdio: ["pipe", "pipe", "ignore"] })
    let out = ""
    const timer = setTimeout(() => { try { child.kill("SIGKILL") } catch { /* ignore */ } resolve("SKIP") }, 45000)
    child.stdout.on("data", (d) => { out += String(d) })
    child.on("close", () => { clearTimeout(timer); resolve(/REPLY/i.test(out) && !/SKIP/i.test(out) ? "REPLY" : "SKIP") })
    child.on("error", () => { clearTimeout(timer); resolve("SKIP") })
    // 必须 end()：pi -p 要等 stdin EOF 才会开始跑
    child.stdin.end(prompt + "\n")
  })
}

/** 群会话闲置回收：默认 2 小时没说话就停掉子进程；群里再有人说话会自动重开 */
function cleanupGroupSessions() {
  const idleMs = Math.max(10, Number(groupCfg().sessionIdleMinutes) || 120) * 60_000
  const now = Date.now()
  for (const [key, s] of groupSessions) {
    if (s.running) continue // 正在生成就别动
    const pending = groupBuffers.get(key)
    // timer 在回调开头会置空，所以这里同时看 timer 和积压都不会误判
    if (pending?.timer || pending?.length) continue
    if (now - (s.lastUsed || 0) < idleMs) continue
    s.destroy()
    groupSessions.delete(key)
    groupBuffers.delete(key)
    groupStates.delete(key)
    log("group session recycled", key)
  }
}

// ———————————————— outbox ————————————————
function outboxFile(day) { return join(OUTBOX_DIR, `${day}.jsonl`) }
function recentDays(n) { const out = []; for (let i = n - 1; i >= 0; i--) { const d = new Date(); d.setDate(d.getDate() - i); out.push(dayOf(d)) } return out }
async function sendOutboxMedia(item) {
  let file = String(item.path || "")
  if (!file || !existsSync(file)) { log("outbox media missing", file); return { ok: false } }
  const real = (() => { try { return realpathSync(file) } catch { return "" } })()
  if (!real) return { ok: false }
  const allowed = [join(WORLD, "room"), join(WORLD, "表情包"), join(WORLD, "语音"), join(WORLD, "tmp")].map((d) => { try { return realpathSync(d) } catch { return d } })
  if (!allowed.some((d) => real === d || real.startsWith(d + sep))) return { ok: false }
  const size = statSync(real).size
  const kind = item.mediaType || (/\.(png|jpe?g|gif|webp|bmp)$/i.test(real) ? "image" : /\.(mp3|wav|silk|amr|ogg|m4a)$/i.test(real) ? "voice" : "file")
  if (kind === "file" && size > 20 * 1024 * 1024) return { ok: false }
  if (kind !== "file" && size > 8 * 1024 * 1024) return { ok: false }
  const b64 = readFileSync(real).toString("base64")
  const target = item.target || { kind: "private" }
  const isGroup = target.kind === "group" && target.id
  if (isGroup && kind === "file") return { ok: false }
  const send = (message) => isGroup ? call("send_group_msg", { group_id: Number(target.id), message }, 60000) : call("send_private_msg", { user_id: ownerQQ, message }, 60000)
  const caption = String(item.text || "").slice(0, 500)
  const segments = []
  if (caption) segments.push({ type: "text", data: { text: caption } })
  if (kind === "image") segments.push({ type: "image", data: { file: `base64://${b64}` } })
  else if (kind === "voice") segments.push({ type: "record", data: { file: `base64://${b64}` } })
  else segments.push({ type: "file", data: { file: `base64://${b64}`, name: item.name || basename(real) } })
  try {
    await send(segments)
    log("sent media", kind, item.name || basename(real), caption.slice(0, 30))
    return { ok: true }
  } catch (e) {
    const msg = String(e)
    // 语音段被实现拒绝：私聊退成文件（群聊不退）
    if (kind === "voice" && !isGroup && !/ws not ready|timeout|fetch failed|ECONN|socket/i.test(msg)) {
      try {
        await send([{ type: "file", data: { file: `base64://${b64}`, name: item.name || basename(real) } }])
        log("voice fallback to file", item.name || basename(real))
        return { ok: true }
      } catch (e2) { log("voice fallback failed", String(e2)) }
    }
    log("send media failed", msg)
    return { ok: false, retryable: /ws not ready/i.test(msg) }
  }
}
let lastOutboxPrune = 0
async function pollOutboxNow() {
  // 每天几次把 7 天前的 outbox 文件清掉，别一直堆
  if (Date.now() - lastOutboxPrune > 6 * 3600_000) {
    lastOutboxPrune = Date.now()
    try {
      const cutoff = Date.now() - 7 * 86400_000
      for (const f of readdirSync(OUTBOX_DIR)) {
        if (!f.endsWith(".jsonl")) continue
        if (statSync(join(OUTBOX_DIR, f)).mtimeMs < cutoff) unlinkSync(join(OUTBOX_DIR, f))
      }
    } catch { /* ignore */ }
  }
  const freshState = !state.outbox
  const offsets = state.outbox || (state.outbox = { offsets: {}, since: new Date().toISOString() })
  // 只有全新状态才把 since 定在“现在”（防首次启动把当天旧条目整段重发）；
  // 从没有 since 的旧状态升级时留空 = 不跳过，宁可补发也别漏。
  if (!offsets.since && !freshState) offsets.since = ""
  if (freshState) saveState()
  const sinceMs = Date.parse(offsets.since || "") || 0
  for (const day of recentDays(3)) {
    const file = outboxFile(day)
    if (!existsSync(file)) continue
    const buf = readFileSync(file)
    let offset = offsets.offsets[day]
    let skipBefore = 0
    if (offset === undefined) {
      if (day === dayOf()) {
        // 状态丢了：今天从头补，但只发 since 之后写的，避免把已发过的整段重发
        offset = 0
        skipBefore = sinceMs
      } else {
        // 更早的日子不补历史，只记到文件尾
        offsets.offsets[day] = buf.length
        saveState()
        continue
      }
      offsets.offsets[day] = 0
      saveState()
    }
    if (buf.length <= offset) continue
    const lines = buf.subarray(offset).toString("utf8").split("\n")
    lines.pop()
    let consumed = 0
    for (const line of lines) {
      const bytes = Buffer.byteLength(line + "\n")
      if (!line.trim()) { consumed += bytes; continue }
      let item
      try { item = JSON.parse(line) } catch { consumed += bytes; continue }
      if (skipBefore && Date.parse(String(item.t || "")) < skipBefore) { consumed += bytes; continue }
      if (item.kind === "media") {
        const sent = await sendOutboxMedia(item)
        if (sent.ok || !sent.retryable) consumed += bytes
        else break
      } else if (item.kind === "reach" && item.text) {
        if (pi.running) { state.reachBuffer = [...(state.reachBuffer || []), item.text]; consumed += bytes; continue }
        const ok = await sendPrivate(item.text)
        if (ok) consumed += bytes; else break
      } else consumed += bytes
    }
    if (consumed > 0) { offsets.offsets[day] = offset + consumed; saveState() }
  }
}

let outboxBusy = false
/** 忙的时候 reach_out 会先存进 reachBuffer；空闲下来要有东西把它送出去，不能只等下一句私聊 */
async function flushReachBuffer() {
  if (pi.running) return
  const buf = Array.isArray(state.reachBuffer) ? state.reachBuffer : []
  if (!buf.length) return
  const lines = buf.splice(0)
  for (let i = 0; i < lines.length; i++) {
    const ok = await sendPrivate(lines[i])
    if (!ok) {
      state.reachBuffer = lines.slice(i).concat(state.reachBuffer || [])
      saveState()
      return
    }
  }
  saveState()
}
async function pollOutbox() {
  if (outboxBusy) return
  outboxBusy = true
  try {
    await pollOutboxNow()
    await flushReachBuffer()
  } finally { outboxBusy = false }
}

// ———————————————— 当前状态 / 看板中断 ————————————————
const BUSY_FILE = join(ROOT, "busy-qq.json")
/** 忙的起点只定一次：进程每 2 秒重写一次文件，重算的话秒表永远停在 0～2 秒 */
let busySince = 0
function writeBusy() {
  try {
    const st = busyState(busySince, {
      running: pi.running,
      privateBusy,
      compacting: pi.compacting,
      turnStartedAt: pi.turnStartedAt,
      compactStartedAt: pi.compactStartedAt,
    })
    busySince = st.busy ? st.since : 0
    const data = st.busy
      ? {
          running: true,
          since: st.since,
          phase: st.phase,
          tool: pi.running && pi.currentTool ? { name: pi.currentTool.name, args: toolArgSummary(pi.currentTool.args), at: pi.currentTool.at } : null,
          updated: new Date().toISOString(),
        }
      : { running: false, updated: new Date().toISOString() }
    writeJson(BUSY_FILE, data)
  } catch { /* ignore */ }
}

const BRIDGE_SEEN = join(ROOT, ".control-seen-bridge.json")
let bridgeSeen = (() => { try { return JSON.parse(readFileSync(BRIDGE_SEEN, "utf8")) } catch { return {} } })()
function saveBridgeSeen() {
  try {
    const keys = Object.keys(bridgeSeen)
    if (keys.length > 5000) for (const k of keys.slice(0, keys.length - 4000)) delete bridgeSeen[k]
    writeFileSync(BRIDGE_SEEN, JSON.stringify(bridgeSeen))
  } catch { /* ignore */ }
}

async function abortFromBoard(id) {
  const ackDir = join(ROOT, "control-acks")
  const ack = (ok, msg) => {
    try {
      mkdirSync(ackDir, { recursive: true, mode: 0o700 })
      writeFileSync(join(ackDir, `${id}-qq.json`), JSON.stringify({ ok, msg }))
    } catch { /* ignore */ }
  }
  if (!pi.running && pi.compacting) {
    privateStopRequested = true
    ack(true, privateBusy
      ? "正在整理上下文（压缩会话），压缩本身停不了；等它走完，刚才那条就不回了"
      : "正在整理上下文（压缩会话），压缩本身停不了；这一轮跑完再收尾")
    return
  }
  if (!pi.running && !privateBusy) { ack(true, "本来就没在忙"); return }
  privateStopRequested = true
  if (!pi.running) { ack(true, "已停下，正在整理的消息不回了"); return }
  log("board abort · requested")
  pi.abortRequested = true
  pi.write(reqAbort())
  let ok = await pi.waitIdle(3000)
  if (!ok) {
    pi.write(reqAbortBash())
    ok = await pi.waitIdle(4000)
  }
  ack(ok, ok ? "已中断当前轮" : "中断发出去了，但这一轮还没停住")
}

// 静默看门狗：一轮超过 idleTimeoutSec 没有任何事件，就认定卡死，掐掉重来
let watchdogBusy = false
async function idleWatchdog() {
  // 压缩上下文可能长时间不吐事件，别当成卡死掐掉
  if (watchdogBusy || !pi.running || pi.compacting || !idleTimeoutSec) return
  const since = pi.lastEventAt || pi.turnStartedAt || Date.now()
  const idle = Date.now() - since
  if (idle < idleTimeoutSec * 1000) return
  watchdogBusy = true
  try {
    log("watchdog · idle", Math.round(idle / 1000), "s · abort current turn")
    pi.abortRequested = true
    pi.write(reqAbort())
    let ok = await pi.waitIdle(3000)
    if (!ok) {
      pi.write(reqAbortBash())
      ok = await pi.waitIdle(4000)
    }
    if (!ok) {
      // 彻底卡死：reject 排队者、清掉中断标记，然后真的把子进程杀掉重拉
      // （只清内存状态不杀进程的话，下一条消息要么被 abortRequested 吞掉，要么永远等不到事件）
      for (const w of pi.waiters.splice(0)) {
        try { w.reject(new Error("watchdog timeout")) } catch { /* ignore */ }
      }
      pi.abortRequested = false
      pi.running = false
      pi.currentTool = null
      if (pi.child) {
        try { pi.child.kill("SIGKILL") } catch { /* ignore */ }
      } else {
        pi.start()
      }
    }
    await sendPrivate(`刚才那轮卡住了（${fmtSpan(idle)}没动静），我掐了重来。`)
  } catch (e) {
    log("watchdog failed", String(e))
  } finally {
    watchdogBusy = false
  }
}

const controlDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`

/** 桥接没能消费掉的唤醒：写成一条给 home 的命令，让扩展在后台窗口醒来 + reach_out */
function wakeFallbackToHome(c) {
  try {
    const file = join(ROOT, "control", `commands-${controlDay(new Date())}.jsonl`)
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const line = JSON.stringify({ id, at: Date.now(), target: "home", action: "wake-fallback", text: String(c.text || ""), reason: "桥接没能消费，回落" }) + "\n"
    appendFileSync(file, line, { mode: 0o600 })
    log("wake fallback → home", String(c.id || ""))
  } catch (e) { log("wake fallback failed", String(e).slice(0, 160)) }
}

function pollBridgeControl() {
  try {
    const now = new Date()
    const files = []
    // 前后各扫一天：23:59 写的命令，跨零点轮询也能认领
    for (let i = -1; i <= 1; i++) {
      const x = new Date(now)
      x.setDate(x.getDate() - i)
      files.push(join(ROOT, "control", `commands-${controlDay(x)}.jsonl`))
    }
    let changed = false
    // 一轮最多认领一条 wake：pi.running 要等下一拍才真，别一口气把积压的全收了
    let claimedWake = false
    for (const file of files) {
      if (!existsSync(file)) continue
      const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-2000)
      for (const line of lines) {
        let c
        try { c = JSON.parse(line) } catch { continue }
        if (!c?.id || bridgeSeen[c.id]) continue
        // 过期命令：wake 不能静默丢，回落到后台窗口
        if (!c.at || Date.now() - c.at > 5 * 60_000) {
          bridgeSeen[c.id] = true
          changed = true
          if (c.action === "wake") wakeFallbackToHome(c)
          continue
        }
        // 闹钟/心跳想在这个私聊里醒：由扩展写 action:"wake"，这里在私聊会话里触发一轮
        if (c.action === "wake") {
          if (c.target !== "qq" && c.target !== "all") { bridgeSeen[c.id] = true; changed = true; continue }
          // 忙或断线时不认领：窗口内下一轮再试；过期时上面会回落
          if (!wsReady || !pi || pi.running || privateBusy || claimedWake) continue
          bridgeSeen[c.id] = true
          changed = true
          claimedWake = true
          void wakeFromControl(String(c.text || ""), c.id, String(c.wakeHint || ""))
          continue
        }
        // 只认终止类命令；其它 action 留给 pi 扩展自己处理
        if (c.action !== "abort") continue
        if (c.target !== "qq" && c.target !== "all") { bridgeSeen[c.id] = true; changed = true; continue }
        bridgeSeen[c.id] = true
        changed = true
        void abortFromBoard(c.id)
      }
    }
    if (changed) saveBridgeSeen()
  } catch { /* ignore */ }
}

// ———————————————— 启动 ————————————————
pi.start()
connect()
setInterval(() => { if (wsReady) { state.lastSeen = new Date().toISOString(); saveState() } }, 15000).unref?.()
setInterval(() => { pollOutbox().catch((e) => log("outbox failed", String(e))) }, 2000).unref?.()
setInterval(() => { if (!wsReady && !reconnectTimer) scheduleReconnect("watchdog") }, 15000).unref?.()
setInterval(cleanupGroupSessions, 10 * 60_000).unref?.()
setInterval(writeBusy, 2000).unref?.()
setInterval(pollBridgeControl, 2000).unref?.()
setInterval(idleWatchdog, 30_000).unref?.()
log("bridge started", { ownerQQ, wsUrl, model: MODEL, afterglow: afterglowCfg(), coalesce: coalesceCfg() })
// 兜底：任何漏掉的 Promise 异常只记日志，不要带走整个桥接
process.on("unhandledRejection", (e) => log("unhandledRejection", String(e).slice(0, 300)))
// 长期不重启也要轮转日志
setInterval(() => {
  try { if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > 5 * 1024 * 1024) renameSync(LOG_FILE, `${LOG_FILE}.1`) } catch { /* ignore */ }
}, 6 * 60 * 60_000).unref?.()
process.on("exit", () => {
  try { pi.child?.kill("SIGTERM") } catch { /* ignore */ }
  for (const s of groupSessions.values()) { try { s.child?.kill("SIGTERM") } catch { /* ignore */ } }
})
