#!/usr/bin/env node
// 假 pi --mode rpc：按 FAKE_TOOL / FAKE_NODELTA 产生不同事件
let buf = ""
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n")
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const delta = (d) => out({ type: "message_update", message: { role: "assistant", content: [] }, assistantMessageEvent: { type: "text_delta", delta: d } })
const end = (text, stop, usage) => out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: stop, usage } })

process.stdin.on("data", (d) => {
  buf += String(d)
  let i
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (!line.trim()) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.type === "prompt") void handle(msg)
  }
})

async function handle(msg) {
  const text = String(msg && msg.message || "")
  const tool = text.includes("##TOOL")
  const noDelta = text.includes("##NODELTA")
  const ws = text.includes("##WS")
  const multi = text.includes("##MULTI")
  const retry = text.includes("##RETRY")
  if (retry) {
    out({ type: "message_start", message: { role: "assistant", content: [] } })
    await wait(150); delta("坏")
    out({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "stream interrupted" } })
    out({ type: "message_start", message: { role: "assistant", content: [] } })
    await wait(150); delta("好")
    end("好", "stop", { input: 5, output: 2 })
    out({ type: "agent_settled" })
    return
  }
  if (multi) {
    out({ type: "message_start", message: { role: "assistant", content: [] } })
    out({ type: "message_update", message: { role: "assistant", content: [] }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "a" } })
    out({ type: "message_update", message: { role: "assistant", content: [] }, assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "b" } })
    out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }], stopReason: "stop", usage: { input: 5, output: 2 } } })
    out({ type: "agent_settled" })
    return
  }
  if (ws) {
    out({ type: "message_start", message: { role: "assistant", content: [] } })
    for (const d of ["你", "好", "\n"]) { await wait(100); delta(d) }
    end("你好", "stop", { input: 5, output: 2 })
    out({ type: "agent_settled" })
    return
  }
  if (tool) {
    for (const d of ["我", "看", "看"]) { await wait(250); delta(d) }
    end("我看看", "toolUse", { input: 10, output: 3 })
    for (const d of ["查", "到", "了"]) { await wait(250); delta(d) }
    end("查到了", "stop", { input: 12, output: 3 })
    out({ type: "agent_settled" })
    return
  }
  if (noDelta) {
    await wait(300)
    end("你好", "stop", { input: 5, output: 2 })
    out({ type: "agent_settled" })
    return
  }
  for (const d of ["你", "好"]) { await wait(400); delta(d) }
  end("你好", "stop", { input: 5, output: 2 })
  out({ type: "agent_settled" })
}
