/** 时间一律经 Clock 注入；核心 MUST NOT 直接用 Date.now()。 */
export interface Clock {
  now(): Date
  sleep(ms: number): Promise<void>
  /** 到点执行一次；返回取消函数。 */
  setTimer(fn: () => void, ms: number): () => void
}

export const systemClock: Clock = {
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms) }),
  setTimer(fn, ms) {
    const t = setTimeout(fn, ms)
    return () => { clearTimeout(t) }
  },
}

/** 本地日期 YYYY-MM-DD；用量计数按它跨日清零。 */
export function localDate(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}
