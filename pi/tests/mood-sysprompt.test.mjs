// 情绪层回归：PAD 状态 / 结构化 <inner>/<reply> / 情绪释放工具 / 系统提示词
// 跑法：node pi/tests/mood-sysprompt.test.mjs
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parsePadOnlyReply, parsePadTag, parseStructuredReply, visibleReply } from "../bin/reply-format.mjs"
import { applyPadDelta, buildPadSeries, decayPadState, emotionLabelText, emptyPadState, normalizePadState, notePadReleaseRound, padEmotion, padWarning, pendingReleaseLabel, PAD_CATHARSIS_TEXT, PAD_COOLDOWN_TEXT, PAD_CRITICAL_TEXT, PAD_EMOTION_LABELS, PAD_FAST_HALF_LIFE_MS, PAD_RELEASE_KEEP, PAD_RELEASE_ROUNDS, PAD_RELEASE_TIMEOUT_MS, PAD_SLOW_COUPLING, PAD_SLOW_HALF_LIFE_MS, PAD_WARN_TEXT, renderPadDoc, startPadRelease } from "../bin/pad-state.mjs"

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
good("结构解析：多个 <reply> 块按顺序换行拼接（多气泡）", (() => {
  const r = parseStructuredReply('<inner>pad<pad p="0.1" a="0.2" d="0.3">x</pad></inner>\n<reply>一</reply>\n<reply>二</reply>\n<reply>三</reply>')
  return r.reply === "一\n二\n三" && r.pad?.p === 0.1 && r.pad?.a === 0.2 && r.pad?.d === 0.3 && r.structured === true
})())
good("结构解析：正文里字面提到 <inner>/<reply> 不误判未闭合、保留文字", (() => {
  const a = parseStructuredReply('<inner>思考</inner>\n倒也不全是——写 <inner> 那部分我不觉得累。\n下一行')
  const b = parseStructuredReply('<inner>x</inner>\n我也提一下 <reply> 这个标签')
  return a.reply === "倒也不全是——写 <inner> 那部分我不觉得累。\n下一行" && b.reply === "我也提一下 <reply> 这个标签"
})())
good("结构解析：行首第二段未闭合 inner 仍安全为空", parseStructuredReply('<inner>secret1</inner>\n<inner>secret2').reply === "" && parseStructuredReply('<inner>a</inner>\n正文\n<inner>secret').reply === "")
good("结构解析：无 reply 标签时 inner 后多行纯文本全保留", parseStructuredReply('<inner>x</inner>\n第一行\n第二行').reply === "第一行\n第二行")
good("结构解析：全空/纯空白 reply 块返回空、不外发 <reply> 标签", (() => {
  const a = parseStructuredReply('<inner>x</inner><reply></reply>')
  const b = parseStructuredReply('<inner>x</inner><reply>   </reply><reply></reply>')
  return a.reply === "" && b.reply === "" && !a.reply.includes("<reply") && !b.reply.includes("<reply")
})())
good("结构解析：有完整 reply 块时忽略块外第二个已闭合 inner，且保留 pad", (() => {
  const r = parseStructuredReply('<inner>a<pad p="0.2" a="0.3" d="0.1">x</pad></inner>\n<reply>hi</reply>\n<inner>b</inner>')
  const r2 = parseStructuredReply('<inner>a</inner>\n正文\n<inner>b</inner>\n<reply>x</reply>')
  return r.reply === "hi" && r.pad?.p === 0.2 && r.pad?.a === 0.3 && r.pad?.d === 0.1 && r2.reply === "x"
})())
good("结构解析：未闭合 <reply> 开头只剥开标签，保留正文", (() => {
  const a = parseStructuredReply('<inner>x</inner>\n<reply>正文\n第二行')
  const b = parseStructuredReply('<inner>x</inner>\n<reply> 这个标签')
  return a.reply === "正文\n第二行" && !a.reply.includes("<reply") && b.reply === "这个标签"
})())
good("结构解析：多个已闭合 inner 取最后一个合法 pad；回复内配对 inner 清理", (() => {
  const r = parseStructuredReply('<inner><pad p="0.1" a="0.1" d="0.1">一</pad></inner><inner><pad p="0.4" a="0.5" d="0.6">二</pad></inner><reply>示例：<inner>思考</inner>正文</reply>')
  const crlf = parseStructuredReply('<INNER>x</INNER>\r\n<REPLY>第一行</REPLY>\r\n<REPLY>第二行</REPLY>')
  return r.pad?.p === 0.4 && r.pad?.a === 0.5 && r.pad?.d === 0.6 && r.reply === "示例：正文" && crlf.reply === "第一行\n第二行"
})())
good("结构解析：结构路径无引号自闭合 <pad p=... d=.../> 可解析", (() => {
  const r = parseStructuredReply('<inner>x<pad p=0.1 a=0.2 d=0.3/></inner><reply>hi</reply>')
  return r.pad?.p === 0.1 && r.pad?.a === 0.2 && r.pad?.d === 0.3 && r.reply === "hi"
})())
good("结构解析：正文裸 <pad> 字面提及保留（只清带属性标签）", (() => {
  const r = parseStructuredReply('<inner>x</inner><reply>标签写作 <pad> 结束</reply>')
  return r.reply.includes("<pad>") && r.reply.includes("结束")
})())
good("结构解析：兼容 Markdown 代码围栏包裹的结构化输出", (() => {
  const fence = String.fromCharCode(96, 96, 96)
  const r = parseStructuredReply(fence + '\n<inner>x<pad p="0.1" a="0.2" d="0.3">y</pad></inner>\n<reply>正文</reply>\n' + fence)
  return r.structured === true && r.reply === "正文" && r.pad?.a === 0.2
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

// —— PAD 快慢两层纯函数 ——
const mkState = (fast, slow = { p: 0, a: 0, d: 0 }, updatedAt = 1000, extra = {}) => normalizePadState({
  version: 3, fast, slow, updatedAt: new Date(updatedAt).toISOString(), lastReleaseAt: null, releaseCount: 0, ...extra,
}, updatedAt)
let st = emptyPadState(1000)
good("PAD：初始平静（快慢两层均为 0）", st.version === 3 && emotionLabelText(padEmotion(st.fast)) === "平静" && padWarning(st, 1000) === "" && st.slow.p === 0)
for (let i = 0; i < 3; i++) st = applyPadDelta(st, { p: 0.2, a: 0.2, d: 0.1 }, 1000)
good("PAD：偏移只进快层并累积到 A 0.6 涌动提醒", padWarning(st, 1000) === PAD_WARN_TEXT && Math.abs(st.fast.a - 0.6) < 1e-9 && st.slow.p < 0.05, `${JSON.stringify(st.fast)} / ${JSON.stringify(st.slow)} ${padWarning(st, 1000)}`)
st = applyPadDelta(st, { p: 0.2, a: 0.2, d: 0.1 }, 1000)
good("PAD：A 到 0.8 显示情感宣泄解锁文案", Math.abs(st.fast.a - 0.8) < 1e-9 && padWarning(st, 1000) === PAD_CATHARSIS_TEXT, `${JSON.stringify(st.fast)} ${padWarning(st, 1000)}`)
const cathBefore = { ...st.fast }
const slowBefore = { ...st.slow }
const started = startPadRelease(st, 1000, "cli:cli")
good("PAD：A≥0.8 可开始释放并进入冻结（tier=catharsis，冻结调用时值）", started.ok === true && started.tier === "catharsis" && started.state.pendingRelease?.tier === "catharsis" && started.state.pendingRelease.rounds === 0 && started.state.fast.p === cathBefore.p && started.state.fast.a === cathBefore.a && started.state.fast.d === cathBefore.d && padWarning(started.state, 1000) === "" && pendingReleaseLabel(started.state.pendingRelease) === "情绪宣泄中")
good("PAD：低于 0.8 调用 release 被拒绝", (() => { const low = mkState({ p: 0.9, a: 0.7, d: 0.5 }, { p: 0, a: 0, d: 0 }, 1000); const r = startPadRelease(low, 1000, "cli:cli"); return r.ok === false && r.reason === "below" })())
good("PAD：冻结期间忽略新的 <pad> 偏移、重复调用被拒绝、异/空会话不推进轮次、慢层仍按 pinned-fast 演化", (() => {
  const same = applyPadDelta(started.state, { p: 0.2, a: 0.2, d: 0.2 }, 1001)
  const again = startPadRelease(started.state, 1001, "cli:cli")
  const other = notePadReleaseRound(started.state, 1001, "qq:other")
  const nos = notePadReleaseRound(started.state, 1001, "")
  const later = decayPadState(started.state, 1000 + 5 * 60_000)
  return same.fast.p === cathBefore.p && same.fast.a === cathBefore.a && same.fast.d === cathBefore.d && again.ok === false && again.reason === "pending" && other.skipped === true && other.state.pendingRelease.rounds === 0 && nos.skipped === true && later.fast.a === cathBefore.a && later.slow.a > started.state.slow.a && later.pendingRelease?.rounds === 0
})())
good("PAD：pendingRelease 非法值归一化（tier/rounds/scope/lastAt）", (() => {
  const bad = normalizePadState({ version: 3, fast: { p: 0.2, a: 0.8, d: 0.1 }, slow: { p: 0, a: 0, d: 0 }, updatedAt: new Date(1000).toISOString(), pendingRelease: { tier: "nope", calledAt: new Date(1000).toISOString() } }, 1000)
  const clamped = normalizePadState({ version: 3, fast: { p: 0.2, a: 0.8, d: 0.1 }, slow: { p: 0, a: 0, d: 0 }, updatedAt: new Date(1000).toISOString(), pendingRelease: { tier: "burst", calledAt: new Date(1000).toISOString(), lastAt: new Date(1000).toISOString(), rounds: 99, scope: "x".repeat(100) } }, 1000)
  const noLast = normalizePadState({ version: 3, fast: { p: 0, a: 0, d: 0 }, slow: { p: 0, a: 0, d: 0 }, updatedAt: new Date(1000).toISOString(), pendingRelease: { tier: "catharsis", calledAt: "bad", lastAt: "bad" } }, 1000)
  return bad.pendingRelease === null && clamped.pendingRelease?.rounds === PAD_RELEASE_ROUNDS - 1 && clamped.pendingRelease?.scope?.length === 60 && noLast.pendingRelease === null
})())
const r1 = notePadReleaseRound(started.state, 1001, "cli:cli")
const r2 = notePadReleaseRound(r1.state, 1002, "cli:cli")
const r3 = notePadReleaseRound(r2.state, 1003, "cli:cli")
good("PAD：释放需连续 3 轮（调用轮算第 1 轮），冻结期间快层保持极限值", r1.pending && r1.rounds === 1 && r2.pending && r2.rounds === 2 && r1.state.fast.a === cathBefore.a && r2.state.fast.a === cathBefore.a && r2.state.fast.p === cathBefore.p)
good("PAD：满 3 轮按宣泄额度回落（P×0.4 / A×0.6 / D×0.4），慢层不动", r3.completed && r3.state.pendingRelease === null && Math.abs(r3.state.fast.p - cathBefore.p * PAD_RELEASE_KEEP.p) < 1e-4 && Math.abs(r3.state.fast.a - cathBefore.a * PAD_RELEASE_KEEP.a) < 1e-4 && Math.abs(r3.state.fast.d - cathBefore.d * PAD_RELEASE_KEEP.d) < 1e-4 && r3.state.releaseCount === 1 && r3.state.lastReleaseAt === new Date(1003).toISOString() && Math.abs(r3.state.slow.p - slowBefore.p) < 1e-3, JSON.stringify(r3.state.fast))
good("PAD：冻结 10 分钟无新回复判失败，解除冻结并按调用前数值自然衰减", (() => {
  const s0 = mkState({ p: 0.5, a: 0.9, d: 0.4 }, { p: 0.2, a: 0.2, d: 0.1 }, 1000)
  const r = startPadRelease(s0, 1000, "cli:cli")
  const at = decayPadState(r.state, 1000 + PAD_RELEASE_TIMEOUT_MS)
  const after = decayPadState(at, 1000 + PAD_RELEASE_TIMEOUT_MS + 60_000)
  const late = notePadReleaseRound(r.state, 1000 + PAD_RELEASE_TIMEOUT_MS + 1, "cli:cli")
  return at.pendingRelease === null && Math.abs(at.fast.a - 0.9) < 1e-9 && after.fast.a < 0.9 && after.fast.a > 0.5 && late.failed === true && late.state.pendingRelease === null
})())
const burstStart = mkState({ p: 0.8, a: 0.95, d: 0.5 }, { p: 0.3, a: 0.3, d: 0.2 }, 1000)
good("PAD：A 到 0.9 显示情感爆发解锁文案", padWarning(burstStart, 1000) === PAD_CRITICAL_TEXT, padWarning(burstStart, 1000))
const bs = startPadRelease(burstStart, 1000, "cli:cli")
good("PAD：A≥0.9 开始释放为 burst（情绪爆发中）", bs.ok === true && bs.tier === "burst" && pendingReleaseLabel(bs.state.pendingRelease) === "情绪爆发中")
const b1 = notePadReleaseRound(bs.state, 1001, "cli:cli")
const b2 = notePadReleaseRound(b1.state, 1002, "cli:cli")
const b3 = notePadReleaseRound(b2.state, 1003, "cli:cli")
good("PAD：情感爆发满 3 轮后 P×0.4、A/D 直接降到 -0.3，慢层不动", b3.completed && Math.abs(b3.state.fast.p - 0.8 * PAD_RELEASE_KEEP.p) < 1e-4 && b3.state.fast.a === -0.3 && b3.state.fast.d === -0.3 && Math.abs(b3.state.slow.p - 0.3) < 1e-3 && b3.state.releaseCount === 1, JSON.stringify(b3.state.fast))
good("PAD：A 恰好 0.9 算爆发，0.89 为宣泄", padWarning(mkState({ p: 0, a: 0.9, d: 0 }, { p: 0, a: 0, d: 0 }, 1000), 1000) === PAD_CRITICAL_TEXT && padWarning(mkState({ p: 0, a: 0.89, d: 0 }, { p: 0, a: 0, d: 0 }, 1000), 1000) === PAD_CATHARSIS_TEXT && startPadRelease(mkState({ p: 0.5, a: 0.9, d: 0.4 }, { p: 0, a: 0, d: 0 }, 1000), 1000, "cli:cli").tier === "burst" && startPadRelease(mkState({ p: 0.5, a: 0.89, d: 0.4 }, { p: 0, a: 0, d: 0 }, 1000), 1000, "cli:cli").tier === "catharsis")
good("PAD：快层约 15 分钟回落到慢层", (() => {
  const s = decayPadState(mkState({ p: 0.8, a: 0, d: 0 }, { p: 0, a: 0, d: 0 }, 0), 15 * 60_000)
  return s.fast.p > 0 && s.fast.p < 0.32 && Math.abs(s.fast.p - s.slow.p) < 0.06 && s.slow.p > 0.18
})())
good("PAD：差值半衰期约 3.5 分钟（15min 贴齐的根源）", (() => {
  const start = mkState({ p: 0.8, a: 0, d: 0 }, { p: 0, a: 0, d: 0 }, 0)
  const d = decayPadState(start, PAD_FAST_HALF_LIFE_MS)
  return Math.abs((d.fast.p - d.slow.p) / 0.8 - 0.5) < 0.03
})())
good("PAD：慢层耦合后真实半衰期 2 小时，8 小时约剩 1/16", (() => {
  const start = mkState({ p: 1, a: 0, d: 0 }, { p: 1, a: 0, d: 0 }, 0)
  const h2 = decayPadState(start, PAD_SLOW_HALF_LIFE_MS)
  const h8 = decayPadState(start, 8 * 3600_000)
  return Math.abs(h2.slow.p - 0.5) < 0.03 && Math.abs(h8.slow.p - 1 / 16) < 0.02 && Math.abs(h8.fast.p - h8.slow.p) < 0.02
})())
good("PAD：慢层约 8 小时回落到基准附近", (() => {
  const s = decayPadState(mkState({ p: 0.8, a: 0, d: 0 }, { p: 0.3, a: 0, d: 0 }, 0), 8 * 3600_000)
  return s.fast.p < 0.15 && s.slow.p < 0.15 && Math.abs(s.fast.p - s.slow.p) < 0.02
})())
good("PAD：不应期——快层低于慢层时被张力缓缓拉回、慢层略降", (() => {
  const start = mkState({ p: 0.1, a: 0, d: 0 }, { p: 0.5, a: 0, d: 0 }, 0)
  const mid = decayPadState(start, 60_000)
  const aligned = decayPadState(start, 15 * 60_000)
  return mid.fast.p > start.fast.p && mid.slow.p < start.slow.p && Math.abs(aligned.fast.p - aligned.slow.p) < 0.06
})())
good("PAD：偏移只进快层，慢层保持不变", (() => {
  const start = mkState({ p: 0.2, a: 0.1, d: 0 }, { p: 0.3, a: 0.2, d: 0.1 }, 1000)
  const next = applyPadDelta(start, { p: 0.25, a: -0.25, d: 0.1 }, 1000)
  return next.fast.p === 0.45 && next.fast.a === -0.15 && next.fast.d === 0.1 && next.slow.p === 0.3 && next.slow.a === 0.2 && next.slow.d === 0.1
})())
good("PAD：释放完成只打快层，慢层原样", (() => {
  const start = mkState({ p: 0.8, a: 0.8, d: 0.5 }, { p: 0.3, a: 0.3, d: 0.2 }, 1000)
  const r0 = startPadRelease(start, 1000, "cli:cli")
  const r1 = notePadReleaseRound(r0.state, 1000, "cli:cli")
  const r2 = notePadReleaseRound(r1.state, 1000, "cli:cli")
  const r3 = notePadReleaseRound(r2.state, 1000, "cli:cli")
  return Math.abs(r3.state.fast.p - 0.32) < 1e-9 && Math.abs(r3.state.fast.a - 0.48) < 1e-9 && Math.abs(r3.state.fast.d - 0.2) < 1e-9 && Math.abs(r3.state.slow.p - 0.3) < 1e-9 && Math.abs(r3.state.slow.a - 0.3) < 1e-9 && Math.abs(r3.state.slow.d - 0.2) < 1e-9
})())
good("PAD：心情文档在释放中显示进度", (() => {
  const r = startPadRelease(mkState({ p: 0.5, a: 0.85, d: 0.4 }, { p: 0.2, a: 0.2, d: 0.1 }, 1000), 1000, "cli:cli")
  const doc = renderPadDoc(r.state, 1000)
  return doc.includes("情绪宣泄中（进行中 · 已完成 0/3 轮）")
})())
good("PAD：张力参数与常量", PAD_FAST_HALF_LIFE_MS === 3.5 * 60_000 && PAD_SLOW_HALF_LIFE_MS === 2 * 3600_000 && PAD_SLOW_COUPLING === 0.3)
good("PAD：v2 旧状态迁移为快层=旧 pad、慢层=30%", (() => {
  const s = normalizePadState({ version: 2, pad: { p: 0.5, a: 0.2, d: -0.1 }, updatedAt: new Date(0).toISOString(), lastReleaseAt: null, releaseCount: 0 }, 0)
  return s.version === 3 && s.fast.p === 0.5 && Math.abs(s.slow.p - 0.15) < 1e-9 && s.slow.a === 0.06
})())
good("PAD：负向不触发释放提示", padWarning(mkState({ p: -0.9, a: -0.5, d: -0.3 }), 1010) === "")
good("PAD：释放提示只看 A（P/D 再高也不提示，A 够高即使 P/D 很低也提示）", padWarning(mkState({ p: 0.9, a: 0.3, d: 0.9 }), 1010) === "" && padWarning(mkState({ p: -0.9, a: 0.6, d: -0.9 }), 1010) === PAD_WARN_TEXT)
good("PAD：单轮每轴最多偏移 ±0.25（加到快层）", (() => {
  const s = applyPadDelta(emptyPadState(1000), { p: 9, a: -9, d: 0.1 }, 1000)
  return s.fast.p === 0.25 && s.fast.a === -0.25 && s.fast.d === 0.1 && s.slow.p === 0
})())
good("PAD：轻微唤醒按 ALMA 固定锚点匹配", (() => {
  const got = padEmotion({ p: 0, a: 0.2, d: 0 })
  return got.label === "希望" && got.level === "轻微" && got.percent === 20 && emotionLabelText(got) === "希望（轻微 · 20%）"
})())
good("PAD：弱强度按 ALMA 固定锚点最近邻匹配", (() => {
  const cases = [
    [{ p: 0.2, a: 0, d: 0 }, "希望"],
    [{ p: 0.2, a: 0.2, d: 0.1 }, "爱"],
    [{ p: 0.2, a: -0.2, d: 0 }, "幸灾乐祸"],
    [{ p: -0.2, a: 0.2, d: 0 }, "反感"],
    [{ p: -0.2, a: -0.2, d: 0 }, "怨恨"],
    [{ p: -0.2, a: 0, d: 0 }, "反感"],
    [{ p: 0, a: 0.9, d: 0 }, "愤怒"],
  ]
  return cases.every(([pad, want]) => padEmotion(pad).label === want)
})())
good("PAD：同一方向不同强度落到不同情绪词（ALMA 绝对坐标）", (() => {
  const low = padEmotion({ p: 0.268, a: 0.152, d: 0.164 })
  const high = padEmotion({ p: 0.615, a: 0.369, d: 0.374 })
  return low.label === "爱" && high.label === "满足" && low.label !== high.label
})())
good("PAD：情绪词表严格采用 ALMA 24 个 OCC 情绪与坐标", (() => {
  const labels = PAD_EMOTION_LABELS.map((x) => x.label)
  const selfOk = PAD_EMOTION_LABELS.every((e) => {
    const first = PAD_EMOTION_LABELS.find((o) => o.p === e.p && o.a === e.a && o.d === e.d)
    return padEmotion(e).label === first.label
  })
  const dupPairs = (() => {
    const seen = new Map(); let dup = 0
    for (const e of PAD_EMOTION_LABELS) {
      const k = `${e.p},${e.a},${e.d}`
      if (seen.has(k)) dup++; else seen.set(k, e.label)
    }
    return dup
  })()
  const by = Object.fromEntries(PAD_EMOTION_LABELS.map((e) => [e.label, e]))
  const expect = [
    ["钦佩", "Admiration", 0.5, 0.3, -0.2], ["愤怒", "Anger", -0.51, 0.59, 0.25], ["反感", "Disliking", -0.4, 0.2, 0.1], ["失望", "Disappointment", -0.3, 0.1, -0.4],
    ["苦恼", "Distress", -0.4, -0.2, -0.5], ["恐惧", "Fear", -0.64, 0.6, -0.43], ["担忧成真", "FearsConfirmed", -0.5, -0.3, -0.7], ["幸灾乐祸", "Gloating", 0.3, -0.3, -0.1],
    ["满足", "Gratification", 0.6, 0.5, 0.4], ["感激", "Gratitude", 0.4, 0.2, -0.3], ["欣慰", "HappyFor", 0.4, 0.2, 0.2], ["憎恨", "Hate", -0.6, 0.6, 0.3],
    ["希望", "Hope", 0.2, 0.2, -0.1], ["开心", "Joy", 0.4, 0.2, 0.1], ["喜欢", "Liking", 0.4, 0.16, -0.24], ["爱", "Love", 0.3, 0.1, 0.2],
    ["怜悯", "Pity", -0.4, -0.2, -0.5], ["自豪", "Pride", 0.4, 0.3, 0.3], ["宽慰", "Relief", 0.2, -0.3, 0.4], ["懊悔", "Remorse", -0.3, 0.1, -0.6],
    ["责备", "Reproach", -0.3, -0.1, 0.4], ["怨恨", "Resentment", -0.2, -0.3, -0.2], ["满意", "Satisfaction", 0.3, -0.2, 0.4], ["羞愧", "Shame", -0.3, 0.1, -0.6],
  ]
  const spot = expect.every(([l, en, p, a, d]) => by[l]?.en === en && by[l]?.p === p && by[l]?.a === a && by[l]?.d === d)
  const need = ["钦佩", "愤怒", "反感", "失望", "苦恼", "恐惧", "担忧成真", "幸灾乐祸", "满足", "感激", "欣慰", "憎恨", "希望", "开心", "喜欢", "爱", "怜悯", "自豪", "宽慰", "懊悔", "责备", "怨恨", "满意", "羞愧"]
  return labels.length === 24 && new Set(labels).size === 24 && need.every((x) => labels.includes(x)) && selfOk && dupPairs === 2 && spot
})())
good("PAD：ALMA 细分情绪最近邻样例（含偏离中心点）", (() => {
  const cases = [
    [{ p: 0.60, a: 0.50, d: 0.40 }, "满足"],
    [{ p: 0.40, a: 0.20, d: 0.10 }, "开心"],
    [{ p: -0.64, a: 0.60, d: -0.43 }, "恐惧"],
    [{ p: -0.51, a: 0.59, d: 0.25 }, "愤怒"],
    [{ p: 0.20, a: -0.30, d: 0.40 }, "宽慰"],
    [{ p: -0.30, a: 0.10, d: -0.60 }, "懊悔"],
    [{ p: 0.30, a: -0.20, d: 0.40 }, "满意"],
    [{ p: -0.50, a: -0.30, d: -0.70 }, "担忧成真"],
    [{ p: 0.62, a: 0.48, d: 0.38 }, "满足"],
    [{ p: -0.66, a: 0.62, d: -0.45 }, "恐惧"],
    [{ p: -0.28, a: 0.12, d: -0.58 }, "懊悔"],
    [{ p: 0.33, a: -0.18, d: 0.38 }, "满意"],
  ]
  return cases.every(([pad, want]) => padEmotion(pad).label === want)
})())
good("PAD：非有限数/越界输入安全钳制", (() => {
  const inf = padEmotion({ p: Infinity, a: 0, d: 0 })
  const nan = padEmotion({ p: NaN, a: "x", d: undefined })
  const big = padEmotion({ p: 5, a: 5, d: 5 })
  return inf.label === "平静" && inf.percent === 0 && nan.label === "平静" && big.percent === 100 && big.level === "强烈" && Number.isFinite(big.intensity)
})())
good("PAD：冷却期内不重复报爆发/要求尽快释放（改报冷却提示）", padWarning(mkState({ p: 0.9, a: 0.9, d: 0.2 }, { p: 0, a: 0, d: 0 }, 2000, { lastReleaseAt: new Date(2000).toISOString() }), 3000) === PAD_COOLDOWN_TEXT && padWarning(mkState({ p: 0.9, a: 0.65, d: 0.2 }, { p: 0, a: 0, d: 0 }, 2000, { lastReleaseAt: new Date(2000).toISOString() }), 3000) === PAD_WARN_TEXT)
good("PAD：展示文档含当前/背景且保留最近更新时间", (() => {
  const doc1 = renderPadDoc(st, 1040)
  const doc2 = renderPadDoc(st, 999_999)
  const t1 = (doc1.match(/最近更新：.*/) || [""])[0]
  const t2 = (doc2.match(/最近更新：.*/) || [""])[0]
  return doc1.includes("当前情绪") && doc1.includes("PAD") && doc1.includes("背景：") && t1 === t2 && t1 !== "最近更新：无"
})())
good("PAD 轨迹：两层衰减、事件跳变、释放标记与时间窗", (() => {
  const now = 10_000_000
  const h = 3600_000
  const ev = [
    { t: new Date(now - 2 * h).toISOString(), fast: { p: 0.2, a: 0.1, d: 0 }, slow: { p: 0.05, a: 0.02, d: 0 } },
    { t: new Date(now - h).toISOString(), fast: { p: 0.8, a: 0.6, d: 0.2 }, slow: { p: 0.2, a: 0.15, d: 0.05 } },
    { t: new Date(now - 30 * 60_000).toISOString(), fast: { p: 0.4, a: 0.3, d: 0.1 }, slow: { p: 0.3, a: 0.2, d: 0.08 }, kind: "release" },
  ]
  const s = buildPadSeries(ev, { hours: 24, now })
  const evPts = s.points.filter((x) => x.ev)
  const rel = s.points.find((x) => x.kind === "release")
  const first = s.points[0]
  const last = s.points[s.points.length - 1]
  return s.from === now - 24 * h && s.to === now && evPts.length === 3 && !!rel && rel.label && first.p === 0 && typeof first.sp === "number" && last.t === new Date(now).toISOString() && last.sp > 0 && Math.abs(last.p - last.sp) < 0.05
})())
good("PAD 轨迹：释放冻结期快层保持水平平台，超时后自然衰减", (() => {
  const now = 10_000_000
  const t0 = now - 30 * 60_000
  const ev = [
    { t: new Date(now - 60 * 60_000).toISOString(), fast: { p: 0.6, a: 0.55, d: 0.3 }, slow: { p: 0.2, a: 0.15, d: 0.1 } },
    { t: new Date(t0).toISOString(), fast: { p: 0.6, a: 0.85, d: 0.3 }, slow: { p: 0.25, a: 0.18, d: 0.11 }, kind: "release-hold", holdUntil: new Date(t0 + PAD_RELEASE_TIMEOUT_MS).toISOString() },
  ]
  const s = buildPadSeries(ev, { hours: 24, now })
  const inHold = s.points.filter((x) => { const t = Date.parse(x.t); return t > t0 + 60_000 && t < t0 + 9 * 60_000 })
  const held = inHold.length > 0 && inHold.every((x) => Math.abs(x.a - 0.85) < 1e-6)
  const after = s.points.filter((x) => Date.parse(x.t) > t0 + 11 * 60_000)
  const decayed = after.some((x) => x.a < 0.84 && x.a > 0.72)
  return held && decayed
})())
good("PAD 轨迹：时间窗过滤旧事件并从窗口前两层状态起步", (() => {
  const now = 10_000_000
  const h = 3600_000
  const s = buildPadSeries([{ t: new Date(now - 2 * h).toISOString(), fast: { p: 0.8, a: 0, d: 0 }, slow: { p: 0, a: 0, d: 0 } }], { hours: 1, now })
  const first = s.points[0]
  const last = s.points[s.points.length - 1]
  return first.p > first.sp && first.p < 0.8 && first.sp > 0 && last.t === new Date(now).toISOString() && Math.abs(last.p - last.sp) < 0.05 && !s.points.some((x) => x.ev)
})())
good("PAD 轨迹：空事件/未来事件/时间戳去重/边界事件", (() => {
  const now = 10_000_000, h = 3600_000
  const empty = buildPadSeries([], { hours: 6, now })
  const future = buildPadSeries([{ t: new Date(now + h).toISOString(), fast: { p: 0.9, a: 0.9, d: 0.9 }, slow: { p: 0.9, a: 0.9, d: 0.9 } }], { hours: 6, now })
  const s = buildPadSeries([
    { t: new Date(now - h).toISOString(), fast: { p: 0.4, a: 0.2, d: 0.1 }, slow: { p: 0.1, a: 0.05, d: 0 } },
    { t: new Date(now - h).toISOString(), fast: { p: 0.5, a: 0.3, d: 0.2 }, slow: { p: 0.2, a: 0.1, d: 0.05 } },
    { t: new Date(now).toISOString(), fast: { p: 0.3, a: 0.1, d: 0.05 }, slow: { p: 0.25, a: 0.09, d: 0.04 } },
  ], { hours: 1, now })
  const atFrom = s.points.find((x) => x.ev && x.t === new Date(now - h).toISOString())
  const atNow = s.points.filter((x) => x.ev && x.t === new Date(now).toISOString())
  return empty.points.every((x) => x.p === 0 && x.a === 0 && x.d === 0 && x.sp === 0) && empty.points.length >= 2 &&
    future.points.every((x) => x.p === 0 && x.sp === 0) && future.points.length >= 2 &&
    atFrom && atFrom.p === 0.5 && atFrom.sp === 0.2 && atNow.length === 1 && atNow[0].p === 0.3 && atNow[0].sp === 0.25
})())
good("PAD 轨迹：快层约 15 分钟贴到慢层，采样足够细", (() => {
  const now = 10_000_000, h = 3600_000
  const t0 = now - 5 * h
  const s = buildPadSeries([{ t: new Date(t0).toISOString(), fast: { p: 0.8, a: 0, d: 0 }, slow: { p: 0, a: 0, d: 0 } }], { hours: 6, now })
  const target = t0 + 15 * 60_000
  const hit = s.points.filter((x) => !x.ev).reduce((a, b) => (Math.abs(Date.parse(b.t) - target) < Math.abs(Date.parse(a.t) - target) ? b : a))
  return Math.abs(Date.parse(hit.t) - target) <= 2 * 60_000 && Math.abs(hit.p - hit.sp) < 0.06 && s.points.filter((x) => !x.ev).length >= 20
})())
good("PAD 轨迹：旧 {t,pad} 历史兼容（slow=0.3*fast）", (() => {
  const now = 3_600_000
  const s = buildPadSeries([{ t: new Date(0).toISOString(), pad: { p: 0.5, a: 0.2, d: 0 } }], { hours: 1, now })
  const ev = s.points.find((x) => x.ev)
  return !!ev && ev.p === 0.5 && ev.sp === 0.15 && ev.sa === 0.06 && ev.sd === 0
})())
good("PAD 轨迹：hours=168 长窗口采样仍然够密", (() => {
  const now = 168 * 3600_000
  const s = buildPadSeries([{ t: new Date(0).toISOString(), fast: { p: 0.8, a: 0, d: 0 }, slow: { p: 0, a: 0, d: 0 } }], { hours: 168, now })
  return s.points.length >= 90 && s.points[s.points.length - 1].p < 0.01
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
good("情绪：message_end 只解析结构化 <inner> 里的 pad 并写状态", EXT.includes("parseStructuredReply(messageText(message)).pad") && EXT.includes("handlePadTurn(pad, turnAfterglow)") && EXT.includes("const final = stop !== \"toolUse\" && stop !== \"error\" && stop !== \"aborted\""))
good("情绪：结构化提示要求多气泡写在同一个 <reply> 内用换行分隔", EXT.includes("多条气泡写在同一个 <reply>…</reply> 里") && EXT.includes("每条最终文本只写一个 <reply> 块") && EXT.includes("不要重复写多个 <reply>"))
good("情绪：CLI/home 只注入 PAD 上报块，不带聊天结构化", (() => {
  const pin = EXT.indexOf("function padOnlyPromptBlock(")
  const pj = EXT.indexOf("\n}", pin)
  const padBlock = pin >= 0 && pj > pin ? EXT.slice(pin, pj) : ""
  const hasStructured = EXT.includes("if (structuredChatEnabled() && !prompt.includes(STRUCTURED_MARK)) prompt = `${prompt}\\n\\n${structuredPromptBlock()}`")
  const hasPad = EXT.includes("else if (padOnlyEnabled() && !prompt.includes(PAD_ONLY_MARK)) prompt = `${prompt}\\n\\n${padOnlyPromptBlock()}`")
  return hasStructured && hasPad && !EXT.includes("if (!cloudActive) {") && !padBlock.includes("<inner>") && !padBlock.includes("<reply>") && padBlock.includes("<pad") && EXT.includes('ROLE === "cli" || ROLE === "home"')
})())
good("情绪：CLI/home 输出剥离尾部 pad、解析 pad 并替换最终消息（含 toolUse 只剥不记）", EXT.includes("stripMessageTailPad(message)") && EXT.includes("if (final) handlePadTurn(stripped.pad, turnAfterglow)") && EXT.includes("if (replacement) return { message: replacement }") && EXT.includes("function assistantVisibleText(") && EXT.includes("function stripMessageTailPad("))
good("情绪：云端/在线同样注入状态情绪、结构化提示、记忆块并记录 PAD；skill_run 不受云端/抽屉限制", EXT.includes('stateText(CHANNEL !== "group" && ROLE !== "api")') && EXT.includes('if (structuredChatEnabled() && !prompt.includes(STRUCTURED_MARK))') && EXT.includes('handlePadTurn(pad, turnAfterglow)') && EXT.includes('if (final) handlePadTurn(stripped.pad, turnAfterglow)') && !EXT.includes('if (!cloudActive) {') && !EXT.includes('if (final && !cloudActive)') && EXT.includes('wantMemory = !haveBootstrap && CHANNEL !== "group"') && !EXT.includes("cloudPrivateBlocked") && !EXT.includes("云端模式不跑技能脚本") && !EXT.includes('if (o.local && modelIdOf(lastCtx) !== o.local)') && !EXT.includes("function cloudActiveFor") && !EXT.includes("wakeContextAllowed") && EXT.includes('content: "【机密内容，请回家后再看】"'))
good("情绪：启动同步无状态也生成空展示文档", (() => {
  const i = EXT.indexOf("function syncEmotionDoc(")
  const j = EXT.indexOf("\n}", i)
  const fn = i >= 0 && j > i ? EXT.slice(i, j) : ""
  return !fn.includes("if (!existsSync(EMOTION_STATE_FILE)) return") && fn.includes("renderPadDoc(loaded.state)")
})())
good("情绪：归档与时间线按通道剥离 reply/pad", EXT.includes('if (role === "assistant") text = assistantVisibleText(text).trim()') && EXT.includes('if (role === "assistant") raw = assistantVisibleText(raw)'))
good("情绪：QQ 桥接只对 QQ 私聊剥离 reply，空结构化回复兜底", QQBRIDGE.includes("this.channel === \"qq\" ? visibleReply(rawText) : rawText") && QQBRIDGE.includes("emptyStructured") && QQBRIDGE.includes("collected.push(\"……\")"))
good("情绪：释放走开始→冻结→三轮/超时状态机", EXT.includes("startPadRelease(decayed, now, releaseScope())") && EXT.includes("notePadReleaseRound(raw, now, releaseScope())") && EXT.includes("settlePendingRelease()") && EXT.includes("release-failed") && EXT.includes("release-hold") && EXT.includes('res.reason === "cooldown"') && EXT.includes("刚释放过，还在冷却中") && EXT.includes("还没到宣泄点"))
good("情绪：每日回顾提示改成 PAD 语义", !EXT.includes("心情用 mood 工具维护（到期自动失效") && EXT.includes("情绪由 PAD 状态后台维护"))
good("情绪：lwboard 用 PAD 状态生成概览情绪（快层当前 + 慢层标签）", LWBOARD.includes('join(WORLD, "identity", "情绪.json")') && LWBOARD.includes("padWarning(st, now)") && LWBOARD.includes("emotionLabelText") && LWBOARD.includes("slowLabel") && LWBOARD.includes("st.fast"))
good("情绪：PAD 历史落盘两层、释放标记与冻结 holdUntil", EXT.includes('const EMOTION_HISTORY_FILE = join(IDENTITY_DIR, "情绪-历史.jsonl")') && EXT.includes("appendEmotionHistory(state, kind)") && EXT.includes("fast: state.fast, slow: state.slow") && EXT.includes('persistEmotionState(res.state, "release")') && EXT.includes('persistEmotionState(res.state, "release-hold")') && EXT.includes("entry.holdUntil") && EXT.includes("PAD_RELEASE_TIMEOUT_MS"))
good("情绪：PAD 上报指令三轴独立、含负向锚点且强调负值不代表不好", (() => {
  const fn = EXT.slice(EXT.indexOf("function padReportRules()"), EXT.indexOf("function structuredPromptBlock()"))
  const st = EXT.slice(EXT.indexOf("function structuredPromptBlock()"), EXT.indexOf("function padOnlyPromptBlock()"))
  const po = EXT.slice(EXT.indexOf("function padOnlyPromptBlock()"), EXT.indexOf("function moodTool("))
  return fn.includes("每条最终回复都必须带完整的 <pad ...>...</pad>") && fn.includes("不要写成 [pad]") && fn.includes("三轴各自独立判断") && fn.includes("±0.05 小幅、±0.15 中幅、±0.25 强") && fn.includes("多数回合不超过 0.1") && fn.includes("负值只表示方向") && fn.includes("不代表不好") && fn.includes("被否定/冷落/无聊/被冒犯 → −") && fn.includes("兴奋/紧张/被戳中/来劲 → +") && fn.includes("被牵着走/被命令/顺从/没把握 → −") && fn.includes("用户吩咐做琐事 → p=0.00 a=-0.05 d=-0.08") && fn.includes("p=0.03 a=-0.10 d=0.00") && !fn.includes("以 <pad ...>...</pad> 结尾") && st.includes("...padReportRules()") && po.includes("...padReportRules()") && st.includes("<pad> 只能放在 <inner> 里一次") && po.includes("最后检查一遍")
})())
good("情绪：释放提示/工具文档按 A 解锁、情绪宣泄/情绪爆发中与三轮冻结超时", EXT.includes("情感宣泄已解禁") && EXT.includes("情感爆发已解禁") && EXT.includes("也可不调用") && EXT.includes("情绪宣泄中") && EXT.includes("情绪爆发中") && EXT.includes("10 分钟没有新回复") && EXT.includes("P×0.4 / A×0.6 / D×0.4") && EXT.includes("A 与 D 直接降到 -0.3") && EXT.includes("还没到宣泄点") && EXT.includes("冻结在调用时的极限值") && EXT.includes("连续 3 轮") && !EXT.includes("要求尽快释放") && !EXT.includes("要求立刻释放"))
good("情绪：张力模型只把偏移加到快层、冻结期间忽略偏移并推进轮次", EXT.includes("applyPadDelta(raw, delta, now)") && EXT.includes("handlePadTurn(stripped.pad, turnAfterglow)") && EXT.includes("if (afterglow) return true") && EXT.includes("notePadReleaseRound(raw, now, releaseScope())") && EXT.includes("pendingReleaseLabel") && EXT.includes("正在${pl}：") && !EXT.includes("正在${pl}中") && !EXT.includes("正在${pendingReleaseLabel(res.pending)}中"))
good("情绪：lwboard 暴露 /api/emotion 轨迹接口与 ALMA 24 个情绪坐标", LWBOARD.includes('url.pathname === "/api/emotion"') && LWBOARD.includes("buildPadSeries(events") && LWBOARD.includes('join(WORLD, "identity", "情绪-历史.jsonl")') && LWBOARD.includes("points: series.points") && LWBOARD.includes("PAD_EMOTION_LABELS") && LWBOARD.includes("labels: PAD_EMOTION_LABELS"))
good("看板：此刻模块用 PAD 三维图替换短期印象", BOARD.includes('id="pad-chart"') && BOARD.includes('id="pad-range"') && BOARD.includes("padProject") && BOARD.includes("/api/emotion?hours=") && BOARD.includes("renderEmotionSnapshot") && !BOARD.includes('id="now-imps"') && !BOARD.includes("loadNowImps"))
good("看板：此刻展示背景慢层（文案/状态条刻度/三维虚线）", BOARD.includes('id="now-mood-bg"') && BOARD.includes('id="pad-p-slow"') && BOARD.includes("背景慢层") && BOARD.includes("slowPts") && BOARD.includes("慢层 P/A/D"))
good("看板：三维图有请求乱序/悬停刷新保护与不可见暂停", BOARD.includes("padReqSeq") && BOARD.includes("if (seq !== padReqSeq || reqHours !== PAD_VIEW.hours) return") && BOARD.includes("setPadHover(null)") && BOARD.includes("x.pt === padHover.pt") && BOARD.includes("IntersectionObserver"))
good("看板：三维图拖动方向与精细绘制（渐变球面/无方框/投影/流光/连续虚线）", BOARD.includes("padYaw = padDrag.yaw - dx * 0.008") && !BOARD.includes("padYaw = padDrag.yaw + dx") && BOARD.includes("Array.isArray(c1) ? c1 : padRgb(c1)") && BOARD.includes("padRgbCss") && BOARD.includes("padDashRuns") && BOARD.includes("drawDashTrail") && BOARD.includes("sphereGuides") && BOARD.includes("padGlowDot") && BOARD.includes("createLinearGradient") && BOARD.includes("Math.min(3, window.devicePixelRatio || 1)") && !BOARD.includes("face([{"))
good("看板：三维图支持放大查看/重置视角/快慢层开关", BOARD.includes('id="pad-expand"') && BOARD.includes('id="pad-reset"') && BOARD.includes('id="pad-layers"') && BOARD.includes('data-layer="fast"') && BOARD.includes('data-layer="slow"') && BOARD.includes("PAD_LAYERS") && BOARD.includes("padSetExpanded") && BOARD.includes("padSyncLayerButtons") && BOARD.includes(".now-chart.expanded{"))
good("看板：三维图复审修复（自适应包围盒/A 阈值刻度/图层tooltip/全屏关闭联动/键盘读数）", BOARD.includes("const anchors = []") && BOARD.includes("const aThresholds = [") && BOARD.includes("0.8 宣泄") && BOARD.includes("0.9 爆发") && BOARD.includes("A 释放阈值") && !BOARD.includes("tTh") && BOARD.includes("layerName = isSlow") && BOARD.includes('setAttribute("role", "dialog")') && BOARD.includes('setAttribute("aria-modal", "true")') && BOARD.includes("if (padExpanded) padSetExpanded(false)") && BOARD.includes("timeFracAt") && BOARD.includes('tabindex="0"') && BOARD.includes('addEventListener("keydown"') && BOARD.includes('aria-pressed="false"'))
good("看板：三维图无边框渐变融合/细虚线轨迹/聚焦快慢层/情绪场图层", (() => {
  const i = BOARD.indexOf(".now-chart{")
  const j = i >= 0 ? BOARD.indexOf("}", i) : -1
  const rule = i >= 0 && j > i ? BOARD.slice(i, j) : ""
  return rule.includes("border:0") && rule.includes("radial-gradient(ellipse 62% 68%") && !rule.includes("border-box") &&
    BOARD.includes('id="pad-focus"') && BOARD.includes('id="pad-focus-fast"') && BOARD.includes("padSetFocus") && BOARD.includes("padFocusLayer") && BOARD.includes("padFocusMix") && BOARD.includes("padFocusTarget") && BOARD.includes("padSyncFocusButtons") && BOARD.includes("fitScale * 1.9") && BOARD.includes("聚焦 · 慢层") && BOARD.includes("聚焦 · 快层") && BOARD.includes('sync("pad-focus-fast", "fast", "快层")') && BOARD.includes('sync("pad-focus", "slow", "慢层")') && BOARD.includes('padFocusLayer === "fast" ? "" : "fast"') && BOARD.includes('padFocusLayer === "slow" ? "" : "slow"') && BOARD.includes('btn.textContent = on ? "◎ 取消聚焦" : `◎ 聚焦${name}`') && BOARD.includes("btn.disabled = !hasPts") && BOARD.includes("padFocusLayer === key") && BOARD.includes('padSetFocus("")') &&
    BOARD.includes('? { p: (Number(lastRaw.p) || 0) / R, a: (Number(lastRaw.a) || 0) / R, d: (Number(lastRaw.d) || 0) / R, layer: "fast" }') && BOARD.includes(': { p: (Number(lastRaw.sp) || 0) / R, a: (Number(lastRaw.sa) || 0) / R, d: (Number(lastRaw.sd) || 0) / R, layer: "slow" }') && BOARD.includes("const fcol = isFastFocus ? p.accent : p.brass") && BOARD.includes("padFocusFrom") && BOARD.includes("padFocusBlend") && BOARD.includes('.pad-focus-btn[data-layer="fast"][aria-pressed="true"]') && BOARD.includes('.pad-focus-btn[data-layer="slow"][aria-pressed="true"]') && BOARD.includes('.pad-focus-btn[data-layer="fast"]:focus-visible') && BOARD.includes('.pad-focus-btn[data-layer="slow"]:focus-visible') && !BOARD.includes("padFocus = ") && !BOARD.includes("padSyncFocusButton()") &&
    BOARD.includes('data-layer="field"') && BOARD.includes("PAD_LAYERS.field") && BOARD.includes("lw-pad-field") && BOARD.includes("showField") && BOARD.includes('data-layer="threshold"') && BOARD.includes("PAD_LAYERS.threshold") && BOARD.includes("lw-pad-threshold") && BOARD.includes("showThreshold") && BOARD.includes("情绪场") && BOARD.includes("shells") && BOARD.includes("if (showSlow) {") && BOARD.includes("PAD_VIEW.labels") && BOARD.includes("curF.label") && BOARD.includes("Math.max(0.06, Math.min(0.2, nn * 0.5))") && BOARD.includes("const anchor =") &&
    BOARD.includes("padDashRuns") && BOARD.includes("const BUCKETS = 14") && BOARD.includes("dash: 3.4") && BOARD.includes("dash: 4.2") && BOARD.includes("pad-legend-field")
})())

good("情绪：情绪场半径按最近邻情绪中心的一半（满足→自豪 ≈0.30 / 0.15）", (() => {
  const anchor = PAD_EMOTION_LABELS.find((e) => e.label === "满足")
  if (!anchor) return false
  let nn = Infinity, nl = ""
  for (const e of PAD_EMOTION_LABELS) {
    if (e === anchor) continue
    const d = Math.hypot(e.p - anchor.p, e.a - anchor.a, e.d - anchor.d)
    if (d < nn) { nn = d; nl = e.label }
  }
  return nl === "自豪" && Math.abs(nn - 0.30) < 0.002 && Math.abs(nn / 2 - 0.15) < 0.001
})())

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
  good("概览情绪：慢层过低时慢层标签为空（与状态行口径一致）", calm.emotion?.state?.slowLabel === "" && typeof calm.emotion?.state?.slow?.p === "number", JSON.stringify(calm.emotion?.state && { slowLabel: calm.emotion.state.slowLabel }))

  const now = Date.now()
  const emoFile = join(identity, "情绪.json")
  writeFileSync(emoFile, JSON.stringify({ version: 2, pad: { p: 0.5, a: 0.62, d: 0.1 }, updatedAt: new Date().toISOString(), lastReleaseAt: null, releaseCount: 0 }, null, 2))
  const warn60 = await get("/api/overview")
  good("概览情绪：A≥0.6 显示涌动提醒", String(warn60.mood).includes(PAD_WARN_TEXT), JSON.stringify(warn60.mood))

  writeFileSync(emoFile, JSON.stringify({ version: 2, pad: { p: 0.5, a: 0.82, d: 0.1 }, updatedAt: new Date().toISOString(), lastReleaseAt: null, releaseCount: 0 }, null, 2))
  const warn80 = await get("/api/overview")
  good("概览情绪：A≥0.8 显示情感宣泄提示", String(warn80.mood).includes("满足") && String(warn80.mood).includes(PAD_CATHARSIS_TEXT), JSON.stringify(warn80.mood))

  writeFileSync(emoFile, JSON.stringify({ version: 2, pad: { p: 0.7, a: 0.92, d: 0.2 }, updatedAt: new Date().toISOString(), lastReleaseAt: null, releaseCount: 0 }, null, 2))
  const crit = await get("/api/overview")
  good("概览情绪：A≥0.9 显示情感爆发提示", String(crit.mood).includes(PAD_CRITICAL_TEXT), JSON.stringify(crit.mood))
  good("概览情绪：结构化快照含快慢两层/阈值/提示", crit.emotion?.state?.label === "满足" && crit.emotion.state.percent >= 90 && crit.emotion.state.warning === PAD_CRITICAL_TEXT && typeof crit.emotion.state.pad?.p === "number" && typeof crit.emotion.state.slow?.p === "number" && typeof crit.emotion.state.slowLabel === "string", JSON.stringify(crit.emotion).slice(0, 260))

  const pnow = new Date().toISOString()
  writeFileSync(emoFile, JSON.stringify({ version: 3, fast: { p: 0.7, a: 0.92, d: 0.3 }, slow: { p: 0.2, a: 0.2, d: 0.1 }, updatedAt: pnow, lastReleaseAt: null, releaseCount: 0, pendingRelease: { tier: "burst", calledAt: pnow, lastAt: pnow, rounds: 1 } }, null, 2))
  const pend = await get("/api/overview")
  good("概览情绪：释放冻结中显示情绪爆发中/宣泄中，不弹阈值提示", pend.emotion?.state?.label === "情绪爆发中" && pend.emotion?.state?.pending?.tier === "burst" && pend.emotion?.state?.pending?.rounds === 1 && pend.emotion?.state?.warning === "" && String(pend.mood).includes("情绪爆发中"), JSON.stringify(pend.emotion?.state).slice(0, 260))

  const historyFile = join(identity, "情绪-历史.jsonl")
  writeFileSync(historyFile, [
    JSON.stringify({ t: new Date(now - 2 * 3600_000).toISOString(), fast: { p: 0.3, a: 0.1, d: 0 }, slow: { p: 0.1, a: 0.03, d: 0 } }),
    JSON.stringify({ t: new Date(now - 3600_000).toISOString(), fast: { p: 0.7, a: 0.6, d: 0.2 }, slow: { p: 0.25, a: 0.2, d: 0.07 } }),
    JSON.stringify({ t: new Date(now - 30 * 60_000).toISOString(), fast: { p: 0.3, a: 0.2, d: 0.1 }, slow: { p: 0.25, a: 0.18, d: 0.08 }, kind: "release" }),
  ].join("\n") + "\n")
  const emo = await get("/api/emotion?hours=24")
  const emo1 = await get("/api/emotion?hours=1")
  good("情绪接口：读取历史透传 holdUntil 以还原冻结平台", LWBOARD.includes("holdUntil") && LWBOARD.includes("Number.isFinite(holdRaw)") && LWBOARD.includes("PAD_RELEASE_TIMEOUT_MS") && LWBOARD.includes('pr ? "release-hold" : ""'))
good("情绪接口：返回当前状态 + 两层三维轨迹点", emo.ok === true && emo.hasData === true && emo.points?.length > 5 && emo.points.some((x) => x.ev) && emo.points.some((x) => x.kind === "release") && emo.points.every((x) => typeof x.label === "string" && typeof x.sLabel === "string" && typeof x.p === "number" && typeof x.sp === "number") && emo.range?.hours === 24 && emo.fastHalfLifeMinutes === 3.5 && emo.slowHalfLifeMinutes === 120 && Array.isArray(emo.labels) && emo.labels.length === 24 && emo.labels.some((x) => x.label === "满足" && x.p === 0.6 && typeof x.a === "number" && typeof x.d === "number"), JSON.stringify(emo).slice(0, 260))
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
  good("情绪接口：无状态无历史时降级为无数据", noData.ok === true && noData.hasData === false && noData.points.length > 0 && noData.points.every((x) => x.p === 0 && x.a === 0 && x.d === 0 && x.sp === 0 && x.sa === 0 && x.sd === 0), JSON.stringify({ has: noData.hasData }))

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
