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
    // 支持无引号自闭合 <pad p=0.1 a=0.2 d=0.3/>：属性尾巴可能带 "/"
    const parsed = parseAttrs(matches[i][1].replace(/\/\s*$/, ""))
    if (parsed) return parsed
  }
  return null
}

/** 去掉正文里配对的结构标签（inner/pad）；行内未配对的字面提及保留 */
function cleanReplyText(text) {
  return String(text ?? "")
    .replace(/<inner\b[^>]*>[\s\S]*?<\/inner>/gi, "")
    .replace(/<pad\b[^>]*>[\s\S]*?<\/pad>/gi, "")
    .replace(/<pad\b\s+[^>]*\/?>/gi, "") // 只清带属性的 pad 标签；裸 <pad> 字面提及保留
    .trim()
}

/**
 * 从一条 assistant 文本里提取可展示内容；结构化输出必须以 <inner>/<reply> 开头，普通文本原样返回。
 * 规则：
 * - 开头连续的 <inner>…</inner> 是内心（只用于取 pad，绝不展示）；开头 <inner> 未闭合一律返回空，防泄露。
 * - 有完整 <reply>…</reply> 块时：按顺序收集、逐块清理后换行拼接（桥接按换行拆成多条 QQ 气泡）；空块忽略，全空返回空。
 * - 没有 reply 块时：用 inner 之后的正文区（多行保留）；若去掉已闭合 inner 后仍出现行首 <inner>（未闭合）→ 返回空防泄露；
 *   若正文以未闭合的 <reply…> 开头，只剥掉这个开标签。
 * - 行内字面提到 <inner>/<reply>（例如在讨论标签名）按普通文字保留，不再误判未闭合。
 */
export function parseStructuredReply(text) {
  const raw = String(text ?? "")
  let trimmed = raw.trim()
  // 兼容模型把结构化输出包进 Markdown 代码围栏
  const fenceRe = new RegExp("^" + String.fromCharCode(96, 96, 96) + "[A-Za-z0-9_-]*\\s*\\r?\\n([\\s\\S]*?)\\r?\\n?" + String.fromCharCode(96, 96, 96) + "\\s*$")
  const fence = trimmed.match(fenceRe)
  if (fence && /^<(?:inner|reply)\b/i.test(fence[1].trim())) trimmed = fence[1].trim()
  const startsInner = /^<inner\b/i.test(trimmed)
  const startsReply = /^<reply\b/i.test(trimmed)
  if (!startsInner && !startsReply) {
    return { reply: trimmed, pad: null, structured: false }
  }
  let rest = trimmed
  const innerContents = []
  const pickPad = () => {
    for (let i = innerContents.length - 1; i >= 0; i--) {
      const p = parsePadTag(innerContents[i])
      if (p) return p
    }
    return null
  }
  if (startsInner) {
    // 逐个消费开头的完整 <inner>…</inner>；开头第一个 inner 没闭合 → 安全返回空
    while (/^\s*<inner\b/i.test(rest)) {
      const m = rest.match(/^\s*<inner\b[^>]*>([\s\S]*?)<\/inner>/i)
      if (!m) return { reply: "", pad: pickPad(), structured: true }
      innerContents.push(m[1])
      rest = rest.slice(m[0].length)
    }
  }
  // pad 只从已闭合 inner 里取（多个取最后一个合法值）；没有 inner 时只认 <reply> 之前的前缀
  let pad = pickPad()
  if (!pad && !innerContents.length) {
    const ri = rest.search(/<reply\b/i)
    pad = parsePadTag(ri >= 0 ? rest.slice(0, ri) : rest)
  }
  const blocks = [...rest.matchAll(/<reply\b[^>]*>([\s\S]*?)<\/reply>/gi)]
  let reply = ""
  if (blocks.length) {
    // 有完整 reply 块：只取块内内容（忽略块外的任何东西），按顺序换行拼接；空块丢弃，全空则 reply 为空
    reply = blocks.map((m) => cleanReplyText(m[1])).filter(Boolean).join("\n")
  } else {
    // 无完整 reply 块：取 inner 之后的正文区
    let body = rest.replace(/<inner\b[^>]*>[\s\S]*?<\/inner>/gi, "")
    // 去掉已闭合 inner 后仍有行首 <inner>（未闭合结构段）→ 安全返回空（保留已解析的 pad）
    if (/(^|\n)\s*<inner\b/i.test(body)) return { reply: "", pad, structured: true }
    // 以未闭合 <reply> 开头：只剥掉这个结构开标签，保留后面的正文
    body = body.replace(/^\s*<reply\b[^>]*>/i, "")
    reply = cleanReplyText(body)
  }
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
