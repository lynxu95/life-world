# life-world · pi agent

> **当前维护分支：`pi-agent-adv`（唯一在维护的 pi 版）。**
> 本仓库只维护 pi 版。`pi-agent` / `pi-agent-v2` 已归档（tag：`archive/pi-agent-20261111`、`archive/pi-agent-v2-20261111`）；
> 早期 opencode 插件版的源码已从仓库移除，只在 git 历史/归档分支里查得到。分支状态见[分支状态](#分支状态)。

给 [pi coding agent](https://github.com/earendil-works/pi) 里的陪伴角色一个会记得、会生活的世界。所有能力都跑在**本地文件 + 本地进程**上，聊天默认用本地模型，需要时借在线模型的算力。

## 目录

- [功能一览](#功能一览)
- [安装](#安装)
- [升级 / 迁移](#升级--迁移)
- [配置](#配置)
- [记忆系统](#记忆系统)
- [本地 / 在线模型](#本地--在线模型)
- [技能库](#技能库)
- [辅助感知（多模态）](#辅助感知多模态)
- [隐私：机密抽屉](#隐私机密抽屉)
- [主动关怀](#主动关怀)
- [QQ 桥接](#qq-桥接)
- [定时与家会话](#定时与家会话)
- [心跳](#心跳)
- [后台任务](#后台任务)
- [主动发出去的东西](#主动发出去的东西)
- [唤醒时补上下文](#唤醒时补上下文)
- [工具](#工具)
- [lwctl 运维命令](#lwctl-运维命令)
- [Web 看板](#web-看板)
- [客户端接入（网关）](#客户端接入网关)
- [数据位置](#数据位置)
- [分支状态](#分支状态)
- [已知限制](#已知限制)

---

## 功能一览

| 能力 | 说明 |
|---|---|
| 跨会话记忆 | 对话原文归档 JSONL；新会话首次启动注入最近 48h + 记忆地图 + 自述（非群聊，在线/本地一致） |
| FTS5 检索 | `memory_search` 查本地索引，中文 trigram；3 字以上 BM25、2 字 LIKE 回退 |
| 遗忘曲线 | 每条记忆有强度：命中加强、按半衰期衰减，只降权不删 |
| ACT-R 激活 | 检索排序叠加频率 × 近因的基级激活（`B = ln(Σ (now−t)^−d)`） |
| Hebbian 联想 | 共同召回自动连边，检索时一跳扩散带出关联记忆 |
| 印象整理 | 每天把近期对话/日记归纳成 `identity/印象.md`，本地/云端都注入 |
| 记忆星图 | 看板 3D 星图：全屏、星云背景随旋转、印象连线回真实来源 |
| 模型热切换 | `switch_model` / 看板 / `lwctl` 都能切；脚本级故障切换；`local_protect` 本地保护模式（临时只用在线）、`local_pin` 本地锁定（只留本地）——两者都按「生效会话」名单起作用 |
| 思考档位 | 本地模型可由 AI 用 `thinking` 自己调（off/低/中/高），看板本地模型右侧也能手动换；会话卡片显示每个会话的实际档位（本地/在线都显示）；只对「生效会话」名单生效，在线不调 |
| 情绪（PAD） | 主回复纯文本（不再夹带 `<pad>`/`<inner>`/`<reply>`）；情绪偏移与行为提醒由常驻 `inner` 旁路根据时间线判定（每轮真实用户对话取同窗口最近 3 条 → 全新单轮会话 → 行式 `p/a/d`+`attune`，不继承人格、跟随触发窗口模型）：`p/a/d` 写入后台状态，`attune=no`（忽略用户情绪/记账讨债/较真）时后台往时间线插提醒并在各窗口下一轮优先注入；后台用**快慢两层皮筋张力模型**：偏移只进快层（当前心情），快层约 15 分钟被拉回慢层（背景心情），慢层约 8 小时回基准；ALMA 24 个 OCC 情绪 PAD 坐标固定最近邻换算标签注入状态行（平静为基线兜底）；判定提示词要求三轴独立、含负向锚点并强调负值只表示方向不代表不好；释放提示只看唤醒 A：≥0.6 涌动提醒、≥0.8 解锁「情感宣泄」（可选）、≥0.9 解锁「情绪爆发」（可选）；`mood` 释放冻结 3 轮：从调用轮算起连续 3 轮快层保持极限值、心情显示「情绪宣泄中/情绪爆发中」，满 3 轮才回落（宣泄 P×0.4 / A×0.6 / D×0.4；爆发 P×0.4、A、D 直接降到 −0.3），10 分钟无新回复判失败并自然回落；`identity/情绪-历史.jsonl` 记录两层变化，看板「此刻」用可旋转缩放的 PAD 三维轨迹图展示当前轨迹与慢层虚线；会话卡片里 `inner` 排在 `api` 和 `home` 之间 |
| 化形（可选，默认关） | 看板「扩展功能」开启后，在线模型自动对应社区化形（deepseek=鲸鱼娘、claude=claude娘…），每轮状态行显示；本地或未登记厂商用 `form` 自己挑，看板/`identity/化形表.md` 可改映射；关着时不加任何字段，完全自由 |
| 代码编辑 | `patch` 行级哈希编辑：只给 tag + 行号，不用抄原文；`edit` 兜底 |
| Home Assistant | 默认关；看板填地址+令牌（存 `机密抽屉/钥匙串`），`ha` 工具查实体/调服务/让音箱说话 |
| 多窗口时间线 | 每个窗口每轮追加一行（48 小时），交接班时注入别的窗口最近 10 条 + 「更早还有 N 条」；群聊不参与 |
| OpenAI 网关 | 默认关；给 AnimaVN / 桌宠这类客户端一个 baseURL（`/v1`），人格与记忆仍以 life-world 为准；SSE 为真流式（按 pi 的 text_delta 边生成边发）。**AnimaVN 用 `life-world-vn`（每句行首 `<sprite:表情>`），桌宠用 `life-world-pet`**；接入步骤见 [网关接入指南](docs/gateway-clients.md) |
| 机密抽屉 | 切云端前收起前文、云端禁读，切回本地恢复；看板「扩展功能」页有总开关 |
| 主动关怀 | 随机想起、安静时段、早晨天气 |
| QQ 桥接 | 私聊 + 群聊；群聊优先在线模型；图片自动缩、文件不限大小；群会话闲置回收 |
| 日程 | `plan_next` 给自己定事，到点唤醒并保持进行中，直到关闭或被下一条顶掉 |
| 心跳 | `heartbeat` 起一条固定间隔的串（同步在场陪伴用），自动续跳、可随时停，忙时顺延 30 秒 |
| 后台任务 | `bg_run` 把长命令扔到 detached 进程；`notify: true` 跑完自动叫醒一次；`bg_kill` 可停 |
| 主动流水 | `reach_out` / `send_media` 都留档；`check_proactive` 回看，私聊每轮自动带上「最近发过什么」 |
| 辅助感知 | `perceive` 看视频/听音频/看图；主模型能看的图片不走辅助；适配 Qwen-Omni |
| 控制队列 | `lwctl` / 看板命令追加队列、按 id 回执；并发/同毫秒不再丢命令 |
| 超限自动换会话 | 上下文超限不切模型：QQ 自动新会话+重发，home 下一轮开始前换；CLI 用 `/new` |
| 技能库 | `own` / `downloaded` + `INDEX.md`；`skill_list/read/run/toggle` |
| MCP | pi 的 MCP（`~/.pi/agent/mcp.json`）在 qq/群、home、子代理和 cli 终端可用，默认走 codemode/tool-search 懒加载；服务器写 `exposure: "direct"` 可直接声明（首轮多等约 10 秒）；api 网关不加载 |
| Web 看板 | 会话/子代理/模型/AI 日程/用量/记忆星图/日记/日志/快照，一页看完；子代理可手动关闭 |
| 运维 | `lwctl` 状态、切换、日志、重启、快照、用量；桥接守护、tmp 清理、日志轮转 |

## 安装

**通用要求**

| 项 | 说明 |
|---|---|
| pi | **1.5.0+** |
| Node | **22.19+**（pi 安装器自带；桥接/索引/看板都用它。记忆索引用 `node:sqlite`，至少要 22.13） |
| 系统 | **Linux / macOS / WSL**（原生 Windows 走 WSL，没有原版方案） |
| 常驻 | `tmux`（QQ 桥接、家会话和 `inner` 旁路跑在里面；`lwctl start` 一键拉起，不注册开机项） |
| 可选 | `imagemagick` 或 `ffmpeg`（超大 QQ 图片自动缩）；OneBot v11 服务端（跑 QQ 桥接才需要）；Chrome（浏览器工具，没有也能用，只是少了真浏览器） |

### Linux

```bash
# 1) 依赖
sudo apt install -y git tmux curl          # Debian/Ubuntu；Fedora 用 dnf，Arch 用 pacman
curl -fsSL https://pi.dev/install.sh | sh  # 装 pi（自带 Node）
pi --version                               # 1.5.0+

# 2) clone + 安装
git clone -b pi-agent-adv https://github.com/lynxu95/life-world
cd life-world
./pi/install.sh --global                   # 只想在仓库目录用：--project

# 3) 启动
~/.local/share/life-world/bin/lwctl start
```

长期常驻推荐 Linux。可选：`ffmpeg` / `imagemagick`（大图自动缩）、`pilk`（QQ 语音解码）、OneBot v11 服务端（跑 QQ 桥接才需要）。

### macOS

```bash
# 1) 依赖（建议先装 Homebrew）
brew install tmux
curl -fsSL https://pi.dev/install.sh | sh
pi --version

# 2) clone + 安装
git clone -b pi-agent-adv https://github.com/lynxu95/life-world
cd life-world
./pi/install.sh --global

# 3) 启动
bash ~/.local/share/life-world/bin/start-macos.sh
```

`start-macos.sh` 会自动把 Homebrew 的 node/tmux 补进 PATH。macOS 已适配，但长期常驻（心跳、桥接、看板）仍推荐 Linux。

### Windows（WSL2，原生 Windows 不支持）

1. 管理员 PowerShell 里装 WSL2 和发行版：
   ```powershell
   wsl --install -d Ubuntu
   ```
2. 把仓库 clone 到 **Windows 盘**（例如 `C:\life-world`，WSL 里是 `/mnt/c/life-world`）。
3. 双击 clone 根目录的 **`install.bat`**：检测 WSL → 在 WSL 里装 git/tmux → 用 npm + npmmirror 装 Node/pi（国内网络也可用，全程非交互）→ 执行 `./pi/install.sh --global`。缺 git/tmux 时可能提示输入 sudo 密码。
4. 在 WSL 里配模型（见下）。
5. 双击 **`start-life-world.bat`** 启动（自动打开看板），**`stop-life-world.bat`** 停止。

手动安装也可以：WSL 里 `cd /mnt/c/life-world && ./pi/install.sh --global`（依赖自己装）。默认发行版不是安装目标时，设环境变量 `LIFE_WORLD_WSL_DISTRO`；QQ 桥接要连 Windows 侧 OneBot 时，把 `bridge.wsUrl` 改成 Windows 主机地址（`start-wsl.sh` 会打印地址）。

### 配模型

在线模型：跑 `pi` → `/login deepseek`（或设 `DEEPSEEK_API_KEY`）。

本地模型：在 `~/.pi/agent/models.json` 注册 provider，例如：

```json
{
  "providers": {
    "basalt": {
      "baseUrl": "http://127.0.0.1:8081/v1",
      "api": "openai-completions",
      "apiKey": "your-api-key",
      "models": [{ "id": "abliterated-iq3_xxs", "contextWindow": 262144, "maxTokens": 32768, "input": ["text","image"] }]
    }
  }
}
```

然后在 `life-world.json` 的 `models` 段写 `local` / `cloud`（见下）。

### 安装脚本做了什么

`./pi/install.sh --global` 会检查 pi 版本（低于 1.5.0 警告）和运行环境、建世界目录、复制颜文字库、生成世界规则（`pi/prompt/world.md`）与按需手册（`~/.local/share/life-world/help.md`）、软链扩展，并把 `browser-*`、`rpc-adapter.mjs`、`pi-qq-bridge.mjs`、`pi-home-rpc.mjs`、`pi-inner.mjs`、`inner-core.mjs`、`pad-store.mjs`、`lwctl`、`lwboard` 等放进 `~/.local/share/life-world/bin/`。

模式：`--global`（默认，所有 pi 会话加载）、`--project`（只在仓库目录生效）、`--uninstall` / `--project-uninstall`（卸载扩展，世界数据保留）。

### 常驻与启动

```bash
~/.local/share/life-world/bin/lwctl start   # 按当前平台自动挑启动脚本
~/.local/share/life-world/bin/lwctl stop    # 停掉看板和 tmux 里的 qq / home / inner
```

`start` 不会起重复实例，但会**重启**已经开着的 qq / home / inner 窗口（QQ 桥接会短暂断连一下）。

也可以用平台脚本：

```bash
bash ~/.local/share/life-world/bin/start-linux.sh    # Linux
bash ~/.local/share/life-world/bin/start-macos.sh    # macOS（自动补 Homebrew 的 node/tmux）
bash ~/.local/share/life-world/bin/start-wsl.sh      # WSL（额外提示桥接到 Windows 侧 OneBot 的地址）
# 三个脚本都支持 --stop
```

**Windows 双击**：clone 根目录的 `start-life-world.bat` / `stop-life-world.bat`；启动成功会自动打开 `http://127.0.0.1:8099/` 看板。可用 `LIFE_WORLD_WSL_DISTRO` 指定发行版。

**不注册任何开机项**：重启之后自己跑一下就行；想开机自动跑，接自己的 cron / systemd / 登录项，脚本本身不碰系统配置。

### 首次启动

角色第一次打开时会先确认人格，再介绍自己的能力，然后逐个问模型 / QQ 桥接 / 看板 / Python venv；每一项都可以「先不设置」，选择会记进 `identity/引导.md`。详细步骤见 `GUIDE.md`。

### 卸载

```bash
./pi/install.sh --uninstall        # 或 --project-uninstall
```

世界数据保留在 `~/.local/share/life-world/`。

## 检查更新 / 升级

### 先看有没有新版本

```bash
~/.local/share/life-world/bin/lwctl check-update
```

```
当前 v1.0.0 · a189395（pi-agent-adv）
远端 v1.1.0 · 3f2a1c9

落后 2 个提交：
  + 3f2a1c9 feat: 看板加更新提示
  + 01db7fb fix: 桥接重启丢消息

更新：~/.local/share/life-world/bin/lwctl update
```

这个命令**只检查，不改任何文件**：`git fetch` 之后比对本地和远端，列出落后的提交。
退出码：`0` 有更新 / `1` 已是最新 / `2` 检查失败（比如没网）。
`--json` 输出机器可读结果，`--quiet` 只给退出码，方便挂进自己的定时任务。

看板也会自动查：启动 30 秒后查一次，之后每 6 小时一次，有更新会在页面顶部亮一条提示，
点右上角「检查更新」可以立刻再查。

发现更新后，右上角按钮会变成「更新插件（N）」——**点一下就直接更新**：看板会自动重启，
十几秒后刷新回来，更新结果（成功到哪个版本 / 失败原因）会显示在页面顶部。
失败时页面会给出回滚命令，也可以到终端手动跑一次 `update` 看完整输出。

### 更新

```bash
~/.local/share/life-world/bin/lwctl update
```

只做 `git fetch` + `merge --ff-only` + `install.sh`，`life-world.json`、`worlds/default`、`pi-sessions` 都不动；默认重启看板 / qq / home / inner，加 `--no-restart` 只更新文件。仓库有未提交改动时会拒绝，先 commit / stash。

更新失败时命令会打印旧 `HEAD`，按提示回滚即可：

```bash
git -C <仓库路径> reset --hard <旧HEAD>
~/.local/share/life-world/bin/lwctl update --no-restart
```

每个版本改了什么见 [CHANGELOG.md](CHANGELOG.md)。

### 迁移（旧版 → 新版）

日常不需要，只有从一个已归档分支换到新分支时才用。

从 `pi-agent-v2`（已归档）升到 `pi-agent-adv`（数据目录不变）：

```bash
git fetch origin && git checkout pi-agent-adv && git pull
./pi/install.sh --global
```

- 数据目录结构不变，`worlds/default`、`pi-sessions`、`life-world.json` 直接沿用；
- 新配置项（`memory`、`care`、`backup`、`guard`、`cleanup`）没有写就用默认值；
- 首次启动会在后台补齐记忆索引。

## 配置

`~/.local/share/life-world/life-world.json`（完整示例见 `pi/config.example.json`）。
心跳相关的两项都可在看板「心跳与关怀」里改：`heartbeatEnabled`（总开关，关掉后不再自动醒）、
`heartbeatMaxMinutes`（单串最长分钟数，默认 20，1~1440）。

**空闲会话懒刷新**（`session` 段）：某个窗口闲了 `idleRefreshMinutes`（默认 30 分钟）之后，
**下一轮开始前**就换一个新会话——旧会话不再 resume，新消息从干净上下文起跑，连续性靠记忆和最近消息注入。
默认只开 home（`refreshHome: true`），`refreshQq` 默认关；群聊不参与，终端每次都是新会话、不需要。
看板「会话」模块里有同一个开关（分钟数 + home / QQ），改完下一轮生效，不写死。

QQ / home 在**大窗口模型（≥100k）**下，上下文接近窗口 **60%** 时会落一个换会话请求，下一轮开始前切走；
这两个会话不再走 pi 的常规阈值压缩（手动 `/compact` 保留，真溢出时的急救压缩也保留）。
小窗口模型（<100k）仍交给 pi 压缩兜底，避免系统提示词本身占掉一半时每轮都杀进程重开。
所以长聊不会隔几天就被「整理上下文」卡住，换会话时上一轮回复已经发完，不会断在半句。

```json
{
  "world": { "enabled": true, "running": true, "reviewHour": 23, "fallbackWakeTime": "09:00", "heartbeatMaxMinutes": 20, "heartbeatEnabled": true },
  "board": { "host": "127.0.0.1", "port": 8099 },
  "bridge": {
    "enabled": true,
    "ownerQQ": 123456789,
    "wsUrl": "ws://127.0.0.1:3001",
    "token": "",
    "afterglow": { "enabled": true, "delayMs": 60000, "maxRounds": 2 },
    "coalesce": { "enabled": true, "graceMs": 500, "maxMessages": 20, "maxRounds": 2 },
    "group": { "enabled": false, "keywords": [], "interjectChance": 0.05, "cooldownMs": 8000, "sessionIdleMinutes": 120, "maxFileBytes": 104857600, "maxBatchBytes": 209715200 }
  },
  "subagent": { "model": "deepseek-flash" },
  "advisor": { "model": "" },
  "multimodal": { "enabled": false, "model": "", "timeoutMs": 300000, "warnImageBytes": 8388608, "warnVideoBytes": 209715200 },
  "localModel": { "enabled": true, "keepRecent": 20, "foldToolResults": 6, "resultChars": 300, "foldingThinkingTurns": 0 },
  "models": {
    "local": "basalt/abliterated-iq3_xxs",
    "cloud": "deepseek/deepseek-flash",
    "autoFailover": true,
    "autoFailoverRoles": ["qq", "home"],
    "localHealthUrl": "",
    "cloudHealthUrl": "",
    "probeTimeoutMs": 4000,
    "cooldownMs": 60000,
    "thinking": { "defaultLocal": "off", "byRole": {}, "cloudByRole": {} }
  },
  "care": {
    "enabled": true, "quietStart": "23:30", "quietEnd": "08:00",
    "randomEnabled": true, "randomMinGapHours": 3, "randomChancePerTick": 0.02,
    "weatherEnabled": true, "weatherCity": "上海"
  },
  "homeAssistant": { "enabled": false, "sayService": "", "sayEntity": "" },
  "gateway": { "enabled": false, "host": "127.0.0.1", "port": 8100, "token": "", "model": "cloud", "timeoutEnabled": true, "timeoutSec": 120, "allowOrigins": [] },
  "backup": { "enabled": true, "hour": 4, "includePrivate": false },
  "guard": { "enabled": true, "staleSeconds": 300, "cooldownMinutes": 10, "allowRestart": true },
  "cleanup": { "tmpMaxAgeHours": 72 },
  "session": { "idleRefreshMinutes": 30, "refreshHome": true, "refreshQq": false },
  "memory": {
    "decay": { "enabled": true, "halfLifeDays": 30, "hitBoost": 0.15, "maxStrength": 3, "minStrength": 0.1 },
    "actr": { "enabled": true, "decay": 0.5, "weight": 0.2, "maxAccess": 50 },
    "association": { "enabled": true, "weight": 0.1, "learnRate": 0.05, "decayPerDay": 0.02, "maxWeight": 1, "maxNeighbors": 50, "bootstrap": true },
    "impression": { "enabled": true, "hour": 5, "days": 3, "model": "current", "maxItems": 5, "promoteAfterDays": 7 }
  }
}
```

- 总开关：`world.enabled=false` 会让扩展整体停用（需重启 pi）；
- 本地模型留空：热切换的 local 目标失效、机密抽屉停用；
- 在线模型留空：群聊回落到 `LIFE_WORLD_MODEL`；
- `board.host/port`：看板监听地址与端口；`lwctl board set` 会自动保存并重启，`LW_BOARD_HOST` / `LW_BOARD_PORT` 环境变量优先级更高。

## 记忆系统

**真相永远是文件**：`worlds/default/conversations/*.jsonl`、`diary/*.md`、`plan/*.md`、`room/*.md`、`identity/*.md`。SQLite 只是索引，删了能重建。

- **FTS5**：`memory-index.db`（trigram 分词，WAL + busy_timeout），归档时增量写入；历史由单个进程加锁回填（500 条一事务）。
- **检索路线**：FTS5 字面命中 → ACT-R 激活 + Hebbian 联想加权；本分支**不做向量检索**，需要“语义相近”的检索请参考已归档的 `pi-agent-v2`。
- **遗忘曲线**：`mem` 表存 strength/uses/last_used；检索命中 +`hitBoost`，每天按 `halfLifeDays` 衰减；排序权重 `0.7 + 0.3*min(1, strength/2)`，只降权不删。
- **记忆工具**：`memory_search`（关键词/时间/角色/范围/前后文）、`memory_day`（某天）、`memory_timeline`（一段时间的摘要）。

### 我是谁：三份文档的沉淀循环

自我认知不是一份静态档案，而是「待沉淀 → 正文 → 存档」的连续迭代：

- **正文** `identity/我是谁.md`：约 `memory.identity.maxChars`（默认 1000）字，每次会话注入（在线/本地一致）；
  文件里的「维护说明」注释段只给流程看，注入时会被剥掉。
- **待沉淀** `identity/我是谁-待沉淀.md`：想改的认知先写这里（按日期分组），**过一夜**再判；可以为空。
- **存档** `identity/我是谁-存档.md`：被替换、降级、合并掉的原文退役到这里，记原文 + 退役日期 + 理由。

每天 `memory.identity.hour`（默认 05:00）跑一次沉淀任务：判旧的待沉淀（并入 / 合并 / 舍弃）→ 改正文（超字数就把旧条目退役进存档）→ 写今天的新候选。
23:00 的回顾不再直接改正文，只写待沉淀。看板上这三份文档会出现在星图核心区（正文为主星，另两份是主星外高速绕行的「电子」）。

### 操作规范：自己维护的「别重复造轮子」清单

- **文件** `identity/操作规范.md`：跑通过的流程、这件事该先调用哪个 skill / 工具，一行一条 `- 场景 → 做法`；
  **硬上限 500 字**，超出部分注入时截断（每日沉淀会压缩）。首次启动会自动建一份带维护说明的模板（星图里能看到），删了下次启动重建。
- **每轮随系统提示词注入**（和印象、模型使用规范同一套）；文件改了下一条消息立即生效，不用重开会话。
  开头固定一句由代码兜底、文件里删不掉：「动手前先看一眼 skill/help，有没有现成工具；自己写脚本是最后选项。」
- 每天 05:00 的沉淀任务顺手去重、删过期条目；平时跑通新流程也可以随手补一行，不用等整理。

### ACT-R 激活与联想扩散（pi-agent-adv 新增）

- **ACT-R 基级激活**：每条记忆记录被检索命中的次数与时间（`access` 表），排序用 `B = ln(Σ (now−tₖ)^(−d))`（d≈0.5），同时体现近因与频率；关闭 `memory.actr.enabled` 则退回旧的强度衰减。
- **共现自举**：首次建图时，同一天相邻的对话先生成弱边（0.03，略高于每日清理阈值 0.02），之后谁先被一起召回谁就变强；
- **Hebbian 联想**：同一次检索的前几名会两两连边（`edges` 表），权重按 `learnRate` 增强、每日按 `decayPerDay` 衰减；检索时从种子做一跳扩散，把关联记忆带上来。
- 只记录 `memory_search` 真正召回的记忆；每轮强制注入历史不算“访问”。看板的记忆星图直接读 `access`/`edges`，远近与亮度就是激活/关联。

### 印象整理（双轨）

印象分**长期**和**短期**两套，都是判断，不是事件流水。

**长期** `identity/印象.md`：现在是**候补池**，不是永久五条。最多 `impression.maxItems`（默认 5）条，每条 `itemMaxChars`（默认 300）字。
写的是「当前结论」——新证据改变判断就**重写这一条**，不追加「X 日新证据…」。
每条带 `首次` 日期；持续满 `impression.promoteAfterDays`（默认 7 天）后，每天整理会判定它与持久文档是否重合：
- 已被 `我是谁` / `用户画像` 等持久文档覆盖 → 从印象池删除，不重复占位；
- 关于 AI 自己的新结论 → 写进 `我是谁-待沉淀.md` 标「升格候选」，当天 05:00 的自沉淀再判入正文；
- 关于用户的稳定结论 → 合并进 `用户画像.md`（私密/关系细节在能读写 `用户画像-私密.md` 时合并进去）；
- 退役区 `我是谁-存档.md` 出现过的内容不复活。
这样满 7 天的条目会升格或淘汰，槽位不会永久被同一批长期印象占住。`promoteAfterDays` 默认 7；设为 0 = 关闭整个升格机制，退回旧的「最多 maxItems 条」模式。
整理任务默认**沿用当前模型，不强制本地**；`memory.impression.model` / `memory.identity.model` 可设 `current`（默认）/`local`/`cloud`，显式指定才尝试切换，失败回落当前。

**短期** `identity/印象-短期.md`：`shortCount`（默认 5）条，每条 `shortMaxChars`（默认 150）字。
写最近 24 小时心里挂着的事（正在进行的、没了结的、情绪底色）。每天 `shortHour`（默认 05:00）
**整份重写**，旧内容丢弃；重写前自动留一份 `.prev`，写空/写一半可回滚。

- 每条都带「来源：日期」，之后用 `memory_day({ date })` 或 `memory_search({ from, to })` 能回查原始对话；星图上印象节点也按这个日期连到当天消息；
- **整理模型**：默认沿用当前会话模型（`memory.impression.model` / `memory.identity.model` 默认 `current`）；显式设 `local`/`cloud` 才尝试切换，失败回落当前。显式切换是**会话级**的，任务结束后不会自动恢复；本地保护/本地锁定仍会把目标重映射（保护时不用本地、锁定时不切在线）。
- 注入：长期一直带；短期只在文件 24 小时内带；**群聊不注入任何印象**（群规则禁止提画像、日记、私聊内容）；
- 看板「整理长期 / 整理短期」可各自额外触发一次，不占每天 05:00 的额度。

实测配置（RTX 5060 Ti 16G + Basalt + Qwen3.8-Flash-Next IQ3_XXS，搭配 DeepSeek Flash）：插件稳定运行，日常聊天质量不错，世界探索交给在线模型。

## 本地 / 在线模型

- 角色自己切：`switch_model({ target: "local"|"cloud"|"provider/model", reason })`；
- 人能切：`lwctl` 交互菜单 / `lwctl set qq cloud` / 看板按钮；
- 脚本兜底：模型无响应立即切另一个；工具连续失败 5 次只向模型建议「可以切在线」，不自动切；每轮探活。探活优先跟随当前模型 provider 的 `baseUrl + /models`，换本地模型/换端口自动跟着走，`localHealthUrl` 只作同源兜底；看板「健康」项也走同一套。**这三样都按会话生效**：`models.autoFailoverRoles` 名单（默认 `["qq","home"]`），名单外的会话（`cli` 终端、`api` 网关）只认手动切换——写代码时工具报错是常态，不能连着几次就把你拽去另一个模型。**「本地保护」「本地锁定」也只对名单里的会话起作用**（打游戏时只有 home/qq 会被赶到在线，你开的 cli 不受影响）。看板「模型设置」里一顿勾选：`qq` / `home` / `cli` / `api`（群聊固定不参与，子代理不加载扩展）。优先级：本地锁定 > 本地保护 > 会话名单；带 `model` 的闹钟只对名单内会话自动切。整理任务的 `model` 是显式配置（默认 `current`，不动模型）；显式 `local`/`cloud` 仍受本地保护/锁定重映射。想临时不切就用「本地锁定」（看板「模型设置」可开，`local_pin` 工具也行），和「本地保护（只用在线）」正好一对；开启本地保护时不往本地掉；
- 切换记录写进会话，恢复会话时保留；看板改 `models.local` / `models.cloud` 后，常驻会话要重启才用新模型（保存时会提示）。`lwctl` 启动常驻优先认配置，**不再让 shell 里残留的 `LIFE_WORLD_MODEL` 盖过 `models.local`**；桥接会同步看板会话级切换/`switch_model` 后的当前模型，换会话/`/new` 不会退回启动时的旧模型（保存 `models.local/cloud` 仍需重启常驻）；
- 思考档位：本地模型可以用 `thinking({ level: "off|low|medium|high" })` 自己调，看板「模型设置」本地模型右侧也能手动换。只对「生效会话」名单里的本地模型生效，在线模型不动；本地/在线来回切会恢复各自保存的档位。
- 规范文件 `worlds/default/identity/模型使用规范.md`（建议 ≤500 字）会注入 system，说明什么时候切、切换礼仪。

模型是“化形”，不是人格：本地是家、在线是进机房借算力；换模型不换人，名字和关系不变。这具身子是谁家的可以照实说，不需要回避。

## 技能库

自己的小工具和网上下的技能，按「自制 / 下载」分开放在世界目录：

```
worlds/default/skills/
├── INDEX.md          # 自动生成的索引
├── own/              # 自己手搓
│   └── weather/
│       ├── SKILL.md
│       └── scripts/
└── downloaded/       # 网上下的
    └── jd-price/
        └── SKILL.md
```

- AI 平时只知道技能库和索引在哪，不会把技能列表塞进上下文；
- `skill_list()`：扫描两个目录、刷新 `INDEX.md`，返回「技能 / 说明 / 标签 / 来源 / 状态 / 路径」；
- `skill_read({ name })`：需要正文时才读 `SKILL.md`；下载的技能会提示先确认内容；
- `skill_run({ name, script?, args?, timeout_seconds? })`：只允许跑技能目录内的脚本，默认最多 60 秒、输出截断 2 万字符；不给 `script` 就用 `SKILL.md` 的 `run:`；在线/本地都可跑（与机密抽屉无关）；
- `skill_toggle({ name, enabled })`：停用只是加 `.disabled` 标记，不删文件；停用的技能不能跑，但还能读；
- 群聊不注册这四个工具。`pi/examples/skills/own/时间/` 是一份可直接复制过去试的示例。
- Python 技能优先用 `~/.local/share/life-world/venv/bin/python`（存在时），也可用 `LIFE_WORLD_PYTHON` 指定；建 venv：`python3 -m venv ~/.local/share/life-world/venv`（在 world 外，不进快照）。

`SKILL.md` 最少写 frontmatter：

```markdown
---
name: weather
description: 查天气。想知道某地今天/明天的天气时用。
tags: 查询,天气
run: bash scripts/weather.sh
---

# 天气
`skill_run({ name: "weather" })` 会跑 `scripts/weather.sh`；也可以直接指定脚本。
```

制作规范：一个技能一个文件夹，脚本 / 参考 / 素材都收在里面；实在要放外面，在 `SKILL.md` 写清绝对路径、原因和恢复方法；下载的技能不要改上游文件。

## 辅助感知（多模态）

主模型只负责它本来就有的能力；**缺的模态**才交给辅助感知模型（推荐 Qwen3.8-Omni-Flash）：

- **视频、音频**：pi 的输入模态只有 `text/image`，必须走辅助模型；
- **图片**：主模型 `input` 含 `image` 就直接 `read`，**不走辅助**；只有主模型不支持图片时才交给辅助；
- `perceive({ path, question })`：本地文件或公网 URL。本地 Base64 超过 10MB 会先压缩（图片缩图、音视频按目标码率转码；需要 `ffmpeg` 或 `imagemagick`），压不进去就如实告诉 AI 去和用户商量分段；URL 直接交给百炼服务端拉取，不本地中转；
- **B 站 / 抖音**：直链常被防盗链挡住（Referer/UA/cookie），Omni 服务端拉不动；下载到 `tmp/`（低清晰度、只下相关片段、看完删）再喂本地文件。工具压缩产生的临时文件即时清理；
- 看板「模型 → 辅助感知」选 `provider/model`，留空即停用。
- 实测：Qwen3.8-Omni-Flash 图片 / 视频可用（生产机，2026-11-11）；B 站/抖音直链被防盗链挡住时按下面的下载流程走。

Qwen3.8-Omni-Flash 官方限制：图片 URL 20MB/张、音频 2GB/3 小时、视频 2GB/2 小时；Base64 一律**编码后 <10MB**。推荐在 `~/.pi/agent/models.json` 注册 DashScope provider：

```json
"dashscope": {
  "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1",
  "api": "openai-completions",
  "apiKey": "sk-…",
  "models": [{ "id": "qwen3.8-omni-flash", "contextWindow": 1000000, "maxTokens": 8192, "input": ["text", "image"] }]
}
```

然后把 `multimodal.model` 设成 `dashscope/qwen3.8-omni-flash`。`input` 写 `text/image` 只是让 pi 的模型列表认识它；音视频由扩展直接调 API。

**边界**：`perceive` 只读 `room/`、`表情包/`、`语音/`、`tmp/`，机密抽屉直接拒绝；不会把主模型能做的事默认丢给 Omni。

## 隐私：机密抽屉

- 切到**任意非本地模型**前，先按会话打开 `worlds/default/机密抽屉/sessions/<sessionId>.json`，把切换前的对话与工具结果对云端屏蔽；写不进去就拒绝切换（fail-closed）。
- 云端请求里看不到切换前历史，只会看到一句「【机密内容，请回家后再看】」；`用户画像-私密.md` **不预加载**，本地需要时自己读，云端禁止打开整个 `机密抽屉/`（`read/write/edit/patch/grep/find/ls/bash` 命中即拦）。
- 切回本地自动恢复；没配 `models.local` 时抽屉整体停用。看板「扩展功能」页有总开关 `privacy.drawer`，关掉后不做任何隔离（云端可读）。
- 按会话隔离，一个会话合上不影响另一个；状态文件坏了按“开着”处理。
- 机密抽屉只做文件夹弱排除 + 切换前上下文标签替换，与情绪/PAD、记忆块、技能脚本、时间线等其它功能无关；在线/本地在其它功能上一律一致。

## 主动关怀

- 安静时段外，距上次至少 `randomMinGapHours` 小时，每 tick 以 `randomChancePerTick` 概率触发一次「想起你」，角色自己决定 `reach_out` 还是 `[SILENT]`；
- 关掉 `randomEnabled` = 全天安静（看板可一键开关）；
- 天气走 `bin/weather.mjs`（Open-Meteo，国内可直连）：每天首次对话自动刷新成 `weather.json`，当天有效的天气会进每轮状态行（只放天气和今天高低温，现查温度用 `weather`）；
  角色可用 `weather({ city, remember })` 换默认城市（出差时用），`lwctl weather [城市]` 可手动刷新。

## QQ 桥接

```
QQ ←→ OneBot v11 正向 WS ←→ pi/bin/qq-bridge.mjs ←→ pi --mode rpc
```

- **私聊**：固定会话 `qq-chat`，文件持久化，重启接着聊；
- **群聊**：每个群一个 `qq-group-<群号>`；配了 `models.cloud` 时群聊与判官都用在线模型；群配置 2 秒热加载；闲置 `group.sessionIdleMinutes`（默认 120 分钟）后回收子进程，有人说话会自动重开；
- **触发**：@ / 关键词 / 随机插话概率；冷却与频率上限可配；
- **附件**：图片 >8MB 自动缩到 1568px（需 imagemagick/ffmpeg），私聊文件不设上限、流式落盘到 `tmp/`；群聊也收文件（默认单文件 100MB、单批 200MB，`group.maxFileBytes` / `group.maxBatchBytes` 可调；只给 base64 的实现仍受 40MB 内存上限），路径交给模型读；**私聊语音**先让 OneBot 转 mp3、不成再试 wav，落到 `tmp/`，文件按**真实文件头**命名（OneBot 常原样回 SILK，这时是 `.silk`）；往外挂解码器（插件自己的 venv 里 `python -m pip install pilk`，或 C 版 `silk_v3_decoder`）就自动转成 `.wav`；一个都没有时，文档会让 AI 自己往 venv 装 pilk（要编译器），装不了才如实说「听不了」；群聊语音暂不处理；
- **跨窗口提醒**：QQ 私聊每条消息前，会附一句「上一条 QQ 消息之后，别的窗口有对话：终端 N 条（时间范围）」——
  纯代码统计、只给条数不给内容，AI 想知道细节自己用 `memory_search` 翻。
- **连续在场**（特殊心跳）：`heartbeat({ continuous: true })` —— 说完就接下一跳，不按间隔，直到心跳时长上限；
  同时只能一条，其他心跳会让路，看板标「连续在场」。很费 token，只有用户明确要求并确认后才开。
- **唤醒落点**：从 QQ 私聊里起的日程 / 心跳，到点回到**那个私聊**里触发一轮（桥接在线时）；
  桥接不在线才回后台窗口、走 `reach_out`；终端 TUI 里起的心跳只回到**那个终端**，窗口关掉后心跳会被结束
  （正常退出立即，异常退出最多一个 tick 内清理）、不回落；其它窗口起的日程照旧回后台。
- **余波**：发完 60 秒没回补一拍，最多两拍，`[SILENT]` 不发；提示词只做兜底，QQ 常驻提示里要求「尽量一次说完」；生成期间用户回来了这句就作废，没发出去也不续下一拍；看板「扩展功能 → 余波 · QQ 私聊」可改开关、间隔秒数和轮次（1/2 次），保存约 2 秒生效；
- **忙时合并**：AI 在处理上一轮时你连发几条，桥接先把旧回复压住，等这一轮结束后把这些消息打包给 AI 做一次「投递复核」；AI 可以沿用/补充旧回复，也可以重写，桥接只发最终那份，不再一叠过时回复；
- **outbox**：`reach_out` 写文件，桥接补发最近 3 天；状态文件丢了只补 `since` 之后的新条目，不会把当天已发过的整段重发；
- **先应一声就先发**：模型调工具前先说了话，桥接把这句立刻发出去（一条用户消息只放行一次）；模型闷头调工具时桥接不代发任何提示，安静等最终结果。
- **卡死自愈**：一轮超过 `bridge.idleTimeoutSec`（默认 600 秒，设 0 关闭）没有任何动静，桥接自动 `abort` 并在 QQ 说一句「刚才那轮卡住了，我掐了重来」。

OneBot 只监听 `127.0.0.1` 时用 SSH 隧道；同机部署直接 `ws://127.0.0.1:3001`。

### 私聊指令

私聊里发下面三条，只有 `bridge.ownerQQ` 本人能用。
它们**不进会话队列**——AI 正卡在一轮里的时候照样生效。

| 指令 | 作用 |
|---|---|
| `/show` | 看在忙什么：正在跑的工具、参数摘要、这一轮已经跑了多久；没在忙就回「没在忙。上次动过是 X 前。」 |
| `/stop` | 中断当前这一轮：先发 `abort`，3 秒没停住再补 `abort_bash`；被打断的那一轮不会把半截话发出来 |
| `/new` | 清掉当前私聊会话，重开一段 |

看板上也有对应的「正在忙 · 多久 · 工具」和「中断」按钮，效果和 `/stop` 一样。

## 定时与家会话

- `plan_next` 开活动时可指定 `model: local|cloud`，到点先切模型再唤醒；
- **日程**：`plan_next` 定，到点唤醒并保持 active；下一条开始时上一项还没关，会强制关闭并提醒；安静时段只管随机想念，日程照常醒；
- **心跳**：见下方「心跳」一节——它和日程平行，不属于任何日程；
- **留档**：心跳每一跳触发后标成 `fired` 不删，看板能看到这一串几点醒过；日程关闭后标成 `closed` 保留，显示为「已结束」。两者都在 24 小时后由调度清理；
- 家会话（`home-rpc.mjs`，`LIFE_WORLD_ROLE=home`）负责：闹钟、每日回顾（默认 23 点）、早上兜底（默认 09:00 后）、桥接守护、每日快照/清理/衰减；
- `home-rpc.mjs` 的 pi 子进程退出后自动重启（2s 起指数退避，最长 60s；稳定跑满 1 分钟重置）；
- 家会话每次重启新建会话，连续性靠归档记忆；QQ 私聊不变。
- 旁路 `inner`（`inner.mjs`，`lwctl restart inner`）：常驻监听时间线，每轮真实用户对话的 AI 最终回复触发；取同窗口最近 3 条送进全新单轮判定（不继承人格、跟随触发窗口模型），行式输出 `p/a/d/reason/attune`；`p/a/d` 写回 `identity/情绪.json`，`attune=no` 时后台往时间线插一条提醒（各窗口下一轮优先注入）；原始输出不进时间线，失败只记日志不影响聊天。

## 心跳

心跳是**同步在场陪伴**用的：用户需要你一直在线的时候（陪用户加班、等一段聊天的回音、一起看一场直播），
每隔 N 分钟在当下醒一次，而不是一天几次的「睁眼」。

```js
heartbeat({ reason: "陪用户把这段路走完", every_minutes: 3, note: "看看用户还在不在" })
heartbeat_stop({ chainId: "hb-…" })
```

- 独立于日程：活动关了心跳照跳；同时最多 2 条串；
- 理由只写一次，之后每一跳都带着；每跳结束自动续下一跳，最多 60 跳；
- 单串总时长受 `world.heartbeatMaxMinutes` 限制（默认 20 分钟，1~1440，可在看板「心跳与关怀」里改）；间隔 `every_seconds` 最短 10 秒、最长 60 分钟（`every_minutes` 可写小数）；连续在场模式例外，2 秒起；
- 到点若 AI 正忙，顺延 30 秒再试，不会被跳过；
- 触发过的跳标 `fired` 留档；被手动停掉、还没触发的跳标 `cancelled`（看板显示「未执行」），24 小时后清理。

> 等某个具体任务跑完，别用心跳轮询——用 `bg_run({ notify: true })`，跑完会自己叫醒一次。

## 后台任务

生图、转码、下载、长脚本这类命令，别用 `bash` 硬等——那一轮会被钉死。

```js
bg_run({ command: "python gen.py", label: "画图", notify: true })   // 立刻返回 job id
bg_status({ id })        // 运行中 / 完成 / 失败（带退出码或终止信号）
bg_output({ id, tail })  // 读日志尾部，默认 40 行、最多 500 行
bg_kill({ id })          // 连同进程组一起停
```

- `notify: true`：任务跑完自动叫醒一次（tick 每 30 秒扫一次），报告退出码或终止信号；
- 同时最多 3 个后台任务；job 与日志 7 天后清理，单份日志超 20MB 截断到 1MB；
- 命令和输出落在 `$ROOT/bg/`，**别把密钥写进命令行**。

## 主动发出去的东西

`reach_out` 和 `send_media` 每成功发一次，都会在 `worlds/default/proactive/YYYY-MM-DD.jsonl` 记一笔
（消息 / 图片 / 语音 / 文件，带私聊或群聊目标）。

- AI 隔很久才回你的时候，用 `check_proactive({ hours: 24 })` 回看「我之前发过什么」；
- 私聊每轮 prompt 前也会自动附一句「你最近主动给用户发过：…」——避免「AI 定时道晚安，你第二天才回，
  AI 却以为是你主动找 AI」；
- 这里只记**已经发到 QQ、你本人看得到**的内容；日记、机密抽屉不会进来；流水 7 天清理。

## 唤醒时补上下文

home（后台那个「总脑」）在日程、心跳、想起你、早上这些定时唤醒时，会附一段：

```
—— 你不在的这段时间，其他窗口 ——
[QQ私聊 09:23] 用户：图发我看看
[QQ私聊 09:23] 你：v2 来了…
```

数据来自所有窗口共享的对话归档（带 `src` 区分来源），只取上次唤醒之后的新内容，发送成功后才推进水位；
跨窗口原文不再按在线/本地限制，唤醒时一律可喂（与机密抽屉无关）。

## 工具

`plan_next` · `check_alarm` · `cancel_alarm` · `heartbeat` · `heartbeat_stop` · `bg_run` · `bg_status` · `bg_output` · `bg_kill` · `check_proactive` · `reach_out` · `send_media` · `group_chat` · `kaomoji` · `memory_search` · `memory_day` · `memory_timeline` · `skill_list` · `skill_read` · `skill_run` · `skill_toggle` · `perceive` · `delegate` · `consult_advisor` · `gal_choice` · `switch_model` · `thinking` · `local_protect` · `form` · `weather` · `ha` · `patch` · `web_search`

- `web_search` 走 TinyFish keyless，免 API Key；
- `delegate` 后台派发独立 `pi -p` 子进程，立刻返回，不占当前这一轮；深度 1 层，不设硬超时；用 `bg_status` / `bg_output` 查、`bg_kill` 关，看板「会话」也会列出来；
- `consult_advisor` 一次性后台顾问，用看板「模型设置 → 顾问」配的旗舰模型；无人格/上下文，带 read/bash/edit/write + patch + memory，默认只给建议，要动手需 brief 明确写「请直接修改/执行」；完成走后台通知；
- `gal_choice` 终端单选面板，自动追加「其他（自己输入）」。

## lwctl 运维命令

```bash
lwctl                       # 交互菜单：会话/看板/快照/日志/用量/重启
lwctl status                # 各会话当前模型
lwctl set qq cloud          # 直接切
lwctl backup [--private]    # 世界快照到 worlds/backup（git 增量）
lwctl backups               # 最近快照
lwctl backup --gc           # 压缩快照仓库
lwctl backup --reset        # 删除快照目录（手动清理）
lwctl tail [qq|home|inner|debug]  # 看日志
lwctl restart [qq|home|inner|gateway|all] # 重启常驻窗口
lwctl start                 # 起全部常驻（看板 + tmux 里的 qq / home / inner，按平台挑脚本）
lwctl stop                  # 停全部常驻
lwctl branches [--json]     # 列可更新的远程分支（只看 pi 版分支）
lwctl check-update --branch <分支>  # 检查目标分支（含是否需要切换分支）
lwctl update [--no-restart] [--project] [--branch <分支>]
                            # 拉代码（可切换/回退分支）+ 重装脚本/提示词；数据/配置不动，默认重启
lwctl usage [天数]           # token/费用/云端本地/切换次数
lwctl board [start|stop|restart|status]  # Web 看板
lwctl board set <地址> <端口>             # 保存监听设置并重启（如 0.0.0.0 8099）
lwctl board host <地址>                   # 只改监听地址（0.0.0.0 = 局域网）
lwctl board port <端口>                   # 只改监听端口
```

心跳：每个 pi 进程每 5 秒写 `status/<role>-<pid>.json`；看板/lwctl 只显示 PID 存活且 90 秒内有过心跳的会话。`lwctl set` / 看板操作追加到 `control/commands-YYYY-MM-DD.jsonl`，目标进程按 `(at, id)` 水位消费、回执到 `control-acks/`；连点/并发不会被覆盖，同一毫秒也不会吞命令。

## Web 看板

```bash
lwctl board                     # 默认 http://127.0.0.1:8099
lwctl board set 0.0.0.0 8099    # 保存为局域网可访问，并重启看板
lwctl board host 0.0.0.0        # 只改监听地址
lwctl board port 8098           # 只改监听端口
lwctl board status              # 看运行状态、地址、接口是否正常
lwctl board stop                # 停止
```

监听地址和端口写在 `life-world.json` 的 `board` 段；`LW_BOARD_HOST` / `LW_BOARD_PORT` 环境变量优先级更高，适合临时覆盖。

页面为深浅双主题（侧栏「主题」切换：深 / 浅 / 跟随系统），带星尘/流星背景、鼠标聚光与块级入场动效；桌面左侧竖轨导航、手机底部胶囊导航，分「概览 / 日程 / 记忆 / 扩展功能」四个标签页：

- **概览**：**此刻**（当前情绪来自 PAD 后台状态：左侧情绪标签/强度/释放提示、背景心情、P/A/D 三条轴状态与快慢层说明；右侧无边框渐变融入面板的三维情绪场——球面经纬网格、A 轴释放阈值刻度（0.6/0.8/0.9）、渐变坐标轴、快层与慢层细虚线轨迹、情绪场（快层当前点三维球壳场域，半径取到最近邻情绪中心的一半 + 快慢张力连线）、事件/释放/流动光点，支持 1h/6h/24h、快层/慢层/情绪场/阈值场图层开关、聚焦快层/聚焦慢层（快层或慢层当前点居中放大）、重置视角、放大全屏、拖动旋转/滚轮缩放/悬停读数）、会话（含「正在忙 · 多久 · 工具」和「中断」按钮）、**模型设置**（含本地/在线/分身/顾问/辅助感知、**本地保护 / 本地锁定**，以及**「生效会话」**——`qq` / `home` / `cli` / `api` 勾选，决定自动切换与两个锁作用于谁）、快捷操作、健康、看板监听、7 天用量、**AI 日程**时间线。
- **扩展功能**：**机密抽屉总开关**（含抽屉里的文件列表，跳过聊天备份）、**心跳与关怀**（心跳开关、单串时长、随机想起、安静时段）、**Home Assistant**（地址+令牌+播报）、**OpenAI 网关**（BaseURL 地址/端口/模型/token/超时）。
- 「检查更新」：发现新版本会变成「更新插件（N）」，点一下就更新并自动重启看板；更新栏新增「版本」下拉，可选择远程分支（如切到 `pi-agent-emotion` 测试，不行再切回 `pi-agent-adv`）。
- **记忆**：**记忆星图**（Canvas 3D + 跟随旋转的星云背景 + 中心浓/外侧薄的柔焦雾 + 上层分形云团；中心白色主星是自动注入的 identity 文档——我是谁/心情/用户画像/系统提示词/模型规范/操作规范，主星之间是白色虚线、轻微呼吸发光；主星外还有一圈**辅助文档**（我是谁-待沉淀/我是谁-存档），比主星小一圈，画成空心虚线环 + 亮核、拖一段彗尾、脉冲式发光，像核外电子一样高速绕行（各自一个倾斜的轨道面，转速约主星七倍；待沉淀暖珊瑚，存档冷灰蓝，各自一条极淡虚线连回父星）；长期印象环外推让出这层；内外圈差速旋转（内快外慢，平均速度不变）；印象是金色大星，金色虚线连真实来源；召回边随机跑神经电流，普通边快、金色/琥珀边慢；点击节点沿边放电；悬停降速并聚焦邻居，普通节点与主星悬停都显示标题，主星选中也显示；支持拖拽/缩放/全屏）、**印象墙**（含「立即整理」，不影响 05:00 的每日整理）、FTS5 记忆检索 + **系统提示词**编辑（写入 `identity/系统提示词.md`，和世界规则一起注入 system，标签「系统提示词」，上限 4000 字）、日记/某天（单独一行）、日志、手动快照。

**监听**：默认只绑 `127.0.0.1`；改成 `0.0.0.0` 后局域网内可访问。

## 客户端接入（网关）

life-world 可以当一个 **OpenAI 兼容服务**给别的终端用——人格、记忆、工具都还在 life-world 这边，客户端只管显示。

**三步**：看板「扩展功能 → 网关」勾启用 → 填 **BaseURL**（`http://[地址]:[端口]/v1`，默认 `127.0.0.1:8100`）→ 选实际模型、按需设 token，保存并重启。监听 `0.0.0.0` 让局域网能连时必须设 token，否则网关拒绝启动。

**三个模型名**（只决定「终端约定」，不影响实际模型）：

| 模型 | 给谁 | 约定 |
|---|---|---|
| `life-world` | 通用聊天前端 | 无 |
| `life-world-vn` | AnimaVN 视觉小说 | 每句台词行首写 `<sprite:表情>` |
| `life-world-pet` | dsh-pet-indesktop 桌宠 | 回复一两句 |

**AnimaVN**：BaseURL 填 `http://<IP>:8100/v1`、模型选 `life-world-vn`。AnimaVN 插件页的「标签格式」保持默认 `<sprite:{表情}>`，和网关提示词对齐，否则立绘不切；表情名优先匹配卡上的差分，其次内置 16 个基础表情，再不行走 bge 兜底。

**dsh-pet-indesktop**：BaseURL 同上，模型选 `life-world-pet`。

客户端发来的历史会被丢弃、只认最后一条 user（人格与记忆以 life-world 为准），所有客户端共用一个会话排队跑。鉴权、跨源、报错对照等细节见 **[网关接入指南](docs/gateway-clients.md)**。

## 数据位置

```
~/.local/share/life-world/
├── worlds/default/          # 世界数据（真相）
│   ├── identity/            # 我是谁（+待沉淀/存档）、用户画像、情绪（PAD 状态 情绪.json、历史 情绪-历史.jsonl，心情.md 自动展示）、模型使用规范、操作规范、系统提示词
│   ├── conversations/       # 对话原文 JSONL
│   ├── diary/ plan/ room/
│   ├── 机密抽屉/             # 私密画像 + 抽屉状态/原文
│   ├── 表情包/ 语音/ outbox/ tmp/
│   ├── proactive/           # 主动发送流水（消息/图片/语音，7 天清理）
│   └── world.json           # 闹钟与每日标记
├── worlds/backup/           # git 快照（不含 models/node_modules）
├── memory-index.db          # FTS5 + 强度 + 激活/联想索引（可重建）
├── bg/                      # 后台任务 job / 日志（7 天清理）
├── .wake-context.json       # 唤醒喂上下文的读取水位
├── pi-sessions/             # pi 会话文件
├── status/                  # 会话心跳
├── control/                   # 控制命令队列（commands-YYYY-MM-DD.jsonl）
├── control-acks/              # 每条命令的回执
├── control.json / control-state.json   # 旧版兼容（只读一次）
├── life-world.json          # 配置
├── pi-kaomoji.json
└── bin/                     # 安装的脚本
```

## 分支状态

| 分支 | 状态 | 说明 |
|---|---|---|
| `pi-agent-adv` | **当前维护** | 唯一在维护的 pi 版；新功能都进这里 |
| `pi-agent` | 已归档 | 轻量稳定版；归档 tag `archive/pi-agent-20261111` |
| `pi-agent-v2` | 已归档 | 增强版（保留向量检索）；归档 tag `archive/pi-agent-v2-20261111` |
| `opencode`（原 `main`） | 历史 | 早期 opencode 插件版，源码已移除；归档 tag `archive/main-20261111` |

> 归档分支不再接收功能更新；需要旧版代码时用对应 tag 检出。`pi-agent-adv` 不依赖 v2 的语义向量检索，二者是并行实现，不是前后代关系。

## 已知限制

- 记忆星图背景图是 `pi/bin/nebula.jpg`，由 lwboard 的 `/nebula.jpg` 路由提供；换图只换文件，覆盖倍数在 `board.html` 里调；
- 本分支不做向量检索；需要语义相似检索时参考已归档的 `pi-agent-v2`（保留 jina 向量 + FTS 混合），或自行接；
- 辅助感知的 `perceive` 是扩展直连模型 API，**不计入 pi 会话用量统计**；看板「今日 / 用量 · 7 天」已写明口径；
- 上下文超限会自动换会话：QQ 由桥接 `newSession` + 重发同一条，home 在下一轮开始前换；CLI 需要自己 `/new`；不再误切模型；
- B 站/抖音直链常被防盗链挡住（Referer/UA/cookie），Omni 服务端拉不动；按《辅助感知》里的下载流程走（低清晰度、只下相关片段、看完删）；
- 看板默认只监听本机，需要局域网访问时在「看板监听」里改成 `0.0.0.0`；
- 群会话不跨桥接重启保留（靠归档记忆续上）；
- 家会话每次启动是新会话（归档记忆负责连续）；
- 备份不做自动清理，用 `lwctl backup --gc/--reset` 手动处理；
- 主开发和日常使用都在 Linux；macOS / WSL 的安装与启动脚本已适配（未长期实测），**长期运行**（心跳、桥接、看板）仍以 Linux 为主，别的平台遇到问题按普通 bug 报。
