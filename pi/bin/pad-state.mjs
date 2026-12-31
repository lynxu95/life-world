// PAD 情绪状态（纯函数，扩展 / 看板 / 测试共用）
// P=愉悦 A=唤醒 D=掌控，范围 -1~1。
// 展示强度取最大轴绝对值（含负向低落/不安）；释放提示只看唤醒 A（快层，正向）：
// 到 0.6 情绪开始涌动（纯提醒，不提示释放）；到 0.8 解锁「情感宣泄」（可调用 mood release，也可不调用，按 PAD_RELEASE_KEEP 额度）；
// 到 0.9 解锁「情感爆发」（可调用 mood release，也可不调用，P 同宣泄，A、D 直接降到 -0.3）；负向 A 不会触发。
// 释放改为「冻结 3 轮 + 10 分钟超时」：调用后快层冻结在调用时的极限值，连续 3 轮回复完成后
// 才按上述额度回落；10 分钟没有新回复则判定失败，解除冻结并自然衰减（不乘额度）。

export const PAD_VERSION = 3
export const PAD_WARN = 0.6
export const PAD_CATHARSIS = 0.8
export const PAD_CRITICAL = 0.9
export const PAD_BURST_RESET = -0.3 // 情感爆发时 A、D 直接降到的值
export const PAD_RELEASE_KEEP = { p: 0.4, a: 0.6, d: 0.4 } // 情感宣泄额度（快层）：P×0.4 / A×0.6 / D×0.4
export const PAD_RELEASE_ROUNDS = 3 // 冻结需要的连续助手回复轮数（调用轮算第 1 轮）
export const PAD_RELEASE_TIMEOUT_MS = 10 * 60_000 // 10 分钟没有新回复 → 判定失败
export const PAD_STEP_LIMIT = 0.25 // 单轮偏移上限，防情绪瞬移
export const PAD_FAST_HALF_LIFE_MS = 3.5 * 60_000 // 快层向慢层靠拢：张力差值半衰期 3.5 分钟（约 15 分钟对齐）
export const PAD_SLOW_HALF_LIFE_MS = 2 * 60 * 60_000 // 慢层向基准衰减：半衰期 2 小时（约 8 小时回到基准附近）
export const PAD_SLOW_COUPLING = 0.3 // 张力中分给慢层的比例 r = k_m / (k_f + k_m)
export const PAD_RELEASE_COOLDOWN_MS = 5 * 60_000
export const PAD_WARN_TEXT = "情绪开始涌动，意志力逐渐减弱"
export const PAD_CATHARSIS_TEXT = "难以控制涌动的情绪，但未到极限"
export const PAD_CRITICAL_TEXT = "你逼近极限，已经无法忍耐躁动的情绪，急需释放"
export const PAD_COOLDOWN_TEXT = "情绪宣泄：冷却中，稍后再释放"

const clamp = (n, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, Number.isFinite(n) ? n : 0))
const round4 = (n) => Math.round(n * 10000) / 10000
const clampAxis = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(-1, Math.min(1, n)) : 0
}
const padAxis = (src) => ({
  p: round4(clampAxis(src?.p)),
  a: round4(clampAxis(src?.a)),
  d: round4(clampAxis(src?.d)),
})

// 快/慢两层是一根「皮筋」的过阻尼弹簧：
//   dF/dt = -k_f (F - M)          快层被强力拉回慢层
//   dM/dt = +k_m (F - M) - λ M    慢层被张力轻微带动，同时缓慢漏回基准 0
const FAST_RATE = Math.LN2 / PAD_FAST_HALF_LIFE_MS
const TARGET_SLOW_RATE = Math.LN2 / PAD_SLOW_HALF_LIFE_MS
const K_FAST = FAST_RATE * (1 - PAD_SLOW_COUPLING)
const K_SLOW = FAST_RATE * PAD_SLOW_COUPLING
// 反解漏出率 λ，使耦合后「慢模态」的真实半衰期正好等于 PAD_SLOW_HALF_LIFE_MS（2 小时）。
// 特征方程 α² + (μ+λ)α + k_f λ = 0；取 α = -TARGET_SLOW_RATE 解出 λ。
const SLOW_RATE = TARGET_SLOW_RATE * (FAST_RATE - TARGET_SLOW_RATE) / (K_FAST - TARGET_SLOW_RATE)
const EIG_TRACE = -(FAST_RATE + SLOW_RATE)
const EIG_DET = K_FAST * SLOW_RATE
const EIG_DISC_RAW = EIG_TRACE * EIG_TRACE - 4 * EIG_DET
if (EIG_DISC_RAW < 0) throw new Error("PAD decay parameters would be underdamped (oscillating)")
const EIG_DISC = Math.sqrt(EIG_DISC_RAW)
const EIG_A = (EIG_TRACE + EIG_DISC) / 2
const EIG_B = (EIG_TRACE - EIG_DISC) / 2

