# life-world · pi 版

> 本目录是 life-world 的 **pi 1.5.0 版**，仓库里只有这一版。
> 分支：`pi-agent-adv` 是**当前唯一维护的版本**；`pi-agent` / `pi-agent-v2` 已归档（对应 tag 保留），
> 早期 opencode 插件版的源码已从仓库移除（归档 tag：`archive/main-20261111`）。
>
> 评估与决策见 vault：`AI/开发中项目/life-world 迁 pi · 扩展点评估.md`；
> 实施记录见 `AI/开发中项目/piagent 迁移 worklog.md`。

## 它是什么

把 life-world 从 opencode 插件搬到 pi 的原生扩展点：

- **工具**：`plan_next` / `check_alarm` / `check_proactive` / `cancel_alarm` / `reach_out` / `send_media` / `group_chat` / `kaomoji` / `memory_search` / `memory_day` / `memory_timeline` / `skill_list` / `skill_read` / `skill_run` / `skill_toggle` / `perceive` / `delegate` / `gal_choice` / `switch_model` / `thinking` / `local_protect` / `form` / `weather` / `ha` / `patch` / `web_search` / `bg_run` / `bg_status` / `bg_output` / `bg_kill`
- **后台任务**：`bg_run` 把生图、转码、长脚本扔到 detached 进程，立刻返回 job id；`bg_status` / `bg_output` 查状态和输出，`bg_kill` 停掉。同时最多 3 个，日志 7 天清理、超 20MB 截断
- **模型热切换**：`switch_model` 让角色自己决定本地 / 在线；模型无响应会兜底切换；工具连续失败 5 次只在本地模型上向模型提建议「可以切在线」，不自动切；**都只在 `models.autoFailoverRoles` 名单里的会话生效**（默认 `["qq","home"]`，`cli` / `api` 只认手动切换）；另有脚本探活兜底；`local_protect` 可临时锁在在线
- **思考档位**：本地模型可用 `thinking({ level })` 自己调（off/low/medium/high），看板本地模型右侧也能手动换；看板「会话」卡片显示每个会话的实际档位（本地/在线都显示，模型不支持 reasoning 时显示「不适用」）；只对「生效会话」名单生效，在线模型不动，切模型/换会话自动恢复各自档位
- **化形（可选，默认关）**：看板「扩展功能 · 化形」开启后每轮状态行带 `化形：`；在线按当前模型自动匹配（deepseek=鲸鱼娘、claude=claude娘、qwen=千问大小姐…），本地或认不出的厂商用 `form` 工具自己挑。映射可在看板编辑，或写 `identity/化形表.md` 的 `- 关键词 → 标签` 行覆盖内置表；描述区 `## 化形描述` 留给 AI 自己维护
- **机密抽屉**：切云端前把之前的对话与机密文件收进 `worlds/default/机密抽屉/`，`用户画像-私密.md` 不预加载、本地需要时自己读，云端禁止打开该目录；没配本地模型则整个抽屉不启用
- **闹钟带模型**：`plan_next` 可指定到点用 `local` / `cloud`，定时器触发前先切过去
- **联网搜索**：`web_search` 走 TinyFish keyless，免 API Key
- **每轮状态**：`before_agent_start` 用隐藏消息把时间、当前情绪（PAD 状态换算的标签/强度）、桥接状态带给模型，不污染用户消息正文（不改 user 消息，保护缓存）
- **归档**：`message_end` 写 `conversations/YYYY-MM-DD.jsonl`
- **记忆**：新会话首轮注入最近 48h / 2000 字 + 3 天记忆地图 + 自述；检索走 FTS5（`memory-index.db`，trigram，≥3 字 MATCH / 2 字 LIKE 回退）
- **记忆增强（pi-agent-adv）**：ACT-R 基级激活、Hebbian 联想、每日印象整理；看板 3D 记忆星图（全屏、星云背景随旋转）
- **定时器**：`LIFE_WORLD_ROLE=home` 的进程每 30 秒检查闹钟 / 每日回顾 / 早上兜底，用 `pi.sendMessage(triggerTurn)` 唤醒
- **QQ 桥接**：OneBot v11 正向 WS ↔ `pi --mode rpc`；私聊、余波、outbox、图片/语音/文件、基础群聊
  - 配了 `models.cloud` 时，**群聊会话优先在线模型**（判官也用在线模型），私聊仍用 `LIFE_WORLD_MODEL`（通常本地）
  - 群聊触发：@ / 关键词 / 5% 随机插话；群聊配置热加载（2 秒缓存），改 `life-world.json` 不用重启
  - 忙时连发：`bridge.coalesce` 把处理期间收到的私聊先缓冲，结束后做一次「投递复核」，只发最终回复；看板「扩展功能 → 余波 · QQ 私聊」可改余波开关/间隔/轮次（1/2 次）
- **子代理**：`delegate` 后台派发独立 `pi -p` 子进程，立刻返回，不占主会话这一轮；零第三方扩展，深度限制 1 层，不设硬超时；`bg_status` / `bg_output` 查，`bg_kill` 或看板关闭
- **顾问**：`consult_advisor` 一次性后台顾问，用看板「模型设置 → 顾问」配的旗舰模型；无人格/上下文，带 read/bash/edit/write + patch + memory，默认只给建议；要它动手，brief 写「请直接修改/执行」（提示词约束，不是沙箱）。brief 必须写全
- **gal**：`gal_choice` 工具用 `ctx.ui.select` 抛单选面板（仅终端 TUI；QQ 无面板）

