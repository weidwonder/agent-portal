#!/usr/bin/env node
// prd 场景的局域网原型预览服务：只用 Node 内置模块。
//
// 与 dw-prd 的页面批注层契约同步维护（skills/dw-prd 的 scripts/preview.mjs serve 与 anno.js）：
//   - 页面在 http 下对相对路径 "save" 发 POST，请求头 If-Match 带版本；页面关闭时用 sendBeacon 发 save?v=<版本>。
//   - 页面启动时对 "" 发 HEAD，从响应头 x-proto-version 取版本。
//   - 版本 = 磁盘文件字节的 sha256 前 16 位十六进制；版本不符返回 409 与 {ok:false,error:"stale",version,html}，页面据此合并后重写。
// 与 preview.mjs 的差别：监听局域网并校验来源网段；一个目录下可有多个原型页；写回成功后向门户代理接口上报外部事件。
import http from 'node:http'
import { createHash } from 'node:crypto'
import { readFile, writeFile, rename, rm, realpath, stat } from 'node:fs/promises'
import { existsSync, readFileSync, openSync, closeSync } from 'node:fs'
import { spawn } from 'node:child_process'
import path from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'

const MAX_BODY = 32 * 1024 * 1024
const DEBOUNCE_MS = 20_000
const EVENT_TITLE = '页面批注'
const EVENT_RETRY_MS = 20_000
const EVENT_MAX_ATTEMPTS = 3
const ALIVE_CHECK_MS = 30_000

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
}

/* ---------- 来源网段 ---------- */

function ipv4ToInt(s) {
  const p = s.split('.')
  if (p.length !== 4) return null
  let n = 0
  for (const x of p) {
    if (!/^\d{1,3}$/.test(x) || Number(x) > 255) return null
    n = n * 256 + Number(x)
  }
  return n
}

function ipv6ToBigInt(s) {
  const zone = s.indexOf('%')
  if (zone >= 0) s = s.slice(0, zone)
  const lastColon = s.lastIndexOf(':')
  if (s.includes('.') && lastColon >= 0) {
    const v4 = ipv4ToInt(s.slice(lastColon + 1))
    if (v4 === null) return null
    s = s.slice(0, lastColon + 1) + ((v4 >>> 16) & 0xffff).toString(16) + ':' + (v4 & 0xffff).toString(16)
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const fill = 8 - head.length - tail.length
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill('0'), ...tail]
  if (groups.length !== 8) return null
  let n = 0n
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null
    n = (n << 16n) | BigInt('0x' + g)
  }
  return n
}

/** 把地址归一成 {v:4|6, n}；::ffff:a.b.c.d 视为 IPv4。无法解析返回 null。 */
function parseAddr(addr) {
  if (typeof addr !== 'string') return null
  if (net.isIPv4(addr)) return { v: 4, n: BigInt(ipv4ToInt(addr)) }
  if (net.isIPv6(addr)) {
    const n = ipv6ToBigInt(addr)
    if (n === null) return null
    if ((n >> 32n) === 0xffffn) return { v: 4, n: n & 0xffffffffn }
    return { v: 6, n }
  }
  return null
}

/** 解析 CIDR（无前缀长度时按单个地址）。非法返回 null。 */
export function parseCidr(text) {
  const [a, len] = String(text).split('/')
  const addr = parseAddr(a)
  if (!addr) return null
  const bits = addr.v === 4 ? 32 : 128
  const prefix = len === undefined ? bits : (/^\d+$/.test(len) ? Number(len) : -1)
  if (prefix < 0 || prefix > bits) return null
  const shift = BigInt(bits - prefix)
  return { v: addr.v, base: (addr.n >> shift) << shift, shift }
}

/** 来源地址是否落在任一网段内。 */
export function ipInCidrs(ip, cidrs) {
  const addr = parseAddr(ip)
  if (!addr) return false
  return cidrs.some((c) => c.v === addr.v && ((addr.n >> c.shift) << c.shift) === c.base)
}

