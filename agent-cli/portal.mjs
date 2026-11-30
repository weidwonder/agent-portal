#!/usr/bin/env node
// 代理命令：把代理会话里的动作转成对本机代理接口（监听 C）的请求。只用 Node 内置模块。
// 接口地址与链接密钥取自 .portal/agent.json（从当前目录向上找）或环境变量 PORTAL_AGENT_CONFIG。
// 退出码：0 成功；1 一般失败（连不上、鉴权失败、用法错误）；2 入参校验失败；3 求助仍在等待；4 求助被取消。
// action 子命令例外：动作进程的退出码原样作为本命令的退出码（超时为 124）；没有 --input 时读标准输入，3 秒内没有任何数据按空对象 {}，标准输入是终端则报用法错误（退出 2）。
import { createReadStream, writeSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { dirname, join, parse, resolve, sep } from 'node:path'

const COMMANDS = ['ask', 'say', 'send-file', 'register', 'event', 'action', 'status', 'notice', 'whoami']
const ACTION_TIMEOUT_EXIT = 124 // 与 coreutils timeout 一致
const STDIN_IDLE_MS = 3000 // action 没有 --input 时，标准输入这么久一个字节都没来就按空输入处理
const DEFAULT_ASK_WAIT = 100 // 秒；whoami 取不到时的兜底
const POLL_SECONDS = 100 // 单次长轮询的上限
const MIN_POLL_MS = 300 // 服务立刻返回 pending 时的最小间隔，避免空转

class Exit extends Error {
  constructor(code, message) { super(message ?? ''); this.code = code }
}

// 同步写：紧接着 process.exit 时管道里的输出也不会被截断。
const emit = (fd, s) => { const b = Buffer.from(s.endsWith('\n') ? s : s + '\n'); for (let o = 0; o < b.length;) o += writeSync(fd, b, o) }
const out = (s) => emit(1, s)
const err = (s) => emit(2, s)

function parseArgs(argv) {
  const flags = {}; const pos = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const k = a.slice(2); const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) { flags[k] = true } else { flags[k] = v; i++ }
    } else pos.push(a)
  }
  return { flags, pos }
}

async function findConfig() {
  const explicit = process.env.PORTAL_AGENT_CONFIG
  let path = explicit
  if (!path) {
    let dir = process.cwd()
    for (;;) {
      const p = join(dir, '.portal', 'agent.json')
      if (await stat(p).then((s) => s.isFile(), () => false)) { path = p; break }
      const up = dirname(dir)
      if (up === dir) break
      dir = up
    }
  }
  if (!path) throw new Exit(1, '找不到 .portal/agent.json（从当前目录向上查找，或设置 PORTAL_AGENT_CONFIG）')
  let cfg
  try { cfg = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')) } catch { throw new Exit(1, '读不了代理接口配置：' + path) }
  if (!cfg || typeof cfg.api !== 'string' || typeof cfg.key !== 'string') throw new Exit(1, '代理接口配置缺少 api 或 key：' + path)
  return cfg
}

/** 发一次请求，返回 {status, json, text}。body 为字符串、Buffer 或可读流（流式时必须给 length）。 */
function request(cfg, method, pathAndQuery, { body, length, headers, timeoutMs } = {}) {
  return new Promise((ok, fail) => {
    const url = new URL(pathAndQuery, cfg.api.endsWith('/') ? cfg.api : cfg.api + '/')
    const lib = url.protocol === 'https:' ? https : http
    const h = { authorization: 'Bearer ' + cfg.key, ...headers }
    const isStream = body && typeof body.pipe === 'function'
    if (typeof body === 'string') h['content-length'] = String(Buffer.byteLength(body))
    else if (isStream) h['content-length'] = String(length)
    const req = lib.request(url, { method, headers: h, timeout: timeoutMs ?? 30000 }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json
        try { json = text ? JSON.parse(text) : undefined } catch { json = undefined }
        ok({ status: res.statusCode ?? 0, json, text })
      })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', fail)
    if (isStream) { body.on('error', (e) => req.destroy(e)); body.pipe(req) } else req.end(body)
  })
}

