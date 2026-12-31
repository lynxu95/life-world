// inner 旁路常驻进程回归：时间线触发（同窗口最近 3 条）/ 单轮新会话 / 跟随模型 /
// 行式输出写 PAD / attune=no 插时间线提醒 / 非真实用户轮不触发
// 跑法：node pi/tests/inner.test.mjs
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { INNER_HINT_TEXT, INNER_SYSTEM_PROMPT } from "../bin/inner-core.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failed = 0
const good = (name, cond, detail = "") => {
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : " → " + detail}`)
  if (!cond) failed++
}

const root = mkdtempSync(join(tmpdir(), "lw-inner-"))
const identity = join(root, "worlds", "default", "identity")
mkdirSync(identity, { recursive: true })
mkdirSync(join(root, "status"), { recursive: true })
const fakeDir = join(root, "fakebin")
mkdirSync(fakeDir, { recursive: true })
const fakePi = join(fakeDir, "pi")
writeFileSync(fakePi, `#!/usr/bin/env bash
DIR="$(cd "$(dirname "$0")" && pwd)"
printf '%s\\n' "$@" >> "$DIR/args.log"
cat > "$DIR/stdin.txt"
if grep -q "触发HOLD" "$DIR/stdin.txt"; then
  printf 'p=0.25\\na=0.25\\nd=0.25\\nreason=冻结轮\\nattune=yes\\n'
elif grep -q "触发NO" "$DIR/stdin.txt"; then
  printf 'p=0.08\\na=0.04\\nd=-0.02\\nreason=测试开心\\nattune=no\\n'
else
  printf 'p=-0.10\\na=0.20\\nd=-0.05\\nreason=测试被反驳\\nattune=yes\\n'
