import { join } from 'node:path'
import type { LinkId } from '../types/link.js'

/** 数据目录布局（eng-spec §2.1）；所有存储模块经它取路径。 */
export interface DataPaths {
  root: string
  settings: string
  eventsLog: string
  /** 已彻底删除的链接令牌的 sha256 清单（令牌本身不留）。 */
  purgedTokens: string
  linksDir: string
  link(id: LinkId): string
  linkFile(id: LinkId, name: string): string
  filesDir(id: LinkId): string
}

/** 链接编号只允许 lk_ 加字母数字下划线：拼进路径前挡掉 ..、分隔符与空串。 */
const LINK_ID = /^lk_[A-Za-z0-9_]{1,32}$/
function checkedId(id: string): string {
  if (!LINK_ID.test(id)) throw new Error('invalid link id')
  return id
}

export function dataPaths(root: string): DataPaths {
  const linksDir = join(root, 'links')
  return {
    root,
    settings: join(root, 'settings.json'),
    eventsLog: join(root, 'events.log'),
    purgedTokens: join(root, 'purged-tokens.json'),
    linksDir,
    link: (id) => join(linksDir, checkedId(id)),
    linkFile: (id, name) => join(linksDir, checkedId(id), name),
    filesDir: (id) => join(linksDir, checkedId(id), 'files'),
  }
}
