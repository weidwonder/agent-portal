import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loadConfig, reloadConfig } from '../../src/config/load.js'
import { previewHostRole, previewUrl, templateVars } from '../../src/core/vars.js'
import type { Core } from '../../src/core/context.js'
import { PREVIEW_MAX_BODY } from '../../src/http/client/preview.js'
import { clientIp } from '../../src/http/router.js'
import { buildClientRoutes, loopbackDirect } from '../../src/http/client/routes.js'
import { Readable } from 'node:stream'
import type { ClientFacade } from '../../src/types/api.js'
import type { RouteRequest } from '../../src/http/router.js'
import { compileIpList, ipEntryProblem } from '../../src/util/iplist.js'
import { createIds } from '../../src/util/ids.js'
import { withPublicPreview } from '../../src/guard/texts.js'
import type { LinkRecord } from '../../src/types/link.js'
import type { ScenarioManifest } from '../../src/types/scenario.js'
import { makeTmp } from '../helpers/tmpData.js'
import { makeGitRepo } from '../helpers/gitFixture.js'

test('受信代理名单：IP、CIDR（IPv4 与 IPv6）合法，其余报原因', () => {
  for (const ok of ['10.14.0.1', '10.14.0.0/24', '0.0.0.0/0', '::1', 'fd00::/8', '::ffff:10.14.0.1']) assert.equal(ipEntryProblem(ok), null, ok)
  for (const bad of ['', 'portal.example.com', '10.14.0.256', '10.14.0.0/33', 'fd00::/129', '10.0.0.0/8/1', '10.0.0.0/x', 1, null]) assert.notEqual(ipEntryProblem(bad), null, String(bad))
  const l = compileIpList(['10.14.0.1', '192.168.0.0/16', 'fd00::/8'])
  assert.equal(l.has('10.14.0.1'), true)
  assert.equal(l.has('::ffff:10.14.0.1'), true, 'IPv4-mapped 当 IPv4')
  assert.equal(l.has('10.14.0.2'), false)
  assert.equal(l.has('192.168.3.4'), true)
  assert.equal(l.has('fd12::1'), true)
  assert.equal(l.has('garbage'), false)
  assert.equal(compileIpList([]).has('127.0.0.1'), false)
})

test('来源 IP：受信对端 × 有 / 无 / 非法 X-Real-IP；不受信对端一律取 TCP 对端', () => {
  const trusted = compileIpList(['10.14.0.1'])
  const none = compileIpList([])
  assert.equal(clientIp('10.14.0.1', '203.0.113.5', trusted), '203.0.113.5')
  assert.equal(clientIp('::ffff:10.14.0.1', ' 203.0.113.5 ', trusted), '203.0.113.5', '对端归一后比对，头值去空白')
  assert.equal(clientIp('10.14.0.1', '::ffff:203.0.113.5', trusted), '203.0.113.5', '头值同样归一')
  assert.equal(clientIp('10.14.0.1', '2001:db8::1', trusted), '2001:db8::1')
  assert.equal(clientIp('10.14.0.1', undefined, trusted), '10.14.0.1', '没有头取对端')
  for (const bad of ['', 'unknown', '203.0.113.5, 198.51.100.1', '203.0.113.5:443', ['203.0.113.5']]) assert.equal(clientIp('10.14.0.1', bad, trusted), '10.14.0.1', JSON.stringify(bad))
  assert.equal(clientIp('10.14.0.9', '203.0.113.5', trusted), '10.14.0.9', '名单外的对端：忽略转发头')
  assert.equal(clientIp('10.14.0.1', '203.0.113.5', none), '10.14.0.1', '名单为空：忽略转发头')
  assert.equal(clientIp('::ffff:192.168.1.2', undefined, none), '192.168.1.2')
})

async function setup(patch: Record<string, unknown> = {}) {
  const tmp = await makeTmp('public-proxy-config')
  const skills = join(tmp.dir, 'skills'); await mkdir(skills)
  const repo = await makeGitRepo(join(tmp.dir, 'proj'), { 'a.txt': 'x' })
  const base = { public_base: 'https://portal.example', admin: { password_hash: 'scrypt$16384$8$1$c2FsdA$aGFzaA' }, runner: { dwc: { seats: ['s'] } }, projects: { P: { path: repo } }, skills_dir: skills, ...patch }
  const path = join(tmp.dir, 'config.json')
  await writeFile(path, JSON.stringify(base))
  return { tmp, path, base }
}