## 要求

| 项 | 要求 |
|---|---|
| pi | **1.5.0+** |
| Node | **22.19+**（桥接用全局 WebSocket；记忆索引用 `node:sqlite`，要 ≥ 22.13） |
| OneBot | 任意 OneBot v11 正向 WS 服务端（SnowLuma / NapCat 等；只在跑 QQ 桥接时需要） |
| 系统 | **Linux / macOS / WSL**（原生 Windows 走 WSL；TUI 不是必须） |
| 常驻 | `tmux`（QQ 桥接、家会话和 `inner` 旁路跑在里面；`lwctl start` 一键拉起） |
| 可选 | `imagemagick` / `ffmpeg`（超 8MB 的 QQ 图片自动缩） |

## 安装

### 0. 先装 pi

```bash
curl -fsSL https://pi.dev/install.sh | sh
# 或：npm install -g --ignore-scripts @earendil-works/pi-coding-agent
pi --version   # 1.5.0+
```

如果 `pi` 不在 PATH（常见于 `~/.local/bin` 或 `~/.pi/agent/bin`），把它加进 shell 配置，或者在脚本里设 `PI_BIN=/绝对路径/pi`。

### 1. 装 life-world

```bash
git clone -b pi-agent-adv https://github.com/lynxu95/life-world
cd life-world

./pi/install.sh --global     # 全局：所有 pi 会话都加载（默认）
# 或
./pi/install.sh --project   # 项目级：只在 life-world 目录生效
```

它做这几件事：

0. 先打印环境检查（系统 / Node 版本 / tmux / ffmpeg），缺什么会给出对应平台的安装提示；
1. 建 `~/.local/share/life-world/{worlds/default,pi-sessions}`；
2. 把 `data/kaomoji.json` 复制成 `~/.local/share/life-world/pi-kaomoji.json`；
3. 用 `build-prompt.mjs` 生成两份：`modules/*.md` → `pi/prompt/world.md`（进 system，只放必须常驻的）；
   `modules/help/*.md` → `~/.local/share/life-world/help.md`（不进 system，AI 需要时自己 read）；
4. 把扩展软链到 pi 的自动发现目录：
   - 全局：`~/.pi/agent/extensions/life-world/index.ts`
   - 项目级：`<仓库>/.pi/extensions/life-world/index.ts`
5. 把 `browser-*`、`pi-qq-bridge.mjs`、`pi-home-rpc.mjs`、`pi-inner.mjs`、`inner-core.mjs`、`pad-store.mjs`、`lwboard.mjs`、三份 `start-{linux,macos,wsl}.sh` 复制到 `~/.local/share/life-world/bin/`，并放一份扩展在 `~/.local/share/life-world/ext/`（桥接脚本默认从那里找）。

**扩展会自己在每轮开始前确保世界规则在 system 里**（`prompt/world.md` 缺失时用 `modules/` 现拼，同时把 `modules/help/` 写成 `$ROOT/help.md`），所以不需要 `--append-system-prompt`，也不需要改 `APPEND_SYSTEM.md`。

装完直接：

```bash
pi          # TUI，已经带 life-world
```

移除：

```bash
./pi/install.sh --uninstall           # 全局
./pi/install.sh --project-uninstall   # 项目级
```

> 不要用 `pi/config.example.json` 覆盖已有的 `~/.local/share/life-world/life-world.json`；只把 `bridge` 段和 `subagent` 段按需合并。

## 记忆检索与遗忘曲线

- **FTS5**：归档时写入 `memory-index.db`（trigram，WAL + busy_timeout），`memory_search` 优先查索引：≥3 字 `MATCH/BM25`，2 字 `LIKE`；历史回填只在 home 进程做，避免多进程抢锁。
- **不做向量检索**：本分支只走 FTS5 + ACT-R/Hebbian，不装 `transformers.js`、不建 `vec` 表；需要 jina 语义相似检索请参考已归档的 `pi-agent-v2` 分支。
- **遗忘曲线**：每条记忆带强度（初始 1.0）。被检索命中 +`hitBoost`（上限 `maxStrength`）；每天按 `halfLifeDays` 衰减（下限 `minStrength`），只降权不删除。排序权重 = `0.7 + 0.3*min(1, strength/2)`。

```json
"memory": {
  "decay": { "enabled": true, "halfLifeDays": 30, "hitBoost": 0.15, "maxStrength": 3, "minStrength": 0.1 }
}
```

本分支不需要语义依赖；`./pi/install.sh --semantic` 已移除。

## 主动关怀


`life-world.json` 的 `care` 段：

```json
"care": {
  "enabled": true,
  "quietStart": "23:30",
  "quietEnd": "08:00",
  "randomEnabled": true,
  "randomMinGapHours": 3,
  "randomChancePerTick": 0.02,
  "weatherEnabled": true,
  "weatherCity": "上海"
}
```

