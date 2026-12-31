#!/usr/bin/env node
/**
 * lwboard · life-world 本地 Web 看板（只监听 127.0.0.1）
 *
 *   node lwboard.mjs                 默认 http://127.0.0.1:8099
 *   LW_BOARD_PORT=9000 node lwboard.mjs
 *
 * 提供：会话/模型、模型热切换、用量、记忆检索、日记、日志、快照。
 */
import http from "node:http"
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { homedir } from "node:os"
import { createRequire } from "node:module"
import { spawn, spawnSync } from "node:child_process"
import { backupWorld, backupLog, backupSize } from "./world-backup.mjs"
import { usageStats } from "./usage-stats.mjs"
import { appendCommand, waitAck } from "./control-queue.mjs"
import { buildPadSeries, decayPadState, emotionLabelText, normalizePadState, padEmotion, padTriggerIntensity, padWarning, pendingReleaseLabel, PAD_EMOTION_LABELS, PAD_FAST_HALF_LIFE_MS, PAD_RELEASE_ROUNDS, PAD_RELEASE_TIMEOUT_MS, PAD_SLOW_COUPLING, PAD_SLOW_HALF_LIFE_MS } from "./pad-state.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.LIFE_WORLD_ROOT || join(homedir(), ".local/share/life-world")
const WORLD = join(ROOT, "worlds/default")
const CONFIG_FILE = join(ROOT, "life-world.json")
const HA_SECRET_FILE = join(WORLD, "机密抽屉", "钥匙串", "homeassistant.json")
const FORMS_FILE = join(WORLD, "identity", "化形表.md")
const SYSTEM_PROMPT_FILE = join(WORLD, "identity", "系统提示词.md")
const SYSTEM_PROMPT_MAX_CHARS = 4000
const EMOTION_STATE_FILE = join(WORLD, "identity", "情绪.json")
const EMOTION_HISTORY_FILE = join(WORLD, "identity", "情绪-历史.jsonl")
const STATUS_DIR = join(ROOT, "status")
const BG_DIR = join(ROOT, "bg")
const MEM_INDEX_FILE = join(ROOT, "memory-index.db")
const boardCfg = (() => {
  try {
    const c = JSON.parse(readFileSync(CONFIG_FILE, "utf8"))
    return c && typeof c.board === "object" && c.board ? c.board : {}
  } catch { return {} }
})()
const PORT = Number(process.env.LW_BOARD_PORT || boardCfg.port || 8099) || 8099
const HOST = String(process.env.LW_BOARD_HOST || boardCfg.host || "127.0.0.1")
const LOOPBACK = /^(127(?:\.\d{1,3}){3}|localhost|::1|\[::1\]|\[::ffff:127(?:\.\d{1,3}){3}\])$/i.test(HOST)
/** 分支能力：v2 没有印象整理，adv 有；v2 的 board.html 会据此隐藏印象墙 */
const FEATURES = { impressions: true }

const readJson = (file, fallback) => { try { return JSON.parse(readFileSync(file, "utf8")) } catch { return fallback } }
/** 写回配置前严格解析：解析失败就报错，绝不拿 {} 覆盖整份配置 */
function readConfigStrict() {
  if (!existsSync(CONFIG_FILE)) return {}
  const text = readFileSync(CONFIG_FILE, "utf8")
  if (!text.trim()) throw new Error("life-world.json 是空的，拒绝覆盖")
  let c
  try { c = JSON.parse(text) } catch { throw new Error("life-world.json 解析失败，拒绝覆盖") }
  if (!c || typeof c !== "object" || Array.isArray(c)) throw new Error("life-world.json 不是对象，拒绝覆盖")
  return c
}

// —— 检查插件更新（只读；结果由 lwctl check-update 写进 update-check.json）——
const UPDATE_CHECK_FILE = join(ROOT, "update-check.json")
const UPDATE_TARGET_FILE = join(ROOT, "update-target.json")
const UPDATE_EVERY_MS = 6 * 60 * 60 * 1000
let updateBusy = false
let updateRunBusy = false
// 安装后叫 lwctl；直接在仓库里跑时是 lwctl.mjs
const LWCTL = existsSync(join(HERE, "lwctl")) ? join(HERE, "lwctl") : join(HERE, "lwctl.mjs")
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,80}$/
/** 只接受正常的 git 分支名，防止把奇怪参数传给 git */
function validBranch(value) {
  const s = String(value || "").trim()
  if (!s || !BRANCH_RE.test(s) || s.startsWith("-") || s.includes("..") || s.endsWith("/") || s.startsWith("/")) return ""
  return s
}
function savedUpdateBranch() {
  const v = readJson(UPDATE_TARGET_FILE, null)
  return v && typeof v === "object" && typeof v.branch === "string" ? validBranch(v.branch) : ""
}
function saveUpdateBranch(branch) {
  if (!validBranch(branch)) return
  try { writeAtomic(UPDATE_TARGET_FILE, JSON.stringify({ branch, at: new Date().toISOString() }, null, 2)) } catch { /* ignore */ }
}
function clearUpdateBranch(branch = "") {
  try {
    const cur = savedUpdateBranch()
    if (branch && cur && cur !== branch) return
    unlinkSync(UPDATE_TARGET_FILE)
  } catch { /* ignore */ }
}
function runUpdateCheck(branch = "") {
  if (updateBusy || updateRunBusy) return false
  updateBusy = true
  const targetBranch = branch || savedUpdateBranch()
  const args = [LWCTL, "check-update", "--json"]
  if (targetBranch) args.push("--branch", targetBranch)
  const child = spawn(process.execPath, args, {
    env: { ...process.env, LIFE_WORLD_ROOT: ROOT },
    stdio: "ignore",
  })
  let settled = false
  const done = () => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    updateBusy = false
  }
  const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } done() }, 90_000)
  child.on("close", () => {
    // 只有检查确认成功的目标分支才持久化，失败/非法分支不污染后续自动检查
    if (branch) {
      const rep = readJson(UPDATE_CHECK_FILE, null)
      if (rep && rep.ok === true && ((rep.target && rep.target.branch === branch) || rep.branch === branch)) saveUpdateBranch(branch)
    }
    done()
  })
  child.on("error", done)
  return true
}
/** 和扩展保持同一套 fail-closed：文件存在但读不出来/结构不对，按「开着」处理 */
function readLocalLockStrict() {
  const file = join(ROOT, "local-lock.json")
  if (!existsSync(file)) return { enabled: false }
  try {
    const v = JSON.parse(readFileSync(file, "utf8"))
    if (!v || typeof v !== "object" || Array.isArray(v)) return { enabled: true, broken: true }
    return {
      enabled: typeof v.enabled === "boolean" ? v.enabled : true,
      at: typeof v.at === "string" ? v.at : undefined,
      reason: typeof v.reason === "string" ? v.reason : undefined,
    }
  } catch { return { enabled: true, broken: true } }
}

/** 概览「此刻」的当前情绪：读 PAD 状态 identity/情绪.json，经同一套算法转成情绪标签 + 强度 */
function emotionSnapshot(now = Date.now()) {
  const raw = readJson(EMOTION_STATE_FILE, null)
  const rawState = normalizePadState(raw, now)
  const st = decayPadState(rawState, now)
  const e = padEmotion(st.fast)
  const bg = padEmotion(st.slow)
  const pendingLabel = pendingReleaseLabel(st.pendingRelease)
  const warn = st.pendingRelease ? "" : padWarning(st, now)
  const base = pendingLabel || emotionLabelText(e)
  const pending = st.pendingRelease
    ? {
        tier: st.pendingRelease.tier,
        rounds: st.pendingRelease.rounds,
        roundsTotal: PAD_RELEASE_ROUNDS,
        calledAt: st.pendingRelease.calledAt,
      }
    : null
  return {
    mood: warn ? `${base} · ${warn}` : base,
    state: {
      label: pendingLabel || e.label, level: st.pendingRelease ? "" : e.level, percent: e.percent,
      intensity: Number(Number(e.intensity || 0).toFixed(4)),
      triggerPercent: Math.round(padTriggerIntensity(st.fast) * 100),
      warning: warn,
      pending,
      pad: { p: st.fast.p, a: st.fast.a, d: st.fast.d },
      fast: { p: st.fast.p, a: st.fast.a, d: st.fast.d },
      slow: { p: st.slow.p, a: st.slow.a, d: st.slow.d },
      slowLabel: bg.intensity >= 0.15 ? emotionLabelText(bg) : "",
      updatedAt: raw ? rawState.updatedAt : null,
      lastReleaseAt: rawState.lastReleaseAt,
      releaseCount: rawState.releaseCount,
    },
  }
}
function clampAxis(v) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(-1, Math.min(1, n)) : 0
}
let emotionHistoryCache = { key: "", events: [] }
function readEmotionHistory() {
  const out = []
  try {
    const st = statSync(EMOTION_HISTORY_FILE)
    const key = `${st.mtimeMs}:${st.size}`
    if (emotionHistoryCache.key === key) return emotionHistoryCache.events.slice()
    for (const line of readFileSync(EMOTION_HISTORY_FILE, "utf8").split("\n")) {
      if (!line.trim()) continue
      try {
        const e = JSON.parse(line)
        const t = Date.parse(String(e?.t || ""))
        if (!Number.isFinite(t)) continue
        const srcFast = e?.fast && typeof e.fast === "object" ? e.fast : e?.pad
        const fast = { p: clampAxis(srcFast?.p), a: clampAxis(srcFast?.a), d: clampAxis(srcFast?.d) }
        const srcSlow = e?.slow && typeof e.slow === "object" ? e.slow : null
        const slow = srcSlow
          ? { p: clampAxis(srcSlow.p), a: clampAxis(srcSlow.a), d: clampAxis(srcSlow.d) }
          : { p: fast.p * PAD_SLOW_COUPLING, a: fast.a * PAD_SLOW_COUPLING, d: fast.d * PAD_SLOW_COUPLING }
        const holdRaw = Date.parse(String(e?.holdUntil || ""))
        out.push({
          t: new Date(t).toISOString(),
          fast,
          slow,
          kind: typeof e?.kind === "string" ? e.kind : "",
          ...(Number.isFinite(holdRaw) ? { holdUntil: new Date(holdRaw).toISOString() } : {}),
        })
      } catch { /* ignore bad line */ }
    }
    emotionHistoryCache = { key, events: out }
  } catch { /* no history yet */ }
  return out
}
function emotionHistoryForSeries(now) {
  const events = readEmotionHistory()
  if (!events.length) {
    // 升级前只有 情绪.json 没有历史：拿当前状态补一个点
    const raw = readJson(EMOTION_STATE_FILE, null)
    if (raw) {
      const rawState = normalizePadState(raw, now)
      if (rawState.fast.p || rawState.fast.a || rawState.fast.d || rawState.slow.p || rawState.slow.a || rawState.slow.d) {
        const pr = rawState.pendingRelease
        const lastAt = pr ? Date.parse(pr.lastAt || pr.calledAt) : NaN
        events.push({
          t: rawState.updatedAt,
          fast: rawState.fast,
          slow: rawState.slow,
          kind: pr ? "release-hold" : "",
          ...(pr && Number.isFinite(lastAt) ? { holdUntil: new Date(lastAt + PAD_RELEASE_TIMEOUT_MS).toISOString() } : {}),
        })
      }
    }
  }
  return events
}

/** 生效会话名单（与扩展同一套语义：非数组按默认 qq/home，数组 trim 掉空白） */
function autoFailoverRolesOf(cfg) {
  const v = cfg && cfg.models && cfg.models.autoFailoverRoles
  if (!Array.isArray(v)) return ["qq", "home"]
  return v.map((x) => String(x).trim()).filter(Boolean)
}

