// 会话轮换回归：启动时过期 / 标记换会话 / 关闭空闲刷新 / home 标记换会话
// 跑法：node pi/tests/session-rotate.test.mjs
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, "..", "bin", "qq-bridge.mjs")
const HOME = join(HERE, "..", "bin", "home-rpc.mjs")
const FAKE = join(HERE, "session-rotate", "fake-pi.mjs")
const OWNER = 10001
let failed = 0
const good = (name, cond, detail = "") => {
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : " → " + detail}`)
  if (!cond) failed++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function read(path, fallback = "") {
  try { return readFileSync(path, "utf8") } catch { return fallback }
}
async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return true
    await sleep(50)
  }
  return false
}

// ———— 极简 OneBot WS 服务端（只为测试，够收发文本） ————
function wsServer(onOpen) {
  const server = createServer((req, res) => { res.writeHead(404); res.end() })
  let socket = null
  let buf = Buffer.alloc(0)
  const sendJson = (obj) => {
    if (!socket) return
    const payload = Buffer.from(JSON.stringify(obj))
    let head
    if (payload.length < 126) head = Buffer.from([0x81, payload.length])
    else if (payload.length < 65536) {
      head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(payload.length, 2)
    } else {
      head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(payload.length), 2)
    }
    socket.write(Buffer.concat([head, payload]))
  }
  const sendPrivate = (text) => sendJson({
    post_type: "message", message_type: "private", user_id: OWNER, self_id: 0,
    message: [{ type: "text", data: { text } }], sender: { nickname: "test" },
  })
  server.on("upgrade", (req, sock) => {
    const key = req.headers["sec-websocket-key"] || ""
    const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64")
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket = sock
    buf = Buffer.alloc(0)
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d])
      for (;;) {
        if (buf.length < 2) return
        const fin = (buf[0] & 0x80) !== 0
        const op = buf[0] & 0x0f
        const masked = (buf[1] & 0x80) !== 0
        let len = buf[1] & 0x7f
        let off = 2
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4 }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10 }
        const need = off + (masked ? 4 : 0) + len
        if (buf.length < need) return
        let mask = null
        if (masked) { mask = buf.subarray(off, off + 4); off += 4 }
        let payload = buf.subarray(off, off + len)
        buf = buf.subarray(need)
        if (masked) payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]))
        if (op === 0x8) { try { sock.end() } catch { /* ignore */ } return }
        if (op === 0x9) continue // ping 不用回，测试里不会发
        if (!fin || (op !== 0x1 && op !== 0x2)) continue
        let msg
        try { msg = JSON.parse(payload.toString("utf8")) } catch { continue }
        if (msg && msg.echo) sendJson({ echo: msg.echo, status: "ok", retcode: 0, data: {} })
      }
    })
    sock.on("close", () => { if (socket === sock) socket = null })
    onOpen(sendPrivate)
  })
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, sendPrivate })))
}

function makeRoot({ idle = 30, refreshQq = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "lw-rotate-"))
  mkdirSync(join(root, "worlds", "default"), { recursive: true })
  mkdirSync(join(root, "pi-sessions"), { recursive: true })
  writeFileSync(join(root, "life-world.json"), JSON.stringify({
    bridge: { enabled: true, ownerQQ: OWNER, wsUrl: "ws://127.0.0.1:1", afterglow: { enabled: false }, coalesce: { enabled: false } },
    models: {},
    session: { idleRefreshMinutes: idle, refreshHome: true, refreshQq },
  }))
  const oldFile = join(root, "pi-sessions", "old-session.jsonl")
  writeFileSync(oldFile, JSON.stringify({ type: "session", timestamp: "2026-01-01T00:00:00.000Z" }) + "\n")
  writeFileSync(join(root, "qq-bridge-state.json"), JSON.stringify({ piSessionFile: oldFile, lastTurnAt: Date.now() - 60_000 }))
  return { root, oldFile }
}

async function runBridgeCase({ idle = 30, refreshQq = true, lastTurnAgoMs = 60_000, marker = null, legacy = false, startModel = "old/model", reportModel = "", twoTurns = false, newOnly = false, newThenMessage = false, threeNew = false }) {
  const { root, oldFile } = makeRoot({ idle, refreshQq })
  const cfg = JSON.parse(readFileSync(join(root, "life-world.json"), "utf8"))
  const fakeLog = join(root, "fake.log")
  let bridge = null
  const { server, port } = await wsServer((sendPrivate) => {
    // 连接建立后稍等再发，给桥接启动 pi 的时间
    setTimeout(() => sendPrivate(newOnly || newThenMessage || threeNew ? "/new" : "hi"), 400)
    if (newThenMessage) {
      // /new 的 800ms 窗口里进来一条，之后再来一条：两条都必须被回复
      setTimeout(() => sendPrivate("second"), 500)
      setTimeout(() => sendPrivate("third"), 1800)
    }
    if (threeNew) {
      // 三个重叠的 /new 中间夹一条消息：不能覆盖 switchPromise 把消息挂死
      setTimeout(() => sendPrivate("/new"), 500)
      setTimeout(() => sendPrivate("hello"), 600)
      setTimeout(() => sendPrivate("/new"), 700)
      setTimeout(() => sendPrivate("later"), 3000)
    }
    if (twoTurns) {
      // 第一轮 settle 后桥接会同步 get_state.model；再写标记、发第二条，验证新会话用新模型
      setTimeout(() => {
        writeFileSync(join(root, "session-rotate-qq.json"), JSON.stringify({ at: Date.now(), roleKey: "qq", reason: "budget", detail: "test" }))
        sendPrivate("second")
      }, 1800)
    }
  })
  cfg.bridge.wsUrl = `ws://127.0.0.1:${port}`
  writeFileSync(join(root, "life-world.json"), JSON.stringify(cfg))
  const st = legacy ? { piSessionFile: oldFile } : { piSessionFile: oldFile, lastTurnAt: Date.now() - lastTurnAgoMs }
  writeFileSync(join(root, "qq-bridge-state.json"), JSON.stringify(st))
  // 旧版本 state 没有 lastTurnAt；升级前那种几十 MB 的长会话要直接换掉
  if (legacy) writeFileSync(oldFile, JSON.stringify({ type: "session" }) + "\n" + "x".repeat(2 * 1024 * 1024 + 1024))
  if (marker) writeFileSync(join(root, "session-rotate-qq.json"), JSON.stringify(marker))
  bridge = spawn(process.execPath, [BRIDGE], {
    env: { ...process.env, LIFE_WORLD_ROOT: root, PI_BIN: FAKE, FAKE_PI_LOG: fakeLog, LIFE_WORLD_MODEL: startModel, FAKE_REPORT_MODEL: reportModel },
    stdio: ["ignore", "ignore", "pipe"],
  })
  const done = await waitFor(() => {
    const log = read(join(root, "qq-bridge.log"))
    if (newOnly) return read(fakeLog).trim().split("\n").filter(Boolean).length >= 2
    const n = (log.match(/sent private ok:/g) || []).length
    if (threeNew) return n >= 1 && log.includes("private in later")
    return n >= (twoTurns || newThenMessage ? 2 : 1)
  }, threeNew ? 14000 : 8000)
  await sleep(300)
  try { bridge.kill("SIGTERM") } catch { /* ignore */ }
  try { server.close() } catch { /* ignore */ }
  await sleep(300)
  const log = read(join(root, "qq-bridge.log"))
  const starts = read(fakeLog).trim().split("\n").filter(Boolean).map((l) => l.split("\t"))
  return { root, oldFile, log, starts, done }
}

