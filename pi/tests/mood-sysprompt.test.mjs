// 情绪层回归：PAD 状态 / inner 旁路 / 情绪释放工具 / 系统提示词 / 看板情绪
// 跑法：node pi/tests/mood-sysprompt.test.mjs
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { applyPadDelta, buildPadSeries, decayPadState, emotionLabelText, emptyPadState, normalizePadState, notePadReleaseRound, padEmotion, padWarning, pendingReleaseLabel, PAD_CATHARSIS_TEXT, PAD_COOLDOWN_TEXT, PAD_CRITICAL_TEXT, PAD_EMOTION_LABELS, PAD_FAST_HALF_LIFE_MS, PAD_RELEASE_KEEP, PAD_RELEASE_ROUNDS, PAD_RELEASE_TIMEOUT_MS, PAD_SLOW_COUPLING, PAD_SLOW_HALF_LIFE_MS, PAD_WARN_TEXT, renderPadDoc, startPadRelease } from "../bin/pad-state.mjs"
import { parseInnerOutput, pickWindow, formatInnerInput, INNER_SYSTEM_PROMPT, INNER_HINT_TEXT } from "../bin/inner-core.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const EXT = readFileSync(join(HERE, "..", "ext", "life-world.ts"), "utf8")
const LWBOARD = readFileSync(join(HERE, "..", "bin", "lwboard.mjs"), "utf8")
const QQBRIDGE = readFileSync(join(HERE, "..", "bin", "qq-bridge.mjs"), "utf8")
const BOARD = readFileSync(join(HERE, "..", "bin", "board.html"), "utf8")
const INNER = readFileSync(join(HERE, "..", "bin", "inner.mjs"), "utf8")
const INNERCORE = readFileSync(join(HERE, "..", "bin", "inner-core.mjs"), "utf8")
const PADSTORE = readFileSync(join(HERE, "..", "bin", "pad-store.mjs"), "utf8")
const LWCTL = readFileSync(join(HERE, "..", "bin", "lwctl.mjs"), "utf8")
const INSTALL = readFileSync(join(HERE, "..", "install.sh"), "utf8")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failed = 0
const good = (name, cond, detail = "") => {
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : " → " + detail}`)
  if (!cond) failed++
}

// —— inner 旁路判定（行式解析 / 同窗口三条 / 提示词） ——
const parsedInner = parseInnerOutput("p=0.06\na=0.03\nd=-0.04\nreason=被夸了，有点开心\nattune=yes\n")
good("inner 解析：行式五字段", !!parsedInner && parsedInner.pad.p === 0.06 && parsedInner.pad.a === 0.03 && parsedInner.pad.d === -0.04 && parsedInner.reason === "被夸了，有点开心" && parsedInner.attune === "yes")
good("inner 解析：attune=no / 代码围栏 / 中英文冒号容错", (() => {
  const r = parseInnerOutput("```\nP: -0.1\nA：0.2\nD: -0.05\nreason: 有点委屈\nattune: NO\n```\n")
  return !!r && r.pad.p === -0.1 && r.pad.a === 0.2 && r.pad.d === -0.05 && r.reason === "有点委屈" && r.attune === "no"
})())
good("inner 解析：数值夹到 -1~1；缺轴 pad=null 但 attune 仍可取；完全无效返回 null", (() => {
  const a = parseInnerOutput("p=9\na=-9\nd=0.1\nattune=yes")
  const b = parseInnerOutput("p=0.1\na=0.2\nattune=yes")
  const c = parseInnerOutput("我看不懂这句话")
  return a.pad.p === 1 && a.pad.a === -1 && a.pad.d === 0.1 && b.pad === null && b.attune === "yes" && c === null
})())
good("inner 解析：负号 U+2212 / 多余文字行忽略", (() => {
  const r = parseInnerOutput("好的，结果如下：\np=−0.08\na=0.12\nd=0.00\nreason=被反驳了\nattune=yes")
  return !!r && r.pad.p === -0.08 && r.pad.a === 0.12 && r.pad.d === 0 && r.attune === "yes"
})())
good("inner 解析：容忍列表/编号/加粗/同行逗号分隔格式", (() => {
  const a = parseInnerOutput("- p=0.10\n- a=-0.05\n- d=0.02\n- reason=还行\n- attune=no")
  const b = parseInnerOutput("**p=0.10**\n**a=0.05**\n**d=0.00**\n**attune=yes**")
  const c = parseInnerOutput("p=0.10, a=0.05, d=-0.02, attune=no")
  const d = parseInnerOutput("1. p: 0.10\n2. a: 0.05\n3. d: 0.00\n4. attune: yes")
  return !!a && a.pad.p === 0.1 && a.pad.a === -0.05 && a.pad.d === 0.02 && a.attune === "no" && a.reason === "还行" &&
    !!b && b.pad.p === 0.1 && b.pad.a === 0.05 && b.pad.d === 0 && b.attune === "yes" &&
    !!c && c.pad.p === 0.1 && c.pad.a === 0.05 && c.pad.d === -0.02 && c.attune === "no" &&
    !!d && d.pad.p === 0.1 && d.pad.a === 0.05 && d.attune === "yes"
})())
good("inner 解析：空数值（p=）不当成 0，视为缺失轴", (() => {
  const r = parseInnerOutput("p=\na=0.1\nd=0.1\nattune=yes")
  return !!r && r.pad === null && r.attune === "yes"
})())
good("inner 窗口：同窗口最近 3 条（含触发条），不混别的窗口/旁路提醒，用 full 全文", (() => {
  const events = [
    { t: "2026-12-31T11:00:00.000Z", roleKey: "qq", who: "用户", text: "a", full: "用户第一句" },
    { t: "2026-12-31T11:00:01.000Z", roleKey: "home", who: "我", text: "x" },
    { t: "2026-12-31T11:00:02.000Z", roleKey: "qq", who: "我", text: "b", full: "我上一句回复" },
    { t: "2026-12-31T11:00:03.000Z", roleKey: "qq", who: "用户", text: "c", full: "用户完整这句" },
    { t: "2026-12-31T11:00:04.000Z", roleKey: "inner", who: "内心", text: "提醒" },
    { t: "2026-12-31T11:00:05.000Z", roleKey: "qq", who: "我", text: "d", full: "我完整这句", real: true },
  ]
  const win = pickWindow(events, 5, 3)
  const txt = formatInnerInput(win)
  return win.length === 3 && win.every((e) => e.roleKey === "qq") && win[2].text === "d" && win[0].text === "b" && txt.includes("我完整这句") && txt.includes("用户完整这句") && txt.includes("我上一句回复") && !txt.includes("提醒") && !txt.includes("home")
})())
good("inner 提示词：不继承人格，含 PAD 三轴/负值不代表不好/attune 判定/严格行式格式", INNER_SYSTEM_PROMPT.includes("不是对话参与者") && INNER_SYSTEM_PROMPT.includes("p 愉悦") && INNER_SYSTEM_PROMPT.includes("a 唤醒") && INNER_SYSTEM_PROMPT.includes("d 掌控") && INNER_SYSTEM_PROMPT.includes("负值只表示方向，不代表不好") && INNER_SYSTEM_PROMPT.includes("attune") && INNER_SYSTEM_PROMPT.includes("记账") && INNER_SYSTEM_PROMPT.includes("较真式争辩") && INNER_SYSTEM_PROMPT.includes("不要任何标题、序号、代码块") && INNER_SYSTEM_PROMPT.includes("attune=yes") && !INNER_SYSTEM_PROMPT.includes("你是铃") && !INNER_SYSTEM_PROMPT.includes("<pad"))
good("inner 提醒文案：明确让 AI 停止忽略用户情绪、把用户放第一位", INNER_HINT_TEXT.includes("快停止") && INNER_HINT_TEXT.includes("忽略了用户的情绪") && INNER_HINT_TEXT.includes("放在考虑的第一位") && Array.from(INNER_HINT_TEXT).length <= 100)
good("pad-store：情绪状态/展示文档/历史存盘与跨进程锁", PADSTORE.includes("readEmotionStateStrict") && PADSTORE.includes("persistEmotionState") && PADSTORE.includes("appendEmotionHistory") && PADSTORE.includes("renderPadDoc") && PADSTORE.includes("entry.holdUntil") && PADSTORE.includes("PAD_RELEASE_TIMEOUT_MS") && PADSTORE.includes(".world.lock") && PADSTORE.includes("情绪-历史.jsonl"))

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
good("情绪：状态存盘走共享 pad-store（扩展/旁路同一套）", EXT.includes('from "../bin/pad-store.mjs"') && EXT.includes("persistEmotionState") && EXT.includes("readEmotionStateStrict") && PADSTORE.includes('EMOTION_STATE_FILE = join(IDENTITY_DIR, "情绪.json")') && !EXT.includes('const EMOTION_STATE_FILE = join(IDENTITY_DIR, "情绪.json")'))
good("情绪：moodLine 读 PAD 状态而不是整篇 心情.md", (() => {
  const i = EXT.indexOf("function moodLine(")
  const j = EXT.indexOf("\n}", i)
  const fn = i >= 0 && j > i ? EXT.slice(i, j) : ""
  return fn.includes("readEmotionState()") && fn.includes("padEmotion") && !fn.includes("readText(MOOD_FILE)")
})())
good("情绪：不再引用 心情-存档", !EXT.includes("心情-存档") && !LWBOARD.includes("心情-存档"))
good("情绪：主会话不再注入结构化/PAD 提示词，也不解析任何标签", !EXT.includes("structuredPromptBlock") && !EXT.includes("padOnlyPromptBlock") && !EXT.includes("STRUCTURED_MARK") && !EXT.includes("PAD_ONLY_MARK") && !EXT.includes("padReportRules") && !EXT.includes("<inner>") && !EXT.includes("<reply>") && !EXT.includes("<pad ") && !EXT.includes("parseStructuredReply") && !EXT.includes("parsePadOnlyReply") && !EXT.includes("assistantVisibleText") && !EXT.includes("stripMessageTailPad") && !EXT.includes("structuredChatEnabled") && !EXT.includes("padOnlyEnabled"))
good("情绪：message_end 不再解析标签；所有非群聊最终回复推进释放轮次", EXT.includes("function emotionTurnsEnabled(") && EXT.includes('return CHANNEL !== "group" && ROLE !== "group"') && EXT.includes("if (isAssistant && final && emotionTurnsEnabled())") && EXT.includes("handlePadTurn(turnAfterglow)") && EXT.includes("const final = isAssistant && stop !== \"toolUse\" && stop !== \"error\" && stop !== \"aborted\"") && !EXT.includes("const pad = parseStructuredReply"))
good("情绪：归档/时间线直接留正文（不再剥离标签）", !EXT.includes("assistantVisibleText") && EXT.includes("if (role === \"user\") raw = cleanUserText(stripProfileHint(raw))") && EXT.includes("let raw = timelineTextOf(message)"))
good("情绪：QQ 桥接直接发正文，工具轮应声不再依赖结构化标签", !QQBRIDGE.includes("parseStructuredReply") && !QQBRIDGE.includes("emptyStructured") && !QQBRIDGE.includes("reply-format") && QQBRIDGE.includes("const text = rpcTextOf(m)") && QQBRIDGE.includes("this.ackSent") && QQBRIDGE.includes("this.onAck(text)"))
good("情绪：云端/在线同样注入状态情绪与记忆块；skill_run 等与云端/抽屉解耦", EXT.includes('stateText(CHANNEL !== "group" && ROLE !== "api")') && EXT.includes('wantMemory = !haveBootstrap && CHANNEL !== "group"') && !EXT.includes("cloudPrivateBlocked") && !EXT.includes("云端模式不跑技能脚本") && !EXT.includes("function cloudActiveFor") && !EXT.includes("wakeContextAllowed") && EXT.includes('content: "【机密内容，请回家后再看】"'))
good("情绪：启动同步无状态也生成空展示文档", (() => {
  const i = EXT.indexOf("function syncEmotionDoc(")
  const j = EXT.indexOf("\n}", i)
  const fn = i >= 0 && j > i ? EXT.slice(i, j) : ""
  return !fn.includes("if (!existsSync(EMOTION_STATE_FILE)) return") && fn.includes("renderPadDoc(loaded.state)")
})())
good("情绪：释放走开始→冻结→三轮/超时状态机", EXT.includes("startPadRelease(decayed, now, releaseScope())") && EXT.includes("notePadReleaseRound(raw, now, releaseScope())") && EXT.includes("settlePendingRelease()") && EXT.includes("release-failed") && EXT.includes("release-hold") && EXT.includes('res.reason === "cooldown"') && EXT.includes("刚释放过，还在冷却中") && EXT.includes("还没到宣泄点"))
good("情绪：每日回顾提示改成 PAD 语义", !EXT.includes("心情用 mood 工具维护（到期自动失效") && EXT.includes("情绪由 PAD 状态后台维护"))
good("情绪：lwboard 用 PAD 状态生成概览情绪（快层当前 + 慢层标签）", LWBOARD.includes('join(WORLD, "identity", "情绪.json")') && LWBOARD.includes("padWarning(st, now)") && LWBOARD.includes("emotionLabelText") && LWBOARD.includes("slowLabel") && LWBOARD.includes("st.fast"))
good("情绪：PAD 历史落盘两层、释放标记与冻结 holdUntil（pad-store）", PADSTORE.includes("appendEmotionHistory(state, kind)") && PADSTORE.includes("fast: state.fast, slow: state.slow") && PADSTORE.includes("entry.holdUntil") && PADSTORE.includes("PAD_RELEASE_TIMEOUT_MS") && EXT.includes('persistEmotionState(res.state, "release")') && EXT.includes('persistEmotionState(res.state, "release-hold")'))
good("情绪：PAD 判定提示词在 inner-core：三轴独立、含负向锚点、负值不代表不好、无标签要求", INNERCORE.includes("三轴各自独立判断") && INNERCORE.includes("负值只表示方向，不代表不好") && INNERCORE.includes("被否定/冷落/被冒犯/受挫/无聊 → 负") && INNERCORE.includes("被牵着走/被命令/顺从/没把握/理亏 → 负") && INNERCORE.includes("用户吩咐做琐事 → p=0.00 a=-0.05 d=-0.08") && INNERCORE.includes("p=0.03 a=-0.10 d=0.00") && INNERCORE.includes("多数回合在 ±0.05 到 ±0.15") && !INNERCORE.includes("<pad"))
good("情绪：释放提示/工具文档按 A 解锁、情绪宣泄/情绪爆发中与三轮冻结超时", EXT.includes("情感宣泄已解禁") && EXT.includes("情感爆发已解禁") && EXT.includes("也可不调用") && EXT.includes("情绪宣泄中") && EXT.includes("情绪爆发中") && EXT.includes("10 分钟没有新回复") && EXT.includes("P×0.4 / A×0.6 / D×0.4") && EXT.includes("A 与 D 直接降到 -0.3") && EXT.includes("还没到宣泄点") && EXT.includes("冻结在调用时的极限值") && EXT.includes("连续 3 轮") && !EXT.includes("要求尽快释放") && !EXT.includes("要求立刻释放"))
good("情绪：释放轮次推进（冻结期跳过余波）；inner 旁路异步写 PAD、冻结期忽略", EXT.includes("if (afterglow) return true") && EXT.includes("notePadReleaseRound(raw, now, releaseScope())") && EXT.includes("pendingReleaseLabel") && EXT.includes("正在${pl}：") && !EXT.includes("正在${pl}中") && !EXT.includes("正在${pendingReleaseLabel(res.pending)}中") && INNER.includes("applyPadDelta(loaded.state, parsed.pad, Date.now())") && INNER.includes('if (loaded.state.pendingRelease) return { ok: true, skipped: "release-hold" }') && INNER.includes("if (ev.hold === true)") && INNER.includes("pad skipped (release-hold event)") && INNER.includes("withWorldLock("))
good("时间线：事件带 full 全文/model/real 真实用户轮/hold 冻结标记", EXT.includes("full: Array.from(raw.trim()).slice(0, 4000).join(\"\")") && EXT.includes("...(model ? { model } : {})") && EXT.includes("...(realTurn ? { real: true } : {})") && EXT.includes("...(realTurn && turnReleaseHold ? { hold: true } : {})") && EXT.includes('const realTurn = role === "assistant" && turnRealUser && !turnAfterglow') && EXT.includes("turnRealUser = !turnAfterglow && !utext.includes(WAKE_MARK)") && EXT.includes("if (raw.pendingRelease) turnReleaseHold = true") && EXT.includes("if (isAssistant && final) { turnAfterglow = false; turnRealUser = false; turnReleaseHold = false }"))
good("时间线：inner 提醒优先展示、不占最近 10 条；旁路标签映射", EXT.includes('const innerHints = rest.filter((e) => e.roleKey === "inner").slice(-5)') && EXT.includes("const shown = [...innerHints, ...recent].sort(") && EXT.includes('k === "inner" ? "旁路" : k') && EXT.includes("const last = rest[rest.length - 1]"))
good("inner 旁路：盯时间线、只认同窗口真实用户轮最终回复、单轮新会话、跟随触发窗口模型", INNER.includes("TIMELINE_FILE = join(ROOT, \"timeline.jsonl\")") && INNER.includes("ev.who !== \"我\" || ev.real !== true") && INNER.includes("pickWindow(events, idx, 3)") && INNER.includes("\"--no-session\"") && INNER.includes("\"--no-tools\"") && INNER.includes("\"--no-extensions\"") && INNER.includes("\"--system-prompt\"") && INNER.includes("const model = String(ev.model || \"\").trim() || currentModel") && INNER.includes("\"--model\", model") && INNER.includes("\"--thinking\", \"off\""))
good("inner 旁路：attune=no 时后台手动插提醒事件；原始输出不进时间线", INNER.includes('if (parsed.attune === "no")') && INNER.includes("appendHint()") && INNER.includes('roleKey: "inner", who: "内心"') && INNER.includes("INNER_HINT_TEXT") && !INNER.includes("appendFileSync(TIMELINE_FILE, JSON.stringify(parsed") && INNER.includes("else if (parsed.attune === \"yes\")"))
good("inner 旁路：状态心跳/日志/游标落盘，失败不影响聊天", INNER.includes("status") && INNER.includes("inner-${process.pid}.json") && INNER.includes("inner-state.json") && INNER.includes("inner.log") && INNER.includes("parse failed") && INNER.includes("judge failed") && INNER.includes("timeout"))
good("模型切换/模式统计排除 inner（自动跟随，不消费控制队列）", EXT.includes('if (String(s.roleKey) === "inner") continue') && EXT.includes("function activeSessionSummaries") && EXT.includes("const list = activeSessionSummaries()"))
good("lwctl：常驻脚本存在性校验、inner 未运行提示、交互菜单不列 inner", LWCTL.includes("缺少 ${scriptPath}") && LWCTL.includes("inner 旁路未在运行：情绪/attune 不会更新") && LWCTL.includes('sessions().filter((s) => s.roleKey !== "inner")'))
good("看板与 lwctl：inner 会话排在 api 和 home 之间，卡片自动跟随模型/可重启", LWBOARD.includes("({ api: 0, inner: 1, home: 2, qq: 3 })") && LWCTL.includes("({ api: 0, inner: 1, home: 2, qq: 3 })") && BOARD.includes("const autoInner = s.roleKey === \"inner\"") && BOARD.includes("自动跟随触发窗口模型") && BOARD.includes("重启 inner 旁路会话") && LWBOARD.includes('target === "inner"') && BOARD.includes("if (!autoInner) {") && BOARD.includes('if (autoInner) act.append(Object.assign(document.createElement("span"), { className: "muted", textContent: "自动跟随触发窗口模型" }))') && BOARD.includes('<option value="inner">旁路 inner</option>') && LWBOARD.includes('inner: "inner.log"'))
good("lwctl / install：inner 常驻窗口起停、日志、更新重启、安装脚本", LWCTL.includes('run("inner", "pi-inner.mjs")') && LWCTL.includes('inner: "inner.log"') && LWCTL.includes('["restart", "inner"]') && LWCTL.includes("inner 自动跟随触发窗口的模型") && INSTALL.includes('cp "$SRC"/bin/inner.mjs "$ROOT/bin/pi-inner.mjs"') && INSTALL.includes("inner-core.mjs") && INSTALL.includes("pad-store.mjs") && !INSTALL.includes('cp "$SRC"/bin/reply-format.mjs') && INSTALL.includes('rm -f "$ROOT/bin/reply-format.mjs"'))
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

  // 看板会话顺序：api → inner（旁路） → home → qq
  const nowIso = new Date().toISOString()
  for (const roleKey of ["qq", "home", "inner", "api"]) {
    writeFileSync(join(root, "status", `${roleKey === "api" ? "api" : roleKey}-${process.pid}.json`), JSON.stringify({
      role: roleKey, roleKey, pid: process.pid, model: "deepseek/deepseek-flash", updated: nowIso, thinking: "", busy: null,
    }))
  }
  const ov = await get("/api/overview")
  const order = (ov.sessions || []).map((x) => x.roleKey)
  good("看板：会话列表把 inner 排在 api 和 home 之间", order.join(",") === "api,inner,home,qq", JSON.stringify(order))
  const innerSwitch = await post("/api/model", { target: "inner", value: "local" })
  good("看板：inner 不提供手动切模型（自动跟随触发窗口）", innerSwitch.ok === false && String(innerSwitch.msg).includes("自动跟随"), JSON.stringify(innerSwitch))
} finally {
  try { child.kill("SIGTERM") } catch { /* ignore */ }
  await sleep(200)
  rmSync(root, { recursive: true, force: true })
}

process.exit(failed ? 1 : 0)