// 机密抽屉里的文件（跳过 sessions/ 和聊天记录 jsonl，那些是备份不是用户文件）
function listDrawerFiles() {
  const base = join(WORLD, "机密抽屉")
  if (!existsSync(base)) return []
  const out = []
  const walk = (dir, rel, depth) => {
    if (out.length >= 100 || depth > 2) return
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      const name = ent.name
      if (name.startsWith(".")) continue
      const childRel = rel ? `${rel}/${name}` : name
      const full = join(dir, name)
      if (ent.isDirectory()) {
        if (name === "sessions") continue
        walk(full, childRel, depth + 1)
        continue
      }
      if (!ent.isFile()) continue
      if (name.endsWith(".jsonl")) continue
      let st = null
      try { st = statSync(full) } catch { continue }
      out.push({ path: childRel, size: st.size, mtime: new Date(st.mtimeMs).toISOString() })
    }
  }
  walk(base, "", 0)
  out.sort((a, b) => b.mtime.localeCompare(a.mtime))
  return out
}

// Home Assistant：地址/令牌藏在 机密抽屉/钥匙串，接口只回是否已配置，不回令牌
function readHaSecret() {
  try {
    const d = JSON.parse(readFileSync(HA_SECRET_FILE, "utf8"))
    return d && typeof d === "object" && !Array.isArray(d) ? d : null
  } catch { return null }
}
let haBusy = false
async function haProbe(sec) {
  if (!sec?.baseUrl || !sec?.token) return { ok: false, error: "缺地址或令牌" }
  const base = String(sec.baseUrl).replace(/\/+$/, "")
  try {
    const res = await fetch(base + "/api/config", { headers: { Authorization: `Bearer ${sec.token}` }, signal: AbortSignal.timeout(6000) })
    if (res.status === 401) return { ok: false, error: "令牌不对或已失效（401）" }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` }
    const d = await res.json().catch(() => ({}))
    const st = await fetch(base + "/api/states", { headers: { Authorization: `Bearer ${sec.token}` }, signal: AbortSignal.timeout(6000) }).then((r) => r.json()).catch(() => [])
    return { ok: true, version: d?.version || "", name: d?.location_name || "", entities: Array.isArray(st) ? st.length : 0 }
  } catch (e) {
    const msg = String(e && e.message || e)
    return { ok: false, error: /timeout|abort/i.test(msg) ? "连接超时（地址不通或 HA 没响应）" : msg }
  }
}

// 本地锁定：和本地保护同构，开着时不自动切模型
function readLocalPinStrict() {
  const file = join(ROOT, "local-pin.json")
  if (!existsSync(file)) return { enabled: false }
  try {
    const v = JSON.parse(readFileSync(file, "utf8"))
    if (!v || typeof v !== "object" || Array.isArray(v)) return { enabled: true, broken: true }
    return {
      enabled: typeof v.enabled === "boolean" ? v.enabled : true,
      at: typeof v.at === "string" ? v.at : undefined,
      reason: typeof v.reason === "string" ? v.reason : undefined,
    }
  } catch { return { enabled: true, broken: true } }
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, text, { mode: 0o600 })
  renameSync(tmp, file)
  try { chmodSync(file, 0o600) } catch { /* ignore */ }
}

let modelsCache = { at: 0, list: [] }
let modelsInFlight = null
const DEFAULT_CARE = { enabled: true, quietStart: "23:30", quietEnd: "08:00", randomEnabled: true, randomMinGapHours: 3, randomChancePerTick: 0.02, weatherEnabled: true, weatherCity: "" }
function piBin() {
  const candidates = [process.env.PI_BIN, join(homedir(), ".local/bin/pi"), join(homedir(), ".pi/agent/bin/pi"), "/usr/local/bin/pi", "/usr/bin/pi"]
  return candidates.find((p) => p && existsSync(p)) || ""
}
async function availableModels() {
  if (Date.now() - modelsCache.at < 60_000) return modelsCache.list
  if (modelsInFlight) return modelsInFlight
  const bin = piBin()
  if (!bin) { modelsCache = { at: Date.now(), list: [] }; return [] }
  modelsInFlight = (async () => {
  const list = await new Promise((resolve) => {
    let out = ""
    const child = spawn(bin, ["--list-models"], {
      env: { ...process.env, PATH: `${dirname(bin)}:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ""}` },
      stdio: ["ignore", "pipe", "ignore"],
    })
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } resolve([]) }, 20_000)
    child.stdout.on("data", (d) => { out += String(d) })
    child.on("close", () => {
      clearTimeout(timer)
      const rows = []
      for (const line of out.split("\n")) {
        const cols = line.trim().split(/\s{2,}/)
        if (cols.length < 2 || cols[0] === "provider") continue
        rows.push({ ref: `${cols[0]}/${cols[1]}`, provider: cols[0], model: cols[1] })
      }
      resolve(rows)
    })
    child.on("error", () => { clearTimeout(timer); resolve([]) })
  })
  modelsCache = { at: Date.now(), list }
  return list
  })().finally(() => { modelsInFlight = null })
  return modelsInFlight
}

let overviewCache = { at: 0, data: null }
/** 浏览器同源 POST 才放行：挡住别的网页用表单偷偷触发的 POST */
function sameOrigin(req) {
  // 回环绑定时先验 Host：挡住 DNS rebinding（攻击者域名解析到 127.0.0.1，Origin 与 Host 仍然一致）。
  // 有 x-forwarded-host 说明前面挂了反代（浏览器不能伪造这个头而不触发预检），交给下面的同源比对。
  if (LOOPBACK) {
    const host = String(req.headers.host || "").trim()
    const loopbackHost = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1|\[::ffff:127(?:\.\d{1,3}){3}\])(:\d+)?$/i.test(host)
    const forwarded = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim()
    if (!loopbackHost && !forwarded) return false
  }
  const origin = req.headers.origin
  if (!origin) return true // curl / 本机脚本没有 Origin，照常放行
  const norm = (h) => {
    const s = String(h || "").toLowerCase()
    const [host, port] = s.split(":")
    return `${host === "localhost" ? "127.0.0.1" : host}:${port || ""}`
  }
  try {
    const u = new URL(origin)
    const target = norm(u.host)
    // 反向代理常把 Host 改成本机，再看一眼转发的原始 Host
    const candidates = [req.headers.host, String(req.headers["x-forwarded-host"] || "").split(",")[0].trim()]
    return candidates.some((h) => h && norm(h) === target)
  } catch { return false }
}

const json = (res, code, data) => {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
  res.end(JSON.stringify(data))
}

function pidAlive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch { return false }
}
function sessions() {
  if (!existsSync(STATUS_DIR)) return []
  return readdirSync(STATUS_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => readJson(join(STATUS_DIR, f), null))
    .filter((s) => s && s.roleKey)
    .map((s) => {
      // 扩展每 5 秒把 agentBusy 写进 status（home / cli / 群都靠它）
      const fromStatus = s.busy && Number(s.busy.since) > 0
        ? { since: Number(s.busy.since), tool: s.busy.tool || null, phase: s.busy.phase || null }
        : null
      // QQ 桥接的 busy-qq.json 更全（含缓冲/投递复核），优先用它
      const file = s.roleKey === "qq" ? readJson(join(ROOT, "busy-qq.json"), null) : null
      const fresh = file && Date.now() - Date.parse(file.updated || 0) < 15_000
      // 桥接文件新鲜就以它为准：它说闲就是闲，别再被扩展 5 秒前的残留 status 按住
      const busy = fresh
        ? (file.running ? { since: Number(file.since) || 0, tool: file.tool || null, phase: file.phase || null } : null)
        : fromStatus
      return {
        roleKey: s.roleKey,
        model: s.model || "",
        thinking: s.thinking || "",
        // 旧 status 没有这个字段：undefined 不输出，让看板保持兼容
        ...(typeof s.thinkingSupported === "boolean" ? { thinkingSupported: s.thinkingSupported } : {}),
        updated: s.updated || "",
        pid: s.pid,
        sessionId: s.sessionId || "",
        busy,
      }
    })
    .filter((s) => s.model)
    .filter((s) => pidAlive(Number(s.pid)) && Date.now() - Date.parse(s.updated || 0) < 90_000)
    .sort(compareRoleKeys)
}
/** 会话卡片顺序：api → inner（旁路） → home → qq → 其它（cli / group 等） */
function compareRoleKeys(a, b) {
  const rank = (k) => ({ api: 0, inner: 1, home: 2, qq: 3 })[k] ?? 9
  const ra = rank(String(a.roleKey)), rb = rank(String(b.roleKey))
  return ra !== rb ? ra - rb : String(a.roleKey).localeCompare(String(b.roleKey))
}
/** 读 bg/ 下的 job（delegate 与 bg_run 共用）；文件名、日志、退出文件都必须在 bg/ 里 */
function readBgJobs() {
  try {
    return readdirSync(BG_DIR)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        try {
          const j = readJson(join(BG_DIR, f), null)
          if (!j || typeof j !== "object" || `${j.id}.json` !== f) return null
          if (j.log && !String(j.log).startsWith(BG_DIR + sep)) return null
          if (j.exit && !String(j.exit).startsWith(BG_DIR + sep)) return null
          return j
        } catch { return null }
      })
      .filter(Boolean)
  } catch { return [] }
}
function bgAlive(job) {
  if (!job || job.endedAt || !job.pid) return false
  const marker = String(job.exit || "")
  if (marker) {
    const psBin = existsSync("/bin/ps") ? "/bin/ps" : "ps"
    const r = spawnSync(psBin, ["-p", String(job.pid), "-o", "args="], { encoding: "utf8", timeout: 2000 })
    if (r.error) return false
    const args = String(r.stdout || "")
    return !!args && args.includes(marker)
  }
  try { process.kill(Number(job.pid), 0); return true } catch { return false }
}
function bgJobState(job) {
  let code = null
  try {
    const raw = readFileSync(job.exit || join(BG_DIR, `${job.id}.exit`), "utf8").trim()
    const n = Number(raw)
    if (raw !== "" && Number.isFinite(n)) code = n
  } catch { /* 还没写 */ }
  if (code !== null) return { state: code === 0 ? "done" : "failed", code }
  if (job.endedAt) return { state: "failed", code: null, signal: job.signal || null }
  if (bgAlive(job)) return { state: "running", code: null }
  return { state: "unknown", code: null }
}
/** 子代理列表：bg_run 的普通任务不算，只看 kind=delegate */
function subagents() {
  const now = Date.now()
  const items = readBgJobs()
    .filter((j) => j.kind === "delegate")
    .map((j) => {
      const st = bgJobState(j)
      const started = Date.parse(j.startedAt || "")
      // 父进程异常退出时可能没写 endedAt，用 .exit 的 mtime 兜底
      let end = j.endedAt ? Date.parse(j.endedAt) : now
      if (!j.endedAt && st.code !== null) {
        try { end = statSync(j.exit).mtimeMs } catch { /* ignore */ }
      } else if (st.state === "unknown") {
        // 进程没了又没退出码：别让耗时一直涨
        end = Number.isFinite(started) ? started : now
      }
      return {
        id: j.id,
        label: j.label || String(j.task || "").replace(/\s+/g, " ").slice(0, 60),
        task: String(j.task || "").slice(0, 300),
        model: j.model || "",
        origin: j.origin || "home",
        pid: j.pid || 0,
        state: st.state,
        signal: st.signal || null,
        killed: j.notify === false && !!st.signal,
        exitCode: st.code,
        startedAt: j.startedAt || "",
        endedAt: j.endedAt || null,
        elapsedMs: Number.isFinite(started) ? Math.max(0, end - started) : 0,
      }
    })
    .sort((a, b) => (a.state === "running" ? 0 : 1) - (b.state === "running" ? 0 : 1) || String(b.startedAt).localeCompare(String(a.startedAt)))
  return { running: items.filter((x) => x.state === "running").length, items: items.slice(0, 20) }
}

/** AI 日程：只取 world.json 里 plan_next 排的闹钟；随机想起不在 alarms 里 */
function scheduleList(limit = 50) {
  const state = readJson(join(WORLD, "world.json"), {})
  const alarms = Array.isArray(state.alarms) ? state.alarms : []
  const now = Date.now()
  return alarms
    .filter((a) => a && Number.isFinite(Date.parse(a.at)))
    // active 主活动会长期保留，at 是过去时间，不放进时间线，避免挤掉未来闹钟
    .filter((a) => !(a.kind === "main" && (a.status === "active" || a.status === "closed")))
    // 已执行的留档不进时间线；心跳有自己的一块面板，也不重复展示
    .filter((a) => a.status !== "fired" && !(a.kind === "sub" && a.chainId))
    .filter((a) => !a.kind || Date.parse(a.at) >= now - 5 * 60_000)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .slice(0, limit)
    .map((a) => ({
      id: String(a.id || ""),
      at: String(a.at),
      note: String(a.note || "").slice(0, 300),
      model: String(a.model || ""),
      setAt: String(a.setAt || ""),
    }))
}

let memDb
function openMem() {
  if (memDb !== undefined) return memDb
  try {
    const req = createRequire(import.meta.url)
    const { DatabaseSync } = req("node:sqlite")
    memDb = new DatabaseSync(MEM_INDEX_FILE, { readOnly: true })
  } catch { memDb = null }
  return memDb
}
function memorySearch(q, limit) {
  const db = openMem()
  if (!db) return []
  const query = String(q || "").trim()
  if (!query) return []
  try {
    if (query.replace(/\s+/g, "").length >= 3) {
      const phrase = `"${query.replace(/"/g, '""')}"`
      return db.prepare("SELECT m.t AS t, m.role AS role, m.text AS text FROM msg_fts JOIN msg m ON m.id = msg_fts.id WHERE msg_fts MATCH ? ORDER BY bm25(msg_fts) LIMIT ?").all(phrase, limit)
    }
    const like = `%${query.replace(/[\\%_]/g, "\\$&")}%`
    return db.prepare("SELECT t, role, text FROM msg WHERE text LIKE ? ESCAPE '\\' ORDER BY t DESC LIMIT ?").all(like, limit)
  } catch { return [] }
}
function diaryList(days = 14) {
  const dir = join(WORLD, "diary")
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => f.endsWith(".md")).sort().reverse().slice(0, days).map((f) => {
    const body = readFileSync(join(dir, f), "utf8")
    const title = body.split("\n").map((l) => l.replace(/^[#>\s-]+/, "").trim()).find(Boolean) || ""
    return { date: f.replace(/\.md$/, ""), title: title.slice(0, 40) }
  })
}
function dayView(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { diary: "", chat: [] }
  const diaryFile = join(WORLD, "diary", `${date}.md`)
  const convFile = join(WORLD, "conversations", `${date}.jsonl`)
  const diary = existsSync(diaryFile) ? readFileSync(diaryFile, "utf8") : ""
  const chat = []
  if (existsSync(convFile)) {
    for (const line of readFileSync(convFile, "utf8").split("\n")) {
      if (!line.trim()) continue
      try { const r = JSON.parse(line); if (r.t && r.text) chat.push(r) } catch { /* ignore */ }
    }
  }
  return { diary, chat }
}
const LOG_FILES = { qq: "qq-bridge.log", home: "home-rpc.log", inner: "inner.log", debug: "debug.log" }
function tail(target, n) {
  const file = join(ROOT, LOG_FILES[target] || LOG_FILES.qq)
  if (!existsSync(file)) return `（没有 ${file}）`
  const lines = readFileSync(file, "utf8").trimEnd().split("\n")
  return lines.slice(-Math.max(1, Math.min(500, n))).join("\n")
}

function body(req) {
  return new Promise((resolve) => {
    let raw = ""
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    req.on("data", (c) => {
      raw += c
      if (raw.length > 1e6) { finish({}); try { req.destroy() } catch { /* ignore */ } }
    })
    req.on("end", () => { try { finish(JSON.parse(raw || "{}")) } catch { finish({}) } })
    req.on("close", () => finish({}))
    req.on("error", () => finish({}))
  })
}

function parseImpressions(target = join(WORLD, "identity", "印象.md")) {
  const file = target
  if (!existsSync(file)) return { raw: "", items: [] }
  const raw = readFileSync(file, "utf8").replace(/^﻿/, "")
  const items = []
  for (const line of raw.split("\n")) {
    const m = line.match(/^\s*[-*]\s*\[([^\]]+)\]\s*(.+)$/)
    if (!m) continue
    const body = m[2]
    items.push({
      subject: m[1].trim(),
      text: body.replace(/[（(][^）)]*[）)]\s*$/, "").trim(),
      meta: (body.match(/[（(]([^）)]*)[）)]\s*$/) || [])[1] || "",
    })
  }
  return { raw, items }
}

