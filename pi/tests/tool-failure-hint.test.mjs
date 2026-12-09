// 工具失败兜底回归：连续 5 次只建议切在线，不自动切
// 跑法：node pi/tests/tool-failure-hint.test.mjs
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(HERE, "..", "ext", "life-world.ts"), "utf8")
let failed = 0
const good = (name, cond, detail = "") => {
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : " → " + detail}`)
  if (!cond) failed++
}
const start = src.indexOf('pi.on("tool_execution_end"')
const end = src.indexOf('// —— 工具 ——', start)
const block = start >= 0 ? src.slice(start, end > start ? end : start + 5000) : ""
good("工具失败：找到 handler", !!block)
good("工具失败：阈值是 5 次", block.includes("toolFailures >= 5") && block.includes("/5"))
good("工具失败：不自动 failover", !block.includes("failoverToOther("))
good("工具失败：向模型注入建议", block.includes("sendMessage") && block.includes('deliverAs: "steer"'))
good("工具失败：只在本地且配了在线时建议", block.includes("o.cloud") && block.includes("cur === o.local"))
good("工具失败：有冷却", block.includes("lastToolFailureHintAt") && block.includes("10 * 60_000"))
good("工具失败：建议里给出 switch_model", block.includes("switch_model({ target:") && block.includes("cloud"))

process.exit(failed ? 1 : 0)
