// 看板结构回归：重写样式/骨架时，JS 引用的控件与分区不能被漏掉
// 跑法：node pi/tests/board-structure.test.mjs
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const html = readFileSync(join(HERE, "..", "bin", "board.html"), "utf8")
let failed = 0
const good = (name, cond, detail = "") => {
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : " → " + detail}`)
  if (!cond) failed++
}

const bodyStart = html.indexOf("<body>")
const scriptStart = html.indexOf("<script>")
const scriptEnd = html.lastIndexOf("</script>")
const body = bodyStart >= 0 && scriptStart > bodyStart ? html.slice(bodyStart, scriptStart) : ""
const js = scriptStart >= 0 && scriptEnd > scriptStart ? html.slice(scriptStart + 8, scriptEnd) : ""

good("看板结构：找到 body 与内联脚本", !!body && !!js)

const ids = [...body.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1])
const dup = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))]
good("看板结构：页面 id 不重复", dup.length === 0, dup.join(", "))

const used = [...new Set([...js.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]))]
const missing = used.filter((id) => !ids.includes(id))
good("看板结构：JS 引用的 id 全部存在", missing.length === 0, missing.join(", "))

let syntaxOk = false
try { new Function(js); syntaxOk = true } catch { syntaxOk = false }
good("看板结构：内联脚本语法可解析", syntaxOk)

const tabs = ["overview", "schedule", "memory", "ext"]
good(
  "看板结构：四个 tab 与面板齐全",
  tabs.every((t) => body.includes(`data-tab="${t}"`) && body.includes(`id="tab-${t}"`)),
)

const must = [
  "ambient", "theme", "update-btn", "update-bar", "heartbeat", "sessions", "subagents",
  "sysprompt-text", "sysprompt-save", "sysprompt-count", "sysprompt-hint", "day-content", "dates",
  "today-tiles", "tiles", "bars", "events", "m-local", "m-thinking", "m-cloud",
  "m-subagent", "m-advisor", "m-vision", "lp-enabled", "mf-enabled", "af-roles",
  "health", "board-save", "log-follow", "log-target", "star-shell", "graph",
  "star-full", "imp-list", "results", "dates", "day-content",
]
const missingControls = must.filter((id) => !ids.includes(id))
good("看板结构：关键控件齐全", missingControls.length === 0, missingControls.join(", "))

good(
  "看板结构：光影层元素还在",
  body.includes('class="cursor-glow"') && body.includes('class="now-aura"') &&
    body.includes('<canvas id="ambient"') && body.includes('id="ambient" class="ambient" aria-hidden="true"'),
)
good(
  "看板结构：主题与星图局部 token 规则仍在",
  html.includes('data-theme="light"') && html.includes("prefers-color-scheme:light") &&
    /\.star\{[^}]*--check:/.test(html),
)
good(
  "看板结构：移动端安全区与底部导航处理在",
  html.includes("env(safe-area-inset-bottom)") && html.includes("env(safe-area-inset-top)"),
)
good(
  "看板结构：动效降级与标题回退仍在",
  html.includes("prefers-reduced-motion:reduce") && html.includes("animation:none!important") &&
    html.includes("@supports not ((-webkit-background-clip:text) or (background-clip:text))") &&
    js.includes('getContext("2d")') && js.includes("reduceMotion"),
)
good(
  "看板结构：印象墙 5 列、扩展页等高与模块动效规则仍在",
  /\.imp-grid\{[^}]*repeat\(5,\s*minmax\(0,\s*1fr\)\)/.test(html) &&
    /@media\s*\(max-width:900px\)\{\.imp-grid\{grid-template-columns:repeat\(3,/.test(html) &&
    /#tab-ext\s+\.dash\.single\s*>\s*main\{[^}]*display:grid[^}]*align-items:stretch/.test(html) &&
    /#tab-ext\s+\.dash\.single\s*>\s*main\s*>\s*section\{height:100%\}/.test(html) &&
    /section:not\(\.now\)::after/.test(html) && /\.tl-dot\{[^}]*--dot-glow/.test(html) &&
    /section\{border-radius:26px;isolation:isolate\}/.test(html) && html.includes("overflow-x:clip"),
)

process.exit(failed ? 1 : 0)
