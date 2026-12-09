// delegate 后台化回归：不能再同步 await/180 秒卡住主会话
// 跑法：node pi/tests/delegate-background.test.mjs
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
const start = src.indexOf("function delegate(")
const end = src.indexOf("// ———————— 定时器 ————————", start)
const fn = start >= 0 ? src.slice(start, end > start ? end : start + 8000) : ""
good("delegate：找到函数", !!fn)
good("delegate：没有 180 秒硬超时", !!fn && !fn.includes("180_000") && !fn.includes("子代理超时"))
good("delegate：不再返回 Promise/await 子进程", !!fn && !/return new Promise/.test(fn) && !src.includes("await delegate("))
good("delegate：写后台 job", !!fn && fn.includes('kind: "delegate"') && fn.includes("notify: true"))
good("delegate：detached 起进程", !!fn && fn.includes("detached: true"))
good("delegate：返回 job id 提示", !!fn && fn.includes("已派给后台子代理") && fn.includes("bg_status") && fn.includes("bg_kill"))

process.exit(failed ? 1 : 0)