const isLoopback = (ip) => {
  const a = parseAddr(ip)
  if (!a) return false
  return a.v === 4 ? (a.n >> 24n) === 127n : a.n === 1n
}

/* ---------- 路径防护 ---------- */

/** URL 路径 → root 内的相对段；含 ..、绝对路径、反斜杠、NUL、以点开头的段（原子写的临时文件、.portal）一律返回 null。 */
function safeSegments(urlPath) {
  let decoded
  try { decoded = decodeURIComponent(urlPath) } catch { return null }
  if (decoded.includes('\0') || decoded.includes('\\')) return null
  const segs = decoded.split('/').filter((s) => s !== '')
  if (segs.some((s) => s === '..' || s === '.' || s.startsWith('.'))) return null
  return segs
}

const within = (root, target) => target === root || target.startsWith(root + path.sep)

async function writeAtomic(file, text, seq) {
  const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + process.pid + '.' + seq + '.tmp')
  try {
    await writeFile(tmp, text, 'utf8')
    await rename(tmp, file)
  } catch (e) {
    try { await rm(tmp, { force: true }) } catch { /* 原始错误更重要 */ }
    throw e
  }
}

const versionOfBuf = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 16)

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    // 超限后不再保存，但把请求读完再回 413：直接断开连接，客户端收不到状态码，只看到连接重置。
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) { chunks.length = 0; return }
      chunks.push(c)
    })
    req.on('end', () => (size > MAX_BODY ? reject(new Error('body too large')) : resolve(Buffer.concat(chunks).toString('utf8'))))
    req.on('error', reject)
  })
}

/* ---------- 服务 ---------- */

/**
 * opts: { root, host?, port, allowCidrs: string[], agentConfig?: {api,key}, clock?, fetch?, debounceMs?, log? }
 * clock: { setTimer(fn, ms) => cancel }，默认系统定时器；测试注入假时钟。
 * 返回 { server, listen(), close() }；close() 会把尚在去抖的事件立即上报后再关闭。
 */