test('配置：trusted_proxies 缺省空、preview_proxy 缺省 false、preview_public_base 缺省空串；非法值报错', async () => {
  const s = await setup()
  try {
    const r = loadConfig(s.path)
    assert.ok('config' in r, JSON.stringify(r))
    assert.deepEqual(r.config.trusted_proxies, [])
    assert.equal(r.config.preview_proxy, false)
    assert.equal(r.config.preview_public_base, '')
  } finally { await s.tmp.cleanup() }
  for (const [v, ok] of [['https://pv.example.com', true], ['https://pv.example.com/', true], ['', true], ['pv.example.com', false], ['ftp://pv.example.com', false], ['https://pv.example.com/sub', false], ['https://pv.example.com/?a=1', false], ['https://u:p@pv.example.com', false], [3, false]] as const) {
    const c = await setup({ preview_public_base: v })
    try {
      const r = loadConfig(c.path)
      assert.equal('config' in r, ok, String(v))
      if (!ok && 'error' in r) assert.match(r.error.join(), /preview_public_base: 必须是/)
    } finally { await c.tmp.cleanup() }
  }
  const bad = await setup({ trusted_proxies: ['10.14.0.1', 'portal.example.com', '10.0.0.0/40'], preview_proxy: 'yes' })
  try {
    const r = loadConfig(bad.path)
    assert.ok('error' in r)
    const t = r.error.join('\n')
    assert.match(t, /trusted_proxies: "portal\.example\.com"/)
    assert.match(t, /trusted_proxies: "10\.0\.0\.0\/40"/)
    assert.doesNotMatch(t, /"10\.14\.0\.1"/)
    assert.match(t, /preview_proxy: 必须是 true 或 false/)
  } finally { await bad.tmp.cleanup() }
  const notArray = await setup({ trusted_proxies: '10.14.0.1' })
  try { const r = loadConfig(notArray.path); assert.ok('error' in r); assert.match(r.error.join(), /trusted_proxies: 必须是/) } finally { await notArray.tmp.cleanup() }
})

test('重载：trusted_proxies 与 preview_public_base 立即生效，preview_proxy 需重启（沿用旧值并列入 ignored）', async () => {
  const s = await setup()
  try {
    const first = loadConfig(s.path)
    assert.ok('config' in first)
    await writeFile(s.path, JSON.stringify({ ...s.base, trusted_proxies: ['10.14.0.1'], preview_proxy: true, preview_public_base: 'https://pv.example.com' }))
    const r = reloadConfig(s.path, first.config)
    assert.deepEqual(r.config.trusted_proxies, ['10.14.0.1'])
    assert.equal(r.config.preview_public_base, 'https://pv.example.com', 'preview_public_base 重载即生效')
    assert.equal(r.config.preview_proxy, false)
    assert.deepEqual(r.ignored, ['preview_proxy'])
  } finally { await s.tmp.cleanup() }
})

test('预览密钥：24 字节随机的 base64url（192 位），与令牌各自取随机数', () => {
  const ids = createIds()
  const k = ids.previewKey()
  assert.match(k, /^[A-Za-z0-9_-]{32}$/)
  assert.notEqual(ids.previewKey(), k)
  // 预览密钥单独取一次 24 字节随机数，原样编码：不经令牌推出
  const draws: Buffer[] = []
  const spy = createIds((bytes) => { const b = Buffer.alloc(bytes, draws.length + 1); draws.push(b); return b })
  spy.token()
  const before = draws.length
  const key = spy.previewKey()
  assert.equal(draws.length, before + 1)
  assert.equal(draws[before].length, 24)
  assert.equal(key, draws[before].toString('base64url'))
})

const link = (over: Partial<LinkRecord> = {}): LinkRecord =>
  ({ id: 'lk_1', preview_port: 7311, preview_key: 'KEY_abc-123', self_test: false, envelope_tag: 'tag', params: {}, ...over }) as unknown as LinkRecord

