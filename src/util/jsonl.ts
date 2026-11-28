import { appendFile, mkdir, open, readFile, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { atomicWriteText } from './atomic.js'

const chains = new Map<string, Promise<unknown>>()

/** 同一路径的写入按调用顺序串行，不同 JsonlFile 实例指向同一文件时也一样。 */
function serial<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(path) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const tail = next.catch(() => {})
  chains.set(path, tail)
  void tail.then(() => { if (chains.get(path) === tail) chains.delete(path) })
  return next
}

/**
 * JSONL 追加文件。读取时丢弃最后一行不完整的记录（崩溃留下的半行）；中间行损坏抛错。
 * 追加前先截掉不完整的尾行，新记录不会被拼进坏行。
 */
export class JsonlFile<T> {
  constructor(readonly path: string) {}

  append(value: T): Promise<void> {
    const line = JSON.stringify(value) + '\n'
    return serial(this.path, async () => {
      await mkdir(dirname(this.path), { recursive: true })
      await this.truncateIncompleteTail()
      await appendFile(this.path, line)
    })
  }

  async readAll(): Promise<T[]> {
    let text: string
    try {
      text = await readFile(this.path, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw e
    }
    const parts = text.split('\n')
    const tail = parts.pop() ?? '' // 末尾换行之后的残片；正常文件为空串
    const out: T[] = parts.filter((l) => l !== '').map((l) => JSON.parse(l) as T)
    if (tail !== '') {
      try { out.push(JSON.parse(tail) as T) } catch { /* 不完整的尾行 */ }
    }
    return out
  }

  /** 整体替换内容（用于容量裁剪）。 */
  rewrite(values: T[]): Promise<void> {
    return serial(this.path, async () => {
      await mkdir(dirname(this.path), { recursive: true })
      await atomicWriteText(this.path, values.map((v) => JSON.stringify(v) + '\n').join(''))
    })
  }

  private async truncateIncompleteTail(): Promise<void> {
    let size: number
    try { size = (await stat(this.path)).size } catch { return }
    if (size === 0) return
    const fh = await open(this.path, 'r+')
    try {
      const last = Buffer.alloc(1)
      await fh.read(last, 0, 1, size - 1)
      if (last[0] === 0x0a) return
      const buf = await readFile(this.path)
      const cut = buf.lastIndexOf(0x0a) + 1 // 无换行则为 0：整份都是半行
      await fh.truncate(cut)
    } finally {
      await fh.close()
    }
  }
}