async function call(cfg, method, path, opts) {
  try { return await request(cfg, method, path, opts) } catch {
    throw new Exit(1, '连不上代理接口（' + cfg.api + '）。服务可能在重启，稍后重试。')
  }
}

/** 把非成功状态翻成退出码与说明；成功则原样返回响应。 */
function check(res) {
  if (res.status >= 200 && res.status < 300) return res
  if (res.status === 422) {
    const errors = Array.isArray(res.json?.errors) ? res.json.errors : ['请求被拒绝（422）']
    out('入参校验失败：\n' + errors.map((e) => '- ' + e).join('\n'))
    throw new Exit(2)
  }
  const why = {
    401: '链接密钥无效（401）。', 404: '没有这个动作：场景没有声明它（404）。', 410: '链接已结束（410），不要再重试。', 413: '内容超过上限（413）。',
    429: '请求过于频繁（429），已被丢弃，稍后再试。', 507: '往来文件目录不可用（507），文件没有发出；用 ask 请管理员处理。',
  }[res.status] ?? '请求失败（' + res.status + '）。'
  throw new Exit(1, why)
}

async function readStdin() {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

/** 标准输入的内容；idleMs 内一个字节都没来（管道开着但没人写）按没有输入处理，不挂住命令。 */
async function readStdinOrNone(idleMs) {
  let timer
  const none = new Promise((ok) => { timer = setTimeout(() => ok(null), idleMs) })
  const first = (async () => {
    const it = process.stdin[Symbol.asyncIterator]()
    const chunks = []
    for (;;) {
      const r = await it.next()
      clearTimeout(timer)
      if (r.done) break
      chunks.push(r.value)
    }
    return Buffer.concat(chunks).toString('utf8')
  })()
  const res = await Promise.race([none, first])
  if (res === null) process.stdin.destroy()
  return res ?? ''
}

/** --text 或 --text-file 给的文字；两者都没有返回 undefined。 */
async function readTextFlag(flags) {
  if (typeof flags.text === 'string') return flags.text
  if (typeof flags['text-file'] === 'string') return stripBom(await readFile(flags['text-file'], 'utf8').catch(() => { throw new Exit(1, '读不了文件：' + flags['text-file']) }))
  return undefined
}

const stripBom = (s) => s.replace(/^\uFEFF/, '')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function formatAnswered(r) {
  const lines = ['求助已答复。']
  for (const a of r.answers ?? []) {
    const parts = []
    if (a.selected?.length) parts.push('选择：' + a.selected.join('、'))
    if (a.other) parts.push('其他：' + a.other)
    if (a.text) parts.push('回答：' + a.text)
    if (a.note) parts.push('补充：' + a.note)
    lines.push('- answers[' + a.index + ']  ' + (parts.join('；') || '（空）'))
  }
  if (r.client_messages?.length) {
    lines.push('等待期间对方新发的消息：')
    for (const m of r.client_messages) {
      const files = m.files?.length ? '（附件：' + m.files.map((f) => f.name).join('、') + '）' : ''
      lines.push('- [' + m.ts + '] ' + m.text + files)
    }
  }
  return lines.join('\n')
}

async function whoami(cfg) {
  const res = await call(cfg, 'GET', '/agent/whoami')
  return res.status === 200 ? res.json : undefined
}

async function cmdAsk(cfg, { flags }) {
  let askId = typeof flags.resume === 'string' ? flags.resume : undefined
  if (!askId) {
    let raw
    if (typeof flags.file === 'string') raw = await readFile(flags.file, 'utf8').catch(() => { throw new Exit(1, '读不了文件：' + flags.file) })
    else raw = await readStdin()
    let body
    try { body = JSON.parse(stripBom(raw)) } catch { out('入参校验失败：\n- 问题内容不是有效的 JSON'); throw new Exit(2) }
    const res = check(await call(cfg, 'POST', '/agent/asks', { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }))
    askId = res.json.ask_id
  }
  const me = await whoami(cfg)
  const deadline = Date.now() + (me?.ask_wait ?? DEFAULT_ASK_WAIT) * 1000
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) { out('STILL_WAITING ' + askId); throw new Exit(3) }
    const wait = Math.min(POLL_SECONDS, Math.max(1, Math.ceil(remaining / 1000)))
    const t0 = Date.now()
    const res = check(await call(cfg, 'GET', '/agent/asks/' + encodeURIComponent(askId) + '?wait=' + wait, { timeoutMs: (wait + 15) * 1000 }))
    const r = res.json
    if (r.status === 'answered') { out(formatAnswered(r)); return }
    if (r.status === 'cancelled') { out('CANCELLED ' + r.reason); throw new Exit(4) }
    const spent = Date.now() - t0
    if (spent < MIN_POLL_MS) await sleep(MIN_POLL_MS - spent)
  }
}

