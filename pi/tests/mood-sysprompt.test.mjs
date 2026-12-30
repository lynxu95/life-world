// 情绪层回归：PAD 状态 / 结构化 <inner>/<reply> / 情绪释放工具 / 系统提示词
// 跑法：node pi/tests/mood-sysprompt.test.mjs
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parsePadOnlyReply, parsePadTag, parseStructuredReply, visibleReply } from "../bin/reply-format.mjs"
import { applyPadDelta, buildPadSeries, decayPadState, emotionLabelText, emptyPadState, normalizePadState, padEmotion, padWarning, PAD_CRITICAL_TEXT, PAD_EMOTION_LABELS, PAD_WARN_TEXT, releasePadState, renderPadDoc } from "../bin/pad-state.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const EXT = readFileSync(join(HERE, "..", "ext", "life-world.ts"), "utf8")
const LWBOARD = readFileSync(join(HERE, "..", "bin", "lwboard.mjs"), "utf8")
const QQBRIDGE = readFileSync(join(HERE, "..", "bin", "qq-bridge.mjs"), "utf8")
const BOARD = readFileSync(join(HERE, "..", "bin", "board.html"), "utf8")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failed = 0
const good = (name, cond, detail = "") => {
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : " → " + detail}`)
  if (!cond) failed++
}

// —— 结构化回复解析 ——
const raw = '<inner>\n用户：在聊价值观\n判断：我不同意但不必要求证明\n<pad p="0.25" a="-0.10" d="0.05">有点被触动</pad>\n</inner>\n<reply>我明白你的意思了～</reply>'
const parsed = parseStructuredReply(raw)
good("结构解析：只取 reply，不带 inner/pad", parsed.reply === "我明白你的意思了～" && parsed.structured && !!parsed.pad)
good("结构解析：PAD 三个数", parsed.pad?.p === 0.25 && parsed.pad?.a === -0.1 && parsed.pad?.d === 0.05)
good("结构解析：visibleReply 兼容无标签文本", visibleReply("普通回复") === "普通回复")
good("结构解析：缺 reply 时剥掉 inner 不泄露", visibleReply("<inner>内心</inner>").replace(/\s/g, "") === "")
good("结构解析：坏 pad 返回 null", parsePadTag('<pad p="1" a="2">x</pad>') === null)
good("结构解析：未闭合 inner 不泄露", visibleReply("<inner>用户：测试\n判断：内心") === "")
good("结构解析：多段 inner 最后一个未闭合仍不泄露", parseStructuredReply("<inner>secret1</inner>\n<inner>secret2").reply === "" && parseStructuredReply("<inner>a</inner><inner>b</inner><inner>c").reply === "")
good("结构解析：带属性的 reply 标签", parseStructuredReply('<inner>x</inner><reply lang="zh">正文</reply>').reply === "正文")
good("结构解析：多个 pad 取最后一个合法值", parsePadTag('<pad p="0" a="0" d="0">示例</pad><pad p="0.5" a="25%" d="-0.1">实际</pad>')?.a === 0.25)
good("结构解析：越界 pad 数值夹到 -1~1", (() => {
  const p = parsePadTag('<pad p="9" a="-9" d="0.5">x</pad>')
  return p && p.p === 1 && p.a === -1 && p.d === 0.5
})())
good("结构解析：只认 inner 内的 pad，reply 里复述的标签不计入", (() => {
  const r = parseStructuredReply('<inner>x</inner><reply>你发的 <pad p="0.9" a="0.9" d="0.9"> 好有趣</reply>')
  return r.pad === null && !r.reply.includes("0.9") && r.reply.includes("好有趣")
})())
good("结构解析：普通文本提到 <inner> 不当作结构化回复", (() => {
  const s = "HTML 里的 <inner> 是标签"
  return visibleReply(s) === s && parseStructuredReply(s).structured === false
})())
good("PAD 上报：CLI/home 只认末尾 <pad>，正文完整保留", (() => {
  const r = parsePadOnlyReply('整理完了，三件事都记住了。\n<pad p="0.2" a="0.1" d="-0.1">有点成就感</pad>\n')
  return r.structured === true && r.reply === "整理完了，三件事都记住了。" && r.pad?.p === 0.2 && r.pad?.a === 0.1 && r.pad?.d === -0.1
})())
good("PAD 上报：自闭合 <pad /> 也可解析", (() => {
  const r = parsePadOnlyReply('好的。<pad p="-0.1" a="0" d="0.3"/>')
  return r.structured === true && r.reply === "好的。" && r.pad?.d === 0.3
})())
good("PAD 上报：正文中间/引用的 <pad> 不解析也不删除", (() => {
  const s = '你发的 <pad p="0.9" a="0.9" d="0.9"> 我看到了，后面还有正文'
  const r = parsePadOnlyReply(s)
  return r.structured === false && r.pad === null && r.reply === s && parsePadOnlyReply("普通回复").reply === "普通回复"
})())
good("PAD 上报：末尾裸开标签（截断/漏闭合）原样保留，不误当自闭合", (() => {
  const s = '正文 <pad p="0.2" a="0.2" d="0.2">'
  return parsePadOnlyReply(s).pad === null && parsePadOnlyReply(s).reply === s
})())
good("PAD 上报：无引号自闭合 <pad p=... d=.../> 可解析", (() => {
  const r = parsePadOnlyReply('好的。<pad p=0.1 a=0.2 d=0.3/>')
  return r.structured === true && r.reply === "好的。" && r.pad?.p === 0.1 && r.pad?.d === 0.3
})())
good("PAD 上报：尾部连续多个 <pad> 全部剥离，取最后一个合法值", (() => {
  const r = parsePadOnlyReply('正文\n<pad p="0.1" a="0.1" d="0.1">一</pad>\n<pad p="0.2" a="0.3" d="0.4">二</pad>')
  return r.structured === true && r.reply === "正文" && r.pad?.p === 0.2 && r.pad?.a === 0.3 && r.pad?.d === 0.4
})())

// —— PAD 状态纯函数 ——
let st = emptyPadState(1000)
good("PAD：初始平静", emotionLabelText(padEmotion(st.pad)) === "平静" && padWarning(st, 1000) === "")
for (let i = 0; i < 4; i++) st = applyPadDelta(st, { p: 0.2, a: 0.2, d: 0.1 }, 1000 + i)
good("PAD：偏移累积与 80% 提示", padWarning(st, 1010) === PAD_WARN_TEXT, `${JSON.stringify(st.pad)} ${padWarning(st, 1010)}`)
st = applyPadDelta(st, { p: 0.2, a: 0.2, d: 0.1 }, 1020)
good("PAD：到 90% 提示立刻触发释放场景", padWarning(st, 1020) === PAD_CRITICAL_TEXT, `${JSON.stringify(st.pad)} ${padWarning(st, 1020)}`)
const beforeRelease = { ...st.pad }
const released = releasePadState(st, 1040)
good("PAD：释放按轴 P60%/A90%/D40%（留 40%/10%/60%）", Math.abs(released.pad.p - beforeRelease.p * 0.4) < 1e-4 && Math.abs(released.pad.a - beforeRelease.a * 0.1) < 1e-4 && Math.abs(released.pad.d - beforeRelease.d * 0.6) < 1e-4 && released.releaseCount === 1)
good("PAD：衰减 30 分钟约为一半", (() => {
  const s = normalizePadState({ pad: { p: 0.8, a: -0.4, d: 0.2 }, updatedAt: new Date(1000).toISOString(), lastReleaseAt: null, releaseCount: 0 }, 1000)
  const d = decayPadState(s, 1000 + 30 * 60_000)
  return Math.abs(d.pad.p - 0.4) < 0.01 && Math.abs(d.pad.a + 0.2) < 0.01
})())
good("PAD：负向低落不触发沉沦/释放提示", padWarning(normalizePadState({ pad: { p: -0.9, a: -0.5, d: -0.3 }, updatedAt: new Date(1000).toISOString() }, 1000), 1010) === "")
good("PAD：混合符号只看正向峰值（负向主导不提示，正向够高仍提示）", padWarning(normalizePadState({ pad: { p: 0.5, a: -0.9, d: 0 }, updatedAt: new Date(1000).toISOString() }, 1000), 1010) === "" && padWarning(normalizePadState({ pad: { p: 0.85, a: -0.9, d: 0 }, updatedAt: new Date(1000).toISOString() }, 1000), 1010) === PAD_WARN_TEXT)
good("PAD：单轮每轴最多偏移 ±0.25", (() => {
  const s = applyPadDelta(emptyPadState(1000), { p: 9, a: -9, d: 0.1 }, 1000)
  return s.pad.p === 0.25 && s.pad.a === -0.25 && s.pad.d === 0.1
})())
good("PAD：轻微唤醒按方向匹配", (() => {
  const got = padEmotion({ p: 0, a: 0.2, d: 0 })
  return got.label === "警觉" && got.level === "轻微" && got.percent === 20 && emotionLabelText(got) === "警觉（轻微 · 20%）"
})())
good("PAD：弱强度正/负向按方向一致匹配", (() => {
  const cases = [
    [{ p: 0.2, a: 0, d: 0 }, "开心"],
    [{ p: 0.2, a: 0.2, d: 0.1 }, "期待"],
    [{ p: 0.2, a: -0.2, d: 0 }, "放松"],
    [{ p: -0.2, a: 0.2, d: 0 }, "烦躁"],
    [{ p: -0.2, a: -0.2, d: 0 }, "厌倦"],
    [{ p: -0.2, a: 0, d: 0 }, "失望"],
    [{ p: 0, a: 0.9, d: 0 }, "警觉"],
  ]
  return cases.every(([pad, want]) => padEmotion(pad).label === want)
})())
good("PAD：强度跨 0.35 平滑过渡不跳词", (() => {
  const dirs = [[1, 0, 0], [-1, 0, 0], [1, 1, 1], [-1, 1, 0], [-1, 1, -1], [0, 1, 1], [1, -1, 0]]
  const norm = (v) => { const m = Math.max(...v.map(Math.abs)); return v.map((x) => (x / m) * 0.34) }
  return dirs.every((d) => {
    const low = norm(d)
    const high = low.map((x) => (x / 0.34) * 0.36)
    return padEmotion({ p: low[0], a: low[1], d: low[2] }).label === padEmotion({ p: high[0], a: high[1], d: high[2] }).label
  })
})())
good("PAD：情绪词表覆盖 45 个标签与 8 个象限，中心点间距>=0.2且自映射", (() => {
  const labels = PAD_EMOTION_LABELS.map((x) => x.label)
  const octants = new Set(PAD_EMOTION_LABELS.filter((x) => x.p !== 0 && x.a !== 0 && x.d !== 0).map((x) => `${Math.sign(x.p)}${Math.sign(x.a)}${Math.sign(x.d)}`))
  const selfOk = PAD_EMOTION_LABELS.every((e) => padEmotion(e).label === e.label)
  let minD = Infinity
  for (let i = 0; i < PAD_EMOTION_LABELS.length; i++) for (let j = i + 1; j < PAD_EMOTION_LABELS.length; j++) {
    const a = PAD_EMOTION_LABELS[i], b = PAD_EMOTION_LABELS[j]
    minD = Math.min(minD, Math.hypot(a.p - b.p, a.a - b.a, a.d - b.d))
  }
  return labels.length === 45 && new Set(labels).size === 45 && octants.size === 8 && selfOk && minD >= 0.2 && ["开心", "兴奋", "得意", "温柔", "难过", "生气", "焦虑", "厌恶", "害羞", "笃定", "思念"].every((x) => labels.includes(x))
})())
good("PAD：细分情绪最近邻样例（含偏离中心点）", (() => {
  const cases = [
    [{ p: 0.50, a: 0.75, d: 0.20 }, "兴奋"],
    [{ p: 0.45, a: -0.15, d: -0.30 }, "温柔"],
    [{ p: -0.70, a: 0.80, d: 0.55 }, "愤怒"],
    [{ p: -0.50, a: 0.35, d: -0.55 }, "羞耻"],
    [{ p: -0.20, a: -0.55, d: 0.05 }, "无聊"],
    [{ p: 0.15, a: 0.10, d: 0.55 }, "笃定"],
    [{ p: 0.50, a: 0.78, d: 0.15 }, "兴奋"],
    [{ p: 0.42, a: -0.12, d: -0.28 }, "温柔"],
    [{ p: -0.65, a: 0.75, d: 0.50 }, "愤怒"],
    [{ p: -0.45, a: 0.32, d: -0.50 }, "羞耻"],
    [{ p: -0.18, a: -0.50, d: 0.05 }, "无聊"],
    [{ p: 0.12, a: 0.08, d: 0.50 }, "笃定"],
  ]
  return cases.every(([pad, want]) => padEmotion(pad).label === want)
})())
good("PAD：非有限数/越界输入安全钳制", (() => {
  const inf = padEmotion({ p: Infinity, a: 0, d: 0 })
  const nan = padEmotion({ p: NaN, a: "x", d: undefined })
  const big = padEmotion({ p: 5, a: 5, d: 5 })
  return inf.label === "平静" && inf.percent === 0 && nan.label === "平静" && big.percent === 100 && big.level === "强烈" && Number.isFinite(big.intensity)
})())
good("PAD：冷却期内抑制 90% 临界提示", padWarning(normalizePadState({ pad: { p: 0.9, a: 0.9, d: 0.2 }, updatedAt: new Date(2000).toISOString(), lastReleaseAt: new Date(2000).toISOString() }, 3000), 3000) === PAD_WARN_TEXT)
good("PAD：展示文档可生成且保留最近更新时间", (() => {
  const doc1 = renderPadDoc(st, 1040)
  const doc2 = renderPadDoc(st, 999_999)
  const t1 = (doc1.match(/最近更新：.*/) || [""])[0]
  const t2 = (doc2.match(/最近更新：.*/) || [""])[0]
  return doc1.includes("当前情绪") && doc1.includes("PAD") && t1 === t2 && t1 !== "最近更新：无"
})())
good("PAD 轨迹：按半衰期衰减、事件跳变、释放标记与时间窗", (() => {
  const now = 10_000_000
  const h = 3600_000
  const ev = [
    { t: new Date(now - 2 * h).toISOString(), pad: { p: 0.2, a: 0.1, d: 0 } },
    { t: new Date(now - h).toISOString(), pad: { p: 0.8, a: 0.6, d: 0.2 } },
    { t: new Date(now - 30 * 60_000).toISOString(), pad: { p: 0.4, a: 0.3, d: 0.1 }, kind: "release" },
  ]
  const s = buildPadSeries(ev, { hours: 24, now })
  const evPts = s.points.filter((x) => x.ev)
  const rel = s.points.find((x) => x.kind === "release")
  const first = s.points[0]
  const last = s.points[s.points.length - 1]
  return s.from === now - 24 * h && s.to === now && evPts.length === 3 && !!rel && rel.label && first.p === 0 && Math.abs(last.p - 0.2) < 0.01 && last.t === new Date(now).toISOString()
})())
good("PAD 轨迹：时间窗过滤旧事件并从窗口前状态衰减起步", (() => {
  const now = 10_000_000
  const h = 3600_000
  const s = buildPadSeries([{ t: new Date(now - 2 * h).toISOString(), pad: { p: 0.8, a: 0, d: 0 } }], { hours: 1, now })
  const first = s.points[0]
  const last = s.points[s.points.length - 1]
  // 2h 前 0.8，衰减到 1h 前是 0.2，再过 1h 是 0.05
  return Math.abs(first.p - 0.2) < 0.01 && Math.abs(last.p - 0.05) < 0.01 && !s.points.some((x) => x.ev)
})())
good("PAD 轨迹：空事件/未来事件/时间戳去重/边界事件", (() => {
  const now = 10_000_000, h = 3600_000
  const empty = buildPadSeries([], { hours: 6, now })
  const future = buildPadSeries([{ t: new Date(now + h).toISOString(), pad: { p: 0.9, a: 0.9, d: 0.9 } }], { hours: 6, now })
  const s = buildPadSeries([
    { t: new Date(now - h).toISOString(), pad: { p: 0.4, a: 0.2, d: 0.1 } },
    { t: new Date(now - h).toISOString(), pad: { p: 0.5, a: 0.3, d: 0.2 } },
    { t: new Date(now).toISOString(), pad: { p: 0.3, a: 0.1, d: 0.05 } },
  ], { hours: 1, now })
  const atFrom = s.points.find((x) => x.ev && x.t === new Date(now - h).toISOString())
  const atNow = s.points.filter((x) => x.ev && x.t === new Date(now).toISOString())
  return empty.points.every((x) => x.p === 0 && x.a === 0 && x.d === 0) && empty.points.length >= 2 &&
    future.points.every((x) => x.p === 0) && future.points.length >= 2 &&
    atFrom && atFrom.p === 0.5 && atNow.length === 1 && atNow[0].p === 0.3
})())
good("PAD 轨迹：长间隔按半衰期细分，30 分钟约到一半", (() => {
  const now = 10_000_000, h = 3600_000
  const s = buildPadSeries([{ t: new Date(now - 5 * h).toISOString(), pad: { p: 0.8, a: 0, d: 0 } }], { hours: 6, now })
  const target = now - 5 * h + 30 * 60_000
  const hit = s.points.find((x) => Math.abs(Date.parse(x.t) - target) <= 1)
  return !!hit && Math.abs(hit.p - 0.4) < 0.01 && s.points.filter((x) => !x.ev).length >= 20
})())
good("PAD 轨迹：hours 小于 1 时与接口一致按 1 小时", (() => {
  const now = 10_000_000
  const s = buildPadSeries([], { hours: 0.5, now })
  return s.to - s.from === 3600_000
})())

// —— 扩展源码断言 ——
good("情绪：mood 工具变成 status/release", /name:\s*"mood"/.test(EXT) && /enum:\s*\["status",\s*"release"\]/.test(EXT) && EXT.includes("moodTool(params)"))
good("情绪：mood 工具不在群聊注册", /if\s*\(CHANNEL !== "group"\)\s*addTool\(pi,\s*\{\s*name:\s*"mood"/.test(EXT))
good("情绪：状态存 情绪.json，展示文档单个 心情.md", EXT.includes('const EMOTION_STATE_FILE = join(IDENTITY_DIR, "情绪.json")') && EXT.includes("persistEmotionState") && EXT.includes("renderPadDoc"))
good("情绪：moodLine 读 PAD 状态而不是整篇 心情.md", (() => {
  const i = EXT.indexOf("function moodLine(")
  const j = EXT.indexOf("\n}", i)
  const fn = i >= 0 && j > i ? EXT.slice(i, j) : ""
  return fn.includes("readEmotionState()") && fn.includes("padEmotion") && !fn.includes("readText(MOOD_FILE)")
})())
good("情绪：不再引用 心情-存档", !EXT.includes("心情-存档") && !LWBOARD.includes("心情-存档"))
good("情绪：结构化输出只在 QQ 私聊启用", EXT.includes('return CHANNEL === "qq" && ROLE !== "group" && !JUDGE'))
good("情绪：系统提示含 <inner>/<pad>/<reply> 与反较真要求", EXT.includes('"<inner>"') && EXT.includes("<reply>") && EXT.includes("审稿/论辩评分") && EXT.includes("不要默认索要"))
good("情绪：message_end 只解析结构化 <inner> 里的 pad 并写状态", EXT.includes("parseStructuredReply(messageText(message)).pad") && EXT.includes("applyReportedPad(pad)") && EXT.includes("const final = stop !== \"toolUse\" && stop !== \"error\" && stop !== \"aborted\""))
good("情绪：CLI/home 只注入 PAD 上报块，不带聊天结构化", (() => {
  const i = EXT.indexOf("if (!cloudActive) {")
  const j = EXT.indexOf("\n    }", i)
  const block = i >= 0 && j > i ? EXT.slice(i, j) : ""
  const pin = EXT.indexOf("function padOnlyPromptBlock(")
  const pj = EXT.indexOf("\n}", pin)
  const padBlock = pin >= 0 && pj > pin ? EXT.slice(pin, pj) : ""
  return block.includes("structuredChatEnabled()") && block.includes("padOnlyPromptBlock()") && !padBlock.includes("<inner>") && !padBlock.includes("<reply>") && padBlock.includes("<pad") && EXT.includes('ROLE === "cli" || ROLE === "home"')
})())
good("情绪：CLI/home 输出剥离尾部 pad、解析 pad 并替换最终消息（含 toolUse 只剥不记）", EXT.includes("stripMessageTailPad(message)") && EXT.includes("if (final && !cloudActive) applyReportedPad(stripped.pad)") && EXT.includes("if (replacement) return { message: replacement }") && EXT.includes("function assistantVisibleText(") && EXT.includes("function stripMessageTailPad("))
good("情绪：云端不给状态行/结构化提示/PAD 写入", EXT.includes("stateText(!cloudActive && CHANNEL !== \"group\")") && EXT.includes("if (!cloudActive) {") && EXT.includes("const cloudActive = cloudActiveFor(ctx)") && EXT.includes("if (final && !cloudActive) {"))
good("情绪：启动同步无状态也生成空展示文档", (() => {
  const i = EXT.indexOf("function syncEmotionDoc(")
  const j = EXT.indexOf("\n}", i)
  const fn = i >= 0 && j > i ? EXT.slice(i, j) : ""
  return !fn.includes("if (!existsSync(EMOTION_STATE_FILE)) return") && fn.includes("renderPadDoc(loaded.state)")
})())
good("情绪：归档与时间线按通道剥离 reply/pad", EXT.includes('if (role === "assistant") text = assistantVisibleText(text).trim()') && EXT.includes('if (role === "assistant") raw = assistantVisibleText(raw)'))
good("情绪：QQ 桥接只对 QQ 私聊剥离 reply，空结构化回复兜底", QQBRIDGE.includes("this.channel === \"qq\" ? visibleReply(rawText) : rawText") && QQBRIDGE.includes("emptyStructured") && QQBRIDGE.includes("collected.push(\"……\")"))
good("情绪：释放带冷却校验", EXT.includes("padReleaseCooldownRemaining(loaded.state, now)") && EXT.includes("刚释放过，还在冷却中"))
good("情绪：每日回顾提示改成 PAD 语义", !EXT.includes("心情用 mood 工具维护（到期自动失效") && EXT.includes("情绪由 PAD 状态后台维护"))
good("情绪：lwboard 用 PAD 状态生成概览情绪", LWBOARD.includes('join(WORLD, "identity", "情绪.json")') && LWBOARD.includes("padWarning(st, now)") && LWBOARD.includes("emotionLabelText"))
good("情绪：PAD 历史落盘与释放标记", EXT.includes('const EMOTION_HISTORY_FILE = join(IDENTITY_DIR, "情绪-历史.jsonl")') && EXT.includes("appendEmotionHistory(state, kind)") && EXT.includes('persistEmotionState(next, "release")'))
good("情绪：lwboard 暴露 /api/emotion 轨迹接口", LWBOARD.includes('url.pathname === "/api/emotion"') && LWBOARD.includes("buildPadSeries(events") && LWBOARD.includes('join(WORLD, "identity", "情绪-历史.jsonl")') && LWBOARD.includes("points: series.points"))
good("看板：此刻模块用 PAD 三维图替换短期印象", BOARD.includes('id="pad-chart"') && BOARD.includes('id="pad-range"') && BOARD.includes("padProject") && BOARD.includes("/api/emotion?hours=") && BOARD.includes("renderEmotionSnapshot") && !BOARD.includes('id="now-imps"') && !BOARD.includes("loadNowImps"))
good("看板：三维图有请求乱序/悬停刷新保护与不可见暂停", BOARD.includes("padReqSeq") && BOARD.includes("if (seq !== padReqSeq || reqHours !== PAD_VIEW.hours) return") && BOARD.includes("setPadHover(null)") && BOARD.includes("h.pt === padHover.pt") && BOARD.includes("IntersectionObserver"))
good("看板：三维图拖动方向正确且精细绘制（渐变/刻度/箭头/投影）", BOARD.includes("padYaw = padDrag.yaw - dx * 0.008") && !BOARD.includes("padYaw = padDrag.yaw + dx") && BOARD.includes("Array.isArray(c1) ? c1 : padRgb(c1)") && BOARD.includes("padRgbCss") && BOARD.includes("BUCKETS = 12") && BOARD.includes("arrow({ p: 1, a: 0, d: 0 }") && BOARD.includes("ctx.setLineDash([2, 3])") && BOARD.includes("Math.min(3, window.devicePixelRatio || 1)"))

// —— 系统提示词源码断言 ——
good("系统提示词：常量与注入标签", EXT.includes('const SYSTEM_PROMPT_FILE = join(IDENTITY_DIR, "系统提示词.md")') && EXT.includes('const SYSTEM_PROMPT_MARK = "## 系统提示词"'))
good("系统提示词：before_agent_start 注入 systemPrompt", (() => {
  const i = EXT.indexOf('pi.on("before_agent_start"')
  const j = EXT.indexOf('pi.on("input"', i)
  const block = i >= 0 && j > i ? EXT.slice(i, j) : ""
  return block.includes("systemPromptDocText()") && block.includes("SYSTEM_PROMPT_MARK") && block.includes("patch.systemPrompt")
})())
good("系统提示词：lwboard 读写接口", LWBOARD.includes('url.pathname === "/api/system-prompt"') && LWBOARD.includes("SYSTEM_PROMPT_MAX_CHARS") && LWBOARD.includes("writeAtomic(SYSTEM_PROMPT_FILE"))
good("看板：记忆页有系统提示词编辑器与独立日记行", ["sysprompt-text", "sysprompt-save", "sysprompt-count", "sysprompt-hint", "diary-panel"].every((id) => BOARD.includes(`id="${id}"`) || BOARD.includes(`class="${id}"`)) && BOARD.includes('class="sysprompt-panel"') && BOARD.includes("loadSystemPrompt()"))
good("看板：系统提示词未加载成功时禁止保存", BOARD.includes("sysPromptLoaded") && BOARD.includes('id="sysprompt-save" disabled'))
good("看板：概览情绪读结构化快照，缺失时降级为文字心情", BOARD.includes('if (d.emotion && d.emotion.state) renderEmotionSnapshot(d.emotion)') && BOARD.includes('$("now-mood").textContent = d.mood || "平静"') && BOARD.includes("pad-p-fill") && BOARD.includes("pad-a-fill") && BOARD.includes("pad-d-fill"))

// —— 运行时：lwboard 的 /api/system-prompt 与概览情绪 ——
const root = mkdtempSync(join(tmpdir(), "lw-emotion-"))
mkdirSync(join(root, "status"), { recursive: true })
const identity = join(root, "worlds", "default", "identity")
mkdirSync(identity, { recursive: true })
writeFileSync(join(root, "life-world.json"), JSON.stringify({ board: { host: "127.0.0.1" }, world: { enabled: true } }))
const port = 18700 + Math.floor(Math.random() * 400)
const child = spawn(process.execPath, [join(HERE, "..", "bin", "lwboard.mjs")], {
  env: { ...process.env, LIFE_WORLD_ROOT: root, LW_BOARD_HOST: "127.0.0.1", LW_BOARD_PORT: String(port) },
  stdio: ["ignore", "ignore", "pipe"],
})
let stderr = ""
child.stderr.on("data", (d) => { stderr += String(d) })
const base = `http://127.0.0.1:${port}`
const get = async (p) => (await fetch(base + p)).json()
const post = async (p, data) => (await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) })).json()