function dayOfLocal(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 健康探活：显式地址优先，否则从 models.json 或内置 provider 表推导 /models */
const PROVIDER_BASE = {
  deepseek: "https://api.deepseek.com",
  "qwen-token-plan-cn": "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
  anthropic: "https://api.anthropic.com/v1",
  openai: "https://api.openai.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
}
function providerBase(provider) {
  try {
    const custom = String(readJson(join(homedir(), ".pi/agent/models.json"), {})?.providers?.[provider]?.baseUrl || "")
    if (custom) return custom
  } catch { /* ignore */ }
  return PROVIDER_BASE[provider] || ""
}
function providerKey(provider) {
  try {
    const k = String(readJson(join(homedir(), ".pi/agent/auth.json"), {})?.[provider]?.key || "")
    if (k) return k
  } catch { /* ignore */ }
  try { return String(readJson(join(homedir(), ".pi/agent/models.json"), {})?.providers?.[provider]?.apiKey || "") } catch { return "" }
}
async function probeModel(ref, explicitUrl) {
  const id = String(ref || "")
  const provider = id.includes("/") ? id.slice(0, id.indexOf("/")) : ""
  const base = providerBase(provider).replace(/\/+$/, "")
  const urls = []
  if (base) urls.push(`${base}/models`)
  // 显式 health 只在同源（同一 host:port 的自定义 /health）或没有 baseUrl 时兜底；
  // 换模型换端口后旧 localHealthUrl 不会把新模型误判成异常
  let sameOrigin = false
  if (base && explicitUrl) {
    try { sameOrigin = new URL(String(explicitUrl)).origin === new URL(base).origin } catch { /* ignore */ }
  }
  if (explicitUrl && (!base || sameOrigin) && !urls.includes(String(explicitUrl))) urls.push(String(explicitUrl))
  if (!urls.length) return { state: "unknown", url: "", detail: "没配健康地址" }
  const key = providerKey(provider)
  let last = null
  for (const url of urls) {
    try {
      const r = await fetch(url, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(4000) })
      if (r.ok) return { state: "ok", url, code: r.status }
      last = { state: "bad", url, code: r.status }
    } catch (e) {
      last = { state: "bad", url, error: String(e?.message || e) }
    }
  }
  return last || { state: "bad", url: urls.join(" | "), error: "all failed" }
}
function readTail(file, max) {
  try { const s = readFileSync(file, "utf8"); return s.slice(-max) } catch { return "" }
}

/** 从印象 meta 里解析「来源：」段的日期；全日期与 MM-DD 分开处理，避免把 2026-11-05 切成 26-11 */
function sourceDays(meta) {
  const text = String(meta || "")
  const m = text.match(/来源[:：]\s*([^；;）)]*)/)
  const section = m ? m[1] : ""
  if (!section) return []
  const last = text.match(/最后验证[:：]\s*(\d{4})-(\d{2})-(\d{2})/)
  const baseYear = last ? Number(last[1]) : new Date().getFullYear()
  const days = new Set()
  const full = /(\d{4})-(\d{2})-(\d{2})/g
  let x
  while ((x = full.exec(section))) days.add(`${x[1]}-${x[2]}-${x[3]}`)
  const short = /(?<![\d-])(\d{2})-(\d{2})(?![\d-])/g
  while ((x = short.exec(section))) {
    const mm = Number(x[1]), dd = Number(x[2])
    let year = baseYear
    if (last) {
      const bm = Number(last[2]), bd = Number(last[3])
      if (mm > bm + 6 || (bm <= 2 && mm >= 11)) year = baseYear - 1
    }
    days.add(`${year}-${x[1]}-${x[2]}`)
  }
  return [...days]
}

