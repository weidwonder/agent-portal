import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { adaptAgentRoutes } from './http/agent/adapt.js'
import { buildAgentRoutes } from './http/agent/routes.js'
import { buildAdminRoutes } from './http/admin/routes.js'
import { chatPageProvider } from './http/client/chat.js'
import { buildClientRoutes } from './http/client/routes.js'
import { serve, type Route, type RouteTable } from './http/router.js'
import type { Portal } from './core/portal.js'
import { previewHostRole } from './core/vars.js'
import type { PortalConfig } from './types/config.js'

export interface RunningServers {
  ports: { client: number; admin: number; agent: number }
  close(): Promise<void>
}

/** 管理口响应统一带的防护头：不允许被嵌入框架、不嗅探类型、页面只连本站。 */
const ADMIN_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
}
const withAdminHeaders = (r: Route): Route => ({
  ...r,
  handler: async (req) => { const res = await r.handler(req); return { ...res, headers: { ...ADMIN_HEADERS, ...res.headers } } },
})

const listen = (server: Server, host: string, port: number): Promise<number> => new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(port, host, () => { server.off('error', reject); resolve((server.address() as AddressInfo).port) })
})

/**
 * 起三个监听：A（客户端，路由表只含 /l/<令牌>/…）、B（管理，回环）、C（代理，回环）。
 * 三张路由表互不包含对方的路由，所以客户端口上请求 /admin 与 /agent 得 404。
 */
export async function startServers(portal: Portal, at: PortalConfig['listen']): Promise<RunningServers> {
  // preview_proxy 需重启才生效（config/load.ts 的 STATIC_FIELDS），路由表按启动时的值建一次。
  // 预览独立主机的 Host 防护按每次请求现读的配置判定，preview_public_base 重载即生效。
  const clientTable = buildClientRoutes(portal.client, {
    chatPage: chatPageProvider(portal.webRoot),
    previewProxy: portal.core.cfg().preview_proxy,
    previewHostRole: (host) => previewHostRole(portal.core.cfg(), host),
  })
  const adminTable: RouteTable = [
    ...buildAdminRoutes(portal.admin, portal.login, portal.adminDeps()).map(withAdminHeaders),
    { method: 'GET', pattern: '/', handler: async () => ({ status: 302, headers: { location: '/admin/' } }) },
  ]
  const agentTable = adaptAgentRoutes(buildAgentRoutes(portal.agent, { askCliWaitSeconds: portal.core.cfg().limits.ask_cli_wait_seconds }))
  // 受信反向代理只作用于客户端监听；名单每次请求现读，配置重载即生效。
  const listeners = [serve(clientTable, { trustedProxies: () => portal.core.cfg().trusted_proxies }), serve(adminTable), serve(agentTable)]
  const servers = listeners.map((l) => {
    const s = createServer(l)
    s.requestTimeout = 0 // 大文件上传不受默认 5 分钟请求超时限制
    return s
  })
  const [client, admin, agent] = servers
  const ports = { client: 0, admin: 0, agent: 0 }
  try {
    ports.client = await listen(client, at.client.host, at.client.port)
    ports.admin = await listen(admin, at.admin.host, at.admin.port)
    ports.agent = await listen(agent, at.agent.host, at.agent.port)
  } catch (e) {
    for (const s of servers) s.close()
    throw e
  }
  return {
    ports,
    close: () => Promise.all(servers.map((s) => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => { resolve() }) }))).then(() => undefined),
  }
}