- **安静时段**：`quietStart ~ quietEnd`（可跨午夜）内不发随机消息；
- **看板可开关**：`lwctl board` 页面里勾掉「随机想起」即全天安静；
- **随机想起**：安静时段外，距上次至少 `randomMinGapHours` 小时，每个 tick（30 秒）以 `randomChancePerTick` 概率触发一次「想起你」，角色自己决定 `reach_out` 还是 `[SILENT]`；
- **隐私总开关**：`privacy.drawer`（默认 true）。关掉后不收起前文、云端不拦抽屉，纯看用户自己决定；看板「扩展功能」页可切。
- **Home Assistant（默认关）**：`homeAssistant.enabled` 打开后，角色可以用 `ha` 工具查实体、调服务、让音箱说话。
  地址和令牌**不在 life-world.json 里**，存在 `机密抽屉/钥匙串/homeassistant.json`（600）；
  配了本地模型时云端模式读不到（纯在线部署没有「家」，抽屉整套不启用），
  最方便是看板「Home Assistant」卡片里填地址+长期令牌（令牌不走模型上下文）；`sayService` / `sayEntity` 配播报。
  换地址要重新填一次令牌（防止旧令牌被发到别的机器）；HA 暂时连不上也能保存：新填的令牌会落盘（等 HA 起来再启用），但「复用旧令牌 + 换地址」必须探测成功；关闭永远生效。
- **天气**：`bin/weather.mjs` 用 Open-Meteo 取 `weatherCity`，写成 `weather.json`（每天首次对话自动刷新，早上的后台任务也用这份）；
  当天有效的天气会进每轮的状态行（`天气：杭州 大致晴朗，今天 12~19°C`（要看此刻温度就 `weather()`））。
  角色可以用 `weather({ city: "北京", remember: true })` 换默认城市（出差时用），`weather({ city })` 只查不改；命令行 `lwctl weather [城市]` 手动刷新。

## 守护与清理

- **桥接守护**：家会话每个 tick 检查 `status/qq-*.json` 心跳；超过 `guard.staleSeconds` 没更新就调 `lwctl restart qq` 拉起，冷却 `guard.cooldownMinutes`。
- **家会话自愈**：`home-rpc.mjs` 的 pi 子进程退出后自动重启（2s 起指数退避，最长 60s；稳定跑满 1 分钟重置），`SIGTERM/SIGINT` 时才真正退出。
- **inner 旁路**：`inner.mjs` 独立常驻进程（不加载扩展/工具、不继承人格），单次判定失败/超时只记 `inner.log` 不影响聊天；每次判定起一轮 `pi -p --no-session --no-tools --no-extensions` 子进程。
- **tmp 清理**：每天一次，删除 `worlds/default/tmp/` 里超过 `cleanup.tmpMaxAgeHours` 的附件。
- **日志轮转**：`debug.log`（5MB）、`qq-bridge.log`、`home-rpc.log`、`inner.log` 超限自动切 `.1`。

```json
"guard": { "enabled": true, "staleSeconds": 300, "cooldownMinutes": 10, "allowRestart": true },
"cleanup": { "tmpMaxAgeHours": 72 },
"session": { "idleRefreshMinutes": 30, "refreshHome": true, "refreshQq": false }
```

## 配置

`~/.local/share/life-world/life-world.json`：

```json
{
  "bridge": {
    "enabled": true,
    "ownerQQ": 123456789,
    "wsUrl": "ws://127.0.0.1:3001",
    "token": "",
    "afterglow": { "enabled": true, "delayMs": 60000, "maxRounds": 2 },
    "coalesce": { "enabled": true, "graceMs": 500, "maxMessages": 20, "maxRounds": 2 },
    "group": { "enabled": false, "keywords": [] }
  },
  "subagent": { "model": "deepseek-flash" },
  "multimodal": { "enabled": false, "model": "", "timeoutMs": 300000, "warnImageBytes": 8388608, "warnVideoBytes": 209715200 },
  "localModel": { "enabled": true, "keepRecent": 20, "foldToolResults": 6, "resultChars": 300 },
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
  }
}
```

完整示例见 `pi/config.example.json`。

> 总开关：`world.enabled=false` 会让扩展整体停用（工具、注入、定时器都不挂），**需重启 pi 生效**；世界数据原地保留。

### 模型使用规范

`worlds/default/identity/模型使用规范.md`（≤500 字）会被注入 system，和操作规范、系统提示词同级。写清楚什么时候用本地、什么时候切在线，以及切换礼仪；角色会照着执行，用户也可以随时改这份文档。

`models.local` / `models.cloud` 就是热切换的两个目标，写 `provider/model`：

- 在线模型（如 `deepseek/deepseek-flash`）用 pi 内置目录 + `~/.pi/agent/auth.json` 的凭据；
- 自建/本地模型（如 `basalt/abliterated-iq3_xxs`）先在 `~/.pi/agent/models.json` 里注册 provider（baseUrl / api / apiKey），再用 `provider/model` 引用。

本地模型实测与推荐的优化参数见仓库根 README《本地模型实测》（RTX 5060 Ti + Basalt + Qwen3.8-Flash-Next IQ3_XXS 搭配 DeepSeek Flash）。

探活优先跟随当前模型 provider 的 `baseUrl + /models`，换本地模型/换端口会自动跟着走；`localHealthUrl` / `cloudHealthUrl` 只作为没有 `/models` 的服务兜底，不需要每次换模型都改。