try {
  let up = false
  for (let i = 0; i < 40 && !up; i++) {
    try { await get("/api/overview"); up = true } catch { await sleep(100) }
  }
  good("lwboard：启动", up, stderr.slice(0, 300))

  const calm = await get("/api/overview")
  good("概览情绪：无状态时显示平静", calm.mood === "平静", JSON.stringify(calm.mood))

  const now = Date.now()
  const emoFile = join(identity, "情绪.json")
  writeFileSync(emoFile, JSON.stringify({ version: 2, pad: { p: 0.5, a: 0.82, d: 0.1 }, updatedAt: new Date(now).toISOString(), lastReleaseAt: null, releaseCount: 0 }, null, 2))
  const warn80 = await get("/api/overview")
  good("概览情绪：80% 显示标签+沉沦提示", String(warn80.mood).includes("兴奋") && String(warn80.mood).includes(PAD_WARN_TEXT), JSON.stringify(warn80.mood))

  writeFileSync(emoFile, JSON.stringify({ version: 2, pad: { p: 0.7, a: 0.92, d: 0.2 }, updatedAt: new Date(now).toISOString(), lastReleaseAt: null, releaseCount: 0 }, null, 2))
  const crit = await get("/api/overview")
  good("概览情绪：90% 显示临界提示", String(crit.mood).includes(PAD_CRITICAL_TEXT), JSON.stringify(crit.mood))
  good("概览情绪：结构化快照含三轴/阈值/提示", crit.emotion?.state?.label === "兴奋" && crit.emotion.state.percent >= 90 && crit.emotion.state.warning === PAD_CRITICAL_TEXT && typeof crit.emotion.state.pad?.p === "number", JSON.stringify(crit.emotion).slice(0, 260))

  const historyFile = join(identity, "情绪-历史.jsonl")
  writeFileSync(historyFile, [
    JSON.stringify({ t: new Date(now - 2 * 3600_000).toISOString(), pad: { p: 0.3, a: 0.1, d: 0 } }),
    JSON.stringify({ t: new Date(now - 3600_000).toISOString(), pad: { p: 0.7, a: 0.6, d: 0.2 } }),
    JSON.stringify({ t: new Date(now - 30 * 60_000).toISOString(), pad: { p: 0.3, a: 0.2, d: 0.1 }, kind: "release" }),
  ].join("\n") + "\n")
  const emo = await get("/api/emotion?hours=24")
  const emo1 = await get("/api/emotion?hours=1")
  good("情绪接口：返回当前状态 + 三维轨迹点", emo.ok === true && emo.hasData === true && emo.points?.length > 5 && emo.points.some((x) => x.ev) && emo.points.some((x) => x.kind === "release") && emo.points.every((x) => typeof x.label === "string") && emo.range?.hours === 24, JSON.stringify(emo).slice(0, 260))
  good("情绪接口：时间范围可切换", emo1.range?.hours === 1 && emo1.points.length > 0 && emo1.points[0].t !== emo.points[0].t, JSON.stringify(emo1.range))
  const badHours = await get("/api/emotion?hours=abc")
  const zeroHours = await get("/api/emotion?hours=0")
  const fracHours = await get("/api/emotion?hours=0.5")
  const bigHours = await get("/api/emotion?hours=999")
  good("情绪接口：hours 非法/边界值规范化", badHours.range?.hours === 24 && zeroHours.range?.hours === 24 && fracHours.range?.hours === 1 && bigHours.range?.hours === 168 && (Date.parse(fracHours.range.to) - Date.parse(fracHours.range.from)) === 3600_000, JSON.stringify([badHours.range, fracHours.range, bigHours.range]))
  // 只有 情绪.json 无历史（升级路径）：合成单点并标记 hasData
  try { rmSync(historyFile) } catch { /* ignore */ }
  const legacy = await get("/api/emotion?hours=24")
  good("情绪接口：只有当前状态无历史时兜底合成轨迹", legacy.ok === true && legacy.hasData === true && legacy.points.some((x) => x.ev) && legacy.points.length >= 2, JSON.stringify({ has: legacy.hasData, n: legacy.points?.length }))
  // 历史只有窗口外旧事件：该窗口显示无数据
  writeFileSync(historyFile, JSON.stringify({ t: new Date(Date.now() - 2 * 86_400_000).toISOString(), pad: { p: 0.6, a: 0.4, d: 0.2 } }) + "\n")
  try { rmSync(emoFile) } catch { /* ignore */ }
  const outside = await get("/api/emotion?hours=1")
  good("情绪接口：窗口内无事件/非零值时不冒充有数据", outside.ok === true && outside.hasData === false && outside.points.length > 0, JSON.stringify({ has: outside.hasData, n: outside.points?.length }))
  try { rmSync(historyFile) } catch { /* ignore */ }
  const noData = await get("/api/emotion?hours=6")
  good("情绪接口：无状态无历史时降级为无数据", noData.ok === true && noData.hasData === false && noData.points.length > 0 && noData.points.every((x) => x.p === 0 && x.a === 0 && x.d === 0), JSON.stringify({ has: noData.hasData }))

  const empty = await get("/api/system-prompt")
  good("系统提示词：空文件读取", empty.ok === true && empty.text === "" && empty.maxChars === 4000, JSON.stringify(empty))

  const saved = await post("/api/system-prompt", { text: "第一行\n第二行  \n\n" })
  good("系统提示词：保存成功", saved.ok === true && saved.count === 7, JSON.stringify(saved))
  const spFile = join(identity, "系统提示词.md")
  good("系统提示词：落盘并去掉尾部空白", existsSync(spFile) && readFileSync(spFile, "utf8") === "第一行\n第二行", JSON.stringify(existsSync(spFile) ? readFileSync(spFile, "utf8") : null))
  const loaded = await get("/api/system-prompt")
  good("系统提示词：保存后可读回", loaded.text === "第一行\n第二行" && Array.from(loaded.text).length === 7, JSON.stringify(loaded.text))

  const exact = "字".repeat(4000)
  const savedMax = await post("/api/system-prompt", { text: exact })
  const loadedMax = await get("/api/system-prompt")
  good("系统提示词：正好 4000 字可保存且计数一致", savedMax.ok === true && loadedMax.text.length === 4000 && readFileSync(spFile, "utf8") === exact, JSON.stringify(savedMax))
  const tooLong = await post("/api/system-prompt", { text: "字".repeat(4001) })
  good("系统提示词：超 4000 字拒绝且不覆盖", tooLong.ok === false && readFileSync(spFile, "utf8") === exact, JSON.stringify(tooLong))

  await post("/api/system-prompt", { text: "第一行\n第二行" })
  const node = await get("/api/node?id=" + encodeURIComponent("doc-系统提示词.md"))
  good("星图节点：系统提示词可读", node.content === "第一行\n第二行", JSON.stringify(node))
  const resOld = await fetch(base + "/api/node?id=" + encodeURIComponent("doc-心情-存档.md"))
  good("星图节点：心情-存档不再暴露", resOld.status === 404)

  const cleared = await post("/api/system-prompt", { text: "   " })
  good("系统提示词：清空成功", cleared.ok === true && readFileSync(spFile, "utf8") === "", JSON.stringify(cleared))
} finally {
  try { child.kill("SIGTERM") } catch { /* ignore */ }
  await sleep(200)
  rmSync(root, { recursive: true, force: true })
}

process.exit(failed ? 1 : 0)
