import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { LinkId } from '../types/link.js'

export interface PortAllocator {
  /** 池内最小空闲端口；同一链接重复申请返回已占用的那个。池满抛错。 */
  allocate(id: LinkId): number
  /** 释放该链接占用的端口；未持有则无操作。 */
  release(id: LinkId): void
}

/**
 * 预览端口分配。占用表在 <data>/ports.json（端口 → 链接 id），每次变更同步原子写，
 * 重启后沿用。接口是同步的：读-改-写在同一个同步段内完成，进程内不会交错。
 * 池外的旧占用不参与分配，保持原样直到所属链接释放。
 */
export function createPortAllocator(dataDir: string, range: { from: number; to: number }): PortAllocator {
  const file = join(dataDir, 'ports.json')
  const read = (): Record<string, LinkId> => {
    try { return JSON.parse(readFileSync(file, 'utf8')) as Record<string, LinkId> } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw e
    }
  }
  const write = (t: Record<string, LinkId>): void => {
    mkdirSync(dataDir, { recursive: true })
    const tmp = join(dataDir, '.ports.' + randomBytes(4).toString('hex') + '.tmp')
    writeFileSync(tmp, JSON.stringify(t, null, 2) + '\n')
    renameSync(tmp, file)
  }
  return {
    allocate(id) {
      const table = read()
      for (const [port, owner] of Object.entries(table)) if (owner === id) return Number(port)
      for (let p = range.from; p <= range.to; p++) {
        if (table[String(p)] === undefined) {
          table[String(p)] = id
          write(table)
          return p
        }
      }
      throw new Error('port pool exhausted')
    },
    release(id) {
      const table = read()
      const mine = Object.keys(table).filter((p) => table[p] === id)
      if (mine.length === 0) return
      for (const p of mine) delete table[p]
      write(table)
    },
  }
}