async function cmdSay(cfg, { flags }) {
  const text = await readTextFlag(flags)
  if (!text) throw new Exit(2, '用法：say --text <文字> 或 --text-file <文件>')
  const res = check(await call(cfg, 'POST', '/agent/say', { body: JSON.stringify({ text }), headers: { 'content-type': 'application/json' } }))
  out(String(res.json.seq))
}

async function cmdSendFile(cfg, { flags, pos }) {
  const path = pos[0]
  if (!path) throw new Exit(2, '用法：send-file <路径> [--note <说明>]')
  const abs = resolve(path)
  const real = await realpath(abs).catch(() => { throw new Exit(1, '文件不存在：' + path) })
  for (const p of [abs, real]) {
    if (p.split(sep).includes('.portal')) throw new Exit(1, '拒绝发送：路径位于 .portal 目录内')
  }
  const st = await stat(real)
  if (!st.isFile()) throw new Exit(1, '拒绝发送：不是普通文件：' + path)
  const me = await whoami(cfg)
  if (me?.file_mb && st.size > me.file_mb * 1024 * 1024) throw new Exit(1, '拒绝发送：文件 ' + st.size + ' 字节，超过单文件上限 ' + me.file_mb + ' MB')
  const name = parse(abs).base
  const q = 'name=' + encodeURIComponent(name) + '&note=' + encodeURIComponent(typeof flags.note === 'string' ? flags.note : '')
  const res = check(await call(cfg, 'PUT', '/agent/files?' + q, { body: createReadStream(real), length: st.size, timeoutMs: 600000 }))
  out('id=' + res.json.id + ' bytes=' + res.json.bytes + ' sha256=' + res.json.sha256)
}

async function cmdRegister(cfg, { flags }) {
  const need = (k) => { if (typeof flags[k] !== 'string') throw new Exit(2, '缺少参数 --' + k) }
  need('kind'); need('title')
  const base = { kind: flags.kind, title: flags.title, note: typeof flags.note === 'string' ? flags.note : '' }
  let body
  if (flags.kind === 'preview') {
    const port = typeof flags.port === 'string' ? Number(flags.port) : cfg.preview_port
    body = { ...base, port, ...(typeof flags.path === 'string' ? { path: flags.path } : {}) }
  } else if (flags.kind === 'file') {
    need('file-id')
    body = { ...base, file_id: flags['file-id'] }
  } else throw new Exit(2, "--kind 只能是 preview 或 file")
  const res = check(await call(cfg, 'POST', '/agent/artifacts', { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }))
  out(res.json.url ?? ('id=' + res.json.id))
  if (res.json.reachable === false) err('提示：预览暂不可达；门户会尝试恢复，持续不可达请用 ask 请管理员处理。')
}

async function cmdEvent(cfg, { flags }) {
  if (typeof flags.title !== 'string' || typeof flags.text !== 'string') throw new Exit(2, '用法：event --title <标题> --text <文字> [--dedupe-key <键>]')
  const body = { title: flags.title, text: flags.text, ...(typeof flags['dedupe-key'] === 'string' ? { dedupe_key: flags['dedupe-key'] } : {}) }
  const res = check(await call(cfg, 'POST', '/agent/events', { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }))
  out('queued=' + res.json.queued + ' merged=' + res.json.merged)
}

