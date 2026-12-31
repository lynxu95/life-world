// lwctl 常驻启动模型回归：shell 里残留的 LIFE_WORLD_MODEL 不能覆盖 models.local
// 跑法：node pi/tests/lwctl-model.test.mjs
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const LWCTL = join(HERE, "..", "bin", "lwctl.mjs")
let failed = 0
const good = (name, cond, detail = "") => {
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : " → " + detail}`)
  if (!cond) failed++
}
const read = (p, f = "") => { try { return readFileSync(p, "utf8") } catch { return f } }

const root = mkdtempSync(join(tmpdir(), "lw-lwctl-"))
const fakeBin = join(root, "bin")
mkdirSync(fakeBin, { recursive: true })
const tmuxLog = join(root, "tmux.log")
const fakeTmux = join(fakeBin, "tmux")
writeFileSync(fakeTmux, `#!/bin/sh\necho "$@" >> "${tmuxLog}"\ncase "$1" in has-session) exit 1;; *) exit 0;; esac\n`)
chmodSync(fakeTmux, 0o755)
// lwctl restart 会先检查 bin 里的常驻脚本是否存在
for (const f of ["pi-qq-bridge.mjs", "pi-home-rpc.mjs", "pi-inner.mjs", "lw-gateway.mjs"]) writeFileSync(join(fakeBin, f), "// fake\n")
writeFileSync(join(root, "life-world.json"), JSON.stringify({
  models: { local: "basalt/qwen4-35b-a3b", cloud: "qwen-token-plan-cn/qwen3.8-flash", autoFailoverRoles: ["qq", "home"] },
}))
// 残留一个「保护已关」的锁文件，顺带覆盖 local-lock 分支不能丢配置模型
writeFileSync(join(root, "local-lock.json"), JSON.stringify({ enabled: false }))

try {
  const r = spawnSync(process.execPath, [LWCTL, "restart", "qq"], {
    env: { ...process.env, LIFE_WORLD_ROOT: root, LIFE_WORLD_MODEL: "ninfer/qwen3.8-27b", TMUX_LOG: tmuxLog, PATH: `${fakeBin}:${process.env.PATH || ""}` },
    encoding: "utf8",
    timeout: 20000,
  })
  const out = String(r.stdout || "") + String(r.stderr || "")
  const cmd = read(tmuxLog)
  good("lwctl：启动成功", r.status === 0 && /✓ qq/.test(out), out.slice(-300))
  good("lwctl：提示忽略环境变量", out.includes("忽略环境变量 LIFE_WORLD_MODEL=ninfer/qwen3.8-27b"), out.slice(-300))
  good("lwctl：用配置里的本地模型", cmd.includes("LIFE_WORLD_MODEL='basalt/qwen4-35b-a3b'"), cmd)
  good("lwctl：没有把 ninfer 带进启动命令", !cmd.includes("ninfer"), cmd)
} finally {
  rmSync(root, { recursive: true, force: true })
}

process.exit(failed ? 1 : 0)