export function createPreviewServer(opts) {
  const cidrs = (opts.allowCidrs ?? []).map(parseCidr)
  if (cidrs.some((c) => c === null)) throw new Error('invalid --allow-cidr')
  const clock = opts.clock ?? { setTimer: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t) } }
  const doFetch = opts.fetch ?? globalThis.fetch
  const debounceMs = opts.debounceMs ?? DEBOUNCE_MS
  const log = opts.log ?? ((s) => process.stderr.write(s + '\n'))
  const agent = opts.agentConfig ?? null
  let rootReal = null
  let writeChain = Promise.resolve()
  let tmpSeq = 0
  const pending = new Map() // 相对路径 → { cancel }

  const serialize = (fn) => {
    const next = writeChain.then(fn, fn)
    writeChain = next.catch(() => {})
    return next
  }

  async function ensureRoot() {
    if (!rootReal) rootReal = await realpath(path.resolve(opts.root))
    return rootReal
  }

  /** URL 路径 → root 内真实文件（目录取 index.html）；不存在、越界、非普通文件一律 null，调用方统一 404。 */
  async function resolveFile(urlPath) {
    const segs = safeSegments(urlPath)
    if (!segs) return null
    const root = await ensureRoot()
    let target = path.join(root, ...segs)
    try {
      let st = await stat(target)
      if (st.isDirectory()) { target = path.join(target, 'index.html'); st = await stat(target) }
      const real = await realpath(target)
      if (!within(root, real) || !st.isFile()) return null
      return real
    } catch { return null }
  }

  /** 页面发来的 save：目标是发起请求的那个页面（Referer），没有 Referer 时取 save 所在目录的 index.html。 */
  async function resolveSaveTarget(req, urlPath) {
    const ref = req.headers.referer
    if (ref) {
      try {
        const u = new URL(ref)
        if (u.host === req.headers.host) {
          const f = await resolveFile(u.pathname)
          if (f && /\.html?$/i.test(f)) return f
        }
      } catch { /* 退回目录默认页 */ }
    }
    const dir = urlPath.replace(/[^/]*$/, '')
    const f = await resolveFile(dir)
    return f && /\.html?$/i.test(f) ? f : null
  }

  function json(res, status, obj) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(obj))
  }

  function sameOrigin(req) {
    const site = req.headers['sec-fetch-site']
    if (site && site !== 'same-origin') return false
    const origin = req.headers.origin
    if (!origin) return true
    try { return new URL(origin).host === req.headers.host } catch { return false }
  }

  async function postEvent(rel) {
    if (!agent) return
    const body = JSON.stringify({ title: EVENT_TITLE, text: '原型 ' + rel + ' 有新的页面写回，请用技能取批注、逐条处理并回复；无新批注则无需动作', dedupe_key: rel })
    for (let attempt = 1; attempt <= EVENT_MAX_ATTEMPTS; attempt++) {
      try {
        const r = await doFetch(agent.api.replace(/\/+$/, '') + '/agent/events', {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8', authorization: 'Bearer ' + agent.key },
          body,
        })
        if (r.status < 300) return
        // 410（链接已结束）、401、422 重试没有意义；429 与 5xx 稍后再试。
        if (r.status !== 429 && r.status < 500) { log('事件上报被拒绝：HTTP ' + r.status); return }
        log('事件上报失败：HTTP ' + r.status)
      } catch (e) { log('事件上报失败：' + (e && e.message)) }
      if (attempt < EVENT_MAX_ATTEMPTS) await new Promise((resolve) => { clock.setTimer(resolve, EVENT_RETRY_MS) })
    }
  }

  function scheduleEvent(rel) {
    pending.get(rel)?.cancel()
    const entry = { cancel: () => {}, rel }
    entry.cancel = clock.setTimer(() => { pending.delete(rel); void postEvent(rel) }, debounceMs)
    pending.set(rel, entry)
  }

  async function handle(req, res) {
    const ip = req.socket.remoteAddress ?? ''
    const readOnly = req.method === 'GET' || req.method === 'HEAD'
    // 回环只放行只读：本机的门户服务要对预览端口做 HEAD 探测；写回仍须来自放行网段。
    if (!ipInCidrs(ip, cidrs) && !(readOnly && isLoopback(ip))) { res.writeHead(403).end('forbidden'); return }

    const [urlPath, query = ''] = (req.url || '/').split('?')

    if (req.method === 'POST') {
      if (!sameOrigin(req)) { json(res, 403, { ok: false, error: 'cross-site write rejected' }); return }
      if (!/(^|\/)save$/.test(urlPath)) { res.writeHead(404).end('not found'); return }
      const file = await resolveSaveTarget(req, urlPath)
      if (!file) { res.writeHead(404).end('not found'); return }
      let body
      try { body = await readBody(req) } catch { json(res, 413, { ok: false, error: 'body too large' }); return }
      if (!/^\s*<!doctype html>/i.test(body) || !body.includes('ANNOTATIONS')) {
        json(res, 400, { ok: false, error: 'payload is not a prototype document' }); return
      }
      const want = req.headers['if-match'] || new URLSearchParams(query).get('v') || ''
      const outcome = await serialize(async () => {
        const now = versionOfBuf(await readFile(file))
        if (!want || want !== now) return { stale: true, now, latest: await readFile(file, 'utf8') }
        await writeAtomic(file, body, ++tmpSeq)
        return { stale: false, version: versionOfBuf(await readFile(file)) }
      })
      if (outcome.stale) { json(res, 409, { ok: false, error: 'stale', version: outcome.now, html: outcome.latest }); return }
      scheduleEvent(path.relative(await ensureRoot(), file).split(path.sep).join('/'))
      json(res, 200, { ok: true, version: outcome.version })
      return
    }

    if (!readOnly) { res.writeHead(405, { allow: 'GET, HEAD, POST' }).end(); return }
    const file = await resolveFile(urlPath)
    if (!file) { res.writeHead(404).end('not found'); return }
    const buf = await readFile(file)
    const ext = path.extname(file).toLowerCase()
    const headers = { 'content-type': MIME[ext] ?? 'application/octet-stream', 'content-length': buf.length, 'x-content-type-options': 'nosniff' }
    if (ext === '.html' || ext === '.htm') { headers['cache-control'] = 'no-store'; headers['x-proto-version'] = versionOfBuf(buf) }
    res.writeHead(200, headers)
    if (req.method === 'HEAD') res.end(); else res.end(buf)
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!res.headersSent) json(res, 500, { ok: false, error: String(e && e.message) })
      else res.destroy()
    })
  })

  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(opts.port, opts.host ?? '0.0.0.0', () => { server.off('error', reject); resolve(server.address()) })
    }),
    async close() {
      const rels = [...pending.values()]
      for (const e of rels) e.cancel()
      pending.clear()
      await writeChain.catch(() => {})
      await Promise.all(rels.map((e) => postEvent(e.rel)))
      await new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.() })
    },
  }
}

