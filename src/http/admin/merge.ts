import { json, readText, type Route } from '../router.js'
import type { AdminFacade } from '../../types/api.js'
import { ValidationError } from '../../util/errors.js'

/** 合回源仓库：预览，以及带预览摘要确认的执行（eng-spec §4.7）。 */
export function buildMergeRoutes(f: AdminFacade): Route[] {
  const base = '/admin/api/links/:id'
  return [
    { method: 'GET', pattern: base + '/merge-preview', handler: async (req) => json(200, await f.mergePreview(req.params.id)) },
    {
      method: 'POST', pattern: base + '/merge-back',
      handler: async (req) => {
        const raw = await readText(req.body, 64 * 1024)
        let digest: unknown
        try { digest = (JSON.parse(raw || '{}') as { digest?: unknown }).digest } catch { throw new ValidationError(['请求体不是合法 JSON']) }
        if (typeof digest !== 'string' || digest === '') throw new ValidationError(['digest 必填：请先查看合回预览'])
        // 清单变了就不执行：管理员须重看。门面里的核对是第二道，这里先挡一次并带回新预览。
        const preview = await f.mergePreview(req.params.id)
        if (preview.digest !== digest) return json(409, { error: 'digest_changed', message: '改动清单已变化，请重新查看', preview })
        return json(200, await f.mergeBack(req.params.id, digest))
      },
    },
  ]
}
