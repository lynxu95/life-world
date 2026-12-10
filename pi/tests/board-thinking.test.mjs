// 看板会话数据回归：status 里的实际思考档位要透传到 /api/overview
// 跑法：node pi/tests/board-thinking.test.mjs
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const BOARD = join(HERE, "..", "bin", "lwboard.mjs")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failed = 0
const good = (name, cond, detail = "") => {
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : " → " + detail}`)
  if (!cond) failed++
}

const root = mkdtempSync(join(tmpdir(), "lw-board-thinking-"))
mkdirSync(join(root, "status"), { recursive: true })
mkdirSync(join(root, "worlds", "default"), { recursive: true })
writeFileSync(join(root, "life-world.json"), JSON.stringify({ board: { host: "127.0.0.1" }, world: { enabled: true } }))
writeFileSync(join(root, "status", "qq-test.json"), JSON.stringify({
  roleKey: "qq", role: "qq", channel: "qq", pid: process.pid,
  model: "basalt/qwen4-35b-a3b", thinking: "high", thinkingSupported: true, updated: new Date().toISOString(),
}))
writeFileSync(join(root, "status", "home-test.json"), JSON.stringify({
  roleKey: "home", role: "home", channel: "cli", pid: process.pid,
  model: "deepseek/deepseek-flash", thinking: "", thinkingSupported: false, updated: new Date().toISOString(),
}))

const port = 18300 + Math.floor(Math.random() * 400)
const child = spawn(process.execPath, [BOARD], {
  env: { ...process.env, LIFE_WORLD_ROOT: root, LW_BOARD_HOST: "127.0.0.1", LW_BOARD_PORT: String(port) },
  stdio: ["ignore", "ignore", "pipe"],
})
let stderr = ""
child.stderr.on("data", (d) => { stderr += String(d) })

try {
  let row = null
  for (let i = 0; i < 40 && !row; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/overview`)
      const j = await r.json()
      row = (j.sessions || []).find((s) => s.roleKey === "qq") || null
    } catch { /* retry */ }
    if (!row) await sleep(100)
  }
  good("看板会话：overview 有该会话", !!row, stderr.slice(0, 300))
  good("看板会话：模型正确", row?.model === "basalt/qwen4-35b-a3b", JSON.stringify(row))
  good("看板会话：思考档位透传", row?.thinking === "high", JSON.stringify(row))
  good("看板会话：支持标记透传", row?.thinkingSupported === true, JSON.stringify(row))
  const saved = await (await fetch(`http://127.0.0.1:${port}/api/models`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ advisor: "flagship/model" }),
  })).json()
  const after = await (await fetch(`http://127.0.0.1:${port}/api/overview`)).json()
  good("看板：顾问配置能保存/返回", saved.ok === true && after.advisor?.model === "flagship/model", JSON.stringify(after.advisor))
  const home = (await (await fetch(`http://127.0.0.1:${port}/api/overview`)).json()).sessions?.find((s) => s.roleKey === "home")
  good("看板会话：不支持 reasoning 透传 false", home?.thinkingSupported === false && home?.thinking === "", JSON.stringify(home))
  // 扩展源码断言：防止字段名/取值逻辑被改掉，而数据链路测试仍然绿
  const ext = readFileSync(join(HERE, "..", "ext", "life-world.ts"), "utf8")
  good("扩展：status 写 thinking/thinkingSupported", /thinking:\s*thinkingSupported\s*\?\s*thinkingLevel/.test(ext) && /thinkingSupported = \(lastCtx as any\)\.model\?\.reasoning !== false/.test(ext), "statusPayload")
  const html = readFileSync(join(HERE, "..", "bin", "board.html"), "utf8")
  good("看板：渲染 model-thinking", /model-thinking/.test(html) && /thinkingSupported === false/.test(html), "board.html")
} finally {
  try { child.kill("SIGTERM") } catch { /* ignore */ }
  await sleep(200)
  rmSync(root, { recursive: true, force: true })
}

process.exit(failed ? 1 : 0)
