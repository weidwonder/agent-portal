import { createServer, type Server } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { serve } from '../../src/http/router.js'
import { buildAdminRoutes, type AdminDeps } from '../../src/http/admin/routes.js'
import { createLoginGuard, makePasswordHash } from '../../src/http/admin/login.js'
import { createStubWorld, stubAdminFacade, type StubWorld } from '../helpers/stubFacades.js'
import { FakeClock } from '../helpers/fakeClock.js'
import { makeTmp, type Tmp } from '../helpers/tmpData.js'
import { httpRequest, type HttpOptions, type HttpResult } from '../helpers/httpClient.js'
import { sampleLink } from '../helpers/sampleLink.js'
import type { AdminFacade } from '../../src/types/api.js'

export const PASSWORD = 'correct horse'

export interface AdminEnv {
  base: string; host: string; world: StubWorld; clock: FakeClock; tmp: Tmp; facade: AdminFacade
  opens: string[][]; floods: string[]; webRoot: string
  req(method: string, path: string, o?: HttpOptions & { cookie?: string; origin?: string | null }): Promise<HttpResult>
  login(): Promise<string>
  close(): Promise<void>
}

export async function startAdmin(over: Partial<AdminDeps> = {}): Promise<AdminEnv> {
  const tmp = await makeTmp('admin'); const clock = new FakeClock(); const world = createStubWorld({ links: [sampleLink()] })
  const webRoot = join(tmp.dir, 'web'); await mkdir(webRoot, { recursive: true })
  await writeFile(join(webRoot, 'index.html'), '<title>admin</title>'); await writeFile(join(webRoot, 'app.js'), 'export {}')
  const opens: string[][] = []; const floods: string[] = []
  const facade = stubAdminFacade(world)
  const guard = createLoginGuard({ passwordHash: makePasswordHash(PASSWORD, { N: 1024 }), onFlood: (t) => floods.push(t) })
  const deps: AdminDeps = {
    clock, dataDir: tmp.dir, webRoot, opener: async (args) => { opens.push(args) },
    notifyTest: () => { for (const f of world.listeners) f({ type: 'notify_test' }) }, ...over,
  }
  const server: Server = createServer(serve(buildAdminRoutes(facade, guard, deps)))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const host = '127.0.0.1:' + (server.address() as AddressInfo).port; const base = 'http://' + host
  const req: AdminEnv['req'] = (method, path, o = {}) => {
    const headers: Record<string, string> = { ...o.headers }
    if (o.cookie) headers.cookie = o.cookie
    if (o.origin !== null && method !== 'GET') headers.origin = o.origin ?? base
    if (o.body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json'
    return httpRequest(method, base + path, { headers, body: o.body })
  }
  const login = async (): Promise<string> => {
    const r = await req('POST', '/admin/api/login', { body: JSON.stringify({ password: PASSWORD }) })
    if (r.status !== 200) throw new Error('login failed ' + r.status)
    return (r.headers['set-cookie'] ?? '').split(';')[0]
  }
  return { base, host, world, clock, tmp, facade, opens, floods, webRoot, req, login,
    close: async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); await tmp.cleanup() } }
}
