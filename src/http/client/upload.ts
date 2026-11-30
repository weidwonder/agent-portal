import type { Readable } from 'node:stream'
import { TooLargeError } from '../../util/errors.js'
import { TransferError } from '../../workspace/transfer.js'
import { sanitizeFileName } from '../../util/safepath.js'
import type { ClientFacade } from '../../types/api.js'
import type { LinkRecord } from '../../types/link.js'
import { json, type RouteResponse } from '../router.js'

/** 可执行、可被系统直接运行或解释执行的扩展名，对方上传时拒收（AC-006）。 */
const BLOCKED = new Set([
  'exe', 'bat', 'cmd', 'com', 'msi', 'scr', 'ps1', 'psm1', 'vbs', 'vbe', 'wsf', 'sh', 'bash', 'jar', 'dll', 'lnk', 'reg', 'app', 'pif',
  'js', 'jse', 'mjs', 'cjs', 'hta', 'command', 'pkg', 'dmg', 'workflow', 'scpt', 'terminal', 'appex', 'dylib', 'so',
  'py', 'rb', 'pl', 'zsh', 'csh', 'ksh', 'php', 'apk', 'deb', 'rpm', 'iso',
])

/**
 * 按落盘名判定：先做与存档一致的清洗（去分隔符与控制字符），再去掉尾部空格与点（Windows 会丢掉它们），
 * 取最后一个扩展名比对，大小写不敏感。清洗前后不一致的变体（a.exe/、a.ex\u0001e、a.exe.）因此同样被拒。
 */
export function isBlockedName(name: string): boolean {
  const clean = sanitizeFileName(name).replace(/[ .]+$/, '')
  const i = clean.lastIndexOf('.')
  return i >= 0 && BLOCKED.has(clean.slice(i + 1).toLowerCase())
}

export async function handleUpload(f: ClientFacade, link: LinkRecord, name: string | undefined, body: Readable): Promise<RouteResponse> {
  if (!name || name.includes('\0')) { body.resume(); return json(400, { error: 'name_required' }) }
  if (isBlockedName(name)) { body.resume(); return json(415, { error: 'type_not_allowed' }) }
  try {
    return json(200, await f.upload(link, name, body))
  } catch (e) {
    if (e instanceof TooLargeError) { body.resume(); return json(413, { error: 'too_large' }) }
    // 往来文件目录不可用：明确报错，不回落到门户数据目录；路径与细节只进管理员的事件记录。
    if (e instanceof TransferError) { body.resume(); return json(507, { error: 'transfer_unavailable', reason: e.code }) }
    throw e
  }
}
