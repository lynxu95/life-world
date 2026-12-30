// 结构化回复解析：模型输出 <inner>…<pad …>…</inner><reply>…</reply>。
// 对外只发送 reply，inner / pad 不展示；同时供扩展解析 PAD 偏移。
// 注意：未闭合的 <inner> 绝不把内容当正文返回，避免内心泄露；普通文本里提到的标签原样保留。

function parseAttrs(attrText) {
  const attrs = {}
  for (const a of String(attrText || "").matchAll(/([pad])\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const key = a[1].toLowerCase()
    const raw = String(a[2] ?? a[3] ?? a[4] ?? "").trim()
    const isPct = /%\s*$/.test(raw)
    const val = Number(raw.replace(/%\s*$/, ""))
    if (Number.isFinite(val)) attrs[key] = isPct ? val / 100 : val
  }
  if (!["p", "a", "d"].every((k) => Number.isFinite(attrs[k]))) return null
  const clamp1 = (n) => Math.max(-1, Math.min(1, n))
  return { p: clamp1(attrs.p), a: clamp1(attrs.a), d: clamp1(attrs.d) }
}

/** 解析 <pad p="..." a="..." d="..."> 属性（顺序不限；多个 pad 取最后一个合法值；越界值夹到 -1~1） */
export function parsePadTag(text) {
  const raw = String(text ?? "")
  const matches = [...raw.matchAll(/<pad\b([^>]*)>/gi)]
  for (let i = matches.length - 1; i >= 0; i--) {
    const parsed = parseAttrs(matches[i][1])
    if (parsed) return parsed
  }
  return null
}

/** 从一条 assistant 文本里提取可展示内容；结构化输出必须以 <inner>/<reply> 开头，普通文本原样返回 */
export function parseStructuredReply(text) {
  const raw = String(text ?? "")
  if (!/^<(?:inner|reply)\b/i.test(raw.trim())) {
    return { reply: raw.trim(), pad: null, structured: false }
  }
  // pad 只认已闭合 <inner> 里的；没有 inner 时只认 <reply> 之前的前缀，避免 reply 里复述的标签被计入
  const innerBlocks = [...raw.matchAll(/<inner\b[^>]*>([\s\S]*?)<\/inner>/gi)]
  let pad = null
  for (let i = innerBlocks.length - 1; i >= 0 && !pad; i--) pad = parsePadTag(innerBlocks[i][1])
  if (!pad && !/<inner\b/i.test(raw)) {
    const ri = raw.search(/<reply\b/i)
    pad = parsePadTag(ri >= 0 ? raw.slice(0, ri) : raw)
  }
  const replies = [...raw.matchAll(/<reply\b[^>]*>([\s\S]*?)<\/reply>/gi)]
  let reply = ""
  if (replies.length) {
    reply = replies[replies.length - 1][1]
  } else if (/<inner\b/i.test(raw)) {
    // 有 inner 却没有 reply：只有 inner 全部闭合时才取最后一个 </inner> 之后的外部文本；
    // 只要存在未闭合的 inner（被截断、或重复输出第二段），就返回空，绝不把内心当正文发出去。
    const opens = (raw.match(/<inner\b/gi) || []).length
    const closed = [...raw.matchAll(/<\/inner>/gi)]
    if (closed.length && opens === closed.length) {
      const last = closed[closed.length - 1]
      reply = raw.slice((last.index ?? 0) + last[0].length)
    }
  } else {
    reply = raw
  }
  reply = reply
    .replace(/<inner\b[^>]*>[\s\S]*?<\/inner>/gi, "")
    .replace(/<pad\b[^>]*>[\s\S]*?<\/pad>/gi, "")
    .replace(/<pad\b[^>]*\/?>/gi, "")
    .replace(/<\/?reply\b[^>]*>/gi, "")
    .replace(/<\/?inner\b[^>]*>/gi, "")
    .trim()
  return { reply, pad, structured: true }
}

export function visibleReply(text) {
  return parseStructuredReply(text).reply
}

/** CLI/home 的 PAD 上报：只认正文末尾连续成串的 <pad …>…</pad> / <pad …/>，正文中间的标签原样保留 */
export function parsePadOnlyReply(text) {
  const raw = String(text ?? "")
  let end = raw.length
  let pad = null
  while (true) {
    const body = raw.slice(0, end).replace(/\s+$/, "")
    if (!body) break
    const opens = [...body.matchAll(/<pad\b[^>]*>/gi)]
    if (!opens.length) break
    const last = opens[opens.length - 1]
    const seg = body.slice(last.index)
    let attrs = null
    const paired = seg.match(/^<pad\b([^>]*)>([\s\S]*?)<\/pad>$/i)
    if (paired) attrs = parseAttrs(paired[1])
    else {
      // 自闭合必须显式带 "/>"：裸开标签（截断/漏闭合）不能当合法 pad 吞掉
      const single = seg.match(/^<pad\b([^>]*?)\s*\/>$/i)
      if (single) attrs = parseAttrs(single[1])
    }
    if (!attrs) break
    if (!pad) pad = attrs
    end = last.index
  }
  if (!pad) return { reply: raw.trim(), pad: null, structured: false }
  return { reply: raw.slice(0, end).replace(/\s+$/, ""), pad, structured: true }
}
