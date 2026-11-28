import type { Readable } from 'node:stream'
import { TooLargeError } from '../../util/errors.js'
import type { ClientFacade } from '../../types/api.js'
import type { LinkRecord } from '../../types/link.js'
import { json, type RouteResponse } from '../router.js'

/** 可执行或可被系统直接运行的扩展名，对方上传时拒收（AC-006）。 */
const BLOCKED = new Set([
  'exe', 'bat', 'cmd', 'com', 'msi', 'scr', 'ps1', 'psm1', 'vbs', 'vbe', 'wsf', 'sh', 'bash', 'jar', 'dll', 'lnk', 'reg', 'app', 'pif',
])

export function isBlockedName(name: string): boolean {
  const i = name.lastIndexOf('.')
  return i >= 0 && BLOCKED.has(name.slice(i + 1).toLowerCase())
}

export async function handleUpload(f: ClientFacade, link: LinkRecord, name: string | undefined, body: Readable): Promise<RouteResponse> {
  if (!name || name.includes('\0')) { body.resume(); return json(400, { error: 'name_required' }) }
  if (isBlockedName(name)) { body.resume(); return json(415, { error: 'type_not_allowed' }) }
  try {
    return json(200, await f.upload(link, name, body))
  } catch (e) {
    if (e instanceof TooLargeError) { body.resume(); return json(413, { error: 'too_large' }) }
    throw e
  }
}
