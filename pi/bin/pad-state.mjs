// PAD 情绪状态（纯函数，扩展 / 看板 / 测试共用）
// P=愉悦 A=唤醒 D=掌控，范围 -1~1。
// 展示强度取最大轴绝对值（含负向低落/不安）；释放警示只看正向峰值 max(P,A,D,0)：
// 到 80% 提示沉沦想释放，到 90% 提示立刻触发释放场景；负向情绪不会触发释放警示。

export const PAD_VERSION = 2
export const PAD_WARN = 0.8
export const PAD_CRITICAL = 0.9
export const PAD_RELEASE_KEEP = { p: 0.4, a: 0.1, d: 0.6 } // 释放：P 释放 60% / A 释放 90% / D 释放 40%（保留 40% / 10% / 60%）
export const PAD_STEP_LIMIT = 0.25 // 单轮偏移上限，防情绪瞬移
export const PAD_HALF_LIFE_MS = 30 * 60_000 // 30 分钟衰减一半
export const PAD_RELEASE_COOLDOWN_MS = 5 * 60_000
export const PAD_WARN_TEXT = "有些沉沦，想要释放"
export const PAD_CRITICAL_TEXT = "已到临界，立刻触发释放场景"

const clamp = (n, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, Number.isFinite(n) ? n : 0))
const round4 = (n) => Math.round(n * 10000) / 10000

export function emptyPadState(now = Date.now()) {
  return { version: PAD_VERSION, pad: { p: 0, a: 0, d: 0 }, updatedAt: new Date(now).toISOString(), lastReleaseAt: null, releaseCount: 0 }
}

export function normalizePadState(raw, now = Date.now()) {
  const base = emptyPadState(now)
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base
  const src = raw.pad && typeof raw.pad === "object" && !Array.isArray(raw.pad) ? raw.pad : {}
  const p = clamp(Number(src.p) || 0), a = clamp(Number(src.a) || 0), d = clamp(Number(src.d) || 0)
  const updated = Date.parse(String(raw.updatedAt || ""))
  const released = Date.parse(String(raw.lastReleaseAt || ""))
  return {
    version: PAD_VERSION,
    pad: { p: round4(p), a: round4(a), d: round4(d) },
    updatedAt: Number.isFinite(updated) ? new Date(updated).toISOString() : base.updatedAt,
    lastReleaseAt: Number.isFinite(released) ? new Date(released).toISOString() : null,
    releaseCount: Math.max(0, Math.floor(Number(raw.releaseCount) || 0)),
  }
}

/** 随时间往 0 衰减；返回新状态（不修改入参） */
export function decayPadState(state, now = Date.now()) {
  const s = normalizePadState(state, now)
  const from = Date.parse(s.updatedAt)
  const elapsed = Number.isFinite(from) ? Math.max(0, now - from) : 0
  if (elapsed <= 0) return { ...s, updatedAt: new Date(now).toISOString() }
  const factor = Math.pow(0.5, elapsed / PAD_HALF_LIFE_MS)
  return {
    ...s,
    pad: { p: round4(s.pad.p * factor), a: round4(s.pad.a * factor), d: round4(s.pad.d * factor) },
    updatedAt: new Date(now).toISOString(),
  }
}

export function padIntensity(pad) {
  const p = Number(pad?.p) || 0, a = Number(pad?.a) || 0, d = Number(pad?.d) || 0
  return Math.max(Math.abs(p), Math.abs(a), Math.abs(d))
}

/** 后台算法：PAD 向量 → 情绪标签 + 强度等级（只注入自然语言，不暴露数值） */
export function padTriggerIntensity(pad) {
  const p = Number(pad?.p) || 0, a = Number(pad?.a) || 0, d = Number(pad?.d) || 0
  return Math.max(p, a, d, 0)
}

export function padReleaseCooldownRemaining(state, now = Date.now()) {
  const last = Date.parse(String(state?.lastReleaseAt || ""))
  if (!Number.isFinite(last)) return 0
  return Math.max(0, PAD_RELEASE_COOLDOWN_MS - (now - last))
}

