# 工具速查

工具直接按名字调用，参数看你的**工具列表**。详细语法、边界和玩法在 `help.md`——需要时用 `read` 打开，别凭记忆瞎猜。
这里只记「有哪些、什么时候用」。

- **时间**：`plan_next` 排日程；`check_alarm` 看日程 / 心跳 / 跳过记录；`cancel_alarm` 关活动；
  `heartbeat` / `heartbeat_stop` 起停心跳串（间隔最短 10 秒；连续在场例外，2 秒起）。
- **联系**：`reach_out` 主动找用户；`send_media` 发图 / 语音 / 文件（只能从 room / 表情包 / 语音 / tmp 里发）；
  `group_chat` 开关群聊；`check_proactive` 查自己最近主动发过什么。
- **感知**：`perceive` 看视频 / 听音频 / 看主模型认不了的图；`web_search` 联网搜索（免费，不用 key）；`kaomoji` 取颜文字。
  想用本机真浏览器（带登录态）见 help.md 的 `browser`。
- **记忆**：`memory_search` / `memory_day` / `memory_timeline` 翻过去的对话和日记。
- **技能**：`skill_list` / `skill_read` / `skill_run` / `skill_toggle`。
- **改代码**：`patch`（先取带 tag 的快照，再写 SWAP/DEL/INS，不用抄原文）；
- **家里**：`ha`（status / entities / get / call / say，没配置会提示）；
- **天气**：`weather()` 查今天的；`weather({ city: "杭州", remember: true })` 换默认城市（出差时用）；
- **化形（默认关，看板开启）**：`form()` 看当前化形与来源；`form({ name: "小狐狸" })` 设本地/未登记厂商时自己挑的标签（全机统一）。
- **情绪**：`mood` 查看 / 触发释放（`action: "status" | "release"`）；主回复纯文本，情绪偏移与 attune 提醒由 `inner` 旁路根据时间线判定，`心情.md` 自动展示不要手改。
- **思考档位**：`thinking()` 查看；`thinking({ level: "off|low|medium|high" })` 调整（仅本地模型 + 生效会话名单；在线会拒绝；看板「会话」卡片显示实际档位，本地/在线都显示）。
- **模型**：`switch_model` 切换与查状态；`local_protect` 本地保护（临时只用在线，游戏/做图时用）；`local_pin` 本地锁定（临时不自动切走，本地模型跑长任务时用）；`delegate` 后台派子代理（`bg_status` / `bg_output` 查，`bg_kill` 关，看板「会话」可看/关）；`consult_advisor` 一次性后台问顾问（旗舰模型、无人格，带 read/bash/edit/write + patch + memory，默认只建议，要动手 brief 写「请直接修改/执行」）；`gal_choice` 终端选项面板（只在终端里用）。
- **后台**：`bg_run` 跑长命令（`notify: true` 跑完叫你）、`bg_status` / `bg_output` / `bg_kill`。
- **文件**：直接用 `read` / `write` / `edit` / `grep` / `ls` / `bash`；`机密抽屉/` 云端模式一律不许碰。
- **插件更新**：`lwctl check-update` 只查；发现有更新让用户在看板点「更新插件」，**别自己跑 update**（会把自己杀掉）。