// 1) 启动时已过期：不 resume 旧文件，直接开新会话
{
  const r = await runBridgeCase({ lastTurnAgoMs: 31 * 60_000 })
  good("启动过期：仍能正常回复", r.done, r.log.split("\n").slice(-4).join(" | "))
  good("启动过期：日志有 stale", r.log.includes("session stale at startup"), r.log.slice(-300))
  good("启动过期：用的是新会话", r.starts.length >= 1 && r.starts[0][1] !== r.oldFile, JSON.stringify(r.starts))
}

// 2) 扩展落标记：下一轮开始前换会话（旧进程 → 新进程）
{
  const r = await runBridgeCase({ marker: { at: Date.now(), roleKey: "qq", reason: "budget", detail: "test" } })
  good("标记换会话：仍能正常回复", r.done, r.log.split("\n").slice(-4).join(" | "))
  good("标记换会话：日志有 rotate budget", /session rotate · qq-chat budget/.test(r.log), r.log.slice(-400))
  good("标记换会话：真的起了第二个进程", r.starts.length >= 2, JSON.stringify(r.starts))
  good("标记换会话：第二个才是新会话", r.starts.length >= 2 && r.starts[1][1] !== r.oldFile, JSON.stringify(r.starts))
}

// 2.5) 看板切过模型后，换会话要用新模型，不能退回启动时的旧模型
{
  const r = await runBridgeCase({ twoTurns: true, startModel: "ninfer/qwen3.8-27b", reportModel: "basalt/qwen4-35b-a3b" })
  good("模型同步：两轮都正常回复", r.done, r.log.split("\n").slice(-5).join(" | "))
  good("模型同步：新会话用切过的模型", r.starts.length >= 2 && r.starts[1][2] === "basalt/qwen4-35b-a3b", JSON.stringify(r.starts))
}