async function cmdAction(cfg, { flags, pos }) {
  const name = pos[0]
  if (!name) throw new Exit(2, '用法：action <动作名> [--input <JSON 文件>]（也可从标准输入给 JSON）')
  let raw
  if (typeof flags.input === 'string') raw = await readFile(flags.input, 'utf8').catch(() => { throw new Exit(1, '读不了文件：' + flags.input) })
  else if (process.stdin.isTTY) throw new Exit(2, '用法：action <动作名> --input <JSON 文件>（或从标准输入给 JSON）；没有输入时用 --input 指向内容为 {} 的文件')
  else raw = await readStdinOrNone(STDIN_IDLE_MS)
  let body = {}
  if (stripBom(raw).trim() !== '') {
    try { body = JSON.parse(stripBom(raw)) } catch { out('入参校验失败：\n- 动作输入不是有效的 JSON'); throw new Exit(2) }
  }
  const timeoutMs = 10 * 60 * 1000 + 15000 // 动作时限最长 600 秒
  const res = check(await call(cfg, 'POST', '/agent/actions/' + encodeURIComponent(name), { body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, timeoutMs }))
  if (res.json.output) out(res.json.output)
  if (res.json.exit_code === null) throw new Exit(ACTION_TIMEOUT_EXIT)
  if (res.json.exit_code !== 0) throw new Exit(res.json.exit_code)
}

async function cmdStatus(cfg, { flags }) {
  const text = await readTextFlag(flags)
  if (text === undefined) throw new Exit(2, '用法：status --text <文字> 或 --text-file <文件>（多行；覆盖式上报，空文字清除）')
  const res = check(await call(cfg, 'PUT', '/agent/status', { body: JSON.stringify({ text }), headers: { 'content-type': 'application/json' } }))
  out('lines=' + res.json.lines)
}

async function cmdNotice(cfg, { flags }) {
  const text = await readTextFlag(flags)
  if (!text || !text.trim()) throw new Exit(2, '用法：notice --text <文字> 或 --text-file <文件>')
  check(await call(cfg, 'POST', '/agent/notices', { body: JSON.stringify({ text }), headers: { 'content-type': 'application/json' } }))
  out('ok')
}

async function cmdWhoami(cfg) {
  const me = await whoami(cfg)
  if (!me) throw new Exit(1, '自检失败：接口没有返回身份信息')
  out('预览端口：' + me.preview_port)
  out('工作区：' + (me.workspace ?? '（未知）'))
  out('求助单次最长等待：' + me.ask_wait + ' 秒')
  out('可用命令：' + COMMANDS.join('、'))
}

/** 各命令允许的裸参数个数（其余命令为 0）。 */
const POSITIONALS = { 'send-file': 1, action: 1 }

const HANDLERS = { ask: cmdAsk, say: cmdSay, 'send-file': cmdSendFile, register: cmdRegister, event: cmdEvent, action: cmdAction, status: cmdStatus, notice: cmdNotice, whoami: cmdWhoami }

async function main() {
  const [sub, ...rest] = process.argv.slice(2)
  const handler = HANDLERS[sub]
  if (!handler) throw new Exit(1, '用法：portal.mjs <' + COMMANDS.join('|') + '> …')
  const args = parseArgs(rest)
  // 多出来的裸参数几乎都是参数值含空格却没加引号，被 shell 拆开了；照收会把文字静默截断，所以直接报错让调用方重来。
  const maxPos = POSITIONALS[sub] ?? 0
  if (args.pos.length > maxPos) throw new Exit(2, '多出参数：' + args.pos.slice(maxPos).join(' ') + '。参数值里有空格时要整体加引号，长文字改用 --text-file <文件>')
  const cfg = await findConfig()
  await handler(cfg, args)
}

main().then(() => process.exit(0), (e) => {
  if (e instanceof Exit) { if (e.message) err(e.message); process.exit(e.code) }
  err('命令内部出错：' + (e && e.message ? e.message : String(e)))
  process.exit(1)
})
