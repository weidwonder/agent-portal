/**
 * 场景的「交付物路径」：scenario.json 的 deliverables 是 glob 模式列表（相对仓库根，POSIX 分隔）。
 * 命中的文件即使被源仓库 .gitignore 忽略，也进合回快照；其余被忽略文件不受影响。
 * 语法：`*` 不跨目录，`?` 匹配单个非分隔字符，`**` 跨目录（`**` 加 `/` 可匹配零层目录），结尾 `/` 表示该目录下全部；区分大小写。
 */

const isGitSegment = (name: string): boolean => name.replace(/[ .]+$/, '').toLowerCase() === '.git'

/** 模式不合法的原因（中文，直接展示）；合法返回 null。不得含 ..、绝对路径、反斜杠、空字节，任一段不得是 .git。 */
export function deliverablePatternProblem(p: unknown): string | null {
  if (typeof p !== 'string' || p === '') return '必须是非空字符串'
  if (p.includes('\0') || p.includes('\\')) return '不得含空字节或反斜杠'
  if (p.startsWith('/')) return '必须是相对仓库根的路径，不得以 / 开头'
  const segs = p.split('/')
  if (segs.some((s) => s === '..' || s === '.')) return '不得含 . 或 .. 路径段'
  if (segs.some(isGitSegment)) return '不得指向 .git'
  return null
}

function compile(pattern: string): RegExp {
  const body = pattern.endsWith('/') ? pattern + '**' : pattern
  let src = ''
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!
    if (c === '*' && body[i + 1] === '*') {
      if (body[i + 2] === '/') { src += '(?:.*/)?'; i += 2 } else { src += '.*'; i += 1 }
    } else if (c === '*') src += '[^/]*'
    else if (c === '?') src += '[^/]'
    else src += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp('^' + src + '$')
}

/** 把模式列表编译成正则列表：对多个文件匹配时只编译一次。 */
export function compileDeliverables(patterns: string[]): RegExp[] {
  return patterns.map(compile)
}

/** relPath（相对仓库根）是否命中编译后的任一交付物模式。 */
export function matchesCompiled(relPath: string, compiled: RegExp[]): boolean {
  return compiled.some((re) => re.test(relPath))
}
