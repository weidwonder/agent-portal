import { join } from 'node:path'
import type { LinkId } from '../types/link.js'

/** 数据目录布局（eng-spec §2.1）；所有存储模块经它取路径。 */
export interface DataPaths {
  root: string
  settings: string
  eventsLog: string
  linksDir: string
  link(id: LinkId): string
  linkFile(id: LinkId, name: string): string
  filesDir(id: LinkId): string
}

export function dataPaths(root: string): DataPaths {
  const linksDir = join(root, 'links')
  return {
    root,
    settings: join(root, 'settings.json'),
    eventsLog: join(root, 'events.log'),
    linksDir,
    link: (id) => join(linksDir, id),
    linkFile: (id, name) => join(linksDir, id, name),
    filesDir: (id) => join(linksDir, id, 'files'),
  }
}
