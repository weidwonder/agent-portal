import type { Clock } from '../../src/util/clock.js'

interface Timer { id: number; due: number; fn: () => void }
const flush = (): Promise<void> => new Promise((r) => { setImmediate(r) })

/** 假时钟：时间只在 advance 时前进；定时器按到点顺序触发，回调里新设的定时器在同一次 advance 内也会到点。 */
export class FakeClock implements Clock {
  private t: number
  private timers: Timer[] = []
  private seq = 0
  constructor(start: Date = new Date('2026-01-01T00:00:00Z')) { this.t = start.getTime() }

  now(): Date { return new Date(this.t) }
  sleep(ms: number): Promise<void> { return new Promise((r) => { this.setTimer(r, ms) }) }
  setTimer(fn: () => void, ms: number): () => void {
    const id = ++this.seq
    this.timers.push({ id, due: this.t + Math.max(0, ms), fn })
    return () => { this.timers = this.timers.filter((x) => x.id !== id) }
  }
  /** 推进 ms 毫秒，沿途到点的定时器依次触发，每个回调后让出一次事件循环让后续异步逻辑跑完。 */
  async advance(ms: number): Promise<void> {
    const target = this.t + ms
    await flush()
    for (;;) {
      const next = this.timers.filter((x) => x.due <= target).sort((a, b) => a.due - b.due || a.id - b.id)[0]
      if (!next) break
      this.timers = this.timers.filter((x) => x.id !== next.id)
      this.t = Math.max(this.t, next.due)
      next.fn()
      await flush()
    }
    this.t = target
    await flush()
  }
}