`models.local` 留空则不启用热切换（机密抽屉也随之停用）；`autoFailover` 是自动兜底的基线开关，`autoFailoverRoles` 再按会话过滤（默认 `["qq","home"]`，写 `[]` = 全手动）：打开时，扩展在每轮开始前探活当前模型，`models.autoFailoverRoles` 名单里的会话在模型无响应时会切到另一个（冷却 `cooldownMs`，防止来回抖；工具连续失败 5 次只提示模型，不自动切）。名单外的会话（`cli` 终端、`api` 网关）只认手动切换——写代码时工具报错是常态，不能连着几次就换模型。群聊固定不参与；子代理进程不加载本扩展。想临时完全不自动切（用本地模型完整跑一个项目），打开「本地锁定」——看板「模型设置」里有复选框，AI 用 `local_pin({ enabled: true })`，状态存在 `local-pin.json`（带时间/理由，读坏时按锁定处理），解除后回到 `autoFailover` 基线。优先级：本地锁定 > 本地保护 > 会话名单 > 基线开关。**本地保护与本地锁定也按这个名单作用**：名单外的会话（cli / api）既不会被保护赶去在线，也不会被锁定拦住；名单外的会话只认手动切换。

### 机密抽屉

机密抽屉开启时，切到云端前扩展会把切换前的对话与工具读到的内容收进 `worlds/default/机密抽屉/`（按天 `${dayOf()}.jsonl`），云端请求只保留当前这条任务，切回本地自动恢复；看板关闭机密抽屉总开关（`privacy.drawer=false`）后整套隔离失效，在线/云端与本地一样全量。抽屉按会话隔离（`sessions/<sessionId>.json`），一个会话合上不影响另一个；读不出来按“开着”处理（宁多挡不漏）。

`机密抽屉/用户画像-私密.md` **不预加载**：本地模式只提示位置，需要时自己 `read`；云端模式下整个 `机密抽屉/` 禁止 `read / write / edit / patch / grep / find / ls / bash`，递归翻 world 目录也会拦；碰到会提示切回本地。没配 `models.local` 时抽屉整体停用；看板「扩展功能」页可用 `privacy.drawer` 关掉整套抽屉（文件夹弱排除 + 切换时上下文标签替换）；它与记忆块、情绪、技能脚本等其它功能无关。

### 多窗口时间线

每个窗口（home / qq / cli / api）在每轮结束时往 `timeline.jsonl` 追加一行 `{t, roleKey, who, text(100 字摘要), full(正文全文，超 4000 字才截断), model, real}`，只保留 48 小时；群聊不参与。
每次 `before_agent_start` 读游标（`timeline-seen/<窗口>.json`）之后、**别的窗口**的事件，最多注入最近 10 条，更早的压成一句「更早还有 N 条（home 4、qq 17），最早 18:20」；`inner` 旁路写入的提醒事件优先展示、不占这 10 条额度（显示为「旁路 · 内心」）。
它只是交接班时对一下表，不是长期记忆；更早的靠 `memory_search`。

### OpenAI 兼容网关（默认关）

给 AnimaVN、桌宠这类只认 OpenAI 协议的客户端一个 baseURL：

```json
"gateway": { "enabled": false, "host": "127.0.0.1", "port": 8100, "token": "", "model": "cloud", "timeoutEnabled": true, "timeoutSec": 120 }
```

- `GET /v1/models`：`life-world` / `life-world-vn`（视觉小说）/ `life-world-pet`（桌宠）
- `POST /v1/chat/completions`：stream / 非 stream 都支持；**客户端历史全部丢弃**，只认最后一条 user；
  人格和记忆以 life-world 为准，客户端 system prompt 不生效
- 接收图片：`image_url` 的 data URL（png/jpeg/webp/gif，单张 ≤8MB、最多 4 张），转成 pi 的图片输入；
  同时落一份到 `worlds/default/tmp/api-*`（png/jpg/webp/gif）备查，24 小时/200 张自动清理。
  **模型本身得支持看图**；不支持时图片会被忽略或报错，识屏请把视觉模型单独指到真视觉端点。
- 跑一台专属 pi 会话（`role=api`），和 QQ/home 共用同一套世界数据；不跑后台任务。所有客户端共用这一个会话的上下文
- `allowOrigins` 默认空：带 Origin 的浏览器/Electron 客户端会被 403，需要时在配置里加它的源（如 `app://...`、`http://localhost:5173`）
- `model` 选 `local` / `cloud` / `provider/model`（看板里是下拉框，和概览的模型设置同一份列表）；本地单并发，网关排队，慢是正常的
- `timeoutEnabled=false` 时无限等（本地模型用）；监听地址可与看板一样改成局域网地址，
  但**监听非本机地址时必须设 token**，否则网关拒绝启动
- 网关的 `api` 会话在运行时只放行 `memory_search / memory_day / memory_timeline / memory_write / weather`，
  其余工具（含 shell、read/写文件、主动找人、家居、切模型、技能、后台任务）一律拦截
- 开关和参数在看板「扩展功能」页的网关卡片里改，保存后自动重启网关

触发自动切换的规则：模型无响应（`stopReason=error`）立即切；工具连续失败 5 次不自动切，只给本地模型一条「可以切在线」的建议。**这两条都只在 `models.autoFailoverRoles` 名单里的会话触发**（默认 `["qq","home"]`；`cli` / `api` 不在名单，只认手动）。`/model` 手动切换由 `model_select` 同步开关抽屉。