/** 单轴快慢两层按时间衰减的解析解（矩阵指数） */
function decayPair(f, m, ms) {
  if (!Number.isFinite(ms)) return [0, 0]
  if (ms <= 0) return [f, m]
  const e1 = Math.exp(EIG_A * ms)
  const e2 = Math.exp(EIG_B * ms)
  let c0, c1
  if (Math.abs(EIG_A - EIG_B) < 1e-12) {
    c1 = ms * e1
    c0 = e1 * (1 - EIG_A * ms)
  } else {
    c1 = (e1 - e2) / (EIG_A - EIG_B)
    c0 = e1 - c1 * EIG_A
  }
  const f2 = (c0 - c1 * K_FAST) * f + (c1 * K_FAST) * m
  const m2 = (c1 * K_SLOW) * f + (c0 - c1 * (K_SLOW + SLOW_RATE)) * m
  return [f2, m2]
}
function decayLayers(fast, slow, ms) {
  const f2 = {}, s2 = {}
  for (const k of ["p", "a", "d"]) {
    const [f, m] = decayPair(fast[k], slow[k], ms)
    f2[k] = round4(clamp(f))
    s2[k] = round4(clamp(m))
  }
  return { fast: f2, slow: s2 }
}

export function emptyPadState(now = Date.now()) {
  return {
    version: PAD_VERSION,
    fast: { p: 0, a: 0, d: 0 },
    slow: { p: 0, a: 0, d: 0 },
    updatedAt: new Date(now).toISOString(),
    lastReleaseAt: null,
    releaseCount: 0,
    pendingRelease: null,
  }
}

export function normalizePadState(raw, now = Date.now()) {
  const base = emptyPadState(now)
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base
  let fast, slow
  if (raw.fast && typeof raw.fast === "object" && !Array.isArray(raw.fast)) {
    fast = padAxis(raw.fast)
    slow = raw.slow && typeof raw.slow === "object" && !Array.isArray(raw.slow)
      ? padAxis(raw.slow)
      : { p: round4(fast.p * PAD_SLOW_COUPLING), a: round4(fast.a * PAD_SLOW_COUPLING), d: round4(fast.d * PAD_SLOW_COUPLING) }
  } else if (raw.pad && typeof raw.pad === "object" && !Array.isArray(raw.pad)) {
    // v2 升级：旧 pad 当快层，慢层先给 30% 作为背景余温
    fast = padAxis(raw.pad)
    slow = {
      p: round4(fast.p * PAD_SLOW_COUPLING),
      a: round4(fast.a * PAD_SLOW_COUPLING),
      d: round4(fast.d * PAD_SLOW_COUPLING),
    }
  } else {
    fast = { p: 0, a: 0, d: 0 }
    slow = { p: 0, a: 0, d: 0 }
  }
  const updated = Date.parse(String(raw.updatedAt || ""))
  const released = Date.parse(String(raw.lastReleaseAt || ""))
  let pendingRelease = null
  const pr = raw.pendingRelease
  if (pr && typeof pr === "object" && !Array.isArray(pr) && (pr.tier === "catharsis" || pr.tier === "burst")) {
    const last = Date.parse(String(pr.lastAt || pr.calledAt || ""))
    if (Number.isFinite(last)) {
      const called = Date.parse(String(pr.calledAt || ""))
      pendingRelease = {
        tier: pr.tier,
        calledAt: Number.isFinite(called) ? new Date(called).toISOString() : new Date(last).toISOString(),
        lastAt: new Date(last).toISOString(),
        rounds: Math.max(0, Math.min(PAD_RELEASE_ROUNDS - 1, Math.floor(Number(pr.rounds) || 0))),
        ...(typeof pr.scope === "string" && pr.scope ? { scope: pr.scope.slice(0, 60) } : {}),
      }
    }
  }
  return {
    version: PAD_VERSION,
    fast,
    slow,
    updatedAt: Number.isFinite(updated) ? new Date(updated).toISOString() : base.updatedAt,
    lastReleaseAt: Number.isFinite(released) ? new Date(released).toISOString() : null,
    releaseCount: Math.max(0, Math.floor(Number(raw.releaseCount) || 0)),
    pendingRelease,
  }
}

