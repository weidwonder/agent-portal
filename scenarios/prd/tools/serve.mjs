#!/usr/bin/env node
// prd 场景的原型预览服务：门户以宿主身份托管，内网直连或经门户 /pv/<预览密钥>/ 转发。
//
// 批注协议与 dw-prd 的 preview.mjs serve 一致（页面一侧是框架里的 anno.js）：
//   - GET  /__anno/status?page=&client=  探测能否写回，取版本（磁盘字节 sha256 前 16 位）、版面与内容指纹、批注人名单；
//   - POST /__anno/sync?page=            只提交批注数据，服务在跨进程文件锁内合并、定位锚点、校验后原子写盘（含 sendBeacon）；
//   - POST /__anno/ask?page=             「让 AI 调整」：立即向门户上报外部事件；
//   - GET  /__anno/wait                  不支持（404）：门户用外部事件唤起代理，不需要等待命令；
//   - POST .../save                      旧版整页写回，回 410 protocol_replaced。
// page 参数是相对预览根的路径。合并、定位与写盘直接调用 dw-prd 的 preview.mjs（--dw-prd 指定），不另写一份。
// 发出的原型页由 renderServedPage 换上当前框架并打序号戳，再写入批注接口前缀 <meta name="anno-base">，
// 值按页面在预览根下的深度取 ./ 或若干个 ../，页面据此在任何路径前缀下找到接口。
// 与 preview.mjs 的差别：校验来源网段；一个目录下可有多层多个页面；没有本机作者（经门户转发时所有请求都来自回环，
// 区分不出作者），改删按浏览器编号归属（只防误操作，不是安全边界）；写回成功后去抖向门户代理接口上报外部事件；链接结束自检退出。
import http from 'node:http'
import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { fileURLToPath, pathToFileURL } from 'node:url'

const MAX_BODY = 32 * 1024 * 1024
const DEBOUNCE_MS = 20_000
const EVENT_TITLE = '页面批注'
const ASK_TITLE = '让 AI 调整'
/** 同一页两次「让 AI 调整」上报的最短间隔：间隔内再点直接回已在排队，不占门户的事件限额。 */
const ASK_COOLDOWN_MS = 10_000
/** 点过「让 AI 调整」后这么久内，该页的写回事件用「让 AI 调整」标题并带上「处理完告诉对方刷新」：两者同一去重键，排队时后到的会覆盖先到的。 */
const ASK_STICKY_MS = 10 * 60_000
/** 门户外部事件去重键的长度上限（字符）。 */
const DEDUPE_MAX = 80
const EVENT_RETRY_MS = 20_000
const EVENT_MAX_ATTEMPTS = 3
const ALIVE_CHECK_MS = 30_000
/** 自检发现链接已结束而退出时的退出码：门户据此区分「链接已结束」与意外退出，前者不重启。与 src/core/hosted.ts 的 LINK_ENDED_EXIT 同值，由测试钉住。 */
export const LINK_ENDED_EXIT = 3
/** 拒绝启动（--root 的真实路径在工作目录之外）时的退出码：门户按拒绝处理（告警并冷却），不退避重启。与 src/core/hosted.ts 的 SERVE_REFUSED_EXIT 同值，由测试钉住。 */
export const SERVE_REFUSED_EXIT = 4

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

const versionOfBuf = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 16)

class BodyTooLarge extends Error {}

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
    req.on('end', () => (size > MAX_BODY ? reject(new BodyTooLarge('body too large')) : resolve(Buffer.concat(chunks).toString('utf8'))))
    req.on('error', reject)
  })
}

/* ---------- 批注协议的本地小件（与 preview.mjs 的同名未导出函数同语义） ---------- */

/** 协议错误：status 为 HTTP 状态，code 进响应的 error 字段。 */
class AnnoError extends Error {
  constructor(code, status, message) { super(message); this.code = code; this.status = status }
}

/** preview.mjs 的 SyncError（errCode + status）或本地 AnnoError → { status, code, message }；其他错误返回 null。 */
function protocolError(e) {
  if (e instanceof AnnoError) return { status: e.status, code: e.code, message: e.message }
  if (e && typeof e.errCode === 'string' && Number.isInteger(e.status)) return { status: e.status, code: e.errCode, message: e.message }
  return null
}

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)