### 会话查看与热切换（lwctl）

`install.sh` 会把 `lwctl` 装到 `~/.local/share/life-world/bin/`：

```bash
lwctl          # 交互菜单：列出会话 → 选一个 → 选本地/在线/自定义模型
lwctl status   # 直接打印：api / inner / home / qq / cli-<pid> / group:<群号> 现在各用什么模型
lwctl targets  # 列出当前可切换目标
lwctl set qq cloud        # 脚本方式：把 QQ 私聊切到在线
lwctl set home local
lwctl set cli local       # 广播给所有终端窗口（等任一窗口的回执）
lwctl set group:894742315 cloud

lwctl backup [--private]           # 世界数据快照到 worlds/backup（git 增量）
lwctl backup --gc                  # 压缩快照仓库
lwctl backup --reset               # 彻底删掉快照目录（手动清理用）
lwctl backups                      # 看最近快照
lwctl tail [qq|home|inner|debug] [行数]   # 看日志
lwctl restart [qq|home|inner|gateway|all]        # 重启常驻窗口
lwctl start                        # 起全部常驻（按平台挑 start-*.sh）
lwctl stop                         # 停全部常驻
lwctl branches [--json]            # 列可更新的远程分支（只看 pi 版分支）
lwctl check-update --branch <分支> # 检查目标分支（含是否需要切换分支）
lwctl update [--no-restart] [--project] [--branch <分支>]
                                   # 拉代码（可切换/回退分支）+ 重装脚本/提示词；数据/配置不动，默认重启
lwctl usage [天数]                 # 用量：token / 云端本地 / 切换次数
```

原理：每个扩展进程每 5 秒写一份心跳到 `~/.local/share/life-world/status/`；`lwctl` / 看板把命令**追加**到 `control/commands-YYYY-MM-DD.jsonl`（每行一条，唯一 id），目标进程按 `(at, id)` 水位轮询、执行后回执到 `control-acks/<id>-<roleKey>.json`（终端的 roleKey 是 `cli-<pid>`，多开时各窗口互不抢命令）。超过 60 秒的命令只推进水位不执行，重启不会重放；同一秒连发多条也不会互相覆盖。旧版 `control.json` 只做一次性兼容读取。配了本地模型时，切到在线会打开该会话的机密抽屉（只做文件夹弱排除 + 切换前上下文标签替换，与情绪/记忆块/技能脚本等无关）；没配本地模型则不启用抽屉。记忆块、情绪等其它功能在线=本地，不受抽屉开关影响。

### 用量统计

`lwctl usage [天数]` 直接扫 `pi-sessions/*.jsonl` 里的 assistant usage：按天统计请求数、输入/输出/缓存读 token、费用、云端 vs 本地请求数，以及模型切换次数。

### 记忆星图与印象墙

看板分「概览 / 记忆」两页。记忆页的「记忆星图」：Canvas 做 3D 投影，可拖拽旋转/滚轮缩放/点击，支持**全屏**。背景是一张星云照片（`pi/bin/nebula.jpg`，lwboard 通过 `/nebula.jpg` 提供），跟着 yaw/pitch 平移；上面叠两层柔焦雾 + 一层分形云团，中心浓、外侧薄，缓慢呼吸/漂移。中心白色主星是自动注入的 identity 文档（我是谁/心情/用户画像/系统提示词/模型规范/操作规范），不常显标签、**悬停或选中时显示**；主星之间是白色虚线，轻微呼吸发光。主星外一圈是**辅助文档**（我是谁-待沉淀/我是谁-存档）：比主星小一圈，画成空心虚线环 + 亮核，沿轨道拖一段彗尾，脉冲式发光、转速是主星的七倍多，像核外电子（各自的轨道面倾斜，不在同一圈上）；待沉淀暖珊瑚、存档冷灰蓝，各有一条极淡虚线连回父星（跟着「连线」开关走）；长期印象环外推，让出这一层。内外圈**差速旋转**：内圈快、外圈慢，平均速度保持原速。印象是金色大星，环形排列，金色虚线只连**真实来源日期**的记忆。召回边会随机跑青绿电流（普通边最快，短期印象紫、速度居中，长期印象金/日记琥珀最慢），点击节点沿边放电；悬停时旋转降速并聚焦邻居，普通节点悬停才显示标题。图例可分别开关记忆/日记/印象/文档，另有「连线」开关可隐藏所有连线与流动光点、只看星体分布，「星名」开关统一隐藏长期印象 / 短期印象 / 日记的标签（悬停或选中仍显示），两个偏好都记在浏览器本地。下方是 `identity/印象.md` 的印象墙，可点「立即整理」额外触发一次，不会占用 05:00 的每日整理。

### Web 看板

```bash
lwctl board                      # 启动：默认 http://127.0.0.1:8099
lwctl board set 0.0.0.0 8099     # 保存监听地址/端口并重启
lwctl board status               # 运行状态、地址、接口
lwctl board stop
```