/** 快层被冻结时慢层单独演化：M' = k_m·F - (k_m + λ)·M（F 固定） */
function decayPinnedFast(fast, slow, ms) {
  const out = {}
  const rate = K_SLOW + SLOW_RATE
  const k = Math.exp(-rate * Math.max(0, ms))
  for (const key of ["p", "a", "d"]) {
    const f = Number(fast?.[key]) || 0, m = Number(slow?.[key]) || 0
    const eq = (K_SLOW / rate) * f
    out[key] = round4(clamp(m + (eq - m) * (1 - k)))
  }
  return out
}

/** 释放进行中/已超时的快层显示文案 */
export function pendingReleaseLabel(p) {
  if (!p || typeof p !== "object") return ""
  return p.tier === "burst" ? "情绪爆发中" : "情绪宣泄中"
}

/** 快慢两层按时间衰减；返回新状态（不修改入参）。pendingRelease 期间快层冻结、慢层照常演化，超时则解除冻结自然衰减 */
export function decayPadState(state, now = Date.now()) {
  const s = normalizePadState(state, now)
  const from = Date.parse(s.updatedAt)
  const elapsed = Number.isFinite(from) ? Math.max(0, now - from) : 0
  if (elapsed <= 0) return { ...s, updatedAt: new Date(now).toISOString() }
  if (s.pendingRelease) {
    const p = s.pendingRelease
    const lastAt = Date.parse(p.lastAt || p.calledAt)
    const holdEnd = Number.isFinite(lastAt) ? lastAt + PAD_RELEASE_TIMEOUT_MS : from
    if (now >= holdEnd) {
      const holdMs = Math.max(0, Math.min(elapsed, holdEnd - from))
      const slowHeld = decayPinnedFast(s.fast, s.slow, holdMs)
      const after = Math.max(0, elapsed - holdMs)
      const post = after > 0 ? decayLayers(s.fast, slowHeld, after) : { fast: { ...s.fast }, slow: slowHeld }
      return { ...s, fast: post.fast, slow: post.slow, pendingRelease: null, updatedAt: new Date(now).toISOString() }
    }
    const slowHeld = decayPinnedFast(s.fast, s.slow, elapsed)
    return { ...s, fast: { ...s.fast }, slow: slowHeld, pendingRelease: p, updatedAt: new Date(now).toISOString() }
  }
  const layers = decayLayers(s.fast, s.slow, elapsed)
  return { ...s, fast: layers.fast, slow: layers.slow, updatedAt: new Date(now).toISOString() }
}

export function padIntensity(pad) {
  const p = Number(pad?.p) || 0, a = Number(pad?.a) || 0, d = Number(pad?.d) || 0
  return Math.max(Math.abs(p), Math.abs(a), Math.abs(d))
}

/** 释放触发强度：只看唤醒 A（正向，0~1） */
export function padTriggerIntensity(pad) {
  return Math.max(Number(pad?.a) || 0, 0)
}

export function padReleaseCooldownRemaining(state, now = Date.now()) {
  const last = Date.parse(String(state?.lastReleaseAt || ""))
  if (!Number.isFinite(last)) return 0
  return Math.max(0, PAD_RELEASE_COOLDOWN_MS - (now - last))
}

