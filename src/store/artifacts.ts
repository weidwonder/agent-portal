import type { LinkId } from '../types/link.js'
import type { ArtifactRecord } from '../types/message.js'
import { atomicWriteJson, readJsonOr } from '../util/atomic.js'
import type { DataPaths } from './paths.js'

/** 代理登记的产物（artifacts.json，原子写）。 */
export function createArtifactsStore(paths: DataPaths) {
  const list = (id: LinkId): Promise<ArtifactRecord[]> => readJsonOr<ArtifactRecord[]>(paths.linkFile(id, 'artifacts.json'), [])
  const save = (id: LinkId, a: ArtifactRecord[]): Promise<void> => atomicWriteJson(paths.linkFile(id, 'artifacts.json'), a)
  return {
    list,
    async add(id: LinkId, rec: ArtifactRecord): Promise<void> {
      await save(id, [...(await list(id)), rec])
    },
    async update(id: LinkId, artifactId: string, fn: (a: ArtifactRecord) => void): Promise<ArtifactRecord> {
      const all = await list(id)
      const hit = all.find((a) => a.id === artifactId)
      if (!hit) throw new Error('artifact not found: ' + artifactId)
      fn(hit)
      await save(id, all)
      return hit
    },
  }
}
export type ArtifactsStore = ReturnType<typeof createArtifactsStore>