页面分「概览 / 日程 / 记忆 / 扩展功能」四页，深浅双主题、星尘背景/鼠标聚光/入场动效、桌面左侧竖轨导航、手机底部胶囊导航（星图保持 Canvas 2D）：概览放「此刻」（当前情绪标签/强度/释放提示 + 背景心情 + P/A/D 三轴状态条与慢层刻度 + 快慢层说明；右侧无边框渐变融入面板的三维情绪场：球面经纬网格、A 轴释放阈值刻度（0.6/0.8/0.9）、渐变坐标轴、快层/慢层细虚线轨迹、情绪场（快层当前点三维球壳，半径取到最近邻情绪中心的一半 + 张力连线）、事件光点/释放星芒/流动光点，支持 1h/6h/24h、快层/慢层/情绪场/阈值场开关、聚焦快层/聚焦慢层、重置视角、放大全屏、拖动旋转/滚轮缩放/悬停读数，移除原短期/长期印象列表）、会话/子代理、今日热力、7 天用量、最近事件、模型设置与快捷操作；日程放 AI 日程、心跳/日程与日志；记忆放星图、印象墙、记忆检索 + 系统提示词编辑（`identity/系统提示词.md`，随 system 注入，标签「系统提示词」）、单独一行的日记/某天；扩展放机密抽屉、心跳与关怀、Home Assistant、网关、余波与化形。概览的 **AI 日程**只列 `plan_next` 的闹钟，随机想起不显示。监听地址/端口写在 `life-world.json` 的 `board` 段。

**看板更新选版本（v1.19）**：更新栏新增版本下拉（`/api/update-branches`），可切换到远程分支（如 `pi-agent-emotion`）测试或切回 `pi-agent-adv`；`lwctl branches` 列分支，`check-update/update --branch` 真正切换分支并 ff-only 更新，数据/配置不动。

**PAD 快慢两层张力模型（v1.20.0）**：`情绪.json` `version:3` 存 `fast`/`slow` 两层，快慢像皮筋一样相互牵引：偏移只进快层；快层被张力拉回慢层（差值半衰期 3.5 分钟，约 15 分钟对齐）；慢层被张力轻拉（耦合 0.3）并缓慢漏回基准（半衰期 2 小时，约 8 小时回基准附近）。释放改为冻结状态机：A<0.8 拒绝，A≥0.8 解锁情感宣泄（0.8≤A<0.9）/情感爆发（A≥0.9）；调用后从调用轮算起连续 3 轮快层冻结在极限值、心情显示「情绪宣泄中/情绪爆发中」，满 3 轮才回落（宣泄 P×0.4/A×0.6/D×0.4；爆发 P×0.4、A/D 直接降到 −0.3），10 分钟无新回复判失败并自然回落；慢层保留并通过张力形成不应期/余韵；旧 v2 状态自动迁移（旧 pad 当快层、慢层给 30%）。状态行注入当前情绪 + 背景心情；看板「此刻」状态条显示慢层刻度、三维图叠加慢层虚线轨迹与 tooltip 慢层数值。

**PAD 情绪标签（v1.21.1）**：严格采用 ALMA（Gebhard 2005, Table 2）的 24 个 OCC 情绪及其 P/A/D 坐标（钦佩（Admiration）、愤怒（Anger）、反感（Disliking）、失望（Disappointment）、苦恼（Distress）、恐惧（Fear）、担忧成真（FearsConfirmed）、幸灾乐祸（Gloating）、满足（Gratification）、感激（Gratitude）、欣慰（HappyFor）、憎恨（Hate）、希望（Hope）、开心（Joy）、喜欢（Liking）、爱（Love）、怜悯（Pity）、自豪（Pride）、宽慰（Relief）、懊悔（Remorse）、责备（Reproach）、怨恨（Resentment）、满意（Satisfaction）、羞愧（Shame）），固定锚点最近邻匹配（不再按强度缩放中心）；同方向不同强度会落到不同词；强度 <0.15 返回「平静」基线。原表中 苦恼/怜悯、懊悔/羞愧 坐标相同，最近邻只会命中先出现的那个。词表条目带 `en` 英文原名字段（`/api/emotion` 的 `labels` 同步返回）；运行时状态行与看板标签只显示中文。

**PAD 情绪轨迹（v1.19.2 / v1.20.0 两层）**：每次 PAD 更新/释放会追加 `identity/情绪-历史.jsonl`（存 `fast`/`slow` 两层，超 256KB 自动裁剪最近 14 天 / 2000 条）；`/api/emotion?hours=` 用 `buildPadSeries` 按快慢张力模型展开两层衰减轨迹，`/api/overview` 带结构化 `emotion` 快照（含 `slow`/`slowLabel`）。看板「此刻」右侧 Canvas 2D 无边框渐变三维情绪场（v1.20.1 去边界、细虚线轨迹、聚焦慢层与情绪场）：球面经纬网格、A 轴释放阈值刻度（0.6 涌动提醒 / 0.8 宣泄解禁 / 0.9 爆发解禁）、渐变坐标轴、快层/慢层连续细虚线轨迹（跨点连续、颜色随时间渐变）、情绪场图层（快层当前点三维球壳场域，半径按 ALMA 24 个情绪标签的最近邻距离的一半计算，带当前情绪名 + 慢层→快层张力连线）、释放星芒/流动光点，支持 1h/6h/24h、快层/慢层/情绪场开关、聚焦快层/聚焦慢层（快层或慢层当前点平滑居中放大 1.9x，互斥可取消）、重置视角、放大全屏、拖动旋转/滚轮缩放/双击复位/悬停与方向键读数；左侧为当前情绪、背景心情、三轴状态条（含慢层刻度）与快慢层说明。

