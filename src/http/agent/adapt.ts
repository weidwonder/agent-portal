import type { RouteTable as RouterTable } from '../router.js'
import type { RouteTable as AgentTable } from './routes.js'

/** 把代理接口的路由表（handle 返回 {status, json}）适配成 router.ts 的通用路由表。 */
export function adaptAgentRoutes(table: AgentTable): RouterTable {
  return table.map((r) => ({
    method: r.method,
    pattern: r.pattern,
    handler: async (req) => {
      const out = await r.handle(req, req.params)
      if (out.json === undefined) return { status: out.status, ...(out.headers ? { headers: out.headers } : {}) }
      return { status: out.status, headers: { 'content-type': 'application/json; charset=utf-8', ...(out.headers ?? {}) }, body: JSON.stringify(out.json) }
    },
  }))
}