// 2.6) 空闲期间切过模型、没产生 settle，直接 /new 也要用新模型
{
  const r = await runBridgeCase({ newOnly: true, startModel: "old/model", reportModel: "cloud/model" })
  good("空闲 /new：起了新进程", r.done, r.log.split("\n").slice(-4).join(" | "))
  good("空闲 /new：新进程用同步后的模型", r.starts.length >= 2 && r.starts[1][2] === "cloud/model", JSON.stringify(r.starts))
}

// 2.7) /new 的换会话窗口里进来消息：不能吞，也不能把私聊链卡死
{
  const r = await runBridgeCase({ newThenMessage: true, startModel: "old/model", reportModel: "cloud/model" })
  const replies = (r.log.match(/sent private ok:/g) || []).length
  good("/new 期间来信：两条都回复", r.done && replies >= 2, `replies=${replies} ${r.log.split("\n").slice(-6).join(" | ")}`)
  good("/new 期间来信：新进程用新模型", r.starts.length >= 2 && r.starts[1][2] === "cloud/model", JSON.stringify(r.starts))
}

// 2.8) 三个重叠的 /new：switchPromise 不能被覆盖，事后消息不能挂死
// （夹在中间的 hello 会被后续 /new 的 epoch++ 正常作废，不要求它回复）
{
  const r = await runBridgeCase({ threeNew: true, startModel: "old/model", reportModel: "cloud/model" })
  const replies = (r.log.match(/sent private ok:/g) || []).length
  good("三连 /new：事后消息仍能处理", r.done && replies >= 1 && r.log.includes("private in later"), `replies=${replies} ${r.log.split("\n").slice(-8).join(" | ")}`)
}

// 3) 关闭空闲刷新：即使旧状态很老，也不换
{
  const r = await runBridgeCase({ idle: 0, lastTurnAgoMs: 24 * 3600_000 })
  good("关闭刷新：仍能正常回复", r.done, r.log.split("\n").slice(-4).join(" | "))
  good("关闭刷新：没有 rotate", !r.log.includes("session rotate ·"))
  good("关闭刷新：沿用旧会话", r.starts.length === 1 && r.starts[0][1] === r.oldFile, JSON.stringify(r.starts))
}

// 4) 旧 state 没有 lastTurnAt + 大会话：即使 refreshQq 默认关，启动也要换新（升级迁移）
{
  const r = await runBridgeCase({ legacy: true, refreshQq: false })
  good("旧 state 大会话：仍能正常回复", r.done, r.log.split("\n").slice(-4).join(" | "))
  good("旧 state 大会话：启动换新", r.log.includes("legacy huge session") && r.starts.length >= 1 && r.starts[0][1] !== r.oldFile, JSON.stringify(r.starts))
}

// 5) home：标记一到，空闲时重启子进程换会话
{
  const root = mkdtempSync(join(tmpdir(), "lw-home-rotate-"))
  mkdirSync(join(root, "worlds", "default"), { recursive: true })
  writeFileSync(join(root, "life-world.json"), JSON.stringify({ session: { idleRefreshMinutes: 30, refreshHome: true, refreshQq: false } }))
  writeFileSync(join(root, "session-rotate-home.json"), JSON.stringify({ at: Date.now(), roleKey: "home", reason: "budget", detail: "test" }))
  const fakeLog = join(root, "fake.log")
  const child = spawn(process.execPath, [HOME], {
    env: { ...process.env, LIFE_WORLD_ROOT: root, PI_BIN: FAKE, FAKE_PI_LOG: fakeLog, TEST_MS: "12000", LIFE_WORLD_MODEL: "old/model", FAKE_REPORT_MODEL: "cloud/model" },
    stdio: ["ignore", "ignore", "pipe"],
  })
  const rotated = await waitFor(() => read(join(root, "home-rpc.log")).includes("session rotate"), 10000)
  const restarted = await waitFor(() => read(fakeLog).trim().split("\n").filter(Boolean).length >= 2, 8000)
  const starts = read(fakeLog).trim().split("\n").filter(Boolean)
  try { child.kill("SIGTERM") } catch { /* ignore */ }
  await sleep(300)
  good("home 标记：日志有 rotate", rotated, read(join(root, "home-rpc.log")).slice(-300))
  good("home 标记：换了新进程", restarted && starts.length >= 2, String(starts.length))
  const rows = starts.map((l) => l.split("\t"))
  good("home 标记：重启用同步后的模型", rows[1]?.[2] === "cloud/model", JSON.stringify(rows))
}

process.exit(failed ? 1 : 0)