function memoryGraph(limit = 400) {
  const db = openMem()
  if (!db) return { nodes: [], links: [], stats: {} }
  const cfg = readJson(CONFIG_FILE, {})
  const now = Date.now()
  const dRaw = Number(cfg?.memory?.actr?.decay)
  const d = Number.isFinite(dRaw) ? dRaw : 0.5
  const access = new Map()
  const todayStr = dayOfLocal()
  let todayAccess = 0
  try {
    for (const r of db.prepare("SELECT id, t FROM access").all()) {
      const t = Date.parse(String(r.t)) || 0
      if (!t) continue
      const key = String(r.id)
      if (!access.has(key)) access.set(key, [])
      access.get(key).push(t)
      if (dayOfLocal(new Date(t)) === todayStr) todayAccess++
    }
  } catch { /* ignore */ }
  const edges = (() => { try { return db.prepare("SELECT a, b, w FROM edges").all() } catch { return [] } })()
  const degree = new Map()
  for (const e of edges) {
    degree.set(String(e.a), (degree.get(String(e.a)) || 0) + 1)
    degree.set(String(e.b), (degree.get(String(e.b)) || 0) + 1)
  }
  const rows = (() => { try { return db.prepare("SELECT id, t, role, text FROM msg ORDER BY rowid DESC LIMIT 20000").all() } catch { return [] } })()
  const actOf = (times) => {
    if (!times || !times.length) return 0
    let sum = 0
    for (const t of times) sum += Math.pow(Math.max(0.001, (now - t) / 1000), -d)
    return sum > 0 ? Math.log(sum) : 0
  }
  const all = rows.map((r) => {
    const id = String(r.id)
    const t = String(r.t || "")
    return {
      id,
      t,
      day: dayOfLocal(new Date(t)),
      role: String(r.role || ""),
      content: String(r.text || "").slice(0, 240),
      activation: Number(actOf(access.get(id)).toFixed(3)),
      degree: degree.get(id) || 0,
      hits: (access.get(id) || []).length,
    }
  })
  let maxAct = 1e-6
  let maxDeg = 1
  for (const n of all) {
    if (n.activation > maxAct) maxAct = n.activation
    if (n.degree > maxDeg) maxDeg = n.degree
  }
  for (const n of all) n.score = (n.activation / maxAct) * 0.7 + (n.degree / maxDeg) * 0.3
  all.sort((a, b) => b.score - a.score)
  // 特殊节点：日记、印象（不参与 400 上限挤占）
  const diaryDir = join(WORLD, "diary")
  const diaries = []
  if (existsSync(diaryDir)) {
    for (const f of readdirSync(diaryDir).filter((x) => x.endsWith(".md")).sort().slice(-14)) {
      const body = readFileSync(join(diaryDir, f), "utf8")
      const title = body.split("\n").map((l) => l.replace(/^[#>\s-]+/, "").trim()).find(Boolean) || ""
      diaries.push({ id: `diary-${f.replace(/\.md$/, "")}`, kind: "diary", t: `${f.replace(/\.md$/, "")}T20:00:00`, day: f.replace(/\.md$/, ""), role: "diary", content: title.slice(0, 120), subject: f.replace(/\.md$/, ""), activation: 0, degree: 0, hits: 0, score: 0.6 })
    }
  }
  const SHORT_IMPRESSION_FILE = join(WORLD, "identity", "印象-短期.md")
  const impressions = [
    ...parseImpressions().items.map((it) => ({ ...it, short: false })),
    ...parseImpressions(SHORT_IMPRESSION_FILE).items.map((it) => ({ ...it, short: true })),
  ].map((it, i) => {
    const dayMatch = String(it.meta || "").match(/最后验证：\s*(\d{4}-\d{2}-\d{2})/)
    // 短期印象是独立的一种星（kind: short），不和长期印象混在一圈
    return { id: it.short ? `simp-${i}` : `imp-${i}`, kind: it.short ? "short" : "impression", short: it.short, t: dayMatch ? `${dayMatch[1]}T09:00:00` : new Date().toISOString(), role: "impression", content: it.text, subject: it.subject, meta: it.meta, activation: 0, degree: 0, hits: 0, score: it.short ? 0.9 : 1.2 }
  })
  // 印象的来源节点：按来源日期从全量消息里取，不用「全站 top5」硬凑
  const impTargets = new Map()
  const extraNodes = []
  const extraIds = new Set()
  for (const im of impressions) {
    const wanted = new Set(sourceDays(im.meta))
    let targets = []
    if (wanted.size) {
      targets = all.filter((n) => wanted.has(n.day)).sort((a, b) => b.score - a.score).slice(0, 5)
    }
    impTargets.set(im.id, targets)
    for (const t of targets) if (!extraIds.has(t.id)) { extraIds.add(t.id); extraNodes.push(t) }
  }
  const specials = [...diaries, ...impressions]
  // 自动注入的人格文档：星图中心最亮的几颗星
  const IDENTITY_DOCS = [
    { file: "我是谁.md", label: "我是谁" },
    { file: "我是谁-待沉淀.md", label: "待沉淀", satelliteOf: "我是谁.md" },
    { file: "我是谁-存档.md", label: "我是谁·存档", satelliteOf: "我是谁.md" },
    { file: "心情.md", label: "心情" },
    { file: "用户画像.md", label: "用户画像" },
    { file: "系统提示词.md", label: "系统提示词" },
    { file: "模型使用规范.md", label: "模型规范" },
    { file: "操作规范.md", label: "操作规范" },
    { file: "化形表.md", label: "化形" },
    { file: "印象.md", label: "长期印象" },
    { file: "印象-短期.md", label: "短期印象" },
  ]
  const identityNodes = []
  for (const doc of IDENTITY_DOCS) {
    const path = join(WORLD, "identity", doc.file)
    if (!existsSync(path)) continue
    let text = ""
    try { text = readFileSync(path, "utf8").trim() } catch { continue }
    if (!text) continue
    let mtime = now
    try { mtime = statSync(path).mtimeMs } catch { /* ignore */ }
    identityNodes.push({
      id: `doc-${doc.file}`,
      kind: doc.satelliteOf ? "satellite" : "identity",
      parent: doc.satelliteOf ? `doc-${doc.satelliteOf}` : undefined,
      // 辅助文档分两种：待沉淀（还在酝酿）、存档（已退役），星图用不同颜色/亮度区分
      sat: doc.satelliteOf ? (/待沉淀/.test(doc.file) ? "staging" : "archive") : undefined,
      t: new Date(mtime).toISOString(),
      role: "identity",
      content: text.slice(0, 800),
      subject: doc.label,
      file: `identity/${doc.file}`,
      activation: 0,
      degree: 0,
      hits: 0,
      score: 2,
    })
  }
  const identityLinks = []
  // 辅助文档是主星外的一层「电子」，不画连线
  const mainDocs = identityNodes.filter((n) => n.kind !== "satellite")
  for (let i = 0; i < mainDocs.length; i++) {
    for (let j = i + 1; j < mainDocs.length; j++) {
      identityLinks.push({ source: mainDocs[i].id, target: mainDocs[j].id, w: 0.8, kind: "identity" })
    }
  }
  const pickedMsgs = all.slice(0, Math.max(50, Math.min(1000, limit)))
  const pickedIds = new Set(pickedMsgs.map((n) => n.id))
  // 来源节点最多再补 120 个，避免极端情况下把图撑爆
  const extraPicked = extraNodes.filter((n) => !pickedIds.has(n.id)).slice(0, 120)
  const picked = [...pickedMsgs, ...extraPicked, ...specials, ...identityNodes]
  const ids = new Set(picked.map((n) => n.id))
  const links = edges
    .filter((e) => ids.has(String(e.a)) && ids.has(String(e.b)))
    .sort((a, b) => (Number(b.w) || 0) - (Number(a.w) || 0))
    .slice(0, 5000)
    .map((e) => ({ source: String(e.a), target: String(e.b), w: Number(e.w) || 0, kind: "recall" }))
  // 日记 → 当天前 5 条消息
  const byDayList = new Map()
  for (const n of pickedMsgs) {
    if (!byDayList.has(n.day)) byDayList.set(n.day, [])
    byDayList.get(n.day).push(n)
  }
  for (const dnode of diaries) {
    const targets = (byDayList.get(dnode.subject) || []).slice().sort((a, b) => b.score - a.score).slice(0, 5)
    for (const t of targets) links.push({ source: dnode.id, target: t.id, w: 0.35, kind: "diary" })
  }
  // 印象 → 真正的来源日期消息；没有来源就不断线
  for (const im of impressions) {
    for (const t of impTargets.get(im.id) || []) {
      // 短期印象的边单独一种（short）：看板据此走紫色、介于普通与印象之间的脉冲
      if (ids.has(t.id)) links.push({ source: im.id, target: t.id, w: 0.55, kind: im.kind === "short" ? "short" : "impression" })
    }
  }
  for (const l of identityLinks) links.push(l)
  const avgAct = picked.length ? picked.reduce((s, n) => s + n.activation, 0) / picked.length : 0
  return {
    nodes: picked,
    links,
    stats: {
      nodes: rows.length,
      edges: edges.length,
      todayAccess,
      avgActivation: Number(avgAct.toFixed(3)),
      shown: picked.length,
      impressions: impressions.length,
      docs: identityNodes.length,
    },
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`)
  try {
    if (req.method === "POST" && !sameOrigin(req)) return json(res, 403, { ok: false, msg: "跨站请求被拒绝" })
    if (req.method === "GET" && url.pathname === "/nebula.jpg") {
      const file = join(HERE, "nebula.jpg")
      if (!existsSync(file)) { res.writeHead(404); res.end(); return }
      const data = readFileSync(file)
      res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" })
      res.end(data)
      return
    }
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      const file = join(HERE, "board.html")
      const data = readFileSync(file)
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(data)
      return
    }
    if (req.method === "GET" && url.pathname === "/api/overview") {
      const c = readJson(CONFIG_FILE, {})
      if (!overviewCache.data || Date.now() - overviewCache.at > 10_000) {
        overviewCache = {
          at: Date.now(),
          data: { usage: usageStats(7), backup: { size: backupSize(), last: backupLog(3) } },
        }
      }
      const emotion = emotionSnapshot()
      return json(res, 200, {
        sessions: sessions(),
        subagents: subagents(),
        models: c.models || {},
        subagent: c.subagent || {},
        advisor: c.advisor || {},
        modelMode: readJson(join(ROOT, "model-mode.json"), null),
        mood: emotion.mood,
        emotion,
        care: { ...DEFAULT_CARE, ...(c.care || {}) },
        features: FEATURES,
        heartbeatMaxMinutes: (() => {
          const v = Number(c.world && c.world.heartbeatMaxMinutes)
          return Number.isFinite(v) && v > 0 ? Math.max(1, Math.min(1440, Math.round(v))) : 20
        })(),
        heartbeatEnabled: !(c.world && c.world.heartbeatEnabled === false),
        localLock: readLocalLockStrict(),
        localPin: readLocalPinStrict(),
        drawer: { enabled: !(c.privacy && c.privacy.drawer === false) },
        session: {
          idleRefreshMinutes: (() => { const v = Number(c.session && c.session.idleRefreshMinutes); return Number.isFinite(v) && v > 0 ? Math.max(1, Math.min(1440, Math.round(v))) : 30 })(),
          refreshHome: !(c.session && c.session.refreshHome === false),
          refreshQq: !!(c.session && c.session.refreshQq === true),
        },
        worldRunning: !(c.world && (c.world.enabled === false || c.world.running === false)),
        update: readJson(UPDATE_CHECK_FILE, null),
        updateResult: readJson(join(ROOT, "update-result.json"), null),
        board: { host: HOST, port: PORT },
        schedule: scheduleList(),
        usage: overviewCache.data.usage,
        backup: overviewCache.data.backup,
        available: await availableModels(),
        multimodal: (c.multimodal || {}),
        bridge: { enabled: !!(c.bridge && c.bridge.enabled), group: { enabled: !!(c.bridge && c.bridge.group && c.bridge.group.enabled) } },
        pid: process.pid,
        now: new Date().toISOString(),
      })
    }
    if (req.method === "GET" && url.pathname === "/api/emotion") {
      const now = Date.now()
      const h = Number(url.searchParams.get("hours"))
      const hours = Number.isFinite(h) && h > 0 ? Math.min(168, Math.max(1, h)) : 24
      const events = emotionHistoryForSeries(now)
      const series = buildPadSeries(events, { hours, now })
      const snap = emotionSnapshot(now)
      const hasData = events.some((e) => {
        const t = Date.parse(String(e.t || ""))
        const hasFast = !!(e.fast.p || e.fast.a || e.fast.d)
        const hasSlow = !!(e.slow.p || e.slow.a || e.slow.d)
        return Number.isFinite(t) && t >= series.from && t <= now && (hasFast || hasSlow)
      }) || series.points.some((q) => Math.abs(q.p) >= 0.01 || Math.abs(q.a) >= 0.01 || Math.abs(q.d) >= 0.01 || Math.abs(q.sp) >= 0.01 || Math.abs(q.sa) >= 0.01 || Math.abs(q.sd) >= 0.01)
      return json(res, 200, {
        ok: true,
        now: new Date(now).toISOString(),
        range: { hours, from: new Date(series.from).toISOString(), to: new Date(series.to).toISOString() },
        fastHalfLifeMinutes: Number((PAD_FAST_HALF_LIFE_MS / 60_000).toFixed(1)),
        slowHalfLifeMinutes: Math.round(PAD_SLOW_HALF_LIFE_MS / 60_000),
        halfLifeMinutes: Number((PAD_FAST_HALF_LIFE_MS / 60_000).toFixed(1)),
        hasData,
        ...snap,
        labels: PAD_EMOTION_LABELS,
        points: series.points,
      })
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      const c = readJson(CONFIG_FILE, {})
      const m = c.models || {}
      const [local, cloud] = await Promise.all([
        probeModel(m.local, m.localHealthUrl),
        probeModel(m.cloud, m.cloudHealthUrl),
      ])
      let bridge = { state: "unknown", lastSeen: "" }
      try {
        const s = readJson(join(ROOT, "qq-bridge-state.json"), {})
        const ts = Date.parse(s.lastSeen || 0)
        bridge = { state: ts && Date.now() - ts < 90_000 ? "ok" : "bad", lastSeen: s.lastSeen || "" }
      } catch { /* ignore */ }
      const backup = { size: backupSize(), last: (backupLog(1) || [])[0] || "" }
      return json(res, 200, { local, cloud, bridge, backup, now: new Date().toISOString() })
    }
    if (req.method === "GET" && url.pathname === "/api/plan") {
      const date = url.searchParams.get("date") || dayOfLocal()
      // 和 /api/day 一样只认日期，别让 ../ 穿出 plan 目录
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { error: "date 必须是 YYYY-MM-DD" })
      const file = join(WORLD, "plan", `${date}.md`)
      let text = ""
      try { text = readFileSync(file, "utf8") } catch { /* ignore */ }
      const items = []
      const plain = []
      let inFence = false
      for (const line of text.split("\n")) {
        if (/^\s*```/.test(line)) { inFence = !inFence; continue }
        if (inFence) continue
        const m = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/)
        if (m) { items.push({ done: m[1].toLowerCase() === "x", text: m[2].trim().slice(0, 200) }); continue }
        // 纯列表（没有勾选框）也当条目：AI 常写成「- **08:10** 做什么」，不是 `- [ ]`
        const b = line.match(/^\s{0,4}(?:[-*]|\d+[.)])\s+(?!\[[ xX]\])(.{1,})$/)
        if (b) plain.push(b[1].trim().slice(0, 200))
      }
      return json(res, 200, { date, exists: !!text, total: items.length, done: items.filter((x) => x.done).length, items: items.slice(0, 30), plain: plain.slice(0, 40) })
    }
    if (req.method === "GET" && url.pathname === "/api/alarms") {
      const state = readJson(join(WORLD, "world.json"), {})
      const alarms = Array.isArray(state.alarms) ? state.alarms : []
      return json(res, 200, { alarms, continuous: state.continuous || null, now: Date.now() })
    }
    if (req.method === "POST" && url.pathname === "/api/alarm") {
      const data = await body(req)
      const op = String(data.op || "")
      const id = String(data.id || "")
      if (!id || !["pause", "resume", "close", "fire_now", "stop_chain"].includes(op)) return json(res, 400, { ok: false, msg: "缺少 id 或操作不支持" })
      const cmd = appendCommand(ROOT, { target: "home", action: "alarm", op, alarmId: id, reason: "lwboard 闹钟操作" })
      const st = await waitAck(ROOT, cmd.id, "home", 8000)
      return json(res, 200, st ? { ok: !!st.ok, msg: st.msg } : { ok: false, msg: "超时：家会话没响应（闹钟由 home 进程执行）" })
    }
    if (req.method === "GET" && url.pathname === "/api/activity") {
      const date = url.searchParams.get("date") || dayOfLocal()
      const hours = Array(24).fill(0)
      let total = 0
      const db = openMem()
      if (db) {
        try {
          const rows = db.prepare("select t from msg where day = ?").all(date)
          total = rows.length
          for (const r of rows) {
            const d = new Date(String(r.t || ""))
            if (!Number.isNaN(d.getTime())) hours[d.getHours()]++
          }
        } catch { /* ignore */ }
      }
      return json(res, 200, { date, hours, total })
    }
    if (req.method === "GET" && url.pathname === "/api/events") {
      const events = []
      let m
      const re = /^(\d{4}-\d{2}-\d{2}T[0-9:.]+Z) (model switch|failover|alarm model|backup ·|impression ·|sendTime)(.*)$/gm
      const debug = readTail(join(ROOT, "debug.log"), 200_000)
      while ((m = re.exec(debug))) events.push({ t: m[1], text: `${m[2]}${m[3]}`.trim().slice(0, 180) })
      const re2 = /^\[(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)\] (sent private|pi start|bridge started|judge SKIP)(.*)$/gm
      const qb = readTail(join(ROOT, "qq-bridge.log"), 120_000)
      while ((m = re2.exec(qb))) events.push({ t: m[1], text: `${m[2]}${m[3]}`.trim().slice(0, 180) })
      events.sort((a, b) => String(a.t).localeCompare(String(b.t)))
      return json(res, 200, { events: events.slice(-30) })
    }
    if (req.method === "GET" && url.pathname === "/api/memory") {
      const q = url.searchParams.get("q") || ""
      const limit = Math.max(1, Math.min(50, Number(url.searchParams.get("limit")) || 20))
      return json(res, 200, { rows: memorySearch(q, limit) })
    }
    if (req.method === "GET" && url.pathname === "/api/system-prompt") {
      let text = ""
      try { text = readFileSync(SYSTEM_PROMPT_FILE, "utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/\s+$/, "") } catch { /* 还没建过 */ }
      return json(res, 200, { ok: true, text, maxChars: SYSTEM_PROMPT_MAX_CHARS })
    }
    if (req.method === "POST" && url.pathname === "/api/system-prompt") {
      const data = await body(req)
      if (!data || typeof data !== "object" || Array.isArray(data) || typeof data.text !== "string") return json(res, 200, { ok: false, msg: "缺少 text" })
      const text = data.text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/\s+$/, "")
      const count = Array.from(text).length
      if (count > SYSTEM_PROMPT_MAX_CHARS) return json(res, 200, { ok: false, msg: `系统提示词太长了（${count}/${SYSTEM_PROMPT_MAX_CHARS} 字）` })
      try {
        mkdirSync(dirname(SYSTEM_PROMPT_FILE), { recursive: true, mode: 0o700 })
        writeAtomic(SYSTEM_PROMPT_FILE, text)
      } catch (e) { return json(res, 200, { ok: false, msg: `系统提示词写不进去：${String(e)}` }) }
      return json(res, 200, { ok: true, msg: text ? "已保存，下一轮生效" : "已清空，下一轮生效", count, maxChars: SYSTEM_PROMPT_MAX_CHARS })
    }
    if (req.method === "GET" && url.pathname === "/api/node") {
      const id = String(url.searchParams.get("id") || "")
      if (!id) return json(res, 400, { error: "missing id" })
      if (id.startsWith("doc-")) {
        const allowed = new Set(["我是谁.md", "我是谁-待沉淀.md", "我是谁-存档.md", "心情.md", "用户画像.md", "系统提示词.md", "模型使用规范.md", "操作规范.md", "化形表.md", "印象.md", "印象-短期.md"])
        const file = id.slice(4)
        if (!allowed.has(file)) return json(res, 404, { error: "not found" })
        const path = join(WORLD, "identity", file)
        if (!existsSync(path)) return json(res, 404, { error: "not found" })
        return json(res, 200, { id, content: readFileSync(path, "utf8") })
      }
      if (id.startsWith("diary-")) {
        const day = id.slice(6)
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json(res, 404, { error: "not found" })
        const path = join(WORLD, "diary", `${day}.md`)
        if (!existsSync(path)) return json(res, 404, { error: "not found" })
        return json(res, 200, { id, content: readFileSync(path, "utf8") })
      }
      const db = openMem()
      if (!db) return json(res, 503, { error: "index unavailable" })
      try {
        const row = db.prepare("SELECT text FROM msg WHERE id = ?").get(id)
        if (!row) return json(res, 404, { error: "not found" })
        return json(res, 200, { id, content: String(row.text || "") })
      } catch { return json(res, 500, { error: "query failed" }) }
    }
    if (req.method === "GET" && url.pathname === "/api/diary") {
      return json(res, 200, { list: diaryList(14) })
    }
    if (req.method === "GET" && url.pathname === "/api/day") {
      return json(res, 200, dayView(url.searchParams.get("date") || ""))
    }
    if (req.method === "GET" && url.pathname === "/api/logs") {
      const target = url.searchParams.get("target") || "qq"
      const n = Number(url.searchParams.get("n")) || 120
      return json(res, 200, { text: tail(target, n) })
    }
    if (req.method === "POST" && url.pathname === "/api/model") {
      const data = await body(req)
      const target = String(data.target || "")
      const value = String(data.value || "")
      if (!target || !value) return json(res, 400, { ok: false, msg: "缺少 target / value" })
      if (target === "inner") return json(res, 400, { ok: false, msg: "inner 自动跟随触发窗口的模型，不用手动切换" })
      const c = readJson(CONFIG_FILE, {})
      const m = c.models || {}
      const resolved = value === "local" ? m.local : value === "cloud" ? m.cloud : value
      if (!resolved) return json(res, 400, { ok: false, msg: `${value} 没配置` })
      // 本地保护只约束「生效会话」名单里的窗口：名单外的手动切换照旧放行
      const managedForLock = target === "all" ? autoFailoverRolesOf(c).length > 0 : autoFailoverRolesOf(c).includes(target)
      if (resolved === m.local && managedForLock && readLocalLockStrict().enabled === true) {
        return json(res, 400, { ok: false, msg: "本地保护模式开着：只能用在线模型，先关掉它" })
      }
      const cmd = appendCommand(ROOT, { target, action: "model", model: value, reason: "lwboard 手动切换" })
      // 全部切换只下发，不逐个等回执；会话 5 秒内自己轮询生效
      if (target === "all") return json(res, 200, { ok: true, msg: "已下发全部切换" })
      const st = await waitAck(ROOT, cmd.id, target)
      return json(res, 200, st ? { ok: !!st.ok, msg: st.msg } : { ok: false, msg: "超时：目标会话没响应" })
    }
    if (req.method === "POST" && url.pathname === "/api/abort") {
      const data = await body(req)
      const target = String(data.target || "")
      if (target !== "qq" && target !== "home") return json(res, 400, { ok: false, msg: "只能中断 qq / home" })
      // qq 由桥接自己消费（它握着 pi 子进程），home 由扩展在会话内 abort
      const cmd = appendCommand(ROOT, { target, action: "abort", reason: "lwboard 中断当前轮" })
      const st = await waitAck(ROOT, cmd.id, target, 12_000)
      return json(res, 200, st ? { ok: !!st.ok, msg: st.msg } : { ok: false, msg: "超时：会话没响应中断" })
    }
    if (req.method === "GET" && url.pathname === "/api/subagents") {
      return json(res, 200, { ok: true, ...subagents() })
    }
    if (req.method === "POST" && url.pathname === "/api/subagent/kill") {
      const data = await body(req)
      const id = String(data?.id || "").trim()
      if (!/^bg-\d+-[a-z0-9]+$/i.test(id)) return json(res, 400, { ok: false, msg: "子代理 id 不对" })
      const job = readBgJobs().find((j) => j.id === id && j.kind === "delegate")
      if (!job) return json(res, 404, { ok: false, msg: "没有这个子代理" })
      const st = bgJobState(job)
      if (st.state !== "running") return json(res, 200, { ok: true, msg: `子代理已经结束（${st.state}）` })
      const pid = Number(job.pid || 0)
      // pid=0 时 process.kill(0) 会发给调用者自己的进程组，必须拦住
      if (!pid) return json(res, 400, { ok: false, msg: "子代理没有 pid，无法关闭" })
      const sig = (s) => {
        try { process.kill(-pid, s) } catch { try { process.kill(pid, s) } catch { /* ignore */ } }
      }
      sig("SIGTERM")
      await new Promise((r) => setTimeout(r, 800))
      let signal = "SIGTERM"
      if (bgAlive(job)) { sig("SIGKILL"); signal = "SIGKILL"; await new Promise((r) => setTimeout(r, 600)) }
      if (bgAlive(job)) return json(res, 500, { ok: false, msg: `关闭 ${id} 失败：进程还活着` })
      try {
        job.endedAt = new Date().toISOString()
        job.exitCode = null
        job.signal = signal
        job.notify = false
        writeAtomic(join(BG_DIR, `${id}.json`), JSON.stringify(job, null, 2))
      } catch { /* ignore */ }
      return json(res, 200, { ok: true, msg: `已关闭子代理 ${id}` })
    }
    if (req.method === "POST" && url.pathname === "/api/restart") {
      const data = await body(req)
      const target = String(data.target || "")
      if (!target) return json(res, 400, { ok: false, msg: "缺少 target" })
      // home / inner 单独重启；qq 与群会话都挂在同一个桥接进程上，重启桥接即可
      const which = target === "home" ? "home" : target === "inner" ? "inner" : (target === "qq" || target.startsWith("group-")) ? "qq" : ""
      if (!which) return json(res, 400, { ok: false, msg: "这个会话不支持重启" })
      const lwctl = [join(HERE, "lwctl"), join(HERE, "lwctl.mjs")].find((p) => existsSync(p))
      if (!lwctl) return json(res, 500, { ok: false, msg: "找不到 lwctl" })
      const r = await new Promise((resolve) => {
        const child = spawn(process.execPath, [lwctl, "restart", which], { cwd: ROOT, env: { ...process.env, LIFE_WORLD_ROOT: ROOT } })
        let out = ""
        child.stdout.on("data", (d) => { out += String(d) })
        child.stderr.on("data", (d) => { out += String(d) })
        const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } resolve({ code: -1, out }) }, 30_000)
        child.on("exit", (code) => { clearTimeout(timer); resolve({ code, out }) })
        child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out: String(e) }) })
      })
      const msg = String(r.out || "").trim().slice(0, 300)
      return json(res, 200, { ok: r.code === 0, msg: msg || (r.code === 0 ? "已重启" : "重启失败") })
    }
    if (req.method === "POST" && url.pathname === "/api/care") {
      const data = await body(req)
      let cfg = {}
      if (existsSync(CONFIG_FILE)) {
        try { cfg = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) }
        catch { return json(res, 400, { ok: false, msg: "life-world.json 解析失败，拒绝覆盖" }) }
      }
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return json(res, 400, { ok: false, msg: "配置不是对象，拒绝写入" })
      cfg.care = cfg.care || {}
      for (const key of ["quietStart", "quietEnd"]) {
        if (typeof data[key] !== "string") continue
        const v = data[key].trim()
        if (v && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) {
          return json(res, 400, { ok: false, msg: `时间格式不对：${v}（要 HH:MM，例如 23:30）` })
        }
      }
      if (typeof data.randomEnabled === "boolean") cfg.care.randomEnabled = data.randomEnabled
      if (typeof data.quietStart === "string") cfg.care.quietStart = data.quietStart.trim()
      if (typeof data.quietEnd === "string") cfg.care.quietEnd = data.quietEnd.trim()
      writeAtomic(CONFIG_FILE, JSON.stringify(cfg, null, 2))
      return json(res, 200, { ok: true, care: cfg.care })
    }
    if (req.method === "GET" && url.pathname === "/api/impressions") {
      return json(res, 200, { ...parseImpressions(), short: parseImpressions(join(WORLD, "identity", "印象-短期.md")) })
    }
    if (req.method === "POST" && url.pathname === "/api/impressions/run") {
      const data = await body(req)
      const scope = data && data.scope === "short" ? "short" : "long"
      const cmd = appendCommand(ROOT, { target: "home", action: "impression", scope, reason: `看板手动整理${scope === "short" ? "短期印象" : "长期印象"}` })
      const st = await waitAck(ROOT, cmd.id, "home", 15000)
      return json(res, 200, st ? { ok: !!st.ok, msg: st.msg } : { ok: false, msg: "超时：家会话没响应（可能没在跑）" })
    }
    if (req.method === "GET" && url.pathname === "/api/memory-graph") {
      const limit = Number(url.searchParams.get("limit")) || 400
      return json(res, 200, memoryGraph(limit))
    }
    if (req.method === "POST" && url.pathname === "/api/models") {
      const data = await body(req)
      let cfg = {}
      if (existsSync(CONFIG_FILE)) {
        try { cfg = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) }
        catch { return json(res, 400, { ok: false, msg: "life-world.json 解析失败，拒绝覆盖" }) }
      }
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return json(res, 400, { ok: false, msg: "配置不是对象，拒绝写入" })
      cfg.models = cfg.models || {}
      const oldLocal = String(cfg.models.local || "")
      const oldCloud = String(cfg.models.cloud || "")
      if (typeof data.local === "string") cfg.models.local = data.local.trim()
      if (typeof data.cloud === "string") cfg.models.cloud = data.cloud.trim()
      if (typeof data.subagent === "string") {
        cfg.subagent = cfg.subagent || {}
        cfg.subagent.model = data.subagent.trim()
      }
      if (typeof data.advisor === "string") {
        cfg.advisor = cfg.advisor && typeof cfg.advisor === "object" && !Array.isArray(cfg.advisor) ? cfg.advisor : {}
        cfg.advisor.model = data.advisor.trim()
      }
      if (typeof data.multimodal === "string") {
        cfg.multimodal = cfg.multimodal || {}
        cfg.multimodal.model = data.multimodal.trim()
        cfg.multimodal.enabled = !!cfg.multimodal.model
      }
      let thinking = ""
      if (typeof data.thinking === "string") {
        thinking = data.thinking.trim().toLowerCase()
        if (!["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(thinking)) return json(res, 400, { ok: false, msg: "思考档位不合法" })
        cfg.models.thinking = cfg.models.thinking && typeof cfg.models.thinking === "object" && !Array.isArray(cfg.models.thinking) ? cfg.models.thinking : {}
        cfg.models.thinking.defaultLocal = thinking
        // 手动换档覆盖 AI 的按会话偏好；之后 AI 还可以再单独调
        cfg.models.thinking.byRole = {}
      }
      writeAtomic(CONFIG_FILE, JSON.stringify(cfg, null, 2))
      let commandQueued = true
      if (thinking) {
        try { appendCommand(ROOT, { target: "all", action: "thinking", level: thinking, reason: "看板手动" }) } catch { commandQueued = false }
      }
      const modelChanged = oldLocal !== String(cfg.models.local || "") || oldCloud !== String(cfg.models.cloud || "")
      return json(res, 200, {
        ok: true,
        commandQueued,
        // 改了本地/在线模型后，常驻会话仍握着旧模型；明确提示要重启，别让旧配置继续跑
        msg: modelChanged ? "已保存；常驻会话重启后使用新模型" : "已保存",
        models: { local: cfg.models.local, cloud: cfg.models.cloud, thinking: cfg.models.thinking || {} },
        subagent: cfg.subagent || {},
        advisor: cfg.advisor || {},
        multimodal: cfg.multimodal || {},
      })
    }
    // 会话级自动切换：勾/取勾某个 roleKey（默认名单 qq / home）
    if (req.method === "POST" && url.pathname === "/api/auto-failover") {
      const data = await body(req)
      if (!data || typeof data !== "object" || Array.isArray(data)) return json(res, 400, { ok: false, msg: "body 要是 JSON 对象" })
      if (typeof data.enabled !== "boolean") return json(res, 400, { ok: false, msg: "enabled 必须是 true / false" })
      const role = String(data.roleKey || "").trim()
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(role)) return json(res, 400, { ok: false, msg: "roleKey 不合法（字母数字 _ -，1~64 个字符）" })
      let cfg = {}
      if (existsSync(CONFIG_FILE)) {
        try { cfg = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) }
        catch { return json(res, 400, { ok: false, msg: "life-world.json 解析失败，拒绝覆盖" }) }
      }
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return json(res, 400, { ok: false, msg: "配置不是对象，拒绝写入" })
      if (cfg.models !== undefined && (!cfg.models || typeof cfg.models !== "object" || Array.isArray(cfg.models))) {
        return json(res, 400, { ok: false, msg: "models 不是对象，拒绝写入" })
      }
      cfg.models = cfg.models || {}
      // 与扩展同一套语义：非数组（缺失/手写错）按默认名单，数组逐项转字符串
      const cur = autoFailoverRolesOf(cfg)
      const set = new Set(cur)
      if (data.enabled) set.add(role)
      else set.delete(role)
      cfg.models.autoFailoverRoles = [...set]
      writeAtomic(CONFIG_FILE, JSON.stringify(cfg, null, 2))
      return json(res, 200, { ok: true, roles: cfg.models.autoFailoverRoles })
    }
    if (req.method === "POST" && url.pathname === "/api/backup") {
      const ok = await new Promise((resolve) => {
        const child = spawn(process.execPath, [join(HERE, "world-backup.mjs")], {
          env: { ...process.env, LIFE_WORLD_ROOT: ROOT }, stdio: "ignore",
        })
        const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } resolve(false) }, 120_000)
        child.on("close", (code) => { clearTimeout(timer); resolve(code === 0) })
        child.on("error", () => { clearTimeout(timer); resolve(false) })
      })
      return json(res, 200, { ok, msg: ok ? "快照完成" : "快照失败" })
    }
    if (req.method === "POST" && url.pathname === "/api/update-run") {
      // 真更新：交给 lwctl，detached 跑——它会重启看板（连自己一起），不能等在这里
      const data = await body(req)
      // 读完 body 后同步段里检查并置位，避免两个并发请求同时穿过锁（TOCTOU）
      if (updateRunBusy) return json(res, 200, { ok: false, msg: "已有一次更新在进行中，稍等看板重启" })
      if (updateBusy) return json(res, 200, { ok: false, msg: "正在检查更新，等检查结束再更新" })
      const rawBranch = data && typeof data === "object" && typeof data.branch === "string" ? data.branch.trim() : ""
      const branch = rawBranch ? validBranch(rawBranch) : ""
      if (rawBranch && !branch) return json(res, 200, { ok: false, msg: "分支名不合法" })
      updateRunBusy = true
      try {
        unlinkSync(join(ROOT, "update-result.json"))
        // 清掉旧检查报告，重启后的看板不会被「更新前」的切换提示压住
        unlinkSync(join(ROOT, "update-check.json"))
      } catch { /* ignore */ }
      try {
        const env = { ...process.env, LIFE_WORLD_ROOT: ROOT }
        delete env.LW_BOARD_HOST
        delete env.LW_BOARD_PORT
        const args = [LWCTL, "update"]
        if (branch) args.push("--branch", branch)
        const logFd1 = openSync(join(ROOT, "update-run.log"), "a")
        const logFd2 = openSync(join(ROOT, "update-run.log"), "a")
        const child = spawn(process.execPath, args, {
          env,
          cwd: ROOT,
          detached: true,
          stdio: ["ignore", logFd1, logFd2],
        })
        child.on("error", (e) => { updateRunBusy = false; console.error("[lwboard] spawn lwctl update failed:", String(e)) })
        child.on("close", () => { updateRunBusy = false })
        child.unref()
        return json(res, 200, { ok: true, msg: branch ? `正在切换到 ${branch} 并更新，看板会短暂断开，十几秒后刷新本页` : "正在更新，看板会短暂断开，十几秒后刷新本页", branch })
      } catch (e) {
        updateRunBusy = false
        console.error("[lwboard] start update failed:", String(e))
        return json(res, 200, { ok: false, msg: `更新启动失败：${String(e).slice(0, 120)}` })
      }
    }
    if (req.method === "POST" && url.pathname === "/api/local-lock") {
      const data = await body(req)
      if (typeof data.enabled !== "boolean") return json(res, 400, { ok: false, msg: "enabled 必须是 true/false" })
      const enabled = data.enabled === true
      const cfg = readJson(CONFIG_FILE, {})
      const cloud = String((cfg.models && cfg.models.cloud) || "")
      if (enabled && !cloud) return json(res, 400, { ok: false, msg: "没配在线模型（models.cloud），开了也切不过去" })
      const doc = { enabled, at: new Date().toISOString(), by: "board", reason: String(data.reason || "").slice(0, 200) }
      writeAtomic(join(ROOT, "local-lock.json"), JSON.stringify(doc, null, 2))
      // 两个锁互斥：本地保护开起来，本地锁定就解掉
      if (enabled && existsSync(join(ROOT, "local-pin.json"))) {
        try { writeAtomic(join(ROOT, "local-pin.json"), JSON.stringify({ enabled: false, at: doc.at, by: "board", reason: "本地保护模式开启，自动解除本地锁定" }, null, 2)) }
        catch (e) { console.error(`清 local-pin 失败：${String(e)}`) }
      }
      // 开锁时顺手把「生效会话」名单里的窗口推到在线，别等下一轮才切换
      // （名单外的 cli / api 不动——锁对它们不生效，硬推会违背作用域）
      const roles = autoFailoverRolesOf(cfg)
      if (enabled && cloud) {
        for (const role of roles) {
          try { appendCommand(ROOT, { target: role, action: "model", model: "cloud", reason: "本地保护模式" }) } catch { /* 命令下发失败不影响锁 */ }
        }
      }
      return json(res, 200, { ok: true, enabled, roles, msg: enabled ? (roles.length ? `已开：正在把 ${roles.join(" / ")} 切到在线` : "已开：生效会话名单为空，没有窗口需要切换") : "已关" })
    }
    if (req.method === "POST" && url.pathname === "/api/local-pin") {
      const data = await body(req)
      if (typeof data.enabled !== "boolean") return json(res, 400, { ok: false, msg: "enabled 必须是 true/false" })
      const enabled = data.enabled === true
      const cfg = readJson(CONFIG_FILE, {})
      const local = String((cfg.models && cfg.models.local) || "")
      if (enabled && !local) return json(res, 400, { ok: false, msg: "没配本地模型（models.local），锁了也没地方可待" })
      // 两个锁互斥：本地保护开着就不让锁定（和 local_pin 工具一致）
      if (enabled && readLocalLockStrict().enabled) return json(res, 400, { ok: false, msg: "本地保护模式开着（只能用在线），先关掉再锁定" })
      const doc = { enabled, at: new Date().toISOString(), by: "board", reason: String(data.reason || "").slice(0, 200) }
      writeAtomic(join(ROOT, "local-pin.json"), JSON.stringify(doc, null, 2))
      // 锁定时只推「生效会话」名单里的窗口，名单外的 cli / api 不动
      const roles = autoFailoverRolesOf(cfg)
      if (enabled) {
        for (const role of roles) {
          try { appendCommand(ROOT, { target: role, action: "model", model: "local", reason: "本地锁定" }) } catch { /* 命令下发失败不影响锁 */ }
        }
      }
      return json(res, 200, { ok: true, roles, localPin: { enabled, at: doc.at, reason: doc.reason }, msg: enabled ? (roles.length ? `已锁定：正在把 ${roles.join(" / ")} 切到本地` : "已锁定：生效会话名单为空，没有窗口需要切换") : "已解除" })
    }
    if (req.method === "GET" && url.pathname === "/api/gateway") {
      const cfg = readJson(CONFIG_FILE, {})
      const gw = cfg.gateway || {}
      return json(res, 200, {
        ok: true,
        enabled: gw.enabled === true,
        host: gw.host || "127.0.0.1",
        port: Number(gw.port) || 8100,
        tokenSet: !!gw.token,
        model: gw.model || "cloud",
        timeoutEnabled: gw.timeoutEnabled !== false,
        timeoutSec: Number(gw.timeoutSec) || 120,
      })
    }
    if (req.method === "POST" && url.pathname === "/api/gateway") {
      const data = await body(req)
      const known = ["enabled", "host", "port", "model", "token", "clearToken", "timeoutEnabled", "timeoutSec"]
      if (!known.some((k) => k in data)) return json(res, 400, { ok: false, msg: "没有可保存的字段（body 解析失败？）" })
      let cfg = {}
      if (existsSync(CONFIG_FILE)) {
        try { cfg = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) }
        catch { return json(res, 400, { ok: false, msg: "life-world.json 解析失败，拒绝覆盖" }) }
      }
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return json(res, 400, { ok: false, msg: "配置不是对象，拒绝写入" })
      cfg.gateway = cfg.gateway && typeof cfg.gateway === "object" && !Array.isArray(cfg.gateway) ? cfg.gateway : {}
      if (typeof data.enabled === "boolean") cfg.gateway.enabled = data.enabled
      if (typeof data.host === "string" && data.host.trim()) {
        const host = data.host.trim()
        if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) && !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host) && !/^\[?[0-9a-fA-F:]+\]?$/.test(host)) {
          return json(res, 400, { ok: false, msg: "监听地址写错了（examples: 127.0.0.1 / 0.0.0.0 / 192.168.0.10）" })
        }
        cfg.gateway.host = host
      }
      if (typeof data.port === "number" && data.port > 0 && data.port < 65536) cfg.gateway.port = Math.round(data.port)
      else if ("port" in data) return json(res, 400, { ok: false, msg: "端口要在 1~65535 之间" })
      if (typeof data.model === "string" && data.model.trim()) cfg.gateway.model = data.model.trim()
      if (data.clearToken === true || (typeof data.token === "string" && data.token.trim() === "" && data.clearToken === true)) delete cfg.gateway.token
      else if (typeof data.token === "string" && data.token.trim()) cfg.gateway.token = data.token.trim()
      if (typeof data.timeoutEnabled === "boolean") cfg.gateway.timeoutEnabled = data.timeoutEnabled
      if (typeof data.timeoutSec === "number") {
        if (data.timeoutSec < 10) return json(res, 400, { ok: false, msg: "超时至少 10 秒" })
        cfg.gateway.timeoutSec = Math.min(3600, Math.round(data.timeoutSec))
      }
      if (cfg.gateway.enabled === true && !cfg.gateway.host) cfg.gateway.host = "127.0.0.1"
      if (cfg.gateway.enabled === true && !["127.0.0.1", "localhost", "::1", "[::1]"].includes(cfg.gateway.host) && !cfg.gateway.token) {
        return json(res, 200, { ok: false, msg: "监听非本机地址时必须设 token（局域网暴露）" })
      }
      try { writeAtomic(CONFIG_FILE, JSON.stringify(cfg, null, 2)) }
      catch (e) { return json(res, 500, { ok: false, msg: `配置写不进去：${String(e)}` }) }
      // 改完重启网关（没开时 lwctl 会跳过并说一声）
      let restarted = false
      try {
        if (existsSync(LWCTL)) {
          const child = spawn(process.execPath, [LWCTL, "restart", "gateway"], { detached: true, stdio: "ignore", cwd: ROOT, env: { ...process.env, LIFE_WORLD_ROOT: ROOT } })
          child.unref()
          restarted = true
        }
      } catch { /* 重启失败不影响保存 */ }
      return json(res, 200, {
        ok: true,
        enabled: cfg.gateway.enabled === true,
        restarted,
        msg: !restarted ? "已保存（没找到 lwctl，需要手动重启网关）"
          : cfg.gateway.enabled === true ? "已保存，网关正在重启" : "已保存，网关已停",
      })
    }
    if (req.method === "GET" && url.pathname === "/api/afterglow") {
      const cfg = readJson(CONFIG_FILE, {})
      const ag = (cfg.bridge && cfg.bridge.afterglow) || {}
      const delayMs = Number(ag.delayMs)
      const rounds = Number(ag.maxRounds)
      const rawRounds = Number.isFinite(rounds) ? Math.round(rounds) : 2
      // 0 轮 = 关闭；页面只有 1/2 两个轮次，用「启用」开关表示关
      const roundsOn = rawRounds === 0 ? 0 : Math.max(1, Math.min(2, rawRounds))
      const delaySec = Math.max(10, Math.min(3600, Math.round((Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 60_000) / 1000)))
      return json(res, 200, {
        ok: true,
        enabled: ag.enabled !== false && roundsOn > 0,
        delaySec,
        maxRounds: roundsOn || 2,
      })
    }
    if (req.method === "POST" && url.pathname === "/api/afterglow") {
      const data = await body(req)
      const known = ["enabled", "delaySec", "maxRounds"]
      if (!known.some((k) => k in data)) return json(res, 400, { ok: false, msg: "没有可保存的字段（body 解析失败？）" })
      let cfg
      try { cfg = readConfigStrict() } catch (e) { return json(res, 400, { ok: false, msg: String(e?.message || e) }) }
      cfg.bridge = cfg.bridge && typeof cfg.bridge === "object" && !Array.isArray(cfg.bridge) ? cfg.bridge : {}
      const ag = cfg.bridge.afterglow && typeof cfg.bridge.afterglow === "object" && !Array.isArray(cfg.bridge.afterglow) ? cfg.bridge.afterglow : {}
      if (typeof data.enabled === "boolean") ag.enabled = data.enabled
      if (data.delaySec !== undefined) {
        const sec = Number(data.delaySec)
        if (!Number.isFinite(sec) || sec < 10 || sec > 3600) return json(res, 400, { ok: false, msg: "余波间隔要在 10~3600 秒之间" })
        ag.delayMs = Math.round(sec * 1000)
      }
      if (data.maxRounds !== undefined) {
        const rounds = Number(data.maxRounds)
        if (!Number.isInteger(rounds) || rounds < 1 || rounds > 2) return json(res, 400, { ok: false, msg: "余波轮次只能是 1 或 2" })
        ag.maxRounds = rounds
      }
      if (ag.enabled === undefined) ag.enabled = true
      if (ag.delayMs === undefined) ag.delayMs = 60_000
      if (ag.maxRounds === undefined) ag.maxRounds = 2
      cfg.bridge.afterglow = ag
      try { writeAtomic(CONFIG_FILE, JSON.stringify(cfg, null, 2)) } catch (e) {
        return json(res, 500, { ok: false, msg: `配置写不进去：${String(e)}` })
      }
      return json(res, 200, { ok: true, enabled: ag.enabled, delaySec: Math.round(ag.delayMs / 1000), maxRounds: ag.maxRounds, msg: "已保存（桥接 2 秒内生效）" })
    }
    if (req.method === "GET" && url.pathname === "/api/drawer") {
      const cfg = readJson(CONFIG_FILE, {})
      return json(res, 200, {
        ok: true,
        enabled: !(cfg.privacy && cfg.privacy.drawer === false),
        files: listDrawerFiles(),
      })
    }
    if (req.method === "POST" && url.pathname === "/api/drawer") {
      const data = await body(req)
      if (typeof data.enabled !== "boolean") return json(res, 400, { ok: false, msg: "enabled 必须是 true/false" })
      let cfg = {}
      if (existsSync(CONFIG_FILE)) {
        try { cfg = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) }
        catch { return json(res, 400, { ok: false, msg: "life-world.json 解析失败，拒绝覆盖" }) }
      }
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return json(res, 400, { ok: false, msg: "配置不是对象，拒绝写入" })
      cfg.privacy = cfg.privacy || {}
      cfg.privacy.drawer = data.enabled === true
      try { writeAtomic(CONFIG_FILE, JSON.stringify(cfg, null, 2)) }
      catch (e) { return json(res, 500, { ok: false, msg: `配置写不进去：${String(e)}` }) }
      return json(res, 200, { ok: true, enabled: cfg.privacy.drawer })
    }
    if (req.method === "GET" && url.pathname === "/api/forms") {
      const cfg = readJson(CONFIG_FILE, {})
      const f = cfg.forms && typeof cfg.forms === "object" && !Array.isArray(cfg.forms) ? cfg.forms : {}
      let raw = ""
      try { raw = readFileSync(FORMS_FILE, "utf8") } catch { /* 还没建过表 */ }
      const i = raw.search(/^##\s*化形描述\s*$/m)
      return json(res, 200, {
        ok: true,
        enabled: f.enabled === true,
        free: String(f.free || ""),
        mapping: (i < 0 ? raw : raw.slice(0, i)).replace(/\s+$/, ""),
        path: FORMS_FILE,
        exists: !!raw,
      })
    }
    if (req.method === "POST" && url.pathname === "/api/forms") {
      const data = await body(req)
      if (!data || typeof data !== "object" || Array.isArray(data)) return json(res, 200, { ok: false, msg: "body 不是对象" })
      const known = ["enabled", "free", "mapping"]
      if (!known.some((k) => k in data)) return json(res, 200, { ok: false, msg: "没有可保存的字段（body 解析失败？）" })
      let cfg = {}
      if (existsSync(CONFIG_FILE)) {
        try { cfg = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) }
        catch { return json(res, 200, { ok: false, msg: "life-world.json 解析失败，拒绝覆盖" }) }
      }
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return json(res, 200, { ok: false, msg: "配置不是对象，拒绝写入" })
      cfg.forms = cfg.forms && typeof cfg.forms === "object" && !Array.isArray(cfg.forms) ? cfg.forms : {}
      if (typeof data.enabled === "boolean") cfg.forms.enabled = data.enabled
      if (typeof data.free === "string") {
        const free = data.free.replace(/[（）()；;\r\n]/g, " ").replace(/\s+/g, " ").trim()
        cfg.forms.free = Array.from(free).slice(0, 20).join("") // 按码点，别切坏 emoji
      }
      if (typeof data.mapping === "string") {
        if (/^##\s*化形描述\s*$/m.test(data.mapping)) return json(res, 200, { ok: false, msg: "「化形描述」那节留给 AI 自己维护，这里只改上面的映射" })
        const mapping = data.mapping.replace(/\r/g, "").replace(/\s+$/, "")
        if (mapping.length > 20_000) return json(res, 200, { ok: false, msg: "化形表太长了（上限 20000 字）" })
        let prev = ""
        try { prev = readFileSync(FORMS_FILE, "utf8") } catch { /* 新表 */ }
        const i = prev.search(/^##\s*化形描述\s*$/m)
        const desc = i < 0 ? "## 化形描述\n" : prev.slice(i)
        try {
          mkdirSync(dirname(FORMS_FILE), { recursive: true })
          writeAtomic(FORMS_FILE, mapping ? `${mapping}\n\n${desc}` : desc)
        } catch (e) { return json(res, 200, { ok: false, msg: `化形表写不进去：${String(e)}` }) }
      }
      try { writeAtomic(CONFIG_FILE, JSON.stringify(cfg, null, 2)) }
      catch (e) { return json(res, 200, { ok: false, msg: `配置写不进去：${String(e)}` }) }
      return json(res, 200, { ok: true, enabled: cfg.forms.enabled === true, free: cfg.forms.free || "" })
    }
    if (req.method === "GET" && url.pathname === "/api/ha") {
      const cfg = readJson(CONFIG_FILE, {})
      const sec = readHaSecret()
      const ha = cfg.homeAssistant || {}
      return json(res, 200, {
        ok: true,
        enabled: ha.enabled === true,
        baseUrl: sec?.baseUrl || "",
        hasToken: !!sec?.token,
        at: sec?.at || "",
        sayService: ha.sayService || "",
        sayEntity: ha.sayEntity || "",
      })
    }
    if (req.method === "POST" && url.pathname === "/api/ha") {
      if (haBusy) return json(res, 200, { ok: false, msg: "上一个请求还在测连接，稍等一下再点" })
      haBusy = true
      try {
        const data = await body(req)
        // 配置解析失败就别覆盖，照 /api/care 的规矩
        let cfg = {}
        if (existsSync(CONFIG_FILE)) {
          try { cfg = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) }
          catch { return json(res, 400, { ok: false, msg: "life-world.json 解析失败，拒绝覆盖" }) }
        }
        if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return json(res, 400, { ok: false, msg: "配置不是对象，拒绝写入" })
        cfg.homeAssistant = cfg.homeAssistant || {}
        const prev = readHaSecret() || {}
        const cand = { ...prev }
        if (typeof data.baseUrl === "string" && data.baseUrl.trim()) cand.baseUrl = data.baseUrl.trim().replace(/\/+$/, "")
        if (typeof data.token === "string" && data.token.trim()) cand.token = data.token.trim()
        const tokenChanged = typeof data.token === "string" && !!data.token.trim()
        // 地址只收 http(s)，不许带账号密码
        let u = null
        try { u = cand.baseUrl ? new URL(cand.baseUrl) : null } catch { u = null }
        if (cand.baseUrl && (!u || !/^https?:$/.test(u.protocol))) return json(res, 200, { ok: false, msg: "地址要写成 http:// 或 https:// 开头" })
        if (u && (u.username || u.password)) return json(res, 200, { ok: false, msg: "地址里不要带账号密码" })
        // 换主机必须同时给新令牌，免得把已存的令牌发到别的机器
        let prevHost = ""
        try { prevHost = prev.baseUrl ? new URL(prev.baseUrl).host : "" } catch { prevHost = "" }
        const hostChanged = !!u && !!prevHost && u.host !== prevHost
        if (hostChanged && !tokenChanged) return json(res, 200, { ok: false, msg: "换地址要重新填一次令牌，免得把旧令牌发到别的机器" })
        // 磁盘上只有令牌没有地址（历史遗留）时同样不许不换令牌就指定新地址
        if (u && !prevHost && prev.token && !tokenChanged) return json(res, 200, { ok: false, msg: "先重新填一次令牌，再改地址" })
        const wantEnabled = typeof data.enabled === "boolean" ? data.enabled : cfg.homeAssistant.enabled === true
        if (typeof data.sayService === "string") cfg.homeAssistant.sayService = data.sayService.trim()
        if (typeof data.sayEntity === "string") cfg.homeAssistant.sayEntity = data.sayEntity.trim()
        if (wantEnabled && (!cand.baseUrl || !cand.token)) return json(res, 200, { ok: false, msg: "启用前要填地址和令牌" })
        const prevEnabled = cfg.homeAssistant.enabled === true
        let probe = { ok: true, skipped: true }
        // 关闭不探测：HA 离线时也得能关掉
        if (data.enabled !== false) probe = await haProbe(cand)
        // 探测成功、或用户刚敲了新令牌（那条令牌只会发往这个地址）时才落盘；复用旧令牌换地址必须探测成功
        const canPersist = probe.ok || (tokenChanged && !!cand.baseUrl)
        if (canPersist && (cand.baseUrl !== prev.baseUrl || cand.token !== prev.token)) {
          try {
            mkdirSync(dirname(HA_SECRET_FILE), { recursive: true, mode: 0o700 })
            if (tokenChanged) cand.at = new Date().toISOString()
            writeAtomic(HA_SECRET_FILE, JSON.stringify(cand, null, 2))
            chmodSync(HA_SECRET_FILE, 0o600)
          } catch (e) { return json(res, 500, { ok: false, msg: `令牌写不进去：${String(e)}` }) }
        }
        // 只有连上才允许启用；关掉永远生效；想开但连不上就保持原状态
        cfg.homeAssistant.enabled = wantEnabled ? (probe.ok === true ? true : prevEnabled) : false
        try { writeAtomic(CONFIG_FILE, JSON.stringify(cfg, null, 2)) }
        catch (e) { return json(res, 500, { ok: false, msg: `配置写不进去：${String(e)}` }) }
        const shown = readHaSecret() || {}
        return json(res, 200, {
          ok: probe.ok,
          msg: data.enabled === false
            ? "已停用"
            : probe.ok
              ? `已连接${probe.name ? "（" + probe.name + "）" : ""} · 版本 ${probe.version || "?"} · ${probe.entities} 个实体`
              : `没连上：${probe.error}${canPersist ? "（地址和令牌已保存，等 HA 起来再启用）" : "；地址和令牌都没动"}`,
          enabled: cfg.homeAssistant.enabled === true,
          baseUrl: shown.baseUrl || "",
          hasToken: !!shown.token,
          at: shown.at || "",
          sayService: cfg.homeAssistant.sayService || "",
          sayEntity: cfg.homeAssistant.sayEntity || "",
        })
      } finally {
        haBusy = false
      }
    }
    if (req.method === "POST" && url.pathname === "/api/session-refresh") {
      const data = await body(req)
      let c = {}
      if (existsSync(CONFIG_FILE)) {
        try { c = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) }
        catch { return json(res, 400, { ok: false, msg: "life-world.json 解析失败，拒绝覆盖" }) }
      }
      if (!c || typeof c !== "object" || Array.isArray(c)) return json(res, 400, { ok: false, msg: "配置不是对象，拒绝写入" })
      const cur = c.session && typeof c.session === "object" ? c.session : {}
      const next = { idleRefreshMinutes: 30, refreshHome: true, refreshQq: false, ...cur }
      delete next.refreshCli
      if (data.idleRefreshMinutes !== undefined) {
        const v = Math.round(Number(data.idleRefreshMinutes))
        if (!Number.isFinite(v) || v < 1 || v > 1440) return json(res, 400, { ok: false, msg: "空闲刷新要在 1-1440 分钟之间" })
        next.idleRefreshMinutes = v
      }
      for (const k of ["refreshHome", "refreshQq"]) {
        if (typeof data[k] === "boolean") next[k] = data[k]
      }
      c.session = next
      try { writeAtomic(CONFIG_FILE, JSON.stringify(c, null, 2)) } catch (e) {
        return json(res, 500, { ok: false, msg: `写配置失败：${String(e)}` })
      }
      return json(res, 200, { ok: true, msg: `已保存：空闲 ${next.idleRefreshMinutes} 分钟刷新（home ${next.refreshHome ? "开" : "关"} / QQ ${next.refreshQq ? "开" : "关"}）` })
    }
    if (req.method === "POST" && url.pathname === "/api/heartbeat-limit") {
      const data = await body(req)
      const v = Math.round(Number(data.minutes))
      if (!Number.isFinite(v) || v < 1 || v > 1440) return json(res, 400, { ok: false, msg: "心跳时长要在 1-1440 分钟之间" })
      let c = {}
      if (existsSync(CONFIG_FILE)) {
        try { c = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) }
        catch { return json(res, 400, { ok: false, msg: "life-world.json 解析失败，拒绝覆盖" }) }
      }
      if (!c || typeof c !== "object" || Array.isArray(c)) return json(res, 400, { ok: false, msg: "配置不是对象，拒绝写入" })
      c.world = { ...(c.world || {}), heartbeatMaxMinutes: v }
      if (typeof data.enabled === "boolean") c.world.heartbeatEnabled = data.enabled
      try { writeAtomic(CONFIG_FILE, JSON.stringify(c, null, 2)) } catch (e) {
        return json(res, 500, { ok: false, msg: `写配置失败：${String(e)}` })
      }
      return json(res, 200, { ok: true, msg: data.enabled === false ? "已保存：心跳已关闭" : `已保存：单次心跳最长 ${v} 分钟` })
    }
    if (req.method === "POST" && url.pathname === "/api/board-address") {
      const data = await body(req)
      const host = String(data.host || "").trim()
      const port = Number(data.port)
      if (!host || !/^[A-Za-z0-9_.:-]+$/.test(host)) return json(res, 400, { ok: false, msg: "监听地址不合法" })
      if (!Number.isInteger(port) || port < 1 || port > 65535) return json(res, 400, { ok: false, msg: "端口要在 1-65535" })
      let c
      try { c = readConfigStrict() } catch (e) { return json(res, 400, { ok: false, msg: String(e?.message || e) }) }
      c.board = { ...(c.board || {}), host, port }
      try { writeAtomic(CONFIG_FILE, JSON.stringify(c, null, 2)) } catch (e) {
        return json(res, 500, { ok: false, msg: `写配置失败：${String(e)}` })
      }
      // 换监听地址要重启看板才生效；同样 detached，别把自己杀掉
      // 注意别把当前进程的 LW_BOARD_HOST/PORT 传下去，否则 lwctl 会用旧值覆盖新配置
      const env = { ...process.env, LIFE_WORLD_ROOT: ROOT }
      delete env.LW_BOARD_HOST
      delete env.LW_BOARD_PORT
      const child = spawn(process.execPath, [LWCTL, "board", "restart"], {
        env,
        cwd: ROOT,
        detached: true,
        stdio: ["ignore", openSync(join(ROOT, "board-restart.log"), "a"), openSync(join(ROOT, "board-restart.log"), "a")],
      })
      child.on("error", (e) => console.error("[lwboard] spawn lwctl board restart failed:", String(e)))
      child.unref()
      return json(res, 200, { ok: true, msg: `已保存 ${host}:${port}，正在重启看板` })
    }
    if (req.method === "GET" && url.pathname === "/api/update-branches") {
      const r = spawnSync(process.execPath, [LWCTL, "branches", "--json", "--fetch"], { env: { ...process.env, LIFE_WORLD_ROOT: ROOT }, encoding: "utf8", timeout: 15_000 })
      let data = null
      try { data = JSON.parse(String(r.stdout || "")) } catch { /* ignore */ }
      if (!data || !data.ok) return json(res, 200, { ok: false, error: (data && data.error) || String(r.stderr || "").trim().slice(0, 120) || "读取分支失败", branches: [] })
      const names = new Set((Array.isArray(data.branches) ? data.branches : []).map((b) => b.name))
      let saved = savedUpdateBranch()
      if (saved && !names.has(saved)) { clearUpdateBranch(saved); saved = "" }
      const cur = data.current || ""
      data.selected = saved || (names.has(cur) ? cur : (data.branches[0] && data.branches[0].name) || "")
      return json(res, 200, data)
    }
    if (req.method === "POST" && url.pathname === "/api/update-check") {
      const data = await body(req)
      const rawBranch = data && typeof data === "object" && typeof data.branch === "string" ? data.branch.trim() : ""
      const branch = rawBranch ? validBranch(rawBranch) : ""
      if (rawBranch && !branch) return json(res, 200, { ok: false, msg: "分支名不合法" })
      const started = runUpdateCheck(branch)
      return json(res, 200, {
        ok: started,
        msg: started ? (branch ? `正在检查 ${branch}，稍等几秒刷新` : "正在检查更新，稍等几秒刷新") : "上一次检查/更新还没结束，稍后再试",
        update: readJson(UPDATE_CHECK_FILE, null),
      })
    }
    json(res, 404, { error: "not found" })
  } catch (e) {
    if (res.headersSent) { try { res.end() } catch { /* ignore */ } return }
    json(res, 500, { error: String(e) })
  }
})

process.on("unhandledRejection", (e) => console.error("[lwboard] unhandled", e))
server.on("error", (e) => { console.error(`[lwboard] server error: ${String(e)}`) })
server.listen(PORT, HOST, () => {
  console.log(`lwboard → http://${HOST}:${PORT}`)
  // 启动 30 秒后查一次，之后每 6 小时查一次；结果给页面顶部的更新提示
  setTimeout(runUpdateCheck, 30_000).unref()
  setInterval(runUpdateCheck, UPDATE_EVERY_MS).unref()
})