fi
`)
chmodSync(fakePi, 0o755)
const timelineFile = join(root, "timeline.jsonl")
const emotionFile = join(identity, "情绪.json")
const argsFile = join(fakeDir, "args.log")
const stdinFile = join(fakeDir, "stdin.txt")

// 启动前已有的历史事件：inner 首次启动从末尾开始，不补算历史
const t0 = Date.now()
// 时间戳按「写入时刻 + offset」生成：提醒事件是真实当前时间写进时间线的，后续事件必须晚于它
const ev = (offset, roleKey, who, text, extra = {}) => ({
  t: new Date(Date.now() + offset).toISOString(), roleKey, who, text, full: extra.full || text, ...extra,
})
const baseEvents = [
  { t: new Date(t0 - 600_000).toISOString(), roleKey: "qq", who: "用户", text: "第一句", full: "第一句" },
  { t: new Date(t0 - 599_000).toISOString(), roleKey: "qq", who: "我", text: "第二句 AI 旧回复", full: "第二句 AI 旧回复" },
]
writeFileSync(timelineFile, baseEvents.map((e) => JSON.stringify(e)).join("\n") + "\n")

const child = spawn(process.execPath, [join(HERE, "..", "bin", "inner.mjs")], {
  env: { ...process.env, LIFE_WORLD_ROOT: root, PI_BIN: fakePi, LW_INNER_POLL_MS: "120", LW_INNER_TIMEOUT_MS: "5000", TZ: "Asia/Shanghai" },
  stdio: ["ignore", "ignore", "pipe"],
})
let stderr = ""
child.stderr.on("data", (d) => { stderr += String(d) })
const append = (events) => appendFileSync(timelineFile, events.map((e) => JSON.stringify(e)).join("\n") + "\n")
const readTimeline = () => readFileSync(timelineFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const readEmotion = () => JSON.parse(readFileSync(emotionFile, "utf8"))
async function waitFor(fn, ms = 6000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (fn()) return true } catch { /* ignore */ }
    await sleep(100)
  }
  return false
}

try {
  // 等首次游标初始化完成（不处理历史事件）
  await sleep(700)
  good("inner：启动不补算历史（旧事件不触发判定）", !existsSync(argsFile) && existsSync(join(root, "inner-state.json")), stderr.slice(0, 300))

  // 第一单：真实用户轮最终回复（attune=no）
  append([
    ev(10, "home", "我", "别窗口的回复"),
    ev(20, "qq", "用户", "触发NO 第三句"),
    ev(30, "qq", "我", "AI 回复一", { full: "AI 回复一（完整）", model: "deepseek/deepseek-flash", real: true }),
  ])
  const hintOk = await waitFor(() => readTimeline().some((e) => e.roleKey === "inner"))
  good("inner：真实用户轮最终回复触发判定并插入提醒", hintOk, readFileSync(join(root, "inner.log"), "utf8").slice(-500))
  const afterFirst = readTimeline()
  const hints = afterFirst.filter((e) => e.roleKey === "inner")
  good("inner：时间线只新增一条后台手动提醒（固定文案，不含旁路原文）", hints.length === 1 && hints[0].text === INNER_HINT_TEXT && hints[0].who === "内心" && hints[0].kind === "hint" && !JSON.stringify(hints[0]).includes("p=0.08"), JSON.stringify(hints))
  const emo1 = readEmotion()
  good("inner：行式 p/a/d 写入情绪状态（冻结外）", Math.abs(emo1.fast.p - 0.08) < 0.01 && Math.abs(emo1.fast.a - 0.04) < 0.01 && Math.abs(emo1.fast.d + 0.02) < 0.01 && emo1.slow.p === 0, JSON.stringify(emo1.fast))
  const args1 = readFileSync(argsFile, "utf8")
  good("inner：单轮新会话、不继承人格、跟随触发窗口模型", args1.includes("--no-session") && args1.includes("--no-tools") && args1.includes("--no-extensions") && args1.includes("--no-context-files") && args1.includes("--system-prompt\n" + INNER_SYSTEM_PROMPT) && args1.includes("--model\ndeepseek/deepseek-flash") && args1.includes("--thinking\noff") && !args1.includes("--continue"), args1.slice(0, 200))
  const stdin1 = readFileSync(stdinFile, "utf8")
  good("inner：输入是同窗口最近 3 条（含触发条），不混别窗口/旁路提醒", stdin1.includes("第二句 AI 旧回复") && stdin1.includes("触发NO 第三句") && stdin1.includes("AI 回复一（完整）") && !stdin1.includes("别窗口的回复") && !stdin1.includes(INNER_HINT_TEXT), JSON.stringify(stdin1).slice(0, 300))
  const statusPath = join(root, "status", `inner-${child.pid}.json`)
  const st1 = await waitFor(() => existsSync(statusPath) && JSON.parse(readFileSync(statusPath, "utf8")).model === "deepseek/deepseek-flash")
  good("inner：状态心跳写 status/inner-<pid>.json（看板会话卡片）", st1 && JSON.parse(readFileSync(statusPath, "utf8")).roleKey === "inner", existsSync(statusPath) ? readFileSync(statusPath, "utf8").slice(0, 200) : "no status")

  // 第二单：attune=yes → 不再插提醒；模型跟随新的触发窗口；输入包含上一条 AI 回复（滚动复核）
  append([
    ev(40, "qq", "用户", "下一句"),
    ev(50, "qq", "我", "AI 回复二", { full: "AI 回复二（已改）", model: "basalt/local-x", real: true }),
  ])
  const secondOk = await waitFor(() => { try { return Math.abs(readEmotion().fast.a - 0.24) < 0.02 } catch { return false } })
  good("inner：第二单 PAD 正常累积", secondOk, existsSync(emotionFile) ? JSON.stringify(readEmotion().fast) : "no emotion")
  const hints2 = readTimeline().filter((e) => e.roleKey === "inner")
  good("inner：attune=yes 不再插提醒", hints2.length === 1)
  const args2 = readFileSync(argsFile, "utf8")
  const callsAfter2 = (args2.match(/--no-session/g) || []).length
  good("inner：模型跟随新的触发窗口（basalt/local-x）", args2.includes("--model\nbasalt/local-x") && callsAfter2 === 2, args2.slice(0, 300))
  const stdin2 = readFileSync(stdinFile, "utf8")
  good("inner：滚动输入带上一轮 AI 回复，便于复核是否改善", stdin2.includes("AI 回复一（完整）") && stdin2.includes("下一句") && stdin2.includes("AI 回复二（已改）") && !stdin2.includes("别窗口的回复"), JSON.stringify(stdin2).slice(0, 300))

  // 释放冻结期的轮次（hold: true）：照常判定 attune，但不写 PAD 偏移
  const emoBeforeHold = readEmotion()
  append([
    ev(55, "qq", "用户", "触发HOLD 这轮"),
    ev(56, "qq", "我", "冻结中的回复", { full: "冻结中的回复", model: "deepseek/deepseek-flash", real: true, hold: true }),
  ])
  const holdJudgeOk = await waitFor(() => (readFileSync(argsFile, "utf8").match(/--no-session/g) || []).length >= 3)
  await sleep(300)
  const emoAfterHold = readEmotion()
  good("inner：冻结轮（hold:true）判定照跑但不写 PAD 偏移", holdJudgeOk && Math.abs(emoAfterHold.fast.a - emoBeforeHold.fast.a) < 1e-6 && Math.abs(emoAfterHold.fast.p - emoBeforeHold.fast.p) < 1e-6 && Math.abs(emoAfterHold.fast.d - emoBeforeHold.fast.d) < 1e-6, JSON.stringify({ before: emoBeforeHold.fast, after: emoAfterHold.fast }))
  const argsHold = readFileSync(argsFile, "utf8")
  const callsAfterHold = (argsHold.match(/--no-session/g) || []).length

  // 非真实用户轮（余波/唤醒）不触发
  append([ev(60, "qq", "我", "余波里的回复", { full: "余波里的回复", model: "deepseek/deepseek-flash", real: false })])
  await sleep(900)
  const args3 = readFileSync(argsFile, "utf8")
  const callsAfter3 = (args3.match(/--no-session/g) || []).length
  good("inner：非真实用户轮（real≠true）不触发判定", callsAfter3 === callsAfterHold)

  // 单实例保护：同一 root 再起一个 inner 应立即让出退出，不重复判定
  const second = spawn(process.execPath, [join(HERE, "..", "bin", "inner.mjs")], {
    env: { ...process.env, LIFE_WORLD_ROOT: root, PI_BIN: fakePi, LW_INNER_POLL_MS: "120", LW_INNER_TIMEOUT_MS: "5000", TZ: "Asia/Shanghai" },
    stdio: ["ignore", "ignore", "ignore"],
  })
  const secondExit = await new Promise((resolve) => {
    const timer = setTimeout(() => { try { second.kill("SIGKILL") } catch { /* ignore */ } resolve(-1) }, 3000)
    second.on("exit", (code) => { clearTimeout(timer); resolve(code) })
  })
  const argsLock = readFileSync(argsFile, "utf8")
  const callsAfterLock = (argsLock.match(/--no-session/g) || []).length
  good("inner：单实例锁（第二个进程立即退出，不重复判定）", secondExit === 0 && callsAfterLock === callsAfterHold)
} finally {
  try { child.kill("SIGTERM") } catch { /* ignore */ }
  await sleep(300)
  rmSync(root, { recursive: true, force: true })
}

process.exit(failed ? 1 : 0)
