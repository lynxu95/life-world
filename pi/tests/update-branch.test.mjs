// 看板更新版本选择回归：lwctl branches / check-update --branch / update --branch 切分支与回退
// 跑法：node pi/tests/update-branch.test.mjs
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const LWCTL = join(HERE, "..", "bin", "lwctl.mjs")
const LWBOARD = join(HERE, "..", "bin", "lwboard.mjs")
const BOARD = readFileSync(join(HERE, "..", "bin", "board.html"), "utf8")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failed = 0
const good = (name, cond, detail = "") => {
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : " → " + detail}`)
  if (!cond) failed++
}
const git = (cwd, args) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } })

const root = mkdtempSync(join(tmpdir(), "lw-update-branch-"))
const origin = join(root, "origin.git")
const seed = join(root, "seed")
const deploy = join(root, "deploy")
const lwroot = join(root, "lwroot")
mkdirSync(origin, { recursive: true }); mkdirSync(seed, { recursive: true }); mkdirSync(join(lwroot, "bin"), { recursive: true })
git(origin, ["init", "--bare"])
git(seed, ["init"])
// 简单假仓库：VERSION + 假 install.sh（更新不真装）+ 带分支切换能力的假 lwctl 标记
mkdirSync(join(seed, "pi", "bin"), { recursive: true })
writeFileSync(join(seed, "VERSION"), "1.0.0\n")
writeFileSync(join(seed, "pi", "install.sh"), "#!/bin/bash\nexit 0\n")
chmodSync(join(seed, "pi", "install.sh"), 0o755)
writeFileSync(join(seed, "pi", "bin", "lwctl.mjs"), "// fake lwctl\nfunction cmdBranches() {}\n")
git(seed, ["checkout", "-b", "pi-agent-adv"])
git(seed, ["add", "."])
git(seed, ["commit", "-m", "main base"])
git(seed, ["remote", "add", "origin", origin])
git(seed, ["push", "-u", "origin", "pi-agent-adv"])
git(seed, ["checkout", "-b", "pi-agent-emotion"])
writeFileSync(join(seed, "VERSION"), "1.99.0\n")
git(seed, ["add", "VERSION"])
git(seed, ["commit", "-m", "emotion branch"])
git(seed, ["push", "-u", "origin", "pi-agent-emotion"])
// 非 pi 分支（没有 pi/install.sh）不应出现在可选列表里
git(seed, ["checkout", "pi-agent-adv"])
git(seed, ["checkout", "-b", "opencode"])
rmSync(join(seed, "pi"), { recursive: true, force: true })
writeFileSync(join(seed, "README.md"), "opencode branch\n")
git(seed, ["add", "-A"])
git(seed, ["commit", "-m", "opencode branch"])
git(seed, ["push", "-u", "origin", "opencode"])
// 假 install.sh 失败的分支，用于验证自动回滚
git(seed, ["checkout", "pi-agent-adv"])
git(seed, ["checkout", "-b", "broken-install"])
writeFileSync(join(seed, "VERSION"), "2.0.0\n")
writeFileSync(join(seed, "pi", "install.sh"), "#!/bin/bash\nexit 1\n")
chmodSync(join(seed, "pi", "install.sh"), 0o755)
git(seed, ["add", "-A"])
git(seed, ["commit", "-m", "broken install"])
git(seed, ["push", "-u", "origin", "broken-install"])
// 旧版 pi 分支（有 install.sh 但 lwctl 不支持分支切换）：不应可选/可切
git(seed, ["checkout", "pi-agent-adv"])
git(seed, ["checkout", "-b", "old-pi"])
writeFileSync(join(seed, "VERSION"), "1.5.0\n")
writeFileSync(join(seed, "pi", "bin", "lwctl.mjs"), "// old lwctl without switcher\n")
git(seed, ["add", "-A"])
git(seed, ["commit", "-m", "old pi branch"])
git(seed, ["push", "-u", "origin", "old-pi"])
// 远端领先基线分支：部署副本里再做一个本地领先提交，验证拒绝并回滚
git(seed, ["checkout", "pi-agent-adv"])
git(seed, ["checkout", "-b", "ahead-pi"])
writeFileSync(join(seed, "VERSION"), "1.88.0\n")
git(seed, ["add", "VERSION"])
git(seed, ["commit", "-m", "ahead base"])
git(seed, ["push", "-u", "origin", "ahead-pi"])
git(seed, ["checkout", "pi-agent-adv"])
git(origin, ["symbolic-ref", "HEAD", "refs/heads/pi-agent-adv"])
spawnSync("git", ["clone", "-b", "pi-agent-adv", origin, deploy], { encoding: "utf8" })
// deploy 本地未推送分支：应出现在列表并能切换/切回
git(deploy, ["checkout", "-b", "local-only"])
writeFileSync(join(deploy, "VERSION"), "1.77.0\n")
git(deploy, ["add", "VERSION"])
git(deploy, ["commit", "-m", "local only branch"])
// deploy 本地领先远端的 pi 分支：切换时应拒绝并回滚
git(deploy, ["checkout", "-b", "ahead-pi", "origin/ahead-pi"])
writeFileSync(join(deploy, "VERSION"), "1.89.0\n")
git(deploy, ["add", "VERSION"])
git(deploy, ["commit", "-m", "ahead unpushed"])
git(deploy, ["checkout", "pi-agent-adv"])
writeFileSync(join(lwroot, "repo-path"), deploy + "\n")
writeFileSync(join(lwroot, "install-mode"), "global\n")
const env = { ...process.env, LIFE_WORLD_ROOT: lwroot }
const run = (args) => spawnSync(process.execPath, [LWCTL, ...args], { env, encoding: "utf8", timeout: 30000 })

try {
  // lwctl branches
  const br = run(["branches", "--json"])
  let bj = null
  try { bj = JSON.parse(br.stdout) } catch { /* ignore */ }
  good("lwctl branches：列出可切换 pi 分支并过滤非 pi/旧分支", br.status === 0 && bj && bj.ok === true && bj.branches.some((b) => b.name === "pi-agent-adv" && b.current) && bj.branches.some((b) => b.name === "pi-agent-emotion" && b.version === "1.99.0") && bj.branches.some((b) => b.name === "local-only" && b.remote === false && b.version === "1.77.0") && !bj.branches.some((b) => b.name === "opencode") && !bj.branches.some((b) => b.name === "old-pi"), String(br.stdout || br.stderr).slice(0, 300))

const oldCheck = run(["check-update", "--json", "--branch", "old-pi"])
let ocj = null
try { ocj = JSON.parse(oldCheck.stdout) } catch { /* ignore */ }
good("lwctl check-update：拒绝不含切换功能的旧 pi 分支", oldCheck.status === 2 && ocj && ocj.ok === false && /版本过旧|切换/.test(ocj.error || ""), String(oldCheck.stdout || oldCheck.stderr).slice(0, 200))
const oldUp = run(["update", "--no-restart", "--branch", "old-pi"])
good("lwctl update：拒绝旧 pi 分支且不切分支", oldUp.status !== 0 && String(git(deploy, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "").trim() === "pi-agent-adv", `${oldUp.stdout}\n${oldUp.stderr}`.slice(-200))

const badCheck = run(["check-update", "--json", "--branch", "opencode"])
let bcj = null
try { bcj = JSON.parse(badCheck.stdout) } catch { /* ignore */ }
good("lwctl check-update：拒绝非 pi 分支", badCheck.status === 2 && bcj && bcj.ok === false, String(badCheck.stdout || badCheck.stderr).slice(0, 200))

const badUp = run(["update", "--no-restart", "--branch", "opencode"])
const branchAfterBad = String(git(deploy, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "").trim()
good("lwctl update：拒绝非 pi 分支且不切分支", badUp.status !== 0 && branchAfterBad === "pi-agent-adv", `${badUp.stdout}\n${badUp.stderr}`.slice(-240))

  // check-update --branch 目标分支（当前在 pi-agent-adv）
  const chk = run(["check-update", "--json", "--branch", "pi-agent-emotion"])
  let cj = null
  try { cj = JSON.parse(chk.stdout) } catch { /* ignore */ }
  good("lwctl check-update：目标分支标注 switch", chk.status === 0 && cj && cj.ok === true && cj.switch === true && cj.current.branch === "pi-agent-adv" && cj.target.branch === "pi-agent-emotion" && cj.target.version === "1.99.0", String(chk.stdout || chk.stderr).slice(0, 300))

  // 更新切到 emotion 分支
  const up = run(["update", "--no-restart", "--branch", "pi-agent-emotion"])
  const curBranch1 = String(git(deploy, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "").trim()
  const v1 = String(readFileSync(join(deploy, "VERSION"), "utf8")).trim()
  const result1 = JSON.parse(readFileSync(join(lwroot, "update-result.json"), "utf8"))
  good("lwctl update：切换到 emotion 分支", up.status === 0 && curBranch1 === "pi-agent-emotion" && v1 === "1.99.0", `${up.stdout}\n${up.stderr}`.slice(-300))
  good("lwctl update：结果记录分支", result1.ok === true && result1.branch === "pi-agent-emotion" && result1.fromBranch === "pi-agent-adv" && result1.toBranch === "pi-agent-emotion", JSON.stringify(result1))

  // check-update --branch 主分支应显示 switch
  const chkBack = run(["check-update", "--json", "--branch", "pi-agent-adv"])
  let cb = null
  try { cb = JSON.parse(chkBack.stdout) } catch { /* ignore */ }
  good("lwctl check-update：从 emotion 看主分支可切换", chkBack.status === 0 && cb && cb.ok === true && cb.switch === true && cb.current.branch === "pi-agent-emotion" && cb.target.branch === "pi-agent-adv", String(chkBack.stdout || chkBack.stderr).slice(0, 300))

  // 回退到主分支
  const back = run(["update", "--no-restart", "--branch", "pi-agent-adv"])
  const curBranch2 = String(git(deploy, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "").trim()
  const v2 = String(readFileSync(join(deploy, "VERSION"), "utf8")).trim()
  const result2 = JSON.parse(readFileSync(join(lwroot, "update-result.json"), "utf8"))
  good("lwctl update：可退回主分支", back.status === 0 && curBranch2 === "pi-agent-adv" && v2 === "1.0.0" && result2.toBranch === "pi-agent-adv", `${back.stdout}\n${back.stderr}`.slice(-300))

  // 目标分支 install 失败：自动切回原分支
  const broken = run(["update", "--no-restart", "--branch", "broken-install"])
  const branchAfterBroken = String(git(deploy, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "").trim()
  const vAfterBroken = String(readFileSync(join(deploy, "VERSION"), "utf8")).trim()
  const resultBroken = JSON.parse(readFileSync(join(lwroot, "update-result.json"), "utf8"))
  good("lwctl update：install 失败自动回滚原分支", broken.status !== 0 && branchAfterBroken === "pi-agent-adv" && vAfterBroken === "1.0.0" && resultBroken.ok === false && /回滚/.test(resultBroken.msg || ""), `${branchAfterBroken} ${vAfterBroken} ${JSON.stringify(resultBroken).slice(0, 200)}`)

  // 本地未推送分支：可切换过去再切回
  const localChk = run(["check-update", "--json", "--branch", "local-only"])
  let lcj = null
  try { lcj = JSON.parse(localChk.stdout) } catch { /* ignore */ }
  good("lwctl check-update：本地未推送分支可识别且标注 switch", localChk.status === 0 && lcj && lcj.ok === true && lcj.target.remote === false && lcj.switch === true && lcj.target.version === "1.77.0", String(localChk.stdout || localChk.stderr).slice(0, 240))
  const upLocal = run(["update", "--no-restart", "--branch", "local-only"])
  good("lwctl update：可切到本地未推送分支", upLocal.status === 0 && String(git(deploy, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "").trim() === "local-only" && String(readFileSync(join(deploy, "VERSION"), "utf8")).trim() === "1.77.0", `${upLocal.stdout}\n${upLocal.stderr}`.slice(-240))
  const backLocal = run(["update", "--no-restart", "--branch", "pi-agent-adv"])
  good("lwctl update：可从本地分支切回主分支", backLocal.status === 0 && String(git(deploy, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "").trim() === "pi-agent-adv", `${backLocal.stdout}\n${backLocal.stderr}`.slice(-240))

  // 本地领先远端：switch 后 merge ff 报 Already up to date，必须校验 HEAD 并回滚
  const aheadUp = run(["update", "--no-restart", "--branch", "ahead-pi"])
  const branchAfterAhead = String(git(deploy, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "").trim()
  const vAfterAhead = String(readFileSync(join(deploy, "VERSION"), "utf8")).trim()
  const resultAhead = JSON.parse(readFileSync(join(lwroot, "update-result.json"), "utf8"))
  good("lwctl update：本地领先远端时拒绝安装并回滚原分支", aheadUp.status !== 0 && branchAfterAhead === "pi-agent-adv" && vAfterAhead === "1.0.0" && resultAhead.ok === false, `${aheadUp.stdout}\n${aheadUp.stderr}`.slice(-240))

  // 工作区有未提交改动：拒绝更新
  writeFileSync(join(deploy, "VERSION"), "dirty\n")
  const dirtyUp = run(["update", "--no-restart", "--branch", "pi-agent-emotion"])
  const branchAfterDirty = String(git(deploy, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "").trim()
  writeFileSync(join(deploy, "VERSION"), "1.0.0\n")
  good("lwctl update：脏工作区拒绝更新", dirtyUp.status !== 0 && branchAfterDirty === "pi-agent-adv", `${dirtyUp.stdout}\n${dirtyUp.stderr}`.slice(-200))

  // detached HEAD：检查与更新都明确拒绝
  git(deploy, ["checkout", "--detach"])
  const detCheck = run(["check-update", "--json"])
  let dcj = null
  try { dcj = JSON.parse(detCheck.stdout) } catch { /* ignore */ }
  const detUp = run(["update", "--no-restart"])
  const detBranch = String(git(deploy, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "").trim()
  git(deploy, ["checkout", "pi-agent-adv"])
  good("lwctl：detached HEAD 明确拒绝且不误报当前分支", detCheck.status === 2 && dcj && dcj.ok === false && /detached/.test(dcj.error || "") && detUp.status !== 0 && detBranch === "HEAD", `${detCheck.stdout}\n${detUp.stdout}\n${detUp.stderr}`.slice(-260))

  // 非法 --branch 缺值拒绝
  const missingArg = run(["check-update", "--json", "--branch"])
  good("lwctl：--branch 缺值报错", missingArg.status === 2, String(missingArg.stdout || missingArg.stderr).slice(0, 160))

  // 看板 API：分支列表 / 按分支检查 / 非法分支拒绝
  const port = 19100 + Math.floor(Math.random() * 300)
  const board = spawn(process.execPath, [LWBOARD], {
    env: { ...env, LW_BOARD_HOST: "127.0.0.1", LW_BOARD_PORT: String(port) },
    stdio: ["ignore", "ignore", "pipe"],
  })
  let berr = ""
  board.stderr.on("data", (d) => { berr += String(d) })
  const base = `http://127.0.0.1:${port}`
  try {
    let upOk = false
    for (let i = 0; i < 40 && !upOk; i++) {
      try { await fetch(base + "/api/overview"); upOk = true } catch { await sleep(100) }
    }
    good("lwboard：启动", upOk, berr.slice(0, 300))
    const bres = await (await fetch(base + "/api/update-branches")).json()
    good("lwboard：/api/update-branches", bres.ok === true && bres.branches?.some((b) => b.name === "pi-agent-emotion") && bres.branches?.some((b) => b.name === "pi-agent-adv" && b.current) && !bres.branches?.some((b) => b.name === "opencode" || b.name === "old-pi"), JSON.stringify(bres).slice(0, 300))
    const bad = await (await fetch(base + "/api/update-check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ branch: "-bad" }) })).json()
    good("lwboard：非法分支名拒绝", bad.ok === false, JSON.stringify(bad))
    const cpost = await (await fetch(base + "/api/update-check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ branch: "pi-agent-emotion" }) })).json()
    let report = null
    for (let i = 0; i < 40; i++) {
      try {
        const u = JSON.parse(readFileSync(join(lwroot, "update-check.json"), "utf8"))
        if (u && u.branch === "pi-agent-emotion" && u.checked) { report = u; break }
      } catch { /* retry */ }
      await sleep(150)
    }
    good("lwboard：按选中分支检查更新", cpost.ok !== false && report && report.ok === true && report.switch === true && report.target.branch === "pi-agent-emotion", JSON.stringify(report).slice(0, 300))
    let savedTarget = null
    let bres2 = null
    for (let i = 0; i < 20; i++) {
      try { savedTarget = JSON.parse(readFileSync(join(lwroot, "update-target.json"), "utf8")) } catch { /* retry */ }
      bres2 = await (await fetch(base + "/api/update-branches")).json()
      if (bres2.selected === "pi-agent-emotion") break
      await sleep(100)
    }
    good("lwboard：检查成功后才记住所选目标分支", savedTarget?.branch === "pi-agent-emotion" && bres2.selected === "pi-agent-emotion", JSON.stringify({ savedTarget, selected: bres2.selected }))
    // 非法/非 pi 分支检查失败后不覆盖已保存目标
    await fetch(base + "/api/update-check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ branch: "opencode" }) })
    await sleep(700)
    let savedAfterBad = null
    try { savedAfterBad = JSON.parse(readFileSync(join(lwroot, "update-target.json"), "utf8")) } catch { /* ignore */ }
    good("lwboard：非 pi 分支检查失败不污染已保存目标", savedAfterBad?.branch === "pi-agent-emotion", JSON.stringify(savedAfterBad))
    const htmlOk = BOARD.includes('id="update-branch"') && BOARD.includes("/api/update-branches") && BOARD.includes("/api/update-run") && BOARD.includes("selectedUpdateBranch") && BOARD.includes("updateChecking") && BOARD.includes("resultFresh")
    good("看板：有版本/分支选择器并传 branch", htmlOk)
  } finally {
    try { board.kill("SIGTERM") } catch { /* ignore */ }
    await sleep(200)
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

process.exit(failed ? 1 : 0)
