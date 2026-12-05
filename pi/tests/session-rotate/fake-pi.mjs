#!/usr/bin/env node
// 假 pi --mode rpc：只够测会话轮换——记录每次启动用的 sessionFile，应答 get_state 和 prompt
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = process.env.LIFE_WORLD_ROOT || process.cwd()
const SESSION_DIR = join(ROOT, "pi-sessions")
const LOG = process.env.FAKE_PI_LOG || join(ROOT, "fake-pi.log")
mkdirSync(SESSION_DIR, { recursive: true })

const argv = process.argv.slice(2)
let sessionFile = ""
const si = argv.indexOf("--session")
if (si >= 0) sessionFile = argv[si + 1] || ""
if (!sessionFile) sessionFile = join(SESSION_DIR, `fake-${process.pid}-${Date.now()}.jsonl`)
const mi = argv.indexOf("--model")
const modelArg = mi >= 0 ? String(argv[mi + 1] || "") : ""
writeFileSync(sessionFile, JSON.stringify({ type: "session", timestamp: new Date().toISOString() }) + "\n")
// 第三列给「切换模型后，newSession 是否用新模型」的测试用
appendFileSync(LOG, `${process.pid}\t${sessionFile}\t${modelArg}\n`)

function reportedModel() {
  const raw = String(process.env.FAKE_REPORT_MODEL || "").trim()
  if (!raw) return modelArg
  const i = raw.indexOf("/")
  return i > 0 ? { provider: raw.slice(0, i), id: raw.slice(i + 1) } : raw
}

let buf = ""
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n")

process.stdin.on("end", () => process.exit(0))
process.stdin.on("data", (d) => {
  buf += String(d)
  let i
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (!line.trim()) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.type === "get_state") {
      out({ type: "response", id: msg.id, success: true, data: { sessionFile, model: reportedModel() } })
    } else if (msg.type === "prompt") {
      const text = String(msg.message || "")
      out({ type: "agent_start" })
      out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `ok:${text.slice(0, 20)}` }], stopReason: "stop" } })
      out({ type: "agent_settled" })
    } else if (msg.type === "abort" || msg.type === "abort_bash") {
      out({ type: "response", id: msg.id, success: true, data: {} })
    }
  }
})
