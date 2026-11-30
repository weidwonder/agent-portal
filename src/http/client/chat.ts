import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import { json, type RouteResponse } from '../router.js'
import { contentTypeFor, serveStatic } from '../static.js'
import type { ClientRouteOptions } from './routes.js'

/** 浏览器对话页：/chat 返回 index.html，/chat/<文件> 返回 web/chat 下的同目录资源，/shared/<文件> 返回 web/shared（与管理台共用的渲染模块与样式）；路径防护同管理台静态资源。 */
export function chatPageProvider(webRoot: string): NonNullable<ClientRouteOptions['chatPage']> {
  const chatRoot = join(webRoot, 'chat'), sharedRoot = join(webRoot, 'shared')
  return (_link, req): RouteResponse => {
    const shared = /^\/l\/[^/]+\/shared(\/|$)/.test(req.path)
    const hit = serveStatic(shared ? sharedRoot : chatRoot, req.params.file ?? '')
    if (!hit) return json(404, { error: 'not_found' })
    return { status: 200, headers: { 'content-type': contentTypeFor(hit.path), 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' }, body: createReadStream(hit.path) }
  }
}
