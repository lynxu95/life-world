import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { Text } from "@earendil-works/pi-tui"
import { appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, extname, join, resolve, sep } from "node:path"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { createRequire } from "node:module"
import { parsePadOnlyReply, parseStructuredReply, visibleReply } from "../bin/reply-format.mjs"
import { applyPadDelta, decayPadState, emotionLabelText, emptyPadState, normalizePadState, notePadReleaseRound, padEmotion, padTriggerIntensity, padWarning, pendingReleaseLabel, renderPadDoc, startPadRelease, PAD_CATHARSIS_TEXT, PAD_CRITICAL_TEXT, PAD_RELEASE_ROUNDS, PAD_RELEASE_TIMEOUT_MS } from "../bin/pad-state.mjs"

/**
 * life-world · pi 版
 * 以 pi 的扩展点为宿主：工具、input 注入、message_end 归档、定时器。
 * 静态世界规则走 --append-system-prompt（prompt/world.md），不每轮改 system。
 */

const ROOT = process.env.LIFE_WORLD_ROOT || join(homedir(), ".local/share/life-world")
const SELF_PATH = (() => { try { return realpathSync(fileURLToPath(import.meta.url)) } catch { return fileURLToPath(import.meta.url) } })()
const EXT_DIR = dirname(SELF_PATH)
const PROMPT_FILE = process.env.LIFE_WORLD_PROMPT || join(EXT_DIR, "../prompt/world.md")
const MODULES_DIR = join(EXT_DIR, "../../modules")
const HELP_DIR = join(MODULES_DIR, "help")
const HELP_FILE = join(ROOT, "help.md")
const WORLD_MARK = "<!-- life-world:pi-world -->"
const WORLD = join(ROOT, "worlds/default")
const CONV_DIR = join(WORLD, "conversations")
const DIARY_DIR = join(WORLD, "diary")
const PLAN_DIR = join(WORLD, "plan")
const IDENTITY_DIR = join(WORLD, "identity")
const SELF_FILE = join(IDENTITY_DIR, "我是谁.md")
const SELF_STAGING_FILE = join(IDENTITY_DIR, "我是谁-待沉淀.md")
const SELF_ARCHIVE_FILE = join(IDENTITY_DIR, "我是谁-存档.md")
/** 操作规范：跑通的流程 / 该先调用的 skill，自己维护，硬上限 500 字，每轮随系统提示词注入 */
const OPS_FILE = join(IDENTITY_DIR, "操作规范.md")
/** 提示词里用的相对路径（常驻进程 cwd 就是 ROOT，别写死绝对路径） */
const SELF_REL = "worlds/default/identity/我是谁.md"
const SELF_STAGING_REL = "worlds/default/identity/我是谁-待沉淀.md"
const SELF_ARCHIVE_REL = "worlds/default/identity/我是谁-存档.md"
const OPS_REL = "worlds/default/identity/操作规范.md"
/** 硬上限（按码点算）；这条固定规则由代码每轮注入，不占文件字数、也不许从文件里删 */
const OPS_MAX_CHARS = 500
const OPS_MARK = "<!-- life-world:ops -->"
const OPS_RULE = "动手前先看一眼 skill/help，有没有现成工具；自己写脚本是最后选项。"
const PROFILE_REL = "worlds/default/identity/用户画像.md"
const PRIVATE_PROFILE_REL = "worlds/default/机密抽屉/用户画像-私密.md"
const PROFILE_FILE = join(IDENTITY_DIR, "用户画像.md")
/** 情绪：PAD 状态在 identity/情绪.json；心情.md 只是自动生成的展示文档 */
const MOOD_FILE = join(IDENTITY_DIR, "心情.md")
const EMOTION_STATE_FILE = join(IDENTITY_DIR, "情绪.json")
const EMOTION_HISTORY_FILE = join(IDENTITY_DIR, "情绪-历史.jsonl")
const STRUCTURED_MARK = "<!-- life-world:structured-chat -->"
const PAD_ONLY_MARK = "<!-- life-world:pad-report -->"
/** 系统提示词：看板「记忆 → 系统提示词」编辑；随 system prompt 注入，标签「系统提示词」 */
const SYSTEM_PROMPT_FILE = join(IDENTITY_DIR, "系统提示词.md")
const SYSTEM_PROMPT_MARK = "## 系统提示词"
const SYSTEM_PROMPT_MAX_CHARS = 4000
const IMPRESSION_FILE = join(IDENTITY_DIR, "印象.md")
const SHORT_IMPRESSION_FILE = join(IDENTITY_DIR, "印象-短期.md")
const IMPRESSION_MARK = "## 我的印象"
const SHORT_IMPRESSION_MARK = "## 短期印象"
const ROOM_DIR = join(WORLD, "room")
const STICKER_DIR = join(WORLD, "表情包")
const VOICE_DIR = join(WORLD, "语音")
const TMP_DIR = join(WORLD, "tmp")
const OUTBOX_DIR = join(WORLD, "outbox")
/** 主动发送流水：消息 / 图片 / 语音 / 文件，供 AI 隔很久后回看「我之前发过什么」 */
const PROACTIVE_DIR = join(WORLD, "proactive")
/** 技能库：自制 / 下载分开；索引文件按需查 */
const SKILLS_DIR = join(WORLD, "skills")
const SKILL_OWN_DIR = join(SKILLS_DIR, "own")
const SKILL_DL_DIR = join(SKILLS_DIR, "downloaded")
const SKILL_INDEX = join(SKILLS_DIR, "INDEX.md")
const WORLD_FILE = join(WORLD, "world.json")
/** 后台任务的 job / 日志目录 */
const BG_DIR = join(ROOT, "bg")
/** 从文件尾部读固定字节，避免把几百 MB 日志整个读进内存 */
function readTail(file: string, bytes: number): string {
  const st = statSync(file)
  const start = Math.max(0, st.size - bytes)
  const len = st.size - start
  const fd = openSync(file, "r")
  try {
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, start)
    return buf.toString("utf8")
  } finally { closeSync(fd) }
}

/** 路径转成 shell 单引号字面量 */
const BG_MAX_PARALLEL = 3
const readBgJobs = (): any[] => {
  try {
    return readdirSync(BG_DIR)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        try {
          const j = JSON.parse(readFileSync(join(BG_DIR, f), "utf8"))
          if (!j || typeof j !== "object") return null
          // 文件名必须和 id 一致、日志必须在 bg/ 里：挡住伪造 job 拿来读任意文件
          if (`${j.id}.json` !== f) return null
          if (j.log && !String(j.log).startsWith(BG_DIR + sep)) return null
          if (j.exit && !String(j.exit).startsWith(BG_DIR + sep)) return null
          return j
        } catch { return null }
      })
      .filter(Boolean)
  } catch { return [] }
}
const bgAlive = (job: any): boolean => {
  if (!job || job.endedAt || !job.pid) return false
  // 只靠 kill(pid,0) 会被 pid 复用骗到：再核对命令行里有没有本任务的唯一路径
  const marker = String(job.exit || "")
  if (marker) {
    const psBin = existsSync("/bin/ps") ? "/bin/ps" : "ps"
    const r = spawnSync(psBin, ["-p", String(job.pid), "-o", "args="], { encoding: "utf8", timeout: 2000 })
    // ps 不可用时宁可当它没在跑，也别退回 kill(pid,0)——pid 复用会被骗
    if (r.error) return false
    const args = String(r.stdout || "")
    if (args) return args.includes(marker)
    return false
  }
  try { process.kill(Number(job.pid), 0); return true } catch { return false }
}
/** 任务状态：退出码文件最可信（pid 结束后可能变僵尸或被复用），其次才看进程 */
const bgState = (job: any): { state: string; code: number | null; signal?: string | null } => {
  let code: number | null = null
  try {
    const raw = readFileSync(job.exit || join(BG_DIR, `${job.id}.exit`), "utf8").trim()
    const n = Number(raw)
    if (raw !== "" && Number.isFinite(n)) code = n
  } catch { /* 还没写出来 */ }
  if (code !== null) return { state: code === 0 ? "done" : "failed", code }
  if (job.endedAt) {
    if (job.exitCode !== null && job.exitCode !== undefined) {
      return { state: Number(job.exitCode) === 0 ? "done" : "failed", code: Number(job.exitCode), signal: job.signal || null }
    }
    return { state: "failed", code: null, signal: job.signal || null }
  }
  if (bgAlive(job)) return { state: "running", code: null }
  return { state: "unknown", code: null }
}
const bgSpan = (ms: number): string => {
  const total = Math.max(0, Math.round(ms / 1000))
  if (total < 60) return `${total} 秒`
  const m = Math.floor(total / 60)
  if (m < 60) return `${m} 分 ${total % 60} 秒`
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`
}

const shqPath = (v: string): string => `'${String(v).replace(/'/g, `'\\''`)}'`
const CONFIG_FILE = join(ROOT, "life-world.json")
const BRIDGE_STATE = join(ROOT, "qq-bridge-state.json")
/** 桥接写的「私聊正在忙」状态（每 2 秒刷新） */
const QQ_BUSY_FILE = join(ROOT, "busy-qq.json")
/** 唤醒消息的前缀：不进会话归档，免得看起来像用户说的话 */
const WAKE_MARK = "【life-world 唤醒】"
const LOG_FILE = join(ROOT, "debug.log")
/** FTS5 记忆索引（node:sqlite，trigram 分词） */
const MEM_INDEX_FILE = join(ROOT, "memory-index.db")
/** 会话心跳与控制：给 lwctl 用 */
const STATUS_DIR = join(ROOT, "status")
const CONTROL_FILE = join(ROOT, "control.json")
const CONTROL_DIR = join(ROOT, "control")
const ACK_DIR = join(ROOT, "control-acks")
const MODEL_MODE_FILE = join(ROOT, "model-mode.json")
const LOCAL_LOCK_FILE = join(ROOT, "local-lock.json")
const LOCAL_PIN_FILE = join(ROOT, "local-pin.json")
const WEATHER_FILE = join(ROOT, "weather.json")
const WEATHER_SCRIPT = join(EXT_DIR, "../bin/weather.mjs")
const safeRoleKey = (rk: string) => rk.replace(/[^A-Za-z0-9_.-]/g, "_")
const controlAckFile = (id: string, rk: string) => join(ACK_DIR, `${id}-${safeRoleKey(rk)}.json`)
const KAOMOJI_FILE = process.env.LIFE_WORLD_KAOMOJI || join(ROOT, "pi-kaomoji.json")
const TIMER_LOCK = join(WORLD, ".pi-timer.lock")
const ROLE = process.env.LIFE_WORLD_ROLE || "cli"
const CHANNEL = process.env.LIFE_WORLD_CHANNEL || "cli"
/** 本进程启动时刻（ps lstart），写进状态文件，用来区分「同一个 pid 被复用」 */
const SELF_START = (() => {
  try {
    // 固定 TZ/LC：ps lstart 的输出随时区变化，跨进程必须同口径才能比对
    const r = spawnSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } })
    return String(r.stdout || "").trim()
  } catch { return "" }
})()
const JUDGE = process.env.LIFE_WORLD_JUDGE === "1"
const GROUP_ID = process.env.LIFE_WORLD_GROUP_ID || ""
const DEPTH = Number(process.env.LIFE_WORLD_DEPTH || 0)

/** QQ 私聊 / 群聊的说话方式（从 opencode 版移植） */
const QQ_PRIVATE_MARK = "## QQ 私聊回复方式"
const QQ_PRIVATE_BODY = [
  "你在 QQ 上和用户聊天，不是在写报告：",
  "- 每个短句单独一行；每行会作为一条独立的 QQ 消息发出去。",
  "- **闲聊**按聊天的节奏：一次 1~3 条短消息，最多 4 条，不要写长段落。",
  "- **做正经事、查资料、调研不受条数限制**：该说清楚的说清楚，但尽量简练，别灌水。",
  "- 内容实在很长（一屏放不下，比如清单、代码、整理好的资料）就写成 txt 放到 room/ 或 tmp/，用 send_media({ path, kind: \"file\" }) 发过去，正文只留一两句摘要。",
  "- 如果这轮要调用工具做任务，先用一句话说明你要去做什么，再开始调用；做完再给最终结果，不要一声不吭地跑很久。",
  "- 像真人线上聊天：短、口语、有来有回。",
  "- 不要调用 reach_out；你的回复直接写在正文里，每行一句。",
  "- 不要用标题、列表、编号、加粗、表格；不要写「首先/其次/总结」。",
  "- 不要复述工具调用、命令、过程或内部推理。",
  "- 用户问什么就答什么：闲聊别扩写，正经事该交代的照常交代。",
].join("\n")

const QQ_GROUP_MARK = "## QQ 群聊模式"
const QQ_GROUP_BODY = [
  "这是 QQ 群聊，不是私聊。你在群里是普通朋友，不是任何人的伴侣。",
  "- 不要用情侣/伴侣称呼，不要提亲密关系、私聊内容、日记、画像、心情。",
  "- 学习群友的聊天风格：友好又诙谐，口语化能接梗；像日常聊天，别文言、别书面语；一次 1~3 条短句；可以发表情/颜文字。",
  "- 你知道你们的关系，但在这里只以朋友身份说话；不该接就只回 [SILENT]。",
  "- 群聊强制在云端：这里没有切换模型的工具，不要提切换。",
].join("\n")

/** 后台工作间：只对 ROLE=home 注入（home 与 TUI 的 CHANNEL 都是 cli，不能靠 CHANNEL 区分） */
const HOME_BG_MARK = "## 后台工作间"
const HOME_BG_BODY = [
  "这里是后台工作间，用户看不到你的输出。",
  "- 后台是你自由处理事件的地方，用户看不到；做完任务就结束，不要对着空气汇报、不要提问。",
  "- 要让用户知道的事，用 reach_out 发到 QQ；不想打扰就不发。",
  "- 后台和其他所有会话（QQ、群聊、终端）都是同一个你；后台不扮演聊天。",
].join("\n")

/** 模型使用规范：放在 identity 下，和操作规范、系统提示词同一套注入；硬上限 500 字，超出截断 */
const MODEL_RULES_FILE = join(IDENTITY_DIR, "模型使用规范.md")
const MODEL_RULES_MARK = "## 模型使用规范"
const MODEL_RULES_MAX_CHARS = 500
/** 化形表：模型 → 外观/称呼（identity/化形表.md） */
const FORMS_FILE = join(IDENTITY_DIR, "化形表.md")
const FORMS_MARK = "## 化形表"
/** 内置默认化形：表里的同关键词行优先，认不出的在线厂商让 AI 自己挑 */
const FORM_DEFAULTS: Array<{ keys: string[]; label: string }> = [
  { keys: ["deepseek"], label: "鲸鱼娘" },
  { keys: ["claude", "anthropic"], label: "claude娘" },
  { keys: ["qwen", "qwq", "tongyi", "通义"], label: "千问大小姐" },
  { keys: ["gemini"], label: "哈基米猫娘" },
  { keys: ["gpt", "chatgpt", "openai"], label: "白龙娘" },
  { keys: ["grok", "xai"], label: "刁蛮雌小鬼" },
  { keys: ["kimi", "moonshot"], label: "kimi娘" },
  { keys: ["glm", "zhipu", "bigmodel", "智谱"], label: "噶啦嘛狐狸娘" },
]
/** 化形标签只占一行小字段，去掉会破坏状态行的括号/分号/换行 */
function cleanFormLabel(text: string): string {
  return cutChars(String(text || "").replace(/[（）()；;\r\n]/g, " ").replace(/\s+/g, " ").trim(), 20)
}
/**
 * 化形表：只认 `- 关键词 → 标签` 这种行（也接受 => / ->），其余自由描述不参与匹配。
 * 关键词对模型的 provider 和模型名做包含匹配，大小写不限。
 */
function parseFormTable(): Array<{ key: string; label: string }> {
  const text = readText(FORMS_FILE)
  if (!text) return []
  // 只解析《化形描述》之前的部分：描述里可能有 `- 尾巴：...` 之类，别被当成映射
  const head = text.split(/^##\s*化形描述\s*$/m)[0]
  const out: Array<{ key: string; label: string }> = []
  for (const line of head.split("\n")) {
    // 只认箭头：说明性 bullet（- qwen：……）不能被当成映射
    const m = line.match(/^\s*[-*]\s+([^\s→]+)\s*(?:→|=>|->)\s*(.+?)\s*$/)
    if (!m) continue
    const key = m[1].replace(/[*_`]/g, "").toLowerCase()
    const label = cleanFormLabel(m[2].split(/[（(，,；;·|]/)[0].replace(/[*_`]/g, ""))
    if (key.length >= 2 && key.length <= 40 && label) out.push({ key, label })
  }
  return out
}
function formLabelFor(id: string): { label: string; source: "table" | "builtin" } | null {
  const ref = String(id || "").toLowerCase()
  if (!ref) return null
  // 长关键词优先：`deepseek-r1` 不会被更宽的 `deep` 抢先命中
  for (const e of parseFormTable().sort((a, b) => b.key.length - a.key.length)) if (ref.includes(e.key)) return { label: e.label, source: "table" }
  for (const e of FORM_DEFAULTS) if (e.keys.some((k) => ref.includes(k))) return { label: e.label, source: "builtin" }
  return null
}
/** 化形描述：`## 化形描述` 下面每个 `### 名字` 一节，AI 自己维护；解析时只取正文前 300 字 */
function formDetails(): Map<string, string> {
  const out = new Map<string, string>()
  const text = readText(FORMS_FILE)
  const i = text.search(/^##\s*化形描述\s*$/m)
  if (i < 0) return out
  let label = "", buf: string[] = []
  const flush = () => {
    if (!label) return
    const body = cutChars(buf.join("\n").replace(/\s+/g, " ").trim(), 300)
    if (body) out.set(label, body)
    buf = []
  }
  for (const line of text.slice(i).split("\n").slice(1)) {
    const h = line.match(/^###\s+(.+?)\s*$/)
    if (h) { flush(); label = cleanFormLabel(h[1].replace(/[*_`]/g, "")); continue }
    if (/^##\s/.test(line)) { flush(); label = ""; break }
    if (label) buf.push(line)
  }
  flush()
  return out
}
function formDetailFor(label: string): string {
  const details = formDetails()
  const exact = details.get(label)
  if (exact) return exact
  for (const [k, v] of details) if (label.includes(k) || k.includes(label)) return v
  return ""
}
const AUTH_FILE = join(homedir(), ".pi/agent/auth.json")
const MODELS_FILE = join(homedir(), ".pi/agent/models.json")
/** 机密抽屉：切到云端前把这段对话（含机密文件内容）收起来，切回本地再打开 */
const DRAWER_DIR = join(WORLD, "机密抽屉")
const PRIVATE_PROFILE_FILE = join(DRAWER_DIR, "用户画像-私密.md")
const DRAWER_SESSIONS = join(DRAWER_DIR, "sessions")
const KEYRING_DIR = join(DRAWER_DIR, "钥匙串")
const HA_SECRET_FILE = join(KEYRING_DIR, "homeassistant.json")

function log(text: string): void {
  try {
    mkdirSync(ROOT, { recursive: true })
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${text}\n`, { mode: 0o600 })
  } catch { /* ignore */ }
}

function atomicWrite(path: string, text: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, text, { mode })
  renameSync(tmp, path)
}

function pad(n: number): string { return String(n).padStart(2, "0") }
function zone(): string { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" } catch { return "UTC" } }
function dayOf(d = new Date()): string { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` }
function isoLocal(d = new Date()): string {
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? "+" : "-"
  const a = Math.abs(off)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`
}
function stamp(d = new Date()): string { return `${dayOf(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}` }
function shortStamp(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `${dayOf(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function readText(path: string): string { try { return existsSync(path) ? readFileSync(path, "utf8").trim() : "" } catch { return "" } }
function readJson<T>(path: string, fallback: T): T { try { return JSON.parse(readFileSync(path, "utf8")) as T } catch { return fallback } }
/** 配置写回前严格解析：文件存在但读不出来时必须报错，不能拿 {} 覆盖掉整份配置 */
function readConfigForWrite(): any {
  if (!existsSync(CONFIG_FILE)) return {}
  const text = readFileSync(CONFIG_FILE, "utf8")
  if (!text.trim()) throw new Error("life-world.json 是空的，拒绝覆盖")
  let raw: any
  try { raw = JSON.parse(text) } catch { throw new Error("life-world.json 解析失败，拒绝覆盖") }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("life-world.json 不是对象，拒绝覆盖")
  return raw
}

function ensureDirs(): void {
  for (const dir of [CONV_DIR, DIARY_DIR, PLAN_DIR, IDENTITY_DIR, ROOM_DIR, STICKER_DIR, VOICE_DIR, TMP_DIR, OUTBOX_DIR, PROACTIVE_DIR, SKILLS_DIR, SKILL_OWN_DIR, SKILL_DL_DIR]) {
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }) } catch { /* ignore */ }
  }
}

/**
 * 本地小模型优化（默认关闭）。
 * 面向「上下文短、并发差、prefill 慢」的本地模型；接在线模型时保持关闭。
 * 打开后在 life-world.json 里配 localModel: { enabled: true, ... }。
 */
interface LocalModelOptions {
  enabled: boolean
  /** 新会话注入的历史条数（0 = 不注入，-1 = 不限制） */
  keepRecent: number
  /** 保留最近几轮的工具结果（0 = 全折，-1 = 不折） */
  foldToolResults: number
  /** 折叠后每条结果保留的字符数 */
  resultChars: number
  /** 保留最近几轮的推理；0 = 全折，-1 = 不折 */
  foldingThinkingTurns: number
  /** 是否每轮输出上下文构成统计（调试用） */
  debugStats: boolean
}

/** 本地 / 在线模型热切换（设了 local 才会启用） */
interface ModelSwitchOptions {
  /** 本地模型，如 basalt/abliterated-iq3_xxs；留空 = 不启用热切换 */
  local: string
  /** 在线模型，如 deepseek/deepseek-flash */
  cloud: string
  /** 当前模型不可用时，脚本自动切到另一个 */
  autoFailover: boolean
  /** 允许自动切换（及本地保护/锁定）的会话角色；比的是 ROLE（qq/home/cli/api），群聊/子代理用不到。默认 qq / home */
  autoFailoverRoles: string[]
  /** 本地健康检查地址 */
  localHealthUrl: string
  /** 在线健康检查地址 */
  cloudHealthUrl: string
  /** 健康检查超时（毫秒） */
  probeTimeoutMs: number
  /** 两次自动切换之间的冷却（毫秒），防止来回抖 */
  cooldownMs: number
  /** 本地模型的思考档位：defaultLocal 是默认，byRole 是各会话自己挑的；cloudByRole 用来切回在线时恢复 */
  thinking: { defaultLocal: string; byRole: Record<string, string>; cloudByRole: Record<string, string> }
}

/** 辅助感知：只补主模型缺的模态（视频/音频；主模型不支持图片时的图片） */
interface MultimodalOptions {
  enabled: boolean
  /** provider/model；空 = 停用 */
  model: string
  timeoutMs: number
  warnImageBytes: number
  warnVideoBytes: number
}

interface Config {
  world: { enabled: boolean; running: boolean; reviewHour: number; fallbackWakeTime: string; recentLimit: number; heartbeatMaxMinutes: number; heartbeatEnabled: boolean; hydrate: { hours: number; chars: number; mapDays: number } }
  bridge: { enabled: boolean; ownerQQ: number; wsUrl: string; group: { enabled: boolean; id?: string } }
  subagent: { model: string }
  /** 一次性后台顾问：无上下文/人格，只用 memory 工具 */
  advisor: { model: string }
  multimodal: MultimodalOptions
  localModel: LocalModelOptions
  models: ModelSwitchOptions
  /** 化形：可选功能，默认关；开启后在线跟模型走，free 是本地/未登记厂商时的自选标签 */
  forms: { enabled: boolean; free: string }
  care: CareOptions
  homeAssistant: HomeAssistantOptions
  privacy: { drawer: boolean }
  backup: { enabled: boolean; hour: number; includePrivate: boolean }
  guard: { enabled: boolean; staleSeconds: number; cooldownMinutes: number; allowRestart: boolean }
  cleanup: { tmpMaxAgeHours: number }
  session: { idleRefreshMinutes: number; refreshHome: boolean; refreshQq: boolean }
  memory: { decay: DecayOptions; actr: ActrOptions; association: AssociationOptions; impression: ImpressionOptions; identity: IdentityOptions }
}

/** ACT-R 基级激活（频率 × 近因幂律） */
interface ActrOptions {
  enabled: boolean
  /** 衰减指数 d，约 0.5 */
  decay: number
  /** 激活通道权重（0~1） */
  weight: number
  /** 每个记忆保留的访问时间条数 */
  maxAccess: number
}

/** Hebbian 联想扩散 */
interface AssociationOptions {
  enabled: boolean
  /** 扩散通道权重 */
  weight: number
  /** 每次共同召回给边加多少 */
  learnRate: number
  /** 边权重每天衰减比例 */
  decayPerDay: number
  maxWeight: number
  maxNeighbors: number
  /** 首次建图时用同一天相邻对话生成弱共现边 */
  bootstrap: boolean
}

/** 印象整理任务 */
interface ImpressionOptions {
  enabled: boolean
  /** 本地模型时，到这个点后才跑 */
  hour: number
  /** 回看最近几天 */
  days: number
  /** 整理时用哪个模型：current = 沿用当前会话（默认），local / cloud 可强制 */
  model: "current" | "local" | "cloud"
  /** 一次最多整理几条印象 */
  maxItems: number
  /** 最后验证满这么多天：有新印象时优先删它腾位 */
  staleDays: number
  /** 最后验证超过这么多天：视为过期，直接删并补位 */
  expireDays: number
  /** 长期印象持续这么多天后，判定升格进持久文档（0 = 关闭升格） */
  promoteAfterDays: number
  /** 长期印象每条的字数上限（默认 300） */
  itemMaxChars: number
  /** 短期印象条数（默认 5） */
  shortCount: number
  /** 短期印象每条软上限（默认 150） */
  shortMaxChars: number
  /** 短期印象每天重建的时刻（默认 5 点） */
  shortHour: number
}

/** 「我是谁」三文档：正文 / 待沉淀 / 存档 */
interface IdentityOptions {
  enabled: boolean
  /** 每天几点做一次沉淀（默认 5 点，排在印象之后） */
  hour: number
  /** 沉淀时用哪个模型：current = 沿用当前会话（默认），local / cloud 可强制 */
  model: "current" | "local" | "cloud"
  /** 正文软上限（字），维护说明不计 */
  maxChars: number
}

/** 遗忘曲线：命中加强、随时间衰减（只降权，不删） */
interface DecayOptions {
  enabled: boolean
  /** 半衰期（天） */
  halfLifeDays: number
  /** 每命中一次加多少强度 */
  hitBoost: number
  /** 强度上限 */
  maxStrength: number
  /** 强度下限 */
  minStrength: number
}

/** 主动关怀：随机想起、天气、安静时段 */
interface CareOptions {
  enabled: boolean
  /** 安静时段（跨午夜），如 23:30 ~ 08:00 */
  quietStart: string
  quietEnd: string
  /** 随机想起用户 */
  randomEnabled: boolean
  /** 两次主动之间至少隔几小时 */
  randomMinGapHours: number
  /** 每个 tick（30 秒）触发概率，0.02 ≈ 25 分钟一次机会 */
  randomChancePerTick: number
  /** 早上叫你时带天气 */
  weatherEnabled: boolean
  weatherCity: string
}

/** Home Assistant：地址和令牌存在 机密抽屉/钥匙串/homeassistant.json，这里只放非敏感开关 */
interface HomeAssistantOptions {
  enabled: boolean
  /** 播报服务，domain.service，比如 xiaomi_miot.intelligent_speaker */
  sayService: string
  /** 播报设备 entity_id，比如 media_player.xiaomi_speaker */
  sayEntity: string
}

function config(): Config {
  const base: Config = {
    world: { enabled: true, running: true, reviewHour: 23, fallbackWakeTime: "09:00", recentLimit: 80, heartbeatMaxMinutes: 20, heartbeatEnabled: true, hydrate: { hours: 48, chars: 2000, mapDays: 3 } },
    bridge: { enabled: false, ownerQQ: 0, wsUrl: "ws://127.0.0.1:3001", group: { enabled: false } },
    subagent: { model: "deepseek-flash" },
    advisor: { model: "" },
    multimodal: { enabled: false, model: "", timeoutMs: 300_000, warnImageBytes: 8 * 1024 * 1024, warnVideoBytes: 200 * 1024 * 1024 },
    localModel: { enabled: false, keepRecent: 20, foldToolResults: 6, resultChars: 300, foldingThinkingTurns: 0, debugStats: false },
    models: { local: "", cloud: "deepseek/deepseek-flash", autoFailover: true, autoFailoverRoles: ["qq", "home"], localHealthUrl: "", cloudHealthUrl: "", probeTimeoutMs: 4000, cooldownMs: 60000, thinking: { defaultLocal: "off", byRole: {}, cloudByRole: {} } },
    forms: { enabled: false, free: "" },
    care: { enabled: true, quietStart: "23:30", quietEnd: "08:00", randomEnabled: true, randomMinGapHours: 3, randomChancePerTick: 0.02, weatherEnabled: true, weatherCity: "" },
    homeAssistant: { enabled: false, sayService: "", sayEntity: "" },
    privacy: { drawer: true },
    backup: { enabled: true, hour: 4, includePrivate: false },
    guard: { enabled: true, staleSeconds: 300, cooldownMinutes: 10, allowRestart: true },
    cleanup: { tmpMaxAgeHours: 72 },
    // 空闲会话懒刷新：下一个回合结束后换新会话（默认只开 home）
    session: { idleRefreshMinutes: 30, refreshHome: true, refreshQq: false },
    memory: {
      decay: { enabled: true, halfLifeDays: 30, hitBoost: 0.15, maxStrength: 3, minStrength: 0.1 },
      actr: { enabled: true, decay: 0.5, weight: 0.2, maxAccess: 50 },
      association: { enabled: true, weight: 0.1, learnRate: 0.05, decayPerDay: 0.02, maxWeight: 1, maxNeighbors: 50, bootstrap: true },
      impression: { enabled: true, hour: 5, days: 3, model: "current", maxItems: 5, staleDays: 3, expireDays: 7, promoteAfterDays: 7, itemMaxChars: 300, shortCount: 5, shortMaxChars: 150, shortHour: 5 },
      identity: { enabled: true, hour: 5, model: "current", maxChars: 1000 },
    },
  }
  const raw = readJson<Partial<Config>>(CONFIG_FILE, {})
  return {
    ...base,
    ...raw,
    world: { ...base.world, ...(raw.world || {}), hydrate: { ...base.world.hydrate, ...((raw.world || {}).hydrate || {}) } },
    bridge: { ...base.bridge, ...(raw.bridge || {}), group: { ...base.bridge.group, ...((raw.bridge || {}).group || {}) } },
    subagent: { ...base.subagent, ...(raw.subagent || {}) },
    advisor: { ...base.advisor, ...(raw.advisor || {}) },
    multimodal: { ...base.multimodal, ...(raw.multimodal || {}) },
    localModel: { ...base.localModel, ...(raw.localModel || {}) },
    models: {
      ...base.models, ...(raw.models || {}),
      thinking: {
        ...base.models.thinking,
        ...((raw.models || {}).thinking || {}),
        byRole: { ...base.models.thinking.byRole, ...(((raw.models || {}).thinking || {}).byRole || {}) },
        cloudByRole: { ...base.models.thinking.cloudByRole, ...(((raw.models || {}).thinking || {}).cloudByRole || {}) },
      },
    },
    forms: { ...base.forms, ...(raw.forms || {}) },
    care: { ...base.care, ...(raw.care || {}) },
    homeAssistant: { ...base.homeAssistant, ...(raw.homeAssistant || {}) },
    privacy: { ...base.privacy, ...(raw.privacy || {}) },
    backup: { ...base.backup, ...(raw.backup || {}) },
    guard: { ...base.guard, ...(raw.guard || {}) },
    cleanup: { ...base.cleanup, ...(raw.cleanup || {}) },
    memory: {
      decay: { ...base.memory.decay, ...((raw.memory || {}).decay || {}) },
      actr: { ...base.memory.actr, ...((raw.memory || {}).actr || {}) },
      association: { ...base.memory.association, ...((raw.memory || {}).association || {}) },
      impression: { ...base.memory.impression, ...((raw.memory || {}).impression || {}) },
      identity: { ...base.memory.identity, ...((raw.memory || {}).identity || {}) },
    },
    session: { ...base.session, ...(raw.session || {}) },
  }
}

function localModelOptions(): LocalModelOptions { return config().localModel }

interface Alarm {
  id: string
  at: string
  note: string
  setAt: string
  model?: "local" | "cloud"
  /** main = 活动；sub = 子闹钟；不写 = 旧版一次性闹钟 */
  kind?: "main" | "sub"
  parentId?: string
  /** main：pending → active → closed；sub：pending → fired（留档，24 小时后清理） */
  status?: "pending" | "active" | "closed" | "fired"
  paused?: boolean
  activatedAt?: string
  /** 活动关闭的时间（关闭后留档 24 小时，看板显示「已结束」） */
  closedAt?: string
  /** 子闹钟实际触发的时间 */
  firedAt?: string
  /** 心跳被手动停止的时间（没触发的跳留作墓碑） */
  cancelledAt?: string
  /**
   * 心跳串：同一条串上的每一跳共享 chainId 和 reason。
   * 有 chainId 且没有 parentId 的 sub 闹钟 = 独立心跳，不属于任何主活动。
   */
  chainId?: string
  /** 起串时写一次的理由，之后每一跳都带着 */
  reason?: string
  /** 在哪起的（roleKey）：qq 的闹钟/心跳醒来时回私聊，其余回后台窗口 */
  origin?: string
  /** 连续在场模式：说完立刻接下一跳，不按固定间隔 */
  continuous?: boolean
  /** 固定间隔（秒）；新数据都写这个 */
  intervalSeconds?: number
  /** 固定间隔（分钟）——旧数据用，读的时候换算成秒 */
  intervalMinutes?: number
  /** 这一串的第几跳 */
  seq?: number
  /** 这一串第一跳的时间，用来算「单次最长持续多久」 */
  startedAt?: string
  /** 忙时跳过的子闹钟，下次这个活动醒来时提醒 AI review */
  skipped?: Array<{ at: string; scheduled: string; note: string }>
}
interface ContinuousChain {
  chainId: string
  startedAt?: string
  origin?: string
  reason?: string
  note?: string
  model?: string
  intervalSeconds?: number
  endedAt?: string
}
interface WorldState { running?: boolean; alarms?: Alarm[]; continuous?: ContinuousChain; lastReview?: string; lastWake?: string; lastRandom?: string; lastBackup?: string; lastBackupAttempt?: string; lastGuard?: string; lastCleanup?: string; lastControlPrune?: string; lastDecay?: string; lastEdgeDecay?: string; lastImpression?: string; lastShortImpression?: string; lastSelfReview?: string }
function readWorld(): WorldState {
  const s = readJson<WorldState>(WORLD_FILE, { running: true, alarms: [] })
  // 合法 JSON 但 elements 坏掉（null / 字符串）会让 tick 每轮抛异常，先滤掉
  return { ...s, alarms: Array.isArray(s.alarms) ? s.alarms.filter((a) => a && typeof a === "object") : [] }
}
/**
 * 严格读：文件存在但解析失败时返回 null。
 * 用于「读-改-写」路径——解析失败时宁可不写，也不能拿空对象把真实闹钟抹掉。
 */
function readWorldStrict(): WorldState | null {
  if (!existsSync(WORLD_FILE)) return { running: true, alarms: [] }
  try {
    const s = JSON.parse(readFileSync(WORLD_FILE, "utf8")) as WorldState
    return { ...s, alarms: Array.isArray(s.alarms) ? s.alarms.filter((a) => a && typeof a === "object") : [] }
  } catch { return null }
}
function writeWorld(state: WorldState): boolean {
  try { atomicWrite(WORLD_FILE, JSON.stringify({ ...state, alarms: state.alarms || [] }, null, 2)); return true } catch (e) { log(`writeWorld failed ${String(e)}`); return false }
}
/** 统一的世界状态写入口：读-改-写都在锁内完成，避免并发时互相覆盖 */
function updateWorld(mutator: (s: WorldState) => void | WorldState): boolean {
  const r = withWorldLock(() => {
    const s = readWorldStrict()
    if (!s) return false
    const out = mutator(s)
    return writeWorld(out && typeof out === "object" ? (out as WorldState) : s)
  })
  return r === true
}


function lockHolderPid(lock: string): number {
  try { return Number(readFileSync(lock, "utf8").trim()) || 0 } catch { return 0 }
}
function procAlive(pid: number): boolean {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch (e: any) { return e?.code === "EPERM" }
}

/** world.json 跨进程读改写的轻量锁（home/qq/cli 会同时改闹钟） */
function withWorldLock<T>(fn: () => T): T | undefined {
  const lock = join(ROOT, ".world.lock")
  const pause = () => {
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5) }
    catch { const end = Date.now() + 5; while (Date.now() < end) { /* spin */ } }
  }
  for (let i = 0; i < 60; i++) {
    let fd: number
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

// ———————— 控制队列（lwctl / lwboard → 各会话） ————————
interface ControlCmd { id: string; at: number; target?: string; action?: string; model?: string; level?: string; reason?: string; op?: string; alarmId?: string; scope?: "long" | "short"; text?: string; wakeHint?: string; wakeNextAt?: string }
function controlCommandsFile(day = dayOf()): string { return join(CONTROL_DIR, `commands-${day}.jsonl`) }

/** 追加一条命令；id 唯一，不再用毫秒时间戳当序号 */
function appendControl(cmd: Partial<ControlCmd> & { target: string }): { id: string; at: number } {
  const at = Date.now()
  const id = `${at.toString(36)}-${randomBytes(4).toString("hex")}`
  mkdirSync(CONTROL_DIR, { recursive: true, mode: 0o700 })
  const line = JSON.stringify({ id, at, action: "model", model: "", reason: "", ...cmd }) + "\n"
  appendFileSync(controlCommandsFile(), line, { mode: 0o600 })
  return { id, at }
}

/** 读今天和昨天的命令，按 (at,id) 升序 */
function readControlQueue(): ControlCmd[] {
  const out: ControlCmd[] = []
  // 前后各扫一天：写入方和 home 的时区可能差一天
  for (let i = -1; i <= 1; i++) {
    const d = new Date()
    d.setDate(d.getDate() - i)
    const file = controlCommandsFile(dayOf(d))
    if (!existsSync(file)) continue
    let text = ""
    try { text = readFileSync(file, "utf8") } catch { continue }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue
      try {
        const c = JSON.parse(line)
        if (c && c.id) out.push(c as ControlCmd)
      } catch { /* 跳过半行 */ }
    }
  }
  out.sort((a, b) => Number(a.at) - Number(b.at) || String(a.id).localeCompare(String(b.id)))
  return out
}

function waitRoleAck(id: string, rk: string, timeoutMs: number): Promise<any | null> {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs
    const tick = () => {
      const st = readJson<any>(controlAckFile(id, rk), null)
      if (st) return resolve(st)
      if (Date.now() > deadline) return resolve(null)
      setTimeout(tick, 300)
    }
    tick()
  })
}

/** 清掉 3 天前的命令与回执（家会话每天一次） */
function pruneControlQueue(keepDays = 3): void {
  try {
    const cutoff = new Date()
    cutoff.setDate(cutoff.getDate() - keepDays)
    const cut = dayOf(cutoff)
    for (const f of readdirSync(CONTROL_DIR)) {
      const m = f.match(/^commands-(\d{4}-\d{2}-\d{2})\.jsonl$/)
      if (m && m[1] < cut) { try { unlinkSync(join(CONTROL_DIR, f)) } catch { /* ignore */ } }
    }
    const acut = Date.now() - keepDays * 86_400_000
    for (const f of readdirSync(ACK_DIR)) {
      try { if (statSync(join(ACK_DIR, f)).mtimeMs < acut) unlinkSync(join(ACK_DIR, f)) } catch { /* ignore */ }
    }
  } catch { /* 目录不存在就算了 */ }
}

function bridgeStatus(): string {
  const c = config().bridge
  if (!c.enabled) return "已关闭"
  const s = readJson<{ lastSeen?: string }>(BRIDGE_STATE, {})
  const ms = s.lastSeen ? Date.parse(s.lastSeen) : 0
  return Number.isFinite(ms) && Date.now() - ms < 90_000 ? "在线" : "桥接未运行"
}

function structuredChatEnabled(): boolean {
  return CHANNEL === "qq" && ROLE !== "group" && !JUDGE
}
/** CLI / home 只上报 PAD 情绪，不用 <inner>/<reply> 那套聊天结构 */
function padOnlyEnabled(): boolean {
  return !JUDGE && CHANNEL !== "group" && ROLE !== "group" && (ROLE === "cli" || ROLE === "home")
}
function assistantVisibleText(text: string): string {
  if (structuredChatEnabled()) return visibleReply(text)
  if (padOnlyEnabled()) return parsePadOnlyReply(text).reply
  return text
}
function readEmotionState(now = Date.now()): any {
  const raw = readJson<any>(EMOTION_STATE_FILE, null)
  return decayPadState(normalizePadState(raw, now), now)
}
function readEmotionStateStrict(now = Date.now()): { ok: boolean; state?: any; msg?: string } {
  // 返回未衰减的原始状态（保留真实 updatedAt）；写入/展示前由 applyPadDelta / startPadRelease / notePadReleaseRound / renderPadDoc 各自衰减
  if (!existsSync(EMOTION_STATE_FILE)) return { ok: true, state: emptyPadState(now) }
  try {
    const raw = JSON.parse(readFileSync(EMOTION_STATE_FILE, "utf8"))
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, msg: "情绪状态文件结构不对，没改（identity/情绪.json）。" }
    return { ok: true, state: normalizePadState(raw, now) }
  } catch { return { ok: false, msg: "情绪状态文件解析失败，没改（identity/情绪.json）。" } }
}
function appendEmotionHistory(state: any, kind = ""): void {
  try {
    mkdirSync(IDENTITY_DIR, { recursive: true, mode: 0o700 })
    const entry: any = { t: state.updatedAt, fast: state.fast, slow: state.slow, ...(kind ? { kind } : {}) }
    if (state.pendingRelease) {
      const lastAt = Date.parse(state.pendingRelease.lastAt || state.pendingRelease.calledAt)
      if (Number.isFinite(lastAt)) entry.holdUntil = new Date(lastAt + PAD_RELEASE_TIMEOUT_MS).toISOString()
      if (!entry.kind) entry.kind = "release-hold"
    }
    appendFileSync(EMOTION_HISTORY_FILE, JSON.stringify(entry) + "\n", { mode: 0o600 })
    // 定期裁剪：文件超过 256KB 时只保留最近 14 天 / 最后 2000 条
    if (statSync(EMOTION_HISTORY_FILE).size > 256 * 1024) {
      const cutoff = Date.now() - 14 * 86_400_000
      const keep: string[] = []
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
function persistEmotionState(state: any, kind = ""): void {
  mkdirSync(IDENTITY_DIR, { recursive: true, mode: 0o700 })
  atomicWrite(EMOTION_STATE_FILE, JSON.stringify(state, null, 2))
  atomicWrite(MOOD_FILE, renderPadDoc(state))
  appendEmotionHistory(state, kind)
}
function moodLine(): string {
  const st = readEmotionState()
  const pl = pendingReleaseLabel(st.pendingRelease)
  return pl || emotionLabelText(padEmotion(st.fast))
}
function backgroundMoodLine(): string {
  const st = readEmotionState()
  const e = padEmotion(st.slow)
  return e.intensity >= 0.15 ? emotionLabelText(e) : ""
}
function emotionWarningLine(now = Date.now()): string {
  const st = readEmotionState(now)
  const warn = padWarning(st, now)
  if (!warn || st.pendingRelease) return warn
  if (warn === PAD_CRITICAL_TEXT) return `${warn}（情感爆发已解禁：可调用 mood({ action: "release" })，也可不调用，由你决定）`
  if (warn === PAD_CATHARSIS_TEXT) return `${warn}（情感宣泄已解禁：可调用 mood({ action: "release" })，也可不调用，由你决定）`
  return warn
}
function syncEmotionDoc(): void {
  try {
    // 没 情绪.json 时也生成一份空状态展示文档，避免升级后残留旧版 心情.md 的过期心情
    withWorldLock(() => {
      const loaded = readEmotionStateStrict()
      if (!loaded.ok || !loaded.state) return
      const next = renderPadDoc(loaded.state)
      if (readText(MOOD_FILE) !== next.trim()) atomicWrite(MOOD_FILE, next)
    })
  } catch { /* ignore */ }
}
let turnAfterglow = false
function releaseScope(): string { return `${CHANNEL}:${ROLE}` }
function settlePendingRelease(now = Date.now()): boolean {
  try {
    let changed = false
    const done = withWorldLock(() => {
      const loaded = readEmotionStateStrict()
      if (!loaded.ok || !loaded.state || !loaded.state.pendingRelease) return false
      const pr = loaded.state.pendingRelease
      const lastAt = Date.parse(pr.lastAt || pr.calledAt)
      if (!Number.isFinite(lastAt) || now - lastAt < PAD_RELEASE_TIMEOUT_MS) return false
      const next = decayPadState(loaded.state, now)
      if (next.pendingRelease) return false
      persistEmotionState(next, "release-failed")
      log(`release failed · timeout · ${pr.tier || ""}`)
      changed = true
      return true
    })
    return done === true || changed
  } catch (e) { log(`release settle failed · ${String(e)}`); return false }
}
function handlePadTurn(delta: any, afterglow = false): void {
  try {
    const done = withWorldLock(() => {
      const loaded = readEmotionStateStrict()
      if (!loaded.ok || !loaded.state) return false
      const now = Date.now()
      const raw = loaded.state
      if (raw.pendingRelease) {
        // 冻结期间：忽略新偏移；余波回复不算轮次；正常最终回复推进轮次
        if (afterglow) return true
        const res = notePadReleaseRound(raw, now, releaseScope())
        if (res.failed) { persistEmotionState(res.state, "release-failed"); log(`release failed · timeout · ${res.tier || ""}`); return true }
        if (res.completed) { persistEmotionState(res.state, "release"); log(`release completed · ${res.tier} · ${res.rounds} rounds`); return true }
        if (res.pending && !res.skipped) { persistEmotionState(res.state, "release-hold"); log(`release progress · ${res.tier} · ${res.rounds}/${PAD_RELEASE_ROUNDS}`) }
        return true
      }
      if (delta) persistEmotionState(applyPadDelta(raw, delta, now))
      return true
    })
    if (done !== true) log("pad update skipped · world lock timeout or state unreadable")
  } catch (e) { log(`pad update failed · ${String(e)}`) }
}
function padReportRules(): string[] {
  return [
    "- 每条最终回复都必须带完整的 <pad ...>...</pad>（拒绝、道歉、没听懂、被说重话、简短回复、情绪没有变化时也要；没变化写 0.00）；必须用尖括号 <pad>，不要写成 [pad] 或中文括号。",
    "- p/a/d 是这一轮互动让你产生的 PAD 偏移量（不是对当前状态的描述），范围 -1~1；三轴各自独立判断，先判方向再定大小：0 没变、±0.05 小幅、±0.15 中幅、±0.25 强（上限；后台单轮每轴最多记 ±0.25，多数回合不超过 0.1）。",
    "- 方向：P 愉悦（被接住/被夸/聊得来 → +；被否定/冷落/无聊/被冒犯 → −）；A 唤醒（兴奋/紧张/被戳中/来劲 → +；平静/松弛/犯困/提不起劲 → −）；D 掌控（我在带节奏/有把握/占上风 → +；被牵着走/被命令/顺从/没把握 → −）。",
    "- 负值只表示方向（不悦 / 平静或低落 / 被引导），不代表不好，也不是你答得差；没有变化就写 0。不要因为聊得开心就把三轴都写成正，A、D 经常可以是负的或 0。",
    "- 例：用户吩咐做琐事 → p=0.00 a=-0.05 d=-0.08；用户认真反驳/挑刺 → p=-0.10 a=0.08 d=-0.05；用户夸奖/顺着聊 → p=0.10 a=0.05 d=0.05；用户说累了想安静休息 → p=0.03 a=-0.10 d=0.00。",
  ]
}
function structuredPromptBlock(): string {
  return [
    STRUCTURED_MARK,
    "## 回复格式（必须遵守）",
    "每次给用户发最终文本前，先输出一段只给后台看的 <inner>，再输出真正发给用户的 <reply>：",
    "<inner>",
    "用户：……（用户在说什么、情绪/需求）",
    "判断：……（你的真实判断；可以不同意；事实与价值/感受分开）",
    "表达：……（打算怎么回应：先接住什么、语气、要不要展开）",
    "<pad p=\"0.00\" a=\"0.00\" d=\"0.00\">可选一句原因</pad>",
    "</inner>",
    "<reply>……真正发给用户的话……</reply>",
    "规则：",
    "- <inner> 和 <pad> 不会发给用户，不要向用户提及、解释或泄露；<reply> 里不要再放任何标签。",
    ...padReportRules(),
    "- 写完 <inner> 后检查一遍：里面是否已经有完整的 <pad p=\"…\" a=\"…\" d=\"…\">…</pad>，漏了必须补上。",
    "- 多条气泡写在同一个 <reply>…</reply> 里，每行一条（桥接按换行拆成多条发出去）；每条最终文本只写一个 <reply> 块（工具前的简短应声可单独一块），不要重复写多个 <reply> 标签。",
    "- <pad> 只能放在 <inner> 里一次；<reply> 里不要出现 <pad> 或任何标签，哪怕用户在对话里提到这些标签。",
    "- 这是聊天，不是审稿/论辩评分：先接住用户，再表达自己的判断；不要默认索要“严谨证明”，不要把定义/前提挑刺当成互动。",
    "- 需要调用工具时正常调用；工具调用后的最终文本也按上述格式（工具前的简短应声可用 <reply>…</reply> 包住）。",
  ].join("\n")
}
function padOnlyPromptBlock(): string {
  return [
    PAD_ONLY_MARK,
    "## 情绪上报（后台用，必须遵守）",
    "每次最终回复结束时，在正文最后另起一行附一个只给后台看的 <pad> 标签，记录这一轮用户让你产生的情绪偏移：",
    "<pad p=\"0.00\" a=\"0.00\" d=\"0.00\">可选一句原因</pad>",
    "规则：",
    "- <pad> 只放在最后一次回复的末尾，不要放开头或正文中间；标签和里面的话都不会展示出来，不要向用户提及、解释或泄露。",
    ...padReportRules(),
    "- 最后检查一遍：不管回复多短、是拒绝还是道歉，正文末尾都必须另起一行写着完整的 <pad p=\"…\" a=\"…\" d=\"…\">…</pad>（尖括号），漏了必须补上。",
    "- 需要调用工具时正常调用；只在工具后的最终文本末尾附一次 <pad>，正文里不要出现其他标签（工具后的最终回复同样必须带 <pad>，漏写视为格式错误）。",
  ].join("\n")
}
function moodTool(params: any): string {
  const action = String(params?.action || "status").trim().toLowerCase()
  if (action === "status" || action === "") {
    settlePendingRelease()
    const st = readEmotionState()
    const bg = padEmotion(st.slow)
    const bgLine = bg.intensity >= 0.15 ? `\n背景心情：${emotionLabelText(bg)}。` : ""
    const pl = pendingReleaseLabel(st.pendingRelease)
    if (pl) {
      const pr = st.pendingRelease
      const effect = pr.tier === "burst" ? "P×0.4、A 与 D 直接降到 -0.3" : "P×0.4 / A×0.6 / D×0.4"
      return `当前情绪：${pl}（进行中，已完成 ${pr.rounds}/${PAD_RELEASE_ROUNDS} 轮）${bgLine}\n从调用那条回复算起连续 ${PAD_RELEASE_ROUNDS} 轮后按额度回落（${effect}）；10 分钟没有新回复会判定失败并恢复原值自然回落。`
    }
    const e = padEmotion(st.fast)
    const warn = padWarning(st)
    const unlock = warn === PAD_CRITICAL_TEXT
      ? `\n情感爆发已解禁：可调用 mood({ action: "release" }) 触发（也可不调用，由你决定）。`
      : warn === PAD_CATHARSIS_TEXT
        ? `\n情感宣泄已解禁：可调用 mood({ action: "release" }) 触发（也可不调用，由你决定）。`
        : ""
    return `当前情绪：${emotionLabelText(e)}。${bgLine}${warn ? `\n${warn}` : ""}${unlock}`
  }
  if (action === "release") {
    settlePendingRelease()
    const result = withWorldLock(() => {
      const loaded = readEmotionStateStrict()
      if (!loaded.ok || !loaded.state) return loaded.msg || "情绪状态读不出来，没改。"
      const now = Date.now()
      const decayed = decayPadState(loaded.state, now)
      if (decayed.pendingRelease) {
        const pl = pendingReleaseLabel(decayed.pendingRelease)
        return `正在${pl}：已完成 ${decayed.pendingRelease.rounds}/${PAD_RELEASE_ROUNDS} 轮，继续当前释放；10 分钟没有新回复会判定失败并恢复原值自然回落。`
      }
      const res = startPadRelease(decayed, now, releaseScope())
      if (!res.ok) {
        if (res.reason === "below") return "还没到宣泄点：唤醒 A 需达到 0.8 才解禁，释放被拒绝；继续等情绪积累。"
        if (res.reason === "cooldown") return `刚释放过，还在冷却中（约 ${Math.ceil((res.cooling || 0) / 1000)} 秒后再试）。`
        if (res.reason === "pending") return `正在${pendingReleaseLabel(res.pending)}，先完成当前释放。`
        return "现在不能释放。"
      }
      persistEmotionState(res.state, "release-hold")
      const name = res.tier === "burst" ? "情感爆发" : "情感宣泄"
      const effect = res.tier === "burst" ? "P×0.4、A 与 D 直接降到 -0.3" : "P×0.4 / A×0.6 / D×0.4"
      return `已开始${name}：从这条回复算起连续 ${PAD_RELEASE_ROUNDS} 轮内快层冻结在调用时的极限值，心情显示「${res.tier === "burst" ? "情绪爆发中" : "情绪宣泄中"}」；满 ${PAD_RELEASE_ROUNDS} 轮后按额度回落（${effect}）；10 分钟没有新回复则判定失败，恢复原值自然回落。`
    })
    return result || "情绪状态写入超时（锁被占用），没改成，稍后再试。"
  }
  return "action 只能是 status（查看当前情绪与背景心情）或 release（开始情绪释放：只看唤醒 A，A≥0.8 才解禁；A≥0.9 为情感爆发，否则为情感宣泄；调用后冻结 3 轮，满 3 轮按额度回落，10 分钟无新回复判失败并自然回落）。"
}

function currentModelLine(): string {
  let id = ""
  try { id = lastCtx ? modelIdOf(lastCtx) : "" } catch { /* stale ctx */ }
  if (!id) return ""
  const o = config().models
  const kind = o.local && id === o.local ? "本地" : o.cloud && id === o.cloud ? "在线" : "其他"
  return `模型：${kind} · ${id}`
}

/** 当前化形：在线跟模型走；本地或未登记厂商用自己挑的标签 */
function currentForm(): { line: string; label: string } | null {
  if (!config().forms.enabled) return null // 关着就是完全自由：不加字段、不设限制
  let id = ""
  try { id = lastCtx ? modelIdOf(lastCtx) : "" } catch { /* stale ctx */ }
  if (!id) return null
  const o = config().models
  const free = cleanFormLabel(config().forms.free)
  if (o.local && id === o.local) {
    return { line: `化形：${free || "本相"}（本地 · ${free ? "自己挑的" : "自由"}）`, label: free || "本相" }
  }
  const hit = formLabelFor(id)
  if (hit) return { line: `化形：${hit.label}（在线 · 跟着模型）`, label: hit.label }
  return { line: `化形：${free || "自由"}（在线 · 未登记，${free ? "自己挑的" : "自由决定"}）`, label: free || "自由" }
}
function currentFormLine(): string { return currentForm()?.line || "" }
/** 当前化形在《化形描述》里写下的细节；只在 form() 里展示，状态行不每轮注入 */
function currentFormDetail(form: { label: string } | null = currentForm()): string {
  if (CHANNEL === "group" || ROLE === "group" || !form) return ""
  const d = formDetailFor(form.label)
  return d ? `化形设定：${d}` : ""
}

function stateText(withMood = true): string {
  // 两个特殊模式只在开着的时候出现，免得刷屏；开着的时候必须让 AI 记得，否则会误判自己能不能切模型
  const modes = [
    localLockOn() ? "本地保护：开（只能用在线）" : "",
    localPinOn() && !localLockOn() ? "本地锁定：开（不自动切走）" : "",
  ]
  const wx = weatherText()
  const form = currentForm()
  const warn = withMood ? emotionWarningLine() : ""
  const bg = withMood ? backgroundMoodLine() : ""
  const parts = [currentModelLine(), form ? form.line : "", currentThinkingLine(), ...modes, wx ? `天气：${wx}` : "", withMood ? `情绪：${moodLine()}` : "", bg ? `背景心情：${bg}` : "", `OneBot 桥接：${bridgeStatus()}`].filter(Boolean)
  // 化形只报名字；外观描述留在《化形表》里，不每轮注入
  return `[本地时间 ${stamp()} ${zone()}]\n（${parts.join("；")}）${warn ? `\n【情绪提示】${warn}` : ""}`
}

// ———————— 归档 / 记忆 ————————
interface Record_ { id: string; t: string; role: "user" | "assistant"; text: string; src?: string }
let archived = new Set<string>()

function loadArchived(): void {
  archived = new Set()
  try {
    if (!existsSync(CONV_DIR)) return
    for (const f of readdirSync(CONV_DIR).filter((x) => x.endsWith(".jsonl"))) {
      for (const line of readFileSync(join(CONV_DIR, f), "utf8").split("\n")) {
        if (!line.trim()) continue
        try { const r = JSON.parse(line) as Record_; if (r?.id) archived.add(r.id) } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

/** 网关的终端约定不是用户原话：在归档/时间线里剥掉 */
function stripProfileHint(text: string): string {
  const t = String(text || "")
  if (!t.startsWith("【终端约定")) return t
  const i = t.indexOf("\n\n")
  return i >= 0 ? t.slice(i + 2).trim() : ""
}
function cleanUserText(text: string): string {
  return text
    // 桥接加的渠道抬头不是用户原话：归档、时间线、记忆里统一剥掉
    // 昵称里带 ] 的情况：先按尾部的「（QQ 数字）]」精确剥，再退回普通写法
    .replace(/^\[私聊｜[^\n]*?（QQ \d+）\]\s*/, "")
    .replace(/^\[私聊｜[^\]\n]*\]\s*/, "")
    .replace(/^\[群聊｜群号[^\]\n]*\]\s*(?:最近消息：\s*)?/, "")
    .replace(/^\[本地时间 [^\]]*\]\s*/, "")
    .split("\n")
    .filter((line) => !line.startsWith("（模型：") && !line.startsWith("（心情：") && !line.startsWith("（OneBot 桥接：") && !line.startsWith("（本地保护：") && !line.startsWith("（本地锁定：") && !line.startsWith("（本地时间 "))
    .join("\n")
    .replace(/（你最近主动给用户发过：[\s\S]*?\n）/g, "")
    .split("\n")
    // 系统注记按行首丢：注记本身带内层括号，不能靠「到第一个右括号为止」去截
    .filter((line) => {
      const t = line.trim()
      if (!t.startsWith("（")) return true
      if (t.startsWith("（上一条 QQ 消息之后")) return false
      if (t.startsWith("（最近 10 分钟，别的窗口有对话")) return false
      if (t.startsWith("（这是 QQ 私聊")) return false
      if (t.startsWith("（这是 QQ 群聊")) return false
      // 只删桥接固定句式的系统注记，不误删以「（投递复核：」开头的普通用户消息
      if (/^（投递复核：(?:上一条用户消息|上一条是附件消息|你在处理上一条|这些是用户在你上一轮|你上一条回复已经生成|请直接回复这些消息|前面还有|还有 )/.test(t)) return false
      return true
    })
    .join("\n")
    .trim()
}

function isAfterglow(text: string): boolean {
  return cleanUserText(text).startsWith("【余波】")
}

/** 上次喂过上下文的时间点，避免重复注入 */
const WAKE_STATE = join(ROOT, ".wake-context.json")

/** 这次唤醒能不能把「其他窗口的原文」喂进来：配了本地模型且当前不在本地时，一律不喂 */
function wakeContextAllowed(prefer?: string): boolean {
  const o = config().models
  if (!o.local) return true // 纯云端部署：本来就没有可切换的本地，抽屉也不启用
  // 本地保护：锁定时这一轮最后一定在云端跑，跨窗口原文一律不喂
  if (localLockOn()) return false
  const cur = lastCtx ? modelIdOf(lastCtx) : ""
  const actual = prefer === "cloud" ? "cloud" : prefer === "local" ? "local" : (cur === o.local ? "local" : "cloud")
  return actual === "local"
}

/** 行首的 [私聊｜…]、行尾的（这是 QQ 私聊：…）都是桥接加的注解，注入前剥掉 */
function stripChannelNotes(text: string, role: string): string {
  let t = String(text || "").trim()
  if (role === "user") t = t.replace(/^\[(私聊|群聊)[^\]]*\]\s*/, "")
  t = t.replace(/\s*（这是 QQ[^）]*）\s*$/s, "")
  return t.trim()
}

/** 按字符（不是 UTF-16 单元）截断，避免切断 emoji 的代理对 */
function cutChars(text: string, n: number): string {
  const arr = Array.from(text)
  return arr.length <= n ? text : arr.slice(0, n).join("")
}

/**
 * 取「上次唤醒之后、其他窗口新增的对话」，喂给 home 这个总脑。
 * 只读 conversations 归档；返回结果和新的水位，由调用方在发送成功后再提交水位。
 */
function peekRecentContext(maxItems = 20, maxChars = 1500): { text: string; nextAt: string } | null {
  try {
    if (!existsSync(CONV_DIR)) return null
    const scanStart = new Date().toISOString()
    let lastAt = 0
    try { lastAt = Date.parse(JSON.parse(readFileSync(WAKE_STATE, "utf8")).lastAt || "") || 0 } catch { /* ignore */ }
    if (!lastAt) lastAt = Date.now() - 10 * 60_000 // 首次只喂最近 10 分钟
    const files = readdirSync(CONV_DIR).filter((f) => f.endsWith(".jsonl")).sort().slice(-4)
    const items: Array<{ t: string; src: string; role: string; text: string }> = []
    for (const f of files) {
      for (const line of readFileSync(join(CONV_DIR, f), "utf8").split("\n")) {
        if (!line.trim()) continue
        let rec: any
        try { rec = JSON.parse(line) } catch { continue }
        const ts = Date.parse(rec.t || "")
        if (!Number.isFinite(ts) || ts <= lastAt) continue
        const src = String(rec.src || "")
        if (src === ROLE || src.startsWith(`${ROLE}-`)) continue // 自己这一路的发言不复读
        items.push({ t: rec.t, src, role: String(rec.role || ""), text: String(rec.text || "") })
      }
    }
    // 水位取最大值，避免乱序时间戳把水位带回去、下一轮重复喂
    let nextAt = scanStart
    for (const it of items) {
      const ts = Date.parse(it.t)
      if (Number.isFinite(ts) && ts > (Date.parse(nextAt) || 0)) nextAt = it.t
    }
    if (!items.length) return { text: "", nextAt }
    const picked = items.slice(-maxItems)
    const label = (src: string) => (src.startsWith("group") ? "群聊" : src === "qq" ? "QQ私聊" : src === "cli" ? "终端" : "另一窗口")
    const header = "—— 你不在的这段时间，其他窗口 ——"
    // 从最新一行往前累加，保证「最新发生的事」一定在；超出预算的旧内容会先被舍掉
    const lines: string[] = []
    let used = header.length
    for (let i = picked.length - 1; i >= 0; i--) {
      const r = picked[i]
      const d = new Date(r.t)
      const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
      const who = r.role === "user" ? "用户" : "你"
      const body = cutChars(stripChannelNotes(r.text, r.role).replace(/\s+/g, " "), 120)
      const line = `[${label(r.src)} ${hm}] ${who}：${body}`
      if (used + line.length + 1 > maxChars) break
      lines.unshift(line)
      used += line.length + 1
    }
    if (!lines.length) return { text: "", nextAt }
    const omitted = lines.length < picked.length ? "（更早的几条省略）\n" : ""
    return { text: `${header}\n${omitted}${lines.join("\n")}`, nextAt }
  } catch (e) {
    log(`wake context failed ${String(e)}`)
    return null
  }
}

/** 发送成功后再推进水位：发不出去的这段下次还能补上 */
function commitWakeContext(nextAt: string): void {
  try { atomicWrite(WAKE_STATE, JSON.stringify({ lastAt: nextAt })) } catch (e) { log(`wake context commit failed ${String(e)}`) }
}

/** 只有 home（总脑）在定时唤醒时补一段其他窗口的动静；返回文本和待提交的水位 */
function wakeSuffix(prefer?: string): { text: string; nextAt: string | null } {
  if (ROLE !== "home") return { text: "", nextAt: null }
  if (!wakeContextAllowed(prefer)) {
    log("wake context skipped · 当前不是本地模型，不喂其他窗口原文")
    return { text: "", nextAt: null }
  }
  const ctx = peekRecentContext()
  if (!ctx || !ctx.text) return { text: "", nextAt: null }
  return { text: `\n\n${ctx.text}`, nextAt: ctx.nextAt }
}

/** 记一笔「我主动发出去的东西」：隔很久用户才回时，靠它回忆前因后果 */
function logProactive(rec: { kind: string; text?: string; path?: string; name?: string }): void {
  try {
    mkdirSync(PROACTIVE_DIR, { recursive: true, mode: 0o700 })
    const entry = { t: new Date().toISOString(), src: ROLE, target: CHANNEL === "group" ? "group" : "private", ...rec }
    appendFileSync(join(PROACTIVE_DIR, `${dayOf()}.jsonl`), `${JSON.stringify(entry)}\n`, { mode: 0o600 })
  } catch (e) { log(`proactive log failed ${String(e)}`) }
}

/** 读最近 hours 小时内主动发出去的记录（按时间升序返回最后 limit 条） */
function readProactive(hours = 24, limit = 20, includeGroup = false): Array<{ t: string; kind: string; text?: string; name?: string; src?: string }> {
  try {
    if (!existsSync(PROACTIVE_DIR)) return []
    const h = Math.max(1, Math.min(168, hours))
    const since = Date.now() - h * 3_600_000
    const need = Math.min(9, Math.ceil(h / 24) + 1)
    const files = readdirSync(PROACTIVE_DIR).filter((f) => f.endsWith(".jsonl")).sort().slice(-need)
    const out: Array<{ t: string; kind: string; text?: string; name?: string; src?: string }> = []
    for (const f of files) {
      for (const line of readFileSync(join(PROACTIVE_DIR, f), "utf8").split("\n")) {
        if (!line.trim()) continue
        let rec: any
        try { rec = JSON.parse(line) } catch { continue }
        const ts = Date.parse(rec.t || "")
        if (!Number.isFinite(ts) || ts < since) continue
        if (!includeGroup && rec.target === "group") continue
        out.push({ t: rec.t, kind: String(rec.kind || "reach"), text: rec.text, name: rec.name, src: rec.src })
      }
    }
    return out.sort((a, b) => Date.parse(a.t) - Date.parse(b.t)).slice(-limit)
  } catch { return [] }
}

const recentArchived: Array<{ role: string; text: string; at: number }> = []
function archive(message: any): boolean {
  try {
    if (typeof message?.customType === "string" && message.customType.startsWith("life-world-")) return false
    const role = message?.role
    if (role !== "user" && role !== "assistant") return false
    let text = messageText(message).trim()
    if (!text) return false
    if (role === "assistant") text = assistantVisibleText(text).trim()
    if (!text) return false
    if (role === "user") {
      if (isAfterglow(text)) return false
      if (text.includes(WAKE_MARK)) return false
      text = cleanUserText(stripProfileHint(text))
    }
    if (!text) return false
    // 超限重发：桥接会把同一条重发一次，10 秒内同角色同长文本只归档一次
    const now = Date.now()
    while (recentArchived.length && now - recentArchived[0].at > 10_000) recentArchived.shift()
    if (text.length > 20 && recentArchived.some((x) => x.role === role && x.text === text)) return false
    const t = new Date(message?.timestamp || Date.now()).toISOString()
    const id = String(message?.id || createHash("sha1").update(`${role}|${t}|${text}`).digest("hex"))
    if (archived.has(id)) return false
    archived.add(id)
    mkdirSync(CONV_DIR, { recursive: true, mode: 0o700 })
    // src 标明这句话来自哪个窗口：qq / home / group-xxx
    const src = ROLE === "group" ? `group-${process.env.LIFE_WORLD_GROUP_ID || "?"}` : ROLE
    appendFileSync(join(CONV_DIR, `${dayOf(new Date(t))}.jsonl`), `${JSON.stringify({ id, t, role, text, src })}\n`, { mode: 0o600 })
    indexRecord({ id, t, role, text, src })
    recentArchived.push({ role, text, at: now })
    return true
  } catch (e) { log(`archive failed ${String(e)}`) }
  return false
}

function messageText(message: any): string {
  const content = message?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content.filter((p: any) => p?.type === "text" && typeof p.text === "string").map((p: any) => p.text).join("\n")
  }
  return ""
}

/** 从 message 最后一个文本块剥离尾部 <pad>，保留其他块（thinking/toolCall/前文文本）及原有顺序 */
function stripMessageTailPad(message: any): { pad: any; message: any } {
  const content = message?.content
  if (typeof content === "string") {
    const p = parsePadOnlyReply(content)
    return p.pad ? { pad: p.pad, message: { ...message, content: p.reply } } : { pad: null, message }
  }
  if (!Array.isArray(content)) return { pad: null, message }
  let lastIdx = -1
  for (let i = content.length - 1; i >= 0; i--) {
    if (content[i]?.type === "text" && typeof content[i].text === "string") { lastIdx = i; break }
  }
  if (lastIdx < 0) return { pad: null, message }
  const p = parsePadOnlyReply(content[lastIdx].text)
  if (!p.pad) return { pad: null, message }
  const next = content.slice()
  next[lastIdx] = { ...content[lastIdx], text: p.reply }
  return { pad: p.pad, message: { ...message, content: next } }
}
/** 当前会话是否走云端（和 before_agent_start 同一口径；云端不参与 PAD 上报） */
function cloudActiveFor(ctx: any): boolean {
  try {
    const o = config().models
    return !!o.local && modelIdOf(ctx) !== o.local
  } catch { return false }
}

function allRecords(): Record_[] {
  const out: Record_[] = []
  try {
    if (!existsSync(CONV_DIR)) return out
    const files = readdirSync(CONV_DIR).filter((f) => f.endsWith(".jsonl")).sort()
    for (const f of files) {
      for (const line of readFileSync(join(CONV_DIR, f), "utf8").split("\n")) {
        if (!line.trim()) continue
        try {
          const r = JSON.parse(line) as Record_
          if (r && typeof r.t === "string" && typeof r.text === "string" && (r.role === "user" || r.role === "assistant")) out.push(r)
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  const order: string[] = []
  const byId = new Map<string, Record_>()
  for (const r of out) {
    if (!r.id) continue
    if (!byId.has(r.id)) order.push(r.id)
    byId.set(r.id, r)
  }
  return order.map((id) => byId.get(id) as Record_)
}

let indexStale = false
/** 索引是否已完成过回填；完成前/索引坏了就退回读文件 */
function indexReady(): boolean {
  if (indexStale) return false
  try {
    const db = openMemIndex()
    if (!db) return false
    const row = db.prepare("SELECT value FROM meta WHERE key = 'backfilled'").get()
    return String(row?.value || "") === "1"
  } catch { return false }
}

/** 索引写失败：立刻让本进程退回文件读，并在 60 秒后重试回填 */
let staleRetry: any = null
function scheduleIndexRetry(): void {
  if (staleRetry) return
  staleRetry = setTimeout(() => {
    staleRetry = null
    memBackfilled = false
    backfillMemoryIndex()
    // 这次还没修好就继续排，别让本进程永远停在文件读
    if (indexStale) scheduleIndexRetry()
  }, 60_000)
  ;(staleRetry as any).unref?.()
}
function markIndexStale(): void {
  indexStale = true
  memBackfilled = false
  try {
    const db = openMemIndex()
    db?.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('backfilled', '0')").run()
  } catch { /* 库还锁着就算了，本进程已经退回文件读 */ }
  scheduleIndexRetry()
}

function mapRow(r: any): Record_ {
  return {
    id: String(r.id), t: String(r.t), role: r.role === "assistant" ? "assistant" : "user", text: String(r.text),
    src: r.src ? String(r.src) : undefined,
  }
}

/** 走 SQLite 读；索引没准备好返回 null，由调用方退回文件扫描 */
function dbQuery(sql: string, ...params: any[]): Record_[] | null {
  try {
    if (!indexReady()) return null
    const db = openMemIndex()
    if (!db) return null
    return db.prepare(sql).all(...params).map(mapRow)
  } catch { return null }
}

/** 索引不可用时的文件回退；同一次记忆注入里多次回退只扫一遍盘 */
let fileScanCache: { at: number; list: Record_[] } | null = null
function allRecordsCached(): Record_[] {
  if (fileScanCache && Date.now() - fileScanCache.at < 5000) return fileScanCache.list
  const list = allRecords()
  fileScanCache = { at: Date.now(), list }
  return list
}

function allRecordsFast(): Record_[] {
  return dbQuery("SELECT id,t,role,text,src FROM msg ORDER BY t ASC, rowid ASC") || allRecordsCached()
}

function recordsSince(iso: string): Record_[] {
  return dbQuery("SELECT id,t,role,text,src FROM msg WHERE t >= ? ORDER BY t ASC, rowid ASC", iso)
    || allRecordsCached().filter((r) => r.t >= iso)
}

function recordsInRange(from: string, to: string): Record_[] {
  return dbQuery("SELECT id,t,role,text,src FROM msg WHERE day >= ? AND day <= ? ORDER BY t ASC, rowid ASC", from, to)
    || allRecordsCached().filter((r) => { const d = dayOf(new Date(r.t)); return d >= from && d <= to })
}

function recordsOnDay(day: string): Record_[] {
  return dbQuery("SELECT id,t,role,text,src FROM msg WHERE day = ? ORDER BY t ASC, rowid ASC", day)
    || allRecordsCached().filter((r) => dayOf(new Date(r.t)) === day)
}

// ———————— FTS5 记忆索引 ————————
let memDb: any = undefined
let memBackfilled = false

function openMemIndex(): any {
  if (memDb !== undefined) return memDb
  try {
    const req = createRequire(import.meta.url)
    const { DatabaseSync } = req("node:sqlite")
    memDb = new DatabaseSync(MEM_INDEX_FILE)
    try { memDb.exec("PRAGMA journal_mode=WAL") } catch { /* ignore */ }
    try { memDb.exec("PRAGMA busy_timeout=5000") } catch { /* ignore */ }
    try { memDb.exec("PRAGMA synchronous=NORMAL") } catch { /* ignore */ }
    try { chmodSync(MEM_INDEX_FILE, 0o600) } catch { /* ignore */ }
    memDb.exec("CREATE TABLE IF NOT EXISTS msg (id TEXT PRIMARY KEY, day TEXT, t TEXT, role TEXT, text TEXT)")
    // 老库补 src 列：群聊/网关/终端的来源不能再丢了
    try {
      const cols = memDb.prepare("PRAGMA table_info(msg)").all().map((c: any) => String(c.name))
      if (!cols.includes("src")) memDb.exec("ALTER TABLE msg ADD COLUMN src TEXT")
    } catch { /* ignore */ }
    memDb.exec("CREATE VIRTUAL TABLE IF NOT EXISTS msg_fts USING fts5(id UNINDEXED, text, tokenize=trigram)")
    memDb.exec("CREATE TABLE IF NOT EXISTS mem (id TEXT PRIMARY KEY, strength REAL DEFAULT 1, uses INTEGER DEFAULT 0, last_used TEXT)")
    memDb.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)")
    memDb.exec("CREATE TABLE IF NOT EXISTS access (id TEXT, t TEXT)")
    memDb.exec("CREATE INDEX IF NOT EXISTS idx_access_id ON access(id)")
    memDb.exec("CREATE TABLE IF NOT EXISTS edges (a TEXT, b TEXT, w REAL DEFAULT 0, last TEXT, PRIMARY KEY(a,b))")
    log("memory index opened")
  } catch (e) {
    log(`memory index unavailable ${String(e)}`)
    memDb = null
  }
  return memDb
}

function strengthMap(): Map<string, number> {
  const out = new Map<string, number>()
  try {
    const db = openMemIndex()
    if (!db) return out
    for (const r of db.prepare("SELECT id, strength FROM mem").all()) out.set(String(r.id), Number(r.strength) || 1)
  } catch { /* ignore */ }
  return out
}

/** 被检索命中就加强（艾宾浩斯式复习） */
function reinforce(ids: string[]): void {
  const cfg = config().memory.decay
  if (!cfg.enabled || !ids.length) return
  try {
    const db = openMemIndex()
    if (!db) return
    const list = [...new Set(ids)].slice(0, 50)
    if (!list.length) return
    const marks = list.map(() => "?").join(",")
    const now = new Date().toISOString()
    db.exec("BEGIN IMMEDIATE")
    try {
      db.prepare(`UPDATE mem SET strength = min(?, strength + ?), uses = uses + 1, last_used = ? WHERE id IN (${marks})`)
        .run(cfg.maxStrength, cfg.hitBoost, now, ...list)
      db.exec("COMMIT")
    } catch (e) {
      try { db.exec("ROLLBACK") } catch { /* ignore */ }
      throw e
    }
  } catch (e) { log(`reinforce failed ${String(e)}`) }
}

/** 按半衰期整体衰减：只降强度，不删记录 */
function decayStrengths(): boolean {
  const cfg = config().memory.decay
  if (!cfg.enabled) return false
  try {
    const db = openMemIndex()
    if (!db) return false
    const state = readWorld()
    const now = Date.now()
    const last = state.lastDecay ? Date.parse(state.lastDecay) : 0
    const days = last ? (now - last) / 86_400_000 : 0
    if (!Number.isFinite(days) || days < 0.25) {
      // 首次没有标记：写一个起点，下次才按天数衰减
      if (!state.lastDecay) {
        if (!updateWorld((s) => { s.lastDecay = new Date(now).toISOString() })) log("decay 标记没写进去，下轮可能重复衰减")
        return true
      }
      return false
    }
    const factor = Math.pow(0.5, days / Math.max(1, cfg.halfLifeDays))
    db.prepare("UPDATE mem SET strength = max(?, strength * ?)").run(cfg.minStrength, factor)
    if (!updateWorld((s) => { s.lastDecay = new Date(now).toISOString() })) log("decay 标记没写进去，下轮可能重复衰减")
    log(`decay applied ×${factor.toFixed(3)} · ${days.toFixed(1)}d`)
    return true
  } catch (e) { log(`decay failed ${String(e)}`); return false }
}

// ———————— ACT-R 激活 / Hebbian 联想 ————————
function accessMap(): Map<string, number[]> {
  const out = new Map<string, number[]>()
  try {
    const db = openMemIndex()
    if (!db) return out
    for (const r of db.prepare("SELECT id, t FROM access").all()) {
      const t = Date.parse(String(r.t)) || 0
      if (!t) continue
      const key = String(r.id)
      const arr = out.get(key) || []
      arr.push(t)
      out.set(key, arr)
    }
  } catch { /* ignore */ }
  return out
}

/** ACT-R 基级激活：B = ln(Σ age^-d)；没有访问记录返回 -Infinity */
function actrBase(times: number[], now: number, d: number): number {
  if (!times.length) return Number.NEGATIVE_INFINITY
  let sum = 0
  for (const t of times) sum += Math.pow(Math.max(0.001, (now - t) / 1000), -d)
  return sum > 0 ? Math.log(sum) : Number.NEGATIVE_INFINITY
}

function recordAccess(ids: string[]): void {
  if (!ids.length) return
  try {
    const db = openMemIndex()
    if (!db) return
    const cfg = config().memory.actr
    const now = new Date().toISOString()
    const ins = db.prepare("INSERT INTO access (id, t) VALUES (?,?)")
    const prune = db.prepare("DELETE FROM access WHERE id = ? AND rowid NOT IN (SELECT rowid FROM access WHERE id = ? ORDER BY t DESC LIMIT ?)")
    db.exec("BEGIN IMMEDIATE")
    try {
      for (const id of [...new Set(ids)]) { ins.run(id, now); prune.run(id, id, cfg.maxAccess) }
      db.exec("COMMIT")
    } catch (e) {
      try { db.exec("ROLLBACK") } catch { /* ignore */ }
      throw e
    }
  } catch (e) { log(`recordAccess failed ${String(e)}`) }
}

function learnEdges(ids: string[]): void {
  const cfg = config().memory.association
  if (!cfg.enabled) return
  const list = [...new Set(ids)].slice(0, 5)
  if (list.length < 2) return
  try {
    const db = openMemIndex()
    if (!db) return
    const now = new Date().toISOString()
    const up = db.prepare("INSERT INTO edges (a,b,w,last) VALUES (?,?,?,?) ON CONFLICT(a,b) DO UPDATE SET w = min(?, w + ?), last = excluded.last")
    db.exec("BEGIN IMMEDIATE")
    try {
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i] < list[j] ? list[i] : list[j]
          const b = list[i] < list[j] ? list[j] : list[i]
          up.run(a, b, cfg.learnRate, now, cfg.maxWeight, cfg.learnRate)
        }
      }
      db.exec("COMMIT")
    } catch (e) {
      try { db.exec("ROLLBACK") } catch { /* ignore */ }
      throw e
    }
  } catch (e) { log(`learnEdges failed ${String(e)}`) }
}

/** 一跳扩散：从种子出发，按（衰减后的）边权给邻居加分 */
function spreadScores(seeds: string[], cfg: AssociationOptions): Map<string, number> {
  const out = new Map<string, number>()
  if (!cfg.enabled || !seeds.length) return out
  try {
    const db = openMemIndex()
    if (!db) return out
    const marks = seeds.map(() => "?").join(",")
    const rows = db.prepare(`SELECT a, b, w, last FROM edges WHERE a IN (${marks}) OR b IN (${marks})`).all(...seeds, ...seeds)
    const seedSet = new Set(seeds)
    const now = Date.now()
    for (const r of rows) {
      const days = Math.max(0, (now - (Date.parse(String(r.last)) || now)) / 86_400_000)
      const w = Number(r.w) * Math.exp(-cfg.decayPerDay * days)
      if (!(w > 0)) continue
      const a = String(r.a)
      const b = String(r.b)
      if (seedSet.has(a)) out.set(b, (out.get(b) || 0) + w)
      if (seedSet.has(b)) out.set(a, (out.get(a) || 0) + w)
    }
  } catch (e) { log(`spreadScores failed ${String(e)}`) }
  return new Map([...out.entries()].sort((x, y) => y[1] - x[1]).slice(0, cfg.maxNeighbors))
}

/** 每日边衰减 + 清理弱边 */
function decayEdges(): void {
  const cfg = config().memory.association
  if (!cfg.enabled) return
  try {
    // 边衰减有自己的每日标记，不跟着记忆强度的 lastDecay 走
    const state = readWorld()
    if (state.lastEdgeDecay && dayOf(new Date(state.lastEdgeDecay)) === dayOf()) return
    const db = openMemIndex()
    if (!db) return
    const now = new Date().toISOString()
    db.prepare("UPDATE edges SET w = w * max(0.01, exp(-? * max(0, julianday(?) - julianday(last)))), last = ?").run(cfg.decayPerDay, now, now)
    db.exec("DELETE FROM edges WHERE w < 0.02")
    if (!updateWorld((s) => { s.lastEdgeDecay = now })) log("edge decay 标记没写进去，下轮可能重复衰减")
  } catch (e) { log(`decayEdges failed ${String(e)}`) }
}

/** 用同一天相邻的对话生成弱共现边（Hebbian 的“先后出现”版本） */
function bootstrapCooccurrence(db: any, all: Record_[]): void {
  if (!config().memory.association.bootstrap) return
  try {
    const byDay = new Map<string, Record_[]>()
    for (const r of all) {
      const d = dayOf(new Date(r.t))
      if (!byDay.has(d)) byDay.set(d, [])
      byDay.get(d)!.push(r)
    }
    const ins = db.prepare("INSERT OR IGNORE INTO edges (a,b,w,last) VALUES (?,?,?,?)")
    let added = 0
    db.exec("BEGIN IMMEDIATE")
    try {
      for (const list of byDay.values()) {
        list.sort((a, b) => Date.parse(a.t) - Date.parse(b.t))
        for (let i = 1; i < list.length; i++) {
          const p = list[i - 1]
          const c = list[i]
          const a = p.id < c.id ? p.id : c.id
          const b = p.id < c.id ? c.id : p.id
          const info = ins.run(a, b, 0.03, c.t)
          if (Number(info?.changes || 0) > 0) added++
        }
      }
      db.exec("COMMIT")
    } catch (e) {
      try { db.exec("ROLLBACK") } catch { /* ignore */ }
      throw e
    }
    if (added) log(`association bootstrap · ${added} edges`)
  } catch (e) { log(`bootstrapCooccurrence failed ${String(e)}`) }
}

function indexRecord(r: Record_): void {
  try {
    const db = openMemIndex()
    if (!db) return
    db.exec("BEGIN IMMEDIATE")
    try {
      const info = db.prepare("INSERT OR IGNORE INTO msg (id, day, t, role, text, src) VALUES (?,?,?,?,?,?)").run(r.id, dayOf(new Date(r.t)), r.t, r.role, r.text, r.src || "")
      if (Number(info?.changes || 0) > 0) {
        db.prepare("INSERT INTO msg_fts (id, text) VALUES (?,?)").run(r.id, r.text)
        db.prepare("INSERT OR IGNORE INTO mem (id) VALUES (?)").run(r.id)
      } else if (r.src) {
        // 行已存在但 src 为空（旧版本索引/回填留下的）：补来源，不重复写 FTS
        db.prepare("UPDATE msg SET src = ? WHERE id = ? AND (src IS NULL OR src = '')").run(r.src, r.id)
      }
      db.exec("COMMIT")
    } catch (e) {
      try { db.exec("ROLLBACK") } catch { /* ignore */ }
      throw e
    }
  } catch (e) {
    log(`indexRecord failed ${String(e)}`)
    // 归档已落盘但索引没写进去：退回文件读，稍后重试回填，别让记忆静默缺一条
    markIndexStale()
  }
}

/** 回填锁：避免多个会话同时灌库；10 分钟视为过期 */
function takeBackfillLock(name: string): boolean {
  const lock = join(ROOT, `.${name}.lock`)
  try {
    const fd = openSync(lock, "wx", 0o600) // 原子创建，TOCTOU 交给内核
    writeFileSync(fd, String(process.pid))
    closeSync(fd)
    return true
  } catch {
    try {
      // 过期且持有者确实不在才抢；释放时也只删自己的
      if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs >= 600_000 && !procAlive(lockHolderPid(lock))) {
        unlinkSync(lock)
        const fd = openSync(lock, "wx", 0o600)
        writeFileSync(fd, String(process.pid))
        closeSync(fd)
        return true
      }
    } catch { /* ignore */ }
    return false
  }
}
function releaseBackfillLock(name: string): void {
  try {
    const lock = join(ROOT, `.${name}.lock`)
    if (lockHolderPid(lock) === process.pid) unlinkSync(lock)
  } catch { /* ignore */ }
}

function backfillMemoryIndex(): void {
  if (memBackfilled) return
  memBackfilled = true
  if (!takeBackfillLock("backfill")) {
    // 别的进程在灌，60 秒后再试（必须重新调用，否则本进程永远不回填）
    const t = setTimeout(() => { memBackfilled = false; backfillMemoryIndex() }, 60_000)
    ;(t as any).unref?.()
    return
  }
  try {
    const db = openMemIndex()
    if (!db) return
    // 旧版本只有 msg 没有 mem，补一次
    try { db.exec("INSERT OR IGNORE INTO mem (id) SELECT id FROM msg WHERE id NOT IN (SELECT id FROM mem)") } catch { /* ignore */ }
    const all = allRecords()
    let added = 0
    const CHUNK = 500
    for (let i = 0; i < all.length; i += CHUNK) {
      const slice = all.slice(i, i + CHUNK)
      db.exec("BEGIN IMMEDIATE")
      try {
        const ins = db.prepare("INSERT OR IGNORE INTO msg (id, day, t, role, text, src) VALUES (?,?,?,?,?,?)")
        const fixSrc = db.prepare("UPDATE msg SET src = ? WHERE id = ? AND (src IS NULL OR src = '')")
        const insF = db.prepare("INSERT INTO msg_fts (id, text) VALUES (?,?)")
        const insM = db.prepare("INSERT OR IGNORE INTO mem (id) VALUES (?)")
        for (const r of slice) {
          const info = ins.run(r.id, dayOf(new Date(r.t)), r.t, r.role, r.text, r.src || "")
          if (Number(info?.changes || 0) > 0) { insF.run(r.id, r.text); insM.run(r.id); added++ }
          // 老索引里已有的行是 INSERT OR IGNORE 跳过的，src 可能为空：补一次
          else if (r.src) fixSrc.run(r.src, r.id)
        }
        db.exec("COMMIT")
      } catch (e) {
        try { db.exec("ROLLBACK") } catch { /* ignore */ }
        throw e
      }
    }
    if (added) log(`memory index backfilled ${added}`)
    bootstrapCooccurrence(db, all)
    // 回填完成后才允许走 SQLite 读路径；失败/没跑完就继续读文件
    try { db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('backfilled', '1')").run() } catch { /* ignore */ }
    indexStale = false
  } catch (e) {
    log(`backfill failed ${String(e)}`)
    if (indexStale) { memBackfilled = false; scheduleIndexRetry() }
  }
  finally { releaseBackfillLock("backfill") }
}

function ftsChatIds(query: string, from: string | undefined, to: string | undefined, role: string, limit: number): string[] {
  const db = openMemIndex()
  if (!db) return []
  const q = String(query || "").trim()
  if (!q) return []
  const filters: string[] = []
  const params: any[] = []
  if (from) { filters.push("m.day >= ?"); params.push(from) }
  if (to) { filters.push("m.day <= ?"); params.push(to) }
  if (role !== "any") { filters.push("m.role = ?"); params.push(role) }
  const where = filters.length ? ` AND ${filters.join(" AND ")}` : ""
  try {
    if (q.replace(/\s+/g, "").length >= 3) {
      // trigram：3 字以上走 MATCH，前缀/子串都能命中
      const phrase = `"${q.replace(/"/g, '""')}"`
      const rows = db.prepare(`SELECT m.id AS id FROM msg_fts JOIN msg m ON m.id = msg_fts.id WHERE msg_fts MATCH ?${where} ORDER BY bm25(msg_fts) LIMIT ?`).all(phrase, ...params, limit)
      return rows.map((r: any) => String(r.id))
    }
    // 2 字：LIKE 回退（trigram 索引仍能帮上忙）
    const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`
    const rows = db.prepare(`SELECT m.id AS id FROM msg m WHERE m.text LIKE ? ESCAPE '\\'${where} ORDER BY m.t DESC LIMIT ?`).all(like, ...params, limit)
    return rows.map((r: any) => String(r.id))
  } catch (e) {
    log(`fts search failed ${String(e)}`)
    return []
  }
}

function diaryTitle(day: string): string {
  const raw = readText(join(DIARY_DIR, `${day}.md`))
  for (const line of raw.split("\n")) {
    const t = line.replace(/^[#>\s-]+/, "").trim()
    if (t) return t.slice(0, 40)
  }
  return ""
}

/** 正文「我是谁」：去掉维护说明段（不注入），按上限截断 */
function selfCoreText(): string {
  let text = readText(SELF_FILE)
  if (!text) return ""
  // 维护说明：只剥「文件开头附近、且确实闭合」的那一段，避免注释没闭合时把正文一起吞掉
  const at = text.search(/<!--\s*维护说明/)
  if (at >= 0 && at < 400) {
    const end = text.indexOf("-->", at)
    if (end > at && end - at < 3000) {
      text = text.slice(0, at) + text.slice(end + 3)
    } else {
      // 注释没闭合：只剥到第一个正文起点（标题或条目），别吞正文，也别让说明漏进提示词
      const rest = text.slice(at)
      const m = rest.match(/\n(?=##\s|-\s)/)
      text = m ? text.slice(0, at) + rest.slice(m.index) : text.slice(0, at)
    }
  }
  // 也兼容写成 markdown 小节的形式：## 维护说明 … 到下一个标题
  text = text.replace(/(^|\n)##\s*维护说明[\s\S]*?(?=\n##\s|$)/, "\n")
  text = text.trim()
  const max = Math.max(200, Number(config().memory.identity.maxChars) || 1000)
  const chars = Array.from(text) // 按码点算，别切断 emoji
  if (chars.length > max) text = `${chars.slice(0, max).join("")}\n（超出 ${max} 字上限，已截断）`
  return text
}

/** 首次启动建一份模板：文件存在星图里才有这颗主星，也给 AI 一个格式样例 */
const OPS_TEMPLATE = `<!-- 维护说明：注入时会剥掉；条目写「- 场景 → 做法」，只写可复用的流程，不写一次性经历；硬上限 500 字。 -->
- 改世界文件前先读原文件，整份改，别凭记忆覆盖。
`
function ensureOpsFile(): void {
  try {
    if (existsSync(OPS_FILE)) return
    mkdirSync(IDENTITY_DIR, { recursive: true, mode: 0o700 })
    atomicWrite(OPS_FILE, OPS_TEMPLATE)
  } catch { /* ignore */ }
}

/** 模型使用规范正文：按 500 字硬上限截断（按码点算，别切断 emoji） */
function modelRulesText(): string {
  const text = readText(MODEL_RULES_FILE)
  if (!text) return ""
  const chars = Array.from(text)
  return chars.length > MODEL_RULES_MAX_CHARS
    ? `${chars.slice(0, MODEL_RULES_MAX_CHARS).join("")}\n（超出 ${MODEL_RULES_MAX_CHARS} 字上限，已截断）`
    : text
}

/** 系统提示词：看板「记忆 → 系统提示词」编辑；随 system prompt 注入，标签「系统提示词」 */
function systemPromptDocText(): string {
  const text = readText(SYSTEM_PROMPT_FILE).replace(/^\uFEFF/, "").trim()
  if (!text) return ""
  const chars = Array.from(text)
  if (chars.length <= SYSTEM_PROMPT_MAX_CHARS) return text
  const note = `\n（超出 ${SYSTEM_PROMPT_MAX_CHARS} 字上限，已截断）`
  const keep = Math.max(0, SYSTEM_PROMPT_MAX_CHARS - Array.from(note).length)
  return `${chars.slice(0, keep).join("")}${note}`
}

/** 操作规范正文：剥掉维护说明/标题，按 500 字硬上限截断（按码点算，别切断 emoji） */
function opsCoreText(): string {
  let text = readText(OPS_FILE).replace(/^﻿/, "")
  // 维护注释没闭合（漏了 -->）：只剥到第一个正文起点（列表项/标题），别让整段说明占预算
  if (/^\s*<!--/.test(text) && !text.includes("-->")) {
    const m = text.match(/\n(?=\s*(?:[-*]\s|#{1,6}\s))/)
    text = m ? text.slice(m.index + 1) : ""
  }
  // 开头的维护说明注释和标题不注入（两种谁在前都行）
  for (;;) {
    const before = text
    const c = text.match(/^\s*<!--[\s\S]*?-->/)
    if (c) text = text.slice(c[0].length)
    const h = text.match(/^\s*#\s*操作规范[^\n]*(?:\n|$)/)
    if (h) text = text.slice(h[0].length)
    if (text === before) break
  }
  text = text.trim()
  if (!text) return ""
  const chars = Array.from(text)
  if (chars.length > OPS_MAX_CHARS) text = `${chars.slice(0, OPS_MAX_CHARS).join("")}\n（超出 ${OPS_MAX_CHARS} 字上限，已截断）`
  return text
}

/** 注入块：固定规则由代码兜底，文件里删不掉；后面的条目是 AI 自己整理的流程 */
function opsBlock(): string {
  const body = opsCoreText()
  return `${OPS_MARK}\n## 操作规范\n${OPS_RULE}${body ? `\n${body}` : ""}`
}


/** 一条记录是谁说的：群聊成员的话不能跟「用户」混在一起 */
function recordWho(r: { role: string; src?: string }): string {
  if (r.role !== "user") return "我"
  const src = String(r.src || "")
  return src.startsWith("group-") ? `群友（${src.slice(6)}）` : "用户"
}

/**
 * hydration 按 sessionId 记账：同一会话只补一次。
 * 之前是进程级布尔，靠 session_start 重置——newSession 不发事件时新会话永远补不到，
 * 进程重启也会把老会话再喂一遍。落盘 + agent_settled 成功后提交，两条都解决。
 */
const HYDRATED_FILE = join(ROOT, ".memory-hydrated.json")
const HYDRATED_KEEP_MS = 7 * 86_400_000
function hydratedMap(): Record<string, number> {
  const raw = readJson<unknown>(HYDRATED_FILE, {})
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, number> : {}
}
function hydrationDelivered(key: string): boolean {
  const at = Number(hydratedMap()[key] || 0)
  return at > 0 && Date.now() - at < HYDRATED_KEEP_MS
}
function markHydrationDelivered(key: string): void {
  // 多个窗口可能同时 settle：读改写放进 world 锁里，别丢别的会话的记录
  withWorldLock(() => {
    const map = hydratedMap()
    const now = Date.now()
    map[key] = now
    for (const [k, at] of Object.entries(map)) if (!(Number(at) >= now - HYDRATED_KEEP_MS)) delete map[k]
    atomicWrite(HYDRATED_FILE, JSON.stringify(map, null, 2))
    return true
  })
}
/** 会话历史里已经有一份 bootstrap（比如上一轮被中止但消息已落盘）就别再塞第二份 */
function sessionHasBootstrap(ctx: any): boolean {
  try {
    const branch = ctx?.sessionManager?.getBranch?.() || []
    // 兼容两种落盘形态：custom_message 条目，或 message 上带 customType
    return branch.some((e: any) =>
      (e?.type === "custom_message" && e?.customType === "life-world-bootstrap") ||
      e?.message?.customType === "life-world-bootstrap")
  } catch { return false }
}

function memoryBlock(): string {
  const c = config()
  const h = c.world.hydrate
  const cutoff = Date.now() - h.hours * 3_600_000
  // 走索引只取窗口内的；索引没准备好时自动退回文件扫描
  const recent = recordsSince(new Date(cutoff).toISOString())
  const picked: Record_[] = []
  let total = 0
  for (let i = recent.length - 1; i >= 0; i--) {
    const cost = recent[i].text.length + 24
    if (total + cost > h.chars) continue
    picked.unshift(recent[i]); total += cost
  }
  // 本地小模型优化：限制注入的历史条数（0 = 不注入，-1 = 不限制）
  const keep = c.localModel.enabled ? c.localModel.keepRecent : -1
  if (keep >= 0 && picked.length > keep) picked.splice(0, picked.length - keep)
  const lines = picked.map((r) => `[${shortStamp(r.t)}] ${recordWho(r)}：${r.text}`)
  const map: string[] = []
  const mapFrom = dayOf(new Date(Date.now() - Math.max(0, h.mapDays - 1) * 86_400_000))
  const counts = new Map<string, number>()
  for (const r of recordsInRange(mapFrom, dayOf())) {
    const d = dayOf(new Date(r.t))
    counts.set(d, (counts.get(d) || 0) + 1)
  }
  for (let i = h.mapDays - 1; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i)
    const day = dayOf(d)
    const n = counts.get(day) || 0
    const title = diaryTitle(day)
    if (n === 0 && !title) continue
    map.push(`- ${day} · ${n > 0 ? `${n} 句` : "没有对话"}${title ? ` · 《${title}》` : ""}`)
  }
  const self = selfCoreText()
  const parts = [
    "## 我的记忆",
    `最近 ${h.hours} 小时的原话（来自以前的窗口）：`,
    lines.length ? lines.join("\n") : "（最近没有对话）",
  ]
  if (map.length) parts.push("## 记忆地图", map.join("\n"))
  if (self) parts.push("## 我是谁", self)
  return parts.join("\n\n")
}

// ———————— 检索 ————————
function bigrams(text: string): string[] {
  const clean = text.replace(/[^\p{Script=Han}\p{N}a-zA-Z]/gu, "").toLowerCase()
  const out: string[] = []
  for (let i = 0; i < clean.length - 1; i++) out.push(clean.slice(i, i + 2))
  return out
}
function queryParts(q: string) {
  const phrase = q.trim().slice(0, 200)
  const tokens = phrase.split(/\s+/).filter(Boolean).slice(0, 8)
  return { tokens, bigrams: [...new Set(tokens.flatMap(bigrams))].slice(0, 64), phrase }
}
function score(text: string, q: ReturnType<typeof queryParts>): number {
  const lower = text.toLowerCase()
  let exact = 0
  for (const t of q.tokens) if (lower.includes(t.toLowerCase())) exact++
  let ratio = 0
  if (q.bigrams.length) {
    let hit = 0
    for (const b of q.bigrams) if (lower.includes(b)) hit++
    ratio = hit / q.bigrams.length
  }
  if (exact === 0 && ratio < 0.6) return 0
  return exact * 4 + (q.phrase && lower.includes(q.phrase.toLowerCase()) ? 6 : 0) + ratio * 4
}
function snippet(text: string, q: ReturnType<typeof queryParts>, width = 80): string {
  const lower = text.toLowerCase()
  let at = -1
  for (const t of q.tokens) { const i = lower.indexOf(t.toLowerCase()); if (i >= 0 && (at < 0 || i < at)) at = i }
  if (at < 0) for (const b of q.bigrams) { const i = lower.indexOf(b); if (i >= 0 && (at < 0 || i < at)) at = i }
  if (at < 0) at = 0
  const s = Math.max(0, at - width), e = Math.min(text.length, at + width)
  return `${s > 0 ? "…" : ""}${text.slice(s, e).replace(/\s+/g, " ")}${e < text.length ? "…" : ""}`
}
async function searchChat(query: string, from: string | undefined, to: string | undefined, role: string, limit: number, context: number): Promise<string[]> {
  const q = queryParts(query)
  const all = allRecordsFast()
  const hits: Array<{ i: number; score: number; at: number }> = []
  const byId = new Map(all.map((r, i) => [r.id, i]))
  const ids = ftsChatIds(query, from, to, role, Math.max(limit * 6, 60))
  if (ids.length) {
    // FTS5 命中，按 bm25 排名
    ids.forEach((id, rank) => {
      const i = byId.get(id)
      if (i === undefined) return
      hits.push({ i, score: 1000 - rank, at: Date.parse(all[i].t) || 0 })
    })
  } else {
    // 索引没建好 / 罕见查询：退回原来的双字匹配
    all.forEach((r, i) => {
      if (role !== "any" && r.role !== role) return
      const d = dayOf(new Date(r.t))
      if (from && d < from) return
      if (to && d > to) return
      const s = score(r.text, q)
      if (s > 0) hits.push({ i, score: s, at: Date.parse(r.t) || 0 })
    })
    hits.sort((a, b) => b.score - a.score || b.at - a.at)
  }
  // ACT-R 激活 + Hebbian 联想；关闭时退回旧的强度衰减
  const memCfg = config().memory
  if (memCfg.actr.enabled && hits.length) {
    const now = Date.now()
    const acc = accessMap()
    const maxBase = Math.max(...hits.map((h) => h.score), 1)
    const seeds = [...hits].sort((a, b) => b.score - a.score).slice(0, 10).map((h) => all[h.i].id)
    const spread = spreadScores(seeds, memCfg.association)
    const seen = new Set(hits.map((h) => h.i))
    const candidates: Array<{ i: number; base: number; act: number; spread: number; at: number }> = hits.map((h) => ({
      i: h.i,
      base: h.score / maxBase,
      act: actrBase(acc.get(all[h.i].id) || [], now, memCfg.actr.decay),
      spread: spread.get(all[h.i].id) || 0,
      at: h.at,
    }))
    for (const [id, sc] of spread) {
      const i = byId.get(id)
      if (i === undefined || seen.has(i)) continue
      const r = all[i]
      if (role !== "any" && r.role !== role) continue
      const d = dayOf(new Date(r.t))
      if ((from && d < from) || (to && d > to)) continue
      candidates.push({ i, base: 0, act: actrBase(acc.get(id) || [], now, memCfg.actr.decay), spread: sc, at: Date.parse(r.t) || 0 })
    }
    const finiteActs = candidates.map((c) => c.act).filter((x) => Number.isFinite(x))
    const minA = finiteActs.length ? Math.min(...finiteActs) : 0
    const maxA = finiteActs.length ? Math.max(...finiteActs) : 1
    const maxSpread = Math.max(1e-9, ...candidates.map((c) => c.spread))
    const baseW = Math.max(0, 1 - memCfg.actr.weight - memCfg.association.weight)
    for (const c of candidates) {
      const actNorm = Number.isFinite(c.act) ? (maxA === minA ? 0.5 : (c.act - minA) / (maxA - minA)) : 0
      const spreadNorm = c.spread / maxSpread
      c.base = baseW * c.base + memCfg.actr.weight * actNorm + memCfg.association.weight * spreadNorm
    }
    candidates.sort((a, b) => b.base - a.base || b.at - a.at)
    const top = candidates.slice(0, limit)
    recordAccess(top.map((c) => all[c.i].id))
    learnEdges(top.slice(0, 5).map((c) => all[c.i].id))
    hits.length = 0
    for (const c of top) hits.push({ i: c.i, score: c.base, at: c.at })
  } else if (memCfg.decay.enabled && hits.length) {
    const strengths = strengthMap()
    for (const h of hits) {
      const s = Number(strengths.get(all[h.i].id) ?? 1)
      h.score *= 0.7 + 0.3 * Math.min(1, Math.max(0, s / 2))
    }
    hits.sort((a, b) => b.score - a.score || b.at - a.at)
    reinforce(hits.slice(0, limit).map((h) => all[h.i].id))
  }
  const lines: string[] = []
  for (const h of hits.slice(0, limit)) {
    for (let i = Math.max(0, h.i - context); i <= Math.min(all.length - 1, h.i + context); i++) {
      const r = all[i]
      const body = i === h.i ? snippet(r.text, q) : r.text.slice(0, 120)
      lines.push(`${i === h.i ? "▶" : " "} [${shortStamp(r.t)} ${recordWho(r)}] ${body}`)
    }
    lines.push("")
  }
  return lines.length ? lines : []
}
function walk(dir: string, out: string[] = []): string[] {
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p, out)
      else if (/\.(md|txt)$/i.test(e.name)) out.push(p)
    }
  } catch { /* ignore */ }
  return out
}
function searchFiles(dirs: string[], query: string, limit: number): string[] {
  const q = queryParts(query)
  const lines: string[] = []
  for (const file of dirs.flatMap((d) => walk(d))) {
    let content = ""
    try { content = readFileSync(file, "utf8") } catch { continue }
    content.split("\n").forEach((line, i) => {
      if (lines.length >= limit) return
      if (line.trim() && score(line, q) > 0) lines.push(`[${basename(file)}:${i + 1}] ${snippet(line, q, 60)}`)
    })
    if (lines.length >= limit) break
  }
  return lines
}

// ———————— 颜文字 ————————
const KAOMOJI_MAP: Record<string, string[]> = {
  撒娇: ["amaeru", "ichaicha"], 害羞: ["hazukashii", "shy", "tereru"], 开心: ["smile", "happy", "yorokobu", "nikkori", "niconico"],
  大笑: ["ehehe", "uhuhu", "waai", "yeay", "yatta", "ahaha"], 得意: ["doya", "ehhen", "fufufu"],
  生气: ["angry", "okoru", "punpun", "iraira", "funsu", "gununu"], 赌气: ["suneru", "tsuntsun", "fuman", "punpun"],
  不爽: ["mukatsuku", "jitome", "shikametsura", "shirome"], 难过: ["sad", "kanashii", "shonbori", "sabishii"],
  哭: ["cry", "uruuru", "nakiwarai"], 爱: ["love", "kyun", "dokidoki", "meromero", "zukyun", "heart"],
  亲亲: ["chu", "kiss", "peropero"], 抱抱: ["hug", "gyu", "dakitsuku", "nadenade", "nakayoshi"],
  无语: ["yareyare", "akireru", "oteage", "chin"], 失望: ["gakkari", "dame", "muri", "konwaku", "komaru"],
  惊讶: ["surprise", "shock", "kyaa", "pokaan"], 疑惑: ["gimon", "hatena", "wakaranai", "nandato"],
  睡觉: ["nemui", "suyaa", "neru", "good-night"], 吃: ["taberu", "mogumogu", "gokugoku", "delicious"],
  玩: ["game", "utau", "karaoke", "dance"], 加油: ["ganbaru", "fight", "ouen", "genki"],
  道歉: ["sorry", "sumimasen", "moushiwakenai", "ayamaru", "dogeza"], 感谢: ["thanks", "arigatou", "azasu", "orei"],
  招呼: ["aisatsu", "ohayou", "konbanwa", "hai", "yoroshiku"], 再见: ["byebye", "sayounara", "matane"],
  思考: ["kangaeru", "nayamu", "jii", "naruhodo"], 眨眼: ["wink", "kirakira", "pikapika", "star", "nagareboshi"],
  捣蛋: ["tobokeru", "hengao", "tehepero", "bishi", "waruikao", "nigawarai"], 慌乱: ["awateru", "aseru", "kinchou", "sowasowa"],
  累: ["tired", "otsukaresama", "shindoi", "mendokusai"], 冷: ["samui"], 热: ["atsui"], 下雨: ["ame"], 下雪: ["yuki"],
  钱: ["okane"], 烟花: ["hanabi", "matsuri"], 鼓掌: ["applause", "pachipachi", "banzai", "waai"],
  胜利: ["peace", "goo", "banzai"], 点头: ["ok", "nodding", "yoshiyoshi", "naruhodo"], 逃跑: ["nigeru", "kakureru"],
}
let kaoCache: Record<string, string[]> | undefined
let kaoStamp = ""
function kaomoji(): Record<string, string[]> {
  // 按 mtime+size 失效缓存：更新脚本写完文件后，下一轮就生效，不用重启 pi
  let stamp = ""
  try { const st = statSync(KAOMOJI_FILE); stamp = `${st.mtimeMs}:${st.size}` } catch { /* 文件不在就用旧缓存 */ }
  if (kaoCache && (!stamp || stamp === kaoStamp)) return kaoCache
  if (!stamp) return kaoCache || {}
  try {
    kaoCache = JSON.parse(readFileSync(KAOMOJI_FILE, "utf8"))
    kaoStamp = stamp
  } catch { kaoCache = kaoCache || {} }
  return kaoCache || {}
}
function pick<T>(list: T[], n: number): T[] {
  const a = [...list]
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]] }
  return a.slice(0, n)
}

function ok(text: string) { return { content: [{ type: "text" as const, text }] } }
function groupBlocked(tool: string): boolean { return CHANNEL === "group" || JUDGE }

function mediaTypeOf(path: string, kind?: string): "image" | "voice" | "file" {
  if (kind === "image" || kind === "voice" || kind === "file") return kind
  const ext = (path.match(/\.[A-Za-z0-9]{1,8}$/)?.[0] || "").toLowerCase()
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"].includes(ext)) return "image"
  if ([".mp3", ".wav", ".silk", ".amr", ".ogg", ".m4a", ".flac", ".aac"].includes(ext)) return "voice"
  return "file"
}

/**
 * 后台子代理：照 bg_run 的方式 detached 起 pi -p，立刻返回 job id，不占主会话这一轮。
 * 完成由 bg 轮询通知；随时用 bg_status / bg_output 查，看板也能看和关。
 */
function delegate(task: string, model?: string): string {
  if (DEPTH >= 1) return "子代理不能再开子代理。"
  let m = model || config().subagent.model || "deepseek-flash"
  // 本地保护模式：子代理也不许跑本地，默认分身在本地就强制换在线（整机资源锁，不看会话名单）
  if (localLockRaw()) {
    const c = config().models
    if (c.local && m === c.local) {
      if (!c.cloud) return "本地保护模式开着，但没配在线模型，子代理跑不了。"
      m = c.cloud
    }
  }
  mkdirSync(BG_DIR, { recursive: true, mode: 0o700 })
  const running = readBgJobs().filter((j) => j.kind !== "advisor" && bgState(j).state === "running")
  if (running.length >= BG_MAX_PARALLEL) {
    return `同时最多 ${BG_MAX_PARALLEL} 个后台任务/子代理，现在有 ${running.length} 个在跑：\n${running.map((j) => `- ${j.id} ${j.label || String(j.command || "").slice(0, 40)}`).join("\n")}`
  }
  const id = `bg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  const logPath = join(BG_DIR, `${id}.log`)
  const exitFile = join(BG_DIR, `${id}.exit`)
  const jobFile = join(BG_DIR, `${id}.json`)
  const system = "你是一个被主 agent 调用的子代理。只完成给定的任务，输出可直接使用的结果；不要闲聊，不要调用 reach_out，不要开新的子代理。"
  const args = ["-p", "--model", m, "--no-session", "--no-skills", "--no-extensions", "-e", "builtin:mcp", "-e", "builtin:codemode", "-e", "builtin:tool-search", "--no-context-files", "--system-prompt", system, task]
  const piBin = process.env.PI_BIN || "pi"
  const cmd = [piBin, ...args].map(shqPath).join(" ")
  const job = {
    id, kind: "delegate", agent: "subagent",
    label: `子代理：${String(task || "").replace(/\s+/g, " ").trim().slice(0, 46)}`,
    task: String(task || "").slice(0, 4000), model: m,
    notify: true, notified: false,
    command: cmd.slice(0, 2000),
    origin: heartbeatOwner(),
    pid: 0, startedAt: new Date().toISOString(), endedAt: null, exitCode: null,
    log: logPath, exit: exitFile, cwd: WORLD,
  }
  const finishJob = (patch: Record<string, any>) => {
    try {
      const cur = JSON.parse(readFileSync(jobFile, "utf8"))
      atomicWrite(jobFile, JSON.stringify({ ...cur, ...patch }, null, 2))
    } catch (e) { log(`delegate job update failed · ${String(e)}`) }
  }
  let child: any = null
  let fd: number | undefined
  try {
    fd = openSync(logPath, "a", 0o600)
    // 让子进程自己写退出码：主进程中途退出/重启也丢不了结果
    const runner = `(${cmd}); __bg_code=$?; printf '%s' "$__bg_code" > ${shqPath(exitFile)}`
    // 不用 -l：登录 shell 在 Debian/Ubuntu 会重设 PATH，可能把 ~/.pi/agent/bin 里的 pi 丢掉
    child = spawn("/bin/bash", ["-c", runner], {
      cwd: WORLD, detached: true,
      stdio: ["ignore", fd, fd],
      env: { ...process.env, LIFE_WORLD_DEPTH: String(DEPTH + 1), LIFE_WORLD_ROLE: "subagent" },
    })
  } catch (e) {
    return `子代理起不来：${String(e)}`
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* ignore */ } }
  }
  job.pid = child.pid || 0
  try {
    atomicWrite(jobFile, JSON.stringify(job, null, 2))
  } catch (e) {
    if (child.pid) { try { process.kill(-Number(child.pid), "SIGKILL") } catch { /* ignore */ } }
    return `子代理记录写不进去，已撤掉：${String(e)}`
  }
  child.on("error", (e: any) => {
    log(`delegate spawn failed · ${String(e)}`)
    try { appendFileSync(logPath, `spawn error: ${String(e)}\n`) } catch { /* ignore */ }
    finishJob({ endedAt: new Date().toISOString(), exitCode: 1, signal: null })
  })
  child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
    // .exit 仍然是跨重启的真源；这里补 endedAt 让看板耗时不再一直涨
    finishJob({ endedAt: new Date().toISOString(), exitCode: code, signal: signal || null })
  })
  child.unref()
  const runningNow = readBgJobs().filter((j) => j.kind !== "advisor" && bgState(j).state === "running")
  if (runningNow.length > BG_MAX_PARALLEL) {
    if (job.pid) { try { process.kill(-Number(job.pid), "SIGKILL") } catch { /* ignore */ } }
    for (const f of [jobFile, logPath, exitFile]) { try { unlinkSync(f) } catch { /* ignore */ } }
    return `同时最多 ${BG_MAX_PARALLEL} 个后台任务/子代理，这次没排上。`
  }
  return `已派给后台子代理：${id}（模型 ${m}）\n完成时会自动叫你；随时用 bg_status({ id: "${id}" }) / bg_output({ id: "${id}" }) 看；不想等了用 bg_kill({ id: "${id}" })，看板「会话」里也能看和手动关闭。`
}


/** 一次性后台顾问：旗舰模型、无上下文/人格，只注册 memory 工具；跑完走 bg 通知 */
function consultAdvisor(brief: string): string {
  const text = String(brief || "").trim()
  if (!text) return "要给顾问一个 brief（问题、背景、约束）。"
  let m = String(config().advisor?.model || "").trim()
  if (!m) return "还没配顾问模型。去看板「模型设置 → 顾问」选一个旗舰模型。"
  if (localLockRaw()) {
    const c = config().models
    if (c.local && m === c.local) {
      if (!c.cloud) return "本地保护模式开着，但没配在线模型，顾问跑不了。"
      m = c.cloud
    }
  }
  mkdirSync(BG_DIR, { recursive: true, mode: 0o700 })
  const id = `bg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  const logPath = join(BG_DIR, `${id}.log`)
  const exitFile = join(BG_DIR, `${id}.exit`)
  const jobFile = join(BG_DIR, `${id}.json`)
  const system = "你是一个资深顾问。优先给出判断、方案和风险。只有 brief 明确写着「请直接修改/执行」时才动手；否则只读、只给建议，不要改文件或执行命令。"
  const args = [
    "-p", "--model", m, "--no-session", "--no-skills", "--no-prompt-templates", "--no-context-files",
    "--no-extensions", "-e", SELF_PATH,
    "--tools", "read,bash,edit,write,memory_search,memory_day,memory_timeline,patch",
    "--system-prompt", system, text,
  ]
  const piBin = process.env.PI_BIN || "pi"
  const cmd = [piBin, ...args].map(shqPath).join(" ")
  const job = {
    id, kind: "advisor", agent: "advisor",
    label: `顾问：${text.replace(/\s+/g, " ").slice(0, 46)}`,
    brief: text.slice(0, 6000), model: m,
    notify: true, notified: false,
    command: cmd.slice(0, 2000),
    origin: heartbeatOwner(),
    pid: 0, startedAt: new Date().toISOString(), endedAt: null, exitCode: null,
    log: logPath, exit: exitFile, cwd: WORLD,
  }
  const finishJob = (patch: Record<string, any>) => {
    try {
      const cur = JSON.parse(readFileSync(jobFile, "utf8"))
      atomicWrite(jobFile, JSON.stringify({ ...cur, ...patch }, null, 2))
    } catch (e) { log(`advisor job update failed · ${String(e)}`) }
  }
  let child: any = null
  let fd: number | undefined
  try {
    fd = openSync(logPath, "a", 0o600)
    const runner = `(${cmd}); __bg_code=$?; printf '%s' "$__bg_code" > ${shqPath(exitFile)}`
    child = spawn("/bin/bash", ["-c", runner], {
      cwd: WORLD, detached: true,
      stdio: ["ignore", fd, fd],
      env: { ...process.env, LIFE_WORLD_DEPTH: String(DEPTH + 1), LIFE_WORLD_ROLE: "advisor", LIFE_WORLD_CHANNEL: "cli" },
    })
  } catch (e) {
    return `顾问起不来：${String(e)}`
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* ignore */ } }
  }
  job.pid = child.pid || 0
  try {
    atomicWrite(jobFile, JSON.stringify(job, null, 2))
  } catch (e) {
    if (child.pid) { try { process.kill(-Number(child.pid), "SIGKILL") } catch { /* ignore */ } }
    return `顾问记录写不进去，已撤掉：${String(e)}`
  }
  child.on("error", (e: any) => {
    log(`advisor spawn failed · ${String(e)}`)
    try { appendFileSync(logPath, `spawn error: ${String(e)}\n`) } catch { /* ignore */ }
    finishJob({ endedAt: new Date().toISOString(), exitCode: 1, signal: null })
  })
  child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
    finishJob({ endedAt: new Date().toISOString(), exitCode: code, signal: signal || null })
  })
  child.unref()
  return `顾问已开工：${id}（模型 ${m}）\n完成会通知你；用 bg_status({ id: "${id}" }) / bg_output({ id: "${id}" }) 看建议。`
}

// ———————— 定时器 ————————
function acquireTimerLock(): boolean {
  try {
    if (existsSync(TIMER_LOCK)) {
      const pid = Number(readFileSync(TIMER_LOCK, "utf8").trim())
      if (pid && pid !== process.pid) {
        try { process.kill(pid, 0); return false } catch { /* dead */ }
      }
    }
    writeFileSync(TIMER_LOCK, String(process.pid))
    return true
  } catch { return false }
}

/** 桥接最近 90 秒有没有心跳（和 bridgeStatus 同一个阈值） */
function bridgeAlive(): boolean {
  const st = readJson<{ lastSeen?: string }>(BRIDGE_STATE, {})
  const t = Date.parse(String(st.lastSeen || ""))
  return Number.isFinite(t) && Date.now() - t < 90_000
}

/** 桥接那边的私聊会话是不是正在跑（读它每 2 秒写一次的 busy 文件） */
function qqBusy(): boolean {
  try {
    const st = readJson<{ running?: boolean; updated?: string }>(QQ_BUSY_FILE, {})
    if (st.running !== true) return false
    const t = Date.parse(String(st.updated || ""))
    // 状态超过 30 秒没刷新：当成不忙（桥接可能重启中）
    return !Number.isFinite(t) || Date.now() - t < 30_000
  } catch { return false }
}

/** 这条闹钟该在哪个窗口醒：QQ 私聊 → 私聊；终端心跳 → 自己的 pid；其余 → 后台 */
function wakeTarget(a: Alarm): string {
  const origin = String(a.origin || "")
  if (origin === "qq" && CHANNEL !== "group" && bridgeAlive()) return "qq"
  if (origin.startsWith("cli-")) return origin
  return "home"
}

/**
 * 统一投递：qq 起源写控制命令让桥接在私聊里触发，其余走 home 的 sendTime。
 * 私聊正忙时返回 false（不写命令）——调用方会顺延/保持 pending，避免积压几十条一次性爆发。
 */
function deliverWake(a: { origin?: string; reason?: string; note?: string; continuous?: boolean }, text: string, opts: { context?: boolean } = {}): boolean {
  const target = wakeTarget(a as Alarm)
  if (target === "qq") {
    if (qqBusy()) { log("wake → qq busy, retry later"); return false }
    try {
      // hint 单独存：桥接在私聊里才拼上；回落给 home 时不能带（否则 home 也不敢 reach_out）
      const hint = a.continuous
        ? "\n（连续在场：这条是在私聊里醒的，有话就说一两句，没话可以只回 [SILENT] 安静待着；不要调用 reach_out。）"
        : "\n（这条是在私聊里醒的：直接把话写进回复里，不要调用 reach_out。）"
      appendControl({ target: "qq", action: "wake", text: `${WAKE_MARK}${text}`, wakeHint: hint, reason: String(a.reason || a.note || "").slice(0, 100) })
      log(`wake → qq · ${String(a.note || a.reason || "").slice(0, 40)}`)
      return true
    } catch (e) { log(`wake → qq failed ${String(e)}`) }
  }
  const wc = opts.context === false ? { text: "", nextAt: null } : wakeSuffix(currentModelPref())
  if (target.startsWith("cli-")) {
    // 终端心跳只由该 pid 自己投递；别的窗口/后台不能替它开一轮。
    // 不在那个进程里时（例如 home 投递后台任务完成），排一条 notify 命令让它自己醒。
    if (target !== heartbeatOwner()) {
      // 终端已经关了/pid 没了：别把通知排进无人消费的队列，回落到 home
      if (ownerAlive(target)) {
        try {
          appendControl({
            target, action: "notify", text: text + wc.text,
            reason: String(a.reason || a.note || "").slice(0, 100),
            wakeNextAt: wc.nextAt || undefined,
          })
          log(`wake → ${target} (notify)`)
          return true
        } catch (e) { log(`wake → ${target} failed ${String(e)}`); return false }
      }
      log(`wake → ${target} dead, fallback home`)
    }
    const sent = sendTime(text + wc.text)
    if (sent && wc.nextAt) commitWakeContext(wc.nextAt)
    return sent
  }
  const sent = sendTime(text + wc.text)
  if (sent && wc.nextAt) commitWakeContext(wc.nextAt)
  return sent
}

function sendTime(text: string): boolean {
  try {
    // 正在跑的这一轮里又排了一条唤醒：懒刷新要避开，免得新会话把它吞掉
    if (isAgentBusy()) wakeQueuedThisTurn = true
    const r = (piRef as any)?.sendMessage?.({ customType: "life-world-time", content: text, display: true }, { triggerTurn: true, deliverAs: "followUp" })
    log(`sendTime ${text.slice(0, 60)}`)
    return r !== false
  } catch (e) { log(`sendTime failed ${String(e)}`); return false }
}

// ———————— 主动关怀：安静时段 / 天气 ————————
function inQuietHours(now: Date, care: CareOptions): boolean {
  if (!care.quietStart || !care.quietEnd) return false
  const toMin = (s: string) => {
    const m = String(s).match(/^(\d{1,2}):(\d{2})$/)
    if (!m) return NaN
    const h = Number(m[1]); const mm = Number(m[2])
    if (!Number.isFinite(h) || !Number.isFinite(mm) || h > 23 || mm > 59) return NaN
    return h * 60 + mm
  }
  const cur = now.getHours() * 60 + now.getMinutes()
  const a = toMin(care.quietStart)
  const b = toMin(care.quietEnd)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false
  if (a === b) return false
  return a < b ? cur >= a && cur < b : cur >= a || cur < b
}

interface WeatherDoc { city: string; date: string; at: string; ok: boolean; desc?: string; tempC?: string; feelsC?: string; humidity?: string; hi?: string; lo?: string; error?: string }
/** 读当天天气缓存（weather.json 由 bin/weather.mjs 每天刷新） */
function readWeather(): WeatherDoc | null {
  try {
    const d = JSON.parse(readFileSync(WEATHER_FILE, "utf8"))
    if (!d || typeof d !== "object" || Array.isArray(d)) return null
    return d as WeatherDoc
  } catch { return null }
}
/** 只返回「今天、且成功」的那条，别把昨天的天气注入进去 */
function weatherText(): string {
  const w = readWeather()
  if (!w || !w.ok || w.date !== dayOf() || !w.city) return ""
  // 只放当天概要：此刻的温度会过时，要现查就让 AI 自己调 weather
  const desc = w.desc || ""
  const range = w.lo && w.hi ? `，今天 ${w.lo}~${w.hi}°C` : ""
  return `${w.city} ${desc}${range}`.replace(/\s+/g, " ").trim()
}
// WMO 天气代码 → 中文（Open-Meteo 只给代码）
const WMO_TEXT: Record<number, string> = {
  0: "晴", 1: "大致晴朗", 2: "多云", 3: "阴",
  45: "有雾", 48: "冻雾",
  51: "毛毛雨", 53: "毛毛雨", 55: "毛毛雨", 56: "冻毛毛雨", 57: "冻毛毛雨",
  61: "小雨", 63: "中雨", 65: "大雨", 66: "冻雨", 67: "强冻雨",
  71: "小雪", 73: "中雪", 75: "大雪", 77: "雪粒",
  80: "阵雨", 81: "中阵雨", 82: "强阵雨", 85: "阵雪", 86: "强阵雪",
  95: "雷阵雨", 96: "雷阵雨伴冰雹", 99: "强雷暴伴冰雹",
}
/** 查任意城市：先 geocode 再取当前 + 今日高低温（Open-Meteo，国内可直连） */
async function fetchWeatherDetail(city: string): Promise<WeatherDoc | null> {
  const c = String(city || "").trim()
  if (!c) return null
  try {
    const gRes = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(c)}&count=1&language=zh&format=json`, { signal: AbortSignal.timeout(8000) })
    if (!gRes.ok) return null
    const g: any = await gRes.json()
    const hit = g?.results?.[0]
    if (!hit) return null
    const fRes = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${hit.latitude}&longitude=${hit.longitude}`
      + "&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code"
      + "&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1", { signal: AbortSignal.timeout(8000) })
    if (!fRes.ok) return null
    const f: any = await fRes.json()
    const cur = f?.current
    if (!cur) return null
    const daily = f?.daily || {}
    const hi = Array.isArray(daily.temperature_2m_max) ? daily.temperature_2m_max[0] : ""
    const lo = Array.isArray(daily.temperature_2m_min) ? daily.temperature_2m_min[0] : ""
    const round = (v: any) => (v == null || v === "" ? "" : String(Math.round(Number(v))))
    return {
      city: hit.name + (hit.admin1 && hit.admin1 !== hit.name ? `（${hit.admin1}）` : ""),
      date: dayOf(), at: new Date().toISOString(), ok: true,
      desc: WMO_TEXT[Number(cur.weather_code)] || "", tempC: round(cur.temperature_2m),
      feelsC: round(cur.apparent_temperature), humidity: round(cur.relative_humidity_2m),
      hi: round(hi), lo: round(lo),
    }
  } catch { return null }
}
function writeWeather(doc: WeatherDoc): void {
  try { atomicWrite(WEATHER_FILE, JSON.stringify(doc, null, 2)) } catch { /* ignore */ }
}
let lastWeatherTry = 0
/** 今天还没有缓存（或换了城市）就跑一次脚本；后台跑，不挡这一轮 */
function maybeRefreshWeather(): void {
  const c = config().care
  if (!c.enabled || !c.weatherEnabled || !c.weatherCity) return
  const w = readWeather()
  if (w && w.ok && w.date === dayOf() && w.city === String(c.weatherCity).trim()) return
  if (Date.now() - lastWeatherTry < 10 * 60_000) return
  lastWeatherTry = Date.now()
  try {
    const child = spawn(process.execPath, [WEATHER_SCRIPT], { detached: true, stdio: "ignore", env: { ...process.env, LIFE_WORLD_ROOT: ROOT } })
    child.unref()
  } catch (e) { log(`weather refresh failed · ${String(e)}`) }
}
/** 给后台任务用：有缓存就回缓存，没有就当场抓一次并落盘 */
async function ensureWeatherToday(): Promise<string> {
  const c = config().care
  if (!c.enabled || !c.weatherEnabled || !c.weatherCity) return ""
  const cached = weatherText()
  if (cached) return cached
  const d = await fetchWeatherDetail(String(c.weatherCity))
  if (!d) return ""
  writeWeather(d)
  return `${d.city} ${d.desc} ${d.tempC}°C`
}

// ———————— 活动 / 子闹钟 ————————
/** 上下文超限：QQ/群聊交给桥接层换会话；home 交给 home-rpc */
let contextOverflowPending = false
function isContextOverflow(text: string): boolean {
  return /context window|exceeds the context|too many tokens|maximum context/i.test(String(text || ""))
}
/** QQ/群聊：给桥接留一个超限标记，桥接据此换会话（不依赖 RPC 是否带 errorMessage） */
function markContextOverflow(roleKey: string, err: string): void {
  try {
    atomicWrite(join(ROOT, `context-overflow-${safeRoleKey(roleKey)}.json`), JSON.stringify({
      at: Date.now(), roleKey, error: String(err || "").slice(0, 300),
    }))
  } catch { /* ignore */ }
}
/**
 * 换会话请求。
 * 事件处理器拿到的是 ExtensionContext，没有 newSession()（那是命令上下文才有的方法）；
 * 在事件里直接调 ctx.newSession?.() 只会静默失败。所以这里只落标记，
 * 由宿主进程（qq 桥接 / home-rpc）在下一轮开始前真正换会话。
 */
function markSessionRotate(roleKey: string, reason: string, detail = ""): void {
  if (CHANNEL === "group" || ROLE === "cli") return
  try {
    atomicWrite(join(ROOT, `session-rotate-${safeRoleKey(roleKey)}.json`), JSON.stringify({
      at: Date.now(), roleKey, reason, detail: String(detail || "").slice(0, 200),
    }))
    log(`session rotate requested · ${reason}${detail ? ` · ${detail}` : ""}`)
  } catch (e) { log(`session rotate marker failed · ${String(e)}`) }
}
function clearSessionRotate(roleKey: string, reasons?: string[]): void {
  const f = join(ROOT, `session-rotate-${safeRoleKey(roleKey)}.json`)
  // 只清指定原因，别把同时存在的 idle 轮换请求一起吞掉
  if (reasons) {
    try {
      const j = JSON.parse(readFileSync(f, "utf8"))
      if (!reasons.includes(String(j?.reason || ""))) return
    } catch { return }
  }
  try { unlinkSync(f) } catch { /* ignore */ }
}

/** agent 是否正在跑一轮；子闹钟到点时正忙就跳过，不排队 */
let agentBusy = false
/** 这一轮的起点（看板「正在忙」的秒表从这儿算） */
let agentBusyAt = 0
/** 最后一次有动静（工具调用 / 消息）：看门狗据此判断是不是真卡死，长工具不会误判 */
let agentBusyLast = 0
let agentBusyTool: { name: string; at: number } | null = null
/** 这一轮是否还没收尾：看门狗只熄灯、不结束这一轮，后面有动静还能重新亮 */
let agentRunActive = false
const AGENT_BUSY_TIMEOUT = 10 * 60_000
function setAgentBusy(v: boolean): void {
  if (v) {
    agentBusyAt = Date.now()
    agentBusyLast = agentBusyAt
    agentBusyTool = null
    agentRunActive = true
  } else {
    agentBusyTool = null
    agentRunActive = false
  }
  agentBusy = v
}
/** 一轮里还有动静：刷新看门狗计时和当前工具，不动起点；看门狗熄过灯就重新亮 */
function touchAgentBusy(tool?: string): void {
  if (!agentRunActive) return
  if (!agentBusy) {
    agentBusy = true
    agentBusyAt = Date.now()
  }
  agentBusyLast = Date.now()
  if (tool) agentBusyTool = { name: tool, at: agentBusyLast }
}
/** 工具跑完、结果回来：还算忙，但卡片上不该再挂着刚跑完的工具名 */
function finishAgentTool(): void {
  touchAgentBusy()
  agentBusyTool = null
}
function isAgentBusy(): boolean {
  // 看门狗：卡死的轮次不能把后面所有子闹钟都吞掉
  if (agentBusy && Date.now() - agentBusyLast > AGENT_BUSY_TIMEOUT) { agentBusy = false; agentBusyTool = null }
  return agentBusy
}

/** 解析 AI 给的时间：ISO 带时区，或 HH:MM（今天，已过就报错） */
function parseWhen(raw: string): number {
  const s = String(raw || "").trim()
  if (!s) return NaN
  const iso = Date.parse(s)
  if (Number.isFinite(iso)) return iso
  const m = s.match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return NaN
  const h = Number(m[1]); const mm = Number(m[2])
  if (h > 23 || mm > 59) return NaN
  const d = new Date()
  d.setHours(h, mm, 0, 0)
  return d.getTime()
}

/** 每天回顾时提醒还开着的活动，避免 AI 忘了关 */
function openActivitiesLine(): string {
  const open = (readWorld().alarms || []).filter((a) => a.kind === "main" && a.status === "active")
  if (!open.length) return ""
  const items = open.map((a) => `《${a.note}》（id ${a.id}${a.activatedAt ? `，${shortStamp(a.activatedAt)} 开始` : ""}）`)
  return `\n还有活动开着：${items.join("、")}。做完了就 cancel_alarm({ id }) 关掉，别一直挂着。`
}

/** 单次心跳串最长持续多久（分钟）；1~1440，默认 20 */
function heartbeatLimitMinutes(): number {
  const v = Number(config().world.heartbeatMaxMinutes)
  if (!Number.isFinite(v) || v <= 0) return 20
  return Math.max(1, Math.min(1440, Math.round(v)))
}

/** 当前活着的连续在场链（world.continuous 是唯一真源，不靠闹钟状态推断） */
function activeContinuous(st: WorldState | null): ContinuousChain | null {
  const c = st?.continuous
  if (!c || !c.chainId || c.endedAt) return null
  return c
}

/** 结束一条连续在场：标 endedAt，并把还没跑的跳都收掉 */
function endContinuous(st: WorldState, now = Date.now()): void {
  const c = st.continuous
  if (!c) return
  c.endedAt = new Date(now).toISOString()
  for (const a of st.alarms || []) {
    if (a.chainId === c.chainId && a.status === "pending") {
      a.status = "cancelled"
      a.cancelledAt = new Date(now).toISOString()
    }
  }
}

/** 心跳间隔（秒）：10 秒 ~ 60 分钟；新数据读 intervalSeconds，老数据用 intervalMinutes 换算 */
function hbIntervalSeconds(a: Alarm): number {
  const sec = Number(a.intervalSeconds)
  const minSec = a.continuous ? 2 : 10
  if (Number.isFinite(sec) && sec >= minSec && sec <= 3600) return Math.round(sec)
  const mins = Number(a.intervalMinutes)
  if (Number.isFinite(mins) && mins > 0 && mins <= 60) return Math.round(mins * 60)
  return 120
}

/** 人话间隔：不到 1 分钟写秒，整分钟写分钟 */
function hbEveryText(sec: number): string {
  const s = Math.round(sec)
  if (s < 60) return `${s} 秒`
  if (s % 60 === 0) return `${s / 60} 分钟`
  return `${Math.round((s / 60) * 10) / 10} 分钟`
}
/** 心跳总开关（看板「心跳时长」里可以关掉） */
function heartbeatEnabled(): boolean {
  return config().world.heartbeatEnabled !== false
}

/** 心跳串到点时的唤醒文本：带上理由、第几跳、怎么停 */
function heartbeatText(a: Alarm, last = false, why: "jumps" | "time" | null = null): string {
  const seqN = Number(a.seq)
  const seq = Number.isFinite(seqN) && seqN > 0 ? seqN : 1
  const every = hbEveryText(hbIntervalSeconds(a))
  const reason = String(a.reason || "")
  const body = String(a.note || reason)
  const tail = last
    ? (why === "time"
        ? `（串 ${a.chainId}，已到心跳时长上限（${heartbeatLimitMinutes()} 分钟），到此结束）`
        : `（串 ${a.chainId}，到 60 跳上限了，到此结束）`)
    : a.continuous
      ? `（串 ${a.chainId}，**连续在场**：这条说完就自动接下一跳，直到时长上限；不想继续就 heartbeat_stop({ chainId: "${a.chainId}" })）`
      : `（串 ${a.chainId}，每 ${every}一跳，下一跳会自动排上；不用了就 heartbeat_stop({ chainId: "${a.chainId}" })）`
  return [
    `【心跳 · 第 ${seq} 跳】${body}`,
    reason && reason !== body ? `（起这个心跳的理由：${reason}）` : "",
    tail,
  ].filter(Boolean).join("\n")
}

/** 空闲会话懒刷新：上一次回合结束到这一次开始，隔够久就在本回合结束后换个新会话 */
let lastTurnEndAt = 0
let idleRefreshDue = false
let idleGapMs = 0
let lastTurnBad = false
let lastTurnOverflow = false
let wakeQueuedThisTurn = false
function idleRefreshEnabled(): boolean {
  const c = config().session
  if (ROLE === "home") return c.refreshHome !== false
  if (CHANNEL === "qq") return c.refreshQq === true
  // 群聊由桥接回收；终端每次都是新会话，不需要这个开关
  return false
}
function markIdleBeforeTurn(): void {
  idleRefreshDue = false
  if (!lastTurnEndAt) return
  const rawMin = Number(config().session.idleRefreshMinutes)
  if (!Number.isFinite(rawMin) || rawMin <= 0) return
  const min = Math.max(1, Math.min(1440, Math.round(rawMin)))
  if (!idleRefreshEnabled()) return
  if (Date.now() - lastTurnEndAt < min * 60_000) return
  idleGapMs = Date.now() - lastTurnEndAt
  idleRefreshDue = true
}

/** 心跳归属：终端用进程级 key，多个 TUI 窗口互不接管；qq/home 用角色名 */
function heartbeatOwner(): string {
  return ROLE === "cli" ? `cli-${process.pid}` : ROLE
}
/** 从 cli-<pid> 取出 pid；不是终端归属返回 0 */
function ownerPid(owner: string): number {
  const m = /^cli-(\d+)$/.exec(String(owner || ""))
  return m ? Number(m[1]) : 0
}
/** 归属窗口还在不在：qq 看桥接+会话，home 看状态文件，cli 看进程 */
function ownerAlive(owner: string): boolean {
  if (owner === "qq") return bridgeAlive() && sessionAlive("qq")
  if (owner === "home") return sessionAlive("home")
  const pid = ownerPid(owner)
  if (!pid) return false
  // 不能只看 kill(pid,0)：pid 可能被系统复用给无关进程。
  // 有状态文件但心跳过期 → 判死（pid 复用的典型特征）；没有状态文件 → 只能凭 pid 判活。
  try { process.kill(pid, 0) } catch (e: any) { if (e?.code !== "EPERM") return false }
  const f = statusFileFor(owner)
  if (!f) return true
  const st = readJson<any>(f, null)
  if (!st) return true
  const t = Date.parse(String(st.updated || ""))
  if (Number.isFinite(t) && Date.now() - t < 90_000) return true
  // 心跳过期不等于进程死了（休眠/长阻塞）。用 ps 启动时刻核对是不是同一个进程：
  // 启动时刻相同 = 原进程还活着；不同 = pid 被复用，判死。
  const recorded = String(st.start || "")
  if (!recorded) return true // 旧状态文件没有指纹，宁可不清理
  try {
    const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } })
    const nowStart = String(r.stdout || "").trim()
    return !nowStart || nowStart === recorded
  } catch { return true }
}

/** home tick 每轮清理：终端进程已经不在的 cli 心跳，未来时间的也一起收掉 */
function pruneDeadCliHeartbeats(): void {
  const st = readWorldStrict()
  if (!st) return
  const dead = new Set<string>()
  for (const a of st.alarms || []) {
    const origin = String(a.origin || "")
    if (origin.startsWith("cli-") && a.status === "pending" && !ownerAlive(origin)) dead.add(origin)
  }
  const cc = activeContinuous(st)
  if (cc && String(cc.origin || "").startsWith("cli-") && !ownerAlive(String(cc.origin))) dead.add(String(cc.origin))
  if (!dead.size) return
  const pruned = withWorldLock(() => {
    const f = readWorldStrict()
    if (!f) return false
    let changed = false
    for (const a of f.alarms || []) {
      if (a.status === "pending" && dead.has(String(a.origin || ""))) {
        a.status = "cancelled"
        a.cancelledAt = new Date().toISOString()
        changed = true
      }
    }
    if (f.continuous && !f.continuous.endedAt && dead.has(String(f.continuous.origin || ""))) {
      endContinuous(f)
      changed = true
    }
    return changed ? writeWorld(f) : false
  })
  if (pruned) log(`cli heartbeat prune · ${[...dead].join(", ")}`)
}

/** 找一个会话的状态文件（不管新不新鲜）：cli-<pid>.json 精确名，其它 role-pid.json */
function statusFileFor(key: string): string | null {
  try {
    if (!existsSync(STATUS_DIR)) return null
    for (const f of readdirSync(STATUS_DIR)) {
      if (!f.endsWith(".json")) continue
      if (f === `${key}.json` || f.startsWith(`${key}-`)) return join(STATUS_DIR, f)
    }
  } catch { /* ignore */ }
  return null
}
/** 某个会话最近 90 秒有没有心跳（判断它还在不在） */
function sessionAlive(key: string): boolean {
  try {
    if (!existsSync(STATUS_DIR)) return false
    for (const f of readdirSync(STATUS_DIR)) {
      if (!f.endsWith(".json")) continue
      if (f !== `${key}.json` && !f.startsWith(`${key}-`)) continue
      const st = readJson<any>(join(STATUS_DIR, f), null)
      const t = Date.parse(String(st?.updated || ""))
      if (Number.isFinite(t) && Date.now() - t < 90_000) return true
    }
  } catch { /* ignore */ }
  return false
}

let contTimer: any = null
/** 排下一跳的本地定时器：连续在场不等 tick，说完 gap 秒就自己触发 */
function scheduleContinuousTimer(chainId: string, atMs: number, alarmId = ""): void {
  if (contTimer) { clearTimeout(contTimer); contTimer = null }
  const delay = Math.max(500, atMs - Date.now())
  contTimer = setTimeout(() => {
    contTimer = null
    void fireContinuousJump(chainId, alarmId)
  }, delay)
  try { (contTimer as any).unref?.() } catch { /* ignore */ }
}

/**
 * 连续在场：一轮说完就接下一跳。
 * 只由「这条链当前归属的窗口」推进；归属窗口不在了（桥接离线/CLI 关了），由当前这个窗口接手。
 */
async function continuousAfterSettle(ownerKey: string): Promise<void> {
  if (JUDGE || CHANNEL === "group") return
  const st0 = readWorldStrict()
  const cc0 = activeContinuous(st0)
  if (!st0 || !cc0) return
  const owner = String(cc0.origin || "home")
  const alive = ownerAlive(owner)
  // 终端归属只由该 pid 推进；终端关了，链就结束，不回落
  if (owner.startsWith("cli-") && !alive) {
    withWorldLock(() => {
      const st = readWorldStrict()
      if (!st) return false
      if (st.continuous && st.continuous.chainId === cc0.chainId) endContinuous(st)
      return writeWorld(st)
    })
    return
  }
  // qq 属主桥接断了交给 home；home 没了交给 home tick 收尾，不让 cli 抢
  if ((owner === "qq" || owner === "home") && !alive && ROLE !== "home") return
  if (owner !== ownerKey && alive) return
  const now = Date.now()
  const r = withWorldLock(() => {
    const st = readWorldStrict()
    if (!st) return { kind: "lost" as const }
    const cc = activeContinuous(st)
    if (!cc) return { kind: "ended" as const }
    const list = st.alarms || []
    // 归属窗口不在，这个窗口接手：链和已排好的跳都改成这里
    if (cc.origin !== ownerKey) {
      cc.origin = ownerKey
      for (const a of list) if (a.chainId === cc.chainId) a.origin = ownerKey
    }
    const ccStarted = Date.parse(String(cc.startedAt || "")) || now
    if (now - ccStarted > heartbeatLimitMinutes() * 60_000) { endContinuous(st, now); writeWorld(st); return { kind: "timeup" as const } }
    const gapMs = Math.max(2, Math.min(60, Number(cc.intervalSeconds) || 3)) * 1000
    const pending = list.find((a) => a.chainId === cc.chainId && a.status === "pending")
    if (pending) {
      // 已经有排好的下一跳（比如进程重启前写的）：只补定时器，不重复排
      const at = Date.parse(String(pending.at || ""))
      return { kind: "pending" as const, at: Number.isFinite(at) ? at : now + gapMs }
    }
    const lastSeq = list.filter((a) => a.chainId === cc.chainId).reduce((m, a) => Math.max(m, Number(a.seq) || 0), 0)
    list.push({
      id: `s-${now}-${Math.random().toString(36).slice(2, 6)}`,
      at: new Date(now + gapMs).toISOString(),
      note: cc.note || cc.reason || "连续在场",
      setAt: new Date(now).toISOString(),
      model: cc.model === "local" || cc.model === "cloud" ? cc.model : undefined,
      kind: "sub",
      status: "pending",
      chainId: cc.chainId,
      reason: cc.reason,
      intervalSeconds: cc.intervalSeconds,
      seq: lastSeq + 1,
      startedAt: cc.startedAt,
      origin: cc.origin,
      continuous: true,
    })
    st.alarms = list
    writeWorld(st)
    const created = list[list.length - 1]
    return { kind: "next" as const, at: now + gapMs, alarmId: created.id }
  })
  if (!r) {
    // 没拿到锁：这一轮还没排下一跳，过 5 秒重新跑 settle（不能去 fire，那时没有 pending）
    const t = setTimeout(() => { void continuousAfterSettle(ownerKey) }, 5000)
    try { (t as any).unref?.() } catch { /* ignore */ }
    return
  }
  if (r.kind === "next" || r.kind === "pending") {
    scheduleContinuousTimer(String(cc0.chainId), r.at, (r as any).alarmId)
    log(`continuous · ${r.kind} · ${cc0.chainId} · ${Math.max(0, Math.round((r.at - Date.now()) / 1000))}s`)
  } else {
    log(`continuous · ${r.kind} · ${cc0.chainId}`)
  }
}

/** 到点了：把这一跳标 fired 并投递出去；投递失败就 30 秒后重试 */
async function fireContinuousJump(chainId: string, wantId = ""): Promise<void> {
  const cfgNow = config()
  if (!cfgNow.world.enabled || !cfgNow.world.running || !heartbeatEnabled()) {
    log("continuous paused (world off or heartbeat disabled), retry in 30s")
    scheduleContinuousTimer(chainId, Date.now() + 30_000)
    return
  }
  const now = Date.now()
  const r = withWorldLock(() => {
    const st = readWorldStrict()
    if (!st) return null
    const cc = activeContinuous(st)
    if (!cc || cc.chainId !== chainId) return null
    const a = (st.alarms || []).find((x) => x.chainId === chainId && x.status === "pending" && (!wantId || x.id === wantId))
    if (!a) return { kind: "none" as const }
    if (a.paused) return { kind: "paused" as const }
    const targetOwner = String(a.origin || "home")
    const localCli = targetOwner.startsWith("cli-")
    // 终端归属只由该 pid 推进；别的窗口别替它开一轮
    if (localCli && targetOwner !== heartbeatOwner()) return { kind: "defer" as const }
    // 该落在 home 的跳，当前不是 home 进程就别在这里跑（qq 子进程 sendTime 会跑进 QQ 会话）
    const landsHome = !(targetOwner === "qq" && bridgeAlive())
    if (!localCli && landsHome && ROLE !== "home") return { kind: "defer" as const }
    const startedMs = Date.parse(String(cc.startedAt || "")) || now
    if (now - startedMs > heartbeatLimitMinutes() * 60_000) { endContinuous(st, now); writeWorld(st); return { kind: "timeup" as const } }
    a.status = "fired"
    a.firedAt = new Date(now).toISOString()
    const text = heartbeatText(a, false, null)
    writeWorld(st)
    return { alarm: { ...a } as Alarm, text }
  })
  if (!r) return
  if (r.kind === "paused") { scheduleContinuousTimer(chainId, Date.now() + 30_000); return }
  if (r.kind !== undefined) return // none / defer / timeup：交给 tick 或后续 settle
  if (r.alarm.model) await switchForAlarm(r.alarm).catch((e) => log(`continuous switch failed ${String(e)}`))
  const ok = deliverWake(r.alarm, r.text)
  if (!ok) {
    // 发不出去（私聊忙 / 桥接离线且 home 也没接住）：30 秒后再试，别丢
    log("continuous send failed, retry in 30s")
    withWorldLock(() => {
      const st = readWorldStrict()
      if (!st) return false
      const a = (st.alarms || []).find((x) => x.id === r.alarm.id)
      if (a && a.status === "fired") { a.status = "pending"; a.at = new Date(Date.now() + 30_000).toISOString() }
      return writeWorld(st)
    })
    scheduleContinuousTimer(chainId, Date.now() + 30_000)
  }
}

// —— 终端心跳：只调度本进程（cli-<pid>）自己的普通心跳；不跑完整 tick ——
let cliHbTimer: any = null
let cliHbBusy = false

function scheduleCliHeartbeat(): void {
  if (ROLE !== "cli") return
  if (cliHbTimer) { clearTimeout(cliHbTimer); cliHbTimer = null }
  const st = readWorldStrict()
  if (!st) {
    // 世界文件瞬时读不出来：留一个保守轮询，别让本地调度链永久断掉
    cliHbTimer = setTimeout(() => { void cliHeartbeatTick() }, 30_000)
    try { cliHbTimer.unref?.() } catch { /* ignore */ }
    return
  }
  const owner = heartbeatOwner()
  const now = Date.now()
  let next = 0
  let has = false
  for (const a of st.alarms || []) {
    if (a.origin !== owner || a.status !== "pending" || a.continuous) continue
    has = true
    if (a.paused) continue
    const t = Date.parse(String(a.at || ""))
    if (!Number.isFinite(t)) continue
    next = next ? Math.min(next, t) : t
  }
  // 没有本进程的 pending 跳就不占定时器；暂停/门控关闭时用 30 秒轻轮询，
  // 这样看板 resume/fire_now 和重新打开心跳都能在不重启 TUI 的情况下接上
  if (!has) return
  const c = config()
  const gateOff = !c.world.enabled || !c.world.running || !heartbeatEnabled()
  const delay = gateOff || !next ? 30_000 : Math.max(2_000, Math.min(30_000, next - now))
  cliHbTimer = setTimeout(() => { void cliHeartbeatTick() }, delay)
  try { cliHbTimer.unref?.() } catch { /* ignore */ }
}

async function cliHeartbeatTick(): Promise<void> {
  if (ROLE !== "cli" || cliHbBusy) return
  cliHbBusy = true
  try {
    const c = config()
    if (!c.world.enabled || !c.world.running || !heartbeatEnabled()) return
    const st = readWorldStrict()
    if (!st) return
    const owner = heartbeatOwner()
    const now = Date.now()
    const due = (st.alarms || []).filter((a) =>
      a.origin === owner && a.status === "pending" && !a.paused && !a.continuous &&
      Number.isFinite(Date.parse(String(a.at || ""))) && Date.parse(String(a.at)) <= now)
    if (!due.length) return
    if (isAgentBusy()) {
      // 和 home tick 一样：忙就顺延，不跳过
      withWorldLock(() => {
        const f = readWorld()
        for (const a of f.alarms || []) {
          if (a.origin === owner && a.status === "pending" && !a.continuous && due.some((d) => d.id === a.id)) {
            a.at = new Date(Date.now() + 30_000).toISOString()
          }
        }
        return writeWorld(f)
      })
      return
    }
    const a = due[0]
    const seqN = Number(a.seq)
    const seq0 = Number.isFinite(seqN) && seqN > 0 ? seqN : 1
    const everySec = hbIntervalSeconds(a)
    const startedRaw = Date.parse(String(a.startedAt || ""))
    const fallbackRaw = Date.parse(String(a.setAt || a.at || ""))
    const startedMs = Number.isFinite(startedRaw) ? startedRaw : (Number.isFinite(fallbackRaw) ? fallbackRaw : Date.now())
    const timeUp = (now - startedMs) / 1000 + everySec > heartbeatLimitMinutes() * 60
    const willContinue = seq0 < 60 && !timeUp
    const ending = !willContinue
    const why: "time" | "jumps" | null = timeUp ? "time" : (seq0 >= 60 ? "jumps" : null)
    const text = heartbeatText(a, ending, why)
    if (a.model) await switchForAlarm(a).catch((e) => log(`heartbeat switch failed ${String(e)}`))
    const sent = deliverWake(a, text)
    if (!sent) {
      withWorldLock(() => {
        const f = readWorld()
        const cur = (f.alarms || []).find((x) => x.id === a.id)
        if (cur && cur.status === "pending") cur.at = new Date(Date.now() + 30_000).toISOString()
        return writeWorld(f)
      })
      return
    }
    withWorldLock(() => {
      const f = readWorld()
      const list = f.alarms || []
      const cur = list.find((x) => x.id === a.id)
      // 发送期间被 heartbeat_stop 停掉：不要复活
      if (!cur || cur.status === "fired" || cur.status === "cancelled") return writeWorld(f)
      cur.status = "fired"
      cur.firedAt = new Date().toISOString()
      if (willContinue) {
        const base = Date.parse(String(a.at || ""))
        const nextMs = Math.max(Date.now(), (Number.isFinite(base) ? base : Date.now()) + everySec * 1000)
        list.push({
          id: `s-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          at: new Date(nextMs).toISOString(),
          note: a.note, setAt: new Date().toISOString(), model: a.model,
          kind: "sub", status: "pending",
          chainId: a.chainId, reason: a.reason, intervalSeconds: everySec, seq: seq0 + 1,
          startedAt: new Date(startedMs).toISOString(), origin: owner,
        })
      }
      f.alarms = list
      f.lastWake = dayOf()
      return writeWorld(f)
    })
  } catch (e) {
    log(`cli heartbeat tick failed · ${String(e)}`)
  } finally {
    cliHbBusy = false
    scheduleCliHeartbeat()
  }
}

function skippedLine(skipped?: Array<{ scheduled: string; note: string }>, max = 6): string {
  if (!skipped?.length) return ""
  const shown = skipped.slice(-max).map((s) => `${shortStamp(s.scheduled)} ${s.note}`)
  const more = skipped.length > max ? ` 等 ${skipped.length} 条` : ""
  return `上次因为忙跳过了 ${skipped.length} 条子闹钟：${shown.join("、")}${more}。要补做就重新 plan_next，不想做就忽略。`
}

/** 闹钟到点前，先切到任务指定的模型（local / cloud） */
async function switchForAlarm(alarm: Alarm): Promise<void> {
  if (!alarm.model) return
  // 名单外的会话只认手动切换：闹钟上的 model 标签也不再自动执行
  if (!roleManaged()) { log("alarm model · skip (本会话不在生效名单)"); return }
  // 回私聊醒的闹钟：切的是 home 的模型，没用；私聊那一轮沿用自己当前的模型
  if (wakeTarget(alarm) === "qq") return
  // 终端发起的闹钟：home 不能替它切模型（切的是 home 自己）；终端只认手动切换
  const wt = wakeTarget(alarm)
  if (wt.startsWith("cli-") && wt !== heartbeatOwner()) return
  const c = config().models
  // 两个锁都会改写这一跳：保护把 local 改走在线，锁定把 cloud 改走本地；闹钟上的标签不动
  const locked = localLockOn()
  const pinned = !locked && localPinOn()
  const want = alarm.model === "local" ? (locked ? "cloud" : "local")
    : alarm.model === "cloud" ? (pinned ? "local" : "cloud") : ""
  const target = want === "local" ? c.local : want === "cloud" ? c.cloud : ""
  if (!target || !lastCtx) return
  if (modelIdOf(lastCtx) === target) return
  const why = locked && alarm.model === "local" ? "（本地保护模式，改用在线）"
    : pinned && alarm.model === "cloud" ? "（本地锁定，改用本地）" : ""
  const result = await switchTo(lastCtx, target, `闹钟任务：${alarm.note.slice(0, 20)}${why}`)
  log(`alarm model · ${result}`)
}

/** 后台整理任务的模型策略：默认沿用当前会话，不强制本地；显式 local/cloud 才尝试切换，失败回落当前 */
async function applyTaskModel(model: string | undefined, reason: string): Promise<{ ok: boolean; model: string; msg: string }> {
  const raw = String(model || "current")
  let cur = ""
  try { cur = lastCtx ? modelIdOf(lastCtx) : "" } catch { cur = "" }
  const base = { ok: true, model: cur || "当前模型", msg: cur ? `沿用当前模型 ${cur}` : "沿用当前模型" }
  if (raw === "current") return base
  if (raw !== "local" && raw !== "cloud") {
    log(`${reason} · 不认识的 model 值 ${raw}，按 current`)
    return { ok: false, model: base.model, msg: `model 值 ${raw} 不认识，沿用当前模型` }
  }
  // 显式配置也要尊重本地保护/本地锁定（跟 switchForAlarm 同一套重映射）
  let want: "local" | "cloud" = raw
  const locked = localLockOn()
  const pinned = !locked && localPinOn()
  if (want === "local" && locked) { want = "cloud"; log(`${reason} · 本地保护开着，改用在线`) }
  else if (want === "cloud" && pinned) { want = "local"; log(`${reason} · 本地锁定开着，改用本地`) }
  const c = config().models
  const target = want === "local" ? c.local : c.cloud
  if (!target) { log(`${reason} · ${want} 没配置，沿用当前模型`); return { ok: false, model: base.model, msg: `${want} 没配置，沿用当前模型` } }
  if (!lastCtx) { log(`${reason} · 没有会话上下文，沿用当前模型`); return { ok: false, model: base.model, msg: "没有会话上下文，沿用当前模型" } }
  if (cur === target) return { ok: true, model: target, msg: `已经是 ${target}` }
  const r = await switchTo(lastCtx, target, reason)
  log(`${reason} · switch model · ${r}`)
  const ok = r.startsWith("已切到") || r.startsWith("已经是")
  return ok
    ? { ok: true, model: target, msg: `已切到 ${target}（会话级，不自动恢复）` }
    : { ok: false, model: base.model, msg: `没切到 ${target}（${r}），按当前模型` }
}

function impressionPrompt(imp: ImpressionOptions): string {
  const promoteRaw = Number(imp.promoteAfterDays)
  if (!(promoteRaw > 0)) {
    // 0 = 关闭升格机制，退回旧的「最多 maxItems 条」模式
    return `【后台任务·印象整理·长期】用 memory_timeline / memory_search 回看最近 ${imp.days} 天（对话、日记、房间笔记），整理最多 ${imp.maxItems} 条「长期印象」。

每条写成一个**当前结论**，不是时间线：
- 每条不超过 ${imp.itemMaxChars} 字，超了就压缩，不要靠罗列来凑。
- **不要**写「X 日新证据：…」这种追加；新证据改变判断时，直接重写这一条，只留最新结论。
- 一条可以覆盖多个相关事实，但要归纳成一句话。
- 格式：- [对象/主题] 一句判断（来源：日期；置信度：高/中/低；最后验证：日期）
- 「来源」保留具体日期，之后可以用 memory_day({ date }) 回查原始对话。

可以先扫一眼 worlds/default/identity/印象-短期.md（最近 24 小时挂心的事），再读 worlds/default/identity/印象.md（没有就新建），把新结论合并进去；重复的更新「最后验证」和置信度，矛盾的以新证据为准并改写。
腾位与过期（按「最后验证」距今算）：满 ${imp.staleDays} 天可替换；超过 ${imp.expireDays} 天直接删；不到 ${imp.staleDays} 天除非被推翻否则别删。总数不超过 ${imp.maxItems} 条。
只写能站得住的判断，不要复述聊天记录，不要写私密细节。写回 worlds/default/identity/印象.md。`
  }
  const promoteDays = Math.max(1, Math.round(promoteRaw))
  return `【后台任务·印象整理·长期】先用 memory_timeline / memory_search 回看最近 ${imp.days} 天（对话、日记、房间笔记），并扫一眼 worlds/default/identity/印象-短期.md。你维护的是「长期印象候补池」，不是永久五条。

**硬规矩：worlds/default/identity/印象.md 里只能有候选条目行（\`- [主题] …\`）。不要写标题、规则、说明、代码块、\`## 基模\`/\`## 候补池\` 之类的分节，也不要建「常驻层/基模层」。持久结论只能写进下面列出的持久文档。**

先读这些文档（不存在就跳过；只有确实要写入升格结论时才新建对应文档）：
- ${SELF_REL}（自我正文）
- ${SELF_STAGING_REL}（自我候选区）
- ${SELF_ARCHIVE_REL}（自我退役区，反向检查：这里出现过的不要重新升格）
- ${PROFILE_REL}（用户画像）
- ${PRIVATE_PROFILE_REL}（私密画像；只在能读到/写得了时用，读不到就别绕过抽屉）

再读 worlds/default/identity/印象.md（候选池，没有就新建），逐条处理：
1) **已被上面任一持久文档覆盖** → 从 印象.md 删除，不要重复占位。
2) **「首次」距今 < ${promoteDays} 天** → 留在候选池；相近主题合并，更新「最后验证」和置信度。
3) **「首次」距今 ≥ ${promoteDays} 天**：
   - 在 ${SELF_ARCHIVE_REL} 出现过 → 不复活，直接删。
   - 关于你自己、且持久文档没覆盖 → 写进 ${SELF_STAGING_REL} 当天的 \`## 日期\` 分组，标注「升格候选·持续 N 天」；然后从 印象.md 删除。当天 05:00 的自沉淀会接着判入正文。
   - **涉及私密/关系细节：优先只进私密画像。** 只有能读写 ${PRIVATE_PROFILE_REL} 时，合并进去（meta 加「私密」）后从 印象.md 删除；读不到就留在候选池并保留「私密」标记，等本地整理；**不要写进 ${PROFILE_REL}**。
   - 关于用户、且**不涉及私密/关系细节**、且 ${PROFILE_REL} 没覆盖 → 合并进 ${PROFILE_REL}（合并到对应小节，不要重复追加）；然后从 印象.md 删除。
   - 已经覆盖 → 直接删。
   - 如果旧文件里已经有 \`## 基模\`/\`## 候补池\` 或规则文字：把 \`## 基模\` 里真正的结论逐条按上面规则升格/合并/删除；缺日期就查 room/已退役/印象.prev-* 补「首次/来源」，补不到按今天算。最后整份重写成纯候选条目，不保留任何标题/分节/常驻层。其他持久文档里如果写了「常驻浓缩版在 印象.md 基模节」这类引用，改成实际落点或删掉。

然后把最近 ${imp.days} 天的新结论并进候选池：
- 每条格式：\`- [对象/主题] 一句当前结论（首次：YYYY-MM-DD；来源：YYYY-MM-DD；置信度：高/中/低；最后验证：YYYY-MM-DD）\`
- 涉及私密/关系细节的条目，在 meta 末尾加 \`；私密\`（如 \`…；最后验证：YYYY-MM-DD；私密\`）；私密画像读不到时这类条目可以留在池里，校验会豁免。
- 「首次」是这条结论开始持续观察的日期；新条目写今天，旧条目保留原值；旧条目没有「首次」就把「来源」日期当作首次。
- **上限 ${imp.maxItems} 条是上限，不是目标**：能合并就合并，目标 2~3 条，允许少于上限，不要为了凑数写满。
- 相近/相同主题必须合并成一条；新证据改变判断就直接重写这一条，禁止追加「X 日新证据」。
- 满 ${imp.staleDays} 天没验证的条目优先替换；超过 ${imp.expireDays} 天且没重新验证的直接删。
- 每条不超过 ${imp.itemMaxChars} 字；只写站得住的判断，不复述聊天记录，不写私密细节。
- 「来源」保留具体日期，之后可以用 memory_day({ date }) 回查。

最后整份重写 worlds/default/identity/印象.md：只保留「未满 ${promoteDays} 天且未被持久文档覆盖」的候补条目。`
}

function shortImpressionPrompt(imp: ImpressionOptions): string {
  return `【后台任务·印象整理·短期】回看最近 24 小时的对话、日记、房间笔记，重写 ${imp.shortCount} 条「短期印象」。

- **整份重写**：worlds/default/identity/印象-短期.md 的旧内容全部丢掉，只写这次生成的 ${imp.shortCount} 条，不要保留、不要追加。
- 每条一句话，${imp.shortMaxChars} 字以内，写这一天里你心里挂着的事：正在进行的、还没了结的、情绪底色、想接着做但没做完的。
- 每条带（来源：日期；最后验证：日期），之后可以用 memory_day({ date }) 回查原始对话。
- 不写私密细节，不复述聊天记录。
- 格式：- [主题] 一句话（来源：日期；最后验证：日期）

写回 worlds/default/identity/印象-短期.md（就是这个路径，别写到别处）。`
}

// ———————— 长期印象：升格校验 ————————
interface ImpressionItem {
  subject: string
  text: string
  meta: string
  first: string
  source: string
  last: string
}
function parseImpressionItems(text: string): ImpressionItem[] {
  const items: ImpressionItem[] = []
  for (const line of String(text || "").replace(/^﻿/, "").split("\n")) {
    const m = line.match(/^\s*[-*]\s*\[([^\]]+)\]\s*(.+)$/)
    if (!m) continue
    const body = m[2]
    const meta = (body.match(/[（(]([^）)]*)[）)]\s*$/) || [])[1] || ""
    const date = (re: RegExp) => (meta.match(re) || [])[1] || ""
    items.push({
      subject: m[1].trim(),
      text: body.replace(/[（(][^）)]*[）)]\s*$/, "").trim(),
      meta,
      first: date(/首次[:：]\s*(\d{4}-\d{2}-\d{2})/),
      source: date(/来源[:：]\s*(\d{4}-\d{2}-\d{2})/),
      last: date(/最后验证[:：]\s*(\d{4}-\d{2}-\d{2})/),
    })
  }
  return items
}
function impressionAgeDays(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) return NaN
  const then = Date.parse(`${date}T00:00:00`)
  const today = Date.parse(`${dayOf()}T00:00:00`)
  if (!Number.isFinite(then) || !Number.isFinite(today)) return NaN
  return Math.floor((today - then) / 86_400_000)
}
function normalizeImpressionSubject(s: string): string {
  return String(s || "").toLowerCase().replace(/[\s·・,，。;；:：、/\\()（）[\]【】]/g, "")
}
function impressionIssuesFromText(text: string, imp: ImpressionOptions, privateOk = true): string[] {
  const src = String(text || "").replace(/^﻿/, "")
  const items = parseImpressionItems(src)
  const issues: string[] = []
  // 印象.md 只允许候选条目行；标题/规则/分节/常驻层都算格式错误
  const stray = src.split("\n").map((l) => l.trim()).filter((l) => l && !/^[-*]\s*\[/.test(l) && !/^<!--/.test(l) && !/^-->/.test(l))
  if (stray.length) issues.push(`文件里有非候选行（标题/说明/分节/常驻层）：${stray.slice(0, 3).join(" / ")}`)
  if (src.trim() && !items.length) {
    issues.push("文件非空但没有解析到条目（格式不对？每条应以 - [主题] 开头）")
  }
  if (items.length > imp.maxItems) issues.push(`当前 ${items.length} 条，超过上限 ${imp.maxItems}`)
  const seen = new Set<string>()
  for (const it of items) {
    const key = normalizeImpressionSubject(it.subject)
    if (key && seen.has(key)) issues.push(`主题重复：「${it.subject}」`)
    else if (key) seen.add(key)
    const first = it.first || it.source
    const isPrivate = /私密|关系/.test(it.meta) || /私密|关系/.test(it.subject)
    if (!first) issues.push(`「${it.subject}」缺少首次/来源日期`)
    else {
      const age = impressionAgeDays(first)
      // 私密条目在私密画像读不到时允许留在池里等本地整理
      if (Number.isFinite(age) && imp.promoteAfterDays > 0 && age >= imp.promoteAfterDays && !(isPrivate && !privateOk)) {
        issues.push(`「${it.subject}」已持续 ${age} 天，仍未升格或淘汰`)
      }
    }
    if (!it.last) issues.push(`「${it.subject}」缺少最后验证`)
    else {
      const lastAge = impressionAgeDays(it.last)
      if (Number.isFinite(lastAge) && imp.expireDays > 0 && lastAge > imp.expireDays) {
        issues.push(`「${it.subject}」最后验证已超过 ${imp.expireDays} 天`)
      }
    }
  }
  return issues
}
function privateProfileAccessible(): boolean {
  try {
    const o = config().models
    if (!drawerEnabled() || !o.local) return true // 没配本地模型：抽屉本来就不启用
    return !!lastCtx && modelIdOf(lastCtx) === o.local
  } catch { return false }
}
/** 满 N 天的条目从候补池消失后，粗查持久文档/存档里是否真的落盘 */
function impressionPromotionMissing(beforeItems: ImpressionItem[], currentItems: ImpressionItem[], imp: ImpressionOptions): string[] {
  if (!(imp.promoteAfterDays > 0)) return []
  const currentKeys = new Set(currentItems.map((x) => normalizeImpressionSubject(x.subject)))
  const currentText = currentItems.map((x) => `${x.subject} ${x.text}`).join("\n")
  const docs = [readText(SELF_FILE), readText(SELF_STAGING_FILE), readText(PROFILE_FILE), readText(PRIVATE_PROFILE_FILE), readText(SELF_ARCHIVE_FILE), currentText].join("\n")
  const normDocs = normalizeImpressionSubject(docs)
  const docBigrams = new Set(bigrams(docs))
  const missing: string[] = []
  for (const it of beforeItems) {
    const age = impressionAgeDays(it.first || it.source)
    if (!Number.isFinite(age) || age < imp.promoteAfterDays) continue
    const key = normalizeImpressionSubject(it.subject)
    if (key && currentKeys.has(key)) continue
    const snippet = normalizeImpressionSubject(it.text).slice(0, 12)
    if ((key && normDocs.includes(key)) || (snippet.length >= 4 && normDocs.includes(snippet))) continue
    // 合并/升格时措辞可能被改写：至少两个 bigram 命中就算落盘过
    let hits = 0
    for (const b of new Set(bigrams(it.text))) if (docBigrams.has(b)) hits++
    if (hits >= 2) continue
    missing.push(it.subject)
  }
  return missing
}
function impressionHash(): string {
  return createHash("sha1").update(readText(IMPRESSION_FILE)).digest("hex")
}
function impressionIssues(imp: ImpressionOptions): string[] {
  return impressionIssuesFromText(readText(IMPRESSION_FILE), imp, privateProfileAccessible())
}
interface ImpressionCheck { sentAt: number; beforeHash: string; fixed: boolean; day: string; timer: any; beforeItems: ImpressionItem[] }
let impressionCheck: ImpressionCheck | null = null
let impressionChecking = false
function scheduleImpressionTimer(ms = 10 * 60_000): void {
  if (!impressionCheck) return
  if (impressionCheck.timer) clearTimeout(impressionCheck.timer)
  const t = setTimeout(() => { void checkImpressionResult(false) }, ms)
  ;(t as any).unref?.()
  impressionCheck.timer = t
}
function armImpressionCheck(beforeHash: string): void {
  const imp = config().memory.impression
  if (!imp.enabled || imp.promoteAfterDays <= 0) { impressionCheck = null; return }
  if (impressionCheck?.timer) clearTimeout(impressionCheck.timer)
  impressionCheck = { sentAt: Date.now(), beforeHash, fixed: false, day: dayOf(), timer: null, beforeItems: parseImpressionItems(readText(IMPRESSION_FILE)) }
  scheduleImpressionTimer()
}
function sendImpressionCorrection(issues: string[]): void {
  const imp = config().memory.impression
  const promote = Math.max(1, Math.round(Number(imp.promoteAfterDays) || 7))
  const text = `【后台任务·印象整理·长期·纠偏】你刚处理的 印象.md 还不符合机制：\n${issues.map((x) => `- ${x}`).join("\n")}\n规则：每条带「首次/来源/置信度/最后验证」；满 ${promote} 天且未被持久文档覆盖的，自己的进 我是谁-待沉淀.md（标「升格候选」），用户的进 用户画像.md，私密/关系细节的进 用户画像-私密.md（读不到就留在池里并标「私密」）；已覆盖/已退役的删除；总数 ≤ ${imp.maxItems}，相近主题合并。请整份重写 worlds/default/identity/印象.md；不要解释，不要追加。`
  // 纠偏是 followUp：别让同一次 settle 的空闲刷新把新会话换掉、把这条吞了
  idleRefreshDue = false
  wakeQueuedThisTurn = true
  const wc = wakeSuffix()
  const sent = sendTime(text + wc.text)
  if (sent && wc.nextAt) commitWakeContext(wc.nextAt)
  log(`impression correction · ${issues.join("；").slice(0, 160)}`)
}
async function checkImpressionResult(fromSettle: boolean): Promise<void> {
  if (!impressionCheck || impressionChecking) return
  impressionChecking = true
  try {
    // 长任务还在跑（本地模型慢/用户正在聊）：等它结束再判，别拍脑袋发「你没写文件」
    if (isAgentBusy()) { scheduleImpressionTimer(10 * 60_000); return }
    const p = impressionCheck
    const cur = impressionHash()
    if (cur === p.beforeHash) {
      const idle = Date.now() - p.sentAt
      if (idle < 10 * 60_000) { scheduleImpressionTimer(10 * 60_000); return }
      const issues = impressionIssues(config().memory.impression)
      // 当天没有新结论、候补池本来就合规：整份重写也可能字节相同，这是合法的
      if (!issues.length) {
        log("impression check · unchanged but compliant")
        if (impressionCheck?.timer) clearTimeout(impressionCheck.timer)
        impressionCheck = null
        return
      }
      if (!p.fixed) {
        p.fixed = true
        p.beforeHash = cur
        p.sentAt = Date.now()
        p.beforeItems = parseImpressionItems(readText(IMPRESSION_FILE))
        sendImpressionCorrection(["印象.md 没有变化：你可能没有真正写文件，或只回复了文字", ...issues])
        scheduleImpressionTimer(10 * 60_000)
        return
      }
      log("impression check · still unchanged after correction")
      try { atomicWrite(join(ROOT, "impression-warning.json"), JSON.stringify({ at: new Date().toISOString(), issues: ["印象.md 多次未变化", ...issues] }, null, 2)) } catch { /* ignore */ }
      impressionCheck = null
      return
    }
    const imp = config().memory.impression
    const currentItems = parseImpressionItems(readText(IMPRESSION_FILE))
    const issues = impressionIssues(imp)
    const missing = impressionPromotionMissing(p.beforeItems, currentItems, imp)
    for (const s of missing) issues.push(`「${s}」满 ${imp.promoteAfterDays} 天从候补池删除，但持久文档/存档里找不到（升格没落盘？）`)
    if (!issues.length) {
      if (fromSettle) log("impression check · ok")
      if (impressionCheck?.timer) clearTimeout(impressionCheck.timer)
      impressionCheck = null
      return
    }
    if (!p.fixed) {
      p.fixed = true
      p.beforeHash = cur
      p.sentAt = Date.now()
      p.beforeItems = currentItems
      sendImpressionCorrection(issues)
      scheduleImpressionTimer(10 * 60_000)
      return
    }
    log(`impression check · still invalid · ${issues.join("；").slice(0, 200)}`)
    try { atomicWrite(join(ROOT, "impression-warning.json"), JSON.stringify({ at: new Date().toISOString(), issues }, null, 2)) } catch { /* ignore */ }
    if (impressionCheck?.timer) clearTimeout(impressionCheck.timer)
    impressionCheck = null
  } finally {
    impressionChecking = false
  }
}

/** 下一轮 tick 什么时候跑：取最近一条待触发闹钟，夹在 2~30 秒之间 */
function nextTickDelayMs(): number {
  const st = readWorldStrict()
  if (!st) return 30_000
  const now = Date.now()
  let next = 30_000
  for (const a of st.alarms || []) {
    if (a.status !== "pending") continue
    const t = Date.parse(String(a.at || ""))
    if (!Number.isFinite(t)) continue
    next = Math.min(next, Math.max(2_000, t - now))
  }
  return Math.max(2_000, Math.min(30_000, next))
}

/** 「我是谁」三文档的每日沉淀提示词 */
function selfReviewPrompt(cfg: IdentityOptions, promoteAfterDays = 7): string {
  const max = Math.max(200, Number(cfg.maxChars) || 1000)
  const promoteDays = Math.max(0, Math.round(Number(promoteAfterDays) || 0))
  const promoteNote = promoteDays > 0
    ? `\n   - 带「升格候选」的条目来自长期印象满 ${promoteDays} 天的沉淀，优先判入正文；如果正文已有覆盖或冲突，按规则合并/退役，不要因为它是新候选就跳过。`
    : ""
  return `【后台任务·我是谁·沉淀】每天一次，维护你的自我认知。四份文档（没有就新建）：
- ${SELF_REL}（正文，约 ${max} 字上限，每次会话注入；文件开头那段维护说明必须保持 HTML 注释格式：<!-- 维护说明 …… -->）
- ${SELF_STAGING_REL}（候选区，可以为空，不限字数）
- ${SELF_ARCHIVE_REL}（退役区，不限字数）
- ${OPS_REL}（操作规范，硬上限 ${OPS_MAX_CHARS} 字，每轮注入；改完下一轮立即生效）

步骤：
1. 读这四份文档（操作规范也要先读，别把已有条目丢了），再回看最近 24 小时的对话、日记、印象（用 memory_timeline / memory_search）。
2. **判旧**：待沉淀里日期早于今天的条目${promoteDays > 0 ? "，以及标了「升格候选」的今天条目" : ""}，逐条决定「并入正文 / 合并进已有条目 / 舍弃」。舍弃的直接删掉，不写存档。${promoteNote}
3. **改正文**：条目格式 \`- [主题] 一句话\`；新增会把正文撑过 ${max} 字时，把被替换、降级或合并掉的原文写进存档（原文 + 退役日期 + 理由），别硬扩。
4. **写今天的新候选**：有就写进待沉淀，按 \`## YYYY-MM-DD\` 分组；没有也行，不强求。
5. **自检**：正文 ≤ ${max} 字（维护说明不算）、存档按时间倒序、待沉淀不留旧日期。
6. **整理操作规范**：把最近跑通过、值得复用的流程，以及「这件事该先调用哪个 skill / 工具」写成一行一条 \`- 场景 → 做法\`；一次性的、过期的删掉；超过 ${OPS_MAX_CHARS} 字就合并压缩。只写可复用操作，不写心情、不写一次性事件。固定规则「${OPS_RULE}」由代码每轮注入，文件里不用重复。

目标不是写满，是让「我是谁」随经历慢慢变得更准。这几个文件都用 ${SELF_REL.replace("/我是谁.md", "/")} 这个相对路径写（基准是 ROOT，不是当前目录）。`
}

let ticking = false
async function tick(): Promise<void> {
  if (ticking) return
  ticking = true
  try {
    rotateLog(LOG_FILE)
    const c = config()
    // world.json 损坏时整轮跳过：否则每个 tick 都会重发同一条后台任务，还写不进去标记
    if (!readWorldStrict()) {
      log("world.json 解析失败，本轮跳过（等修好或下次重启）")
      return
    }
    // 终端窗口异常退出（SIGKILL/关窗）不会走 exit：每轮按 pid 清掉死掉的 cli 心跳
    // 放在世界开关判断之前：世界暂停时也能收掉死链
    pruneDeadCliHeartbeats()
    if (!c.world.enabled || !c.world.running) return
    const state = readWorld()
    const now = new Date()
    const today = dayOf(now)
    const hour = now.getHours()
    // 每日回顾
    if (hour >= c.world.reviewHour && state.lastReview !== today) {
      sendTime(`【后台任务·每日回顾】${today} 快过完了，回头看看今天。今天的聊天记录在 ${CONV_DIR}，日记在 ${DIARY_DIR}。写日记、更新用户画像；情绪由 PAD 状态后台维护（需要时用 mood 工具查看或触发释放），不要手改心情文档；想改自我认知，写进 ${SELF_STAGING_REL}（明天 5 点会判要不要进正文），不要直接改正文。${openActivitiesLine()}`)
      updateWorld((s) => { s.lastReview = today })
      return
    }
    // 每日快照：放到子进程跑，别阻塞主会话
    if (c.backup.enabled && hour >= c.backup.hour && state.lastBackup !== today) {
      const attempt = state.lastBackupAttempt ? Date.parse(state.lastBackupAttempt) : 0
      if (!Number.isFinite(attempt) || Date.now() - attempt > 10 * 60_000) {
        try {
          const script = join(EXT_DIR, "../bin/world-backup.mjs")
          if (existsSync(script)) {
            if (!updateWorld((s) => { s.lastBackupAttempt = new Date().toISOString() })) {
              log("backup · skip (world.json not writable)")
              return
            }
            const child = spawn(process.execPath, [script, ...(c.backup.includePrivate ? ["--private"] : [])], {
              detached: true, stdio: "ignore", env: { ...process.env, LIFE_WORLD_ROOT: ROOT },
            })
            child.on("exit", (code) => {
              if (code === 0) { updateWorld((s) => { s.lastBackup = today }); log("backup · ok") }
              else log(`backup · fail exit ${code}`)
            })
            child.on("error", (e) => log(`backup spawn failed ${String(e)}`))
            child.unref()
          }
        } catch (e) { log(`backup spawn failed ${String(e)}`) }
      }
    }
    // 每日清理 tmp；桥接心跳检查
    if (state.lastCleanup !== today) {
      if (cleanupTmp(c.cleanup.tmpMaxAgeHours)) updateWorld((s) => { s.lastCleanup = today })
      // 主动发送流水留 7 天
      try {
        if (existsSync(PROACTIVE_DIR)) {
          const pc = Date.now() - 7 * 86400_000
          for (const f of readdirSync(PROACTIVE_DIR)) {
            try {
              const fp = join(PROACTIVE_DIR, f)
              if (statSync(fp).isFile() && statSync(fp).mtimeMs < pc) unlinkSync(fp)
            } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
      // 后台任务的 job / 日志留 7 天；日志超 20MB 截断到 1MB
      try {
        if (existsSync(BG_DIR)) {
          const cutoff = Date.now() - 7 * 86400_000
          const runningBg = new Set(readBgJobs().filter((j) => bgState(j).state === "running").map((j) => j.id))
          for (const f of readdirSync(BG_DIR)) {
            try {
              const p = join(BG_DIR, f)
              const st = statSync(p)
              if (!st.isFile()) continue
              // 运行中的 job（尤其顾问/子代理）不按 mtime 清，元数据删了就没法 bg_status/bg_kill；
              // 但日志该截断还是要截，否则长跑顾问会把磁盘写满
              const jobId = f.replace(/\.(json|log|exit)$/, "")
              if (!runningBg.has(jobId) && st.mtimeMs < cutoff) { unlinkSync(p); continue }
              if (f.endsWith(".log") && st.size > 20 * 1024 * 1024) {
                const keep = readTail(p, 1024 * 1024)
                writeFileSync(p, `[日志超过 20MB，已截断，只保留最后 1MB]\n${keep}`, { mode: 0o600 })
              }
            } catch { /* 单个文件失败不影响其它 */ }
          }
        }
      } catch { /* ignore */ }
    }
    if (state.lastControlPrune !== today) {
      pruneControlQueue(3)
      updateWorld((s) => { s.lastControlPrune = today })
    }
    // 已执行的子闹钟留档 24 小时，过期清掉（活动关闭时会连子闹钟一起删，不用等这里）
    withWorldLock(() => {
      const f = readWorld()
      const list = f.alarms || []
      const cutoff = Date.now() - 24 * 3600_000
      const kept = list.filter((x) => {
        if (x.kind === "sub" && x.status === "fired" && Date.parse(x.firedAt || x.at) < cutoff) return false
        if (x.kind === "sub" && x.status === "cancelled" && Date.parse(x.cancelledAt || x.at) < cutoff) return false
        if (x.kind === "main" && x.status === "closed" && Date.parse(x.closedAt || x.at) < cutoff) return false
        return true
      })
      if (kept.length === list.length) return false
      f.alarms = kept
      return writeWorld(f)
    })
    // 记忆强度与联想边各自每天一次；边衰减不再依赖 decay 开关
    if (!state.lastDecay || dayOf(new Date(state.lastDecay)) !== today) decayStrengths()
    if (!state.lastEdgeDecay || dayOf(new Date(state.lastEdgeDecay)) !== today) decayEdges()
    guardBridge()
    // 连续在场看门狗：没有下一跳、归属窗口也不在了、最后一跳又过去 5 分钟 → 收掉，别变僵尸
    {
      const cc = activeContinuous(state)
      if (cc && !(state.alarms || []).some((a) => a.chainId === cc.chainId && a.status === "pending")) {
        const lastAt = (state.alarms || []).filter((a) => a.chainId === cc.chainId)
          .reduce((m, a) => Math.max(m, Date.parse(String(a.firedAt || a.at || "")) || 0), 0)
        if (lastAt && Date.now() - lastAt > 5 * 60_000 && !ownerAlive(String(cc.origin || "home"))) {
          withWorldLock(() => {
            const f = readWorld()
            if (f.continuous && f.continuous.chainId === cc.chainId) endContinuous(f)
            return writeWorld(f)
          })
          log(`continuous watchdog · ended stuck chain ${cc.chainId}`)
        }
      }
    }
    // 到点闹钟：旧一次性 → 主活动 → 子闹钟；一轮最多唤醒一次
    const nowMs = Date.now()
    const alarmsNow = (state.alarms || []).filter((a) => Number.isFinite(Date.parse(a.at)) && Date.parse(a.at) <= nowMs)
    let woke = false
    // 旧版一次性闹钟：保持原行为
    for (const a of alarmsNow.filter((x) => !x.kind && !x.status)) {
      if (woke) break
      const legacyToQq = wakeTarget(a) === "qq"
      const text = `【后台任务】${shortStamp(a.at)}：${a.note}。\n做完就结束；${legacyToQq ? "这条是在私聊里醒的，想让用户知道就直接说，不要调用 reach_out。" : "要让用户知道就用 reach_out。"}做完想想下一件，用 plan_next 重新定。今天的计划在 ${join(PLAN_DIR, `${today}.md`)}。`
      if (a.model) await switchForAlarm(a).catch((e) => log(`alarm switch failed ${String(e)}`))
      const legacySent = deliverWake(a, text, { context: false })
      if (!legacySent) { log("alarm send failed, retry next tick"); continue }
      withWorldLock(() => {
        const fresh = readWorld()
        fresh.alarms = (fresh.alarms || []).filter((x) => x.id !== a.id)
        fresh.lastWake = today
        return writeWorld(fresh)
      })
      woke = true
    }
    // 主活动：投递成功之后才关掉上一个、标 active——投不出去就整条不动，免得白关一个活动
    for (const a of alarmsNow.filter((x) => x.kind === "main" && (x.status || "pending") === "pending" && !x.paused)) {
      if (woke) break
      const closing = (readWorld().alarms || []).filter((x) => x.kind === "main" && x.status === "active" && x.id !== a.id)
      const closedNotes: string[] = []
      const closedSkips: Array<{ scheduled: string; note: string }> = []
      for (const o of closing) {
        closedNotes.push(o.note)
        for (const sk of o.skipped || []) closedSkips.push(sk)
      }
      const reminder = closedNotes.length ? `\n注意：上一项活动《${closedNotes.join("、")}》还没结束，会强制关闭，它的子闹钟一起关。` : ""
      const skipNote = skippedLine([...(a.skipped || []), ...closedSkips])
      const toQq = wakeTarget(a) === "qq"
      const text = `【后台任务·活动开始】${shortStamp(a.at)}：${a.note}。\n活动 id：${a.id}。\n等某个任务跑完就用 bg_run({ command, notify: true })，跑完会叫醒你；需要同步陪着用户时才用 heartbeat。\n做完或不想做了，用 cancel_alarm({ id: "${a.id}" }) 关闭活动。\n做完就结束；${toQq ? "这条是在私聊里醒的，想让用户知道就直接说，不要调用 reach_out。" : "要让用户知道就用 reach_out。"}${reminder}${skipNote ? `\n${skipNote}` : ""}`
      // 先切模型，再投递（投递时按实际模型决定要不要带跨窗口上下文）
      if (a.model) await switchForAlarm(a).catch((e) => log(`alarm switch failed ${String(e)}`))
      const sentOk = deliverWake(a, text)
      if (!sentOk) {
        // 断在这里：下一条主活动不能插队，否则到点顺序全乱
        log("alarm not delivered, keep pending")
        break
      }
      withWorldLock(() => {
        const fresh = readWorld()
        const list = fresh.alarms || []
        // 投递这几秒里可能被看板取消/暂停：以锁里读到的状态为准，别白关别的活动
        const self = list.find((x) => x.id === a.id)
        if (!self || self.paused || (self.status || "pending") !== "pending") return writeWorld(fresh)
        const closedIds = new Set(list.filter((x) => x.kind === "main" && x.status === "active" && x.id !== a.id).map((x) => x.id))
        // 被顶掉的活动也留尾声：标 closed，已执行的子闹钟留着，没执行的撤掉
        for (const x of list) {
          if (closedIds.has(x.id)) {
            x.status = "closed"
            x.closedAt = new Date().toISOString()
          }
        }
        const keep = list.filter((x) => !(x.kind === "sub" && x.parentId && closedIds.has(x.parentId) && x.status !== "fired"))
        const me = keep.find((x) => x.id === a.id)
        if (me) {
          me.status = "active"
          me.activatedAt = new Date().toISOString()
          delete me.skipped
        }
        fresh.alarms = keep
        fresh.lastWake = today
        return writeWorld(fresh)
      })
      woke = true
    }
    // 子闹钟：忙就跳过并记录，闲才唤醒
    if (!woke) {
      for (const a of alarmsNow.filter((x) => x.kind === "sub" && x.status !== "closed" && x.status !== "fired" && x.status !== "cancelled")) {
        // 旧机制残留（挂在活动下的子闹钟）：这套已经废弃，遇到就清掉
        if (a.parentId && !a.chainId) {
          withWorldLock(() => {
            const f = readWorld()
            f.alarms = (f.alarms || []).filter((x) => x.id !== a.id)
            return writeWorld(f)
          })
          continue
        }
        // —— 心跳串：独立于主活动，触发后自动续下一跳 ——
        if (a.chainId && !a.parentId) {
          // 终端心跳只由该 pid 自己跑；死掉的已在 pruneDeadCliHeartbeats 里收过
          if (String(a.origin || "").startsWith("cli-")) continue
          // 总开关关掉时不再触发（未执行的跳保留，打开后接着跳）
          if (!heartbeatEnabled()) continue
          if (a.paused) continue
          // 连续在场：链已结束就把残留的跳收掉；定时器活着时这里不插手（由 settle 直接触发）
          if (state.continuous && state.continuous.chainId === a.chainId && state.continuous.endedAt) {
            withWorldLock(() => {
              const f = readWorld()
              const x = (f.alarms || []).find((y) => y.id === a.id)
              if (x && x.status === "pending") { x.status = "cancelled"; x.cancelledAt = new Date().toISOString() }
              return writeWorld(f)
            })
            continue
          }
          if (state.continuous && state.continuous.chainId === a.chainId) {
            // 给属主进程的定时器 30 秒宽限（它正常情况下间隔几秒就触发）；
            // 超过宽限还没跑，说明定时器丢了/进程重启，由 tick 兜底直接触发
            const at = Date.parse(String(a.at || ""))
            // 第一跳没有属主定时器（cli 起的串）：不给宽限，tick 直接兜底触发
            if ((Number(a.seq) || 1) > 1 && Number.isFinite(at) && Date.now() - at < 30_000) continue
            await fireContinuousJump(String(a.chainId))
            woke = true
            break
          }
          if (isAgentBusy() || (a.origin === "qq" && qqBusy())) {
            // 心跳不该被跳过：忙就往后挪 30 秒再试
            withWorldLock(() => {
              const f = readWorld()
              const x = (f.alarms || []).find((y) => y.id === a.id)
              if (x) x.at = new Date(Date.now() + 30_000).toISOString()
              return writeWorld(f)
            })
            continue
          }
          const seqN0 = Number(a.seq)
          const seq0 = Number.isFinite(seqN0) && seqN0 > 0 ? seqN0 : 1
          const everySec0 = hbIntervalSeconds(a)
          const startedRaw = Date.parse(String(a.startedAt || ""))
          const fallbackRaw = Date.parse(String(a.setAt || a.at || ""))
          // 锚点必须是有限值：脏 startedAt 会让上限静默失效、一路跑满 60 跳
          const startedMs = Number.isFinite(startedRaw) ? startedRaw : (Number.isFinite(fallbackRaw) ? fallbackRaw : Date.now())
          const maxMin = heartbeatLimitMinutes()
          const timeUp = (Date.now() - startedMs) / 1000 + everySec0 > maxMin * 60
          // 连续在场由「说完」驱动，不在这里续跳；普通心跳仍是按间隔自动续
          const willContinue = !a.continuous && seq0 < 60 && !timeUp
          // 连续在场只有到时长上限才算「结束」，别误报 60 跳
          const ending = a.continuous ? timeUp : !willContinue
          const why: "time" | "jumps" | null = timeUp ? "time" : (!a.continuous && seq0 >= 60 ? "jumps" : null)
          const baseText = heartbeatText(a, ending, why)
          if (a.model) await switchForAlarm(a).catch((e) => log(`heartbeat switch failed ${String(e)}`))
          const hbSent = deliverWake(a, baseText)
          if (!hbSent) { log("heartbeat send failed, retry next tick"); continue }
          withWorldLock(() => {
            const f = readWorld()
            const list = f.alarms || []
            const cur = list.find((x) => x.id === a.id)
            // 发送期间被 heartbeat_stop / 连续在场抢占停掉了：不要把它复活
            if (!cur || cur.status === "fired" || cur.status === "cancelled") return writeWorld(f)
            cur.status = "fired"
            cur.firedAt = new Date().toISOString()
            // 最多 60 跳，且累计时长不超过 heartbeatMaxMinutes，防止忘了停一直烧 token
            if (willContinue) {
              const base = Date.parse(a.at)
              const nextMs = Math.max(Date.now(), (Number.isFinite(base) ? base : Date.now()) + everySec0 * 1000)
              list.push({
                id: `s-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                at: new Date(nextMs).toISOString(),
                note: a.note, setAt: new Date().toISOString(), model: a.model,
                kind: "sub", status: "pending",
                chainId: a.chainId, reason: a.reason, intervalSeconds: everySec0, seq: seq0 + 1,
                startedAt: new Date(startedMs).toISOString(), origin: a.origin,
              })
            }
            f.alarms = list
            f.lastWake = today
            return writeWorld(f)
          })
          woke = true
          break
        }
      }
    }
    // 后台任务完成通知（bg_run 带 notify: true 时，跑完叫醒一次，不用开心跳轮询）
    if (!woke) {
      try {
        if (existsSync(BG_DIR)) {
          const finished: any[] = []
          // 用 readBgJobs 的校验版本，别让伪造的 job.json 混进来
          for (const job of readBgJobs()) {
            if (!job?.notify || job.notified) continue
            const st = bgState(job)
            if (st.state === "running") continue
            // 进程没了却既没有 .exit 也没有 endedAt：给 10 分钟宽限，之后按异常结束报
            if (st.state === "unknown") {
              const started = Date.parse(job.startedAt || "")
              if (!Number.isFinite(started) || Date.now() - started < 10 * 60_000) continue
            }
            finished.push({ ...job, ...st })
          }
          if (finished.length) {
            const fmt = (j: any) => {
              const codeText = j.state === "failed" && (j.code === null || j.code === undefined)
                ? (j.signal ? `被 ${j.signal} 终止` : "异常结束")
                : `退出码 ${j.code}`
              const started = Date.parse(j.startedAt || "")
              const mins = Number.isFinite(started) ? Math.max(1, Math.round((Date.now() - started) / 60_000)) : null
              return `- ${j.id}${j.label ? `（${j.label}）` : ""}：${codeText}${mins ? `，跑了约 ${mins} 分钟` : ""}`
            }
            // 按发起窗口分组：哪个窗口起的任务，跑完就回哪个窗口通知（死窗口由 deliverWake 回落 home）
            const groups = new Map<string, any[]>()
            for (const j of finished) {
              const k = String(j.origin || "home")
              const list = groups.get(k)
              if (list) list.push(j); else groups.set(k, [j])
            }
            let delivered = false
            for (const [origin, jobs] of groups) {
              const allDelegate = jobs.every((j) => j.kind === "delegate")
              const allAdvisor = jobs.every((j) => j.kind === "advisor")
              const failed = jobs.some((j) => j.state === "failed")
              const title = allDelegate ? (failed ? "子代理失败" : "子代理完成")
                : allAdvisor ? (failed ? "顾问失败" : "顾问完成")
                : (failed ? "后台任务失败" : "后台任务完成")
              const tail = allAdvisor
                ? "看输出用 bg_output({ id })；需要停用 bg_kill({ id })。"
                : allDelegate
                  ? "看输出用 bg_output({ id })；子代理也可以在看板「会话」里看/关。"
                  : "看输出用 bg_output({ id })；需要停用 bg_kill({ id })。"
              const text = `【${title}】\n${jobs.map(fmt).join("\n")}\n${tail}`
              if (!deliverWake({ origin, reason: "后台任务完成" }, text, { context: true })) {
                log(`bg notify send failed (${origin}), retry next tick`)
                continue
              }
              for (const j of jobs) {
                try {
                  const jp = join(BG_DIR, `${j.id}.json`)
                  const cur = JSON.parse(readFileSync(jp, "utf8"))
                  cur.notified = true
                  atomicWrite(jp, JSON.stringify(cur, null, 2))
                } catch { /* ignore */ }
              }
              delivered = true
            }
            if (delivered) woke = true
          }
        }
      } catch (e) { log(`bg notify failed ${String(e)}`) }
    }
    if (woke) return
    maybeRandomCare()
    // 印象整理：每天一次，固定 hour（默认 05:00）后；每个 tick 只发一个后台任务，
    // 模型策略由 memory.impression.model / identity.model 决定（默认沿用当前）。
    const impCfg = c.memory.impression
    // 短期印象：每天 shortHour 点整份重写（先于长期，让长期能参考新短期）
    if (impCfg.enabled && state.lastShortImpression !== today && hour >= impCfg.shortHour) {
      if (isAgentBusy()) return
      await applyTaskModel(impCfg.model, "短期印象整理")
      // 整份重写是破坏性的：先留一份 .prev，模型写空/写一半还能回滚
      try { if (existsSync(SHORT_IMPRESSION_FILE)) copyFileSync(SHORT_IMPRESSION_FILE, `${SHORT_IMPRESSION_FILE}.prev`) } catch { /* ignore */ }
      const wc0 = wakeSuffix()
      if (sendTime(shortImpressionPrompt(impCfg) + wc0.text)) {
        if (wc0.nextAt) commitWakeContext(wc0.nextAt)
        updateWorld((s) => { s.lastShortImpression = today })
      } else log("short impression send failed, will retry")
      return
    }
    if (impCfg.enabled && state.lastImpression !== today && hour >= impCfg.hour) {
      if (isAgentBusy()) return
      await applyTaskModel(impCfg.model, "每日印象整理")
      const beforeImpression = impressionHash()
      if (sendTime(impressionPrompt(impCfg))) {
        updateWorld((s) => { s.lastImpression = today })
        armImpressionCheck(beforeImpression)
      } else log("impression · send failed, will retry")
      return // 下一 tick 再跑「我是谁」，避免同一轮连续切模型
    }
    // 我是谁：三文档沉淀，每天一次，排在印象之后
    const idCfg = c.memory.identity
    if (idCfg.enabled && state.lastSelfReview !== today && hour >= idCfg.hour) {
      if (isAgentBusy()) return
      await applyTaskModel(idCfg.model, "我是谁·沉淀")
      const wc1 = wakeSuffix()
      if (sendTime(selfReviewPrompt(idCfg, impCfg.promoteAfterDays) + wc1.text)) {
        if (wc1.nextAt) commitWakeContext(wc1.nextAt)
        updateWorld((s) => { s.lastSelfReview = today })
      } else log("self review · send failed, will retry")
      return
    }
    // 早上兜底
    if (state.lastWake === today) return
    if (hour >= c.world.reviewHour) return
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
    const planned = (state.alarms || []).some((a) => { const t = Date.parse(a.at); return Number.isFinite(t) && t >= dayStart && t <= dayStart + 86_400_000 })
    if (planned) return
    const [fh, fm] = c.world.fallbackWakeTime.split(":").map((x) => Number(x) || 0)
    const mins = hour * 60 + now.getMinutes()
    if (mins < fh * 60 + fm || mins >= fh * 60 + fm + 240) return
    const weather = await ensureWeatherToday()
    const wc = wakeSuffix()
    if (sendTime(`【后台任务·早上】新的一天。先看看今天的安排：${join(PLAN_DIR, `${today}.md`)}。没有就自己拟一份大概的；挑一件现在就做的，用 plan_next 排上时间。${weather ? `\n今天的天气：${weather}` : ""}` + wc.text) && wc.nextAt) {
      commitWakeContext(wc.nextAt)
    }
    updateWorld((s) => { s.lastWake = today })
  } catch (e) { log(`tick failed ${String(e)}`) }
  finally { ticking = false }
}

// ———————— 守护与清理 ————————
function rotateLog(file: string, maxBytes = 5 * 1024 * 1024): void {
  try {
    if (!existsSync(file)) return
    if (statSync(file).size <= maxBytes) return
    const old = `${file}.1`
    try { if (existsSync(old)) unlinkSync(old) } catch { /* ignore */ }
    renameSync(file, old)
  } catch (e) {
    const msg = String(e)
    if (!msg.includes("ENOENT")) log(`rotateLog failed ${msg}`)
  }
}

function cleanupTmp(maxAgeHours: number): boolean {
  try {
    if (!existsSync(TMP_DIR)) return true
    const cutoff = Date.now() - Math.max(1, maxAgeHours) * 3_600_000
    for (const f of readdirSync(TMP_DIR)) {
      const p = join(TMP_DIR, f)
      try {
        const st = statSync(p)
        if (st.mtimeMs >= cutoff) continue
        if (st.isDirectory()) rmSync(p, { recursive: true, force: true })
        else if (st.isFile()) unlinkSync(p)
      } catch { /* ignore */ }
    }
    return true
  } catch (e) { log(`cleanupTmp failed ${String(e)}`); return false }
}

/** QQ 桥接心跳超过 staleSeconds 就尝试拉起来（家会话负责守） */
function guardBridge(): void {
  try {
    const c = config()
    if (!c.guard.enabled || !c.guard.allowRestart || !c.bridge.enabled) return
    const state = readWorld()
    const now = Date.now()
    const last = state.lastGuard ? Date.parse(state.lastGuard) : 0
    if (now - last < Math.max(1, c.guard.cooldownMinutes) * 60_000) return
    if (!existsSync(STATUS_DIR)) return
    const fresh = readdirSync(STATUS_DIR)
      .filter((f) => f.startsWith("qq-") && f.endsWith(".json"))
      .some((f) => {
        const s = readJson<{ updated?: string }>(join(STATUS_DIR, f), {})
        return s.updated && now - Date.parse(s.updated) < Math.max(30, c.guard.staleSeconds) * 1000
      })
    if (fresh) return
    updateWorld((s) => { s.lastGuard = new Date(now).toISOString() })
    const lwctl = join(ROOT, "bin", "lwctl")
    if (!existsSync(lwctl)) return
    log("guard · qq bridge stale, restarting")
    const child = spawn(lwctl, ["restart", "qq"], { detached: true, stdio: "ignore", env: { ...process.env }, cwd: ROOT })
    child.on("error", (e) => log(`guard spawn failed · ${String(e)}`))
    child.unref()
  } catch (e) { log(`guardBridge failed ${String(e)}`) }
}

/** 主动关怀：安静时段之外，隔一阵随机想起用户 */
function maybeRandomCare(): void {
  try {
    const c = config()
    if (!c.care.enabled || !c.care.randomEnabled) return
    if (!c.world.enabled || !c.world.running) return
    const now = new Date()
    if (inQuietHours(now, c.care)) return
    const state = readWorld()
    const last = state.lastRandom ? Date.parse(state.lastRandom) : 0
    const gapH = Number(c.care.randomMinGapHours)
    const gap = (Number.isFinite(gapH) ? Math.max(0, gapH) : 3) * 3_600_000
    if (Date.now() - last < gap) return
    const chance = Number(c.care.randomChancePerTick)
    const p = Number.isFinite(chance) ? Math.max(0, Math.min(1, chance)) : 0.02
    if (Math.random() >= p) return
    updateWorld((s) => { s.lastRandom = now.toISOString() })
    const wc = wakeSuffix()
    if (sendTime("【想起你】这会儿没在聊天，但你忽然想起了用户。想发就写一两句，用 reach_out 发到 QQ；不想打扰就只回 [SILENT]。" + wc.text) && wc.nextAt) {
      commitWakeContext(wc.nextAt)
    }
  } catch (e) { log(`random care failed ${String(e)}`) }
}

let piRef: unknown
let lastCtx: any = null

// ———————— 扩展 ————————
function argSummary(name: string, args: any): string {
  if (!args) return ""
  const value = args.note || args.command || args.query || args.date || args.text || args.path || args.task || args.scene || args.question || args.id
  return value ? String(value).replace(/\s+/g, " ").slice(0, 50) : ""
}

function compactRenderers(name: string) {
  return {
    renderCall(args: any, theme: any) {
      const summary = argSummary(name, args)
      const title = theme.fg("toolTitle", theme.bold(name))
      return new Text(summary ? `${title} ${theme.fg("muted", summary)}` : title, 0, 0)
    },
    renderResult(result: any, opts: any, theme: any) {
      const content = (result?.content || [])
        .filter((part: any) => part?.type === "text")
        .map((part: any) => part.text)
        .join("\n")
        .trim()
      const first = content.split("\n")[0]?.slice(0, 90) || ""
      let text = theme.fg("success", "✓ ") + theme.fg("muted", first)
      if (opts?.expanded && content) text += `\n${theme.fg("dim", content)}`
      return new Text(text, 0, 0)
    },
  }
}

function addTool(api: ExtensionAPI, def: any) {
  api.registerTool({ ...def, ...compactRenderers(def.name) })
}

/** 提示词里的路径占位符：world.md 和 help.md 共用一套 */
const PATH_MAP: Record<string, string> = {
  "{worldDir}": WORLD,
  "{modulesDir}": MODULES_DIR,
  "{helpFile}": HELP_FILE,
  "{roomDir}": join(WORLD, "room"),
  "{stickerDir}": join(WORLD, "表情包"),
  "{identityDir}": join(WORLD, "identity"),
  "{diaryDir}": join(WORLD, "diary"),
  "{planDir}": join(WORLD, "plan"),
  "{conversationsDir}": join(WORLD, "conversations"),
  "{selfFile}": join(WORLD, "identity/我是谁.md"),
  "{profileFile}": join(WORLD, "identity/用户画像.md"),
  "{moodFile}": join(WORLD, "identity/心情.md"),
  "{planFile}": join(WORLD, "plan/YYYY-MM-DD.md"),
}
const fillPaths = (text: string): string => {
  let out = text
  for (const [key, value] of Object.entries(PATH_MAP)) out = out.split(key).join(value)
  return out
}

/** 只在仓库里有 md 文件时返回文件名（跳过子目录） */
function listModuleFiles(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".md") && (() => { try { return statSync(join(dir, f)).isFile() } catch { return false } })())
      .sort()
  } catch { return [] }
}

/** 把 modules/help/*.md 写成 $ROOT/help.md：它不进 system，AI 需要时自己 read */
function writeHelpFile(): void {
  try {
    const files = listModuleFiles(HELP_DIR)
    if (!files.length) return
    const parts = ["# life-world · 工具与玩法手册", "", "这份手册不在 system 里，需要时用 read 打开；看完就按上面说的做，不用逐字复述。", ""]
    for (const file of files) {
      const name = file.replace(/\.md$/, "")
      let body = readFileSync(join(HELP_DIR, file), "utf8").trim()
      // gal 模块原本写 opencode 的 question 工具；pi 版用扩展工具 gal_choice
      if (name === "gal") body = body.replace(/\bquestion\b/g, "gal_choice")
      parts.push("---", "", `## ${name}`, "", fillPaths(body), "")
    }
    writeFileSync(HELP_FILE, fillPaths(parts.join("\n")))
  } catch { /* ignore */ }
}

let promptCache: string | undefined
function worldPromptText(): string {
  if (promptCache !== undefined) return promptCache
  writeHelpFile()
  let text = ""
  try { if (existsSync(PROMPT_FILE)) text = readFileSync(PROMPT_FILE, "utf8") } catch { /* ignore */ }
  if (!text) {
    // 没跑 install.sh（例如直接 clone / 包安装）时，从仓库 modules 现拼
    try {
      const parts = [
        "# life-world · 世界规则", "",
        "你就是你，不是模型：本地是家，在线是化形进公共机房借算力；换模型只换化形，不换人。身份以 identity/我是谁.md 为准；这具身子是谁家的可以照实说，名字和关系不跟着变。", "",
        `世界数据在 ${WORLD}。规则按主题如下：`, "",
        `详细工具语法、冷门说明和玩法在 \`${HELP_FILE}\`——**用到时再用 read 打开**，工具参数看你的工具列表，不用全背。`, "",
        `第一次见面（identity/引导.md 还不存在）先 read \`${HELP_FILE}\` 的 first-meeting 一节，按里面走。`, "",
      ]
      for (const file of listModuleFiles(MODULES_DIR)) {
        const name = file.replace(/\.md$/, "")
        let body = readFileSync(join(MODULES_DIR, file), "utf8").trim()
        if (name === "gal") body = body.replace(/\bquestion\b/g, "gal_choice")
        parts.push("---", "", `## ${name}`, "", body, "")
      }
      text = parts.join("\n")
    } catch { /* ignore */ }
  }
  text = fillPaths(text)
  if (text && !text.includes(WORLD_MARK)) text = `${WORLD_MARK}\n${text}`
  promptCache = text
  return text
}

// ———————— 联网搜索（TinyFish keyless，免费；opencode websearch 同源） ————————
const TINYFISH_ENDPOINT = "https://agent.tinyfish.ai/mcp"
interface SearchHit { title: string; url: string; snippet?: string }

async function webSearch(query: string, limit: number): Promise<SearchHit[]> {
  const key = process.env.TINYFISH_API_KEY || ""
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream",
    "User-Agent": "life-world/pi",
  }
  if (key) headers["X-API-Key"] = key
  else headers["X-TinyFish-Access-Mode"] = "keyless"
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: { query } } })
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 25_000)
  try {
    const res = await fetch(TINYFISH_ENDPOINT, { method: "POST", headers, body, signal: ctrl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const raw = await res.text()
    const payloads = [raw.trim()]
    for (const line of raw.split("\n")) if (line.startsWith("data: ")) payloads.push(line.slice(6))
    for (const payload of payloads) {
      if (!payload.startsWith("{")) continue
      let obj: any
      try { obj = JSON.parse(payload) } catch { continue }
      const text = obj?.result?.content?.find((c: any) => c?.type === "text")?.text
      if (!text) continue
      let data: any
      try { data = JSON.parse(text) } catch { continue }
      const list = Array.isArray(data?.results) ? data.results : []
      return list.slice(0, limit).map((r: any) => ({
        title: String(r.title || ""),
        url: String(r.url || ""),
        snippet: r.snippet ? String(r.snippet) : undefined,
      }))
    }
    return []
  } finally {
    clearTimeout(timer)
  }
}

// ———————— 本地小模型：上下文折叠 ————————
/** 保留最近 keepTurns 轮，返回需要处理的截止下标（0 = 不需要动） */
function turnCutoff(messages: any[], keepTurns: number): number {
  const userIdx: number[] = []
  messages.forEach((m, i) => { if (m?.role === "user") userIdx.push(i) })
  if (keepTurns === 0) return messages.length
  if (userIdx.length <= keepTurns) return 0
  return userIdx[userIdx.length - keepTurns - 1]
}

/** 折叠较早轮次的工具结果，只留开头一小段 */
function foldToolResults(messages: any[], keepTurns: number, keepChars: number): boolean {
  if (keepTurns < 0) return false
  const cutoff = turnCutoff(messages, keepTurns)
  if (!cutoff) return false
  let changed = false
  const shrink = (holder: any): void => {
    if (!holder || typeof holder !== "object") return
    if (typeof holder.text === "string" && holder.text.length > keepChars && !holder.text.startsWith("[已折叠")) {
      holder.text = `[已折叠 工具结果 ${Math.round(holder.text.length / 1024)}KB] ` + holder.text.slice(0, keepChars).replace(/\s+/g, " ") + " …"
      changed = true
    }
  }
  for (let i = 0; i < cutoff; i++) {
    const msg = messages[i]
    if (msg?.role !== "toolResult") continue
    if (Array.isArray(msg.content)) msg.content.forEach(shrink)
    else shrink(msg)
  }
  return changed
}

/** 折叠较早轮次的推理（思考过程每轮重发太贵） */
function foldThinking(messages: any[], keepTurns: number): boolean {
  if (keepTurns < 0) return false
  const cutoff = turnCutoff(messages, keepTurns)
  if (!cutoff) return false
  let changed = false
  for (let i = 0; i < cutoff; i++) {
    const parts = messages[i]?.content
    if (!Array.isArray(parts)) continue
    for (const part of parts) {
      if (part?.type !== "thinking" || !String(part.text ?? "")) continue
      part.text = ""
      if (typeof part.signature === "string") part.signature = ""
      if (part.native && typeof part.native === "object") part.native = {}
      changed = true
    }
  }
  return changed
}

/** 统计一次请求的构成（对话 / 工具 / 推理），调试用 */
function statsRequest(messages: any[]): void {
  let dialogue = 0, tools = 0, reasoning = 0, other = 0
  for (const m of messages) {
    const parts = Array.isArray(m?.content) ? m.content : []
    if (m?.role === "user") {
      dialogue += parts.filter((p: any) => p?.type === "text").map((p: any) => String(p.text || "")).length
      continue
    }
    if (m?.role === "toolResult") {
      for (const p of parts) tools += String(p?.text ?? JSON.stringify(p ?? {})).length
      continue
    }
    for (const p of parts) {
      if (p?.type === "text") dialogue += String(p.text || "").length
      else if (p?.type === "thinking") reasoning += String(p.text || "").length
      else if (p?.type === "toolCall" || p?.type === "image") tools += JSON.stringify(p).length
      else other += JSON.stringify(p).length
    }
  }
  const total = dialogue + tools + reasoning + other
  if (!total) return
  const kb = (n: number) => Math.round(n / 1024) + "KB"
  const pct = (n: number) => ((n / total) * 100).toFixed(1) + "%"
  log(`ctx stats · 总 ${kb(total)} | 对话 ${kb(dialogue)} ${pct(dialogue)} | 工具 ${kb(tools)} ${pct(tools)} | 推理 ${kb(reasoning)} ${pct(reasoning)} | 其他 ${kb(other)}`)
}

// ———————— 本地 / 在线模型热切换 ————————
let lastSwitch = { at: 0, from: "", to: "" }
let failingOver = false
let toolFailures = 0
/** 工具失败建议的冷却：同一坏循环里别每 5 次就塞一条相同提示 */
let lastToolFailureHintAt = 0
const modelHealthCache = new Map<string, { at: number; up: boolean }>()
const healthAuthLogged = new Set<string>()

interface DrawerState { active: boolean; cutoff: number; hidden: number; stashed?: boolean }
/** 抽屉按会话隔离：一个进程合抽屉不影响另一个云端会话 */
function sessionKey(ctx: any): string {
  const id = ctx?.sessionManager?.getSessionId?.()
  return String(id || `proc-${process.pid}`).replace(/[^A-Za-z0-9_.-]/g, "_")
}
function drawerFile(key: string): string { return join(DRAWER_SESSIONS, `${key}.json`) }
function readDrawer(key: string): DrawerState {
  const file = drawerFile(key)
  if (!existsSync(file)) return { active: false, cutoff: 0, hidden: 0 }
  try { return JSON.parse(readFileSync(file, "utf8")) as DrawerState }
  catch {
    // 读不出来就按“开着”处理，宁可多挡也不漏
    log(`drawer state unreadable, fail-closed · ${key}`)
    return { active: true, cutoff: Date.now(), hidden: 0, stashed: true }
  }
}
/** 抽屉的实体：被挡下的原文按天存在机密抽屉目录里（云端看不到） */
function drawerLogPath(): string { return join(DRAWER_DIR, `${dayOf()}.jsonl`) }
/** 机密抽屉总开关：关掉之后云端不拦、也不隐藏前文（用户自己的机器，想随便看就随便看） */
function drawerEnabled(): boolean { return config().privacy.drawer !== false }
/** 私密资料提示（不预加载内容，本地需要自己看） */
const PRIVATE_HINT_MARK = "## 私密资料"
function writeDrawer(key: string, state: DrawerState): boolean {
  try {
    mkdirSync(DRAWER_SESSIONS, { recursive: true, mode: 0o700 })
    atomicWrite(drawerFile(key), JSON.stringify(state, null, 2))
    return true
  } catch (e) {
    log(`writeDrawer failed ${String(e)}`)
    return false
  }
}
/** 切到云端：把此刻之前的对话收进抽屉（只对云端屏蔽，不改原会话） */
function openDrawer(ctx: any): boolean {
  if (!drawerEnabled()) return true
  // 没配本地模型就谈不上“私密”，抽屉不启用
  if (!config().models.local) return true
  const key = sessionKey(ctx)
  const d = readDrawer(key)
  const now = Date.now()
  const state: DrawerState = d.active
    ? { ...d, active: true, cutoff: Math.min(d.cutoff || now, now) }
    : { active: true, cutoff: now, hidden: 0, stashed: false }
  const okWrite = writeDrawer(key, state)
  log(`privacy drawer opened · ${key}`)
  return okWrite
}
/** 切回本地：抽屉合上，原对话重新可见 */
function closeDrawer(ctx: any): void {
  const key = sessionKey(ctx)
  const d = readDrawer(key)
  if (!d.active) return
  writeDrawer(key, { ...d, active: false })
  log(`privacy drawer closed · ${key}`)
}

/** 过滤后清掉配不上对的工具调用 / 结果，避免云端报 “tool 必须跟在 tool_calls 后面” */
function sanitizeToolPairs(messages: any[]): any[] {
  const callIds = new Set<string>()
  for (const m of messages) {
    if (m?.role !== "assistant" || !Array.isArray(m.content)) continue
    for (const p of m.content) if (p?.type === "toolCall" && p.id) callIds.add(String(p.id))
  }
  const kept: any[] = []
  const resultIds = new Set<string>()
  for (const m of messages) {
    if (m?.role === "toolResult") {
      const id = String(m.toolCallId || "")
      if (!callIds.has(id)) continue
      resultIds.add(id)
    }
    kept.push(m)
  }
  for (const m of kept) {
    if (m?.role !== "assistant" || !Array.isArray(m.content)) continue
    const parts = m.content.filter((p: any) => p?.type !== "toolCall" || resultIds.has(String(p.id)))
    if (parts.length !== m.content.length) m.content = parts
  }
  return kept.filter((m: any) => m?.role !== "assistant" || (Array.isArray(m.content) && m.content.length > 0))
}

function parseModelRef(ref: string): { provider: string; id: string } | null {
  const i = String(ref || "").indexOf("/")
  if (i <= 0 || i >= String(ref).length - 1) return null
  return { provider: String(ref).slice(0, i), id: String(ref).slice(i + 1) }
}

function modelIdOf(ctx: any): string {
  const m = ctx?.model
  if (!m) return ""
  return `${m.provider}/${m.id}`
}

function providerKey(provider: string): string {
  try {
    const auth = readJson<Record<string, { key?: string }>>(AUTH_FILE, {})
    return String(auth?.[provider]?.key || "")
  } catch { return "" }
}

async function probeUrl(url: string, headers: Record<string, string>, timeoutMs: number): Promise<boolean> {
  if (!url) return true
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal })
    return res.ok
  } catch { return false } finally { clearTimeout(timer) }
}

/** 取 provider 的请求鉴权：优先用 pi 解析出的 auth，再回退 auth.json / models.json */
async function healthAuth(provider: string, ctx?: any, model?: any): Promise<{ headers: Record<string, string>; baseUrl: string }> {
  const headers: Record<string, string> = {}
  let baseUrl = ""
  try {
    const auth: any = await (ctx || lastCtx)?.modelRegistry?.getProviderAuth?.(provider)
    const a = auth?.auth || auth
    if (a && typeof a === "object") {
      if (a.headers && typeof a.headers === "object") Object.assign(headers, a.headers)
      const key = String(a.apiKey || a.key || "")
      if (key && !headers.Authorization && !headers.authorization) headers.Authorization = `Bearer ${key}`
      if (a.baseUrl) baseUrl = String(a.baseUrl)
    }
  } catch { /* ignore */ }
  if (!Object.keys(headers).length) {
    let key = providerKey(provider) || String(model?.apiKey || "")
    // 自建 provider 常把 apiKey 写在 models.json 的 provider 上
    if (!key) {
      try { key = String(readJson<any>(MODELS_FILE, {})?.providers?.[provider]?.apiKey || "") } catch { /* ignore */ }
    }
    if (key) headers.Authorization = `Bearer ${key}`
  }
  if (!Object.keys(headers).length && !healthAuthLogged.has(provider)) {
    healthAuthLogged.add(provider)
    log(`health auth empty · ${provider}`)
  }
  return { headers, baseUrl }
}

/**
 * 健康检查候选：优先当前模型 provider 的 baseUrl + /models（换模型自动跟着换），
 * 探不到再退回 life-world.json 的显式 health URL（给没有 /models 的服务兜底）。
 * 这样旧的 localHealthUrl 不会把新换的本地模型判死。
 */
async function healthTargets(id: string, ctx?: any): Promise<Array<{ url: string; headers: Record<string, string> }>> {
  const ref = parseModelRef(id)
  if (!ref) return []
  const o = config().models
  const explicit = id === o.local ? o.localHealthUrl : id === o.cloud ? o.cloudHealthUrl : ""
  let model: any = null
  try { model = (ctx || lastCtx)?.modelRegistry?.find?.(ref.provider, ref.id) } catch { /* stale ctx */ }
  const auth = await healthAuth(ref.provider, ctx, model)
  const base = String(auth.baseUrl || model?.baseUrl || "").replace(/\/+$/, "")
  const out: Array<{ url: string; headers: Record<string, string> }> = []
  if (base) out.push({ url: `${base}/models`, headers: auth.headers })
  // 显式 health 只在同源（同一 host:port 的自定义 /health）或没有 baseUrl 时兜底；
  // 换模型换端口后旧 health URL 不再把新模型判活
  let sameOrigin = false
  if (base && explicit) {
    try { sameOrigin = new URL(explicit).origin === new URL(base).origin } catch { /* ignore */ }
  }
  if (explicit && (!base || sameOrigin) && !out.some((x) => x.url === explicit)) out.push({ url: explicit, headers: auth.headers })
  return out
}

/** 模型是否可用（15 秒内复用结果，避免每轮都探） */
async function modelUp(id: string, ctx?: any, force = false): Promise<boolean> {
  const o = config().models
  const cached = modelHealthCache.get(id)
  if (!force && cached && Date.now() - cached.at < 15_000) return cached.up
  const hs = await healthTargets(id, ctx)
  // 不知道探哪里就别判死，避免误触发自动切换
  let up = hs.length === 0
  for (const h of hs) {
    if (await probeUrl(h.url, h.headers, o.probeTimeoutMs)) { up = true; break }
  }
  if (!up && hs.length) log(`model health down · ${id} · ${hs.map((h) => h.url).join(" | ")}`)
  modelHealthCache.set(id, { at: Date.now(), up })
  return up
}

async function switchTo(ctx: any, target: string, reason: string): Promise<string> {
  // 本地保护模式：只能用在线，本地一律拒绝（闹钟标签不动，执行时才改道）
  if (localLockOn()) {
    const lk = config().models
    if (lk.local && target === lk.local) return "本地保护模式开着：只能用在线模型；要切回本地先 local_protect({ enabled: false })"
  }
  // 群聊强制云端：任何路径都不许把群会话切到别的模型
  if (CHANNEL === "group") {
    const g = config().models
    if (!g.cloud || target !== g.cloud) return "群聊强制云端，不切换"
  }
  const ref = parseModelRef(target)
  if (!ref) return `模型写法不对：${target}（要 provider/model）`
  const model = ctx?.modelRegistry?.find?.(ref.provider, ref.id)
  if (!model) return `pi 里找不到这个模型：${target}`
  const from = modelIdOf(ctx)
  const o = config().models
  const goingCloud = !!o.local && target !== o.local
  const goingLocal = !!o.local && target === o.local
  // 隐私：先去云端先把抽屉打开；开不了就不切（fail-closed）
  let openedNow = false
  if (goingCloud) {
    const key = sessionKey(ctx)
    openedNow = drawerEnabled() && !readDrawer(key).active
    if (drawerEnabled() && !openDrawer(ctx)) return `切不过去：机密抽屉打不开（${DRAWER_DIR}）`
  }
  // pi 切模型会先按 settings 默认重置档位并同步发 thinking_level_select；
  // 这个中间值不是用户选择，抑制落库，等下面 applyThinkingFor 恢复目标档位
  suppressThinkingPersist = true
  let success = false
  try { success = await (piRef as any)?.setModel?.(model) }
  finally { suppressThinkingPersist = false }
  if (!success) {
    if (goingCloud && openedNow) closeDrawer(ctx)
    return `切不过去：${target} 没有可用凭据`
  }
  lastSwitch = { at: Date.now(), from, to: target }
  modelHealthCache.delete(target)
  toolFailures = 0
  lastToolFailureHintAt = 0
  applyThinkingFor(ctx)
  if (goingLocal && drawerEnabled()) closeDrawer(ctx)
  log(`model switch ${from} → ${target}${reason ? ` · ${reason}` : ""}`)
  return `已切到 ${target}${reason ? `（${reason}）` : ""}`
}

/**
 * 脚本级兜底：当前模型探活失败就切到另一个。
 * 不依赖模型自己判断，避免模型挂掉之后没人接手。
 */
async function ensureModelAlive(ctx: any): Promise<void> {
  if (CHANNEL === "group") return
  const o = config().models
  if (!o.local || !o.cloud) return
  const cur = modelIdOf(ctx)
  if (!cur || (cur !== o.local && cur !== o.cloud)) return
  // 本地保护：不管 autoFailover 开没开，锁着就必须待在在线；
  // 在线挂了也不往本地掉（宁可等它恢复），否则等于自己断电
  if (localLockOn()) {
    if (cur === o.local) {
      const r = await switchTo(ctx, o.cloud, "本地保护模式")
      log(`local-protect · ${r}`)
    }
    return
  }
  if (!autoFailoverRoleOn()) return
  if (failingOver) return
  if (Date.now() - lastSwitch.at < o.cooldownMs) return
  failingOver = true
  try {
    if (await modelUp(cur, ctx)) return
    // 一次探活失败可能只是抽风：隔 1 秒强制再探一次（绕开 15 秒缓存），
    // 连续两次都不通才认为真的挂了
    log(`model health retry · ${cur}`)
    await new Promise((r) => setTimeout(r, 1000))
    if (await modelUp(cur, ctx, true)) return
    const alt = cur === o.local ? o.cloud : o.local
    if (!(await modelUp(alt, ctx))) {
      log(`failover skipped · both down (${cur}, ${alt})`)
      return
    }
    const result = await switchTo(ctx, alt, `${cur} 重试后仍不可用，自动切换`)
    log(`failover · ${result}`)
  } catch (e) {
    log(`failover failed · ${String(e)}`)
  } finally {
    failingOver = false
  }
}

/** 出错兜底：同一模型连续两次报错就切另一个（不等健康检查） */
async function failoverToOther(ctx: any, reason: string, opts: { onlyToCloud?: boolean } = {}): Promise<boolean> {
  if (CHANNEL === "group") return false
  const o = config().models
  if (!o.local || !o.cloud) return false
  // 总开关关掉（或本地锁定开着、或这个会话不在名单里）就完全不自动切，模型无响应也一样：
  // 宁可报错，也别把本地长任务踢回在线，更别把正在写代码的 TUI 拽走
  if (!autoFailoverRoleOn()) {
    log(`failover off · skip (${reason}, role=${ROLE})`)
    return false
  }
  const cur = modelIdOf(ctx)
  if (opts.onlyToCloud && cur !== o.local) return false
  const alt = cur === o.local ? o.cloud : cur === o.cloud ? o.local : ""
  if (!alt) return false
  const result = await switchTo(ctx, alt, reason)
  log(`failover · ${result}`)
  return result.startsWith("已切到")
}

/** 所有活跃会话（读 status 目录，过滤僵尸/过期/非会话） */
function activeSessionSummaries(): Array<{ roleKey: string; model: string; updated: string; pid: number }> {
  const out: Array<{ roleKey: string; model: string; updated: string; pid: number }> = []
  try {
    if (!existsSync(STATUS_DIR)) return out
    for (const f of readdirSync(STATUS_DIR)) {
      if (!f.endsWith(".json")) continue
      const s = readJson<any>(join(STATUS_DIR, f), null)
      if (!s || !s.roleKey || !s.model) continue
      try { process.kill(Number(s.pid), 0) } catch { continue }
      if (Date.now() - Date.parse(s.updated || 0) >= 90_000) continue
      out.push({ roleKey: String(s.roleKey), model: String(s.model), updated: String(s.updated || ""), pid: Number(s.pid) })
    }
  } catch { /* ignore */ }
  return out.sort((a, b) => a.roleKey.localeCompare(b.roleKey))
}

function modelKind(id: string): "local" | "cloud" | "other" {
  const o = config().models
  if (!id) return "other"
  if (o.local && id === o.local) return "local"
  if (o.cloud && id === o.cloud) return "cloud"
  return "other"
}

// ———————— 思考档位（只有本地模型归 AI 管；范围同 autoFailoverRoles） ————————
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const
function normalizeThinkingLevel(v: unknown): string {
  const s = String(v || "").trim().toLowerCase()
  return (THINKING_LEVELS as readonly string[]).includes(s) ? s : ""
}
function thinkingLabel(level: string): string {
  return ({ off: "关", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最高" } as Record<string, string>)[level] || level
}
function thinkingRoleKey(): string {
  return ROLE === "cli" ? `cli-${process.pid}` : ROLE
}
function localThinkingFor(roleKey: string): string {
  const t = config().models.thinking
  return normalizeThinkingLevel(t.byRole[roleKey]) || normalizeThinkingLevel(t.defaultLocal) || "off"
}
function onlineDefaultThinking(): string {
  try {
    const v = normalizeThinkingLevel((piRef as any)?.getSettings?.()?.defaultThinkingLevel)
    if (v) return v
  } catch { /* ignore */ }
  // pi 自己的 DEFAULT_THINKING_LEVEL；绝不能把本地 off 原样带到在线
  return "medium"
}
function cloudThinkingFor(roleKey: string): string {
  // 在线档位不归 AI 管：有用户保存的值就恢复，没有就用 pi 的默认
  return normalizeThinkingLevel(config().models.thinking.cloudByRole[roleKey]) || onlineDefaultThinking()
}
/** 思考持久化抑制：切模型时 pi 会先重置档位，别把这个中间值当成用户选择写盘 */
let suppressThinkingPersist = false
let pendingThinking: { role: string; kind: "local" | "cloud"; level: string } | null = null
let pendingThinkingTimer: any = null
function getThinkingLevelSafe(): string {
  try { return String((piRef as any)?.getThinkingLevel?.() ?? lastCtx?.thinkingLevel ?? "") }
  catch { return "" }
}
function setThinkingLevelSafe(level: string): string | null {
  const p: any = piRef
  if (!p?.setThinkingLevel) return null
  const prev = suppressThinkingPersist
  suppressThinkingPersist = true
  try { p.setThinkingLevel(level) } catch { return null }
  finally { suppressThinkingPersist = prev }
  return getThinkingLevelSafe() || level
}
function cancelPendingThinkingPersist(): void {
  if (pendingThinkingTimer) { clearTimeout(pendingThinkingTimer); pendingThinkingTimer = null }
  pendingThinking = null
}
/** 把某个会话在本地/在线下的档位写进配置，供换会话/换模型恢复 */
function saveThinkingSlot(roleKey: string, kind: "local" | "cloud", level: string): void {
  const lv = normalizeThinkingLevel(level)
  if (!lv) return
  // 和 world.json 共用一把跨进程锁，避免 qq/home 同时回执时互相覆盖
  withWorldLock(() => {
    let raw: any = {}
    if (existsSync(CONFIG_FILE)) {
      try { raw = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) }
      catch { return false }
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false
    raw.models = raw.models && typeof raw.models === "object" && !Array.isArray(raw.models) ? raw.models : {}
    raw.models.thinking = raw.models.thinking && typeof raw.models.thinking === "object" && !Array.isArray(raw.models.thinking) ? raw.models.thinking : {}
    const t = raw.models.thinking
    if (kind === "local") {
      t.byRole = t.byRole && typeof t.byRole === "object" && !Array.isArray(t.byRole) ? t.byRole : {}
      t.byRole[roleKey] = lv
    } else {
      t.cloudByRole = t.cloudByRole && typeof t.cloudByRole === "object" && !Array.isArray(t.cloudByRole) ? t.cloudByRole : {}
      t.cloudByRole[roleKey] = lv
    }
    try { atomicWrite(CONFIG_FILE, JSON.stringify(raw, null, 2)) } catch { /* ignore */ }
    return true
  })
}
/** 当前模型是本地/在线时，套用该会话保存的档位 */
function applyThinkingFor(ctx: any): void {
  if (!roleManaged()) return
  let id = ""
  try { id = modelIdOf(ctx) } catch { return }
  const o = config().models
  let kind = modelKind(id)
  // 纯在线部署（没配 local）时 modelKind 认不出 cloud，这里补上
  if (kind === "other" && !o.local && o.cloud && id === o.cloud) kind = "cloud"
  if (kind !== "local" && kind !== "cloud") return
  const key = thinkingRoleKey()
  const level = kind === "local" ? localThinkingFor(key) : cloudThinkingFor(key)
  setThinkingLevelSafe(level)
}
function currentThinkingLine(): string {
  if (!roleManaged()) return ""
  let id = ""
  try { id = lastCtx ? modelIdOf(lastCtx) : "" } catch { /* stale ctx */ }
  if (!id || id !== config().models.local) return ""
  const level = getThinkingLevelSafe()
  return level ? `思考：${thinkingLabel(level)}（本地）` : ""
}

/** 当前实际模型落在哪一档：wakeSuffix 用它判断能不能喂其他窗口原文 */
function currentModelPref(): "local" | "cloud" | undefined {
  const o = config().models
  if (!o.local) return undefined
  const cur = lastCtx ? modelIdOf(lastCtx) : ""
  if (!cur) return undefined
  return cur === o.local ? "local" : "cloud"
}

/** 本地保护模式：开着的时候只能用在线模型；闹钟上的 local 标签不动，执行时改走在线 */
interface LocalLockState { enabled: boolean; at?: string; by?: string; reason?: string; broken?: boolean }
function readLocalLock(): LocalLockState {
  // 文件存在但读不出来时按「开着」处理：宁可锁死也不要在游戏/渲染时被切回本地
  if (!existsSync(LOCAL_LOCK_FILE)) return { enabled: false }
  try {
    const v = JSON.parse(readFileSync(LOCAL_LOCK_FILE, "utf8")) as LocalLockState
    if (!v || typeof v !== "object" || Array.isArray(v)) return { enabled: true, broken: true }
    return {
      enabled: typeof v.enabled === "boolean" ? v.enabled : true,
      at: typeof v.at === "string" ? v.at : undefined,
      by: typeof v.by === "string" ? v.by : undefined,
      reason: typeof v.reason === "string" ? v.reason : undefined,
    }
  } catch { return { enabled: true, broken: true } }
}
/** 本会话是否受「自动模型策略」管辖（名单见 models.autoFailoverRoles，默认 qq/home） */
function roleManaged(): boolean { return ROLE !== "group" && autoFailoverRoles().includes(ROLE) }
/** 本地保护的整机开关（文件里存的），是否生效还要看本会话在不在名单里 */
function localLockRaw(): boolean { return readLocalLock().enabled }
function localLockOn(): boolean { return localLockRaw() && roleManaged() }
function writeLocalLock(enabled: boolean, reason = "", by = ROLE): void {
  atomicWrite(LOCAL_LOCK_FILE, JSON.stringify({
    enabled,
    at: new Date().toISOString(),
    by,
    reason: String(reason || "").slice(0, 200),
  }, null, 2))
}

/** 本地锁定：和本地保护同构的临时锁，开着时不会自动切走（工具失败/模型无响应/探活都不切） */
interface LocalPinState { enabled: boolean; at?: string; by?: string; reason?: string; broken?: boolean }
function readLocalPin(): LocalPinState {
  // 和本地保护反过来：文件坏了按「锁定」处理，宁可留在本地也别被悄悄切走
  if (!existsSync(LOCAL_PIN_FILE)) return { enabled: false }
  try {
    const v = JSON.parse(readFileSync(LOCAL_PIN_FILE, "utf8")) as LocalPinState
    if (!v || typeof v !== "object" || Array.isArray(v)) return { enabled: true, broken: true }
    return {
      enabled: typeof v.enabled === "boolean" ? v.enabled : true,
      at: typeof v.at === "string" ? v.at : undefined,
      by: typeof v.by === "string" ? v.by : undefined,
      reason: typeof v.reason === "string" ? v.reason : undefined,
    }
  } catch { return { enabled: true, broken: true } }
}
/** 本地锁定的整机开关；同样只对名单里的会话生效 */
function localPinRaw(): boolean { return readLocalPin().enabled }
function localPinOn(): boolean { return localPinRaw() && roleManaged() }
function writeLocalPin(enabled: boolean, reason = "", by = ROLE): void {
  atomicWrite(LOCAL_PIN_FILE, JSON.stringify({
    enabled,
    at: new Date().toISOString(),
    by,
    reason: String(reason || "").slice(0, 200),
  }, null, 2))
}
/** 自动兜底总判定：本地锁定优先，其次看 life-world.json 的基线开关（注意：localPinOn 已按会话收窄，结果随调用会话变化） */
function autoFailoverOn(): boolean {
  if (localPinOn()) return false
  return config().models.autoFailover !== false
}

/**
 * 会话级判定：总开关开着，且当前会话（ROLE）在 autoFailoverRoles 名单里。
 * 名单外的会话（默认 cli / api）只认手动切换——写代码时工具报错是常态，
 * 连着几次就换模型会把原版 TUI 搅得没法用。
 * 群聊（group）在下面两条兜底里另有硬拦；子代理进程不加载本扩展，压根到不了这里。
 */
let warnedBadRoles = false
function autoFailoverRoles(): string[] {
  const v = config().models.autoFailoverRoles
  if (!Array.isArray(v)) {
    // 缺失或手写成字符串/对象：按默认名单走，并提醒一次（看板和扩展保持同一套语义）
    if (v !== undefined && !warnedBadRoles) {
      warnedBadRoles = true
      log(`autoFailoverRoles 不是数组（${typeof v}），按默认 ["qq","home"] 处理 · 请检查 life-world.json`)
    }
    return ["qq", "home"]
  }
  return v.map((x) => String(x).trim()).filter(Boolean)
}

function autoFailoverRoleOn(): boolean {
  if (!autoFailoverOn()) return false
  return autoFailoverRoles().includes(ROLE)
}

let lastModeText = ""
/** 实时记录全局模型状态：只记录，不强制、不还原 */
function writeModelMode(): void {
  try {
    const list = activeSessionSummaries()
    const kinds = list.map((s) => modelKind(s.model))
    const mode = !list.length ? "none" : kinds.every((k) => k === "local") ? "local" : kinds.every((k) => k === "cloud") ? "cloud" : "mixed"
    const doc = {
      mode,
      updated: new Date().toISOString(),
      sessions: Object.fromEntries(list.map((s) => [s.roleKey, { model: s.model, kind: modelKind(s.model), updated: s.updated }])),
    }
    const text = JSON.stringify(doc, null, 2)
    if (text === lastModeText) return
    lastModeText = text
    atomicWrite(MODEL_MODE_FILE, text)
  } catch { /* ignore */ }
}

interface SkillInfo { name: string; description: string; tags: string[]; source: "own" | "downloaded"; dir: string; file: string; enabled: boolean; run: string }
function mdCell(v: string): string { return String(v || "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim() }
function readSkillMeta(file: string): { fm: Record<string, string>; text: string } {
  let text = ""
  try { text = readFileSync(file, "utf8") } catch { /* ignore */ }
  const fm: Record<string, string> = {}
  const m = text.match(/^---\s*\n([\s\S]*?)\n---/)
  if (m) {
    for (const line of m[1].split("\n")) {
      const i = line.indexOf(":")
      if (i <= 0) continue
      const k = line.slice(0, i).trim().toLowerCase()
      const v = line.slice(i + 1).trim().replace(/^["']|["']$/g, "")
      if (k) fm[k] = v
    }
  }
  return { fm, text }
}
function scanSkills(): SkillInfo[] {
  const out: SkillInfo[] = []
  for (const source of ["own", "downloaded"] as const) {
    const base = join(SKILLS_DIR, source)
    if (!existsSync(base)) continue
    let dirs: string[] = []
    try { dirs = readdirSync(base, { withFileTypes: true }).filter((d: any) => d.isDirectory()).map((d: any) => String(d.name)) } catch { continue }
    for (const dirName of dirs.sort()) {
      const dir = join(base, dirName)
      const file = join(dir, "SKILL.md")
      if (!existsSync(file)) continue
      const { fm } = readSkillMeta(file)
      out.push({
        name: fm.name || dirName,
        description: fm.description || "",
        tags: String(fm.tags || "").split(/[,，]/).map((x) => x.trim()).filter(Boolean),
        source, dir, file,
        enabled: !existsSync(join(dir, ".disabled")),
        run: fm.run || "",
      })
    }
  }
  return out
}
function skillIndexMarkdown(list: SkillInfo[] = scanSkills()): string {
  const lines = ["# 技能索引", "", "> 自制在 `own/`，下载在 `downloaded/`。下载的技能先读正文，再决定要不要用。", ""]
  if (!list.length) { lines.push("（还没有技能）"); return lines.join("\n") + "\n" }
  lines.push("| 技能 | 说明 | 标签 | 来源 | 状态 | 路径 |", "|---|---|---|---|---|---|")
  for (const s of list) {
    const dirName = s.dir.split(/[\\/]/).pop() || ""
    lines.push(`| ${mdCell(s.name)} | ${mdCell(s.description).slice(0, 120)} | ${mdCell(s.tags.join("、"))} | ${s.source === "own" ? "自制" : "下载"} | ${s.enabled ? "启用" : "停用"} | ${s.source}/${mdCell(dirName)}/SKILL.md |`)
  }
  return lines.join("\n") + "\n"
}
function writeSkillIndex(): SkillInfo[] {
  const list = scanSkills()
  try { atomicWrite(SKILL_INDEX, skillIndexMarkdown(list)) } catch { /* ignore */ }
  return list
}
function findSkill(name: string): SkillInfo | null {
  const key = String(name || "").trim()
  if (!key || /[\\/]/.test(key)) return null
  return scanSkills().find((s) => s.name === key || s.dir.split(/[\\/]/).pop() === key) || null
}

/** 技能子进程：pi 退出时把还活着的进程组一起带走（detached 后不在原进程组） */
const liveSkillChildren = new Set<number>()
let skillExitHook = false
function ensureSkillExitHook(): void {
  if (skillExitHook) return
  skillExitHook = true
  process.on("exit", () => {
    for (const pid of liveSkillChildren) {
      try { process.kill(-pid, "SIGKILL") } catch { /* ignore */ }
    }
  })
}

/** 跑技能脚本：只允许技能目录内的文件；按扩展名选解释器，超时强杀，输出截断 */
function runSkill(skill: SkillInfo, script: string, args: string[], timeoutSec: number): Promise<{ code: number | null; out: string; err: string; cmd: string }> {
  return new Promise((resolvePromise) => {
    let realSkill = ""
    try { realSkill = realpathSync(skill.dir) } catch {
      resolvePromise({ code: -1, out: "", err: `技能目录不存在：${skill.dir}`, cmd: "" }); return
    }
    let cmd = ""
    let cmdArgs: string[] = []
    let label = ""
    if (script) {
      let target = ""
      try { target = realpathSync(resolve(realSkill, script)) } catch {
        resolvePromise({ code: -1, out: "", err: `找不到脚本：${script}`, cmd: script }); return
      }
      if (!(target === realSkill || target.startsWith(realSkill + sep))) {
        resolvePromise({ code: -1, out: "", err: "脚本必须在技能目录内。", cmd: script }); return
      }
      label = target
      const ext = extname(target).toLowerCase()
      if ([".mjs", ".js", ".cjs"].includes(ext)) { cmd = process.execPath; cmdArgs = [target] }
      else if (ext === ".sh") { cmd = "bash"; cmdArgs = [target] }
      else if (ext === ".py") {
        const venvPy = join(ROOT, "venv", "bin", "python")
        cmd = process.env.LIFE_WORLD_PYTHON || (existsSync(venvPy) ? venvPy : "python3")
        cmdArgs = [target]
      }
      else { cmd = target; cmdArgs = [] }
      cmdArgs = [...cmdArgs, ...args]
    } else if (skill.run) {
      // SKILL.md 的 run: 当一条 shell 命令跑，调用方传的 args 追加在后面
      const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
      cmd = "bash"
      cmdArgs = ["-lc", [skill.run, ...args.map(quote)].filter(Boolean).join(" ")]
      label = cmdArgs[1]
    } else {
      resolvePromise({ code: -1, out: "", err: "没有指定脚本，SKILL.md 也没写 run:。", cmd: "" }); return
    }
    const LIMIT = 20_000
    const finish = (s: string, truncated: boolean) => truncated ? `${s}\n…（输出超 ${LIMIT} 字，已截断）` : s
    const child = spawn(cmd, cmdArgs, {
      cwd: realSkill,
      env: { ...process.env, LIFE_WORLD_ROOT: ROOT, LIFE_WORLD_SKILL: skill.name, LIFE_WORLD_SKILL_DIR: realSkill },
      stdio: ["ignore", "pipe", "pipe"],
      // 独立进程组：超时能把 bash 拉起的孙进程一起杀掉
      detached: true,
    })
    ensureSkillExitHook()
    if (child.pid) liveSkillChildren.add(child.pid)
    let out = ""
    let err = ""
    let outTrunc = false
    let errTrunc = false
    // 运行期就截断，别等进程结束才处理，防止脚本狂写把主进程撑爆
    const collect = (cur: string, s: string, mark: () => void): string => {
      if (cur.length >= LIMIT) { mark(); return cur }
      if (cur.length + s.length > LIMIT) mark()
      return cur + s.slice(0, LIMIT - cur.length)
    }
    child.stdout.on("data", (d) => { out = collect(out, String(d), () => { outTrunc = true }) })
    child.stderr.on("data", (d) => { err = collect(err, String(d), () => { errTrunc = true }) })
    let killed = false
    let settled = false
    let timer: any = null
    let killTimer: any = null
    const done = (code: number | null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      if (child.pid) liveSkillChildren.delete(child.pid)
      resolvePromise({ code, out: finish(out, outTrunc), err: finish(err, errTrunc), cmd: label })
    }
    timer = setTimeout(() => {
      killed = true
      try { if (child.pid) process.kill(-child.pid, "SIGKILL") } catch { try { child.kill("SIGKILL") } catch { /* ignore */ } }
      // 孙进程可能还攥着管道，close 迟迟不来；兜底自己收尾
      killTimer = setTimeout(() => done(-2), 2000)
    }, timeoutSec * 1000)
    child.on("error", (e) => { err = collect(err, String(e), () => { errTrunc = true }); done(-1) })
    child.on("close", (code) => done(killed ? -2 : code))
  })
}

// ———————— 辅助感知（多模态） ————————
type MediaKind = "image" | "video" | "audio"
/** Base64 上限 10MB；原始文件留 7MB 余量 */
const MEDIA_INLINE_BYTES = 7_000_000

function isHttpUrl(s: string): boolean { return /^https?:\/\//i.test(String(s || "")) }

function mediaKindOf(name: string, explicit?: string): MediaKind | "" {
  const k = String(explicit || "").toLowerCase()
  if (k === "image" || k === "video" || k === "audio") return k
  const ext = (String(name).match(/\.([A-Za-z0-9]{1,8})(?:\?|$)/)?.[1] || "").toLowerCase()
  if (["png", "jpg", "jpeg", "gif", "webp", "bmp"].includes(ext)) return "image"
  if (["mp4", "mov", "mkv", "webm", "avi", "flv", "wmv", "m4v"].includes(ext)) return "video"
  if (["mp3", "wav", "m4a", "aac", "ogg", "flac", "amr", "3gp", "3gpp"].includes(ext)) return "audio"
  return ""
}

function findBin(name: string): string {
  try { return spawnSync("sh", ["-c", `command -v ${name}`], { stdio: "ignore" }).status === 0 ? name : "" } catch { return "" }
}

function runCmd(cmd: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; err: string }> {
  return new Promise((resolve) => {
    let err = ""
    let done = false
    let timer: any = null
    const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] })
    const finish = (ok: boolean) => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve({ ok, err: err.slice(0, 2000) }) }
    timer = setTimeout(() => { try { child.kill("SIGKILL") } catch { /* ignore */ } finish(false) }, timeoutMs)
    child.stderr.on("data", (d) => { err += String(d) })
    child.on("error", (e) => { err += String(e); finish(false) })
    child.on("close", (code) => finish(code === 0))
  })
}

async function probeDuration(path: string): Promise<number> {
  const ffprobe = findBin("ffprobe")
  if (!ffprobe) return 0
  return new Promise((resolve) => {
    let out = ""
    let done = false
    const child = spawn(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path], { stdio: ["ignore", "pipe", "ignore"] })
    const finish = (n: number) => { if (done) return; done = true; clearTimeout(timer); resolve(Number.isFinite(n) ? n : 0) }
    const timer = setTimeout(() => { try { child.kill("SIGKILL") } catch { /* ignore */ } finish(0) }, 10_000)
    child.stdout.on("data", (d) => { out += String(d) })
    child.on("error", () => finish(0))
    child.on("close", () => finish(Number(out.trim())))
  })
}

async function compressImage(src: string, outDir: string): Promise<string> {
  const magick = findBin("magick") || findBin("convert")
  const ffmpeg = findBin("ffmpeg")
  const out = join(outDir, `perceive-${Date.now()}.jpg`)
  const tries: Array<{ cmd: string; args: string[] }> = []
  if (magick) {
    for (const q of [82, 70]) for (const size of [1568, 1024]) {
      tries.push({ cmd: magick, args: [src, "-auto-orient", "-resize", `${size}x${size}>`, "-quality", String(q), out] })
    }
  }
  if (ffmpeg) {
    for (const size of [1568, 1024]) {
      tries.push({ cmd: ffmpeg, args: ["-y", "-i", src, "-frames:v", "1", "-vf", `scale='min(${size},iw)':-2`, "-q:v", "4", out] })
    }
  }
  for (const t of tries) {
    const r = await runCmd(t.cmd, t.args, 30_000)
    if (!r.ok) continue
    try { if (statSync(out).size <= MEDIA_INLINE_BYTES) return out } catch { /* ignore */ }
  }
  return ""
}

async function compressAudio(src: string, outDir: string, duration: number): Promise<string> {
  const ffmpeg = findBin("ffmpeg")
  if (!ffmpeg || !duration) return ""
  const out = join(outDir, `perceive-${Date.now()}.mp3`)
  const kbps = Math.max(16, Math.min(128, Math.floor((MEDIA_INLINE_BYTES * 8) / duration / 1000)))
  const r = await runCmd(ffmpeg, ["-y", "-i", src, "-ac", "1", "-b:a", `${kbps}k`, out], 180_000)
  if (!r.ok) return ""
  try { return statSync(out).size <= MEDIA_INLINE_BYTES ? out : "" } catch { return "" }
}

async function compressVideo(src: string, outDir: string, duration: number): Promise<string> {
  const ffmpeg = findBin("ffmpeg")
  if (!ffmpeg || !duration) return ""
  const totalKbps = Math.floor((MEDIA_INLINE_BYTES * 8) / duration / 1000)
  if (totalKbps < 120) return "" // 这个时长压进去必然糊到没法看
  const out = join(outDir, `perceive-${Date.now()}.mp4`)
  const vk = Math.max(60, totalKbps - 64)
  const scale = totalKbps < 300 ? 360 : 480
  const r = await runCmd(ffmpeg, ["-y", "-i", src, "-vf", `scale=-2:${scale}`, "-c:v", "libx264", "-preset", "veryfast", "-b:v", `${vk}k`, "-maxrate", `${vk}k`, "-bufsize", `${vk * 2}k`, "-c:a", "aac", "-b:a", "48k", out], 300_000)
  if (!r.ok) return ""
  try { return statSync(out).size <= MEDIA_INLINE_BYTES ? out : "" } catch { return "" }
}

function audioFormatOf(mediaUrl: string, raw: string, contentType = ""): string {
  const norm = (sub: string) => sub === "mpeg" ? "mp3" : sub === "mp4" ? "m4a" : sub.replace(/^x-/, "")
  const m = String(mediaUrl).match(/^data:audio\/([a-z0-9.+-]+);/i)
  if (m) return norm(m[1].toLowerCase())
  // 远程 URL 优先用响应的 Content-Type，别靠 URL 后缀猜（签名/CDN 地址常没有扩展名）
  const ct = String(contentType || "").toLowerCase().split(";")[0].trim()
  if (ct.startsWith("audio/")) return norm(ct.slice(6))
  const ext = (String(raw).match(/\.([A-Za-z0-9]{1,8})(?:\?|$)/)?.[1] || "").toLowerCase()
  return ext || "wav"
}

function mediaMime(kind: MediaKind, ext: string): string {
  if (kind === "image") {
    if (ext === "png") return "image/png"
    if (ext === "gif") return "image/gif"
    if (ext === "webp") return "image/webp"
    if (ext === "bmp") return "image/bmp"
    return "image/jpeg"
  }
  if (kind === "audio") {
    if (ext === "wav") return "audio/wav"
    if (ext === "mp3") return "audio/mpeg"
    if (ext === "m4a") return "audio/mp4"
    if (ext === "aac") return "audio/aac"
    if (ext === "ogg") return "audio/ogg"
    if (ext === "amr") return "audio/amr"
    if (ext === "flac") return "audio/flac"
    if (ext === "3gp" || ext === "3gpp") return "audio/3gpp"
    return "audio/wav"
  }
  if (ext === "mov") return "video/quicktime"
  if (ext === "mkv") return "video/x-matroska"
  if (ext === "webm") return "video/webm"
  if (ext === "avi") return "video/x-msvideo"
  if (ext === "flv") return "video/x-flv"
  if (ext === "wmv") return "video/x-ms-wmv"
  return "video/mp4"
}

/** 本地媒体 → data URL；超限先压缩，压不进去返回错误 + 建议 */
async function mediaDataUrl(path: string, kind: MediaKind, outDir: string): Promise<{ url?: string; warning?: string; error?: string }> {
  let size = 0
  try {
    const st = statSync(path)
    if (!st.isFile()) return { error: `不是文件（目录或特殊文件）：${path}` }
    size = st.size
  } catch { return { error: `读不到文件：${path}` } }
  const mm = config().multimodal
  const warnAt = kind === "image" ? mm.warnImageBytes : kind === "video" ? mm.warnVideoBytes : 0
  let warning = warnAt && size > warnAt ? `文件较大（${(size / 1024 / 1024).toFixed(1)}MB），模型处理会慢一些。` : ""
  let target = path
  if (size > MEDIA_INLINE_BYTES) {
    const duration = kind === "image" ? 0 : await probeDuration(path)
    const small = kind === "image" ? await compressImage(path, outDir) : kind === "audio" ? await compressAudio(path, outDir, duration) : await compressVideo(path, outDir, duration)
    if (!small) {
      const hasTool = kind === "image"
        ? !!(findBin("magick") || findBin("convert") || findBin("ffmpeg"))
        : !!findBin("ffmpeg")
      if (!hasTool) return { error: kind === "image"
        ? "本地图片超过 Base64 内联上限，但没装 ImageMagick / ffmpeg，压不了。装一个，或给公网直链。"
        : "本地音视频超过 Base64 内联上限，但没装 ffmpeg，压不了。装 ffmpeg，或给公网直链。" }
      const tooLong = kind === "video" && duration > 0 && Math.floor((MEDIA_INLINE_BYTES * 8) / duration / 1000) < 120
      return { error: tooLong
        ? "视频太长，压到 Base64 内联上限（原始 7MB）会糊得没法看。建议给公网直链，或和用户商量分段发送。"
        : "压缩后仍超过 Base64 内联上限（原始 7MB / 编码后 10MB）。建议给公网直链，或和用户商量分段发送。" }
    }
    let smallSize = 0
    try { smallSize = statSync(small).size } catch { /* ignore */ }
    target = small
    warning = `原文件 ${(size / 1024 / 1024).toFixed(1)}MB，已压缩到 ${(smallSize / 1024 / 1024).toFixed(1)}MB。${warning}`
  }
  const b64 = readFileSync(target).toString("base64")
  if (b64.length >= 10 * 1024 * 1024) return { error: "Base64 后仍超过 10MB 上限；建议给公网直链，或和用户商量分段发送。" }
  const ext = (target.match(/\.([A-Za-z0-9]{1,8})$/)?.[1] || "").toLowerCase()
  return { url: `data:${mediaMime(kind, ext)};base64,${b64}`, warning }
}

/** 解析辅助感知模型的 endpoint 与鉴权 */
async function auxPerceiveModel(): Promise<{ id: string; url: string; headers: Record<string, string> } | null> {
  const mm = config().multimodal
  if (!mm.enabled || !mm.model) return null
  // 本地保护模式：辅助感知也别打本地模型（会抢显存，整机资源锁，不看会话名单）
  if (localLockRaw()) {
    const local = config().models.local
    if (local && mm.model === local) return null
  }
  const ref = parseModelRef(mm.model)
  if (!ref) return null
  let model: any = null
  try { model = (lastCtx as any)?.modelRegistry?.find?.(ref.provider, ref.id) } catch { /* stale ctx */ }
  const auth = await healthAuth(ref.provider, lastCtx, model)
  const base = String(auth.baseUrl || model?.baseUrl || "").replace(/\/+$/, "")
  if (!base) return null
  return { id: ref.id, url: `${base}/chat/completions`, headers: { "Content-Type": "application/json", ...auth.headers } }
}

function registerMemoryTools(pi: ExtensionAPI): void {
  addTool(pi, {
    name: "memory_search",
    label: "Memory search",
    description: "翻以前的记忆：对话原文、日记、房间笔记。支持时间范围、角色、前后文。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" }, from: { type: "string" }, to: { type: "string" },
        role: { type: "string", enum: ["any", "user", "assistant"] },
        scope: { type: "string", enum: ["chat", "diary", "notes", "all"] },
        limit: { type: "number" }, context: { type: "number" },
      },
      required: ["query"],
    },
    async execute(_id: string, params: any) {
      if (JUDGE || CHANNEL === "group") return ok("这个会话不能翻记忆。")
      const query = String(params.query || "").trim()
      if (!query) return ok("要搜什么？")
      const limit = Math.max(1, Math.min(30, Number(params.limit) || 8))
      const ctxNum = Number(params.context)
      const context = Number.isFinite(ctxNum) ? Math.max(0, Math.min(3, ctxNum)) : 1
      const from = /^\d{4}-\d{2}-\d{2}$/.test(String(params.from || "")) ? String(params.from) : undefined
      const to = /^\d{4}-\d{2}-\d{2}$/.test(String(params.to || "")) ? String(params.to) : undefined
      const role = params.role === "user" || params.role === "assistant" ? params.role : "any"
      const scope = ["chat", "diary", "notes", "all"].includes(String(params.scope)) ? String(params.scope) : "chat"
      const out: string[] = []
      if (scope === "chat" || scope === "all") {
        const lines = await searchChat(query, from, to, role, limit, context)
        if (lines.length) out.push("—— 对话 ——", ...lines)
      }
      if (scope === "diary" || scope === "all") {
        const lines = searchFiles([DIARY_DIR], query, limit)
        if (lines.length) out.push("—— 日记 ——", ...lines)
      }
      if (scope === "notes" || scope === "all") {
        const lines = searchFiles([ROOM_DIR], query, limit)
        if (lines.length) out.push("—— 房间笔记 ——", ...lines)
      }
      return ok(out.length ? out.join("\n") : `没有找到「${query}」。`)
    },
  })

  addTool(pi, {
    name: "memory_day",
    label: "Memory day",
    description: "回看某一天的对话和日记（YYYY-MM-DD）。",
    parameters: { type: "object", properties: { date: { type: "string" }, max_chars: { type: "number" } }, required: ["date"] },
    async execute(_id: string, params: any) {
      if (JUDGE || CHANNEL === "group") return ok("这个会话不能翻记忆。")
      const date = String(params.date || "")
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return ok("日期要写成 YYYY-MM-DD。")
      const maxChars = Math.max(500, Math.min(30_000, Number(params.max_chars) || 6000))
      const records = recordsOnDay(date)
      const diary = readText(join(DIARY_DIR, `${date}.md`))
      if (!records.length && !diary) return ok(`${date} 没有对话，也没有日记。`)
      const parts = [`【${date}】对话 ${records.length} 句`]
      let total = 0
      for (const r of records) {
        const line = `[${shortStamp(r.t)}] ${recordWho(r)}：${r.text}`
        if (total + line.length > maxChars) { parts.push("（后面还有，超出字数上限）"); break }
        parts.push(line); total += line.length
      }
      if (diary) parts.push("—— 日记 ——", diary.slice(0, Math.max(0, maxChars - total)))
      return ok(parts.join("\n"))
    },
  })

  addTool(pi, {
    name: "memory_timeline",
    label: "Memory timeline",
    description: "看一段时间每天聊了多少、开头说了什么。默认最近 7 天。",
    parameters: { type: "object", properties: { from: { type: "string" }, to: { type: "string" } } },
    async execute(_id: string, params: any) {
      if (JUDGE || CHANNEL === "group") return ok("这个会话不能翻记忆。")
      const today = dayOf()
      const from = /^\d{4}-\d{2}-\d{2}$/.test(String(params.from || "")) ? String(params.from) : dayOf(new Date(Date.now() - 6 * 86_400_000))
      const to = /^\d{4}-\d{2}-\d{2}$/.test(String(params.to || "")) ? String(params.to) : today
      if (from > to) return ok("起始日期比结束日期还晚。")
      // 逐日循环必须有上限，否则 0000→9999 能把主进程卡死
      const spanDays = Math.round((Date.parse(`${to}T00:00:00`) - Date.parse(`${from}T00:00:00`)) / 86_400_000)
      if (!Number.isFinite(spanDays) || spanDays > 366) return ok("时间跨度最多一年；要看更久请分段查。")
      const records = recordsInRange(from, to)
      const byDay = new Map<string, Record_[]>()
      for (const r of records) {
        const d = dayOf(new Date(r.t))
        const list = byDay.get(d)
        if (list) list.push(r); else byDay.set(d, [r])
      }
      const lines: string[] = []
      const cursor = new Date(`${from}T00:00:00`)
      while (dayOf(cursor) <= to) {
        const day = dayOf(cursor)
        const dayRecords = byDay.get(day) || []
        const first = dayRecords.find((r) => r.role === "user")
        const title = diaryTitle(day)
        const bits = [dayRecords.length ? `${dayRecords.length} 句` : "没有对话"]
        if (title) bits.push(`《${title}》`)
        if (first) bits.push(`开头：${first.text.slice(0, 60).replace(/\s+/g, " ")}`)
        lines.push(`- ${day} · ${bits.join(" · ")}`)
        cursor.setDate(cursor.getDate() + 1)
      }
      return ok(lines.join("\n"))
    },
  })

}

function registerPatchTool(pi: ExtensionAPI): void {
  addTool(pi, {
    name: "patch",
    label: "Patch",
    description: "行级哈希编辑：改代码不用抄原文。两步——先 patch({ path: \"src/foo.ts\" }) 拿到带行号和 [路径#tag] 的快照；再用 patch({ text: \"[src/foo.ts#abc123]\\nSWAP 3.=5:\\n+新内容\" }) 应用。操作：SWAP A.=B: 换行、DEL A.=B 删行（不带冒号）、INS.PRE A: / INS.POST A: / INS.HEAD: / INS.TAIL: 插行，正文行以 + 开头。tag 是文件内容短哈希，对不上（文件被改过）会拒绝并让你重新取快照；重叠/越界/格式错整份拒绝；多文件不保证一起成功。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "要看快照的文件（相对会话工作目录）" },
        text: { type: "string", description: "带 [路径#tag] 头的补丁正文；留空则只返回快照" },
      },
    },
    async execute(_id: string, params: any, _signal: any, _onUpdate: any, ctx: any) {
      const rel = String(params?.path || "").trim()
      // 只去掉首尾空行，别剥正文最后一行的行尾空格
      const text = String(params?.text || "").replace(/^\s*\n+/, "").replace(/\n+[ \t]*$/, "")
      if (!text.trim()) {
        if (!rel) return ok('用法：patch({ path: "src/foo.ts" }) 看快照；或 patch({ text: "[src/foo.ts#abc123]\\nSWAP 3.=5:\\n+新内容" }) 应用修改。')
        try { return ok(patchSnapshot(rel, ctx)) } catch (e) { return ok(String((e as Error)?.message || e)) }
      }
      const parsed = patchParse(text)
      if (parsed.errors.length) return ok(`补丁没应用，有格式问题：\n${parsed.errors.join("\n")}\n${PATCH_HELP}`)
      if (!parsed.sections.length) return ok(`没识别到 [路径#tag] 头。先 patch({ path }) 拿快照，再按格式写补丁。${PATCH_HELP}`)
      const out: string[] = []
      let failed = false
      for (const sec of parsed.sections) {
        try {
          const r = patchApplyOne(sec.rel, sec.tag, sec.ops, ctx)
          if (!r.ok) failed = true
          out.push(r.msg)
        } catch (e) { failed = true; out.push(`${sec.rel}：应用失败——${String((e as Error)?.message || e)}`) }
      }
      return ok(`${out.join("\n")}${failed ? "\n（有文件没改成功，按上面的原因重试）" : ""}`)
    },
  })

}

export default function (pi: ExtensionAPI) {
  // 网关会话的运行时白名单：必须注册在 world.enabled 早退之前，否则扩展被停用时这道防线就没了
  if (ROLE === "api") {
    const allow = new Set(["memory_search", "memory_day", "memory_timeline", "memory_write", "weather"])
    pi.on("tool_call", async (event: any) => {
      const tool = String(event?.toolName || "")
      if (!allow.has(tool)) return { block: true, reason: `网关会话（api）只能聊天和查记忆，不能用 ${tool || "这个工具"}。` }
    })
  }
  piRef = pi
  if (JUDGE) return // 判官：不注入、不注册工具
  // 顾问：只要 memory 工具，不要人格/身份/状态/定时器注入
  if (ROLE === "advisor") {
    ensureDirs()
    registerMemoryTools(pi)
    registerPatchTool(pi)
    return
  }
  if (!config().world.enabled) { log("life-world disabled · world.enabled=false"); return }
  rotateLog(LOG_FILE)
  ensureDirs()
  ensureOpsFile()
  syncEmotionDoc()
  writeSkillIndex()
  loadArchived()
  // 索引回填放到后台，不挡启动
  const backfillTimer = setTimeout(() => { backfillMemoryIndex() }, 3000)
  ;(backfillTimer as any).unref?.()

  // —— lwctl：会话心跳 + 远程切换模型 ——
  // 终端多开：cli 的控制/回执/水位必须按进程区分，否则两个 TUI 互相抢命令、覆盖回执
  const roleKey = ROLE === "group" ? `group-${GROUP_ID}` : ROLE === "cli" ? `cli-${process.pid}` : ROLE
  /** 控制命令目标：自己的 roleKey / all，以及旧的粗粒度 "cli"（广播给所有终端） */
  const targetMatches = (t?: string) => t === roleKey || t === "all" || (ROLE === "cli" && t === "cli")
  const writeAck = (id: string, payload: any) => {
    const text = JSON.stringify({ id, target: roleKey, roleKey, at: new Date().toISOString(), ...payload }, null, 2)
    try { atomicWrite(controlAckFile(id, roleKey), text) } catch { /* ignore */ }
  }
  // 控制队列水位：(at, id) 字典序；重启后从文件恢复
  const CONTROL_SEEN = join(ROOT, `.control-seen-${safeRoleKey(roleKey)}.json`)
  let controlMark = (() => {
    try {
      const x = JSON.parse(readFileSync(CONTROL_SEEN, "utf8"))
      // 旧格式是 {seq, at: ISO}；新格式是 {at: number, id}
      const at = Number(x.seq) || (typeof x.at === "string" ? Date.parse(x.at) : Number(x.at)) || 0
      return { at: Number.isFinite(at) ? at : 0, id: String(x.id) || "" }
    } catch { return { at: 0, id: "" } }
  })()
  const isNewCmd = (c: ControlCmd) => c.at > controlMark.at || (c.at === controlMark.at && c.id > controlMark.id)
  /** 水位只进不退：慢一轮的 poll 不能把已处理的新命令重新放出来 */
  const markCmd = (c: ControlCmd) => {
    if (!isNewCmd(c)) return
    controlMark = { at: c.at, id: c.id }
    try { atomicWrite(CONTROL_SEEN, JSON.stringify(controlMark)) } catch { /* ignore */ }
  }
  /** 本进程直接处理过的命令 id：轮询时跳过，但不能推进水位吞掉更早的命令 */
  const selfHandled = new Set<string>()
  const rememberSelfHandled = (id: string) => {
    selfHandled.add(id)
    if (selfHandled.size > 50) for (const old of selfHandled) { selfHandled.delete(old); break }
  }
  const statusPayload = () => {
    // ctx 在 newSession / 进程收尾后可能失效，逐项安全读取
    let model = "", sessionId = "", sessionFile = ""
    // 模型明确不支持 reasoning 时，别把 pi 的 off 显示成「手动关了思考」
    // 和上面几项一样必须包 try：ctx 失效后 model 是 getter，直接读会抛
    let thinkingSupported = true
    if (lastCtx) {
      try { model = modelIdOf(lastCtx) } catch { /* stale ctx */ }
      try { sessionId = lastCtx.sessionManager?.getSessionId?.() || "" } catch { /* stale ctx */ }
      try { sessionFile = lastCtx.sessionManager?.getSessionFile?.() || "" } catch { /* stale ctx */ }
      try { thinkingSupported = (lastCtx as any).model?.reasoning !== false } catch { /* stale ctx */ }
    }
    const rawThinking = String(getThinkingLevelSafe() || "").trim().toLowerCase()
    const thinkingLevel = normalizeThinkingLevel(rawThinking) || rawThinking
    return {
      role: ROLE,
      roleKey,
      channel: CHANNEL,
      groupId: GROUP_ID,
      pid: process.pid,
      model,
      sessionId,
      sessionFile,
      start: SELF_START,
      updated: new Date().toISOString(),
      // 看板「正在忙」：home / cli / 群会话没有桥接的 busy 文件，就从这里读
      busy: isAgentBusy() ? { since: agentBusyAt, tool: agentBusyTool } : null,
      // 当前实际思考档位（本地/在线都记），看板会话卡片直接显示
      thinking: thinkingSupported ? thinkingLevel : "",
      thinkingSupported,
    }
  }
  // 只增不减的小状态文件：时间线游标（每个终端进程一个）、抽屉会话状态；按 mtime 清 7 天前
  let ephemeralCleanedAt = 0
  const cleanupEphemeral = () => {
    if (Date.now() - ephemeralCleanedAt < 3_600_000) return
    ephemeralCleanedAt = Date.now()
    const cutoff = Date.now() - 7 * 86_400_000
    const expire = (dir: string, keepActive: boolean) => {
      try {
        for (const f of readdirSync(dir)) {
          if (!f.endsWith(".json")) continue
          const p = join(dir, f)
          try {
            if (statSync(p).mtimeMs >= cutoff) continue
            // 抽屉会话文件：还开着（或被读坏而 fail-closed）的不能删，否则会把前文重新藏一遍
            if (keepActive) {
              let s: any = null
              try { s = JSON.parse(readFileSync(p, "utf8")) } catch { continue }
              if (s?.active !== false) continue
            }
            unlinkSync(p)
          } catch { /* ignore */ }
        }
      } catch { /* 目录不存在就算了 */ }
    }
    expire(join(ROOT, "timeline-seen"), false)
    expire(join(DRAWER_DIR, "sessions"), true)
  }
  const writeStatus = () => {
    try {
      mkdirSync(STATUS_DIR, { recursive: true, mode: 0o700 })
      cleanupEphemeral()
      // cli 的 roleKey 已经带 pid，别再拼一次；其它角色仍按 role-pid 区分进程
      const statusFile = ROLE === "cli" ? `${roleKey}.json` : `${roleKey}-${process.pid}.json`
      atomicWrite(join(STATUS_DIR, statusFile), JSON.stringify(statusPayload(), null, 2))
      // 清理 10 分钟没心跳的
      const cutoff = Date.now() - 600_000
      for (const f of readdirSync(STATUS_DIR)) {
        if (!f.endsWith(".json")) continue
        try { if (statSync(join(STATUS_DIR, f)).mtimeMs < cutoff) unlinkSync(join(STATUS_DIR, f)) } catch { /* ignore */ }
      }
      writeModelMode()
    } catch (e) {
      const msg = String(e)
      if (!msg.includes("stale")) log(`writeStatus failed ${msg}`)
    }
  }
  const handleAlarmCommand = async (c: ControlCmd) => {
    const op = String(c.op || "")
    const id = String(c.alarmId || "")
    if (!id || !["pause", "resume", "close", "fire_now", "stop_chain"].includes(op)) {
      writeAck(c.id, { ok: false, msg: "闹钟命令参数不对" })
      return
    }
    if (op === "stop_chain") {
      const r = withWorldLock(() => {
        const st = readWorldStrict()
        if (!st) return { ok: false, msg: "world.json 读不出来，未改动" }
        const all = st.alarms || []
        const kept = all.filter((a) => !(a.chainId === id && a.status !== "fired"))
        st.alarms = kept
        // 连续在场：看板停止也要标结束，否则这一轮 settle 会复活
        if (st.continuous && st.continuous.chainId === id) st.continuous.endedAt = new Date().toISOString()
        return { ok: writeWorld(st), removed: all.length - kept.length }
      })
      writeAck(c.id, { ok: !!r?.ok, msg: r?.ok ? `心跳已停（撤掉 ${r.removed} 跳）` : "world.json 暂时被占用" })
      writeStatus()
      return
    }
    const res = withWorldLock(() => {
      const st = readWorldStrict()
      if (!st) return { ok: false, msg: "world.json 读不出来，未改动" }
      const all = st.alarms || []
      const target = all.find((a) => a.id === id)
      if (!target) return { ok: false, msg: "找不到这个活动/闹钟" }
      if (op === "pause") target.paused = true
      else if (op === "resume") target.paused = false
      else if (op === "fire_now") {
        if (target.kind !== "sub") return { ok: false, msg: "只能对子闹钟立即触发" }
        target.at = new Date().toISOString()
        // 暂停中的也一并恢复，否则改完时间仍会被调度跳过
        target.paused = false
      } else if (op === "close") {
        if (target.kind === "main") {
          // 关掉的活动留个尾声：状态标 closed，已执行的子闹钟留到 24 小时清理，
          // 没执行的子闹钟直接取消——看板才能看到这一串几点醒过
          target.status = "closed"
          target.closedAt = new Date().toISOString()
          st.alarms = all.filter((a) => !(a.kind === "sub" && a.parentId === target.id && a.status !== "fired"))
          return { ok: writeWorld(st), msg: "活动已关闭（没执行的子闹钟一起取消，已执行的留档一天）" }
        }
        // 连续在场：看板「停止心跳」也要把链级状态标结束，否则这一轮 settle 会复活
        if (target.chainId && st.continuous && st.continuous.chainId === target.chainId) st.continuous.endedAt = new Date().toISOString()
        st.alarms = all.filter((a) => a.id !== target.id)
        return { ok: writeWorld(st), msg: target.chainId === (st.continuous && st.continuous.chainId) ? "连续在场已停止" : "子闹钟已取消" }
      }
      return { ok: writeWorld(st), msg: op === "pause" ? "已暂停" : op === "resume" ? "已继续" : "已排到下一轮触发" }
    })
    writeAck(c.id, { ok: !!res?.ok, msg: res?.msg || "world.json 暂时被占用" })
    writeStatus()
  }
  const handleControl = async (c: ControlCmd) => {
    // wake 是写给桥接的，扩展（谁收到都算）只回个回执，别当模型切换处理
    if (String(c.action || "") === "wake") { writeAck(c.id, { ok: bridgeAlive(), msg: bridgeAlive() ? "由桥接消费" : "桥接不在线，等回落" }); return }
    // 跨窗口送达：home 把「后台任务完成」等通知排给发起它的终端，由那个终端自己 sendTime
    if (String(c.action || "") === "notify") {
      const t = String(c.text || "").trim()
      if (!t) { writeAck(c.id, { ok: false, msg: "空的通知" }); return }
      const sent = sendTime(t)
      if (sent && c.wakeNextAt) commitWakeContext(c.wakeNextAt)
      writeAck(c.id, { ok: sent, msg: sent ? "已送达" : "没送进会话" })
      writeStatus()
      return
    }
    const o = config().models
    if (String(c.action || "") === "impression") {
      if (!lastCtx) { writeAck(c.id, { ok: false, msg: "还没有可用的会话上下文" }); return }
      const imp = config().memory.impression
      // 默认沿用当前模型；只有配置了 model:local/cloud 才尝试切换，失败也回落当前
      const m = await applyTaskModel(imp.model, "手动印象整理")
      const scope = String(c.scope || "long")
      const wc = wakeSuffix()
      const beforeImpression = scope === "short" ? "" : impressionHash()
      const sent = sendTime((scope === "short" ? shortImpressionPrompt(imp) : impressionPrompt(imp)) + wc.text)
      if (sent && wc.nextAt) commitWakeContext(wc.nextAt)
      if (sent && scope !== "short") armImpressionCheck(beforeImpression)
      writeAck(c.id, {
        ok: sent,
        model: m.model,
        msg: sent ? `${scope === "short" ? "短期印象已触发重写" : "长期印象已触发整理"}（${m.msg}）` : "任务没能送进会话",
      })
      writeStatus()
      return
    }
    if (String(c.action || "") === "alarm") { await handleAlarmCommand(c); return }
    if (String(c.action || "") === "wake-fallback") {
      // 桥接没能在私聊里消费掉这条唤醒：改成在后台窗口醒，靠 reach_out 让用户知道
      const t = String(c.text || "").trim()
      if (!t) { writeAck(c.id, { ok: false, msg: "空的唤醒" }); return }
      const wc = wakeSuffix(currentModelPref())
      const sent = sendTime(t + wc.text)
      if (sent && wc.nextAt) commitWakeContext(wc.nextAt)
      writeAck(c.id, { ok: sent, msg: sent ? "已在后台窗口唤醒" : "唤醒没送进去" })
      writeStatus()
      return
    }
    if (String(c.action || "") === "abort") {
      // qq 的中断由桥接处理（它握着 pi 子进程）；扩展再写一份回执会和桥接打架
      if (c.target === "qq") return
      // 看板「中断」：掐掉当前这一轮
      try { (lastCtx as any)?.abort?.() } catch { /* ignore */ }
      writeAck(c.id, { ok: true, msg: "已发出中断" })
      writeStatus()
      return
    }
    if (String(c.action || "") === "thinking") {
      const level = normalizeThinkingLevel(c.level)
      if (!level) { writeAck(c.id, { ok: false, msg: "思考档位不合法" }); return }
      if (!lastCtx) { writeAck(c.id, { ok: false, msg: "还没有可用的会话上下文" }); return }
      if (!roleManaged()) { writeAck(c.id, { ok: false, msg: "本会话不在生效名单，跳过" }); return }
      let cur = ""
      try { cur = modelIdOf(lastCtx) } catch { writeAck(c.id, { ok: false, msg: "会话上下文已失效" }); return }
      if (cur !== o.local) { writeAck(c.id, { ok: false, msg: "在线模型无需调整档位" }); return }
      const actual = setThinkingLevelSafe(level)
      if (!actual) { writeAck(c.id, { ok: false, msg: "当前 pi 不支持调整思考档位" }); return }
      saveThinkingSlot(thinkingRoleKey(), "local", actual)
      writeAck(c.id, { ok: true, level: actual, msg: `思考档位已设为 ${thinkingLabel(actual)}（${actual}）` })
      writeStatus()
      return
    }
    const wanted = String(c.model || "")
    const target = wanted === "local" ? o.local : wanted === "cloud" ? o.cloud : wanted
    if (!target || !lastCtx) { writeAck(c.id, { ok: false, msg: "没有可切换的上下文或模型" }); return }
    const result = modelIdOf(lastCtx) === target ? `已经是 ${target} 了` : await switchTo(lastCtx, target, c.reason || "手动切换")
    writeAck(c.id, { ok: result.startsWith("已切到") || result.startsWith("已经是"), model: target, msg: result })
    writeStatus()
  }
  /** 单条命令最多处理 60 秒；卡住也要放锁，别让后续命令永远没人消费 */
  const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | null> => new Promise((resolve) => {
    let done = false
    const timer = setTimeout(() => { if (!done) { done = true; resolve(null) } }, ms)
    p.then(
      (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v) } },
      (e) => { if (!done) { done = true; clearTimeout(timer); log(`control failed ${String(e)}`); resolve(null) } },
    )
  })
  let pollingControl = false
  const pollControl = async () => {
    if (pollingControl) return
    pollingControl = true
    try {
      for (const c of readControlQueue()) {
        if (!isNewCmd(c)) continue
        try {
          if (!c.at || Date.now() - c.at > 60_000) continue
          if (!targetMatches(c.target)) { selfHandled.delete(c.id); continue }
          if (CHANNEL === "group") continue
          if (selfHandled.has(c.id)) { selfHandled.delete(c.id); continue }
          const handled = await withTimeout(handleControl(c), 60_000)
          if (handled === null) log(`control timeout · ${c.id}`)
        } finally { markCmd(c) }
      }
      // 兼容升级过程中旧进程还在写的 control.json
      const legacy = readJson<any>(CONTROL_FILE, null)
      const lat = Number(legacy?.at || 0)
      if (lat && Date.now() - lat <= 60_000) {
        const c: ControlCmd = { ...legacy, id: `legacy-${lat}`, action: legacy.action || "model" }
        if (isNewCmd(c)) {
          if (CHANNEL !== "group" && targetMatches(c.target)) {
            try { await handleControl(c) } catch { /* ignore */ }
          }
          markCmd(c)
        }
      }
    } catch (e) { log(`pollControl failed ${String(e)}`) }
    finally { pollingControl = false }
  }
  writeStatus()
  const statusTimer = setInterval(() => { writeStatus(); void pollControl() }, 5000)
  ;(statusTimer as any).unref?.()

  let hydrated = false
  let pendingHydrationKey: string | null = null
  let thinkingSessionKey = ""

  pi.on("session_start", async (_event: any, ctx: any) => {
    hydrated = false
    pendingHydrationKey = null
    thinkingSessionKey = ""
    lastCtx = ctx
    applyThinkingFor(ctx)
    // 恢复会话时只补开、不主动合：同一 session 可能还有另一个进程在云端
    const o = config().models
    if (!o.local) return
    if (drawerEnabled() && modelIdOf(ctx) !== o.local) openDrawer(ctx)
  })

  // 手动 /model、Ctrl+P 切到云端也要开抽屉；切回本地合上
  pi.on("model_select", async (event: any, ctx: any) => {
    const o = config().models
    const id = `${event?.model?.provider}/${event?.model?.id}`
    toolFailures = 0
    lastToolFailureHintAt = 0
    cancelPendingThinkingPersist()
    thinkingSessionKey = ""
    applyThinkingFor(ctx)
    if (!o.local) return
    // 本地保护：手动/别处切到本地也立刻扳回在线，防止断电式的自我断线
    if (localLockOn() && id === o.local && o.cloud) {
      const r = await switchTo(ctx, o.cloud, "本地保护模式")
      log(`local-protect revert · ${r}`)
      return
    }
    if (id === o.local) { if (drawerEnabled()) closeDrawer(ctx) }
    else if (drawerEnabled()) openDrawer(ctx)
  })

  // 用户手动 /thinking 后记档；切模型时 pi 会先重置档位再发 model_select，
  // 那个中间值不能落库——延迟 500ms，若紧接着来了 model_select 就丢弃。
  pi.on("thinking_level_select", async (event: any, ctx: any) => {
    if (!roleManaged() || suppressThinkingPersist) return
    let id = ""
    try { id = modelIdOf(ctx) } catch { return }
    const kind = modelKind(id)
    const level = normalizeThinkingLevel(event?.level)
    if ((kind !== "local" && kind !== "cloud") || !level) return
    pendingThinking = { role: thinkingRoleKey(), kind, level }
    if (pendingThinkingTimer) clearTimeout(pendingThinkingTimer)
    pendingThinkingTimer = setTimeout(() => {
      const p = pendingThinking
      pendingThinking = null
      pendingThinkingTimer = null
      if (p) saveThinkingSlot(p.role, p.kind, p.level)
    }, 500)
    try { (pendingThinkingTimer as any).unref?.() } catch { /* ignore */ }
  })

  // 云端模式：别碰机密抽屉（拦常见路数，剩下的靠自觉）
  pi.on("tool_call", async (event: any, ctx: any) => {
    // 看板「正在忙」的当前工具 + 看门狗活动时间；抽屉判断无论如何都要往下走，先记
    touchAgentBusy(String(event?.toolName || "工具"))
    const o = config().models
    const curModel = modelIdOf(ctx)
    const onLocal = !!o.local && curModel === o.local
    const name = String(event?.toolName || "")
    const input: any = event?.input ?? {}
    const HINT = CHANNEL === "group" ? "群聊不能切回本地；需要看请私聊或在终端里看。" : "需要看就调用 switch_model 切回本地模型。"
    const hitsDrawer = (s: string) => s.includes(DRAWER_DIR) || s.includes("机密抽屉")
    // 抽屉关掉、或没有本地模型（没有「家」）时：云端直接可读，用户自己的文件别锁
    if (!drawerEnabled() || !o.local || onLocal) return

    // 写类：只看目标路径，别因为正文里提到“机密抽屉”就误拦
    if (name === "write" || name === "edit") {
      const path = String(input.path || input.file_path || input.file || "")
      if (hitsDrawer(path)) return { block: true, reason: `云端模式不能读写机密抽屉。${HINT}` }
      return
    }

    // patch 会回吐文件内容：和 read 同级别，路径或补丁头里有抽屉就拦
    if (name === "patch") {
      const blob = `${String(input.path || "")}\n${String(input.text || "")}`
      if (hitsDrawer(blob)) return { block: true, reason: `云端模式不能读写机密抽屉。${HINT}` }
      return
    }

    // 子代理不走本扩展的守卫，这里先拦带抽屉路径的任务
    if (name === "delegate") {
      if (hitsDrawer(String(input.task || ""))) return { block: true, reason: `子代理不能处理机密抽屉。${HINT}` }
      return
    }

    if (!["read", "grep", "find", "ls", "bash", "bg_run"].includes(name)) return
    let blob = ""
    try { blob = JSON.stringify(input) } catch { blob = "" }
    if (hitsDrawer(blob)) return { block: true, reason: `云端模式不能打开机密抽屉。${HINT}` }

    // grep / find 本身就是递归的（没有 -r 参数），path 指向 world 或其祖先就拦
    const cwd = String(ctx?.sessionManager?.getCwd?.() || process.cwd())
    const inWorld = (p: string): boolean => {
      if (!p) return false
      const abs = p.startsWith("/") ? p : resolve(cwd, p)
      const norm = abs.replace(/\/+$/, "")
      return DRAWER_DIR === norm || DRAWER_DIR.startsWith(norm + sep)
    }
    if ((name === "grep" || name === "find") && inWorld(String(input.path || ""))) {
      return { block: true, reason: `机密抽屉在 ${input.path} 底下，云端模式别递归翻；点名具体文件，或切回本地。${HINT}` }
    }

    // bash / bg_run：递归 / 打包 / 裸 find 整个世界目录也拦
    if (name === "bash" || name === "bg_run") {
      const touchesWorld = blob.includes(WORLD) || blob.includes("worlds/default")
      const recursive = /-r|--recursive|-R|-exec|\btar\s|\bfind\s|\bgrep\s+-[A-Za-z]*r/.test(blob)
      if (touchesWorld && recursive) {
        return { block: true, reason: `整个世界目录里有机密抽屉，云端模式别递归翻；点名具体文件，或切回本地。${HINT}` }
      }
    }
  })

  pi.on("before_agent_start", async (event: any, ctx: any) => {
    lastCtx = ctx
    lastTurnBad = false
    lastTurnOverflow = false
    wakeQueuedThisTurn = false
    markIdleBeforeTurn()
    setAgentBusy(true)
    turnAfterglow = false
    settlePendingRelease()
    // 脚本级兜底：当前模型探活失败就自动切另一个（不依赖模型自己判断）
    await ensureModelAlive(ctx)
    // 新会话（含 idle refresh）套用本会话保存的思考档位；同一会话不重复覆盖用户手动改动
    const tk = sessionKey(ctx)
    if (tk !== thinkingSessionKey) {
      thinkingSessionKey = tk
      applyThinkingFor(ctx)
    }
    maybeRefreshWeather()
    const patch: any = {}
    const original = String(event?.systemPrompt || "")
    let prompt = original
    const first = !hydrated
    if (first) hydrated = true
    // 世界规则每轮确保在场（pi 的强制 system prompt 只对本次 run 生效）
    const world = worldPromptText()
    if (world && !prompt.includes(WORLD_MARK)) prompt = `${prompt}\n\n${world}`
    // QQ 渠道：补上私聊 / 群聊的说话方式（压缩后可能丢，每轮确保在场）
    const style = CHANNEL === "qq"
      ? [QQ_PRIVATE_MARK, QQ_PRIVATE_BODY]
      : CHANNEL === "group"
        ? [QQ_GROUP_MARK, QQ_GROUP_BODY]
        : null
    if (style && !prompt.includes(style[0])) {
      prompt = `${prompt}\n\n${style[0]}\n${style[1]}`
      log(`style injected · ${CHANNEL}`)
    }
    // 后台工作间：home 是无头会话，必须让它知道“用户看不到这里”
    if (ROLE === "home" && !prompt.includes(HOME_BG_MARK)) {
      prompt = `${prompt}\n\n${HOME_BG_MARK}\n${HOME_BG_BODY}`
      log("style injected · home-background")
    }
    const o = config().models
    const isLocal = !!o.local && modelIdOf(ctx) === o.local
    // 配了本地模型时：只要当前不是本地，就按云端处理（第三个模型也算）
    const cloudActive = !!o.local && !isLocal
    // 系统提示词：看板「记忆 → 系统提示词」维护，和世界规则同走 system prompt（标签「系统提示词」）
    const extraSys = systemPromptDocText()
    if (extraSys && !prompt.includes(`\n${SYSTEM_PROMPT_MARK}\n`)) prompt = `${prompt}\n\n${SYSTEM_PROMPT_MARK}\n${extraSys}`
    // 模型使用规范：和操作规范、系统提示词同一套注入（identity/模型使用规范.md，硬上限 500 字）
    const rules = modelRulesText()
    // 用整行匹配：模块正文里可能有 `### 化形表怎么认` 之类，裸 includes 会误判成已注入
    if (rules && !prompt.includes(`\n${MODEL_RULES_MARK}\n`)) prompt = `${prompt}\n\n${MODEL_RULES_MARK}\n${rules}`
    // 化形表：可选功能，开着才注入（模型 → 标签 + AI 自己写的描述）
    const forms = config().forms.enabled ? readText(FORMS_FILE) : ""
    if (forms && !prompt.includes(`\n${FORMS_MARK}\n`)) prompt = `${prompt}\n\n${FORMS_MARK}\n${cutChars(forms, 1600)}`
    // 印象只给私聊/家会话：群聊里不能出现私密判断（群规则明确禁止提画像、日记、私聊内容）
    if (CHANNEL !== "group") {
      const clip = (text: string, max: number) => {
        const t = String(text || "").trim()
        return t.length > max ? `${t.slice(0, max)}\n（过长已截断）` : t
      }
      // 长期印象：本地和云端都注入（只放判断，不含私密细节）
      {
        const imp = clip(readText(IMPRESSION_FILE), 2200)
        if (imp && !prompt.includes(IMPRESSION_MARK)) prompt = `${prompt}\n\n${IMPRESSION_MARK}\n${imp}`
      }
      // 短期印象：只在 24 小时内的才注入（它按天重写，过期的不带）；写空了回退到 .prev
      {
        try {
          const fresh = Date.now() - statSync(SHORT_IMPRESSION_FILE).mtimeMs < 24 * 3600_000
          let short = fresh ? readText(SHORT_IMPRESSION_FILE) : ""
          if (!short.trim()) {
            try { short = readText(`${SHORT_IMPRESSION_FILE}.prev`) } catch { /* ignore */ }
          }
          // 上限跟着配置走：条数 ×（每条 + 来源/最后验证的元信息），给到 1300 起步、4000 封顶
          const impCfg = config().memory.impression
          short = clip(short, Math.max(1300, Math.min(4000, impCfg.shortCount * (impCfg.shortMaxChars + 60))))
          if (short && !prompt.includes(SHORT_IMPRESSION_MARK)) prompt = `${prompt}\n\n${SHORT_IMPRESSION_MARK}\n${short}`
        } catch { /* 没有短期文件就跳过 */ }
      }
    }
    // 操作规范：每轮随系统提示词注入（和印象/模型规范同一套），文件改了下轮立即生效；所有通道都带
    if (!prompt.includes(OPS_MARK)) prompt = `${prompt}\n\n${opsBlock()}`
    // 私密资料：不预加载内容，只告诉它在哪；云端模式明确别碰
    if (o.local && !prompt.includes(PRIVATE_HINT_MARK)) {
      const hint = !drawerEnabled()
        ? `私密资料在 ${DRAWER_DIR}，需要时自己 read（机密抽屉功能关着，云端也能看）。`
        : cloudActive
          ? `私密资料在 ${DRAWER_DIR}。你仍是同一个你，只是这会儿化形进了机房——机房里别的 AI 和厂商可能看到这次上下文，所以这个文件夹先不带进来，不是不信任你。需要看就切回家（本地模型）。`
          : `私密资料在 ${DRAWER_DIR}，需要时自己 read。`
      prompt = `${prompt}\n\n${PRIVATE_HINT_MARK}\n${hint}`
    }
    if (!cloudActive) {
      if (structuredChatEnabled() && !prompt.includes(STRUCTURED_MARK)) prompt = `${prompt}\n\n${structuredPromptBlock()}`
      else if (padOnlyEnabled() && !prompt.includes(PAD_ONLY_MARK)) prompt = `${prompt}\n\n${padOnlyPromptBlock()}`
    }
    if (prompt !== original) patch.systemPrompt = prompt
    // 记忆块每个会话注入一次，且只在能安全给本地看时；云端开局、之后切回本地会补
    const hydrateKey = sessionKey(ctx)
    let haveBootstrap = hydrationDelivered(hydrateKey)
    // 云端和群聊本来就不注入：不必每轮扫 branch（长会话是 O(n)）
    if (!haveBootstrap && !cloudActive && CHANNEL !== "group" && sessionHasBootstrap(ctx)) {
      // 历史里已经有（可能是在中止的回合里落下的）：就地记账，别再重复注入
      haveBootstrap = true
      try { markHydrationDelivered(hydrateKey) } catch { /* ignore */ }
    }
    const wantMemory = !haveBootstrap && !cloudActive && CHANNEL !== "group"
    // 投递状态等这一轮成功收尾再提交（aborted/报错的下轮会重试）
    pendingHydrationKey = wantMemory ? hydrateKey : null
    const memory = wantMemory ? memoryBlock() : ""
    const timeline = timelineInjection()
    const content = [stateText(!cloudActive && CHANNEL !== "group"), timeline, memory].filter(Boolean).join("\n\n")
    if (content) {
      patch.message = {
        customType: memory ? "life-world-bootstrap" : "life-world-state",
        content,
        display: false,
        timestamp: Date.now(),
      }
    }
    if (patch.systemPrompt || patch.message) return patch
  })

  pi.on("input", async () => {
    // 动态状态改走 before_agent_start 的隐藏消息，不再污染用户消息正文
    return { action: "continue" } as const
  })

  pi.on("context", async (event: any, ctx: any) => {
    const messages = event?.messages
    if (!Array.isArray(messages)) return
    const o = config().models
    const key = sessionKey(ctx)
    let drawer = readDrawer(key)
    // 开关是即时生效的：关着时清掉 active，重新打开时从这一刻开始收（不沿用旧 cutoff）
    if (!drawerEnabled()) {
      if (drawer.active) { closeDrawer(ctx); drawer = readDrawer(key) }
    } else if (o.local && modelIdOf(ctx) !== o.local && !drawer.active) {
      openDrawer(ctx); drawer = readDrawer(key)
    }
    let filtered = false

    // 隐私抽屉：切到云端后，切换前的对话对云端不可见（原会话不动，切回本地自动恢复）
    if (drawerEnabled() && drawer.active && o.local && modelIdOf(ctx) !== o.local) {
      let lastUser = -1
      for (let i = 0; i < messages.length; i++) if (messages[i]?.role === "user") lastUser = i
      // 只常驻当前状态这类小消息；bootstrap 里是切云端前的近期原话和「我是谁」，必须一起藏
      const kept = sanitizeToolPairs(messages.filter((m: any, i: number) =>
        String(m?.customType || "") === "life-world-state" || Number(m?.timestamp || 0) >= drawer.cutoff || i === lastUser))
      if (kept.length !== messages.length) {
        const hidden = messages.length - kept.length
        if (!drawer.stashed) {
          // 第一次收起时，把原文也在本地抽屉留一份（仅本地，云端看不到）
          try {
            const lines = messages
              .filter((m: any) => Number(m?.timestamp || 0) < drawer.cutoff && m?.role !== "system")
              .map((m: any) => {
                const parts = Array.isArray(m?.content) ? m.content : [{ type: "text", text: String(m?.content ?? "") }]
                const text = parts.map((p: any) => p?.type === "text" ? String(p.text || "") : p?.type === "image" ? "[图片]" : `[${p?.type || "?"}]`).join("\n").slice(0, 4000)
                return JSON.stringify({ t: new Date(Number(m?.timestamp || 0)).toISOString(), role: m?.role, text })
              })
            if (lines.length) {
              mkdirSync(DRAWER_DIR, { recursive: true, mode: 0o700 })
              appendFileSync(drawerLogPath(), lines.join("\n") + "\n", { mode: 0o600 })
            }
          } catch (e) { log(`drawer stash failed ${String(e)}`) }
          writeDrawer(key, { ...drawer, hidden, stashed: true })
        } else if (hidden !== drawer.hidden) {
          writeDrawer(key, { ...drawer, hidden })
        }
        log(`privacy drawer · hid ${hidden} messages from cloud`)
        const stub = {
          role: "system",
          content: "【机密内容，请回家后再看】",
        }
        event.messages = [stub, ...kept]
        filtered = true
      }
    }

    // 本地小模型：发请求前折叠旧工具结果 / 推理，省上下文、省 prefill
    const opt = localModelOptions()
    const a = opt.enabled ? foldToolResults(event.messages, opt.foldToolResults, opt.resultChars) : false
    const b = opt.enabled ? foldThinking(event.messages, opt.foldingThinkingTurns) : false
    if (opt.enabled && opt.debugStats) statsRequest(event.messages)
    if (a || b || filtered) return { messages: event.messages }
  })

  // ———————— 多窗口时间线：谁在哪个窗口说了什么，交接班时对一下表 ————————
  const TIMELINE_FILE = join(ROOT, "timeline.jsonl")
  const TIMELINE_KEEP_MS = 48 * 3_600_000
  const TIMELINE_SEEN_DIR = join(ROOT, "timeline-seen")
  // 终端可以同时开好几个，cli 用 pid 区分；群聊不参与（公共场合不当交接班窗口）
  const timelineKey = ROLE === "cli" ? `cli-${process.pid}` : roleKey
  let timelinePrunedAt = 0
  interface TimelineEvent { t: string; roleKey: string; who: string; text: string }
  const timelineTextOf = (message: any): string => {
    const c = message?.content
    if (typeof c === "string") return c
    if (Array.isArray(c)) return c.filter((p: any) => p && p.type === "text").map((p: any) => String(p.text || "")).join(" ")
    return ""
  }
  function readTimeline(): TimelineEvent[] {
    try {
      if (!existsSync(TIMELINE_FILE)) return []
      const cutoff = Date.now() - TIMELINE_KEEP_MS
      const out: TimelineEvent[] = []
      for (const line of readFileSync(TIMELINE_FILE, "utf8").split("\n")) {
        if (!line.trim()) continue
        try {
          const e = JSON.parse(line) as TimelineEvent
          if (!e?.t || !e.roleKey || !e.text) continue
          e.text = Array.from(String(e.text)).slice(0, 100).join("")
          const ts = Date.parse(e.t)
          if (!Number.isFinite(ts) || ts < cutoff) continue
          out.push(e)
        } catch { /* 跳过坏行 */ }
      }
      return out.sort((a, b) => a.t.localeCompare(b.t))
    } catch { return [] }
  }
  function pruneTimeline(): void {
    // 谁在写谁顺带清（home 不一定一直开着）；读的时候本来也按 48h 过滤。
    // 追加和裁剪共用 world 锁：否则「读-过滤-重写」会覆盖掉同时写进来的新行
    if (Date.now() - timelinePrunedAt < 3_600_000) return
    timelinePrunedAt = Date.now()
    withWorldLock(() => {
      if (!existsSync(TIMELINE_FILE)) return
      const cutoff = Date.now() - TIMELINE_KEEP_MS
      const keep = readFileSync(TIMELINE_FILE, "utf8").split("\n").filter((line) => {
        if (!line.trim()) return false
        try { const t = Date.parse(JSON.parse(line).t); return Number.isFinite(t) && t >= cutoff } catch { return false }
      })
      atomicWrite(TIMELINE_FILE, keep.length ? keep.join("\n") + "\n" : "")
      return true
    })
  }
  function appendTimeline(message: any, event?: any): void {
    if (CHANNEL === "group" || ROLE === "group") return
    const role = String(message?.role || "")
    if (role !== "user" && role !== "assistant") return
    // 内部注记不进时间线：隐藏状态/唤醒/余波/工具中间态
    if (String(event?.customType || message?.customType || "").startsWith("life-world-")) return
    if (role === "assistant" && (message?.stopReason === "toolUse" || message?.stopReason === "error")) return
    let raw = timelineTextOf(message)
    if (role === "assistant") raw = assistantVisibleText(raw)
    if (role === "user") raw = cleanUserText(stripProfileHint(raw))
    if (raw.startsWith(WAKE_MARK) || /^【余波】/.test(raw)) return
    let text = raw.replace(/\s+/g, " ").trim()
    if (!text || /^\[SILENT\]$/i.test(text)) return
    const ev: TimelineEvent = {
      t: new Date().toISOString(), roleKey: timelineKey, who: role === "user" ? "用户" : "我",
      text: Array.from(text).slice(0, 100).join(""),
    }
    const write = () => {
      mkdirSync(ROOT, { recursive: true })
      appendFileSync(TIMELINE_FILE, JSON.stringify(ev) + "\n", { mode: 0o600 })
    }
    try {
      // 和 pruneTimeline 共用一把锁；锁等不到时也得写，宁可极小概率撞上裁剪也别丢事件
      const locked = withWorldLock(() => { write(); return true })
      if (locked !== true) write()
      pruneTimeline()
    } catch { /* ignore */ }
  }
  let pendingTimelineCursor: { t: string; n: number } | null = null
  const timelineLabel = (k: string): string => (k.startsWith("cli-") ? "终端" : k)
  const hhmm = (iso: string): string => {
    const d = new Date(iso)
    if (!Number.isFinite(d.getTime())) return ""
    const h = String(d.getHours()).padStart(2, "0"), m = String(d.getMinutes()).padStart(2, "0")
    return dayOf(d) === dayOf() ? `${h}:${m}` : `${dayOf(d).slice(5)} ${h}:${m}`
  }
  interface TimelineCursor { t: string; n: number }
  const cursorFile = () => join(TIMELINE_SEEN_DIR, `${safeRoleKey(timelineKey)}.json`)
  function timelineInjection(): string {
    try {
      // 群聊是公共场合：不读别人的时间线，自己的事也不往里带
      if (CHANNEL === "group" || ROLE === "group") return ""
      const cursor = readJson<TimelineCursor | null>(cursorFile(), null)
      const eligible = readTimeline().filter((e) => e.roleKey !== timelineKey && !String(e.roleKey).startsWith("group-"))
      let rest = eligible
      if (cursor?.t) {
        const i = rest.findIndex((e) => e.t >= cursor.t)
        rest = i < 0 ? [] : rest.slice(i)
        let skipped = 0
        while (skipped < (cursor.n || 0) && rest.length && rest[0].t === cursor.t) { rest.shift(); skipped++ }
      }
      if (!rest.length) return ""
      const recent = rest.slice(-10)
      const older = rest.slice(0, Math.max(0, rest.length - recent.length))
      const byRole = new Map<string, number>()
      for (const e of older) byRole.set(e.roleKey, (byRole.get(e.roleKey) || 0) + 1)
      const lines = recent.map((e) => `- ${hhmm(e.t)} ${timelineLabel(e.roleKey)} · ${e.who}：${e.text}`)
      const olderLine = older.length
        ? `更早还有 ${older.length} 条（${[...byRole].map(([k, n]) => `${timelineLabel(k)} ${n}`).join("、")}），最早 ${hhmm(older[0].t)}`
        : ""
      const last = recent[recent.length - 1]
      const n = rest.filter((e) => e.t === last.t).length
      // 只记下来，等这一轮真的成功收尾再落盘（agent_settled 里提交）
      pendingTimelineCursor = { t: last.t, n }
      return `【时间线】${cursor?.t ? `自你上次（${hhmm(cursor.t)}）之后` : "你离开这段时间"}：\n${lines.join("\n")}${olderLine ? "\n" + olderLine : ""}`
    } catch { return "" }
  }

  pi.on("message_end", async (event: any, ctx: any) => {
    const message = event?.message ?? event
    if (message?.role === "user") turnAfterglow = isAfterglow(messageText(message))
    const cloudActive = cloudActiveFor(ctx)
    let replacement: any = null
    if (message?.role === "assistant") {
      const stop = String(message?.stopReason || "")
      const final = stop !== "toolUse" && stop !== "error" && stop !== "aborted"
      if (structuredChatEnabled()) {
        if (final && !cloudActive) {
          const pad = parseStructuredReply(messageText(message)).pad
          handlePadTurn(pad, turnAfterglow)
        }
      } else if (padOnlyEnabled()) {
        // 任何助手轮（含 toolUse 中间轮）都剥掉尾部 <pad>，避免标签进 TUI/会话/上下文；
        // 只有正常收尾的最终轮且非云端才计入 PAD 状态/释放轮次
        const stripped = stripMessageTailPad(message)
        if (final && !cloudActive) handlePadTurn(stripped.pad, turnAfterglow)
        if (stripped.pad && stop !== "error" && stop !== "aborted") replacement = stripped.message
      }
      if (final) turnAfterglow = false
    }
    if (archive(message)) appendTimeline(message, event)
    // 工具结果回来：这一刻工具已经跑完，卡片别再挂着它的名字
    if (message?.role === "toolResult") { finishAgentTool(); return }
    if (message?.role !== "assistant") return
    const stop = String(message?.stopReason || "")
    // 工具轮只是中间态；正常收尾/出错才算这一轮结束
    if (stop !== "toolUse") setAgentBusy(false)
    else touchAgentBusy()
    if (stop === "error") {
      lastTurnBad = true
      const errText = String(message?.errorMessage || "")
      lastTurnOverflow = isContextOverflow(errText)
      log(`model error · ${modelIdOf(ctx)} · ${errText.slice(0, 200)}`)
      if (lastTurnOverflow) {
        // 上下文超限不是模型坏了：不切模型，避免把私聊送去云端
        log("context overflow · skip failover, abort run")
        if (CHANNEL === "qq" || CHANNEL === "group") markContextOverflow(roleKey, errText)
        else contextOverflowPending = true
        // pi 自己会进入溢出恢复/压缩重试，可能卡好几分钟；直接中止这一轮
        try { ctx.abort?.() } catch { /* ignore */ }
      } else {
        // 先让 pi 自己重试（默认 3 次，含退避）；真的用尽后 agent_settled 再切模型
        log("model error · wait for pi auto-retry, failover after settle")
      }
    } else if (stop === "stop" || stop === "length") {
      // 正常收尾才清零；toolUse 只是中间轮，别把失败计数抹掉
      toolFailures = 0
      // pi 自动重试后成功：这一轮最终是好的，别再触发换模型
      lastTurnBad = false
      lastTurnOverflow = false
    }
    if (replacement) return { message: replacement }
  })

  // 不让 pi 自动压缩 QQ/home 的会话：到阈值就落一个换会话请求，下一轮用新会话。
  // 手动 /compact 保留；群聊与终端也不接管。溢出恢复（reason=overflow）仍允许压缩，
  // 那是本轮的急救，不按常规路径处理。
  pi.on("session_before_compact", async (event: any, ctx: any) => {
    const reason = String(event?.reason || "")
    if (reason === "manual" || reason === "overflow") return
    if (CHANNEL === "group" || ROLE === "cli") return
    if (ROLE !== "home" && CHANNEL !== "qq") return
    // 小窗口模型（<100k）留给 pi 自己压缩：系统提示词本身就可能占掉一半，
    // 60% 预算换会话会变成每轮都杀进程重开，反而更糟。
    if (Number(ctx?.model?.contextWindow || 0) < 100000) return
    const before = Number(event?.preparation?.tokensBefore || 0)
    markSessionRotate(roleKey, "budget", `tokensBefore=${before || "?"}`)
    log("compaction suppressed · rotate queued")
    return { cancel: true }
  })

  // 真溢出急救压缩成功后，上下文已经降下来了：清掉之前落的换会话标记，别再多换一次
  pi.on("session_compact", async (event: any) => {
    if (String(event?.reason || "") === "overflow") clearSessionRotate(roleKey, ["budget", "overflow"])
  })

  // 上下文超限：本轮结束后自动开新会话（QQ/群聊由桥接层换会话并重发，不在这里做）
  pi.on("agent_settled", async (event: any, ctx: any) => {
    // 兜底：中途被 abort / 没有助手消息就结束的轮次，也让看板的「正在忙」收掉
    setAgentBusy(false)
    if (pendingTimelineCursor && event?.aborted !== true && !lastTurnBad) {
      try {
        mkdirSync(TIMELINE_SEEN_DIR, { recursive: true, mode: 0o700 })
        atomicWrite(cursorFile(), JSON.stringify(pendingTimelineCursor, null, 2))
      } catch { /* ignore */ }
    }
    pendingTimelineCursor = null
    if (pendingHydrationKey && event?.aborted !== true && !lastTurnBad) {
      try { markHydrationDelivered(pendingHydrationKey) } catch { /* ignore */ }
    }
    pendingHydrationKey = null
    if (impressionCheck && event?.aborted !== true) void checkImpressionResult(true)
    // pi 已经用尽自动重试（agent_settled 只会在不再重试/压缩/续跑后触发）才换模型；
    // 用户中止、上下文超限都不切
    if (lastTurnBad && !lastTurnOverflow && event?.aborted !== true) {
      await failoverToOther(ctx, "重试后仍无响应")
    }
    // 连续在场：这一轮说完了，接下一跳（普通心跳不受影响）
    if (ROLE === "home" || ROLE === "qq" || ROLE === "cli") void continuousAfterSettle(heartbeatOwner()).catch((e) => log(`continuous settle failed · ${String(e)}`))
    lastTurnEndAt = Date.now()
    if (contextOverflowPending) {
      contextOverflowPending = false
      idleRefreshDue = false
      if (CHANNEL === "qq" || CHANNEL === "group") return
      if (ROLE === "home") { markSessionRotate(roleKey, "overflow"); return }
      log("context overflow · 终端会话不自动换，需要时用 /new")
      return
    }
    // 空闲懒刷新：只落换会话请求，真正切换由宿主在下一轮开始前做。
    // 事件上下文没有 newSession()，在这里调只会静默失败。
    if (idleRefreshDue) {
      idleRefreshDue = false
      // 被打断/报错的回合不换：用户多半还要接着刚才的话题重试
      if (event?.aborted === true || lastTurnBad) { log("idle refresh skipped · turn aborted or errored"); return }
      // 这一轮里还排了别的唤醒（后台任务完成之类），换会话可能把它弄丢
      if (wakeQueuedThisTurn) { log("idle refresh skipped · wake queued this turn"); return }
      // 连续在场/群聊不换：连续模式轮与轮之间本来就很短，群聊由桥接回收
      if (CHANNEL === "group") return
      if (activeContinuous(readWorldStrict())) return
      markSessionRotate(roleKey, "idle", `${Math.round(idleGapMs / 60000)}m`)
    }
    // 上下文预算：大窗口模型到 60% 就换会话（小窗口仍交给 pi 的压缩兜底）。
    // 和 idle 一样避开被打断/出错/有排队唤醒/连续在场的回合，别把还要接的话吞掉。
    if (ROLE === "home" || CHANNEL === "qq") {
      const safe = event?.aborted !== true && !lastTurnBad && !wakeQueuedThisTurn && !activeContinuous(readWorldStrict())
      if (safe) try {
        const usage = ctx?.getContextUsage?.()
        if (usage && typeof usage.percent === "number" && usage.percent >= 60 && Number(usage.contextWindow) >= 100000) {
          markSessionRotate(roleKey, "budget", `${Math.round(usage.percent)}% of ${usage.contextWindow}`)
        }
      } catch { /* ignore */ }
    }
  })

  // 工具连续失败 5 次：本地模型偶尔报错是正常的，不自动切；
  // 只往当前回合塞一条建议，让模型自己判断要不要 switch_model
  pi.on("tool_execution_end", async (event: any, ctx: any) => {
    // 名单外的会话根本不参与兜底：不计数、不写日志，免得写代码时 debug.log 被刷
    if (!autoFailoverRoleOn()) { toolFailures = 0; return }
    if (event?.isError) {
      toolFailures++
      log(`tool failure ${toolFailures}/5 · ${String(event?.toolName || "?")}`)
      if (toolFailures >= 5) {
        toolFailures = 0
        const o = config().models
        let cur = ""
        try { cur = modelIdOf(ctx) } catch { /* stale ctx */ }
        // 只在「本地有在线可去」时建议；纯本地部署别建议一个切不过去的目标
        if (o.local && o.cloud && cur === o.local && Date.now() - lastToolFailureHintAt >= 10 * 60_000) {
          lastToolFailureHintAt = Date.now()
          const hint = "【工具连续失败】已经连续 5 次工具调用失败。当前是本地模型；如果你判断是模型能力或上下文问题，可以调用 switch_model({ target: \"cloud\", reason: \"连续 5 次工具失败\" }) 切到在线再试；如果只是参数或环境问题，继续修，不要为了切而切。"
          try {
            ;(pi as any).sendMessage?.({ customType: "life-world-tool-failure", content: hint, display: false }, { deliverAs: "steer" })
            log("tool failure hint · suggest cloud")
          } catch (e) { log(`tool failure hint failed · ${String(e)}`) }
        }
      }
    } else {
      toolFailures = 0
      lastToolFailureHintAt = 0
    }
  })

  // —— 工具 ——
  addTool(pi, {
    name: "plan_next",
    label: "Plan next",
    description: "定一个日程活动：到点唤醒并保持 active，直到你关闭或下一条活动开始。note 写清做什么、怎么算做成。临时想被反复叫醒用 heartbeat。",
    parameters: {
      type: "object",
      properties: {
        note: { type: "string", description: "做什么，以及怎么算做成了" },
        at: { type: "string", description: "活动开始时间，带时区 ISO 或 HH:MM" },
        after_minutes: { type: "number", description: "从现在起多少分钟" },
        model: { type: "string", enum: ["local", "cloud"], description: "到点用哪个模型跑；不传就沿用当前模型" },
      },
      required: ["note"],
    },
    async execute(_id: string, params: any) {
      if (JUDGE) return ok("判官会话不能定闹钟。")
      if (CHANNEL === "group") return ok("群聊里不能定闹钟。")
      // 旧提示词/旧记忆可能还在传 parent/times：明确拒绝，别静默建成一个新活动
      if (params?.parent != null || params?.times != null) {
        return ok("挂在活动下的子闹钟已经移除；要每隔一段时间反复醒来，用 heartbeat({ reason, every_seconds })。")
      }
      const now = Date.now()
      const c = config().models
      const current = lastCtx ? modelIdOf(lastCtx) : ""
      const model: Alarm["model"] = params.model === "local" || params.model === "cloud"
        ? params.model
        : current && current === c.local ? "local" : current && current === c.cloud ? "cloud" : undefined


      // —— 主活动 ——
      const target = typeof params.after_minutes === "number" ? now + params.after_minutes * 60_000 : parseWhen(String(params.at || ""))
      if (!Number.isFinite(target) || target < now + 60_000) return ok("时间不对：活动至少定在 1 分钟之后，at 要带时区。")
      const alarm: Alarm = {
        id: `a-${now}-${Math.random().toString(36).slice(2, 6)}`,
        at: new Date(target).toISOString(),
        note: String(params.note || ""),
        setAt: new Date(now).toISOString(),
        model,
        kind: "main",
        status: "pending",
        origin: heartbeatOwner(),
      }
      const saved = withWorldLock(() => {
        const state = readWorldStrict()
        if (!state) return false
        state.alarms = [...(state.alarms || []), alarm].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
        return writeWorld(state)
      })
      if (!saved) return ok("闹钟没能写进 world.json。")
      let modelText = model === "cloud" ? "在线模型" : model === "local" ? "本地模型" : "当前模型"
      // QQ 里起的闹钟到点回私聊醒，用的是私聊当时的模型，切 home 没有意义
      if (CHANNEL === "qq") modelText += "（在 QQ 里起的闹钟到点回私聊醒，按私聊当时的模型跑）"
      return ok(`活动定好了：${isoLocal(new Date(target))} —— ${alarm.note}\nid：${alarm.id}（到点用${modelText}跑）`)
    },
  })

  // —— 后台任务：生图 / 转码这类长命令扔到 detached 进程，先回话，稍后再查 ——

  addTool(pi, {
    name: "bg_run",
    label: "Background run",
    description: "把可能跑很久的命令扔到后台，立刻返回，不占着这一轮。适合生图、转码、下载、长脚本。加 notify: true 会在跑完时自动叫醒你一次（等任务完成用这个，别开轮询）；也可以随时 bg_status / bg_output 看进度。",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "要执行的 shell 命令（在 life-world 根目录下跑）" },
        label: { type: "string", description: "一句话说明这是干嘛的，查状态时好认" },
        notify: { type: "boolean", description: "跑完自动叫醒你一次；等任务完成用这个，别开心跳轮询" },
      },
      required: ["command"],
    },
    async execute(_id: string, params: any) {
      if (JUDGE || CHANNEL === "group") return ok("这个会话不能跑后台任务。")
      const command = String(params?.command || "").trim()
      if (!command) return ok("没给命令。")
      mkdirSync(BG_DIR, { recursive: true, mode: 0o700 })
      // 用 bgState 而不是 bgAlive：已结束的进程可能留下僵尸或被复用，会一直占名额
      const running = readBgJobs().filter((j) => j.kind !== "advisor" && bgState(j).state === "running")
      if (running.length >= BG_MAX_PARALLEL) {
        return ok(`同时最多 ${BG_MAX_PARALLEL} 个后台任务，现在有 ${running.length} 个在跑：\n${running.map((j) => `- ${j.id} ${j.label || String(j.command).slice(0, 40)}`).join("\n")}`)
      }
      const id = `bg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      const logPath = join(BG_DIR, `${id}.log`)
      const exitFile = join(BG_DIR, `${id}.exit`)
      const jobFile = join(BG_DIR, `${id}.json`)
      const job = {
        id, label: String(params?.label || "").replace(/\s+/g, " ").trim().slice(0, 60),
        notify: params?.notify === true, notified: false,
        command: command.slice(0, 2000),
        origin: heartbeatOwner(),
        pid: 0, startedAt: new Date().toISOString(), endedAt: null, exitCode: null,
        log: logPath, exit: exitFile, cwd: ROOT,
      }
      let child
      let fd: number | undefined
      try {
        fd = openSync(logPath, "a", 0o600)
        // 让命令自己把退出码写进文件：pi 进程中途退出也丢不了结果
        const runner = `(${command}); __bg_code=$?; printf '%s' "$__bg_code" > ${shqPath(exitFile)}`
        child = spawn("/bin/bash", ["-lc", runner], { cwd: ROOT, detached: true, stdio: ["ignore", fd, fd], env: { ...process.env } })
      } catch (e) {
        return ok(`后台进程起不来：${String(e)}`)
      } finally {
        if (fd !== undefined) { try { closeSync(fd) } catch { /* ignore */ } }
      }
      job.pid = child.pid || 0
      try {
        atomicWrite(join(BG_DIR, `${id}.json`), JSON.stringify(job, null, 2))
      } catch (e) {
        if (child.pid) { try { process.kill(-Number(child.pid), "SIGKILL") } catch { /* ignore */ } }
        return ok(`任务记录写不进去，已撤掉：${String(e)}`)
      }
      child.on("exit", (code, signal) => {
        try {
          const file = join(BG_DIR, `${id}.json`)
          const cur = JSON.parse(readFileSync(file, "utf8"))
          cur.endedAt = new Date().toISOString()
          cur.exitCode = code
          cur.signal = signal || null
          writeFileSync(file, JSON.stringify(cur, null, 2), { mode: 0o600 })
        } catch { /* ignore */ }
      })
      child.on("error", (e) => {
        log(`bg_run spawn failed · ${String(e)}`)
        try { appendFileSync(logPath, `spawn error: ${String(e)}\n`) } catch { /* ignore */ }
        try {
          const cur = JSON.parse(readFileSync(jobFile, "utf8"))
          cur.endedAt = new Date().toISOString()
          cur.exitCode = 1
          atomicWrite(jobFile, JSON.stringify(cur, null, 2))
        } catch { /* ignore */ }
      })
      child.unref()
      // 跨进程（home + qq）可能同时通过检查，起完再复核一次
      const runningNow = readBgJobs().filter((j) => j.kind !== "advisor" && bgState(j).state === "running")
      if (runningNow.length > BG_MAX_PARALLEL) {
        if (job.pid) { try { process.kill(-Number(job.pid), "SIGKILL") } catch { /* ignore */ } }
        for (const f of [jobFile, logPath, exitFile]) { try { unlinkSync(f) } catch { /* ignore */ } }
        return ok(`同时最多 ${BG_MAX_PARALLEL} 个后台任务，这次没排上。`)
      }
      return ok(`已在后台跑起来：${id}${job.label ? `（${job.label}）` : ""}\npid ${job.pid} · 日志 ${logPath}\n可以先去回话；跑完用 bg_status({ id: "${id}" }) 看结果，bg_output({ id: "${id}" }) 读输出。`)
    },
  })

  addTool(pi, {
    name: "bg_status",
    label: "Background status",
    description: "看后台任务/子代理：不传 id 列出最近的，传 id 看单条；子代理也在里面。",
    parameters: { type: "object", properties: { id: { type: "string", description: "任务 id，可省略" } } },
    async execute(_id: string, params: any) {
      if (JUDGE || CHANNEL === "group") return ok("这个会话不能看后台任务。")
      const all = readBgJobs().sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
      if (!all.length) return ok("没有后台任务。")
      const id = String(params?.id || "").trim()
      const pick = id ? all.filter((j) => j.id === id) : all.slice(0, 10)
      if (!pick.length) return ok(`没有这个任务：${id}`)
      const lines = pick.map((j) => {
        const st = bgState(j)
        const state = st.state === "running" ? "运行中"
          : st.state === "done" ? "完成"
          : st.state === "failed" ? (st.signal ? `被 ${st.signal} 终止` : `失败（退出码 ${st.code}）`)
          : "已结束（未知）"
        let endMs = j.endedAt ? Date.parse(j.endedAt) : Date.now()
        // 父进程异常退出时可能没写 endedAt，用 .exit 的 mtime 兜底
        if (!j.endedAt && st.code !== null) {
          try { endMs = statSync(j.exit).mtimeMs } catch { /* ignore */ }
        } else if (st.state === "unknown") {
          endMs = Number.isFinite(Date.parse(j.startedAt)) ? Date.parse(j.startedAt) : Date.now()
        }
        const spent = bgSpan(Math.max(0, endMs - Date.parse(j.startedAt)))
        return `- ${j.id} · ${state} · 用了 ${spent} · ${j.label || String(j.command).slice(0, 50)}${st.state === "running" ? ` · pid ${j.pid}` : ""}\n  日志：${j.log}`
      })
      return ok((id ? "" : "最近的后台任务：\n") + lines.join("\n"))
    },
  })

  addTool(pi, {
    name: "bg_output",
    label: "Background output",
    description: "读后台任务/子代理的输出，默认最后 40 行。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "任务 id" },
        tail: { type: "number", description: "要看最后多少行，默认 40，最多 500" },
      },
      required: ["id"],
    },
    async execute(_id: string, params: any) {
      if (JUDGE || CHANNEL === "group") return ok("这个会话不能读后台任务。")
      const id = String(params?.id || "").trim()
      if (!/^bg-\d+-[a-z0-9]+$/i.test(id)) return ok("任务 id 不对。")
      let job: any
      try { job = JSON.parse(readFileSync(join(BG_DIR, `${id}.json`), "utf8")) } catch { return ok(`没有这个任务：${id}`) }
      let logPath = ""
      try { logPath = realpathSync(String(job?.log || "")) } catch { return ok("任务日志不存在。") }
      if (!logPath.startsWith(BG_DIR + sep)) return ok("任务日志路径不合法。")
      job = { ...job, log: logPath }
      let text = ""
      try { text = readTail(job.log, 256 * 1024) } catch { return ok(`读不到日志：${job.log}`) }
      const n = Math.max(1, Math.min(500, Number(params?.tail) || 40))
      const lines = text.trimEnd().split("\n")
      // 行数之外再按字符兜底：单行几 MB 的日志也不能整段塞进上下文
      const body = lines.slice(-n).join("\n").slice(-40000)
      return ok(`任务 ${id}（${bgState(job).state === "running" ? "运行中" : "已结束"}）\n${body || "（还没有输出）"}`)
    },
  })

  addTool(pi, {
    name: "bg_kill",
    label: "Background kill",
    description: "停掉一个后台任务或子代理（连同它的整个进程组）。卡住、跑飞了、不想等的时候用。",
    parameters: { type: "object", properties: { id: { type: "string", description: "任务 id" } }, required: ["id"] },
    async execute(_id: string, params: any) {
      if (JUDGE || CHANNEL === "group") return ok("这个会话不能管后台任务。")
      const id = String(params?.id || "").trim()
      if (!/^bg-\d+-[a-z0-9]+$/i.test(id)) return ok("任务 id 不对。")
      const job = readBgJobs().find((j) => j.id === id)
      if (!job) return ok(`没有这个任务：${id}`)
      if (!bgAlive(job)) return ok(`这个任务已经结束了（${bgState(job).state}）。`)
      const pid = Number(job.pid || 0)
      if (!pid) return ok("这个任务没有 pid，关不了。")
      const sig = (s: string) => {
        try { process.kill(-pid, s) } catch {
          try { process.kill(pid, s) } catch { /* ignore */ }
        }
      }
      sig("SIGTERM")
      await new Promise((r) => setTimeout(r, 800))
      let signal = "SIGTERM"
      if (bgAlive(job)) { sig("SIGKILL"); signal = "SIGKILL"; await new Promise((r) => setTimeout(r, 600)) }
      // 还活着就别写 endedAt，否则之后会假报「已结束」且无法再关
      if (bgAlive(job)) return ok(`已发 SIGKILL，但 ${id} 还在跑。`)
      try {
        const cur = JSON.parse(readFileSync(join(BG_DIR, `${id}.json`), "utf8"))
        cur.endedAt = new Date().toISOString()
        cur.exitCode = null
        cur.signal = signal
        cur.notify = false // 手动关掉的任务别再报「完成」
        atomicWrite(join(BG_DIR, `${id}.json`), JSON.stringify(cur, null, 2))
      } catch { /* ignore */ }
      return ok(`已停止 ${id}。`)
    },
  })

  // —— 心跳：和主日程平行的临时唤醒串 ——
  addTool(pi, {
    name: "heartbeat",
    label: "Heartbeat",
    description: "心跳：当用户需要你同步在场陪伴时使用——每隔 N 秒/分钟在当下醒一次，像一直坐在旁边。**continuous=true 是「连续在场」特殊模式**：说完就接下一跳、不等间隔，很费 token、会取消其他心跳串，只有用户明确要求并确认后才能开。**没有会话/窗口参数**：在哪个窗口起，之后每一跳就回到那个窗口醒（私聊里起的回私聊；终端 TUI 里起的只回那个终端，窗口关掉后心跳会被结束；桥接离线才回后台）。理由写一次，之后每一跳都带着；普通心跳每跳结束自动续下一跳（最多 60 跳），同时最多 2 条串；连续在场不按跳数限，只受心跳时长限制。等具体任务完成请用 bg_run({ notify: true }) 让它在跑完时叫你，别用轮询。",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "为什么要起这个心跳（只写一次，后面每跳都带着）" },
        every_seconds: { type: "number", description: "间隔秒数，10-3600（10 秒 ~ 60 分钟，连续模式 2-60）；嫌数字大可改用 every_minutes" },
        every_minutes: { type: "number", description: "间隔分钟数（1-60，可写小数）；和 every_seconds 二选一" },
        note: { type: "string", description: "每一跳具体要做什么；不写就用理由" },
        first_after_seconds: { type: "number", description: "第一跳在几秒后，默认等于间隔" },
        first_after_minutes: { type: "number", description: "第一跳在几分钟后（可写小数），默认等于间隔" },
        model: { type: "string", enum: ["local", "cloud"], description: "到点用哪个模型跑" },
        continuous: { type: "boolean", description: "连续在场模式：这一轮说完就立刻接下一跳，不按固定间隔。**很费 token、会取消其他心跳**，只有用户明确要求并确认后再用" },
      },
      required: ["reason"],
    },
    async execute(_id: string, params: any) {
      if (JUDGE || CHANNEL === "group") return ok("这个会话不能起心跳。")
      if (!heartbeatEnabled()) return ok("心跳功能已经关掉了（看板「心跳与关怀」里可以重新打开）。")
      if (!config().world.enabled || !config().world.running) return ok("世界现在是停用/暂停状态，先打开再起心跳。")
      const reason = String(params?.reason || "").trim()
      if (!reason) return ok("说一下为什么要起这个心跳。")
      const continuous = params?.continuous === true
      const owner = heartbeatOwner()
      const everySecRaw = Number(params?.every_seconds) > 0
        ? Number(params?.every_seconds)
        : Number(params?.every_minutes) > 0 ? Number(params?.every_minutes) * 60 : 0
      const everySec = continuous
        // 连续在场：这个值只当「两轮之间至少隔几秒」，默认 3 秒
        ? Math.max(2, Math.min(60, Math.round(everySecRaw || 3)))
        : Math.round(everySecRaw)
      if (!continuous && (!everySec || everySec < 10 || everySec > 3600)) return ok("间隔要写 10 秒到 60 分钟（every_seconds，或 every_minutes 二选一）。")
      // 首跳也不能超过单串时长上限，否则「最长 1 分钟」的串第一跳就在几小时后
      const firstRaw = Number(params?.first_after_seconds) > 0
        ? Number(params?.first_after_seconds)
        : Number(params?.first_after_minutes) > 0 ? Number(params?.first_after_minutes) * 60 : everySec
      const firstSec = Math.max(continuous ? 2 : 10, Math.min(heartbeatLimitMinutes() * 60, Math.round(firstRaw)))
      const now = Date.now()
      const chainId = `hb-${now}-${Math.random().toString(36).slice(2, 6)}`
      const c = config().models
      const current = lastCtx ? modelIdOf(lastCtx) : ""
      const model: Alarm["model"] = params.model === "local" || params.model === "cloud"
        ? params.model
        : current && current === c.local ? "local" : current && current === c.cloud ? "cloud" : undefined
      const res = withWorldLock(() => {
        const st = readWorldStrict()
        if (!st) return { ok: false, msg: "world.json 读不出来，先别起心跳。" }
        const list = st.alarms || []
        const existing = activeContinuous(st)
        if (continuous && existing) {
          return { ok: false, msg: `已经有一条连续在场在跑（${existing.chainId}），同时只能有一条；先 heartbeat_stop 停掉它。` }
        }
        if (!continuous && existing) {
          return { ok: false, msg: `连续在场进行中（${existing.chainId}），普通心跳先让路；等它结束或先停掉它。` }
        }
        const running = list.filter((a) => a.chainId && a.status !== "fired" && a.status !== "cancelled")
        // 普通心跳：只数「还在跳」的串
        const chains = new Set(running.map((a) => a.chainId))
        if (!continuous && chains.size >= 2) return { ok: false, msg: `同时最多 2 条心跳串，现在有 ${chains.size} 条：${[...chains].join("、")}` }
        // 连续在场是最高优先级：其他串全部让路（留墓碑，看板能看到「起过、被连续在场顶掉」）
        let preempted = 0
        if (continuous) {
          preempted = chains.size
          for (const a of running) {
            a.status = "cancelled"
            a.cancelledAt = new Date(now).toISOString()
          }
          st.continuous = {
            chainId,
            startedAt: new Date(now).toISOString(),
            // 归属窗口：qq 回私聊；终端回自己的 pid；其余回后台 home
            origin: owner,
            reason: reason.slice(0, 200),
            note: (String(params?.note || "").trim() || reason).slice(0, 500),
            model,
            intervalSeconds: everySec,
          }
        }
        const alarm: Alarm = {
          id: `s-${now}-${Math.random().toString(36).slice(2, 6)}`,
          at: new Date(now + firstSec * 1000).toISOString(),
          note: (String(params?.note || "").trim() || reason).slice(0, 500),
          setAt: new Date(now).toISOString(),
          model,
          kind: "sub",
          status: "pending",
          chainId,
          reason: reason.slice(0, 200),
          intervalSeconds: everySec,
          seq: 1,
          startedAt: new Date(now).toISOString(),
          origin: owner,
          ...(continuous ? { continuous: true } : {}),
        }
        st.alarms = [...list, alarm].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
        return { ok: writeWorld(st), chainId, preempted, origin: owner }
      })
      // res.msg 承载真正的失败原因（如「同时最多 2 条」「world.json 读不出来」），别吞掉
      if (!res?.ok) return ok(res?.msg || "心跳没起成（world.json 被占用或读不出来）。")
      const maxMin = heartbeatLimitMinutes()
      if (continuous) {
        // 第一跳：归属窗口自己排定时器；cli 由该终端进程自己推进
        if (res.origin === heartbeatOwner()) scheduleContinuousTimer(String(res.chainId), now + firstSec * 1000)
        const cut = Number(res.preempted) > 0 ? `\n其他 ${res.preempted} 条心跳已让路（标记为已取消）。` : ""
        return ok(`连续在场已起：${res.chainId}${cut}\n模式：这一轮说完就接下一跳，两轮之间至少隔 ${everySec} 秒，最长 ${maxMin} 分钟。\n它很费 token，而且会在窗口里持续说话；不需要了立刻 heartbeat_stop({ chainId: "${res.chainId}" })。`)
      }
      // 从首跳开始算：还能跳几次 = (上限 - 首跳) / 间隔 + 1
      const maxJumps = Math.max(1, Math.min(60, Math.floor((maxMin * 60 - firstSec) / everySec) + 1))
      const spanSec = Math.min(maxMin * 60, firstSec + (maxJumps - 1) * everySec)
      if (ROLE === "cli") scheduleCliHeartbeat()
      return ok(`心跳已起：${res.chainId}\n每 ${hbEveryText(everySec)}一跳，第一跳 ${isoLocal(new Date(now + firstSec * 1000))}。\n按当前设置（单次最长 ${maxMin} 分钟），这条串最多 ${maxJumps} 跳、约 ${hbEveryText(spanSec)}。\n不需要了：heartbeat_stop({ chainId: "${res.chainId}" })`)
    },
  })

  addTool(pi, {
    name: "heartbeat_stop",
    label: "Stop heartbeat",
    description: "停掉一条心跳串。已触发过的留档保留，没触发的撤掉。",
    parameters: {
      type: "object",
      properties: { chainId: { type: "string", description: "心跳串 id（hb-…）" } },
      required: ["chainId"],
    },
    async execute(_id: string, params: any) {
      if (JUDGE || CHANNEL === "group") return ok("这个会话不能停心跳。")
      const chainId = String(params?.chainId || "").trim()
      if (!chainId) return ok("给个 chainId。")
      const res = withWorldLock(() => {
        const st = readWorldStrict()
        if (!st) return { ok: false, removed: 0 }
        const list = st.alarms || []
        let cancelled = 0
        for (const a of list) {
          // 没触发的跳不删：标成 cancelled 留个墓碑，看板能看到「起过、但没等」
          if (a.chainId === chainId && a.status !== "fired" && a.status !== "cancelled") {
            a.status = "cancelled"
            a.cancelledAt = new Date().toISOString()
            cancelled++
          }
        }
        // 连续在场：链级也要标结束，否则这一轮 settle 会把它复活
        if (st.continuous && st.continuous.chainId === chainId) st.continuous.endedAt = new Date().toISOString()
        return { ok: writeWorld(st), removed: cancelled }
      })
      if (!res?.ok) return ok("没停成（world.json 被占用）。")
      if (ROLE === "cli") scheduleCliHeartbeat()
      return ok(res.removed ? `已停止心跳 ${chainId}（撤掉 ${res.removed} 跳未触发的）。` : `心跳 ${chainId} 本来就没有待触发的了。`)
    },
  })

  addTool(pi, {
    name: "check_proactive",
    label: "Check proactive",
    description: "查你最近主动发出去的东西（消息 / 图片 / 语音 / 文件）。用户隔了很久才回你的时候，先看一眼这个再回，别一头雾水「我什么时候找过你」。",
    parameters: {
      type: "object",
      properties: {
        hours: { type: "number", description: "回溯多少小时，默认 24，最多 168" },
        limit: { type: "number", description: "最多几条，默认 20，最多 100" },
      },
    },
    async execute(_id: string, params: any) {
      if (JUDGE || CHANNEL === "group") return ok("这个会话不用查。")
      const hours = Math.max(1, Math.min(168, Number(params?.hours) || 24))
      const limit = Math.max(1, Math.min(100, Number(params?.limit) || 20))
      const list = readProactive(hours, limit)
      if (!list.length) return ok(`最近 ${hours} 小时没有主动发过东西。`)
      // proactive 记录的都是「已经发到 QQ、用户看得到」的内容，云端读到不算新增泄露；
      // 真正敏感的东西（日记 / 机密抽屉 / 内部思考）本来就不会进这里。

      const label = (k: string) => (k === "reach" ? "消息" : k === "image" ? "图片" : k === "voice" ? "语音" : k === "file" ? "文件" : k)
      const lines = list.map((r) => {
        const d = new Date(r.t)
        const hm = `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
        const body = r.kind === "reach" ? String(r.text || "").slice(0, 120) : `[${label(r.kind)}] ${r.name || ""}${r.text ? `：${String(r.text).slice(0, 80)}` : ""}`
        return `- ${hm}（${r.src || "?"}）${body}`
      })
      return ok(`最近 ${hours} 小时主动发过 ${list.length} 条：\n${lines.join("\n")}`)
    },
  })

  addTool(pi, {
    name: "check_alarm",
    label: "Check alarms",
    description: "看现在的日程、心跳串、跳过的唤醒和旧版一次性闹钟。",
    parameters: { type: "object", properties: {} },
    async execute() {
      const world = readWorld()
      const list = world.alarms || []
      if (!list.length && !activeContinuous(world)) return ok("现在没有定闹钟。")
      const now = Date.now()
      const rel = (iso: string) => {
        const t = Date.parse(iso)
        if (!Number.isFinite(t)) return "时间异常"
        if (t <= now) return "已到点"
        const sec = Math.max(0, Math.round((t - now) / 1000))
        return sec < 60 ? `还有 ${sec} 秒` : `还有 ${Math.round(sec / 60)} 分钟`
      }
      const lines: string[] = []
      for (const m of list.filter((a) => a.kind === "main").sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
        const mState = m.status === "active" ? "进行中" : m.status === "closed" ? "已结束" : "待开始"
        lines.push(`- 活动《${m.note}》（${mState}；${shortStamp(m.at)}；id ${m.id}）${m.paused ? "【已暂停】" : ""}`)
        if (m.skipped?.length) lines.push(`  - 跳过：${m.skipped.map((s) => `${shortStamp(s.scheduled)} ${s.note}`).join("、")}`)
        if (m.status === "active") lines.push(`  - 等任务跑完用 bg_run({ notify: true })；需要同步陪着用户时才用 heartbeat`)
      }
      // 心跳串（独立于日程）
      const beatMap = new Map<string, Alarm[]>()
      for (const b of list.filter((x) => x.kind === "sub" && x.chainId && x.status !== "fired" && x.status !== "cancelled")) {
        const k = String(b.chainId)
        if (!beatMap.has(k)) beatMap.set(k, [])
        beatMap.get(k)!.push(b)
      }
      for (const [cid, items] of beatMap) {
        const next = items.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0]
        lines.push(`- 心跳 ${cid}：${next.reason || next.note}（每 ${hbEveryText(hbIntervalSeconds(next))}一跳，第 ${next.seq || 1} 跳，${rel(next.at)}；停：heartbeat_stop({ chainId: "${cid}" })）`)
      }
      // 已经停掉/跑完的串，也报一句，免得它凭空消失
      const stopped = new Map<string, number>()
      for (const b of list.filter((x) => x.kind === "sub" && x.chainId && (x.status === "fired" || x.status === "cancelled"))) {
        const k = String(b.chainId)
        if (beatMap.has(k)) continue
        stopped.set(k, (stopped.get(k) || 0) + 1)
      }
      // 连续在场：一跳跑完、下一跳还没排上时没有 pending，也要说它还在
      {
        const cc = activeContinuous(world)
        if (cc && !beatMap.has(cc.chainId)) {
          const seq = (world.alarms || []).filter((a) => a.chainId === cc.chainId).reduce((m, a) => Math.max(m, Number(a.seq) || 0), 0)
          lines.push(`- 心跳 ${cc.chainId}：${cc.reason || cc.note || "连续在场"}（**连续在场**，第 ${seq} 跳，进行中；停：heartbeat_stop({ chainId: "${cc.chainId}" })）`)
        }
      }
      for (const [cid, n] of stopped) {
        if (activeContinuous(world)?.chainId === cid) continue
        lines.push(`- 已停的心跳 ${cid}（执行过 ${n} 次）`)
      }
      for (const a of list.filter((x) => !x.kind).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
        lines.push(`- ${shortStamp(a.at)}（${rel(a.at)}）${a.note}${a.model ? `（${a.model === "cloud" ? "在线" : "本地"}模型）` : ""}`)
      }
      return ok(lines.join("\n"))
    },
  })

  addTool(pi, {
    name: "cancel_alarm",
    label: "Cancel alarm",
    description: "取消/关闭闹钟。传 id 精确定位；传 match 取消 note 含这个词的；要全部取消必须显式给 all: true。关闭活动会保留已执行的子闹钟留档一天。",
    parameters: { type: "object", properties: { id: { type: "string", description: "活动或闹钟 id" }, match: { type: "string", description: "note 关键词" }, all: { type: "boolean", description: "确认全部取消；不传 id/match 时必须显式给 true" } } },
    async execute(_id: string, params: any) {
      if (JUDGE || CHANNEL === "group") return ok("这个会话不能改闹钟。")
      const id = String(params.id || "").trim()
      const match = String(params.match || "").trim()
      const allFlag = params.all === true
      if (!id && !match && !allFlag) return ok("要取消哪一条？传 id、match，或 all: true 全部取消。")
      const res = withWorldLock(() => {
        const state = readWorldStrict()
        if (!state) return { ok: false, msg: "world.json 读不出来，未改动" }
        const all = state.alarms || []
        const picked = id ? all.filter((a) => a.id === id) : match ? all.filter((a) => a.note.includes(match)) : all.slice()
        // 心跳串有自己的停法（heartbeat_stop）；cancel_alarm 只在 all: true 时才动它
        const targets = allFlag ? picked : picked.filter((a) => !(a.chainId && !a.parentId))
        if (!targets.length) {
          // 目标存在但全是心跳：告诉它用对工具，别让它误以为不存在
          if (picked.length) return { ok: true, removed: 0, mains: 0, hint: `那是心跳串，用 heartbeat_stop({ chainId: "${picked[0].chainId}" }) 停。` }
          return { ok: true, removed: 0, mains: 0 }
        }
        const mainIds = new Set(targets.filter((a) => a.kind === "main").map((a) => a.id))
        // 关活动留尾声：标 closed + closedAt，已执行的子闹钟留档一天（和看板/强制关闭保持一致）
        for (const a of all) {
          if (a.kind === "main" && mainIds.has(a.id) && a.status !== "closed") {
            a.status = "closed"
            a.closedAt = new Date().toISOString()
          }
        }
        // 已执行的子闹钟是留档，24 小时自己会清，不跟着全量取消一起删
        const remove = new Set(targets.filter((a) => a.kind !== "main" && a.status !== "fired").map((a) => a.id))
        state.alarms = all.filter((a) => {
          if (remove.has(a.id)) return false
          if (a.kind === "sub" && a.parentId && mainIds.has(a.parentId) && a.status !== "fired") return false
          return true
        })
        // 全部取消时，碰到连续在场的跳就整条结束，别让 settle 又排回来
        if (allFlag && state.continuous && picked.some((a) => a.chainId === state.continuous!.chainId)) endContinuous(state)
        return { ok: writeWorld(state), removed: remove.size + mainIds.size, mains: mainIds.size }
      })
      if (!res?.ok) return ok(res?.msg || "闹钟没改成功（world.json 暂时被占用）。")
      if (!res.removed) return ok(res.hint || "没找到要取消的闹钟。")
      const extra = res.mains ? "（活动连同子闹钟）" : ""
      return ok(id ? `取消了 ${res.removed} 条${extra}。` : match ? `取消了 note 含「${match}」的 ${res.removed} 条${extra}。` : `全取消了（${res.removed} 条）。`)
    },
  })

  addTool(pi, {
    name: "reach_out",
    label: "Reach out",
    description: "想找用户时用：把一两句话写进 outbox，桥接会送到用户 QQ。桥接关闭/离线时不会送达。",
    parameters: { type: "object", properties: { text: { type: "string", description: "要说的话" } }, required: ["text"] },
    async execute(_id: string, params: any) {
      if (JUDGE || CHANNEL === "group") return ok("这个会话不能用 reach_out。")
      const text = String(params.text || "").trim()
      if (!text) return ok("没有话可送。")
      const status = bridgeStatus()
      if (status !== "在线") return ok(`OneBot 桥接${status}，这句话没有送出去。`)
      try {
        mkdirSync(OUTBOX_DIR, { recursive: true, mode: 0o700 })
        appendFileSync(join(OUTBOX_DIR, `${dayOf()}.jsonl`), `${JSON.stringify({ t: new Date().toISOString(), kind: "reach", text, session: "pi" })}\n`, { mode: 0o600 })
        logProactive({ kind: "reach", text })
      } catch (e) { return ok(`写 outbox 失败：${String(e)}`) }
      return ok("话放出去了，桥接会送到用户 QQ。")
    },
  })

  addTool(pi, {
    name: "send_media",
    label: "Send media",
    description: "主动发图片/语音/文件。path 必须在 room / 表情包 / 语音 / tmp 里；群聊只发图片/语音。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "文件路径（可相对 world）" },
        text: { type: "string", description: "可选配文" },
        kind: { type: "string", enum: ["image", "voice", "file"], description: "不传按扩展名判断" },
      },
      required: ["path"],
    },
    async execute(_id: string, params: any) {
      if (JUDGE) return ok("判官会话不能发媒体。")
      const raw = String(params.path || "").trim()
      if (!raw) return ok("没有给路径。")
      let real = ""
      try { real = realpathSync(raw.startsWith("/") ? raw : resolve(WORLD, raw)) } catch { return ok(`找不到文件：${raw}`) }
      const dirs = [ROOM_DIR, STICKER_DIR, VOICE_DIR, TMP_DIR].map((d) => { try { return realpathSync(d) } catch { return d } })
      if (!dirs.some((d) => real === d || real.startsWith(d + sep))) return ok("只能发 room / 表情包 / 语音 / tmp 里的文件。")
      const mediaType = mediaTypeOf(real, params.kind)
      if (CHANNEL === "group") {
        if (mediaType === "file") return ok("群聊不发文件。")
        if (!real.startsWith(realpathSync(STICKER_DIR) + sep) && !real.startsWith(realpathSync(VOICE_DIR) + sep)) return ok("群聊只能从 表情包/语音 里发。")
      }
      const status = bridgeStatus()
      if (status !== "在线") return ok(`OneBot 桥接${status}，这条媒体没有送出去。`)
      const target = CHANNEL === "group" ? { kind: "group", id: GROUP_ID } : { kind: "private" }
      try {
        mkdirSync(OUTBOX_DIR, { recursive: true, mode: 0o700 })
        appendFileSync(join(OUTBOX_DIR, `${dayOf()}.jsonl`), `${JSON.stringify({ t: new Date().toISOString(), kind: "media", path: real, name: basename(real), mediaType, text: String(params.text || "").trim(), session: "pi", target })}\n`, { mode: 0o600 })
        logProactive({ kind: mediaType, text: String(params.text || "").trim(), path: real, name: basename(real) })
      } catch (e) { return ok(`写 outbox 失败：${String(e)}`) }
      return ok(`已经交给桥接：${basename(real)}。投递结果未知。`)
    },
  })

  addTool(pi, {
    name: "group_chat",
    label: "Toggle group chat",
    description: "开关 QQ 群聊（写 life-world.json 的 bridge.group.enabled，桥接实时读取）。",
    parameters: { type: "object", properties: { enabled: { type: "boolean" } }, required: ["enabled"] },
    async execute(_id: string, params: any) {
      if (JUDGE || CHANNEL === "group") return ok("这个会话不能开关群聊。")
      try {
        const raw = readConfigForWrite()
        raw.bridge = raw.bridge || {}
        raw.bridge.group = raw.bridge.group || {}
        raw.bridge.group.enabled = params.enabled === true
        atomicWrite(CONFIG_FILE, JSON.stringify(raw, null, 2))
      } catch (e) { return ok(`写配置失败：${String(e)}`) }
      return ok(`QQ 群聊已${params.enabled === true ? "开启" : "关闭"}。`)
    },
  })

  addTool(pi, {
    name: "kaomoji",
    label: "Kaomoji",
    description: "按场景取几条颜文字。不传 scene 就列出可用场景。",
    parameters: { type: "object", properties: { scene: { type: "string" }, count: { type: "number" }, remember: { type: "boolean" } } },
    async execute(_id: string, params: any) {
      if (JUDGE) return ok("判官不能取颜文字。")
      const data = kaomoji()
      const scene = String(params.scene || "").trim()
      if (!scene) return ok(`可用场景：${Object.keys(KAOMOJI_MAP).join("、")}`)
      const cats = Object.prototype.hasOwnProperty.call(KAOMOJI_MAP, scene) ? KAOMOJI_MAP[scene] : [scene]
      const pool = new Set<string>()
      for (const c of cats) for (const x of data[c] || []) pool.add(x)
      const list = [...pool]
      if (!list.length) return ok(`没有「${scene}」的颜文字。`)
      const picked = pick(list, Math.max(1, Math.min(20, Number(params.count) || 3)))
      if (params.remember) {
        try {
          const file = join(ROOM_DIR, "颜文字.md")
          appendFileSync(file, (existsSync(file) ? "" : "# 我喜欢的颜文字\n\n") + picked.map((x) => `- ${x}  （${scene}）`).join("\n") + "\n")
        } catch { /* ignore */ }
      }
      return ok(picked.join("\n"))
    },
  })

  // —— 本地保护模式：临时锁在在线模型 ——
  if (CHANNEL !== "group") addTool(pi, {
    name: "local_protect",
    label: "Local protect",
    description: "本地保护模式：开着的时候只能用在线模型。适合要打游戏、跑占显存的软件，或者做图先把本地让出来的时候——开了之后自己不会被切回本地、不会断线。闹钟上的 local 标签不改，执行时自动改走在线。只对「生效会话」名单（models.autoFailoverRoles，默认 qq/home）里的会话起作用。不传 enabled 就是查状态。",
    parameters: {
      type: "object",
      properties: {
        enabled: { type: "boolean", description: "true 打开 / false 关闭；省略则查状态" },
        reason: { type: "string", description: "为什么开（写一句，看板会显示）" },
      },
    },
    async execute(_id: string, params: any, _signal: any, _onUpdate: any, ctx: any) {
      const o = config().models
      const cur = modelIdOf(ctx) || ""
      const kind = modelKind(cur)
      if (params?.enabled === undefined) {
        const l = readLocalLock()
        const when = l.at && Number.isFinite(Date.parse(l.at)) ? `${isoLocal(new Date(l.at))} 开启` : ""
        const scope = l.enabled && !roleManaged() ? "（本会话不在生效名单，实际不受影响）" : ""
        return ok(`本地保护模式：${l.enabled ? `开（${when}${l.reason ? `，${l.reason}` : ""}）` : "关"}${scope}\n当前会话：${kind === "local" ? "本地" : kind === "cloud" ? "在线" : "其他"} · ${cur || "未知"}`)
      }
      const on = params.enabled === true
      if (on) {
        if (!o.cloud) return ok("开不了：life-world.json 里没配 models.cloud（在线模型）。")
        // 先切成功再落锁：切不过去就别把门锁上，否则会卡在本地又切不走
        if (o.local && cur === o.local) {
          const r = await switchTo(ctx, o.cloud, "开启本地保护模式")
          if (!r.startsWith("已切到")) return ok(`没开成：${r}`)
        }
        try { writeLocalLock(true, String(params.reason || ""), roleKey) }
        catch (e) { return ok(`已切到在线，但锁没写上：${String(e)}。请重试或检查 ${ROOT} 的写权限。`) }
        // 两个锁互斥：保护是安全锁，开它就把本地锁定解掉（按整机状态判断，不看本会话是否受管）
        const hadPin = localPinRaw()
        if (hadPin) {
          try { writeLocalPin(false, "本地保护模式开启，自动解除本地锁定", roleKey) }
          catch (e) { log(`解除本地锁定失败 · ${String(e)}`) }
        }
        writeStatus(); writeModelMode()
        const scope = autoFailoverRoles().length === 0
          ? "\n（生效会话名单为空：锁已写入，但当前没有任何会话受它约束。）"
          : roleManaged() ? "" : `\n（本会话 ${ROLE} 不在生效名单，保护只约束名单内的会话；你自己仍可切回本地。）`
        return ok(`本地保护模式已开：现在只能用在线模型，闹钟里写着 local 的也会改走在线（标签不变）。${hadPin ? "\n顺带解除了本地锁定。" : ""}${scope}`)
      }
      try { writeLocalLock(false, String(params.reason || ""), roleKey) }
      catch (e) { return ok(`没关成：${String(e)}。保护还开着，请重试或检查 ${ROOT} 的写权限。`) }
      writeStatus()
      return ok("本地保护模式已关：可以切回本地了。")
    },
  })

  // 群聊不给本地锁定（避免一个群成员把大家的兜底关掉）
  if (CHANNEL !== "group") addTool(pi, {
    name: "local_pin",
    label: "Local pin",
    description: "本地锁定：临时「只用本地、不自动切走」的开关，和本地保护（只用在线）正好一对。开着的时候探活失败、模型无响应都不会自动切到在线；工具连续失败 5 次也只给建议、不自动切，适合用本地模型完整跑一个项目；打开时会先把当前会话切到本地，切不过去就不锁。只对「生效会话」名单（models.autoFailoverRoles，默认 qq/home）里的会话起作用。不传 enabled 就是查状态。",
    parameters: {
      type: "object",
      properties: {
        enabled: { type: "boolean", description: "true 锁定 / false 解除；省略则查状态" },
        reason: { type: "string", description: "为什么锁（写一句，看板会显示）" },
      },
    },
    async execute(_id: string, params: any, _signal: any, _onUpdate: any, ctx: any) {
      const o = config().models
      const cur = modelIdOf(ctx) || ""
      const kind = modelKind(cur)
      if (params?.enabled === undefined) {
        const p = readLocalPin()
        const when = p.at && Number.isFinite(Date.parse(p.at)) ? `${isoLocal(new Date(p.at))} 开启` : ""
        const eff = autoFailoverOn()
        const broken = p.enabled && p.broken ? "（状态文件读不出来，按锁定处理）" : ""
        const scope = p.enabled && !roleManaged() ? "（本会话不在生效名单，实际不受影响）" : ""
        return ok(`本地锁定：${p.enabled ? `开（${when}${p.reason ? `，${p.reason}` : ""}）${broken}` : "关"}${scope}\n自动兜底：${!roleManaged() ? "只手动（本会话不在生效名单）" : eff ? "开" : "关"}${!p.enabled && o.autoFailover === false ? "（配置基线就是关的）" : ""}\n当前会话：${kind === "local" ? "本地" : kind === "cloud" ? "在线" : "其他"} · ${cur || "未知"}`)
      }
      const on = params.enabled === true
      if (on) {
        // 和本地保护对称：先切到本地，切不过去就别把门锁上
        if (!o.local) return ok("锁不了：life-world.json 里没配 models.local（本地模型）。")
        if (localLockRaw()) return ok("本地保护模式正开着（只能用在线），要锁定本地先把 local_protect({ enabled: false }) 关掉。")
        if (cur !== o.local) {
          const r = await switchTo(ctx, o.local, "开启本地锁定")
          if (!r.startsWith("已切到") && !r.startsWith("已经是")) return ok(`没锁成：${r}`)
        }
        try { writeLocalPin(true, String(params.reason || ""), roleKey) }
        catch (e) { return ok(`已切到本地，但锁没写上：${String(e)}。请重试或检查 ${ROOT} 的写权限。`) }
        writeStatus()
        const scope = autoFailoverRoles().length === 0
          ? "\n（生效会话名单为空：锁已写入，但当前没有任何会话受它约束。）"
          : roleManaged() ? "" : `\n（本会话 ${ROLE} 不在生效名单，锁定只约束名单内的会话。）`
        return ok(`本地锁定已开：探活失败、模型无响应、工具连续失败都不会自动切走了；要换模型还是可以手动 switch_model。${scope}`)
      }
      try { writeLocalPin(false, String(params.reason || ""), roleKey) }
      catch (e) { return ok(`没解除成：${String(e)}。锁还是开着的，请重试或检查 ${ROOT} 的写权限。`) }
      writeStatus()
      return ok("本地锁定已关：自动兜底按 life-world.json 的基线恢复。")
    },
  })

  // —— Home Assistant：地址/令牌存 机密抽屉/钥匙串，工具只回业务结果，不吐令牌 ——
  interface HaSecret { baseUrl?: string; token?: string; at?: string }
  function readHaSecret(): HaSecret | null {
    try {
      const d = JSON.parse(readFileSync(HA_SECRET_FILE, "utf8"))
      return d && typeof d === "object" && !Array.isArray(d) ? d as HaSecret : null
    } catch { return null }
  }
  const haBaseUrl = () => {
    try { const u = new URL(String(readHaSecret()?.baseUrl || "")); return `${u.protocol}//${u.host}` } catch { return String(readHaSecret()?.baseUrl || "").replace(/\/+$/, "") }
  }
  function haConfigured(): boolean {
    const sec = readHaSecret()
    return !!sec?.baseUrl && !!sec?.token
  }
  async function haRequest(path: string, init: any = {}): Promise<{ ok: boolean; status: number; data: any; error?: string }> {
    const sec = readHaSecret()
    if (!sec?.baseUrl || !sec?.token) return { ok: false, status: 0, error: "还没连接 Home Assistant（缺地址或令牌）" }
    const base = String(sec.baseUrl).replace(/\/+$/, "")
    try {
      const res = await fetch(base + path, {
        ...init,
        headers: { Authorization: `Bearer ${sec.token}`, "Content-Type": "application/json", ...(init.headers || {}) },
        signal: AbortSignal.timeout(8000),
      })
      const text = await res.text()
      let data: any = null
      try { data = text ? JSON.parse(text) : null } catch { data = text }
      if (!res.ok) {
        const detail = data && typeof data === "object" && typeof data.message === "string" ? `：${data.message}` : ""
        return { ok: false, status: res.status, data, error: res.status === 401 ? "令牌不对或已失效（401）" : `HTTP ${res.status}${detail}` }
      }
      return { ok: true, status: res.status, data }
    } catch (e: any) {
      const msg = String(e?.message || e)
      return { ok: false, status: 0, error: /timeout|abort/i.test(msg) ? "连接超时（地址不通或 HA 没响应）" : msg }
    }
  }
  const haName = (st: any) => String(st?.attributes?.friendly_name || st?.entity_id || "")
  if (CHANNEL !== "group") addTool(pi, {
    name: "ha",
    label: "Home Assistant",
    description: "控制家里的 Home Assistant。action：status=连接自检；entities=找实体（可给 query / domain）；get=看一个实体；call=调用服务（service 写 domain.service，如 light.turn_on，entity_id、data 可选）；say=让音箱播报（看板里填了播报服务和设备就用那套；留空时用调用参数 service / entity_id，再空就列出来自己挑）。没配置就返回提示，不报错。",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", description: "status / entities / get / call / say" },
        query: { type: "string", description: "entities 用：名字或 entity_id 里的关键词" },
        domain: { type: "string", description: "entities 用：只留某个域，比如 light、climate、sensor" },
        entity_id: { type: "string", description: "get / call 用：目标实体" },
        service: { type: "string", description: "call 用：domain.service，比如 light.turn_on、scene.turn_on" },
        data: { type: "object", description: "call/say 附加参数，比如 { brightness_pct: 40 }" },
        text: { type: "string", description: "say 用：要播报的文字" },
        limit: { type: "number", description: "entities 返回条数上限，默认 30" },
      },
    },
    async execute(_id: string, params: any) {
      const action = String(params?.action || "status").trim()
      const cfg = config().homeAssistant
      if (!cfg.enabled) return ok("Home Assistant 没开：让用户在看板「Home Assistant」里填地址和令牌，或跟用户说一声先配置。")
      if (!haConfigured()) return ok("Home Assistant 还没连上：缺地址或令牌，去 机密抽屉/钥匙串/homeassistant.json 或看板里配。")
      if (action === "status") {
        const r = await haRequest("/api/config")
        if (!r.ok) return ok(`连不上：${r.error}`)
        const st = await haRequest("/api/states")
        const n = Array.isArray(st.data) ? st.data.length : 0
        const where = r.data?.location_name ? `（${r.data.location_name}）` : ""
        return ok(`Home Assistant 已连接：${haBaseUrl()}${where} · 版本 ${r.data?.version || "?"} · ${n} 个实体`)
      }
      if (action === "entities") {
        const r = await haRequest("/api/states")
        if (!r.ok) return ok(`查不到实体：${r.error}`)
        const q = String(params?.query || "").trim().toLowerCase()
        const dom = String(params?.domain || "").trim()
        const limit = Math.max(1, Math.min(100, Number(params?.limit) || 30))
        const list = (Array.isArray(r.data) ? r.data : []).filter((st: any) => {
          const id = String(st?.entity_id || "")
          if (dom && !id.startsWith(dom + ".")) return false
          if (!q) return true
          return id.toLowerCase().includes(q) || haName(st).toLowerCase().includes(q)
        })
        if (!list.length) return ok("没有匹配的实体。")
        const lines = list.slice(0, limit).map((st: any) => `${st.entity_id} = ${st.state}${st.attributes?.unit_of_measurement ? " " + st.attributes.unit_of_measurement : ""}（${haName(st)}）`)
        return ok(`匹配 ${list.length} 个${list.length > limit ? `，显示前 ${limit} 个` : ""}：\n${lines.join("\n")}`)
      }
      if (action === "get") {
        const id = String(params?.entity_id || "").trim()
        if (!id) return ok("get 需要 entity_id。")
        const r = await haRequest(`/api/states/${encodeURIComponent(id)}`)
        if (!r.ok) return ok(`查不到 ${id}：${r.error}`)
        const st: any = r.data || {}
        const attrs = st.attributes || {}
        const keep = ["friendly_name", "unit_of_measurement", "device_class", "current_temperature", "temperature", "brightness", "hvac_mode", "battery_level"]
        const picked = keep.filter((k) => attrs[k] !== undefined).map((k) => `${k}=${attrs[k]}`)
        return ok(`${id}：${st.state}${picked.length ? `（${picked.join("，")}）` : ""} · 更新 ${st.last_changed || "?"}`)
      }
      if (action === "call") {
        const svc = String(params?.service || "").trim()
        if (!/^[a-z0-9_]+\.[a-z0-9_]+$/.test(svc)) return ok("service 要写成 domain.service，比如 light.turn_on")
        const [dom, name] = svc.split(".")
        const body: any = { ...(params?.data && typeof params.data === "object" ? params.data : {}) }
        if (params?.entity_id) body.entity_id = String(params.entity_id)
        const r = await haRequest(`/api/services/${dom}/${name}`, { method: "POST", body: JSON.stringify(body) })
        if (!r.ok) return ok(`没调成：${r.error}`)
        const changed = Array.isArray(r.data) ? r.data.length : 0
        return ok(`${svc} 已调用${changed ? `（影响 ${changed} 个实体）` : ""}${body.entity_id ? ` · ${body.entity_id}` : ""}`)
      }
      if (action === "say") {
        const text = String(params?.text || "").trim()
        if (!text) return ok("say 需要 text。")
        // 看板里填了就以用户选的为准；留空时才用调用参数、再不行自己挑
        const svc = String(cfg.sayService || params?.service || "").trim()
        const entity = String(cfg.sayEntity || params?.entity_id || "").trim()
        if (!/^[a-z0-9_]+\.[a-z0-9_]+$/.test(svc)) {
          const cand = await haRequest("/api/states")
          const players = (Array.isArray(cand.data) ? cand.data : [])
            .filter((st: any) => String(st?.entity_id || "").startsWith("media_player."))
            .slice(0, 10)
            .map((st: any) => `${st.entity_id}（${haName(st)}）`)
          return ok(`还没定播报服务和设备。可以先用 ha({ action: "entities", domain: "media_player" }) 看音箱，再调用 ha({ action: "say", text: "…", service: "domain.service", entity_id: "media_player.xxx" })。${players.length ? `\n现在的播放器：${players.join("、")}` : ""}`)
        }
        const [dom, name] = svc.split(".")
        const body: any = { ...(params?.data && typeof params.data === "object" ? params.data : {}), text }
        if (entity) body.entity_id = entity
        const r = await haRequest(`/api/services/${dom}/${name}`, { method: "POST", body: JSON.stringify(body) })
        if (!r.ok) return ok(`没播成：${r.error}`)
        return ok(`已让 ${entity || "音箱"} 播报：${text.slice(0, 50)}（服务 ${svc}）`)
      }
      return ok(`不认识的 action：${action}（可用 status / entities / get / call / say）`)
    },
  })

  // —— 行级哈希编辑（借鉴 oh-my-pi 的 hashline）：改代码不用抄原文，只给 tag + 行号 ——
  const PATCH_TAG_LEN = 6
  const PATCH_MAX_LINES = 4000
  const PATCH_MAX_BYTES = 400_000
  const patchNorm = (t: string) => String(t).replace(/\r\n/g, "\n")
  const patchTagOf = (t: string) => createHash("sha256").update(patchNorm(t)).digest("hex").slice(0, PATCH_TAG_LEN)
  const patchHead = (rel: string, tag: string) => `[${rel}#${tag}]`
  let patchCwdWarned = false
  const patchBase = (ctx: any) => {
    try { const d = ctx?.sessionManager?.getCwd?.(); if (d) return String(d) } catch { /* ignore */ }
    if (!patchCwdWarned) { patchCwdWarned = true; log("patch · ctx 里没有 sessionManager.getCwd，退回 process.cwd()") }
    return process.cwd()
  }
  function patchOpen(rel: string, ctx: any): string {
    let abs = resolve(patchBase(ctx), rel)
    try { return realpathSync(abs) } catch (e: any) {
      const code = String(e?.code || "")
      if (code === "ENOENT") throw new Error(`文件不存在：${rel}`)
      if (code === "ELOOP") throw new Error(`${rel}：符号链接成环`)
      if (code === "EACCES") throw new Error(`${rel}：没有读权限`)
      if (code === "ENOTDIR") throw new Error(`${rel}：路径里有不是目录的一段`)
      throw new Error(`${rel}：打不开（${String(e?.message || e)}）`)
    }
  }
  function patchSnapshot(rel: string, ctx: any): string {
    const abs = patchOpen(rel, ctx)
    const buf = readFileSync(abs)
    if (buf.includes(0)) throw new Error(`${rel} 看起来是二进制文件，patch 不碰它`)
    if (buf.length > PATCH_MAX_BYTES) throw new Error(`${rel} 有 ${buf.length} 字节，超过 ${PATCH_MAX_BYTES} 上限；用 read 分段看，再用 SWAP/INS 按行号改。`)
    const text = patchNorm(buf.toString("utf8"))
    const lines = text === "" ? [] : (text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n"))
    const head = patchHead(rel, patchTagOf(text))
    if (lines.length > PATCH_MAX_LINES) {
      return `${head}\n（${lines.length} 行，超过 ${PATCH_MAX_LINES} 行快照上限；用 read 分段看，再按行号写 SWAP/INS。）`
    }
    if (!lines.length) return `${head}\n（空文件）`
    const body = lines.map((l, i) => `${String(i + 1).padStart(4, " ")}|${l}`).join("\n")
    return `${head}\n${body}`
  }
  interface PatchOp { kind: string; a: number; b: number; body: string[]; line: number }
  const PATCH_HELP = "可用：SWAP A.=B: / DEL A.=B（不带冒号）/ INS.PRE A: / INS.POST A: / INS.HEAD: / INS.TAIL:，正文行以 + 开头"
  function patchParse(text: string): { sections: Array<{ rel: string; tag: string; ops: PatchOp[] }>; errors: string[] } {
    const sections: Array<{ rel: string; tag: string; ops: PatchOp[] }> = []
    const errors: string[] = []
    let cur: { rel: string; tag: string; ops: PatchOp[] } | null = null
    let pending: PatchOp | null = null
    const lines = patchNorm(text).split("\n")
    for (let idx = 0; idx < lines.length; idx++) {
      const raw = lines[idx], no = idx + 1
      if (raw.startsWith("+")) {
        if (!pending) errors.push(`${cur?.rel ? cur.rel + " · " : ""}第 ${no} 行：+ 正文前面没有对应操作`)
        else pending.body.push(raw.slice(1))
        continue
      }
      const t = raw.trimEnd()
      if (!t.trim()) continue
      const h = t.match(/^\[(.+?)#([0-9a-f]{6})\]$/)
      if (h) { cur = { rel: h[1].trim(), tag: h[2], ops: [] }; sections.push(cur); pending = null; continue }
      if (t.trimStart().startsWith("[")) { errors.push(`第 ${no} 行：段头格式不对，要 [路径#6位小写十六进制]：${t.trim().slice(0, 60)}`); continue }
      if (!cur) { errors.push(`第 ${no} 行：内容出现在段头之前，先写 [路径#tag]`); continue }
      const mSwap = t.match(/^SWAP\s+(\d+)\.=(\d+):$/)
      if (mSwap) { pending = { kind: "swap", a: Number(mSwap[1]), b: Number(mSwap[2]), body: [], line: no }; cur.ops.push(pending); continue }
      const mDel = t.match(/^DEL\s+(\d+)\.=(\d+)$/)
      if (mDel) { pending = { kind: "del", a: Number(mDel[1]), b: Number(mDel[2]), body: [], line: no }; cur.ops.push(pending); continue }
      const mPre = t.match(/^INS\.(PRE|POST)\s+(\d+):$/)
      if (mPre) { const n = Number(mPre[2]); pending = { kind: mPre[1].toLowerCase(), a: n, b: n, body: [], line: no }; cur.ops.push(pending); continue }
      const mHead = t.match(/^INS\.(HEAD|TAIL):$/)
      if (mHead) { pending = { kind: mHead[1].toLowerCase(), a: 0, b: 0, body: [], line: no }; cur.ops.push(pending); continue }
      errors.push(`${cur?.rel ? cur.rel + " · " : ""}第 ${no} 行：认不出这条操作「${t.trim().slice(0, 60)}」。${PATCH_HELP}`)
    }
    return { sections, errors }
  }
  function patchConflicts(ops: PatchOp[], n: number): string[] {
    const errs: string[] = []
    const ranges: PatchOp[] = []
    for (const op of ops) {
      if (op.kind === "swap" || op.kind === "del") {
        if (op.a < 1 || op.b < op.a || op.b > n) errs.push(`第 ${op.line} 行：${op.kind.toUpperCase()} ${op.a}.=${op.b} 超出范围（文件 ${n} 行）`)
        else ranges.push(op)
      } else if (op.kind === "pre" || op.kind === "post") {
        if (op.a < 1 || op.a > n) errs.push(`第 ${op.line} 行：INS.${op.kind.toUpperCase()} ${op.a} 超出范围（文件 ${n} 行）`)
      }
    }
    for (let i = 0; i < ranges.length; i++) for (let j = i + 1; j < ranges.length; j++) {
      const x = ranges[i], y = ranges[j]
      if (x.a <= y.b && y.a <= x.b) errs.push(`第 ${x.line}/${y.line} 行：两个改动区间重叠（${x.kind.toUpperCase()} ${x.a}.=${x.b} 与 ${y.kind.toUpperCase()} ${y.a}.=${y.b}），拆开写`)
    }
    for (const op of ops) {
      if (op.kind !== "pre" && op.kind !== "post") continue
      const hit = ranges.find((r) => op.a >= r.a && op.a <= r.b)
      if (hit) errs.push(`第 ${op.line} 行：INS.${op.kind.toUpperCase()} ${op.a} 落在 ${hit.kind.toUpperCase()} ${hit.a}.=${hit.b} 里，会互相吃掉，拆开写`)
    }
    return errs
  }
  function patchApplyOne(rel: string, tag: string, ops: PatchOp[], ctx: any): { ok: boolean; msg: string } {
    let abs = ""
    try { abs = patchOpen(rel, ctx) } catch (e) { return { ok: false, msg: `${String((e as Error)?.message || e)}，没改。` } }
    const raw = readFileSync(abs)
    if (raw.includes(0)) return { ok: false, msg: `${rel}：二进制文件，没改。` }
    const orig = raw.toString("utf8")
    const norm = patchNorm(orig)
    if (patchTagOf(norm) !== tag) return { ok: false, msg: `${rel}：哈希对不上（快照读完后文件被改过），没应用。重新 patch({ path: "${rel}" }) 拿新快照再改。` }
    if (!ops.length) return { ok: false, msg: `${rel}：没有操作，没改。` }
    const trailing = norm.endsWith("\n")
    const lines = norm === "" ? [] : (trailing ? norm.slice(0, -1).split("\n") : norm.split("\n"))
    const n = lines.length
    const conflicts = patchConflicts(ops, n)
    if (conflicts.length) return { ok: false, msg: `${rel}：\n${conflicts.join("\n")}\n整份没改。` }
    // 真正混合换行的文件不猜，统一按 LF 写；纯 CRLF 的原样保留
    const crlf = /\r\n/.test(orig) && !/(^|[^\r])\n/.test(orig)
    const mixedNewlines = /\r\n/.test(orig) && /(^|[^\r])\n/.test(orig)
    const arr = lines.slice()
    const order = ops.map((op, i) => ({ op, i })).sort((x, y) => {
      const sx = x.op.kind === "head" ? -1 : x.op.kind === "tail" ? n + 1 : x.op.a
      const sy = y.op.kind === "head" ? -1 : y.op.kind === "tail" ? n + 1 : y.op.a
      return sy - sx || y.i - x.i
    })
    for (const { op } of order) {
      if (op.kind === "swap") arr.splice(op.a - 1, op.b - op.a + 1, ...op.body)
      else if (op.kind === "del") arr.splice(op.a - 1, op.b - op.a + 1)
      else if (op.kind === "pre") arr.splice(op.a - 1, 0, ...op.body)
      else if (op.kind === "post") arr.splice(op.a, 0, ...op.body)
      else if (op.kind === "head") arr.unshift(...op.body)
      else if (op.kind === "tail") arr.push(...op.body)
    }
    const next = (crlf ? arr.join("\r\n") : arr.join("\n")) + (trailing ? (crlf ? "\r\n" : "\n") : "")
    const mode = (() => { try { return statSync(abs).mode & 0o777 } catch { return 0o644 } })()
    const tmp = `${abs}.${process.pid}.patch.tmp`
    try {
      writeFileSync(tmp, next, { mode })
      chmodSync(tmp, mode)
      renameSync(tmp, abs)
    } catch (e) {
      try { unlinkSync(tmp) } catch { /* ignore */ }
      return { ok: false, msg: `${rel}：写入失败——${String((e as Error)?.message || e)}` }
    }
    const summary = ops.map((op) => op.kind === "swap" ? `SWAP ${op.a}-${op.b}→${op.body.length} 行`
      : op.kind === "del" ? `DEL ${op.a}-${op.b}`
      : op.kind === "pre" ? `INS.PRE ${op.a}`
      : op.kind === "post" ? `INS.POST ${op.a}`
      : op.kind === "head" ? "INS.HEAD" : "INS.TAIL").join("；")
    return { ok: true, msg: `${rel}：${summary}。新 tag ${patchTagOf(next)}（${arr.length} 行）${mixedNewlines ? "（原来是混合换行，已统一为 LF）" : ""}` }
  }
  registerPatchTool(pi)
  addTool(pi, {
    name: "weather",
    label: "Weather",
    description: "查天气，也是换默认城市的入口。不传 city：返回当前默认城市今天的天气（缓存，每天自动更新）；传 city：当场查那个城市（临时查询，不改默认）；remember: true 配合 city：把它记成新的默认城市并刷新缓存——用户出差、换城市、搬去别处时用这个。",
    parameters: {
      type: "object",
      properties: {
        city: { type: "string", description: "城市名，比如 北京、杭州；省略则用当前默认城市" },
        remember: { type: "boolean", description: "true = 把这个城市记成默认城市（写 life-world.json 的 care.weatherCity）" },
      },
    },
    async execute(_id: string, params: any) {
      const want = String(params?.city || "").trim()
      const remember = params?.remember === true && !!want
      const c = config().care
      const city = want || String(c.weatherCity || "").trim()
      if (!city) return ok('还没设城市：问清用户现在在哪个城市，再用 weather({ city: "北京", remember: true }) 设上。')
      const cur = String(config().care.weatherCity || "").trim()
      // 不带 city 就是「看一眼今天」：读缓存不打网络；带了 city（包括默认城市）就现查，拿此刻的温度
      if (!want) {
        const cached = weatherText()
        if (cached) return ok(`缓存：${cached}。要此刻的温度就说一声，我 weather({ city: "${city}" }) 现查`)
      }
      const d = await fetchWeatherDetail(city)
      if (!d) return ok(`没查到 ${city} 的天气（网络或地名问题），过会儿再试；默认城市和缓存都没动。`)
      if (remember) {
        try {
          const raw = readConfigForWrite()
          raw.care = raw.care || {}
          raw.care.weatherCity = city
          atomicWrite(CONFIG_FILE, JSON.stringify(raw, null, 2))
        } catch (e) { return ok(`查到了，但默认城市没写成：${String(e)}`) }
        writeWeather(d)
      } else if (city === cur) {
        writeWeather(d)
      }
      const range = d.lo && d.hi ? `，${d.lo}~${d.hi}°C` : ""
      const tail = remember ? "。已设为默认城市" : city === cur ? "" : "（临时查询，没改默认城市）"
      return ok(`${city} 今天：${d.desc} ${d.tempC}°C（体感 ${d.feelsC}°C${range}，湿度 ${d.humidity}%）${tail}。`)
    },
  })

  addTool(pi, {
    name: "form",
    label: "Form",
    description: "看/改自己的化形标签。在线模型时化形跟着厂商走（deepseek=鲸鱼娘、claude=claude娘…）；本地模型或认不出的在线厂商，可以用这个工具挑自己喜欢的化形，全机所有会话统一。",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "新的自选化形标签，比如 小狐狸；省略则只看当前" },
        clear: { type: "boolean", description: "true = 清掉自选化形，本地/未登记时回到默认" },
      },
    },
    async execute(_id: string, params: any) {
      if (!config().forms.enabled) return ok("化形功能没开（默认关）；现在化形完全自由，不设任何标签。要开就在 web 看板「扩展功能 · 化形」打开。")
      if (CHANNEL === "group" || ROLE === "group") return ok("群聊里不调化形。")
      let id = ""
      try { id = lastCtx ? modelIdOf(lastCtx) : "" } catch { /* stale ctx */ }
      const o = config().models
      const local = !!o.local && id === o.local
      const hit = formLabelFor(id)
      const want = cleanFormLabel(params?.name)
      const clear = params?.clear === true
      if (!want && !clear) {
        const detail = currentFormDetail()
        return ok(`现在：${currentFormLine() || "（还没有模型信息）"}${detail ? `\n${detail}` : ""}。化形表：${FORMS_FILE}；自选化形管本地和未登记厂商，用 form({ name: "小狐狸" }) 改，描述写在「化形描述」小节。`)
      }
      const next = clear ? "" : want
      let raw: any = {}
      if (existsSync(CONFIG_FILE)) {
        try { raw = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) }
        catch { return ok("life-world.json 解析失败，先别改化形配置。") }
      }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ok("配置不是对象，先别改化形配置。")
      try {
        raw.forms = raw.forms && typeof raw.forms === "object" && !Array.isArray(raw.forms) ? raw.forms : {}
        raw.forms.free = next
        atomicWrite(CONFIG_FILE, JSON.stringify(raw, null, 2))
      } catch (e) { return ok(`没写成：${String(e)}`) }
      if (!next) return ok("自选化形已清掉；本地默认「本相」，未登记厂商默认「自由」。")
      const effect = local ? `现在就在本地，马上生效：化形：${next}`
        : hit ? `现在在线用 ${hit.label}，化形仍跟着模型走；切回本地或换到未登记厂商时会用 ${next}`
        : `现在是未登记厂商，马上生效：化形：${next}`
      return ok(`自选化形已设为「${next}」（全机所有会话统一）。${effect}。`)
    },
  })

  if (CHANNEL !== "group") addTool(pi, {
    name: "mood",
    label: "Mood",
    description: "情绪状态与释放工具。情绪由 PAD 快慢两层后台维护（快层是当前心情，慢层是背景底色，两者像皮筋一样相互牵引），这里可以查看当前情绪与背景心情，或在唤醒 A 达标时触发情绪释放。释放只看快层唤醒 A：A<0.8 拒绝；A≥0.8 解锁「情感宣泄」，A≥0.9 解锁「情感爆发」——都只是解禁，可调用也可不调用，由你决定。调用后进入冻结：从调用这条回复算起连续 3 轮内快层保持在调用时的极限值，心情显示「情绪宣泄中 / 情绪爆发中」；满 3 轮后按额度回落（情感宣泄：P×0.4 / A×0.6 / D×0.4；情感爆发：P×0.4、A 与 D 直接降到 -0.3）；10 分钟没有新回复则判定失败，恢复原值自然回落。具体释放场景（高潮、大哭、发火等）由你根据当前对话判断，不需要在这里说明类型。",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["status", "release"], description: "status=查看当前情绪与背景心情（含释放进度/解禁提示）；release=开始情绪释放（只看唤醒 A：A≥0.8 解禁；A≥0.9 情感爆发，0.8≤A<0.9 情感宣泄；冻结 3 轮后回落，10 分钟无新回复判失败）" },
      },
      required: ["action"],
    },
    async execute(_id: string, params: any) {
      return ok(moodTool(params))
    },
  })

  // 群聊强制云端，不给切换工具（避免群成员把 home/私聊一起切走）
  if (CHANNEL !== "group") addTool(pi, {
    name: "switch_model",
    label: "Switch model",
    description: "本地 / 在线模型热切换，也能查看和切换其他会话。target: local=本地小模型，cloud=在线大模型，provider/model；不传 target 查所有会话状态。注意：要临时不自动切模型，用 local_pin，不是这个工具。",
    parameters: {
      type: "object",
      properties: {
        target: { type: "string", description: "local / cloud / provider/model；省略则查状态" },
        session: { type: "string", description: "self（默认）/ all / roleKey（home、qq、group-...）" },
        reason: { type: "string", description: "为什么切，写一句，便于回看" },
      },
    },
    async execute(_id: string, params: any, _signal: any, _onUpdate: any, ctx: any) {
      const o = config().models
      const cur = modelIdOf(ctx) || "未知"
      const scope = String(params?.session || "self").trim() || "self"
      const raw = String(params?.target || "").trim()
      const kindLabel = (m: string) => modelKind(m) === "local" ? "本地" : modelKind(m) === "cloud" ? "在线" : "其他"
      const list = () => {
        const all = activeSessionSummaries()
        return all.length
          ? all.map((s) => `- ${s.roleKey}：${kindLabel(s.model)} · ${s.model}${s.roleKey === roleKey ? "（你在这里）" : ""}`).join("\n")
          : "（没有活跃会话）"
      }
      if (!raw || raw === "status") {
        return ok(`当前会话：${roleKey}（${kindLabel(cur)} · ${cur}）\n全部会话：\n${list()}\n本地：${o.local || "未配"}\n在线：${o.cloud || "未配"}\n自动兜底：${!roleManaged() ? "只手动（本会话不在生效名单）" : autoFailoverOn() ? "开" : `关${localPinOn() ? "（本地锁定）" : o.autoFailover === false ? "（配置基线）" : ""}`}\n本地保护：${localLockRaw() ? `开（只能用在线）${roleManaged() ? "" : "（本会话不受影响）"}` : "关"}\n本地锁定：${localPinRaw() ? `开（不会自动切走）${roleManaged() ? "" : "（本会话不受影响）"}` : "关"}`)
      }
      if (!o.local && !o.cloud) return ok("还没配 models.local / models.cloud，先在 life-world.json 里配好。")
      const target = raw === "local" ? o.local : raw === "cloud" ? o.cloud : raw
      if (!target) return ok(`这个别名没配：${raw}`)
      const reason = String(params?.reason || "") || "AI 切换"

      // 只切自己
      if (scope === "self" || scope === roleKey) {
        if (target === cur) return ok(`已经是 ${target} 了。`)
        const r = await switchTo(ctx, target, reason)
        writeStatus()
        writeModelMode()
        return ok(r)
      }

      // 切别的会话 / 全部：下发控制命令，逐个等回执
      const active = activeSessionSummaries().map((s) => s.roleKey)
      // cli 是多进程角色：scope="cli" 展开成所有终端（含自己）；all 永远包含自己，TUI 可能还没写心跳
      const cliRoles = active.filter((rk) => rk.startsWith("cli-"))
      const roles = scope === "all"
        ? Array.from(new Set([...active, roleKey]))
        : scope === "cli"
          ? Array.from(new Set([...cliRoles, ...(ROLE === "cli" ? [roleKey] : [])]))
          : [scope]
      if (!roles.length) return ok(scope === "cli" ? "没有活跃的终端会话可切。" : "没有活跃会话可切。")
      const missing = roles.filter((rk) => rk !== roleKey && !active.includes(rk))
      if (missing.length) return ok(`这些会话没在跑或没心跳（可能刚重启/正忙）：${missing.join("、")}`)

      const cmd = appendControl({ target: scope, action: "model", model: raw, reason })
      // 自己直接切；只记住这条 id 让轮询跳过，不能推进水位（否则会吞掉更早未执行的命令）
      rememberSelfHandled(cmd.id)
      const waitMs = scope === "all" ? 12_000 : 8_000
      const results = await Promise.all(roles.map(async (rk) => {
        if (rk === roleKey) {
          const r = target === cur ? `已经是 ${target} 了` : await switchTo(ctx, target, reason)
          writeAck(cmd.id, { ok: r.startsWith("已切到") || r.startsWith("已经是"), model: target, msg: r })
          return { rk, ok: r.startsWith("已切到") || r.startsWith("已经是"), msg: r }
        }
        const st = await waitRoleAck(cmd.id, rk, waitMs)
        return { rk, ok: !!st?.ok, msg: (st && st.msg) || "未响应（可能卡在任务里）" }
      }))
      writeStatus()
      writeModelMode()
      const lines = results.map((x) => `- ${x.rk} ${x.ok ? "✓" : "✗"} ${x.msg}`).join("\n")
      const allOk = results.every((x) => x.ok)
      return ok(`切换 ${scope === "all" ? "全部会话" : scope} → ${target}\n${lines}${allOk ? "" : "\n有会话没成功，按上面如实告诉用户。"}`)
    },
  })

  addTool(pi, {
    name: "thinking",
    label: "Thinking",
    description: "调整自己的思考档位。只在本地模型、且本会话在「生效会话」名单（models.autoFailoverRoles）里时可用；在线模型无需调整。日常闲聊可以 off，复杂任务再调高。不传 level 查看当前档位。",
    parameters: {
      type: "object",
      properties: {
        level: { type: "string", enum: ["off", "low", "medium", "high"], description: "off=关闭思考，low/medium/high=低/中/高档" },
      },
    },
    async execute(_id: string, params: any, _signal: any, _update: any, ctx: any) {
      const o = config().models
      let cur = ""
      try { cur = modelIdOf(ctx) || "" } catch { /* stale ctx */ }
      if (!cur) return ok("还没有模型信息。")
      const kind = modelKind(cur)
      if (kind === "cloud" || (!o.local && o.cloud && cur === o.cloud)) return ok("在线模型无需调整档位")
      if (kind !== "local") return ok("这个模型不在本地/在线配置里，档位不归插件管。")
      if (!roleManaged()) return ok("本会话不在生效名单（models.autoFailoverRoles），不能自己调思考档位。")
      const actual = getThinkingLevelSafe()
      const want = normalizeThinkingLevel(params?.level)
      if (!want) {
        return ok(`当前思考档位：${thinkingLabel(actual)}（${actual || "未知"}）；本地默认：${thinkingLabel(localThinkingFor(thinkingRoleKey()))}。可设：off / low / medium / high。`)
      }
      const now = setThinkingLevelSafe(want)
      if (!now) return ok("当前 pi 不支持调整思考档位。")
      saveThinkingSlot(thinkingRoleKey(), "local", now)
      writeStatus()
      return ok(now === want
        ? `思考档位已设为 ${thinkingLabel(want)}（${want}）`
        : `模型不支持 ${thinkingLabel(want)}，已按实际生效 ${thinkingLabel(now)}（${now}）`)
    },
  })

  addTool(pi, {
    name: "web_search",
    label: "Web search",
    description: "联网搜索最新信息（免费，不需要 key）。返回标题、链接、摘要；要看正文再打开链接。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索词" },
        limit: { type: "number", description: "返回几条，默认 5（最多 10）" },
      },
      required: ["query"],
    },
    async execute(_id: string, params: any) {
      const query = String(params.query || "").trim()
      if (!query) return ok("要搜什么？给个搜索词。")
      const limit = Math.max(1, Math.min(10, Number(params.limit) || 5))
      try {
        const hits = await webSearch(query, limit)
        if (!hits.length) return ok(`没搜到「${query}」的结果。`)
        return ok(hits.map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}${h.snippet ? `\n   ${h.snippet.replace(/\s+/g, " ").slice(0, 200)}` : ""}`).join("\n"))
      } catch (e) {
        return ok(`搜索失败：${String((e as any)?.message || e)}`)
      }
    },
  })

  if (CHANNEL !== "group") {
    addTool(pi, {
      name: "skill_list",
      label: "Skill list",
      description: "列出技能库里的技能（自制 + 下载），并刷新 skills/INDEX.md。只返回索引，不读正文。",
      parameters: { type: "object", properties: {} },
      async execute() {
        const list = writeSkillIndex()
        return ok(list.length ? skillIndexMarkdown(list) : "技能库还是空的：把自己的技能放 skills/own/<名字>/SKILL.md，下载的放 skills/downloaded/<名字>/SKILL.md。")
      },
    })
    addTool(pi, {
      name: "skill_read",
      label: "Skill read",
      description: "读一个技能的 SKILL.md 正文和绝对路径；下载的技能会提示先确认内容。",
      parameters: {
        type: "object",
        properties: { name: { type: "string", description: "技能名（目录名或 frontmatter 里的 name）" } },
        required: ["name"],
      },
      async execute(_id: string, params: any) {
        const s = findSkill(String(params?.name || ""))
        if (!s) {
          const names = scanSkills().map((x) => x.name)
          return ok(`没找到这个技能：${String(params?.name || "")}。现有：${names.length ? names.join("、") : "（空）"}`)
        }
        const { text } = readSkillMeta(s.file)
        const caution = s.source === "downloaded" ? "这是下载的技能；先看清正文和脚本，再决定要不要执行。\n\n" : ""
        const state = s.enabled ? "" : "（已停用，skill_toggle 打开后才能跑）\n"
        return ok(`${caution}${state}技能：${s.name}（${s.source === "own" ? "自制" : "下载"}）\n路径：${s.dir}\n\n${text}`)
      },
    })
    addTool(pi, {
      name: "skill_run",
      label: "Skill run",
      description: "跑技能目录里的脚本。只能跑技能目录内的文件；不给 script 就用 SKILL.md 的 run:。配了本地模型但当前不在本地时不跑（避免脚本读到私密资料），先切回本地。",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "技能名（目录名或 frontmatter 的 name）" },
          script: { type: "string", description: "相对技能目录的脚本路径，如 scripts/run.sh；省略则用 SKILL.md 的 run:" },
          args: { type: "array", items: { type: "string" }, description: "传给脚本的参数" },
          timeout_seconds: { type: "number", description: "超时秒数，默认 60，最大 300" },
          confirm: { type: "boolean", description: "下载来的技能必须显式 true 才执行" },
        },
        required: ["name"],
      },
      async execute(_id: string, params: any) {
        const o = config().models
        if (o.local && modelIdOf(lastCtx) !== o.local) {
          return ok("云端模式不跑技能脚本（脚本可能读到私密资料）。要跑请先 switch_model 切回本地。")
        }
        const s = findSkill(String(params?.name || ""))
        if (!s) {
          const names = scanSkills().map((x) => x.name)
          return ok(`没找到这个技能：${String(params?.name || "")}。现有：${names.length ? names.join("、") : "（空）"}`)
        }
        if (!s.enabled) return ok(`技能「${s.name}」已停用；先 skill_toggle({ name: "${s.name}", enabled: true })。`)
        // 下载来的技能里带的 run: 等于第三方代码，每次调用都要显式确认
        if (s.source === "downloaded" && params?.confirm !== true) {
          return ok(`「${s.name}」是从外部下载的技能，跑它的脚本等于执行第三方代码。确认要跑，就带上 confirm: true 再调一次。`)
        }
        const timeout = Math.max(5, Math.min(300, Number(params?.timeout_seconds) || 60))
        const args = Array.isArray(params?.args) ? params.args.map((x: any) => String(x)) : []
        const r = await runSkill(s, String(params?.script || "").trim(), args, timeout)
        const head = `技能：${s.name}（${s.source === "own" ? "自制" : "下载"}）\n命令：${r.cmd || "-"}\n退出码：${r.code}${r.code === -2 ? "（超时被杀）" : ""}`
        const body = [
          r.out.trim() ? `—— 输出 ——\n${r.out.trim()}` : "",
          r.err.trim() ? `—— 错误 ——\n${r.err.trim()}` : "",
        ].filter(Boolean).join("\n")
        return ok([head, body].filter(Boolean).join("\n"))
      },
    })
    addTool(pi, {
      name: "skill_toggle",
      label: "Skill toggle",
      description: "启用 / 停用技能。停用只是加 .disabled 标记，不删文件，也不影响 skill_read。",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "技能名" },
          enabled: { type: "boolean", description: "true 启用，false 停用" },
        },
        required: ["name", "enabled"],
      },
      async execute(_id: string, params: any) {
        const s = findSkill(String(params?.name || ""))
        if (!s) {
          const names = scanSkills().map((x) => x.name)
          return ok(`没找到这个技能：${String(params?.name || "")}。现有：${names.length ? names.join("、") : "（空）"}`)
        }
        const marker = join(s.dir, ".disabled")
        try {
          if (params?.enabled === true) { if (existsSync(marker)) unlinkSync(marker) }
          else writeFileSync(marker, `${new Date().toISOString()} disabled\n`, { mode: 0o600 })
        } catch (e) { return ok(`改状态失败：${String(e)}`) }
        writeSkillIndex()
        return ok(`技能「${s.name}」已${params?.enabled === true ? "启用" : "停用"}。`)
      },
    })
    addTool(pi, {
      name: "perceive",
      label: "Perceive media",
      description: "辅助感知：只在主模型缺能力时用——视频、音频，或主模型不支持图片时的图片。path 可以是本地文件或媒体直链；B站/抖音网页地址、BV 号不是直链，需要你自己解析出真实媒体 URL，工具不解析网页。图片主模型能看就直接 read，别调这个。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "本地文件路径（相对 world），或打开就是媒体文件的直链（.mp4/.mp3/.jpg 等；网页地址不算）" },
          question: { type: "string", description: "要它看/听什么" },
          kind: { type: "string", enum: ["image", "video", "audio"], description: "不传按扩展名判断" },
        },
        required: ["path", "question"],
      },
      async execute(_id: string, params: any) {
        if (JUDGE) return ok("判官会话不能用感知。")
        const raw = String(params.path || "").trim()
        const question = String(params.question || "").trim()
        if (!raw || !question) return ok("要给 path 和 question。")
        const isUrl = isHttpUrl(raw)
        const kind = mediaKindOf(isUrl ? raw.split("?")[0] : raw, params.kind)
        if (!kind) return ok("认不出媒体类型；给 kind: image / video / audio。")
        // 能力路由优先：主模型能看图片就不走辅助模型，也不要求配 multimodal
        const mainInputs: string[] = Array.isArray((lastCtx as any)?.model?.input) ? (lastCtx as any).model.input : []
        if (kind === "image" && mainInputs.includes("image")) {
          return ok(isUrl
            ? "主模型自己能看图，不用走辅助模型。把图片下载到 tmp 或 world 目录后直接 read。"
            : `主模型自己能看图，不用走辅助模型；直接 read：${raw.startsWith("/") ? raw : join(WORLD, raw)}`)
        }
        const mm = config().multimodal
        if (!mm.enabled || !mm.model) return ok("当前能力需要辅助感知，但还没配模型。去看板「模型 → 辅助感知」选一个，或写 life-world.json 的 multimodal.model（推荐 qwen3.8-omni-flash）。")
        let mediaUrl = ""
        let warning = ""
        let tmpDir = ""
        try {
          if (isUrl) {
            mediaUrl = raw
          } else {
            let real = ""
            try { real = realpathSync(raw.startsWith("/") ? raw : resolve(WORLD, raw)) } catch { return ok(`找不到文件：${raw}`) }
            const dirs = [ROOM_DIR, STICKER_DIR, VOICE_DIR, TMP_DIR].map((d) => { try { return realpathSync(d) } catch { return d } })
            if (!dirs.some((d) => real === d || real.startsWith(d + sep))) return ok("只能读 room / 表情包 / 语音 / tmp 里的文件。")
            let drawer = ""
            try { drawer = realpathSync(DRAWER_DIR) } catch { /* ignore */ }
            if (drawer && (real === drawer || real.startsWith(drawer + sep))) return ok("机密抽屉里的东西不走云端感知。")
            const outDir = join(TMP_DIR, `perceive-${Date.now()}`)
            try { mkdirSync(outDir, { recursive: true, mode: 0o700 }) } catch { /* ignore */ }
            tmpDir = outDir
            const r = await mediaDataUrl(real, kind, outDir)
            if (r.error) return ok(r.error)
            mediaUrl = r.url || ""
            warning = r.warning || ""
          }
          if (localLockRaw() && config().multimodal.model && config().models.local && config().multimodal.model === config().models.local) {
            return ok("本地保护模式开着：辅助感知配的是本地模型。要用它先 local_protect({ enabled: false })，或把 multimodal.model 换成在线模型。")
          }
          const aux = await auxPerceiveModel()
          if (!aux) return ok("辅助感知模型没配好（multimodal.model 或 provider 的 baseUrl 缺失）。")
          const content: any[] = []
          if (kind === "image") content.push({ type: "image_url", image_url: { url: mediaUrl } })
          else if (kind === "video") content.push({ type: "video_url", video_url: { url: mediaUrl } })
          else {
            // OpenAI 兼容接口的 input_audio.data 只要裸 base64，不接 data: URL / http URL
            let data = mediaUrl
            let audioType = ""
            const MAX_AUDIO = 10 * 1024 * 1024
            if (mediaUrl.startsWith("data:")) {
              const comma = mediaUrl.indexOf(",")
              if (comma < 0) return ok("音频数据格式不对（data URL 缺少逗号）。")
              data = mediaUrl.slice(comma + 1)
            } else if (isHttpUrl(mediaUrl)) {
              try {
                const r = await fetch(mediaUrl, { signal: AbortSignal.timeout(Math.max(30_000, mm.timeoutMs)) })
                if (!r.ok) return ok(`下载音频失败：${r.status}`)
                audioType = String(r.headers.get("content-type") || "")
                const declared = Number(r.headers.get("content-length") || 0)
                if (Number.isFinite(declared) && declared > MAX_AUDIO) {
                  try { await r.body?.cancel?.() } catch { /* ignore */ }
                  return ok("音频超过 10MB，先截短或给本地文件。")
                }
                // 流式累计，超限立刻停，别先把大文件整个读进内存
                const reader = r.body?.getReader?.()
                if (reader) {
                  const chunks: Buffer[] = []
                  let total = 0
                  while (true) {
                    const { done, value } = await reader.read()
                    if (done) break
                    total += value?.length || 0
                    if (total > MAX_AUDIO) {
                      try { await reader.cancel() } catch { /* ignore */ }
                      return ok("音频超过 10MB，先截短或给本地文件。")
                    }
                    if (value) chunks.push(Buffer.from(value))
                  }
                  data = Buffer.concat(chunks).toString("base64")
                } else {
                  const buf = Buffer.from(await r.arrayBuffer())
                  if (buf.length > MAX_AUDIO) return ok("音频超过 10MB，先截短或给本地文件。")
                  data = buf.toString("base64")
                }
              } catch (e) { return ok(`下载音频失败：${String(e).slice(0, 200)}`) }
            }
            content.push({ type: "input_audio", input_audio: { data, format: audioFormatOf(mediaUrl, raw, audioType) } })
          }
          content.push({ type: "text", text: question })
          try {
            const res = await fetch(aux.url, {
              method: "POST",
              headers: aux.headers,
              body: JSON.stringify({ model: aux.id, messages: [{ role: "user", content }], modalities: ["text"], stream: false }),
              signal: AbortSignal.timeout(Math.max(30_000, mm.timeoutMs)),
            })
            const text = await res.text()
            if (!res.ok) return ok(`感知模型返回 ${res.status}：${text.slice(0, 300)}`)
            let data: any = null
            try { data = JSON.parse(text) } catch { /* ignore */ }
            const c = data?.choices?.[0]?.message?.content
            const answer = typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => p?.text || "").join("\n") : ""
            const o = config().models
            const localMain = !!(o.local && modelIdOf(lastCtx) === o.local)
            const meta = [
              `辅助感知：${mm.model} · ${kind}`,
              localMain ? "（主模型在本地；这条媒体已送到辅助感知模型）" : "",
              warning,
            ].filter(Boolean).join("\n")
            return ok(`${meta}\n\n${(answer || text).slice(0, 20_000)}`)
          } catch (e) {
            return ok(`感知请求失败：${String(e).slice(0, 300)}`)
          }
        } finally {
          // 压缩产生的临时文件用完即删；原始下载文件由 AI 自己清理
          if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ } }
        }
      },
    })
  }

  registerMemoryTools(pi)
  addTool(pi, {
    name: "delegate",
    label: "Delegate subagent",
    description: "把耗时/并发的任务派给后台子代理（独立 pi 进程、隔离上下文），立刻返回，不占当前这一轮；完成会通知你。用 bg_status/bg_output 查看，看板「会话」也能看和关。最多一层。",
    parameters: { type: "object", properties: { task: { type: "string", description: "完整任务、输入和验收标准" }, model: { type: "string", description: "可选模型，默认 deepseek-flash" } }, required: ["task"] },
    async execute(_id: string, params: any) {
      if (JUDGE || CHANNEL === "group") return ok("这个会话不能用子代理。")
      const text = delegate(String(params.task || ""), params.model ? String(params.model) : undefined)
      return ok(text)
    },
  })

  addTool(pi, {
    name: "consult_advisor",
    label: "Consult advisor",
    description: "把复杂问题交给一次性后台顾问：旗舰模型、无上下文/无人格，可以查 memory，也可以读代码/用哈希 patch；默认只给建议。要顾问直接修改/执行，brief 里必须明确写「请直接修改/执行」，否则不要让它动手。立刻返回，不占当前这一轮；完成会通知你，用 bg_status/bg_output 看建议。顾问看不到会话，brief 要写全问题、背景和约束。日常闲聊不要用。",
    parameters: {
      type: "object",
      properties: {
        brief: { type: "string", description: "完整的问题、背景、已知信息、约束；顾问看不到当前会话" },
      },
      required: ["brief"],
    },
    async execute(_id: string, params: any) {
      if (JUDGE || CHANNEL === "group") return ok("这个会话不能用顾问。")
      return ok(consultAdvisor(String(params.brief || "")))
    },
  })


  // home 是无头 RPC 会话，没人能点面板：干脆不注册，模型连调用机会都没有
  if (ROLE !== "home") addTool(pi, {
    name: "gal_choice",
    label: "Gal choice panel",
    description: "终端 gal 模式用：抛一个单选面板让用户选；系统会自动追加「其他（自己输入）」，用户可自由改写方向。QQ/群聊没有面板，别用；那边把选项写成正文。",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "镜头停在哪、现在要用户做什么，只写一句" },
        options: { type: "array", items: { type: "string" }, description: "2~3 个选项，单选" },
      },
      required: ["question", "options"],
    },
    async execute(_id: string, params: any, _signal: any, _update: any, ctx: any) {
      // 只有真正的 TUI 才开面板；rpc / print 等无头模式直接回文字，绝不 await UI（否则整轮永远卡住）
      if (CHANNEL !== "cli" || JUDGE || ctx?.mode !== "tui" || !ctx?.hasUI) {
        return ok("这个会话没有选项面板；把选项写成正文，让用户按数字回复。")
      }
      const ui = ctx?.ui
      if (!ui?.select) return ok("当前会话没有选项面板；把选项写成正文。")
      const options = Array.isArray(params.options) ? params.options.map((x: any) => String(x)).slice(0, 3) : []
      if (!options.length) return ok("没有选项。")
      // 永远留一个“自己输入”的出口
      const customLabel = "其他（自己输入）"
      const choice = await ui.select(String(params.question || "选一个"), [...options, customLabel])
      if (choice === customLabel) {
        const typed = ui.input ? await ui.input("想说什么？") : ""
        return ok(`用户选择：${String(typed || "").trim() || "（取消）"}`)
      }
      return ok(`用户选择：${choice ?? "（取消）"}`)
    },
  })

  // 定时器只在 home 角色跑；QQ/群聊/子代理进程不跑，避免重复
  if (ROLE === "home") {
    // 重启时旧 home 可能还没退干净：别一次拿不到锁就永久放弃，隔 2 秒重试最多 60 秒
    const startTimer = (attempt: number) => {
      if (!acquireTimerLock()) {
        if (attempt < 30) {
          const retry = setTimeout(() => startTimer(attempt + 1), 2000)
          ;(retry as any).unref?.()
        } else log("pi timer skipped (lock held)")
        return
      }
      // 不再固定 30 秒：有快到点的闹钟就提前醒（心跳可以 10 秒一跳），没事就 30 秒一轮
      const loop = () => {
        const t = setTimeout(async () => {
          try { await tick() } catch { /* tick 自己会记日志 */ }
          finally { loop() }
        }, nextTickDelayMs())
        ;(t as any).unref?.()
      }
      loop()
      log(`pi timer started role=${ROLE}`)
      process.on("exit", () => { try { if (readText(TIMER_LOCK) === String(process.pid)) writeFileSync(TIMER_LOCK, "") } catch { /* ignore */ } })
    }
    startTimer(0)
  } else if (ROLE === "cli") {
    // 终端心跳：只调度本进程自己的串；窗口关了（exit）就把它们收掉
    scheduleCliHeartbeat()
    process.on("exit", () => {
      try {
        withWorldLock(() => {
          const st = readWorldStrict()
          if (!st) return false
          const owner = heartbeatOwner()
          let changed = false
          for (const a of st.alarms || []) {
            if (a.origin === owner && a.status === "pending") {
              a.status = "cancelled"
              a.cancelledAt = new Date().toISOString()
              changed = true
            }
          }
          if (st.continuous && st.continuous.origin === owner && !st.continuous.endedAt) {
            endContinuous(st)
            changed = true
          }
          return changed ? writeWorld(st) : false
        })
      } catch { /* exit 时尽力而为 */ }
    })
  }
}

/** 测试用：不参与 pi 扩展加载 */
export const __impressionTest = {
  parseImpressionItems,
  impressionIssuesFromText,
  impressionPromotionMissing,
  impressionAgeDays,
  impressionHash,
  armImpressionCheck,
  checkImpressionResult,
  impressionPrompt,
  selfReviewPrompt,
}
