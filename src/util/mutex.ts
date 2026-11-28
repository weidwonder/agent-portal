import type { LinkId } from '../types/link.js'

const tails = new Map<LinkId, Promise<void>>()

/**
 * 每链接一把进程内互斥锁：同一链接的临界区按到达顺序串行，不同链接并行。
 * 不可重入——临界区内再对同一链接调用 withLink 会死锁。临界区抛错时锁照常释放。
 */
export function withLink<T>(id: LinkId, fn: () => Promise<T>): Promise<T> {
  const prev = tails.get(id) ?? Promise.resolve()
  const run = prev.then(fn)
  const tail = run.then(() => {}, () => {})
  tails.set(id, tail)
  void tail.then(() => { if (tails.get(id) === tail) tails.delete(id) })
  return run
}