// PAD 情绪词坐标表：严格采用 ALMA 模型的 24 个 OCC 情绪及其 PAD 坐标
// （Gebhard 2005, "ALMA – A Layered Model of Affect", Table 2: Mapping of OCC emotions into PAD space）。
// 坐标是 [-1,1] 的 P/A/D 绝对中心点；按固定锚点最近邻匹配，强度另由 level 表示。
// 注：ALMA 原表中 苦恼/怜悯、懊悔/羞愧 坐标相同，最近邻只会命中先出现的那个。
// en 为 ALMA/OCC 英文原名，词表展示时以「中文（English）」呈现；label 仍只放中文，供状态行/看板使用。
export const PAD_EMOTION_LABELS = [
  { label: "钦佩", en: "Admiration", p: 0.5, a: 0.3, d: -0.2 },
  { label: "愤怒", en: "Anger", p: -0.51, a: 0.59, d: 0.25 },
  { label: "反感", en: "Disliking", p: -0.4, a: 0.2, d: 0.1 },
  { label: "失望", en: "Disappointment", p: -0.3, a: 0.1, d: -0.4 },
  { label: "苦恼", en: "Distress", p: -0.4, a: -0.2, d: -0.5 },
  { label: "恐惧", en: "Fear", p: -0.64, a: 0.6, d: -0.43 },
  { label: "担忧成真", en: "FearsConfirmed", p: -0.5, a: -0.3, d: -0.7 },
  { label: "幸灾乐祸", en: "Gloating", p: 0.3, a: -0.3, d: -0.1 },
  { label: "满足", en: "Gratification", p: 0.6, a: 0.5, d: 0.4 },
  { label: "感激", en: "Gratitude", p: 0.4, a: 0.2, d: -0.3 },
  { label: "欣慰", en: "HappyFor", p: 0.4, a: 0.2, d: 0.2 },
  { label: "憎恨", en: "Hate", p: -0.6, a: 0.6, d: 0.3 },
  { label: "希望", en: "Hope", p: 0.2, a: 0.2, d: -0.1 },
  { label: "开心", en: "Joy", p: 0.4, a: 0.2, d: 0.1 },
  { label: "喜欢", en: "Liking", p: 0.4, a: 0.16, d: -0.24 },
  { label: "爱", en: "Love", p: 0.3, a: 0.1, d: 0.2 },
  { label: "怜悯", en: "Pity", p: -0.4, a: -0.2, d: -0.5 },
  { label: "自豪", en: "Pride", p: 0.4, a: 0.3, d: 0.3 },
  { label: "宽慰", en: "Relief", p: 0.2, a: -0.3, d: 0.4 },
  { label: "懊悔", en: "Remorse", p: -0.3, a: 0.1, d: -0.6 },
  { label: "责备", en: "Reproach", p: -0.3, a: -0.1, d: 0.4 },
  { label: "怨恨", en: "Resentment", p: -0.2, a: -0.3, d: -0.2 },
  { label: "满意", en: "Satisfaction", p: 0.3, a: -0.2, d: 0.4 },
  { label: "羞愧", en: "Shame", p: -0.3, a: 0.1, d: -0.6 },
]

export function padEmotion(pad) {
  const p = clampAxis(pad?.p), a = clampAxis(pad?.a), d = clampAxis(pad?.d)
  const intensity = padIntensity({ p, a, d })
  const percent = Math.round(intensity * 100)
  let label = "平静"
  if (intensity >= 0.15) {
    // 固定锚点最近邻：直接按 ALMA 的 PAD 绝对坐标比距离，不随强度缩放中心。
    // 这样低强度与高强度、同一方向的不同程度会落到不同情绪词，强度由 level 另表。
    let best = "平静"
    let bestDist = Infinity
    for (const e of PAD_EMOTION_LABELS) {
      const dp = p - e.p, da = a - e.a, dd = d - e.d
      const dist = dp * dp + da * da + dd * dd
      if (dist < bestDist) { bestDist = dist; best = e.label }
    }
    label = best
  }
  const level = intensity >= 0.75 ? "强烈" : intensity >= 0.45 ? "明显" : intensity >= 0.15 ? "轻微" : ""
  return { label, level, intensity, percent }
}

export function emotionLabelText(e) {
  return e.level ? `${e.label}（${e.level} · ${e.percent}%）` : e.label
}