/** 同步请求的批注数据：四个数组、每条是对象、单条文字不超过 20,000 字符、总数不超过 10,000 条。 */
function checkPayload(data) {
  const bad = (m) => new AnnoError('bad_payload', 400, m)
  if (!isObj(data)) throw bad('缺少 data')
  let total = 0
  for (const k of ['items', 'global', 'replies', 'deleted']) {
    if (data[k] === undefined) continue
    if (!Array.isArray(data[k])) throw bad(k + ' 不是数组')
    for (const r of data[k]) {
      if (!isObj(r)) throw bad(k + ' 里有不是对象的条目')
      for (const x of [r, ...(Array.isArray(r.thread) ? r.thread : [])]) {
        total += 1
        if (x && typeof x.text === 'string' && x.text.length > 20000) throw bad('单条文字超过 20,000 字符')
      }
    }
  }
  if (total > 10000) throw bad('记录总数超过 10,000')
}

const ANNO_OPEN = '<script type="application/json" id="anno-data">'
const CLOSE_SCRIPT = '</scr' + 'ipt>'

/** 原型里的批注块（ANNOTATIONS 区内的 anno-data 脚本）；读不出返回 null。只用来取批注人名单。 */
function readAnnoBlock(html) {
  const b = html.indexOf('<!-- ANNOTATIONS:BEGIN')
  const e = b < 0 ? -1 : html.indexOf('<!-- ANNOTATIONS:END', b)
  const scope = b < 0 || e < 0 ? html : html.slice(b, e)
  const s = scope.indexOf(ANNO_OPEN)
  if (s < 0) return null
  const from = s + ANNO_OPEN.length
  const to = scope.indexOf(CLOSE_SCRIPT, from)
  if (to < 0) return null
  try { return JSON.parse(scope.slice(from, to)) } catch { return null }
}