test('预览地址：关闭时与现状一致（public_base 主机 + 预览端口），开启时 /pv/<预览密钥>/，基址取 preview_public_base（空串取 public_base）', () => {
  const off = { public_base: 'http://192.168.50.20:7300', preview_proxy: false, preview_public_base: 'https://pv.example.com' }
  assert.equal(previewUrl(off, link()), 'http://192.168.50.20:7311/')
  assert.equal(previewUrl(off, link(), '/docs/a.html'), 'http://192.168.50.20:7311/docs/a.html')
  const on = { public_base: 'https://portal.example.com/', preview_proxy: true, preview_public_base: '' }
  assert.equal(previewUrl(on, link()), 'https://portal.example.com/pv/KEY_abc-123/')
  assert.equal(previewUrl(on, link(), 'proto.html'), 'https://portal.example.com/pv/KEY_abc-123/proto.html')
  assert.throws(() => previewUrl(on, link({ preview_key: undefined })), /preview_key/)
  const pv = { ...on, preview_public_base: 'https://pv.example.com/' }
  assert.equal(previewUrl(pv, link(), 'sub/a.html'), 'https://pv.example.com/pv/KEY_abc-123/sub/a.html')
})

test('预览独立主机的 Host 判定：没配或与 public_base 同主机时不限制；否则按 Host 分预览主机与其他（大小写、80/443 端口不计）', () => {
  const same = { public_base: 'https://portal.example.com', preview_public_base: '' }
  assert.equal(previewHostRole(same, 'pv.example.com'), null)
  assert.equal(previewHostRole({ ...same, preview_public_base: 'https://portal.example.com:443/' }, 'portal.example.com'), null, '同一主机')
  const split = { ...same, preview_public_base: 'https://pv.example.com' }
  assert.equal(previewHostRole(split, 'pv.example.com'), 'preview')
  assert.equal(previewHostRole(split, 'PV.example.com:443'), 'preview')
  for (const h of ['portal.example.com', '192.168.50.20:7300', 'pv.example.com:8443', 'evil.example', '', undefined]) assert.equal(previewHostRole(split, h), 'other', String(h))
})

function core(cfg: Record<string, unknown>): Core {
  return {
    cfg: () => ({ data_dir: '/data', public_base: 'http://192.168.50.20:7300', skills_dir: '/s', inbound: { cidrs: ['192.168.0.0/16', '10.20.0.0/24'] }, limits: { ask_cli_wait_seconds: 1 }, preview_proxy: false, preview_public_base: '', ...cfg }),
    nodePath: '/n', repoRoot: '/r', scenarioDir: (n: string) => '/sc/' + n,
  } as unknown as Core
}
const M = { name: 'x' } as ScenarioManifest

test('模板变量：关闭时 preview_url 与 allow_cidrs 不变；开启时 preview_url 走 /pv/，allow_cidrs 只有回环', () => {
  const off = templateVars(core({}), link(), M)
  assert.equal(off.preview_url, 'http://192.168.50.20:7311/')
  assert.equal(off.allow_cidrs, '192.168.0.0/16 10.20.0.0/24')
  assert.equal(templateVars(core({}), link({ self_test: true }), M).allow_cidrs, '192.168.0.0/16 10.20.0.0/24 127.0.0.0/8 ::1/128')
  const on = templateVars(core({ preview_proxy: true, public_base: 'https://portal.example.com' }), link(), M)
  assert.equal(on.preview_url, 'https://portal.example.com/pv/KEY_abc-123/')
  assert.equal(on.allow_cidrs, '127.0.0.0/8 ::1/128')
  assert.equal(templateVars(core({ preview_proxy: true, public_base: 'https://portal.example.com', preview_public_base: 'https://pv.example.com' }), link(), M).preview_url, 'https://pv.example.com/pv/KEY_abc-123/')
})

test('预览转发的请求体上限与 serve.mjs 的 MAX_BODY 同值', async () => {
  const src = await readFile(join(import.meta.dirname, '..', '..', 'scenarios', 'prd', 'tools', 'serve.mjs'), 'utf8')
  const m = /const MAX_BODY = ([\d\s*]+)\n/.exec(src)
  assert.ok(m, 'serve.mjs 里找不到 MAX_BODY')
  assert.equal(PREVIEW_MAX_BODY, m[1].split('*').reduce((a, x) => a * Number(x.trim()), 1))
})