/** 释放提示（只看快层 A）：≥0.6 涌动提醒 / ≥0.8 情感宣泄 / ≥0.9 情感爆发；冻结中不提示 */
export function padWarning(state, now = Date.now()) {
  const s = decayPadState(state, now)
  if (s.pendingRelease) return ""
  const a = padTriggerIntensity(s.fast)
  const cooling = padReleaseCooldownRemaining(s, now) > 0
  if (cooling) {
    if (a >= PAD_CATHARSIS) return PAD_COOLDOWN_TEXT
    if (a >= PAD_WARN) return PAD_WARN_TEXT
    return ""
  }
  if (a >= PAD_CRITICAL) return PAD_CRITICAL_TEXT
  if (a >= PAD_CATHARSIS) return PAD_CATHARSIS_TEXT
  if (a >= PAD_WARN) return PAD_WARN_TEXT
  return ""
}

/** 应用模型上报的 p/a/d 偏移：先按时间衰减，再把偏移加到快层（慢层只靠张力跟随） */
export function applyPadDelta(state, delta, now = Date.now()) {
  const s = decayPadState(state, now)
  if (s.pendingRelease) return s // 释放冻结期间忽略新的情绪偏移
  if (!delta || typeof delta !== "object") return s
  const lim = PAD_STEP_LIMIT
  const dp = clamp(Number(delta.p) || 0, -lim, lim)
  const da = clamp(Number(delta.a) || 0, -lim, lim)
  const dd = clamp(Number(delta.d) || 0, -lim, lim)
  return {
    ...s,
    fast: {
      p: round4(clamp(s.fast.p + dp)),
      a: round4(clamp(s.fast.a + da)),
      d: round4(clamp(s.fast.d + dd)),
    },
    updatedAt: new Date(now).toISOString(),
  }
}

/** 开始一次情绪释放（只看快层 A）：A≥0.8 才解禁；A≥0.9 为情感爆发（tier=burst），0.8≤A<0.9 为情感宣泄（tier=catharsis）。
 *  调用后进入冻结：快层维持在调用时的极限值；从调用轮算起连续 3 轮助手最终回复完成后才按额度回落；
 *  10 分钟没有新回复则判定失败，解除冻结并自然衰减。 */
export function startPadRelease(state, now = Date.now(), scope = "") {
  const s = decayPadState(state, now)
  if (s.pendingRelease) return { ok: false, reason: "pending", state: s, pending: s.pendingRelease }
  const cooling = padReleaseCooldownRemaining(s, now)
  if (cooling > 0) return { ok: false, reason: "cooldown", state: s, cooling }
  const a = padTriggerIntensity(s.fast)
  if (a < PAD_CATHARSIS) return { ok: false, reason: "below", state: s, a }
  const iso = new Date(now).toISOString()
  const tier = a >= PAD_CRITICAL ? "burst" : "catharsis"
  const next = {
    ...s,
    pendingRelease: { tier, calledAt: iso, lastAt: iso, rounds: 0, ...(scope ? { scope: String(scope).slice(0, 60) } : {}) },
    updatedAt: iso,
  }
  return { ok: true, state: next, tier }
}

/** 记一轮释放进度（助手最终回复）：调用轮算第 1 轮；满 3 轮完成释放；超时判失败 */
export function notePadReleaseRound(state, now = Date.now(), scope = "") {
  const raw = normalizePadState(state, now)
  const pr = raw.pendingRelease
  if (!pr) return { state: decayPadState(raw, now), pending: false, completed: false, failed: false, skipped: true }
  const lastAt = Date.parse(pr.lastAt || pr.calledAt)
  if (!Number.isFinite(lastAt) || now - lastAt >= PAD_RELEASE_TIMEOUT_MS) {
    return { state: decayPadState(raw, now), pending: false, completed: false, failed: true, tier: pr.tier }
  }
  if (pr.scope && pr.scope !== scope) {
    return { state: decayPadState(raw, now), pending: true, completed: false, failed: false, skipped: true, tier: pr.tier, rounds: pr.rounds }
  }
  const dec = decayPadState(raw, now)
  const rounds = (pr.rounds || 0) + 1
  const iso = new Date(now).toISOString()
  if (rounds >= PAD_RELEASE_ROUNDS) {
    const fast = dec.fast
    const nextFast = pr.tier === "burst"
      ? { p: round4(fast.p * PAD_RELEASE_KEEP.p), a: PAD_BURST_RESET, d: PAD_BURST_RESET }
      : { p: round4(fast.p * PAD_RELEASE_KEEP.p), a: round4(fast.a * PAD_RELEASE_KEEP.a), d: round4(fast.d * PAD_RELEASE_KEEP.d) }
    return {
      state: { ...dec, fast: nextFast, pendingRelease: null, lastReleaseAt: iso, releaseCount: (dec.releaseCount || 0) + 1, updatedAt: iso },
      pending: false, completed: true, failed: false, tier: pr.tier, rounds: PAD_RELEASE_ROUNDS,
    }
  }
  return {
    state: { ...dec, pendingRelease: { ...pr, rounds, lastAt: iso }, updatedAt: iso },
    pending: true, completed: false, failed: false, tier: pr.tier, rounds,
  }
}