/* ---------- 命令行 ---------- */

function findAgentConfig(root, explicit) {
  // 托管运行时门户用环境变量交来接口地址与密钥（取自门户自己的链接记录）：优先于一切文件，也不再搜索 agent.json。
  // 工作区里的 .portal 对受限代理可写，读它会让宿主侧进程替代理向任意地址发请求。
  const api = process.env.PORTAL_AGENT_API
  const key = process.env.PORTAL_AGENT_KEY
  if (api && key) return { api, key }
  const candidates = []
  if (explicit) candidates.push(explicit)
  else {
    if (process.env.PORTAL_AGENT_CONFIG) candidates.push(process.env.PORTAL_AGENT_CONFIG)
    for (let d = path.resolve(root); ; d = path.dirname(d)) {
      candidates.push(path.join(d, '.portal', 'agent.json'))
      if (path.dirname(d) === d) break
    }
  }
  for (const c of candidates) {
    if (!existsSync(c)) continue
    const j = JSON.parse(readFileSync(c, 'utf8'))
    if (typeof j.api === 'string' && typeof j.key === 'string') return { api: j.api, key: j.key }
    throw new Error(c + ' 缺少 api 或 key')
  }
  return null
}

function parseArgs(argv) {
  const o = { allowCidrs: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const v = () => { if (i + 1 >= argv.length) throw new Error(a + ' 缺少参数'); return argv[++i] }
    if (a === '--root') o.root = v()
    else if (a === '--port') o.port = Number(v())
    else if (a === '--host') o.host = v()
    else if (a === '--allow-cidr') { o.allowCidrs.push(v()); while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) o.allowCidrs.push(argv[++i]) }
    else if (a === '--agent-config') o.agentConfig = v()
    else if (a === '--debounce-ms') o.debounceMs = Number(v())
    else if (a === '--foreground') o.foreground = true
    else throw new Error('未知参数 ' + a)
  }
  if (!o.root) throw new Error('缺少 --root')
  if (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535) throw new Error('--port 无效')
  if (o.allowCidrs.length === 0) throw new Error('缺少 --allow-cidr')
  return o
}

/**
 * 手工运行时的后台常驻方式（门户托管走 --foreground，不经这里）：派生一个脱离当前进程组的子进程（--foreground）承载服务，等它开始监听后本进程退出。
 * 原因：代理在一个回合里起预览后，回合要能结束；若服务挂在代理的后台任务下，代理进程会一直等它，回合永远交不了差。
 * 日志与进程号写在预览目录的上一级（工作区根）：.preview-server.log、.preview-server.pid。
 */