**inner 旁路与纯文本主回复（v1.24.0）**：QQ 私聊 / CLI / home 不再输出 `<inner>/<reply>/<pad>`，主回复纯文本（QQ 仍按换行拆气泡，`thinking` 不外发，工具轮正文当应声）；`message_end` 不再解析/替换标签，删除 `reply-format.mjs`。情绪偏移由常驻 `inner`（`pi/bin/inner.mjs`，lwctl 管理的 tmux 窗口，看板会话卡片排在 `api` 和 `home` 之间）判定：盯 `timeline.jsonl`，只对同窗口真实用户轮的 AI 最终回复（`real: true`）触发，取该窗口最近 3 条事件（`full` 正文全文，超 4000 字截断防爆）作为输入；每次都是一轮全新的单轮 `pi -p --no-session --no-tools --no-extensions --system-prompt <判定提示词>`，**不继承人格**，模型跟随触发事件记录的窗口模型（`event.model`）；原始输出不进会话/时间线。判定提示词在 `pi/bin/inner-core.mjs`：精准 PAD 三轴（独立、双极锚点、负值只表示方向不代表不好、±0.25 幅度、示例）+ `attune`（是否忽略用户情绪、自顾自讲道理/记账/讨债/翻旧账/较真式争辩）；行式输出 `p=…` `a=…` `d=…` `reason=…` `attune=yes|no`。后台解析：`p/a/d` 经 `pi/bin/pad-store.mjs` 写入 `identity/情绪.json`（单轮 ±0.25，释放冻结期忽略）；`attune=no` 时后台手动往时间线插一条固定提醒事件（「快停止，你现在忽略了用户的情绪，重新把用户放在考虑的第一位。」），无冷却、每次 no 都插，下一轮 3 条窗口自带上一轮正好复核改善（yes 即停）。时间线事件新增 `full`/`model`/`real`/`hold`（`hold: true` = 该轮处于释放冻结期，`inner` 跳过这一轮的 PAD 偏移）；提醒事件 `roleKey: "inner"`，注入时优先展示。`pad-store.mjs` 提供共享的情绪状态/展示文档/历史存盘与 `.world.lock`；主会话最终回复照旧推进释放轮次，`mood` 工具与释放状态机（A<0.8 拒绝、冻结 3 轮、宣泄/爆发额度、10 分钟超时）不变；看板 `inner` 卡片不提供手动切模型（自动跟随触发窗口）。

### 世界快照

`worlds/backup/` 是一个独立的 git 仓库，`lwctl backup` 把 `worlds/default` 的 identity / conversations / diary / plan / room / 表情包 / 语音 / world.json 同步进去再提交；`--private` 才带上 `机密抽屉/`（注意：`钥匙串/` 里的 HA 令牌会明文进本地 git 历史，删不掉）。git 增量存储，重复内容不重复占空间。

家会话每天 `backup.hour` 点后自动快照一次（`life-world.json` 的 `backup` 段，`includePrivate` 默认 false）；快照在子进程里跑，不阻塞主会话。**不做自动清理**：`lwctl backup --gc` 压缩、`lwctl backup --reset` 整个删除，由你决定。

### 技能库

- 世界目录下 `skills/own/`（自制）和 `skills/downloaded/`（下载）分开放；每个技能一个文件夹，`SKILL.md` 在根上；
- `skills/INDEX.md` 自动生成；AI 用 `skill_list()` 查索引、`skill_read({ name })` 读正文、`skill_run({ name, script? })` 跑脚本，平时不把列表注入上下文；
- `skill_run` 只允许跑技能目录内的文件；不给 `script` 就用 `SKILL.md` 的 `run:`；默认 60 秒超时、输出截断 2 万字符；在线/本地都可跑（与机密抽屉无关）；
- `skill_toggle({ name, enabled })` 停用只是加 `.disabled` 标记，不删文件；
- 群聊不注册这四个工具；下载的技能会提示先确认内容；
- 脚本 / 参考 / 素材收在技能文件夹里，放外面的要在 `SKILL.md` 写清绝对路径和原因；`pi/examples/skills/own/时间/` 是示例。

### 日程 / 心跳

- `plan_next({ note, at|after_minutes, model })` 开一个**活动**，到点唤醒并保持 `active`；
- `heartbeat({ reason, every_minutes, note })` 起一条**心跳串**，独立于日程、固定间隔自动续跳（最多 60 跳），同时最多 2 条；
  `heartbeat({ reason, continuous: true })` 是**连续在场**特殊模式：说完就接下一跳，同时只能一条、其他心跳让路；`heartbeat_stop` 停掉；
- 终端 TUI 里起的心跳归属当前窗口（`cli-<pid>`），由该进程本地调度；窗口关掉后心跳会被结束
  （正常退出立即，异常退出由 home 下一轮清理），不回落；
- 心跳到点若 home 正在跑一轮，会顺延 30 秒再试，不会被跳过；
- 下一条主活动开始时，上一条还 `active` 的活动会被强制关闭并提醒；
- `cancel_alarm({ id })` 关闭日程；看板「日程 / 心跳」页可暂停/继续/关闭，心跳可单独停止；
- 安静时段只限制「随机想念」，不拦日程和心跳。