// PAD 情绪词坐标表：8 个象限的经典 PAD 情绪（Mehrabian） + 常用细分情绪词。
// 坐标是 [-1,1] 的 P/A/D 中心点；周围按最近邻匹配，强度另由 level 表示。
export const PAD_EMOTION_LABELS = [
  // +P +A（愉悦 · 高唤醒）
  { label: "开心", p: 0.55, a: 0.30, d: 0.20 },
  { label: "兴奋", p: 0.50, a: 0.75, d: 0.20 },
  { label: "得意", p: 0.50, a: 0.45, d: 0.65 },
  { label: "自豪", p: 0.55, a: 0.25, d: 0.60 },
  { label: "期待", p: 0.40, a: 0.55, d: 0.15 },
  { label: "好奇", p: 0.18, a: 0.60, d: 0.02 },
  { label: "惊喜", p: 0.55, a: 0.70, d: -0.15 },
  { label: "感动", p: 0.55, a: 0.35, d: -0.15 },
  { label: "依赖", p: 0.45, a: 0.25, d: -0.50 },
  { label: "思念", p: 0.25, a: 0.15, d: -0.35 },
  // +P -A（愉悦 · 低唤醒）
  { label: "满足", p: 0.55, a: -0.15, d: 0.35 },
  { label: "放松", p: 0.45, a: -0.45, d: 0.15 },
  { label: "安心", p: 0.35, a: -0.25, d: 0.20 },
  { label: "温柔", p: 0.45, a: -0.15, d: -0.30 },
  // -P +A（不悦 · 高唤醒）
  { label: "生气", p: -0.55, a: 0.65, d: 0.45 },
  { label: "愤怒", p: -0.72, a: 0.82, d: 0.58 },
  { label: "烦躁", p: -0.40, a: 0.45, d: 0.20 },
  { label: "厌恶", p: -0.65, a: 0.30, d: 0.30 },
  { label: "轻蔑", p: -0.45, a: 0.15, d: 0.55 },
  { label: "嫉妒", p: -0.60, a: 0.30, d: -0.20 },
  { label: "焦虑", p: -0.35, a: 0.65, d: -0.45 },
  { label: "紧张", p: -0.20, a: 0.65, d: -0.25 },
  { label: "害怕", p: -0.55, a: 0.75, d: -0.60 },
  { label: "不安", p: -0.20, a: 0.35, d: -0.45 },
  { label: "委屈", p: -0.45, a: 0.15, d: -0.40 },
  { label: "羞耻", p: -0.50, a: 0.35, d: -0.55 },
  { label: "愧疚", p: -0.40, a: 0.20, d: -0.15 },
  // -P -A（不悦 · 低唤醒）
  { label: "难过", p: -0.55, a: -0.35, d: -0.35 },
  { label: "悲伤", p: -0.70, a: -0.45, d: -0.50 },
  { label: "低落", p: -0.40, a: -0.45, d: -0.25 },
  { label: "失望", p: -0.55, a: -0.08, d: -0.12 },
  { label: "孤独", p: -0.55, a: -0.10, d: -0.45 },
  { label: "无助", p: -0.35, a: -0.05, d: -0.60 },
  { label: "厌倦", p: -0.30, a: -0.40, d: -0.05 },
  { label: "无聊", p: -0.20, a: -0.55, d: 0.05 },
  { label: "疲惫", p: -0.20, a: -0.50, d: -0.25 },
  { label: "麻木", p: -0.25, a: -0.35, d: 0.15 },
  { label: "冷漠", p: -0.10, a: -0.30, d: 0.35 },
  // 中性 P（唤醒 / 掌控主导）
  { label: "专注", p: 0.10, a: 0.40, d: 0.35 },
  { label: "警觉", p: 0.00, a: 0.65, d: 0.10 },
  { label: "安静", p: 0.00, a: -0.45, d: 0.00 },
  { label: "笃定", p: 0.15, a: 0.10, d: 0.55 },
  { label: "迷茫", p: -0.10, a: 0.15, d: -0.45 },
  { label: "害羞", p: 0.10, a: 0.35, d: -0.35 },
  { label: "敬畏", p: 0.05, a: 0.60, d: -0.45 },
]

