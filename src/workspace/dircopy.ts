import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isGitSegment } from './mergeback.js'
import { matchesSensitive } from './sensitive.js'

export interface CopyOptions {
  /** sensitive_patterns 加追加排除目录；命中的文件与目录不复制。 */
  patterns: string[]
  maxFileBytes: number
  /** 复制的文件总字节上限，超出整体失败。 */
  maxTotalBytes: number
}

export interface CopyResult {
  /** 没有复制的条目（目录以 / 结尾，带原因的在括号里）。 */
  skipped: string[]
  /** 已复制的普通文件：相对路径 → sha256，合回时用来判断新增与修改。 */
  baseline: Record<string, string>
}

const MiB = 1024 * 1024

/**
 * 把普通目录 src 复制成工作区 dest。不复制：任何层级的 .git 与 node_modules、命中敏感模式的文件与目录、
 * 符号链接（不跟随，也不复制）、特殊文件、大于单文件上限的文件。总量超限抛错。源目录是活的项目目录，
 * 其他进程可能在复制期间改它：文件用 O_NOFOLLOW 打开并核对 dev/ino 与 lstat 一致，读到的字节数才计入总量，
 * 换成链接或别的文件的条目跳过。
 */
export async function copyDirectory(src: string, dest: string, o: CopyOptions): Promise<CopyResult> {
  const skipped: string[] = []
  const baseline: Record<string, string> = {}
  let total = 0
  await mkdir(dest, { recursive: true })
  const walk = async (rel: string): Promise<void> => {
    const entries = (await readdir(rel === '' ? src : join(src, rel), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const ent of entries) {
      const relPath = rel === '' ? ent.name : rel + '/' + ent.name
      const st = await lstat(join(src, relPath)).catch(() => null)
      if (!st) continue
      if (st.isSymbolicLink()) { skipped.push(relPath + '（符号链接）'); continue }
      if (st.isDirectory()) {
        // 往来文件归档目录（门户写在源目录里）不属于项目内容，不复制进代理工作区。
        if (relPath === '.tmp/transfer') { skipped.push(relPath + '/'); continue }
        if (isGitSegment(ent.name) || ent.name.toLowerCase() === 'node_modules' || matchesSensitive(relPath + '/_', o.patterns)) { skipped.push(relPath + '/'); continue }
        await mkdir(join(dest, relPath), { recursive: true })
        await walk(relPath)
        continue
      }
      if (isGitSegment(ent.name) || matchesSensitive(relPath, o.patterns)) { skipped.push(relPath); continue }
      if (!st.isFile()) { skipped.push(relPath + '（特殊文件）'); continue }
      if (st.size > o.maxFileBytes) { skipped.push(relPath + '（超过单文件上限 ' + Math.floor(o.maxFileBytes / MiB) + ' MB）'); continue }
      let buf: Buffer
      try {
        const fh = await open(join(src, relPath), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const fst = await fh.stat()
          if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino) { skipped.push(relPath + '（复制时已变化）'); continue }
          buf = await fh.readFile()
        } finally { await fh.close() }
      } catch { skipped.push(relPath + '（复制时已变化）'); continue }
      if (buf.length > o.maxFileBytes) { skipped.push(relPath + '（超过单文件上限 ' + Math.floor(o.maxFileBytes / MiB) + ' MB）'); continue }
      total += buf.length
      if (total > o.maxTotalBytes) throw new Error('目录内容超过 ' + Math.floor(o.maxTotalBytes / MiB) + ' MB，请换一个更小的目录')
      await writeFile(join(dest, relPath), buf, { flag: 'wx', mode: st.mode & 0o111 ? 0o755 : 0o644 })
      baseline[relPath] = createHash('sha256').update(buf).digest('hex')
    }
  }
  await walk('')
  return { skipped, baseline }
}