### 辅助感知

`perceive({ path, question, kind? })`：本地文件或公网 URL。图片主模型能看就直接 `read`，不走辅助；视频/音频、以及主模型不支持图片时的图片才交给 `multimodal.model`。本地 Base64 超 10MB 会先压缩，压不进去会返回建议分段；URL 直接传给百炼。B 站/抖音直链被防盗链挡住时，下载到 `tmp/`（低清晰度、只下相关片段、看完删）再喂本地文件；工具压缩产生的临时文件即时清理。完整限制和 DashScope provider 模板见根 README《辅助感知（多模态）》。

## 界面整洁

- `~/.pi/agent/settings.json` 加 `"hideThinkingBlock": true`：隐藏思考块；
- 工具输出默认折叠，`Ctrl+O` 展开/收起；每个工具自带紧凑 renderer；
- 时间/当前情绪（PAD 状态）/桥接状态走 `before_agent_start` 的隐藏消息，不再出现在用户消息正文里。

## 启动

```bash
# 私聊桥接
TZ=Asia/Shanghai node pi/bin/qq-bridge.mjs

# 家会话（定时器）
TZ=Asia/Shanghai node pi/bin/home-rpc.mjs

# 旁路 inner（盯时间线做 PAD/attune 判定）
TZ=Asia/Shanghai node pi/bin/inner.mjs

# 单独测扩展（显式加载；全局安装后直接 pi 也行）
pi -p --model deepseek-flash --no-skills --no-prompt-templates \
  -e pi/ext/life-world.ts "调用 check_alarm"
```

`PI_BIN` / `LIFE_WORLD_EXT` / `LIFE_WORLD_PROMPT` 可用环境变量覆盖；默认从 `bin/` 相对定位扩展与提示词。`LIFE_WORLD_MODEL` 由 `lwctl` 按 `life-world.json` 的 `models.local/cloud` 写入；`models.local` 已配置时，常驻启动**不再**读取 shell 里残留的值。

> tmux 新窗口不读 `.zshrc`：`pi` 若在 `~/.local/bin`，启动命令里补 `PATH=$HOME/.local/bin:$PATH`，或显式设 `PI_BIN=$HOME/.local/bin/pi`。

附件：图片超过 8MB 会自动缩到 1568px（需要 `imagemagick` 或 `ffmpeg`）；私聊工作文件不设大小上限，流式落盘到 `worlds/default/tmp/` 后把路径交给模型；群文件默认单文件 100MB、单批 200MB（`bridge.group.maxFileBytes` / `maxBatchBytes`）。

### SnowLuma / NapCat 只监听 127.0.0.1 时

从其他机器/容器连不上时，用 SSH 隧道（示例用文档保留地址 `192.0.2.10`，换成你自己的宿主机）：

```bash
sshpass -f /path/to/pw ssh -N -L 127.0.0.1:3001:127.0.0.1:3001 user@192.0.2.10
```

桥接仍连 `ws://127.0.0.1:3001`。也可以把 OneBot 的 WS host 改成 `0.0.0.0` 后重启服务，但那是动线上服务，自己权衡。

## 测试

```bash
# 模拟 owner 发一条私聊，跑完整链路（会真的发到 QQ）
TZ=Asia/Shanghai TEST_MS=45000 node pi/bin/qq-bridge.mjs --test-user "在吗"
```

## 与 opencode 版的对应

| opencode | pi |
|---|---|
| `tool.transform` + `execute` 绕路 | `registerTool`，模型直接调用 |
| 每轮 system 注入 | `before_agent_start` 隐藏消息 |
| `opencode.db` 归档 | `message_end` 写 JSONL |
| HTTP `sendHome` | `pi.sendMessage(triggerTurn)` |
| 桥接 HTTP API | pi RPC JSONL |
| 在线子代理提示 | `switch_model` 热切换 + 脚本级故障切换 |
| 内置 websearch（5 家供应商，需 Key） | `web_search`，TinyFish keyless 免 Key |
| 会话列表 | 磁盘 JSONL 树，`pi -r` 挑回 |
| QQ 私聊 / 群聊风格块 | 同样注入（按 `LIFE_WORLD_CHANNEL`） |

## 文件

```
pi/
├── ext/life-world.ts        pi 扩展（工具/注入/归档/定时器/delegate/gal）
├── bin/rpc-adapter.mjs      pi RPC 报文契约（升级只改这里）
├── bin/qq-bridge.mjs        OneBot WS ↔ pi RPC 桥接
├── bin/home-rpc.mjs         家会话 RPC 常驻（定时器）
├── bin/inner.mjs            inner 旁路常驻（盯时间线 → 单轮判定 → 写 PAD / 插提醒）
├── bin/inner-core.mjs       inner 判定提示词、同窗口取 3 条、行式解析
├── bin/pad-store.mjs        PAD 状态/展示文档/历史存盘与跨进程锁（扩展与 inner 共用）
├── build-prompt.mjs         从 ../modules/*.md 生成 prompt/world.md；从 ../modules/help/*.md 生成 $ROOT/help.md
├── install.sh               安装/生成提示词
├── config.example.json      配置示例
└── prompt/world.md          生成物（install.sh 产出，不提交也行）
```
