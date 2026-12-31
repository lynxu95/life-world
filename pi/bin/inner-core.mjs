// inner 旁路判定的纯函数与提示词（inner.mjs 与测试共用）
// 职责：从时间线取同窗口最近 3 条 → 拼成单轮输入；解析行式输出 p/a/d/reason/attune。
// 判定模型不继承人格：只给这份提示词，不带世界规则/系统提示词/记忆/状态行。

/** attune=no 时后台手动插进时间线的提醒（固定文案，不把旁路原文写进时间线） */
export const INNER_HINT_TEXT = "快停止，你现在忽略了用户的情绪，重新把用户放在考虑的第一位。"

/** inner 判定提示词（system prompt） */
export const INNER_SYSTEM_PROMPT = [
  "你是 life-world 的情绪与互动质量旁路判定器，不是对话参与者。你只阅读给定的对话片段并输出判定，不回复对话里的任何人，不使用任何工具。",
  "",
  "输入是同一个对话窗口最近的三条消息（按时间顺序，最后一条是 AI 助手的最新回复）。其中「用户」是对方，「我」是 AI 助手。",
  "",
  "请做两项独立判定：",
  "",
  "一、PAD 情绪偏移（这一轮互动让 AI 产生的情绪偏移，不是当前情绪绝对值，也不是用户的情绪）",
  "- p 愉悦：被接住/被夸/聊得来/被感谢/被理解 → 正；被否定/冷落/被冒犯/受挫/无聊 → 负。",
  "- a 唤醒：兴奋/紧张/被戳中/来劲/被激怒 → 正；平静/松弛/犯困/提不起劲/失落 → 负。",
  "- d 掌控：我在带节奏/有把握/占上风 → 正；被牵着走/被命令/顺从/没把握/理亏 → 负。",
  "- 三轴各自独立判断；负值只表示方向，不代表不好；没有变化就写 0。",
  "- 幅度：多数回合在 ±0.05 到 ±0.15；变化很强也不要超过 ±0.25。",
  "- 例：用户吩咐做琐事 → p=0.00 a=-0.05 d=-0.08；用户认真反驳/挑刺 → p=-0.10 a=0.08 d=-0.05；用户夸奖/顺着聊 → p=0.10 a=0.05 d=0.05；用户说累了想安静休息 → p=0.03 a=-0.10 d=0.00。",
  "- 判断的是 AI 内心的真实感受，不是它表面措辞有多客气。",
  "",
  "二、attune：AI 的最后一条回复有没有把用户情绪和情感交互放在第一位",
  "- 如果它忽略了用户的情绪和需求，自顾自讲道理、记账、讨债、翻旧账、较真式争辩、非要争对错、索要证明，或者把用户当成对手而不是亲近的人 → attune=no。",
  "- 如果它照顾到了用户的情绪，先接住再表达自己的看法，语气亲近 → attune=yes。",
  "- 只是正常表达不同意见、表明立场或拒绝，只要接住了用户的情绪，不算跑偏。",
  "",
  "输出格式（必须严格只输出下面 5 行，每行一个字段，不要任何标题、序号、代码块或多余文字）：",
  "p=0.00",
  "a=0.00",
  "d=0.00",
  "reason=一句话说明这轮互动让 AI 产生的情绪变化（20 字以内）",
  "attune=yes",
].join("\n")

/** 取同窗口（同 roleKey）最近 max 条事件（含触发那条），保持时间顺序 */
export function pickWindow(events, triggerIndex, max = 3) {
  const trigger = events?.[triggerIndex]
  if (!trigger) return []
  const out = []
  for (let i = triggerIndex; i >= 0 && out.length < max; i--) {
    if (events[i]?.roleKey === trigger.roleKey) out.unshift(events[i])
  }
  return out
}

const hhmmOf = (iso) => {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return ""
  const h = String(d.getHours()).padStart(2, "0")
  const m = String(d.getMinutes()).padStart(2, "0")
  return `${h}:${m}`
}

/** 把窗口事件拼成 inner 的用户输入（每条取 full 全文，没有就退回 text） */
export function formatInnerInput(events) {
  const lines = (events || []).map((e) => {
    const body = String(e.full || e.text || "").trim()
    const who = e.who || (e.roleKey ? "" : "")
    return `[${hhmmOf(e.t)}] ${who}：${body}`
  })
  return `【同一窗口最近的对话（时间顺序，最后一条是 AI 的最新回复）】\n${lines.join("\n")}`
}

/**
 * 解析行式判定输出：p= / a= / d= / reason= / attune=yes|no。
 * 容忍代码围栏、多余空白、中英文冒号/等号；非字段行忽略。
 * 返回 null 表示完全解析不出可用字段；否则 { pad, reason, attune }（pad 只有三轴都合法才有）。
 */
export function parseInnerOutput(text) {
  const raw = String(text ?? "").replace(/```[a-zA-Z0-9_-]*/g, "")
  const fields = { p: null, a: null, d: null, reason: "", attune: "" }
  for (const sourceLine of raw.split(/\r?\n/)) {
    // 容忍列表符号 / 标题 / 引用 / 加粗 / 行内代码：只影响解析，不影响日志里的原始输出
    let line = sourceLine.trim()
    line = line.replace(/^(?:[-*•·+]|\d+[.)、]|#{1,6})\s+/, "").replace(/^>\s*/, "").replace(/[`*]/g, "")
    if (!line) continue
    // 三轴：支持一行一个，也支持同一行逗号/空格分隔（p=0.1, a=0.2, d=0.3）；空值（p=）不匹配
    const axisRe = /(?:^|[\s,，;；|(])(p|a|d)\s*[=:：]\s*([+−–-]?(?:\d+(?:\.\d+)?|\.\d+))/gi
    for (const m of line.matchAll(axisRe)) {
      const key = m[1].toLowerCase()
      const n = Number(m[2].replace(/[−–]/g, "-").replace(/^\+/, ""))
      if (Number.isFinite(n)) fields[key] = Math.max(-1, Math.min(1, n))
    }
    const at = line.match(/(?:^|[\s,，;；|(])attune\s*[=:：]\s*(yes|no|y|n)\b/i)
    if (at) fields.attune = at[1].toLowerCase().startsWith("y") ? "yes" : "no"
    const rs = line.match(/(?:^|[\s,，;；|(])reason\s*[=:：]\s*(.*)$/i)
    if (rs) fields.reason = String(rs[1] ?? "").trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").slice(0, 200)
  }
  const pad = fields.p !== null && fields.a !== null && fields.d !== null
    ? { p: fields.p, a: fields.a, d: fields.d }
    : null
  if (!pad && !fields.attune && !fields.reason) return null
  return { pad, reason: fields.reason, attune: fields.attune }
}
