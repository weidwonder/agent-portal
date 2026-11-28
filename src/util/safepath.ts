import { isAbsolute, resolve, sep } from 'node:path'

/** 把相对路径接到根下；绝对路径、含空字节、解析后越出根都返回 null。 */
export function safeJoin(root: string, rel: string): string | null {
  if (rel.includes('\0') || isAbsolute(rel)) return null
  const base = resolve(root)
  const full = resolve(base, rel)
  return full === base || full.startsWith(base + sep) ? full : null
}

const MAX_NAME = 120

/** 文件名清洗：NFC 归一，去路径分隔与控制字符，≤120 字符（超长时保留扩展名），空则 file。 */
export function sanitizeFileName(name: string): string {
  const clean = Array.from(name.normalize('NFC').replace(/[/\\\u0000-\u001f\u007f]/g, ''))
  if (clean.length === 0) return 'file'
  if (clean.length <= MAX_NAME) return clean.join('')
  const text = clean.join('')
  const dot = text.lastIndexOf('.')
  const ext = dot > 0 && clean.length - Array.from(text.slice(0, dot)).length <= 20 ? Array.from(text.slice(dot)) : []
  return clean.slice(0, MAX_NAME - ext.length).join('') + ext.join('')
}
