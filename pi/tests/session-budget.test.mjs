// 上下文预算回归：接近窗口上限时落「下一轮换会话」标记，而不是把长上下文拖到压缩
// 需要本机有 pi（PATH 里能找到）；跑法：node pi/tests/session-budget.test.mjs
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const EXT = join(HERE, "..", "ext", "life-world.ts")
const PI = process.env.PI_BIN || "pi"
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failed = 0
const good = (name, cond, detail = "") => {
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : " → " + detail}`)
  if (!cond) failed++
}
const read = (p, f = "") => { try { return readFileSync(p, "utf8") } catch { return f } }

// ———— 假 OpenAI 兼容服务：回复固定文本，usage 报 96% 窗口（大窗口模型才会落 budget） ————
function mockModel() {
  const server = createServer((req, res) => {
    let body = ""
    req.on("data", (d) => { body += d })
    req.on("end", () => {
      let stream = true
      try { stream = JSON.parse(body).stream !== false } catch { /* ignore */ }
      const usage = { prompt_tokens: 115000, completion_tokens: 2, total_tokens: 115002 }
      if (!stream) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ id: "m", object: "chat.completion", created: 0, model: "mock-1", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage }))
        return
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
      const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`)
      send({ id: "m", object: "chat.completion.chunk", created: 0, model: "mock-1", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })
      send({ id: "m", object: "chat.completion.chunk", created: 0, model: "mock-1", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })
      send({ id: "m", object: "chat.completion.chunk", created: 0, model: "mock-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })
      res.write("data: [DONE]\n\n")
      res.end()
    })
  })
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })))
}

async function main() {
  if (!existsSync(EXT)) throw new Error("extension missing")
  const root = mkdtempSync(join(tmpdir(), "lw-budget-"))
  const agent = join(root, "agent")
  const sessions = join(root, "sessions")
  mkdirSync(join(root, "worlds", "default"), { recursive: true })
  mkdirSync(agent, { recursive: true })
  mkdirSync(sessions, { recursive: true })
  writeFileSync(join(root, "life-world.json"), JSON.stringify({
    world: { enabled: true }, models: {},
    session: { idleRefreshMinutes: 30, refreshHome: true, refreshQq: true },
  }))
  const mock = await mockModel()
  writeFileSync(join(agent, "models.json"), JSON.stringify({
    providers: {
      mock: {
        baseUrl: `http://127.0.0.1:${mock.port}/v1`, api: "openai-completions", apiKey: "test",
        models: [{ id: "mock-1", name: "Mock", contextWindow: 120000, maxTokens: 1024, input: ["text"] }],
      },
    },
  }))
  writeFileSync(join(agent, "settings.json"), JSON.stringify({
    compaction: { enabled: true, reserveTokens: 2000, keepRecentTokens: 1000 },
    retry: { enabled: false },
  }))

  const child = spawn(PI, ["--mode", "rpc", "--model", "mock/mock-1", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-extensions", "-e", EXT, "--session-dir", sessions, "--name", "test"], {
    cwd: join(root, "worlds", "default"),
    env: {
      ...process.env, TZ: "Asia/Shanghai", LIFE_WORLD_ROOT: root, LIFE_WORLD_ROLE: "qq", LIFE_WORLD_CHANNEL: "qq",
      PI_CODING_AGENT_DIR: agent,
    },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let buf = ""
  let settled = null
  let sessionFile = ""
  child.stdout.on("data", (d) => {
    buf += String(d)
    let i
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      let m
      try { m = JSON.parse(line) } catch { continue }
      if (m.type === "response" && m.data?.sessionFile) sessionFile = m.data.sessionFile
      if (m.type === "agent_settled" && settled) { const r = settled; settled = null; r() }
    }
  })
  child.stderr.on("data", () => { /* 忽略 */ })

  const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n")
  const prompt = async (text) => {
    const done = new Promise((resolve, reject) => {
      settled = resolve
      setTimeout(() => reject(new Error("prompt timeout")), 15000)
    })
    send({ id: `p-${Date.now()}`, type: "prompt", message: text })
    await done
    await sleep(300)
  }

  try {
    await sleep(500)
    send({ id: "state", type: "get_state" })
    await sleep(250)
    await prompt("第一轮")
    await prompt("第二轮")
    const marker = join(root, "session-rotate-qq.json")
    const markerText = read(marker)
    good("上下文预算：落了换会话标记", existsSync(marker), markerText.slice(0, 200))
    good("上下文预算：标记原因是 budget", /"reason":"budget"/.test(markerText), markerText)
    good("上下文预算：debug.log 有请求", read(join(root, "debug.log")).includes("session rotate requested · budget"), read(join(root, "debug.log")).slice(-300))
    const sf = sessionFile || ""
    const sessionText = sf ? read(sf) : ""
    good("上下文预算：没有走压缩", !!sf && !/"type":"compaction"/.test(sessionText), sf)
    good("上下文预算：两轮都正常回复", (sessionText.match(/"role":"assistant"/g) || []).length >= 2, String((sessionText.match(/"role":"assistant"/g) || []).length))
  } catch (e) {
    good("上下文预算：流程没报错", false, String(e && e.message || e))
  } finally {
    try { child.kill("SIGTERM") } catch { /* ignore */ }
    try { mock.server.close() } catch { /* ignore */ }
    await sleep(300)
    rmSync(root, { recursive: true, force: true })
  }
}

await main()
process.exit(failed ? 1 : 0)