const clampAxis = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(-1, Math.min(1, n)) : 0
}

export function padEmotion(pad) {
  const p = clampAxis(pad?.p), a = clampAxis(pad?.a), d = clampAxis(pad?.d)
  const intensity = padIntensity({ p, a, d })
  const percent = Math.round(intensity * 100)
  let label = "平静"
  if (intensity >= 0.15) {
    // 连续最近邻：按当前强度等比缩放每个情绪中心点（最多缩到中心本身）。
    // 弱强度时主要看情绪方向，强度上来后平滑过渡到绝对坐标，不在阈值处跳变。
    let best = "平静"
    let bestDist = Infinity
    for (const e of PAD_EMOTION_LABELS) {
      const eInt = Math.max(Math.abs(e.p), Math.abs(e.a), Math.abs(e.d))
      const k = eInt > 0 ? Math.min(1, intensity / eInt) : 0
      const dp = p - e.p * k, da = a - e.a * k, dd = d - e.d * k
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

/** 80% / 90% 提示文案；释放后冷却期内不重复报 90% 临界 */
export function padWarning(state, now = Date.now()) {
  const s = decayPadState(state, now)
  const hi = padTriggerIntensity(s.pad)
  const cooling = padReleaseCooldownRemaining(s, now) > 0
  if (hi >= PAD_CRITICAL && !cooling) return PAD_CRITICAL_TEXT
  if (hi >= PAD_WARN) return PAD_WARN_TEXT
  return ""
}

/** 应用模型上报的 p/a/d 偏移：先衰减，再限幅相加 */
export function applyPadDelta(state, delta, now = Date.now()) {
  const s = decayPadState(state, now)
  if (!delta || typeof delta !== "object") return s
  const lim = PAD_STEP_LIMIT
  const dp = clamp(Number(delta.p) || 0, -lim, lim)
  const da = clamp(Number(delta.a) || 0, -lim, lim)
  const dd = clamp(Number(delta.d) || 0, -lim, lim)
  return {
    ...s,
    pad: {
      p: round4(clamp(s.pad.p + dp)),
      a: round4(clamp(s.pad.a + da)),
      d: round4(clamp(s.pad.d + dd)),
    },
    updatedAt: new Date(now).toISOString(),
  }
}

/** 情绪释放：P 愉悦释放 60%（留 40%）、A 唤醒释放 90%（留 10%）、D 掌控释放 40%（留 60%） */
export function releasePadState(state, now = Date.now()) {
  const s = decayPadState(state, now)
  return {
    ...s,
    pad: {
      p: round4(s.pad.p * PAD_RELEASE_KEEP.p),
      a: round4(s.pad.a * PAD_RELEASE_KEEP.a),
      d: round4(s.pad.d * PAD_RELEASE_KEEP.d),
    },
    lastReleaseAt: new Date(now).toISOString(),
    releaseCount: (s.releaseCount || 0) + 1,
    updatedAt: new Date(now).toISOString(),
  }
}

function fmtTime(iso) {
  const ms = Date.parse(String(iso || ""))
  if (!Number.isFinite(ms)) return "无"
  try { return new Date(ms).toLocaleString("zh-CN", { hour12: false }) } catch { return new Date(ms).toISOString() }
}

/** 把事件历史（应用/释放后的状态点）展开成时间窗内的衰减轨迹，供看板 3D 折线图使用 */
export function buildPadSeries(events, { hours = 24, now = Date.now() } = {}) {
  const span = Math.max(1, Number(hours) || 24) * 3600_000
  const from = now - span
  const list = []
  for (const e of Array.isArray(events) ? events : []) {
    const t = Date.parse(String(e?.t || ""))
    if (!Number.isFinite(t) || t > now) continue
    const pad = {
      p: round4(clamp(Number(e?.pad?.p) || 0)),
      a: round4(clamp(Number(e?.pad?.a) || 0)),
      d: round4(clamp(Number(e?.pad?.d) || 0)),
    }
    list.push({ t, pad, kind: typeof e?.kind === "string" ? e.kind : "" })
  }
  list.sort((x, y) => x.t - y.t)
  const dedup = []
  for (const e of list) {
    if (dedup.length && dedup[dedup.length - 1].t === e.t) dedup[dedup.length - 1] = e
    else dedup.push(e)
  }
  const decayed = (pad, ms) => {
    const f = Math.pow(0.5, Math.max(0, ms) / PAD_HALF_LIFE_MS)
    return { p: round4(pad.p * f), a: round4(pad.a * f), d: round4(pad.d * f) }
  }
  const points = []
  const push = (t, pad, kind = "", ev = false) => {
    points.push({
      t: new Date(t).toISOString(), p: pad.p, a: pad.a, d: pad.d,
      label: padEmotion(pad).label, ...(kind ? { kind } : {}), ...(ev ? { ev: true } : {}),
    })
  }
  let idx = 0
  let startPad = { p: 0, a: 0, d: 0 }
  let startKind = ""
  let startEv = false
  while (idx < dedup.length && dedup[idx].t <= from) {
    const e = dedup[idx]
    startPad = decayed(e.pad, from - e.t)
    startKind = e.t === from ? e.kind : ""
    startEv = e.t === from
    idx++
  }
  push(from, startPad, startKind, startEv)
  let prevT = from
  let prevPad = startPad
  // 按半衰期自适应细分：约每 7.5 分钟一点；超过 3 小时衰减已很接近 0，后面只补端点
  const advance = (t1) => {
    const gap = t1 - prevT
    if (gap <= 0) return
    const detailed = Math.min(gap, PAD_HALF_LIFE_MS * 6)
    const steps = Math.max(1, Math.min(48, Math.ceil(detailed / (PAD_HALF_LIFE_MS / 4))))
    for (let s = 1; s <= steps; s++) {
      const dt = (detailed * s) / steps
      if (dt >= gap) break
      push(prevT + dt, decayed(prevPad, dt))
    }
    prevPad = decayed(prevPad, gap)
    prevT = t1
  }
  for (; idx < dedup.length; idx++) {
    const e = dedup[idx]
    advance(e.t)
    push(e.t, prevPad)
    push(e.t, e.pad, e.kind, true)
    prevT = e.t
    prevPad = e.pad
  }
  if (now > prevT) {
    advance(now)
    push(now, prevPad)
  }
  return { from, to: now, points }
}

/** 展示文档 心情.md（只读展示，不参与注入） */
export function renderPadDoc(state, now = Date.now()) {
  const raw = normalizePadState(state, now)
  const s = decayPadState(raw, now)
  const e = padEmotion(s.pad)
  const warn = padWarning(s, now)
  const signed = (n) => `${n >= 0 ? "+" : ""}${Number(n).toFixed(2)}`
  return [
    "<!-- 由情绪系统自动生成，只用于展示，请勿手动编辑；情绪通过 mood 工具与结构化输出维护。 -->",
    "# 心情",
    "",
    "## 当前情绪",
    `- ${emotionLabelText(e)}`,
    `- PAD：愉悦 ${signed(s.pad.p)} · 唤醒 ${signed(s.pad.a)} · 掌控 ${signed(s.pad.d)}`,
    `- 最近更新：${fmtTime(raw.updatedAt)}`,
    `- 最近释放：${s.lastReleaseAt ? `${fmtTime(s.lastReleaseAt)}（累计 ${s.releaseCount || 0} 次）` : "无"}`,
    ...(warn ? [`- 状态：${warn}`] : []),
    "",
  ].join("\n")
}
