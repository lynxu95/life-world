/**
 * 看板「正在忙」的起点计算。
 *
 * 桥接每 2 秒重写一次 busy-qq.json；起点必须记在桥接内存里、只定一次，
 * 否则私聊在缓冲/复核/压缩上下文这些「还没开跑」的阶段会每次拿当前时间当起点，
 * 看板秒表永远停在 0～2 秒。
 */

/**
 * @param prev 上一次算出来的起点（0 表示之前不忙）
 * @param s.running pi 这一轮是否在跑
 * @param s.privateBusy 私聊是否在处理（含缓冲/复核）
 * @param s.compacting 是否在自动压缩上下文
 * @param s.turnStartedAt 这一轮的起点（pi 的 agent_start）
 * @param s.compactStartedAt 压缩开始时间
 */
export function busyState(prev, s) {
  const now = Number(s.now) || Date.now()
  const busy = !!(s.running || s.privateBusy || s.compacting)
  if (!busy) return { busy: false, since: 0, phase: null }
  // 上一轮的 turnStartedAt 可能还留着：只有这一轮真在跑时才拿它当起点
  const since = Number(prev) > 0
    ? Number(prev)
    : (s.running && Number(s.turnStartedAt) > 0)
      ? Number(s.turnStartedAt)
      // 只有正在压缩才用压缩起点；上一次压缩留下的旧时间不能串到下一次忙周期
      : (s.compacting && Number(s.compactStartedAt) > 0)
        ? Number(s.compactStartedAt)
        : now
  return { busy: true, since, phase: !s.running && s.compacting ? "compaction" : null }
}
