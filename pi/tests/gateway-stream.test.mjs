// lw-gateway 真流式回归：自起网关 + 假 pi，覆盖增量/回退/多块/空白/重试/tool-use
// 跑法：node pi/tests/gateway-stream.test.mjs
import { spawn } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const GATEWAY = join(HERE, "..", "bin", "lw-gateway.mjs")
const FAKE = join(HERE, "gateway-stream", "fake-pi.mjs")
const PORT = 18200 + Math.floor(Math.random() * 500)
const ROOT = mkdtempSync(join(tmpdir(), "lw-gateway-test-"))
const base = `http://127.0.0.1:${PORT}`

mkdirSync(join(ROOT, "worlds", "default"), { recursive: true })
writeFileSync(join(ROOT, "life-world.json"), JSON.stringify({ gateway: { enabled: true, port: PORT }, models: {} }))

let failed = 0
const good = (name, cond, detail = "") => {
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : " → " + detail}`)
  if (!cond) failed++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const child = spawn(process.execPath, [GATEWAY], {
  env: { ...process.env, LIFE_WORLD_ROOT: ROOT, PI_BIN: FAKE, LW_GATEWAY_PORT: String(PORT) },
  stdio: ["ignore", "ignore", "pipe"],
})
let stderr = ""
child.stderr.on("data", (d) => { stderr += String(d) })
const stop = () => { try { child.kill("SIGTERM") } catch { /* ignore */ } }

async function waitUp() {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(base + "/health"); if (r.ok) return } catch { /* retry */ }
    await sleep(100)
  }
  throw new Error("网关没起来：" + stderr.slice(0, 300))
}

async function streamChat(userText = "hi") {
  const t0 = Date.now()
  const res = await fetch(base + "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "life-world", stream: true, messages: [{ role: "user", content: userText }] }),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = "", content = "", firstAt = null, finishAt = null
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let i
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i)
      buf = buf.slice(i + 2)
      for (const line of block.split("\n")) {
        if (!line.startsWith("data: ")) continue
        const data = line.slice(6)
        if (data === "[DONE]") continue
        const j = JSON.parse(data)
        const c = j.choices?.[0]?.delta?.content
        if (c) { content += c; if (firstAt === null) firstAt = Date.now() - t0 }
        if (j.choices?.[0]?.finish_reason === "stop") finishAt = Date.now() - t0
      }
    }
  }
  return { content, firstAt, finishAt }
}

async function plainChat(userText = "hi") {
  const res = await fetch(base + "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "life-world", messages: [{ role: "user", content: userText }] }),
  })
  const j = await res.json()
  return j.choices?.[0]?.message?.content || ""
}

try {
  await waitUp()

  const s1 = await streamChat()
  good("增量流：内容拼接正确", s1.content === "你好", JSON.stringify(s1))
  good("增量流：首块早于收尾", s1.firstAt !== null && s1.finishAt !== null && s1.firstAt < s1.finishAt, JSON.stringify(s1))
  good("增量流：首块及时（<1500ms）", s1.firstAt !== null && s1.firstAt < 1500, String(s1.firstAt))
  good("非流式：正文正确", (await plainChat()) === "你好")

  const s2 = await streamChat("##NODELTA")
  good("无增量回退：仍拿到全文", s2.content === "你好", JSON.stringify(s2))

  const sw = await streamChat("##WS")
  good("首尾空白不重复", sw.content.trim() === "你好", JSON.stringify(sw))

  const sm = await streamChat("##MULTI")
  good("多 text 块：流里不重复", sm.content === "ab", JSON.stringify(sm))
  good("多 text 块：非流式仍是 a\\nb", (await plainChat("##MULTI")) === "a\nb", JSON.stringify(await plainChat("##MULTI")))

  const sr = await streamChat("##RETRY")
  good("失败尝试后重试：重试正文不重复", sr.content === "坏好", JSON.stringify(sr))
  good("失败尝试后重试：非流式只给重试结果", (await plainChat("##RETRY")) === "好", JSON.stringify(await plainChat("##RETRY")))

  const s3 = await streamChat("##TOOL")
  good("tool-use：流里有前奏+最终", s3.content === "我看看查到了", JSON.stringify(s3))
  good("tool-use：非流式只给最终", (await plainChat("##TOOL")) === "查到了", JSON.stringify(await plainChat("##TOOL")))
} catch (e) {
  console.error("FAIL 测试异常：" + (e && e.message ? e.message : String(e)))
  failed++
} finally {
  stop()
  rmSync(ROOT, { recursive: true, force: true })
}

process.exit(failed ? 1 : 0)