/** 页面在预览根下的深度 → 批注接口前缀：/a.html、/sub 是 ./，/sub/a.html、/sub/ 是 ../，依次类推。用原始路径算，与浏览器解析相对路径一致。 */
export function annoBaseFor(urlPath) {
  const depth = (urlPath.match(/\//g) || []).length - 1
  return depth <= 0 ? './' : '../'.repeat(depth)
}

/** 在 </head> 之前写入 <meta name="anno-base">：已有就替换，没有就插在 <head> 开始标签之后；连 <head> 都没有时插在 doctype 之后，没有 doctype 放最前。与 dw-prd 的 withAnnoBase 同语义，自带一份是为了兼容没有它的 dw-prd 4.1.0。 */
export function injectAnnoBase(html, base) {
  const tag = '<meta name="anno-base" content="' + base + '">'
  const headEnd = html.search(/<\/head\s*>/i)
  const head = headEnd < 0 ? html : html.slice(0, headEnd)
  const old = /<meta\s+name=["']anno-base["'][^>]*>/i.exec(head)
  if (old) return html.slice(0, old.index) + tag + html.slice(old.index + old[0].length)
  const open = /<head(\s[^>]*)?>/i.exec(head)
  if (open) return html.slice(0, open.index + open[0].length) + tag + html.slice(open.index + open[0].length)
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html)
  return doctype ? html.slice(0, doctype[0].length) + tag + html.slice(doctype[0].length) : tag + html
}

/** 外部事件的去重键：页面相对路径；超过门户上限时截断并接上完整路径的哈希，仍一页一键。 */
export function eventKey(rel) {
  const chars = Array.from(rel)
  if (chars.length <= DEDUPE_MAX) return rel
  return chars.slice(0, DEDUPE_MAX - 17).join('') + '#' + createHash('sha256').update(rel).digest('hex').slice(0, 16)
}

/** 本服务用到的 preview.mjs 导出；缺任何一个都按 dw-prd 版本不匹配拒绝启动。 */
const DW_PRD_EXPORTS = ['renderServedPage', 'writeAnnotations', 'isPrototype', 'layoutHash', 'contentHash']

/** 载入 dw-prd 的 preview.mjs（它在被 import 时不执行命令）。 */
export async function loadDwPrd(file) {
  const m = await import(pathToFileURL(path.resolve(file)).href)
  const missing = DW_PRD_EXPORTS.filter((k) => typeof m[k] !== 'function')
  if (missing.length) throw new Error(file + ' 缺少导出 ' + missing.join('、') + '，dw-prd 版本不匹配')
  return m
}

/* ---------- 服务 ---------- */

/**
 * opts: { root, rootReal?, host?, port, allowCidrs: string[], dwPrd, agentConfig?: {api,key}, clock?, now?, fetch?, debounceMs?, log? }
 * dwPrd：loadDwPrd 载入的 preview.mjs 模块。
 * clock: { setTimer(fn, ms) => cancel }，默认系统定时器；测试注入假时钟。
 * 返回 { server, listen(), close() }；close() 会把尚在去抖的事件立即上报后再关闭。
 */
export function createPreviewServer(opts) {
  const cidrs = (opts.allowCidrs ?? []).map(parseCidr)
  if (cidrs.some((c) => c === null)) throw new Error('invalid --allow-cidr')
  const dw = opts.dwPrd
  if (!dw || DW_PRD_EXPORTS.some((k) => typeof dw[k] !== 'function')) throw new Error('dwPrd 缺少 ' + DW_PRD_EXPORTS.join('、'))
  const clock = opts.clock ?? { setTimer: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t) } }
  const now = opts.now ?? Date.now
  const doFetch = opts.fetch ?? globalThis.fetch
  const debounceMs = opts.debounceMs ?? DEBOUNCE_MS
  const log = opts.log ?? ((s) => process.stderr.write(s + '\n'))
  const agent = opts.agentConfig ?? null
  let rootReal = opts.rootReal ?? null // 命令行已核对过的根真实路径；缺省时首次使用时解析
  let writeChain = Promise.resolve()
  const pending = new Map() // 相对路径 → { cancel }
  const warned = new Set()
  const asked = new Map() // 相对路径 → 最近一次「让 AI 调整」上报成功的时刻
  const askTried = new Map() // 相对路径 → 最近一次向门户上报「让 AI 调整」的时刻（含接管中被搁置的），用于冷却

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

  const relOf = async (file) => path.relative(await ensureRoot(), file).split(path.sep).join('/')

  function json(res, status, obj) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(obj))
  }
  const fail = (res, status, code, message) => json(res, status, { ok: false, error: code, message })

  function sameOrigin(req) {
    const site = req.headers['sec-fetch-site']
    if (site && site !== 'same-origin') return false
    const origin = req.headers.origin
    if (!origin) return true
    try { return new URL(origin).host === String(req.headers.host ?? '').toLowerCase() } catch { return false }
  }

  /** 发一次外部事件：返回门户的响应（{status, body}），连不上返回 null。 */
  async function sendEvent(body) {
    try {
      const r = await doFetch(agent.api.replace(/\/+$/, '') + '/agent/events', {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8', authorization: 'Bearer ' + agent.key },
        body: JSON.stringify(body),
      })
      let parsed = null
      try { parsed = await r.json() } catch { /* 非 JSON 响应只看状态 */ }
      return { status: r.status, body: parsed }
    } catch (e) { log('事件上报失败：' + (e && e.message)); return null }
  }

  const askEvent = (rel) => ({ title: ASK_TITLE, text: '对方在原型 ' + rel + ' 上点了「让 AI 调整」：请用技能取批注、逐条处理并回复，处理完告诉对方刷新页面', dedupe_key: eventKey(rel) })
  const writeEvent = (rel) => {
    const at = asked.get(rel)
    if (at !== undefined && now() - at < ASK_STICKY_MS) {
      return { title: ASK_TITLE, text: '原型 ' + rel + ' 有新的页面写回（对方此前点过「让 AI 调整」）：请用技能取批注、逐条处理并回复，处理完告诉对方刷新页面；无新批注则无需动作', dedupe_key: eventKey(rel) }
    }
    return { title: EVENT_TITLE, text: '原型 ' + rel + ' 有新的页面写回，请用技能取批注、逐条处理并回复；无新批注则无需动作', dedupe_key: eventKey(rel) }
  }

  async function postEvent(rel) {
    if (!agent) return
    for (let attempt = 1; attempt <= EVENT_MAX_ATTEMPTS; attempt++) {
      const r = await sendEvent(writeEvent(rel))
      if (r && r.status < 300) return
      if (r) {
        // 410（链接已结束）、401、422 重试没有意义；429 与 5xx 稍后再试。
        if (r.status !== 429 && r.status < 500) { log('事件上报被拒绝：HTTP ' + r.status); return }
        log('事件上报失败：HTTP ' + r.status)
      }
      if (attempt < EVENT_MAX_ATTEMPTS) await new Promise((resolve) => { clock.setTimer(resolve, EVENT_RETRY_MS) })
    }
  }

  function scheduleEvent(rel) {
    pending.get(rel)?.cancel()
    const entry = { cancel: () => {}, rel }
    entry.cancel = clock.setTimer(() => { pending.delete(rel); void postEvent(rel) }, debounceMs)
    pending.set(rel, entry)
  }

  /** page 参数（相对预览根，缺省 "/"）→ 文件；找不到 404 page_not_found。 */
  async function pageOf(params) {
    const file = await resolveFile(params.get('page') || '/')
    if (!file) throw new AnnoError('page_not_found', 404, '找不到这个页面')
    return file
  }

  async function status(res, params) {
    const file = await pageOf(params)
    const raw = await readFile(file)
    const html = raw.toString('utf8')
    const proto = dw.isPrototype(html)
    const data = proto ? readAnnoBlock(html) : null
    const people = data && Array.isArray(data.people) ? data.people.filter(isObj) : []
    const client = params.get('client')
    const mine = people.find((p) => Array.isArray(p.clients) && p.clients.includes(client))
    json(res, 200, {
      ok: true, protocol: 1, mode: 'portal', writable: proto, canEditAll: false, askAi: !!agent,
      version: versionOfBuf(raw), layout: proto ? dw.layoutHash(html) : null, content: proto ? dw.contentHash(html) : null,
      people: people.map((p) => ({ name: p.name, prefix: p.prefix })),
      me: mine ? { name: mine.name, prefix: mine.prefix } : null,
    })
  }

  async function sync(req, res, params, ip) {
    const file = await pageOf(params)
    if (!dw.isPrototype(await readFile(file, 'utf8'))) throw new AnnoError('read_only_page', 403, '这个页面不是原型，只读')
    let payload
    try { payload = JSON.parse(await readBody(req)) } catch (e) {
      if (e instanceof BodyTooLarge) throw e
      throw new AnnoError('bad_payload', 400, '请求体不是 JSON')
    }
    if (!isObj(payload)) throw new AnnoError('bad_payload', 400, '请求体不是对象')
    checkPayload(payload.data)
    const pageLayout = payload.layout === undefined ? null : payload.layout
    const incoming = { items: [], global: [], replies: [], deleted: [], ...payload.data }
    const withLayout = (a) => (isObj(a) && !('layout' in a) ? { ...a, layout: pageLayout } : a)
    incoming.items = incoming.items.map((r) => (isObj(r.anchor) ? { ...r, anchor: withLayout(r.anchor) } : r))
    incoming.replies = incoming.replies.map((r) => (isObj(r.noteAnchor) ? { ...r, noteAnchor: withLayout(r.noteAnchor) } : r))
    // local 恒为 false：经门户转发时所有请求都来自回环，区分不出作者；改删按浏览器编号归属（只防误操作，不是安全边界）。
    const result = await serialize(() => dw.writeAnnotations(file, incoming, {
      origin: 'page', local: false, addr: ip, me: payload.me, now: new Date().toISOString(),
    }))
    if (result.changed) scheduleEvent(await relOf(file))
    json(res, 200, {
      ok: true, changed: result.changed,
      version: versionOfBuf(Buffer.from(result.html, 'utf8')), layout: dw.layoutHash(result.html), content: dw.contentHash(result.html),
      data: result.data,
      me: result.person ? { name: result.person.name, prefix: result.person.prefix, renamed: result.renamed } : null,
      ids: result.assigned, marks: result.marks, anchors: result.anchors, unanchored: result.unanchored,
      denied: result.denied,
    })
  }

  /**
   * 让 AI 调整：立即上报一次外部事件（与写回事件同一去重键，门户合并成一条），成功后取消该页尚在去抖的写回事件。
   * 同一页 ASK_COOLDOWN_MS 内再点直接回已在排队；门户回 queued:false（管理员接管中）时回 503，页面提示通知失败。
   */
  async function ask(req, res, params) {
    if (!agent) { req.resume(); fail(res, 404, 'ask_ai_disabled', '没有门户代理接口，不能通知 AI'); return }
    const file = await pageOf(params)
    if (!dw.isPrototype(await readFile(file, 'utf8'))) throw new AnnoError('read_only_page', 403, '这个页面不是原型，只读')
    await readBody(req) // 请求体（浏览器编号）不用：事件文字不带对方提交的任何内容
    const rel = await relOf(file)
    const last = askTried.get(rel)
    if (last !== undefined && now() - last < ASK_COOLDOWN_MS) {
      if (asked.get(rel) === last) { json(res, 200, { ok: true, at: new Date(last).toISOString(), alreadyQueued: true }); return }
      fail(res, 503, 'agent_paused', '管理员正在接管，暂时不能通知 AI'); return
    }
    const r = await sendEvent(askEvent(rel))
    if (!r || r.status >= 300) { fail(res, 502, 'notify_failed', '通知 AI 失败'); return }
    const at = now()
    askTried.set(rel, at)
    if (r.body && r.body.queued === false && !r.body.merged) { fail(res, 503, 'agent_paused', '管理员正在接管，暂时不能通知 AI'); return }
    asked.set(rel, at)
    pending.get(rel)?.cancel()
    pending.delete(rel)
    json(res, 200, { ok: true, at: new Date().toISOString(), alreadyQueued: !!(r.body && r.body.merged) })
  }

  async function page(req, res, urlPath) {
    const file = await resolveFile(urlPath)
    if (!file) { res.writeHead(404).end('not found'); return }
    const buf = await readFile(file)
    const ext = path.extname(file).toLowerCase()
    const headers = { 'content-type': MIME[ext] ?? 'application/octet-stream', 'x-content-type-options': 'nosniff' }
    let body = buf
    if (ext === '.html' || ext === '.htm') {
      headers['cache-control'] = 'no-store'
      headers['x-proto-version'] = versionOfBuf(buf)
      const html = buf.toString('utf8')
      if (dw.isPrototype(html)) {
        const served = await dw.renderServedPage(html, (mark) => {
          if (warned.has(file)) return
          warned.add(file)
          log(path.basename(file) + ' 缺批注框架分区标记（' + mark + '），页面用的是文件里的旧框架，批注写不回')
        })
        body = Buffer.from(injectAnnoBase(served, annoBaseFor(urlPath)), 'utf8')
      }
    }
    headers['content-length'] = body.length
    res.writeHead(200, headers)
    if (req.method === 'HEAD') res.end(); else res.end(body)
  }

  async function handle(req, res) {
    const ip = req.socket.remoteAddress ?? ''
    const readOnly = req.method === 'GET' || req.method === 'HEAD'
    // 回环只放行只读：本机的门户服务要对预览端口做 HEAD 探测；写回仍须来自放行网段（经门户转发时放行网段就是回环）。
    if (!ipInCidrs(ip, cidrs) && !(readOnly && isLoopback(ip))) { req.resume(); res.writeHead(403).end('forbidden'); return }

    const [urlPath, query = ''] = (req.url || '/').split('?')
    const params = new URLSearchParams(query)

    if (req.method === 'POST') {
      if (!sameOrigin(req)) { req.resume(); fail(res, 403, 'cross_site', '拒绝跨站写入'); return }
      if (/(^|\/)save$/.test(urlPath)) { req.resume(); fail(res, 410, 'protocol_replaced', '写回方式已更换，请刷新页面'); return }
      if (urlPath === '/__anno/sync') { await sync(req, res, params, ip); return }
      if (urlPath === '/__anno/ask') { await ask(req, res, params); return }
      req.resume(); res.writeHead(404).end('not found'); return
    }
    if (!readOnly) { req.resume(); res.writeHead(405, { allow: 'GET, HEAD, POST' }).end(); return }
    if (urlPath === '/__anno/status' && req.method === 'GET') { await status(res, params); return }
    if (urlPath === '/__anno/wait') { fail(res, 404, 'not_supported', '门户用外部事件通知代理，没有等待命令'); return }
    if (urlPath.startsWith('/__anno/')) { res.writeHead(404).end('not found'); return }
    await page(req, res, urlPath)
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (res.headersSent) { res.destroy(); return }
      if (e instanceof BodyTooLarge) { fail(res, 413, 'payload_too_large', '请求体超过 32 MiB'); return }
      const p = protocolError(e)
      if (p) { fail(res, p.status, p.code, p.message); return }
      fail(res, 500, 'write_failed', String((e && e.message) || e))
    })
  })

  return {
    server,
    listen: async () => {
      // 启动时就固定根目录的真实路径：此后目录被换成符号链接，请求解析出的真实路径落在固定根之外，一律 404。
      await ensureRoot()
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(opts.port, opts.host ?? '0.0.0.0', () => { server.off('error', reject); resolve(server.address()) })
      })
    },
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
    else if (a === '--dw-prd') o.dwPrd = v()
    else if (a === '--debounce-ms') o.debounceMs = Number(v())
    else throw new Error('未知参数 ' + a)
  }
  if (!o.root) throw new Error('缺少 --root')
  if (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535) throw new Error('--port 无效')
  if (o.allowCidrs.length === 0) throw new Error('缺少 --allow-cidr')
  if (!o.dwPrd) throw new Error('缺少 --dw-prd')
  return o
}

