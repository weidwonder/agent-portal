import type { AgentFacade } from '../../types/api.js'
import type { LinkRecord } from '../../types/link.js'

export type AgentAuth = { link: LinkRecord } | { status: 401 | 410 }

/** 链接已走到终态：代理的一切请求按 410 处理。 */
const ENDED = new Set<LinkRecord['status']>(['expired', 'revoked', 'cleaned'])

/**
 * 解析 `Authorization: Bearer <agent_key>` 并经门面换出唯一链接。
 * 密钥缺失、格式不对、查无此密钥统一 401，不区分原因；链接已结束 410。
 * 链接编号只来自密钥，路由层不接受请求里传入的编号。
 */
export async function authenticateAgent(f: AgentFacade, headers: Record<string, string>): Promise<AgentAuth> {
  const m = /^Bearer ([^\s]+)$/.exec((headers['authorization'] ?? '').trim())
  if (!m) return { status: 401 }
  const link = await f.resolve(m[1])
  if (!link) return { status: 401 }
  if (ENDED.has(link.status)) return { status: 410 }
  return { link }
}
