// PAD 情绪状态（纯函数，扩展 / 看板 / 测试共用）
// P=愉悦 A=唤醒 D=掌控，范围 -1~1。
// 展示强度取最大轴绝对值（含负向低落/不安）；释放警示只看正向峰值 max(P,A,D,0)：
// 到 80% 提示沉沦想释放，到 90% 提示立刻触发释放场景；负向情绪不会触发释放警示。

export const PAD_VERSION = 2
export const PAD_WARN = 0.8
export const PAD_CRITICAL = 0.9
export const PAD_RELEASE_KEEP = 0.4 // 释放 60% 当前值 → 保留 40%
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

export function padEmotion(pad) {
  const p = Number(pad?.p) || 0, a = Number(pad?.a) || 0, d = Number(pad?.d) || 0
  const intensity = padIntensity({ p, a, d })
  const percent = Math.round(intensity * 100)
  let label = "平静"
  if (intensity >= 0.15) {
    if (p >= 0.15) {
      if (a >= 0.2) label = d >= 0.25 ? "得意" : "兴奋"
      else if (a <= -0.15) label = "放松"
      else label = "开心"
    } else if (p <= -0.15) {
      if (a >= 0.2) label = d >= 0.15 ? "生气" : "焦躁"
      else if (a <= -0.15) label = "低落"
      else label = d >= 0.15 ? "烦躁" : "委屈"
    } else if (a >= 0.3) label = "警觉"
    else if (a <= -0.3) label = "安静"
    else if (d >= 0.35) label = "笃定"
    else if (d <= -0.35) label = "不安"
    if (label === "平静") label = "微动"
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

/** 情绪释放：当前各轴数值释放 60%（保留 40%） */
export function releasePadState(state, now = Date.now()) {
  const s = decayPadState(state, now)
  return {
    ...s,
    pad: {
      p: round4(s.pad.p * PAD_RELEASE_KEEP),
      a: round4(s.pad.a * PAD_RELEASE_KEEP),
      d: round4(s.pad.d * PAD_RELEASE_KEEP),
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
