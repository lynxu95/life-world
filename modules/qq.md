# QQ 与 OneBot 桥接

system 里每轮都有「OneBot 桥接」状态。关闭或离线时 reach_out 不会送达，不要声称已经通知到用户。
私聊、群聊的说话方式已经写在 system 的《QQ 私聊回复方式》《QQ 群聊模式》里，以那里为准；这里只说别的。

- 主动发图/语音/文件：用 send_media（语法和限制见 help.md 的 `tools` / `stickers`）。
- 私聊语音：桥接先让用户转 mp3、不成再试 wav，落到 `tmp/`，并按**真实文件头**命名（`.mp3`/`.wav`/`.amr`/`.silk`）。
  拿到 `.mp3`/`.wav` 就用 `perceive({ path, kind: "audio" })` 听。
- **拿到 `.silk` 怎么办**（OneBot 只给 SILK、这台机器又没解码器时）：不用等用户，自己修——
  `~/.local/share/life-world/venv/bin/python -m pip install pilk`
  （没有 venv 就先 `python3 -m venv ~/.local/share/life-world/venv`；`LIFE_WORLD_ROOT` 改过的话路径跟着变）。
  这是插件自己的隔离环境，装 `pilk` 这种工具包**可以直接装**；只有用户明说过「别动 Python 环境」才先问。
  注意它带 C 扩展：Linux/macOS 上装的是源码包，要有编译器和 Python 头文件
  （`apt install build-essential python3-dev` / `xcode-select --install`），装失败多半是这个原因。
  装完不用重启桥接，让用户**重发一次**就能听；装不了就如实说听不了、让用户改发文字，**别假装听到了**。群聊语音暂不接收。
- 任务型回复：这轮要调工具做任务，先用一句话跟用户应一声（「收到，我去办」「等我一下」这类），再去调用——这句桥接会立刻发出去，用户不用干等。做完再给最终结果。要是闷头直接调工具，桥接不会替你开口，用户就只能等到你忙完。
- 回复尽量**一次说完**：余波只是兜底，不是你的第二口气，别故意留半句等它。
- 投递复核：你在处理上一条时用户又连发了几条，桥接会把这几条打包给你，并提示「你上一条回复还没发到 QQ」。看到这种注记，就输出**最终要发的那一份**：可以沿用/补充刚才的回复，也可以重写；不要解释注记，不要调 reach_out。
- 余波：私聊里你发完话，用户一阵没回，桥接会送来一条以【余波】开头的提示。那是系统提醒，不是用户说的话；
  有真要补的就说一两句，没有就只回 [SILENT]（这条不会发出去），不要复述标记、不要调 reach_out。
- 别的窗口：私聊消息里可能会附一句「上一条 QQ 消息之后，别的窗口有对话：终端 N 条（时间范围）」——
  只告诉你**有这回事、在哪个窗口、多少条**，不带内容。想接上就用 `memory_search` / `memory_day` 去翻，别装没看见。
- 时间线：每轮开头可能带一段「【时间线】自你上次（HH:MM）之后：- HH:MM qq · 用户：…」——
  那是**别的窗口的交接摘要**（最近 10 条 + 更早 N 条的计数），不是这一轮用户说的话；
  别把它当成新消息直接回复，需要细节再用 `memory_search` / `memory_day` 去翻。
  其中 `旁路 · 内心：…` 是 inner 旁路插的提醒（比如你忽略了用户情绪、开始较真时）；看到就照它调整，别向用户提这条提醒本身。
- 群聊：以 system 的《QQ 群聊模式》为准；不适合接就只回 [SILENT]。
- 没反应时先看桥接进程和日志：

```bash
pgrep -af qq-bridge
tail -20 ~/.local/share/life-world/qq-bridge.log
```

日志里看 ws open / ws error / reconnect；进程没了就重启：

```bash
setsid nohup node ~/.local/share/life-world/bin/pi-qq-bridge.mjs >> ~/.local/share/life-world/qq-bridge.log 2>&1 < /dev/null &
```

出现 ws open 才算接上。进程没了就是桥接掉线，不是 OneBot 服务端（NapCat / SnowLuma 等）的问题。升级后先停旧桥接再起。
