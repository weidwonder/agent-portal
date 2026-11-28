import { readText, type RouteRequest } from '../router.js'

/** 请求体不是合法 JSON 对象：管理接口统一回 400（mapError）。 */
export class BadRequest extends Error {}

export const BODY_LIMIT = 1024 * 1024

/** 读取并解析管理接口的 JSON 请求体；空体按 {}。 */
export async function readJson(req: RouteRequest, limit = BODY_LIMIT): Promise<Record<string, unknown>> {
  const raw = await readText(req.body, limit)
  if (raw.trim() === '') return {}
  let v: unknown
  try { v = JSON.parse(raw) } catch { throw new BadRequest('请求体不是合法 JSON') }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new BadRequest('请求体必须是 JSON 对象')
  return v as Record<string, unknown>
}