function fmtTime(iso) {
  const ms = Date.parse(String(iso || ""))
  if (!Number.isFinite(ms)) return "无"
  try { return new Date(ms).toLocaleString("zh-CN", { hour12: false }) } catch { return new Date(ms).toISOString() }
}

/** 把事件历史（快慢两层状态点）展开成时间窗内的轨迹，供看板 3D 折线图使用 */
export function buildPadSeries(events, { hours = 24, now = Date.now() } = {}) {
  const span = Math.max(1, Number(hours) || 24) * 3600_000
  const from = now - span
  const list = []
  for (const e of Array.isArray(events) ? events : []) {
    const t = Date.parse(String(e?.t || ""))
    if (!Number.isFinite(t) || t > now) continue
    let fast, slow
    if (e?.fast && typeof e.fast === "object" && !Array.isArray(e.fast)) {
      fast = padAxis(e.fast)
      slow = e?.slow && typeof e.slow === "object" && !Array.isArray(e.slow)
        ? padAxis(e.slow)
        : { p: round4(fast.p * PAD_SLOW_COUPLING), a: round4(fast.a * PAD_SLOW_COUPLING), d: round4(fast.d * PAD_SLOW_COUPLING) }
    } else {
      // 旧历史只有 pad：当快层，慢层给 30%
      fast = padAxis(e?.pad)
      slow = {
        p: round4(fast.p * PAD_SLOW_COUPLING),
        a: round4(fast.a * PAD_SLOW_COUPLING),
        d: round4(fast.d * PAD_SLOW_COUPLING),
      }
    }
    const kind = typeof e?.kind === "string" ? e.kind : ""
    const hu = Date.parse(String(e?.holdUntil || ""))
    list.push({ t, fast, slow, kind, holdUntil: Number.isFinite(hu) ? hu : (kind === "release-hold" ? t + PAD_RELEASE_TIMEOUT_MS : 0) })
  }
  list.sort((x, y) => x.t - y.t)
  const dedup = []
  for (const e of list) {
    if (dedup.length && dedup[dedup.length - 1].t === e.t) dedup[dedup.length - 1] = e
    else dedup.push(e)
  }
  const zero = { p: 0, a: 0, d: 0 }
  const points = []
  const push = (t, fast, slow, kind = "", ev = false) => {
    points.push({
      t: new Date(t).toISOString(),
      p: fast.p, a: fast.a, d: fast.d,
      sp: slow.p, sa: slow.a, sd: slow.d,
      label: padEmotion(fast).label, sLabel: padEmotion(slow).label, ...(kind ? { kind } : {}), ...(ev ? { ev: true } : {}),
    })
  }
  const stepState = (fast, slow, ms, holdUntil, baseT) => {
    if (ms <= 0) return { fast: { ...fast }, slow: { ...slow } }
    if (holdUntil && holdUntil > baseT) {
      const holdMs = Math.max(0, Math.min(ms, holdUntil - baseT))
      const slowHeld = decayPinnedFast(fast, slow, holdMs)
      const after = ms - holdMs
      if (after <= 0) return { fast: { ...fast }, slow: slowHeld }
      return decayLayers(fast, slowHeld, after)
    }
    return decayLayers(fast, slow, ms)
  }
  let idx = 0
  let startState = { fast: { ...zero }, slow: { ...zero } }
  let startKind = ""
  let startEv = false
  let startHoldUntil = 0
  while (idx < dedup.length && dedup[idx].t <= from) {
    const e = dedup[idx]
    startState = stepState(e.fast, e.slow, from - e.t, e.holdUntil, e.t)
    startKind = e.t === from ? e.kind : ""
    startEv = e.t === from
    startHoldUntil = e.holdUntil || 0
    idx++
  }
  push(from, startState.fast, startState.slow, startKind, startEv)
  let prevT = from
  let prevState = startState
  let prevHoldUntil = startHoldUntil
  const advance = (t1) => {
    const gap = t1 - prevT
    if (gap <= 0) return
    // 快层前 6 个半衰期（约 21 分钟）密集采样；之后慢层长尾按 30 分钟级采样（封顶 96 点）
    const detailed = Math.min(gap, PAD_FAST_HALF_LIFE_MS * 6)
    const fastSteps = Math.max(1, Math.min(24, Math.ceil(detailed / (PAD_FAST_HALF_LIFE_MS / 2))))
    for (let s = 1; s <= fastSteps; s++) {
      const dt = (detailed * s) / fastSteps
      if (dt >= gap) break
      const st = stepState(prevState.fast, prevState.slow, dt, prevHoldUntil, prevT)
      push(prevT + dt, st.fast, st.slow)
    }
    if (gap > detailed) {
      const rest = gap - detailed
      const slowSteps = Math.max(1, Math.min(96, Math.ceil(rest / (PAD_SLOW_HALF_LIFE_MS / 4))))
      for (let s = 1; s <= slowSteps; s++) {
        const dt = detailed + (rest * s) / slowSteps
        if (dt >= gap) break
        const st = stepState(prevState.fast, prevState.slow, dt, prevHoldUntil, prevT)
        push(prevT + dt, st.fast, st.slow)
      }
    }
    prevState = stepState(prevState.fast, prevState.slow, gap, prevHoldUntil, prevT)
    prevT = t1
  }
  for (; idx < dedup.length; idx++) {
    const e = dedup[idx]
    advance(e.t)
    push(e.t, prevState.fast, prevState.slow)
    push(e.t, e.fast, e.slow, e.kind, true)
    prevState = { fast: e.fast, slow: e.slow }
    prevT = e.t
    prevHoldUntil = e.holdUntil || 0
  }
  if (now > prevT) {
    advance(now)
    push(now, prevState.fast, prevState.slow)
  }
  return { from, to: now, points }
}

