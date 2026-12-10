// 顾问回归：后台一次性、memory + patch + pi 默认工具、无人格、只建议
// 跑法：node pi/tests/advisor.test.mjs
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(HERE, "..", "ext", "life-world.ts"), "utf8")
const board = readFileSync(join(HERE, "..", "bin", "board.html"), "utf8")
const lwboard = readFileSync(join(HERE, "..", "bin", "lwboard.mjs"), "utf8")
let failed = 0
const good = (name, cond, detail = "") => {
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : " → " + detail}`)
  if (!cond) failed++
}

good("顾问：有 consult_advisor 工具", src.includes('name: "consult_advisor"'))
good("顾问：独立 ROLE 分支", src.includes('ROLE === "advisor"'))
const branchStart = src.indexOf('if (ROLE === "advisor")')
const branchEnd = branchStart >= 0 ? src.indexOf("\n  }", branchStart) : -1
const branch = branchStart >= 0 && branchEnd > branchStart ? src.slice(branchStart, branchEnd) : ""
good("顾问：分支只注册 memory + patch", branch.includes("registerMemoryTools(pi)") && branch.includes("registerPatchTool(pi)") && branch.includes("return"))
good("顾问：分支不注册事件/定时器", !branch.includes("pi.on(") && !branch.includes("setInterval") && !branch.includes("setTimeout"))
const start = src.indexOf("function consultAdvisor(")
const end = src.indexOf("// ———————— 定时器 ————————", start)
const fn = start >= 0 ? src.slice(start, end > start ? end : start + 9000) : ""
good("顾问：后台 job kind=advisor", fn.includes('kind: "advisor"'))
good("顾问：带 pi 默认工具 + memory + patch", /--tools", "read,bash,edit,write,memory_search,memory_day,memory_timeline,patch"/.test(fn))
good("顾问：无人格，只给建议", fn.includes("你是一个资深顾问") && fn.includes("只给建议"))
good("顾问：不设并发上限", !/BG_MAX_PARALLEL/.test(fn))
good("主流程仍注册 memory + patch", (src.match(/^  registerMemoryTools\(pi\)$/gm) || []).length === 1 && (src.match(/^  registerPatchTool\(pi\)$/gm) || []).length === 1)
good("顾问：清理保护运行中 job 但仍截断日志", /!runningBg\.has\(jobId\) && st\.mtimeMs < cutoff/.test(src) && /f\.endsWith\("\.log"\)/.test(src))
good("看板：有顾问下拉", board.includes('id="m-advisor"') && board.includes("d.advisor"))
good("lwboard：保存/返回 advisor", lwboard.includes("data.advisor") && lwboard.includes("advisor: c.advisor"))

process.exit(failed ? 1 : 0)