test('公网预览一节接在「## 产物与预览」之后、下一个二级标题之前；没有后续标题时接在末尾', () => {
  const sec = '## 公网预览\n\n规则\n'
  assert.equal(withPublicPreview('# 说明\n\n## 产物与预览\n\n1. 甲\n', sec), '# 说明\n\n## 产物与预览\n\n1. 甲\n\n## 公网预览\n\n规则\n')
  assert.equal(withPublicPreview('## 产物与预览\n\n1. 甲\n\n## 其他\n\n乙\n', sec), '## 产物与预览\n\n1. 甲\n\n## 公网预览\n\n规则\n\n## 其他\n\n乙\n')
  assert.equal(withPublicPreview('# 没有预览节\n', sec), '# 没有预览节\n\n## 公网预览\n\n规则\n')
})

test('本机直连：回环 Host + 回环对端 + 没有转发头才算；局域网对端伪造回环 Host、经代理、来源 IP 不是对端都不算', () => {
  const req = (host: string, peer: string, extra: Record<string, string> = {}, ip = peer) => ({ headers: { host, ...extra }, peer, ip })
  for (const host of ['127.0.0.1', '127.0.0.1:8080', 'localhost', 'LocalHost:3000', '[::1]', '[::1]:8080']) {
    assert.equal(loopbackDirect(req(host, '127.0.0.1')), true, host)
    assert.equal(loopbackDirect(req(host, '::1')), true, host + ' 对端 ::1')
  }
  assert.equal(loopbackDirect(req('localhost', '127.0.0.2')), true, '127/8 都是回环')
  assert.equal(loopbackDirect(req('localhost', '192.168.1.5')), false, '局域网对端伪造 Host')
  assert.equal(loopbackDirect(req('127.0.0.1:8080', '10.0.0.3')), false)
  for (const host of ['localhost.example.test', '127.0.0.1.nip.io', 'pv.example.test', '', '127.0.0.1:']) assert.equal(loopbackDirect(req(host, '127.0.0.1')), false, host)
  const proxied: Record<string, string>[] = [{ 'x-real-ip': '127.0.0.1' }, { 'x-forwarded-for': '127.0.0.1' }, { forwarded: 'for=127.0.0.1' }]
  for (const h of proxied) {
    assert.equal(loopbackDirect(req('localhost', '127.0.0.1', h)), false, JSON.stringify(h))
  }
  assert.equal(loopbackDirect(req('localhost', '127.0.0.1', {}, '203.0.113.5')), false, '来源 IP 已换成代理给的真实来源')
  assert.equal(loopbackDirect({ headers: {}, peer: '127.0.0.1', ip: '127.0.0.1' }), false, '没有 Host')
})

test('预览独立主机下的 /pv/ 路由：局域网对端带回环 Host 404 且不解析密钥；本机直连进入密钥解析', async () => {
  let resolved = 0
  const f = { resolvePreview: async () => { resolved++; return { error: 404 } } } as unknown as ClientFacade
  const routes = buildClientRoutes(f, { previewProxy: true, previewHostRole: (h) => (h === 'pv.example.test' ? 'preview' : 'other') })
  const pv = routes.find((r) => r.method === 'GET' && r.pattern === '/pv/:key/*path')
  assert.ok(pv)
  const req = (host: string, peer: string): RouteRequest => ({
    method: 'GET', path: '/pv/k', rawPath: '/pv/k/', search: '', query: {}, headers: { host }, ip: peer, peer,
    params: { key: 'k', path: '' }, body: Readable.from([]), signal: new AbortController().signal,
  })
  for (const peer of ['192.168.1.5', '10.0.0.3']) {
    const r = await pv.handler(req('localhost', peer))
    assert.equal(r.status, 404, peer)
  }
  assert.equal(resolved, 0, 'Host 判定在密钥解析之前')
  assert.equal((await pv.handler(req('localhost', '127.0.0.1'))).status, 404, '桩门面的密钥不存在')
  assert.equal(resolved, 1, '本机直连通过 Host 判定')
})
