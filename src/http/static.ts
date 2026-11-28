import { realpathSync, statSync } from 'node:fs'
import { extname, isAbsolute, resolve, sep } from 'node:path'

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
}

export function contentTypeFor(path: string): string {
  return TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * 把 URL 路径（root 之后的部分，未解码）映射到 root 下的文件；空路径与以 / 结尾的路径落到 index.html。
 * 解码后含 ..、绝对路径、反斜杠、NUL，或真实路径（含符号链接）出了 root，一律返回 null——
 * 调用方对「不存在」与「越界」不作区分，都回 404。
 * 前几道字符串检查是纵深防御；行为上起决定作用的是最后的真实路径比对（符号链接逃逸也靠它挡住）。
 */
export function serveStatic(root: string, urlPath: string): { path: string } | null {
  let rel: string
  try { rel = decodeURIComponent(urlPath) } catch { return null }
  if (rel.includes('\0') || rel.includes('\\') || isAbsolute(rel)) return null
  rel = rel.replace(/^\/+/, '')
  if (rel.split('/').includes('..')) return null
  if (rel === '' || rel.endsWith('/')) rel += 'index.html'
  try {
    const base = realpathSync(resolve(root))
    const real = realpathSync(resolve(base, rel))
    if (real !== base && !real.startsWith(base + sep)) return null
    if (!statSync(real).isFile()) return null
    return { path: resolve(base, rel) }
  } catch { return null }
}