async function daemonize(argv, args) {
  const dir = path.dirname(path.resolve(args.root))
  const logFile = path.join(dir, '.preview-server.log')
  const pidFile = path.join(dir, '.preview-server.pid')
  const probe = () => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: args.port, method: 'HEAD', path: '/', timeout: 1000 }, (res) => { res.resume(); resolve(true) })
    req.on('error', () => resolve(false)); req.on('timeout', () => { req.destroy(); resolve(false) })
    req.end()
  })
  const fd = openSync(logFile, 'a')
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...argv, '--foreground'], { detached: true, stdio: ['ignore', fd, fd] })
  closeSync(fd)
  let exited = null
  child.on('exit', (code) => { exited = code ?? 1 })
  child.unref()
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100))
    if (exited !== null) break
    if (await probe()) {
      await writeFile(pidFile, String(child.pid) + '\n')
      process.stdout.write('原型预览服务已在后台启动：端口 ' + args.port + '（进程 ' + child.pid + '，日志 ' + logFile + '）\n')
      process.exit(0)
    }
  }
  if (await probe()) {
    process.stdout.write('端口 ' + args.port + ' 上已有预览服务在运行，沿用它。\n')
    process.exit(0)
  }
  let tail = ''
  try { tail = readFileSync(logFile, 'utf8').split('\n').slice(-5).join('\n') } catch { /* 无日志 */ }
  process.stderr.write('预览服务启动失败' + (exited !== null ? '（退出码 ' + exited + '）' : '（5 秒内未开始监听）') + '：\n' + tail + '\n')
  process.exit(1)
}

async function main() {
  let args
  let agentConfig
  try {
    args = parseArgs(process.argv.slice(2))
    agentConfig = findAgentConfig(args.root, args.agentConfig)
  } catch (e) {
    process.stderr.write('用法：node serve.mjs --root <目录> --port <端口> --allow-cidr <网段>... [--agent-config <.portal/agent.json>] [--foreground]\n' + (e && e.message) + '\n')
    process.exit(2)
  }
  if (!args.foreground) { await daemonize(process.argv.slice(2), args); return }
  const svc = createPreviewServer({ ...args, agentConfig })
  try { await svc.listen() } catch (e) {
    process.stderr.write('预览服务启动失败：' + (e && e.message) + '\n')
    process.exit(1)
  }
  process.stdout.write('原型预览服务已启动：端口 ' + args.port + '，根目录 ' + path.resolve(args.root) + (agentConfig ? '' : '（未找到 agent.json，不上报事件）') + '\n')
  let closing = false
  const bye = () => {
    if (closing) return
    closing = true
    setTimeout(() => process.exit(0), 5000).unref()
    svc.close().finally(() => process.exit(0))
  }
  process.on('SIGINT', bye)
  process.on('SIGTERM', bye)
  // 链接被收回或过期后，门户停会话不一定能停到这个已转入后台的服务；服务自己定期问门户，
  // 链接已结束（401/410）就退出，免得收回的链接仍在局域网上提供工作区内容。连不上门户（重启中）不算结束。
  if (agentConfig) {
    const timer = setInterval(async () => {
      if (await linkEnded(agentConfig)) { process.stderr.write('链接已结束，预览服务退出\n'); clearInterval(timer); bye() }
    }, Number(process.env.PREVIEW_ALIVE_CHECK_MS) || ALIVE_CHECK_MS)
  }
}

/** 问门户链接是否已结束：401（密钥失效）或 410（链接已结束）为结束；其他状态与网络错误都不算。 */
export async function linkEnded(agent, doFetch = globalThis.fetch) {
  try {
    const r = await doFetch(agent.api.replace(/\/+$/, '') + '/agent/whoami', { headers: { authorization: 'Bearer ' + agent.key } })
    return r.status === 401 || r.status === 410
  } catch { return false }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) await main()
