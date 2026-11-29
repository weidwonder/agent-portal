/**
 * 滑动窗口限频：同一个键在窗口内最多 limit 次。命中上限不记次数；键的时间戳清空后删除键，长期运行不积累已结束链接的条目。
 * now 由调用方给（用注入的时钟），测试可控。
 */
export interface WindowLimiter {
  /** 允许则记一次并返回 true；已满返回 false。 */
  hit(key: string, nowMs: number): boolean
  /** 丢弃某个键的记录。 */
  forget(key: string): void
}

export function createWindowLimiter(limit: number, windowMs: number): WindowLimiter {
  const hits = new Map<string, number[]>()
  return {
    hit(key, nowMs) {
      const times = (hits.get(key) ?? []).filter((t) => t > nowMs - windowMs)
      if (times.length >= limit) { hits.set(key, times); return false }
      times.push(nowMs)
      hits.set(key, times)
      return true
    },
    forget(key) { hits.delete(key) },
  }
}
