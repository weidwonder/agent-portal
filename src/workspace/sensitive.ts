import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

interface Compiled { re: RegExp; dirOnly: boolean; byPath: boolean }

/** glob 转正则：* 不跨目录分隔，? 匹配单个字符，其余字符按字面；大小写不敏感（.ENV、KEY.PEM 同样命中）。 */
function compile(pattern: string): Compiled {
  const dirOnly = pattern.endsWith('/')
  const body = dirOnly ? pattern.slice(0, -1) : pattern
  const src = Array.from(body).map((c) => (c === '*' ? '[^/]*' : c === '?' ? '[^/]' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('')
  return { re: new RegExp('^' + src + '$', 'i'), dirOnly, byPath: body.includes('/') }
}

/**
 * 删除 root 下匹配 patterns 的文件与目录，返回被删的相对路径（POSIX 分隔，目录只记顶层）。
 * 模式语法：不含 "/"（结尾除外）的模式匹配任意层级的文件或目录名；含 "/" 的模式（追加排除目录）
 * 按相对工作树根的路径匹配；以 "/" 结尾的模式只匹配目录。
 * 不跟随符号链接：命中的符号链接只删链接本身，未命中的链接连同目标都不碰。root 下的 .git 不进入。
 */
export async function purge(root: string, patterns: string[]): Promise<string[]> {
  const compiled = patterns.map(compile)
  const removed: string[] = []
  const walk = async (rel: string): Promise<void> => {
    const entries = await readdir(join(root, rel), { withFileTypes: true })
    for (const ent of entries) {
      const relPath = rel === '' ? ent.name : rel + '/' + ent.name
      if (rel === '' && ent.name === '.git') continue
      const isDir = ent.isDirectory()
      const hit = compiled.some((c) => (!c.dirOnly || isDir) && c.re.test(c.byPath ? relPath : ent.name))
      if (hit) {
        await rm(join(root, relPath), { recursive: true, force: true })
        removed.push(relPath)
      } else if (isDir) {
        await walk(relPath)
      }
    }
  }
  await walk('')
  return removed
}

/**
 * 工作树里的文件路径（相对根、POSIX 分隔）是否落在敏感模式之下：路径上任一层命中即算。
 * 目录模式（结尾 "/"）只匹配路径的中间段，不匹配末段（末段是文件）。
 */
export function matchesSensitive(relPath: string, patterns: string[]): boolean {
  const segs = relPath.split('/')
  return patterns.map(compile).some((c) => {
    for (let i = 0; i < segs.length; i++) {
      if (c.dirOnly && i === segs.length - 1) continue
      const subject = c.byPath ? segs.slice(0, i + 1).join('/') : segs[i]
      if (c.re.test(subject)) return true
    }
    return false
  })
}
