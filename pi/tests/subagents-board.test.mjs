// 看板子代理面板回归：列出运行中的 delegate job、能手动关闭
// 跑法：node pi/tests/subagents-board.test.mjs
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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

const root = mkdtempSync(join(tmpdir(), "lw-subagents-"))
const bgDir = join(root, "bg")
mkdirSync(bgDir, { recursive: true })
mkdirSync(join(root, "worlds", "default"), { recursive: true })
writeFileSync(join(root, "life-world.json"), JSON.stringify({ board: { host: "127.0.0.1" }, world: { enabled: true } }))

// 用 bash 包一层并带上 exit 路径，模拟真实 delegate 的命令行（bgAlive 会核对它）
const id = `bg-${Date.now()}-test`
const exitFile = join(bgDir, `${id}.exit`)
const worker = spawn("/bin/bash", ["-c", "sleep 60; true", exitFile], { detached: true, stdio: "ignore" })
worker.unref()
const job = {
  id, kind: "delegate", agent: "subagent", label: "子代理：测试任务", task: "测试任务",
  model: "mock/model", notify: true, notified: false, command: "sleep 60", origin: "qq",
  pid: worker.pid, startedAt: new Date().toISOString(), endedAt: null, exitCode: null,
  log: join(bgDir, `${id}.log`), exit: exitFile, cwd: root,
}
writeFileSync(join(bgDir, `${id}.json`), JSON.stringify(job))
writeFileSync(job.log, "working\n")

// 手动关闭（notify=false + signal）与 unknown（无 exit、进程已死）两条状态
const killedId = `bg-${Date.now()}-killed`
const killedJob = {
  id: killedId, kind: "delegate", agent: "subagent", label: "子代理：已关闭", task: "已关闭",
  model: "mock/model", notify: false, notified: false, command: "true", origin: "qq",
  pid: 0, startedAt: new Date(Date.now() - 5000).toISOString(), endedAt: new Date().toISOString(), exitCode: null,
  signal: "SIGTERM", log: join(bgDir, `${killedId}.log`), exit: join(bgDir, `${killedId}.exit`), cwd: root,
}
writeFileSync(join(bgDir, `${killedId}.json`), JSON.stringify(killedJob))
writeFileSync(killedJob.log, "killed\n")
const unknownId = `bg-${Date.now()}-unknown`
const unknownJob = {
  id: unknownId, kind: "delegate", agent: "subagent", label: "子代理：未知结束", task: "未知",
  model: "mock/model", notify: true, notified: false, command: "true", origin: "qq",
  pid: 999999, startedAt: new Date(Date.now() - 9000).toISOString(), endedAt: null, exitCode: null,
  log: join(bgDir, `${unknownId}.log`), exit: join(bgDir, `${unknownId}.exit`), cwd: root,
}
writeFileSync(join(bgDir, `${unknownId}.json`), JSON.stringify(unknownJob))
writeFileSync(unknownJob.log, "unknown\n")

const port = 18600 + Math.floor(Math.random() * 300)
const board = spawn(process.execPath, [BOARD], {
  env: { ...process.env, LIFE_WORLD_ROOT: root, LW_BOARD_HOST: "127.0.0.1", LW_BOARD_PORT: String(port) },
  stdio: ["ignore", "ignore", "pipe"],
})
let stderr = ""
board.stderr.on("data", (d) => { stderr += String(d) })

try {
  let sa = null
  for (let i = 0; i < 40 && !sa; i++) {
    try {
      const j = await (await fetch(`http://127.0.0.1:${port}/api/overview`)).json()
      sa = j.subagents || null
    } catch { /* retry */ }
    if (!sa) await sleep(100)
  }
  const item = sa?.items?.find((x) => x.id === id)
  good("子代理：overview 有列表", !!item, stderr.slice(0, 300))
  good("子代理：运行中计数为 1", sa?.running === 1, JSON.stringify(sa))
  good("子代理：状态 running", item?.state === "running", JSON.stringify(item))
  good("子代理：带 task/model/origin", item?.model === "mock/model" && item?.origin === "qq" && item?.task === "测试任务", JSON.stringify(item))
  const killedItem = sa?.items?.find((x) => x.id === killedId)
  const unknownItem = sa?.items?.find((x) => x.id === unknownId)
  good("子代理：手动关闭标记 killed", killedItem?.killed === true && killedItem?.signal === "SIGTERM", JSON.stringify(killedItem))
  good("子代理：unknown 耗时不增长", unknownItem?.state === "unknown" && unknownItem?.elapsedMs === 0, JSON.stringify(unknownItem))

  const r = await fetch(`http://127.0.0.1:${port}/api/subagent/kill`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }),
  })
  const kr = await r.json()
  good("子代理：看板能关闭", kr.ok === true, JSON.stringify(kr))
  let after = null
  for (let i = 0; i < 20 && !after; i++) {
    const j = await (await fetch(`http://127.0.0.1:${port}/api/subagents`)).json()
    const x = (j.items || []).find((y) => y.id === id)
    if (x && x.state !== "running") after = x
    else await sleep(100)
  }
  good("子代理：关闭后不再 running", after && after.state !== "running", JSON.stringify(after))
  good("子代理：记录关闭信号", !!after?.signal, JSON.stringify(after))
} finally {
  try { board.kill("SIGTERM") } catch { /* ignore */ }
  try { process.kill(-Number(worker.pid), "SIGKILL") } catch { try { worker.kill("SIGKILL") } catch { /* ignore */ } }
  await sleep(200)
  rmSync(root, { recursive: true, force: true })
}

process.exit(failed ? 1 : 0)