async function main() {
  let args
  let agentConfig
  try {
    args = parseArgs(process.argv.slice(2))
    agentConfig = findAgentConfig(args.root, args.agentConfig)
  } catch (e) {
    process.stderr.write('用法：node serve.mjs --root <目录> --port <端口> --allow-cidr <网段>... --dw-prd <dw-prd 的 scripts/preview.mjs> [--agent-config <.portal/agent.json>]\n' + (e && e.message) + '\n')
    process.exit(2)
  }
  // 服务由门户以宿主身份托管、工作目录是工作区根：根目录的真实路径必须落在工作目录的真实路径之内，
  // 防止代理把预览目录换成指向工作区外的符号链接，让宿主目录被公开读写。
  let rootReal
  try {
    const cwdReal = await realpath(process.cwd())
    rootReal = await realpath(path.resolve(args.root))
    if (!within(cwdReal, rootReal)) throw new Error('--root 的真实路径 ' + rootReal + ' 不在工作目录 ' + cwdReal + ' 之内')
  } catch (e) {
    process.stderr.write('预览服务拒绝启动：' + (e && e.message) + '\n')
    process.exit(SERVE_REFUSED_EXIT)
  }
  // 合并与写盘用 dw-prd 自己的实现：载不进或版本不匹配就拒绝启动，不退回旧协议。
  // 它以宿主身份执行：文件的真实路径落在工作目录（代理可写）之内时同样拒绝。
  let dwPrd
  try {
    const dwReal = await realpath(path.resolve(args.dwPrd))
    if (within(await realpath(process.cwd()), dwReal)) throw new Error(dwReal + ' 在工作目录之内，不载入')
    dwPrd = await loadDwPrd(dwReal)
  } catch (e) {
    process.stderr.write('预览服务拒绝启动：载入 dw-prd 失败：' + (e && e.message) + '\n')
    process.exit(SERVE_REFUSED_EXIT)
  }
  const svc = createPreviewServer({ ...args, rootReal, agentConfig, dwPrd })
  try { await svc.listen() } catch (e) {
    process.stderr.write('预览服务启动失败：' + (e && e.message) + '\n')
    process.exit(1)
  }
  process.stdout.write('原型预览服务已启动：端口 ' + args.port + '，根目录 ' + path.resolve(args.root) + (agentConfig ? '' : '（未找到 agent.json，不上报事件）') + '\n')
  let closing = false
  const bye = (code = 0) => {
    if (closing) return
    closing = true
    setTimeout(() => process.exit(code), 5000).unref()
    svc.close().finally(() => process.exit(code))
  }
  process.on('SIGINT', () => bye())
  process.on('SIGTERM', () => bye())
  // 门户停服务靠信号；服务另外定期问门户，链接已结束（401/410）就以 LINK_ENDED_EXIT 退出，
  // 免得门户没能停到它时，收回的链接仍在局域网上提供工作区内容。连不上门户（重启中）不算结束。
  if (agentConfig) {
    const timer = setInterval(async () => {
      if (await linkEnded(agentConfig)) { process.stderr.write('链接已结束，预览服务退出\n'); clearInterval(timer); bye(LINK_ENDED_EXIT) }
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