/** 展示文档 心情.md（只读展示，不参与注入） */
export function renderPadDoc(state, now = Date.now()) {
  const raw = normalizePadState(state, now)
  const s = decayPadState(raw, now)
  const e = padEmotion(s.fast)
  const slowE = padEmotion(s.slow)
  const warn = padWarning(s, now)
  const pendingLabel = pendingReleaseLabel(s.pendingRelease)
  const curLine = pendingLabel
    ? `${pendingLabel}（进行中 · 已完成 ${s.pendingRelease.rounds}/${PAD_RELEASE_ROUNDS} 轮）`
    : emotionLabelText(e)
  const signed = (n) => `${n >= 0 ? "+" : ""}${Number(n).toFixed(2)}`
  return [
    "<!-- 由情绪系统自动生成，只用于展示，请勿手动编辑；情绪通过 mood 工具与 inner 旁路维护。 -->",
    "# 心情",
    "",
    "## 当前情绪",
    `- ${curLine}`,
    `- PAD：愉悦 ${signed(s.fast.p)} · 唤醒 ${signed(s.fast.a)} · 掌控 ${signed(s.fast.d)}`,
    `- 背景：${emotionLabelText(slowE)}（PAD ${signed(s.slow.p)} · ${signed(s.slow.a)} · ${signed(s.slow.d)}）`,
    `- 最近更新：${fmtTime(raw.updatedAt)}`,
    `- 最近释放：${s.lastReleaseAt ? `${fmtTime(s.lastReleaseAt)}（累计 ${s.releaseCount || 0} 次）` : "无"}`,
    ...(warn ? [`- 状态：${warn}`] : []),
    "",
  ].join("\n")
}
