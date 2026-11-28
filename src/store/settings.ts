import type { Settings } from '../types/config.js'
import { atomicWriteJson, readJsonOr } from '../util/atomic.js'
import type { DataPaths } from './paths.js'

/** 运行期可改项（settings.json，原子写）；优先于配置文件里的同名字段。 */
export function createSettingsStore(paths: DataPaths) {
  const get = (): Promise<Settings> => readJsonOr<Settings>(paths.settings, {})
  return {
    get,
    async update(patch: Partial<Settings>): Promise<Settings> {
      const next = { ...(await get()), ...patch }
      await atomicWriteJson(paths.settings, next)
      return next
    },
  }
}
export type SettingsStore = ReturnType<typeof createSettingsStore>
