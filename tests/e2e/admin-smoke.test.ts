import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import type { AskView, LinkDetail, LinkRow, ScenarioCard } from '../../src/types/api.js'
import type { MessageRecord } from '../../src/types/message.js'
import { sampleLink } from '../helpers/sampleLink.js'
import { FDocument, FElement, FNode } from './fakeDom.js'

// 管理台冒烟（AC-018 AC-019 AC-038 AC-030 界面侧）：
// 用最小 DOM 替身 + 假 fetch + 假 EventSource 驱动真实的 web/admin 模块，断言结构、事件接线与显隐。
// 未覆盖：真实浏览器排版（列宽逐列一致、左右布局）——座位沙箱不允许运行浏览器，留给联调。

const WEB = join(import.meta.dirname, '../../web/admin')
const doc = new FDocument()
;(globalThis as any).document = doc
;(globalThis as any).Node = FNode

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const flush = async () => { for (let i = 0; i < 6; i++) await sleep(5) }

// 目录选择器：打开面板，选 /r 下的某个 git 仓库。
async function pickFav(t: { q(s: string): FElement }, name: string) {
  t.q('[data-act=open-picker]').click()
  await flush()
  t.q('.ap-dir[data-path=/r/' + name + '] [data-act=pick-dir]').click()
  await flush()
}

// ---------- 假后端 ----------
interface Call { method: string; path: string; body?: any }
interface World {
  authed: boolean; me: Record<string, unknown>; rows: LinkRow[]; detail: LinkDetail; pending: AskView[]; history: AskView[]
  scenarios: ScenarioCard[]; calls: Call[]; es: FakeES | null; createError?: { status: number; body: unknown }; createGate?: Promise<void>; createResult?: { removed_paths: string[] }; silentStream?: boolean; systemResult?: string; mergeConflictOnce: boolean; copyMerge?: boolean
  passwordGate?: Promise<void>; passwordError?: { status: number; body: unknown }
  /** 批量彻底删除时这些链接编号删除失败（失败清单里带原因）。 */
  purgeFail?: string[]
}
class FakeES {
  static last: FakeES | null = null
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  closed = false
  constructor(public url: string) { FakeES.last = this; queueMicrotask(() => this.onopen?.()) }
  close() { this.closed = true }
  emit(ev: unknown) { this.onmessage?.({ data: JSON.stringify(ev) }) }
}

const msg = (seq: number, role: MessageRecord['role'], text: string, over: Partial<MessageRecord> = {}): MessageRecord =>
  ({ seq, ts: '2026-11-26T02:05:00.000Z', role, kind: 'chat', text, file_ids: [], client_visible: true, takeover: false, ...over })

const ask = (id: string, over: Partial<AskView> = {}): AskView => ({
  id, ts: new Date().toISOString(), status: 'pending', origin: 'agent', hold_text: '稍等，因为项目里没写审批级数，我在请管理员确认。',
  reason: '审批级数没写', verb: '确认', matter: '审批级数', background: '项目文档里没有写审批最多分几级。', tried: ['读了 12 份文档', '搜了代码'],
  questions: [
    { header: '审批级数', question: '最多几级？', kind: 'single', options: [{ label: '两级', description: '' }, { label: '三级', description: '' }] },
    { header: '通知对象', question: '通知谁？', kind: 'multi', options: [{ label: '申请人', description: '' }, { label: '主管', description: '' }] },
    { header: '补充', question: '还有别的规则吗？', kind: 'free' },
  ],
  link_id: 'lk_00000001', link_label: '产品经理乙', link_params: { project: 'Ace', branch: 'feature/contract-approval' }, ...over,
})

function makeWorld(): World {
  const link = sampleLink({ label: '产品经理甲', client: { ip: '192.168.50.31', host_name: '甲的电脑', ips_seen: [] }, params: { project: 'Ace', branch: 'feat/x' } })
  const row = (id: string, label: string, st: LinkRow['chat_status'], ag: LinkRow['agent_status'], over: Partial<LinkRow> = {}): LinkRow => ({
    id, label, client: { ip: '10.0.0.' + id.length }, ip_lock: { locked: false }, scenario: 'prd', params: { project: 'Ace', branch: 'feat/' + id },
    chat_status: st, agent_status: ag, agent_info: {}, status: st === 'expired' || st === 'revoked' || st === 'prepare_failed' ? st : 'active', created_at: new Date().toISOString(), expires_in_days: 7, self_test: false, queued: false, url: 'http://192.168.50.20:7300/l/TOK' + id, last_activity: new Date().toISOString(), ...over,
  })
  return {
    authed: false, me: { admin_name: '管理员' }, calls: [], es: null, mergeConflictOnce: false,
    rows: [row('a', '产品经理甲', 'talk', 'working'), row('bb', '产品经理乙', 'talk', 'help'), row('ccc', '产品经理丙', 'talk', 'working'), row('dddd', '产品经理丁', 'expired', 'stopped')],
    detail: {
      link, chat_status: 'talk', agent_status: 'working', agent_info: { turn_sent_at: new Date(Date.now() - 120_000).toISOString() }, messages: [msg(1, 'client', '我想给开票加红冲'), msg(2, 'agent', '先确认三件事'), msg(3, 'admin', '金额不能大于原发票'), msg(4, 'system', '代理开始整理 PRD')],
      session: { name: 'ps-1', turns: 4, resumes: 1, running_ms: 7_200_000, runner_failed: false }, artifacts: [
        { id: 'art_1', kind: 'preview', title: '原型预览', note: '3 页', registered_at: '', url: 'http://192.168.50.20:7311/', port: 7311, reachable: true }],
      files: [{ id: 'f_1', name: '流程图.png', bytes: 2048, sha256: 'x', ts: '2026-11-26T02:05:00.000Z', direction: 'client_to_agent' },
        { id: 'f_2', name: 'PRD.docx', bytes: 4096, sha256: 'y', ts: '2026-11-26T02:06:00.000Z', direction: 'agent_to_client' }],
      files_dir: '/stub/data/links/a/files', asks: [], actions: { extend: true, restore: false, revoke: true, retry_prepare: false, unpause: false, takeover: true, cancel_takeover: false, release: false, ip_lock: true, merge_back: true, purge: false },
      url: 'http://192.168.50.20:7300/l/TOKdetail',
    },
    pending: [], history: [ask('old_1', { status: 'answered', answers: [{ index: 0, selected: ['保留'] }], answered_at: '2026-11-25T08:00:00.000Z' })],
    scenarios: [
      { name: 'prd', title: 'PRD 与原型对话', summary: '写 PRD 与原型', card: { description: '和代理一起写 PRD', artifacts: ['PRD 文件'], notes: ['代理只能接触指定项目'] },
        params: [{ key: 'project', label: '项目', required: true, type: 'dir', roots: ['/r'], git: 'optional' }, { key: 'branch', label: '分支', required: true, type: 'branch', depends_on: 'project' }] },
      { name: 'walk', title: '验收走查', summary: '逐条核对', card: { description: '走查', artifacts: [], notes: [] }, params: [{ key: 'list', label: '清单', required: true, type: 'string' }] },
    ],
  }
}

function backend(w: World) {
  const json = (status: number, body: unknown) => ({
    ok: status < 400, status, headers: { get: () => 'application/json' }, text: async () => (body === undefined ? '' : JSON.stringify(body)),
  })
  return async (url: string, init: { method: string; body?: string }) => {
    const path = url.replace('/admin/api', '')
    const body = init.body ? JSON.parse(init.body) : undefined
    w.calls.push({ method: init.method, path, body })
    if (path === '/login') return body.password === 'pw' ? (w.authed = true, json(200, { ok: true })) : json(401, { error: 'bad' })
    if (!w.authed) return json(401, { error: 'unauthorized' })
    if (path === '/me') return json(200, w.me)
    if (path === '/logout') { w.authed = false; return json(200, {}) }
    if (path === '/links' && init.method === 'GET') return json(200, w.rows)
    if (path === '/links?status=all' && init.method === 'GET') return json(200, w.rows)
    if (path === '/links/purge') {
      const hit = w.rows.filter((r) => body.statuses.includes(r.status) && (!body.ids || body.ids.includes(r.id)))
      const failed = hit.filter((r) => w.purgeFail?.includes(r.id)).map((r) => ({ id: r.id, label: r.label, reason: '代理会话没能停下，未删除任何内容；请稍后再试' }))
      return json(200, { deleted: hit.filter((r) => !failed.some((f) => f.id === r.id)).map((r) => ({ id: r.id, label: r.label })), failed })
    }
    if (path === '/links/lk_00000001' && init.method === 'DELETE') return json(200, { ok: true })
    if (path === '/links' && init.method === 'POST' && w.createGate) await w.createGate
    if (path === '/links' && init.method === 'POST') return w.createError ? json(w.createError.status, w.createError.body) : json(200, { link: sampleLink(w.createResult ?? {}), url: 'http://192.168.50.20:7300/l/TTTT', words: '请打开此链接：http://192.168.50.20:7300/l/TTTT' })
    if (path === '/scenarios') return json(200, w.scenarios)
    if (path.startsWith('/scenarios/prd/dirs')) {
      const u = new URL('http://x' + path); const p = u.searchParams.get('path'); const q = (u.searchParams.get('q') ?? '').toLowerCase()
      if (!p) return json(200, { path: null, git: false, crumbs: [], truncated: false, entries: [{ name: '/r', path: '/r', git: false }] })
      const tree: Record<string, { name: string; git: boolean }[]> = {
        '/r': [{ name: 'Ace', git: true }, { name: 'notes', git: false }, { name: 'Other', git: true }],
        '/r/notes': [{ name: 'deep', git: false }, { name: 'repo2', git: true }],
        '/r/Ace': [], '/r/Other': [],
      }
      if (!tree[p]) return json(403, { error: 'rejected', message: 'path is outside the allowed roots' })
      const crumbs = p.split('/').filter(Boolean).map((n, i, a) => ({ name: i === 0 ? '/' + n : n, path: '/' + a.slice(0, i + 1).join('/') }))
      return json(200, { path: p, git: ['/r/Ace', '/r/Other'].includes(p), crumbs, truncated: false, entries: tree[p].filter((e) => e.name.toLowerCase().includes(q)).map((e) => ({ name: e.name, path: p + '/' + e.name, git: e.git })) })
    }
    if (path.startsWith('/scenarios/prd/options')) return json(200, path.includes('param=project') ? ['Ace', 'Other'] : ['main', 'feat/x'])
    if (path === '/asks?status=pending') return json(200, w.pending)
    if (path === '/asks?status=history') return json(200, w.history)
    const am = /^\/asks\/([^/]+)\/answer$/.exec(path)
    if (am) {
      const a = w.pending.find((x) => x.id === am[1])!
      w.pending = w.pending.filter((x) => x !== a)
      w.history.unshift({ ...a, status: 'answered', answers: body.answers, answered_at: new Date().toISOString() })
      return json(200, {})
    }
    if (path === '/links/lk_00000001') return json(200, w.detail)
    if (path === '/notify-test') { if (!w.silentStream) queueMicrotask(() => w.es?.emit({ type: 'notify_test' })); return json(200, {}) }
    if (path === '/notify-system-test') return json(200, { ok: true, system: w.systemResult ?? 'sent' })
    if (path === '/password') {
      if (w.passwordGate) await w.passwordGate
      return w.passwordError ? json(w.passwordError.status, w.passwordError.body) : json(200, { ok: true })
    }
    if (path === '/settings') return json(200, init.method === 'PUT' ? body : { admin_name: '管理员' })
    if (path === '/links/lk_00000001/merge-preview' && w.copyMerge) return json(200, {
      mode: 'copy', target_dir: '/r/notes', commits_hint: 0, target_branch: '', digest: 'D2',
      files: [{ path: 'docs/a.md', status: 'modified', is_doc: true }, { path: 'docs/b.md', status: 'added', is_doc: true, source_changed: true }, { path: 'README.md', status: 'modified', is_doc: true, out_of_scope: true }],
    })
    if (path === '/links/lk_00000001/merge-back' && w.copyMerge) return json(200, { branch: '', copied: 1 })
    if (path === '/links/lk_00000001/merge-preview') return json(200, {
      files: [{ path: 'docs/prd.md', status: 'added', is_doc: true }, { path: 'package.json', status: 'modified', is_doc: false }, { path: 'docs/spec/x.md', status: 'added', is_doc: true, ignored_by_source: true }],
      commits_hint: 2, target_branch: 'portal/lk_00000001', digest: 'D1', merge_hint: '合回前先看 package.json',
    })
    if (path === '/links/lk_00000001/merge-back') {
      if (w.mergeConflictOnce) { w.mergeConflictOnce = false; return json(409, { error: '改动清单已变化' }) }
      return json(200, { branch: 'portal/lk_00000001' })
    }
    return json(200, {})
  }
}

// ---------- 浏览器能力替身 ----------
function browser(permission = 'granted') {
  const log = { notes: [] as { title: string; body?: string }[], asked: 0, starts: 0, hash: '#/links', hashListeners: [] as (() => void)[] }
  class Notif {
    static permission = permission
    static async requestPermission() { log.asked++; if (Notif.permission === 'default') Notif.permission = 'granted'; return Notif.permission }
    constructor(title: string, o?: { body?: string }) { log.notes.push({ title, body: o?.body }) }
  }
  class Audio {
    currentTime = 0; destination = {}
    createOscillator() { return { frequency: { value: 0 }, connect() {}, start() { log.starts++ }, stop() {} } }
    createGain() { return { gain: { value: 0 }, connect() {} } }
  }
  const store = new Map<string, string>()
  return {
    log, Notif,
    env: {
      Notification: Notif, AudioContext: Audio, EventSource: FakeES, testEchoMs: 30,
      storage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v) } },
      getHash: () => log.hash, setHash: (h: string) => { log.hash = h; for (const f of log.hashListeners) f() },
      onHashChange: (f: () => void) => { log.hashListeners.push(f) },
    },
  }
}

const apps: { notifier: { stopFlash(): void } }[] = []
afterEach(() => { for (const a of apps.splice(0)) a.notifier.stopFlash(); doc.body.replaceChildren(); doc.title = '管理台' })

async function boot(opts: { world?: World; permission?: string; authed?: boolean } = {}) {
  const w = opts.world ?? makeWorld()
  w.authed = opts.authed ?? true
  const b = browser(opts.permission)
  const root = doc.createElement('div')
  doc.body.append(root)
  const { startApp } = await import('../../web/admin/app.mjs')
  const app = startApp({ ...b.env, root, fetchImpl: backend(w) })
  apps.push(app)
  await flush()
  w.es = FakeES.last
  const q = (sel: string): FElement => { const e = doc.body.querySelector(sel); assert.ok(e, '找不到 ' + sel); return e }
  const all = (sel: string) => doc.body.querySelectorAll(sel)
  const go = async (hash: string) => { b.env.setHash(hash); await flush() }
  return { w, b, app, q, all, go, root }
}

describe('管理台冒烟', () => {
  it('静态：入口引用齐全，源码不用 innerHTML 等拼 HTML 的写法', () => {
    const html = readFileSync(join(WEB, 'index.html'), 'utf8')
    assert.match(html, /href="style\.css"/)
    assert.match(html, /from '\.\/app\.mjs'/)
    const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]))
    for (const f of walk(WEB).filter((p) => p.endsWith('.mjs'))) {
      assert.doesNotMatch(readFileSync(f, 'utf8'), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/, f)
    }
  })

  it('未登录先见登录页；口令错误提示，正确后进一览', async () => {
    const t = await boot({ authed: false })
    assert.ok(t.q('#login-pw'))
    assert.equal(t.q('.ap-nav').hidden, true)
    t.q('#login-pw').value = 'bad'
    t.q('form').dispatch('submit')
    await flush()
    assert.match(t.q('#login-msg').textContent, /口令不对/)
    t.q('#login-pw').value = 'pw'
    t.q('form').dispatch('submit')
    await flush()
    assert.equal(t.all('#ap-rows tr').length, 4)
    assert.equal(t.q('.ap-nav').hidden, false)
  })

  it('一览（AC-038）：表头、列定义与数据行逐列对应；芯片计数与筛选；对方文字不当 HTML', async () => {
    const w = makeWorld()
    w.rows[0].label = '<img src=x onerror=alert(1)>'
    w.rows[1].ip_lock = { locked: true, ip: '10.0.0.2' }
    const t = await boot({ world: w })
    const ths = t.all('table.ap-table th'), cols = t.all('table.ap-table col'), tds = t.all('#ap-rows tr')[0].children
    assert.equal(ths.length, 10)
    assert.deepEqual(ths.map((x) => x.textContent).slice(5, 7), ['对话', '代理'])
    assert.equal(cols.length, 10)
    assert.equal(tds.length, 10)
    const widths = cols.map((c) => Number(/width:(\d+)%/.exec(c.getAttribute('style')!)![1]))
    assert.equal(widths.reduce((a, b) => a + b, 0), 100)
    assert.equal(t.all('img').length, 0)
    assert.match(t.all('#ap-rows tr')[0].textContent, /<img src=x onerror=alert\(1\)>/)
    const chip = (g: string, k: string) => t.q('.ap-chip[data-group=' + g + '][data-filter=' + k + ']')
    assert.equal(chip('chat', 'all').textContent, '全部 4')
    assert.equal(chip('chat', 'talk').textContent, '对话中 3')
    assert.equal(chip('chat', 'end').textContent, '已过期 / 已收回 1')
    assert.equal(chip('chat', 'done').textContent, '已完成 0')
    assert.equal(chip('agent', 'work').textContent, '启动中 / 干活中 2')
    assert.equal(chip('agent', 'help').textContent, '等管理员回答 1')
    chip('agent', 'work').click()
    assert.equal(t.all('#ap-rows tr').length, 2)
    assert.equal(t.all('#ap-rows tr .ap-lock.is-locked').length, 0, '没锁的行是空心锁')
    chip('agent', 'help').click()
    assert.equal(t.all('#ap-rows tr .ap-lock.is-locked').length, 1, '锁定的链接是实心锁')
  })

  it('没有待处理求助时无红色计数、无横幅，收件箱显示空态但历史仍在（AC-018）', async () => {
    const t = await boot()
    assert.equal(t.q('#help-pill').visible, false)
    assert.equal(t.q('#help-banner').visible, false)
    assert.equal(t.q('#top-banner').visible, false)
    await t.go('#/inbox')
    assert.equal(t.q('#ap-pempty').visible, true)
    assert.equal(t.all('#ap-pending .ap-help').length, 0)
    assert.equal(t.all('#ap-hist-body tr').length, 1)
  })

  it('新求助到达：计数、首页横幅、浏览器通知、三声提示音、标题闪烁与顶部横幅（AC-018 AC-019）', async () => {
    const t = await boot()
    t.w.pending = [ask('ask_1')]
    t.w.es!.emit({ type: 'help_new', link_id: 'lk_00000001', ask_id: 'ask_1' })
    await flush()
    assert.equal(t.q('#help-pill').visible, true)
    assert.equal(t.q('#help-pill').textContent, '1')
    assert.equal(t.q('#help-banner').visible, true)
    assert.match(t.q('#help-banner').textContent, /1 条求助等你回答/)
    assert.equal(t.q('#top-banner').visible, true)
    assert.deepEqual(t.b.log.notes, [{ title: '代理有事等你回答', body: '产品经理乙：审批级数没写' }])
    assert.equal(t.b.log.starts, 3)
    assert.match(doc.title, /^【新求助】/)
    // 进入收件箱：顶部横幅与标题闪烁停止
    await t.go('#/inbox')
    assert.equal(t.q('#top-banner').visible, false)
    assert.equal(doc.title, '管理台')
  })

  it('收件箱答题（AC-017 界面侧）：单选自动跳题、多选手动、答完才能发送、答案结构正确、发送后进历史', async () => {
    const t = await boot()
    t.w.pending = [ask('ask_1')]
    await t.go('#/inbox')
    assert.equal(t.all('.ap-qtab').length, 3)
    const send = () => t.q('[data-act=answer]')
    assert.equal(send().disabled, true)
    assert.match(t.q('.ap-left-n').textContent, /还差 3 题/)
    t.q('.ap-qb[data-pane=0] .ap-opt[data-opt=三级]').click()
    assert.ok(t.q('.ap-qtab[data-qtab=0]').classList.contains('is-on'), '约 0.3 秒内仍停在原题')
    await sleep(380)
    assert.ok(t.q('.ap-qtab[data-qtab=1]').classList.contains('is-on'), '自动跳到下一未答题')
    assert.ok(t.q('.ap-qtab[data-qtab=0]').classList.contains('is-done'))
    t.q('.ap-qb[data-pane=1] .ap-opt[data-opt=主管]').click()
    assert.ok(t.q('.ap-qtab[data-qtab=1]').classList.contains('is-on'), '多选不自动跳')
    t.q('.ap-qb[data-pane=1] [data-act=next]').click()
    assert.ok(t.q('.ap-qtab[data-qtab=2]').classList.contains('is-on'))
    assert.equal(send().disabled, true, '最后一题没答前不可发送')
    t.q('[data-free="2"]').type('先写到这')
    assert.equal(send().disabled, false)
    t.q('[data-note="0"]').type('备注')
    send().click()
    await flush()
    const call = t.w.calls.find((c) => c.path === '/asks/ask_1/answer')!
    assert.deepEqual(call.body.answers, [
      { index: 0, selected: ['三级'], note: '备注' }, { index: 1, selected: ['主管'] }, { index: 2, selected: [], text: '先写到这' },
    ])
    assert.equal(t.q('#ap-pempty').visible, true)
    assert.equal(t.q('#help-pill').visible, false)
    assert.equal(t.all('#ap-hist-body tr').length, 2)
  })

  it('单选「其他」：写自己的答案也算答；重绘不冲掉已填内容', async () => {
    const t = await boot()
    t.w.pending = [ask('ask_1')]
    await t.go('#/inbox')
    t.q('[data-other="0"]').click()
    t.q('[data-other-in="0"]').type('四级')
    assert.ok(t.q('.ap-qtab[data-qtab=0]').classList.contains('is-done'), '「其他」写了字，这一题标为已答')
    t.w.es!.emit({ type: 'help_answered', link_id: 'x', ask_id: 'other' })
    await flush()
    assert.equal(t.q('[data-other-in="0"]').value, '四级')
  })

  it('提醒控件（AC-019）：测试通知同时演示通知与页内兜底；被拒时给出提示', async () => {
    const t = await boot()
    await t.go('#/inbox')
    t.q('[data-act=test-notify]').click()
    await flush()
    assert.equal(t.w.calls.filter((c) => c.path === '/notify-test').length, 1)
    assert.equal(t.b.log.notes.length, 1)
    assert.equal(t.b.log.starts, 3)
    assert.match(t.q('#top-banner').textContent, /测试通知/)
    t.q('[data-act=preview-sound]').click()
    assert.equal(t.b.log.starts, 6)
    t.q('#sw-sound').click()
    t.q('[data-act=preview-sound]').click()
    assert.equal(t.b.log.starts, 9, '试听不受提示音开关影响')
  })

  it('通知被浏览器拒绝：页内兜底仍生效并提示怎么打开', async () => {
    const t = await boot({ permission: 'denied' })
    await t.go('#/inbox')
    t.w.es!.emit({ type: 'notify_test' })
    await flush()
    assert.equal(t.b.log.notes.length, 0)
    assert.equal(t.b.log.starts, 3)
    assert.match(doc.title, /【新求助】/)
    assert.equal(t.q('#notify-hint').visible, true)
    assert.match(t.q('#notify-hint').textContent, /浏览器挡住/)
  })

  it('详情：三种角色的消息气泡都按 Markdown 渲染，HTML 与危险链接不产生可执行内容', async () => {
    const t = await boot()
    t.w.detail.messages = [
      msg(1, 'client', '## 需求\n1. 红冲\n2. **重开**\n\n见 https://e.example/a。'),
      msg(2, 'agent', '| 项 | 值 |\n|---|---|\n| a | 1 |\n\n```\n<b>x</b>\n```'),
      msg(3, 'admin', '> 引用\n\n[坏](javascript:alert(1)) <script>alert(1)</script> <img src=x onerror=alert(1)>', { file_ids: ['f_1'] }),
    ]
    await t.go('#/links/lk_00000001')
    const bubbles = t.all('.ap-chat .ap-msg')
    assert.equal(bubbles.length, 3)
    assert.ok(bubbles[0].querySelector('.ap-mbody .md h2') && bubbles[0].querySelectorAll('.md ol li').length === 2 && bubbles[0].querySelector('.md li strong'))
    const a = bubbles[0].querySelector('.md a')!
    assert.equal(a.getAttribute('href'), 'https://e.example/a'); assert.equal(a.getAttribute('target'), '_blank'); assert.equal(a.getAttribute('rel'), 'noopener noreferrer')
    assert.ok(bubbles[1].querySelector('.md .md-scroll table th') && bubbles[1].querySelector('.md pre code'))
    assert.equal(bubbles[1].querySelector('.md pre code')!.textContent, '<b>x</b>')
    assert.ok(bubbles[2].querySelector('.md blockquote'))
    for (const tag of ['script', 'img', 'iframe']) assert.equal(bubbles[2].querySelectorAll('.md ' + tag).length, 0, tag)
    assert.equal(bubbles[2].querySelectorAll('.md a').length, 0, 'javascript: 链接只显示为文字')
    assert.match(bubbles[2].querySelector('.md')!.textContent, /\[坏\]\(javascript:alert\(1\)\) <script>alert\(1\)<\/script>/)
    assert.ok(bubbles[2].querySelector('.ap-thumb'), '文件附件不受影响')
  })

  it('详情（AC-038）：对话按角色分左右类名，侧栏四块齐全，产物带可见范围说明', async () => {
    const t = await boot()
    await t.go('#/links/lk_00000001')
    const roles = t.all('.ap-chat .ap-msg').map((m) => m.className.replace('ap-msg ', ''))
    assert.deepEqual(roles, ['ap-m-user', 'ap-m-agent', 'ap-m-admin', 'ap-m-sys'])
    const titles = t.all('.ap-side .ap-ct').map((e) => e.textContent)
    for (const k of ['代理与会话', '代理登记的产物', '往来文件', '操作']) assert.ok(titles.includes(k), k)
    assert.match(t.q('#ap-vis').textContent, /不带令牌/)
    assert.match(t.q('.ap-side').textContent, /续用 1 次/)
    assert.match(t.q('.ap-side').textContent, /2 小时 0 分钟/)
    assert.match(t.q('.ap-side').textContent, /局域网内可访问/)
    assert.equal(t.all('.ap-fitem').length, 2)
    t.q('#ap-say').value = '补充一条'
    t.q('[data-act=admin-say]').click()
    await flush()
    assert.deepEqual(t.w.calls.find((c) => c.path === '/links/lk_00000001/say')!.body, { text: '补充一条' })
  })

  it('详情：未上报进度时不显示进度区块与动作记录（FR-051 FR-050）', async () => {
    const t = await boot()
    await t.go('#/links/lk_00000001')
    assert.equal(t.q('#ap-progress').hidden, true)
    assert.equal(t.all('#ap-action-log').length, 0)
  })

  it('详情：进度区块在对话上方；宿主动作记录列出输入原文（FR-051 FR-050）', async () => {
    const w2 = makeWorld()
    w2.detail.link = { ...w2.detail.link, progress: { lines: ['当前：S1-A 第 2 步', '通过 1　有问题 0'], updated_at: '2026-11-26T02:05:00.000Z' } }
    w2.detail.action_log = [{ ts: '2026-11-26T02:05:00.000Z', action: 'record_step', exit_code: 0, ms: 12, input_bytes: 20, output_bytes: 5, input: '{"step":2}' }]
    const t = await boot({ world: w2 })
    await t.go('#/links/lk_00000001')
    assert.equal(t.q('#ap-progress').hidden, false)
    assert.equal(t.q('#ap-progress-lines').textContent, '当前：S1-A 第 2 步\n通过 1　有问题 0')
    assert.match(t.q('#ap-progress-at').textContent, /更新于/)
    assert.ok(t.q('.ap-chatcol').children[0] === t.q('#ap-progress'), '进度区块在对话上方')
    assert.match(t.q('#ap-action-log').textContent, /record_step/)
    assert.match(t.q('#ap-action-log').textContent, /\{"step":2\}/)
  })

  it('详情：有待答求助时接管按钮变为「取消求助并接管」，确认后带 cancel_ask', async () => {
    const t = await boot()
    t.w.detail.asks = [ask('ask_9')]
    await t.go('#/links/lk_00000001')
    const b = t.q('[data-act=takeover]')
    assert.match(b.textContent, /取消求助并接管/)
    b.click()
    t.q('.ap-modal [data-act=confirm]').click()
    await flush()
    assert.deepEqual(t.w.calls.find((c) => c.path.endsWith('/takeover'))!.body, { cancel_ask: true })
  })

  it('详情：接管中显示横幅与交还；暂停显示恢复', async () => {
    const t = await boot()
    t.w.detail.link.mode = 'manual'
    t.w.detail.messages.push(msg(5, 'client', '在吗', { takeover: true }), msg(6, 'admin', '在', { takeover: true }))
    t.w.detail.actions.release = true
    t.w.detail.link.paused = { reason: 'daily_turns', at: '', ask_id: 'a' }
    t.w.detail.actions.unpause = true
    await t.go('#/links/lk_00000001')
    assert.equal(t.q('#ap-banner').visible, true)
    assert.equal(t.q('#ap-tk-n').textContent, '2')
    assert.equal(t.q('#ap-paused').visible, true)
    t.q('#ap-paused [data-act=unpause]').click()
    await flush()
    assert.ok(t.w.calls.some((c) => c.path.endsWith('/unpause')))
  })

  it('一览：每行「复制链接」按钮——结束态不出现，点击写剪贴板、提示已复制、不跳转；剪贴板不可用时给可选中文本框', async () => {
    const w = makeWorld()
    w.rows[1].self_test = true
    w.rows[3].chat_status = 'revoked'
    w.rows.push({ ...w.rows[0], id: 'eeeee', label: '产品经理戊', chat_status: 'expired', agent_status: 'stopped', url: 'http://192.168.50.20:7300/l/TOKeeeee' })
    const t = await boot({ world: w })
    const copyBtn = (i: number) => t.all('#ap-rows tr')[i].querySelector('[data-act=copy-link]')
    assert.ok(copyBtn(0), '进行中的链接有复制按钮')
    assert.ok(copyBtn(1), '自测链接照常显示')
    assert.ok(copyBtn(2))
    assert.equal(copyBtn(3), null, '已收回不显示')
    assert.equal(copyBtn(4), null, '已过期不显示')
    assert.ok(t.all('#ap-rows tr')[0].querySelector('[data-act=open-link]'), '查看仍在')
    const written: string[] = []
    let failing = false
    const orig = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async (s: string) => { if (failing) throw new Error('denied'); written.push(s) } } } })
    try {
      let stopped = false
      const before = t.b.log.hash
      copyBtn(0)!.dispatch('click', { stopPropagation() { stopped = true } })
      await flush()
      assert.deepEqual(written, ['http://192.168.50.20:7300/l/TOKa'])
      assert.equal(stopped, true, '点击不冒泡到整行')
      assert.equal(t.b.log.hash, before, '不跳转')
      assert.equal(t.q('.ap-toast').textContent, '已复制')
      failing = true
      copyBtn(2)!.click()
      await flush()
      const box = t.q('.ap-modal #ap-copy-box')
      assert.equal(box.value, 'http://192.168.50.20:7300/l/TOKccc')
      assert.equal(box.readOnly, true)
      t.q('.ap-modal [data-act=close-copy]').click()
      assert.equal(doc.body.querySelector('.ap-modal'), null)
    } finally { if (orig) Object.defineProperty(globalThis, 'navigator', orig); else delete (globalThis as any).navigator }
  })

  it('彻底删除（AC-078）：详情页按钮只在已收回、已过期、准备失败出现；确认层写明删什么、不可恢复；取消不调接口，确认调 DELETE 并回一览', async () => {
    const t = await boot()
    await t.go('#/links/lk_00000001')
    assert.equal(doc.body.querySelector('[data-act=purge]'), null, '进行中的链接没有彻底删除')
    for (const st of ['expired', 'revoked', 'prepare_failed'] as const) {
      t.w.detail.link.status = st; t.w.detail.chat_status = st; t.w.detail.actions.purge = true
      await t.go('#/links'); await t.go('#/links/lk_00000001')
      assert.ok(t.q('[data-act=purge]').className.includes('ap-danger'), st + '：危险样式')
    }
    t.q('[data-act=purge]').click()
    const dlg = t.q('.ap-modal').textContent
    assert.match(dlg, /彻底删除链接/); assert.match(dlg, new RegExp(t.w.detail.link.label))
    assert.match(dlg, /对话记录与往来文件/); assert.match(dlg, /工作区/); assert.match(dlg, /不会删除：原项目目录/); assert.match(dlg, /删除后无法恢复/)
    assert.ok(t.q('.ap-modal [data-act=confirm]').className.includes('ap-danger'))
    const before = t.w.calls.length
    t.q('.ap-modal .ap-dfoot .ap-btn').click() // 取消
    await flush()
    assert.equal(doc.body.querySelector('.ap-modal'), null)
    assert.ok(!t.w.calls.slice(before).some((c) => c.method === 'DELETE'), '取消不调接口')
    t.q('[data-act=purge]').click()
    t.q('.ap-modal [data-act=confirm]').click()
    await flush()
    assert.ok(t.w.calls.some((c) => c.method === 'DELETE' && c.path === '/links/lk_00000001'))
    assert.equal(t.b.log.hash, '#/links', '删除后回一览')
  })

  it('彻底删除（AC-078）：一览「清除已结束的链接…」——列名单、按状态勾选，确认只带名单内的编号；可勾「已清理」；单条失败留在弹窗里列出原因', async () => {
    const w = makeWorld()
    const base = w.rows[3] // dddd：已过期
    w.rows[3] = { ...base, status: 'expired' }
    w.rows.push({ ...base, id: 'r1', label: '已收回的甲', chat_status: 'revoked', status: 'revoked' },
      { ...base, id: 'p1', label: '准备失败的乙', chat_status: 'prepare_failed', agent_status: 'not_started', status: 'prepare_failed' },
      { ...base, id: 'c1', label: '已清理的丙', chat_status: 'expired', status: 'cleaned' })
    const t = await boot({ world: w })
    assert.equal(t.q('[data-act=open-purge]').visible, true)
    t.q('[data-act=open-purge]').click()
    await flush()
    assert.equal(t.all('#purge-statuses input').length, 4)
    assert.deepEqual(t.all('#purge-list li'), [], '默认一个都不勾，名单为空')
    assert.equal(t.q('[data-act=confirm-purge-ended]').disabled, true)
    for (const s of ['expired', 'revoked', 'prepare_failed', 'cleaned']) { const b = t.q('#purge-statuses input[data-status=' + s + ']'); b.checked = true; b.click() }
    assert.deepEqual(t.all('#purge-list li').map((x) => x.textContent), ['产品经理丁 · 已过期', '已收回的甲 · 已收回', '准备失败的乙 · 准备失败', '已清理的丙 · 已清理'])
    assert.match(t.q('.ap-modal').textContent, /删除后无法恢复/); assert.match(t.q('.ap-modal').textContent, /不会删除：原项目目录/)
    assert.equal(t.q('[data-act=confirm-purge-ended]').textContent, '彻底删除 4 条')
    const cb = t.q('#purge-statuses input[data-status=prepare_failed]'); cb.checked = false; cb.click()
    assert.deepEqual(t.all('#purge-list li').map((x) => x.getAttribute('data-link')), ['dddd', 'r1', 'c1'])
    assert.equal(t.q('[data-act=confirm-purge-ended]').textContent, '彻底删除 3 条')
    const rowsBefore = t.w.calls.filter((c) => c.path === '/links' && c.method === 'GET').length
    t.q('[data-act=confirm-purge-ended]').click()
    await flush()
    const call = t.w.calls.find((c) => c.path === '/links/purge')!
    assert.deepEqual(call.body, { statuses: ['expired', 'revoked', 'cleaned'], ids: ['dddd', 'r1', 'c1'] })
    assert.equal(doc.body.querySelector('.ap-modal'), null, '全部成功就关弹窗')
    assert.ok(t.w.calls.filter((c) => c.path === '/links' && c.method === 'GET').length > rowsBefore, '刷新一览')
    // 失败：留在弹窗里列出原因
    t.w.purgeFail = ['p1']
    t.q('[data-act=open-purge]').click(); await flush()
    { const b = t.q('#purge-statuses input[data-status=prepare_failed]'); b.checked = true; b.click() }
    t.q('[data-act=confirm-purge-ended]').click(); await flush()
    assert.match(t.q('#purge-failed').textContent, /准备失败的乙：代理会话没能停下/)
    assert.ok(t.q('.ap-modal'))
  })

  it('彻底删除（AC-078）：一览没有已结束或准备失败的链接时不显示入口，切到「已过期 / 已收回」视图总有入口', async () => {
    const w = makeWorld(); w.rows.pop()
    const t = await boot({ world: w })
    assert.equal(t.q('[data-act=open-purge]').visible, false)
    t.q('.ap-chip[data-filter=end]').click()
    assert.equal(t.q('[data-act=open-purge]').visible, true)
  })

  it('详情：标题栏有复制链接按钮，结束态没有', async () => {
    const t = await boot()
    await t.go('#/links/lk_00000001')
    assert.ok(t.q('#ap-detail-copy [data-act=copy-link]'))
    t.w.detail.chat_status = 'expired'
    await t.go('#/links')
    await t.go('#/links/lk_00000001')
    assert.equal(doc.body.querySelector('#ap-detail-copy [data-act=copy-link]'), null)
  })

  it('一览：IP 悬停电脑名，锁图标可点且先确认；接管与排队是代理状态的取值、不再单挂标，顶部有排队数（FR-029 FR-008 AC-037）', async () => {
    const w = makeWorld()
    w.rows[0].client = { ip: '10.0.0.5', host_name: '甲的电脑' }
    w.rows[1].agent_status = 'manual'
    w.rows[2].agent_status = 'takeover_pending'; w.rows[2].queued = true
    w.rows.push({ ...w.rows[0], id: 'q', label: '产品经理排', agent_status: 'queued', queued: true })
    const t = await boot({ world: w })
    const first = t.all('#ap-rows tr')[0]
    assert.equal(first.querySelector('[data-col=ip] .ap-ip')!.getAttribute('title'), '电脑名：甲的电脑')
    t.all('#ap-rows tr')[0].querySelector('[data-act=row-lock]')!.click()
    t.q('.ap-modal [data-act=confirm]').click()
    await flush()
    assert.deepEqual(t.w.calls.find((c) => c.path === '/links/a/ip-lock')!.body, { locked: true })
    const agentCell = (i: number) => t.all('#ap-rows tr')[i].querySelector('[data-col=agent]')!
    assert.equal(agentCell(1).textContent, '已接管')
    assert.equal(agentCell(2).textContent, '待接管', '待接管优先于排队，且不再单挂排队标')
    assert.equal(agentCell(4).textContent, '排队中')
    assert.equal(t.all('#ap-rows [data-tag]').length, 0, '徽章旁不再单挂接管、排队标')
    assert.equal(t.q('#ap-queued').visible, true); assert.match(t.q('#ap-queued').textContent, /^2 个链接在排队/)
  })

  it('详情：接管等待中可取消接管；代理状态显示待接管与附带说明，这一轮中断时说明改写（FR-015 FR-029）', async () => {
    const t = await boot()
    t.w.detail.link.mode = 'takeover_pending'; t.w.detail.agent_status = 'takeover_pending'; t.w.detail.agent_info = {}
    t.w.detail.actions.cancel_takeover = true; t.w.detail.actions.takeover = false
    await t.go('#/links/lk_00000001')
    assert.match(t.q('#ap-banner').textContent, /接管等待中/)
    assert.match(t.q('.ap-side').textContent, /待接管/)
    assert.equal(t.q('#ap-agent-note').textContent, '代理这一轮还在干活，交付后生效')
    t.w.detail.agent_info = { takeover_interrupted: true }
    await t.go('#/links'); await t.go('#/links/lk_00000001')
    assert.match(t.q('#ap-agent-note').textContent, /代理这一轮中断了，接管还没生效/)
    t.q('#ap-banner [data-act=cancel-takeover]').click()
    await flush()
    assert.ok(t.w.calls.some((c) => c.method === 'POST' && c.path === '/links/lk_00000001/cancel-takeover'))
  })

  it('详情：产物有登记时间与完整可见范围说明；文件可点开也可下载；已删除文件在对话里带标记（FR-018 AC-025 FR-017）', async () => {
    const t = await boot()
    t.w.detail.artifacts.push({ id: 'art_2', kind: 'file', title: '方案', note: '', registered_at: '2026-11-26T03:04:00.000Z', file_id: 'f_2' })
    t.w.detail.files[0].deleted_at = '2026-11-26T05:00:00.000Z'
    t.w.detail.messages.push(msg(7, 'client', '看这个', { file_ids: ['f_1'] }))
    await t.go('#/links/lk_00000001')
    const vis = t.q('#ap-vis').textContent
    for (const k of ['对网段内可见', '不受 IP 锁约束', '收回/到期即停止']) assert.ok(vis.includes(k), k)
    assert.match(t.q('[data-reg=art_2]').textContent, /^登记于 \d{2}-\d{2} /)
    assert.match(t.q('[data-art=art_2]').textContent, /PRD\.docx/)
    assert.equal(t.all('[data-art=art_2] .ap-fname').length, 1, '产物里的文件名可点击')
    assert.equal(t.all('[data-file=f_2] [data-act=download-file]').length, 1, '往来文件逐个有下载入口')
    assert.equal(t.all('[data-file=f_1] [data-act=download-file]').length, 0, '已删除的没有')
    assert.match(t.q('[data-file-ref=f_1]').textContent, /流程图\.png（已删除）/)
  })

  it('详情：IP 锁先过确认层', async () => {
    const t = await boot()
    await t.go('#/links/lk_00000001')
    t.q('[data-act=ip-lock]').click()
    assert.equal(t.all('.ap-modal').length, 1)
    assert.equal(t.w.calls.some((c) => c.path.endsWith('/ip-lock')), false, '确认前不调接口')
    t.q('.ap-modal [data-act=confirm]').click()
    await flush()
    assert.deepEqual(t.w.calls.find((c) => c.path.endsWith('/ip-lock'))!.body, { locked: true })
  })

  it('合回（复制来源）：说明复制回原目录，范围外与原目录已变的条目带标注，确认后提示复制数', async () => {
    const t = await boot()
    t.w.copyMerge = true
    await t.go('#/links/lk_00000001')
    t.q('[data-act=merge-back]').click()
    await flush()
    assert.match(t.q('#merge-copy').textContent, /复制回原目录「\/r\/notes」/)
    assert.match(t.q('#merge-copy').textContent, /其中 1 个/)
    assert.equal(t.all('#merge-files [data-out=true]').length, 1)
    assert.equal(t.all('#merge-files [data-changed=true]').length, 1)
    assert.equal(t.all('#merge-nondoc').length, 0)
    t.q('[data-act=confirm-merge]').click()
    await flush()
    assert.deepEqual(t.w.calls.find((c) => c.path.endsWith('/merge-back'))!.body, { digest: 'D2' })
  })

  it('合回：改动清单标出非文档类，确认带 digest；清单变化(409)后重新读取', async () => {
    const t = await boot()
    t.w.mergeConflictOnce = true
    await t.go('#/links/lk_00000001')
    t.q('[data-act=merge-back]').click()
    await flush()
    assert.equal(t.all('#merge-files tbody tr').length, 3)
    assert.equal(t.all('#merge-files [data-ignored=true]').length, 1, '只有被忽略、按交付物带入的文件带小标注')
    assert.match(t.q('#merge-files [data-ignored=true]').textContent, /源仓库默认不收录，按交付物带入/)
    assert.equal(t.all('#merge-files tr[data-doc=false]').length, 1)
    assert.match(t.q('#merge-nondoc').textContent, /1 个不是文档类/)
    assert.match(t.q('#merge-hint').textContent, /package\.json/)
    t.q('[data-act=confirm-merge]').click()
    await flush()
    assert.equal(t.w.calls.filter((c) => c.path.endsWith('/merge-preview')).length, 2, '409 后重新读取清单')
    t.q('[data-act=confirm-merge]').click()
    await flush()
    const posts = t.w.calls.filter((c) => c.path.endsWith('/merge-back'))
    assert.deepEqual(posts.map((c) => c.body), [{ digest: 'D1' }, { digest: 'D1' }])
  })

  it('延期与收回都先过确认层', async () => {
    const t = await boot()
    await t.go('#/links/lk_00000001')
    t.q('[data-act=extend]').click()
    assert.equal(t.w.calls.some((c) => c.path.endsWith('/extend')), false)
    t.q('.ap-modal [data-act=confirm]').click()
    await flush()
    assert.deepEqual(t.w.calls.find((c) => c.path.endsWith('/extend'))!.body, { days: 7 })
    t.q('[data-act=revoke]').click()
    t.all('.ap-modal .ap-btn').find((b) => b.textContent === '取消')!.click()
    assert.equal(t.w.calls.some((c) => c.path.endsWith('/revoke')), false)
  })

  it('自测（AC-030 界面侧）：有自测链接时各页顶部红条与列表自测标；创建界面自测选项仅配置打开时出现', async () => {
    const w = makeWorld()
    w.rows[0].self_test = true
    const t = await boot({ world: w })
    assert.equal(t.q('#selftest-bar').visible, true)
    assert.match(t.q('#ap-rows tr').textContent, /自测/)
    await t.go('#/inbox')
    assert.equal(t.q('#selftest-bar').visible, true, '红条在所有页面')
    doc.body.replaceChildren()
    const t2 = await boot()
    assert.equal(t2.q('#selftest-bar').visible, false)
  })

  it('新建链接：自测选项按配置出现；创建后给出链接与可复制的话；校验错误逐条列出', async () => {
    const t = await boot()
    t.q('[data-act=open-new]').click()
    await flush()
    assert.equal(t.all('#new-selftest').length, 0)
    assert.equal(t.all('.ap-srow').length, 2)
    t.q('#scen-q').value = '走查'
    t.q('#scen-q').dispatch('input')
    assert.equal(t.all('.ap-srow').length, 1)
    t.q('#scen-q').value = ''
    t.q('#scen-q').dispatch('input')
    t.q('[data-act=create-link]').click()
    await flush()
    assert.match(t.q('#new-errors').textContent, /给谁/)
    t.q('#new-who').value = '产品经理壬'
    await pickFav(t, 'Ace')
    await flush()
    t.q('select[data-param=branch]').value = 'main'
    t.q('select[data-param=branch]').dispatch('change')
    t.w.createError = { status: 400, body: { errors: ['项目不在白名单', '分支不存在'] } }
    t.q('[data-act=create-link]').click()
    await flush()
    assert.equal(t.q('#new-errors').textContent, '项目不在白名单\n分支不存在')
    t.w.createError = undefined
    t.q('[data-act=create-link]').click()
    await flush()
    const post = t.w.calls.find((c) => c.method === 'POST' && c.path === '/links')!
    assert.equal(post.body.scenario, 'prd')
    assert.equal(post.body.label, '产品经理壬')
    assert.equal(post.body.ttl_days, 14)
    assert.equal(post.body.runner, 'dwc')
    assert.equal(post.body.params.project, '/r/Ace')
    assert.match(t.q('#new-url').textContent, /\/l\/TTTT/)
    assert.equal(t.q('#new-words').value.includes('请打开此链接'), true)
  })

  it('新建链接：可选填四项用量上限，留空不带，填了随请求提交，非正整数拒绝（FR-001）', async () => {
    const w = makeWorld(); w.me = { admin_name: '管理员', link_limits: { daily_turns: 50, disk_mb: 2048, file_mb: 50, exchange_mb: 500 } }
    const t = await boot({ world: w })
    t.q('[data-act=open-new]').click()
    await flush()
    assert.equal(t.all('[data-limit]').length, 4)
    assert.equal(t.q('[data-limit=daily_turns]').getAttribute('placeholder'), '默认 50', '配置里设了上限时占位显示它')
    assert.equal(t.q('[data-limit=disk_mb]').getAttribute('placeholder'), '默认 2048')
    t.q('#new-who').value = '丙'
    await pickFav(t, 'Ace')
    await flush()
    t.q('select[data-param=branch]').value = 'main'; t.q('select[data-param=branch]').dispatch('change')
    t.q('[data-limit=daily_turns]').value = 'abc'
    t.q('[data-act=create-link]').click()
    await flush()
    assert.match(t.q('#new-errors').textContent, /每日回合数必须是正整数/)
    assert.equal(t.w.calls.some((c) => c.method === 'POST' && c.path === '/links'), false)
    t.q('[data-limit=daily_turns]').value = '5'; t.q('[data-limit=file_mb]').value = '10'
    t.q('[data-act=create-link]').click()
    await flush()
    assert.deepEqual(t.w.calls.find((c) => c.method === 'POST' && c.path === '/links')!.body.limits, { daily_turns: 5, file_mb: 10 })
  })

  it('新建链接：每日回合数默认不限——占位「不填即不限」，留空提交不带该项（走默认 null 即不限），填数字照常设上限', async () => {
    const w = makeWorld(); w.me = { admin_name: '管理员', link_limits: { daily_turns: null, disk_mb: 2048, file_mb: 50, exchange_mb: 500 } }
    const t = await boot({ world: w })
    const fill = async () => {
      t.q('[data-act=open-new]').click()
      await flush()
      t.q('#new-who').value = '丁'
      await pickFav(t, 'Ace')
      await flush()
      t.q('select[data-param=branch]').value = 'main'; t.q('select[data-param=branch]').dispatch('change')
    }
    await fill()
    assert.equal(t.q('[data-limit=daily_turns]').value, '', '默认留空')
    assert.equal(t.q('[data-limit=daily_turns]').getAttribute('placeholder'), '不填即不限')
    assert.equal(t.q('[data-limit=disk_mb]').getAttribute('placeholder'), '默认 2048')
    t.q('[data-act=create-link]').click()
    await flush()
    const posts = () => t.w.calls.filter((c) => c.method === 'POST' && c.path === '/links')
    assert.equal(posts()[0].body.limits, undefined, '留空不带任何上限，服务端按配置默认（null 即不限）')
    t.q('[data-act=close-new]').click()
    await flush()
    await fill()
    t.q('[data-limit=daily_turns]').value = '8'
    t.q('[data-act=create-link]').click()
    await flush()
    assert.deepEqual(posts()[1].body.limits, { daily_turns: 8 })
  })

  it('新建链接：配置打开自测时出现选项并随请求提交', async () => {
    const w = makeWorld(); w.me = { admin_name: 'x', allow_unconfined: true }
    const t = await boot({ world: w })
    t.q('[data-act=open-new]').click()
    await flush()
    t.q('#new-selftest').checked = true
    t.q('#new-who').value = '我自己'
    t.q('[data-act=create-link]').click()
    await flush()
    assert.equal(t.w.calls.find((c) => c.method === 'POST' && c.path === '/links')!.body.self_test, true)
  })

  it('会话过期（401）回到登录页', async () => {
    const t = await boot()
    t.w.authed = false
    t.w.es!.emit({ type: 'link_updated', link_id: 'a' })
    await flush()
    assert.ok(t.q('#login-pw'))
  })
})

describe('管理台界面缺陷回归（问题 1、2：未登录退出键与空横幅）', () => {
  it('未登录：标题栏没有退出按钮与导航；登录后才出现', async () => {
    const t = await boot({ authed: false })
    assert.equal(t.q('[data-act=logout]').visible, false, '登录页不应有退出按钮')
    assert.equal(t.q('.ap-nav').visible, false)
    assert.equal(t.q('#header-extra').children.length, 0)
    t.q('#login-pw').value = 'pw'
    t.q('form').dispatch('submit')
    await flush()
    assert.equal(t.q('[data-act=logout]').visible, true)
    assert.equal(t.q('.ap-nav').visible, true)
    t.q('[data-act=logout]').click()
    await flush()
    assert.equal(t.q('[data-act=logout]').visible, false, '退出后回到登录页，退出按钮随之消失')
  })

  it('样式：[hidden] 全局压过任何类选择器上的 display（空黄条根因：.ap-alert{display:flex} 盖掉了 hidden）', () => {
    const css = readFileSync(join(WEB, 'style.css'), 'utf8')
    assert.match(css, /(^|\n)\s*\[hidden\]\s*\{[^}]*display:\s*none\s*!important/, '缺少全局 [hidden] 规则')
  })

  it('对话页样式同样有全局 [hidden] 规则（#pending 设了 display:flex，空的待发送条会露出来）', () => {
    const css = readFileSync(join(import.meta.dirname, '../../web/chat/style.css'), 'utf8')
    assert.match(css, /(^|\n)\s*\[hidden\]\s*\{[^}]*display:\s*none\s*!important/)
  })

  it('一览：没有求助时横幅是 hidden 且无内容；有求助才有内容（去回答按钮在横幅里）', async () => {
    const t = await boot()
    const b = t.q('#help-banner')
    assert.equal(b.hidden, true)
    assert.equal(b.children.length, 0, '空横幅不应带任何子节点')
    t.w.pending = [ask('ask_1')]
    t.w.es!.emit({ type: 'help_new', link_id: 'lk_00000001', ask_id: 'ask_1' })
    await flush()
    assert.equal(b.hidden, false)
    assert.match(b.textContent, /1 条求助等你回答/)
    t.w.pending = []
    t.w.es!.emit({ type: 'help_answered', link_id: 'lk_00000001', ask_id: 'ask_1' })
    await flush()
    assert.equal(b.hidden, true)
  })
})

describe('管理台界面缺陷回归（问题 4：创建链接等待期间的 loading）', () => {
  async function openFilled(t: Awaited<ReturnType<typeof boot>>) {
    t.q('[data-act=open-new]').click()
    await flush()
    t.q('#new-who').value = '产品经理壬'
    await pickFav(t, 'Ace')
    await flush()
    t.q('select[data-param=branch]').value = 'main'
    t.q('select[data-param=branch]').dispatch('change')
  }

  it('点「创建链接」后按钮禁用并显示进行中文字，连点只发一次请求，完成后弹层换成结果', async () => {
    const t = await boot()
    await openFilled(t)
    let release!: () => void
    t.w.createGate = new Promise<void>((r) => { release = r })
    const btn = t.q('[data-act=create-link]')
    btn.click()
    await flush()
    assert.equal(btn.disabled, true, '等待期间按钮禁用')
    assert.match(btn.textContent, /创建中/)
    btn.click(); btn.dispatch('click')
    t.q('#ap-newform').dispatch('submit')
    await flush()
    assert.equal(t.w.calls.filter((c) => c.method === 'POST' && c.path === '/links').length, 1, '连点不能发出第二次请求')
    release()
    await flush()
    assert.match(t.q('#new-url').textContent, /\/l\/TTTT/)
  })

  it('创建失败后按钮恢复可点、文字复原，错误显示在弹层里', async () => {
    const t = await boot()
    await openFilled(t)
    let release!: () => void
    t.w.createGate = new Promise<void>((r) => { release = r })
    t.w.createError = { status: 400, body: { errors: ['项目不在白名单'] } }
    const btn = t.q('[data-act=create-link]')
    btn.click()
    await flush()
    assert.equal(btn.disabled, true)
    release()
    await flush()
    assert.equal(btn.disabled, false)
    assert.equal(btn.textContent, '创建链接')
    assert.match(t.q('#new-errors').textContent, /白名单/)
  })

  it('同一个弹层里的创建请求带同一个 request_id（失败重试也复用）', async () => {
    const t = await boot()
    await openFilled(t)
    t.w.createError = { status: 400, body: { errors: ['x'] } }
    t.q('[data-act=create-link]').click()
    await flush()
    t.w.createError = undefined
    t.q('[data-act=create-link]').click()
    await flush()
    const ids = t.w.calls.filter((c) => c.method === 'POST' && c.path === '/links').map((c) => c.body.request_id)
    assert.equal(ids.length, 2)
    assert.ok(ids.every((x: unknown) => typeof x === 'string' && x.length >= 8), 'request_id 必须是足够长的字符串')
    assert.equal(ids[0], ids[1])
  })
})

describe('管理台界面缺陷回归（问题 3：通知）', () => {
  it('浏览器还没授权（default）：开关是开的，点页面任意处只在第一次申请授权，授权后新求助弹出通知', async () => {
    const t = await boot({ permission: 'default' })
    assert.equal(t.b.log.asked, 0, '没有用户操作前不申请')
    t.q('.app-bar').dispatch('click')
    t.root.dispatch('click')
    await flush()
    assert.equal(t.b.log.asked, 1)
    t.root.dispatch('click')
    await flush()
    assert.equal(t.b.log.asked, 1, '只申请一次，不每次点击都打扰')
    t.w.pending = [ask('ask_1')]
    t.w.es!.emit({ type: 'help_new', link_id: 'lk_00000001', ask_id: 'ask_1' })
    await flush()
    assert.equal(t.b.log.notes.length, 1)
  })

  it('点「发一条测试通知」：先在点击里申请授权，再同时触发页内提醒、浏览器通知与服务端系统通知', async () => {
    const t = await boot({ permission: 'default' })
    await t.go('#/inbox')
    t.q('[data-act=test-notify]').click()
    await flush()
    assert.equal(t.b.log.asked, 1)
    assert.equal(t.w.calls.filter((c) => c.path === '/notify-test').length, 1)
    assert.equal(t.w.calls.filter((c) => c.path === '/notify-system-test').length, 1)
    assert.equal(t.b.log.notes.length, 1, '浏览器通知弹出一条（不重复）')
    assert.match(t.q('#top-banner').textContent, /测试通知/)
    assert.match(doc.title, /【新求助】/)
    assert.match(doc.body.querySelector('.ap-toast')!.textContent, /系统通知已发出/)
  })

  it('事件流没有回显 notify_test（连接断了）：点击后仍由页面自己演示浏览器通知与页内兜底', async () => {
    const t = await boot()
    t.w.silentStream = true
    await t.go('#/inbox')
    t.q('[data-act=test-notify]').click()
    await sleep(120)
    assert.equal(t.b.log.notes.length, 1)
    assert.match(t.q('#top-banner').textContent, /测试通知/)
  })

  it('系统通知的结果提示：关闭、非 macOS、失败各说人话', async () => {
    for (const [result, re] of [['disabled', /在配置里关闭/], ['unsupported', /不是 macOS/], ['failed', /没弹出来/]] as const) {
      doc.body.replaceChildren()
      const t = await boot()
      t.w.systemResult = result
      await t.go('#/inbox')
      t.q('[data-act=test-notify]').click()
      await flush()
      assert.match(doc.body.querySelector('.ap-toast')!.textContent, re, result)
    }
  })

  it('权限被拒：测试通知仍演示页内兜底，并提示怎么打开', async () => {
    const t = await boot({ permission: 'denied' })
    await t.go('#/inbox')
    t.q('[data-act=test-notify]').click()
    await flush()
    assert.equal(t.b.log.notes.length, 0)
    assert.equal(t.q('#notify-hint').visible, true)
    assert.match(t.q('#top-banner').textContent, /测试通知/)
  })
})

describe('管理台对照原型（问题 5：结构与类名）', () => {
  it('标题栏：标题、导航、求助收件箱的右侧一排通知控件（开关、测试、提示音、试听）、页面主操作；详情页是返回键 + 标题 + 状态', async () => {
    const t = await boot()
    const bar = t.q('.app-bar')
    const kids = bar.children.map((c) => c.className.split(' ')[0] || c.tagName)
    assert.deepEqual(kids.slice(0, 3), ['app-title', 'ap-nav', 'ap-ctrlwrap'])
    const ctrls = t.q('.app-bar .ap-ctrls')
    assert.deepEqual(ctrls.children.map((c) => c.textContent.trim()), ['浏览器通知', '发一条测试通知', '提示音', '试听'])
    assert.equal(t.q('.app-bar .ap-ctrlwrap').visible, false, '控件只在求助收件箱显示，一览页没有')
    assert.ok(t.q('.app-bar [data-act=open-new]'), '新建链接在标题栏')
    await t.go('#/settings')
    assert.equal(t.q('.app-bar .ap-ctrlwrap').visible, false, '设置页没有')
    await t.go('#/inbox')
    assert.equal(t.q('.app-bar .ap-ctrlwrap').visible, true)
    assert.equal(t.all('.app-bar .ap-ctrlwrap').length, 1, '控件只有一份')
    await t.go('#/links/lk_00000001')
    assert.equal(t.q('.ap-nav').visible, false, '详情页的标题栏没有导航')
    assert.equal(t.q('.app-bar .ap-ctrlwrap').visible, false)
    assert.match(t.q('.app-bar .app-title').textContent, /返回/)
    assert.match(t.q('.app-bar .app-title').textContent, /产品经理甲 · feat\/x/)
    assert.equal(t.all('.app-bar .app-title [data-act=back]').length, 1)
    assert.equal(t.q('.app-bar #ap-detail-badge').textContent, '对话对话中代理干活中')
    assert.equal(t.all('.screen [data-act=back]').length, 0, '返回键只在标题栏')
    t.q('.app-bar [data-act=back]').click()
    await flush()
    assert.equal(t.q('.ap-nav').visible, true)
    assert.match(t.q('.app-bar .app-title').textContent, /agent-portal 管理台/)
  })

  it('详情：状态徽章在标题栏标题之内、紧跟标题，退出键在最右；对话区是独立滚动容器、插话框在其下', async () => {
    const t = await boot()
    await t.go('#/links/lk_00000001')
    const title = t.q('.app-bar .app-title')
    assert.deepEqual(title.children.map((c) => c.getAttribute('data-act') || c.id), ['back', 'detail-title', 'ap-detail-badge'], '返回键、标题、状态依次排列')
    assert.deepEqual(t.q('#header-extra').children.map((c) => c.id), ['ap-detail-copy'], '额外区只有复制链接，徽章不在其中')
    const bar = t.q('.app-bar')
    assert.equal(bar.children[bar.children.length - 1].getAttribute('data-act'), 'logout', '退出键在最右')
    const col = t.q('.ap-chatcol')
    const chat = t.q('#ap-chat')
    assert.ok(chat.parentNode === t.q('.ap-chatwrap') && t.q('.ap-chatwrap').parentNode === col, '消息列表在自己的容器里')
    assert.ok(col.children[col.children.length - 1].classList.contains('ap-composer'), '插话输入框是对话列的最后一块、不在滚动区内')
    assert.equal(t.all('.ap-chat .ap-composer').length, 0)
    // 样式契约（真实排版需 Chrome 联调）：列高固定为视口减标题栏，滚动只在消息列表与右栏，窄屏不套两层
    const css = readFileSync(join(WEB, 'style.css'), 'utf8')
    const rule = (sel: string) => { const m = css.match(new RegExp('(?:^|\\n)' + sel.replace(/[.()]/g, '\\$&') + '\\{([^}]*)\\}')); assert.ok(m, '缺样式 ' + sel); return m[1] }
    assert.match(rule('.ap-chat'), /overflow-y:auto/)
    assert.match(rule('.ap-chat'), /min-height:0/)
    assert.doesNotMatch(rule('.ap-chat'), /max-height/, '不再写死 520px')
    assert.match(rule('.device:has(.ap-detailview)'), /height:100vh/)
    assert.match(rule('.ap-detailview .ap-side'), /overflow-y:auto/)
    assert.match(css, /@media \(max-width:900px\)\{[^]*?\.ap-detailview \.ap-chatcol\{height:calc\(100vh/)
  })

  it('详情：打开时滚到最新一条；新消息到达时停在底部附近就跟随，往上翻看旧消息就不打断并亮「有新消息」，点提示回到最新', async () => {
    const orig = doc.createElement.bind(doc)
    let height = 1000
    doc.createElement = (tag: string) => {
      const el = orig(tag)
      Object.defineProperty(el, 'scrollHeight', { get: () => height, configurable: true })
      Object.defineProperty(el, 'clientHeight', { get: () => 400, configurable: true })
      return el
    }
    try {
      const t = await boot()
      await t.go('#/links/lk_00000001')
      const chat = t.q('#ap-chat')
      assert.equal(chat.scrollTop, 1000, '首次渲染后在最底')
      assert.equal(t.q('#ap-newmsg').hidden, true)
      // 停在底部附近：新消息自动跟随
      chat.scrollTop = 990; chat.dispatch('scroll')
      height = 1200
      t.w.detail.messages.push(msg(5, 'client', '在吗'))
      t.w.es!.emit({ type: 'message', link_id: 'lk_00000001' })
      await flush()
      assert.equal(t.all('.ap-chat .ap-msg').length, 5)
      assert.equal(chat.scrollTop, 1200, '跟随到最新')
      assert.equal(t.q('#ap-newmsg').hidden, true)
      // 往上翻：不打断，只亮提示
      chat.scrollTop = 100; chat.dispatch('scroll')
      height = 1400
      t.w.detail.messages.push(msg(6, 'agent', '收到'))
      t.w.es!.emit({ type: 'message', link_id: 'lk_00000001' })
      await flush()
      assert.equal(t.all('.ap-chat .ap-msg').length, 6)
      assert.equal(chat.scrollTop, 100, '不打断正在看的位置')
      assert.equal(t.q('#ap-newmsg').hidden, false)
      t.q('#ap-newmsg').click()
      assert.equal(chat.scrollTop, 1400)
      assert.equal(t.q('#ap-newmsg').hidden, true)
    } finally { doc.createElement = orig }
  })

  it('一览：筛选分对话、代理两组，顺序与原型一致，已过期与已收回合为一枚；横幅按钮与计数的写法', async () => {
    const w = makeWorld()
    w.rows.push({ ...w.rows[0], id: 'e', label: '产品经理戊', chat_status: 'revoked', agent_status: 'stopped' })
    const t = await boot({ world: w })
    assert.deepEqual(t.all('.ap-chip[data-group=chat]').map((c) => c.getAttribute('data-filter')), ['all', 'wait', 'talk', 'done', 'prep', 'end'])
    assert.deepEqual(t.all('.ap-chip[data-group=agent]').map((c) => c.getAttribute('data-filter')), ['all', 'failed', 'help', 'paused', 'retry', 'work', 'queued', 'takeover', 'idle', 'not_started'])
    assert.deepEqual(t.all('.ap-frow .ap-flab').map((x) => x.textContent), ['对话', '代理'])
    assert.equal(t.q('.ap-chip[data-group=chat][data-filter=end]').textContent, '已过期 / 已收回 2')
    t.q('.ap-chip[data-group=chat][data-filter=end]').click()
    assert.equal(t.all('#ap-rows tr').length, 2)
    t.w.pending = [ask('ask_1')]
    t.w.es!.emit({ type: 'help_new', link_id: 'lk_00000001', ask_id: 'ask_1' })
    await flush()
    assert.equal(t.q('#help-banner b .ap-helpcount').textContent, '1')
    const go = t.q('#help-banner .ap-btn')
    assert.ok(go.classList.contains('ap-sm'))
    assert.equal(go.classList.contains('ap-primary'), false, '原型里去回答是普通按钮')
  })

  it('一览：代理状态的重试简写与失败原因悬停；两组筛选取交集、计数按另一组联动；筛空时可清除筛选（PRD 2026-12-09 两项状态）', async () => {
    const w = makeWorld()
    const next = new Date(2026, 11, 9, 14, 35, 20).toISOString()
    w.rows[0].agent_status = 'retry'; w.rows[0].agent_info = { retry: { attempt: 2, total: 3, next_at: next }, error: { text: '没有可用席位', at: next } }
    w.rows[1].agent_status = 'failed'; w.rows[1].agent_info = { error: { text: '起会话重试 3 次仍失败：x', at: next } }
    w.rows[2].chat_status = 'wait'; w.rows[2].agent_status = 'retry'; w.rows[2].agent_info = { retry: { attempt: 1, total: 3 } }
    const t = await boot({ world: w })
    const agentCell = (i: number) => t.all('#ap-rows tr')[i].querySelector('[data-col=agent]')!
    assert.equal(agentCell(0).textContent, '重试中第 2/3 次 · 14:35:20')
    assert.equal(agentCell(0).querySelector('.ap-badge')!.getAttribute('title'), '没有可用席位')
    assert.equal(agentCell(1).textContent, '没起来', '只有重试中跟简写')
    assert.equal(agentCell(1).querySelector('.ap-badge')!.getAttribute('title'), '起会话重试 3 次仍失败：x')
    assert.ok(agentCell(1).querySelector('.ap-badge')!.classList.contains('ap-b-bad'))
    assert.equal(agentCell(2).textContent, '重试中第 1/3 次 · 即将重试', '门户重启后下次时间不可知')
    assert.equal(t.all('#ap-rows tr')[2].querySelector('[data-col=chat]')!.textContent, '等待对方打开', '对话状态不随代理起落')
    const chip = (g: string, k: string) => t.q('.ap-chip[data-group=' + g + '][data-filter=' + k + ']')
    chip('chat', 'talk').click()
    assert.equal(chip('agent', 'retry').textContent, '重试中 1', '代理组计数按对话中重新计算')
    assert.equal(chip('chat', 'wait').textContent, '等待对方打开 1')
    chip('agent', 'retry').click()
    assert.deepEqual(t.all('#ap-rows tr').map((r) => r.getAttribute('data-link')), ['a'])
    assert.equal(chip('chat', 'wait').textContent, '等待对方打开 1', '对话组计数按重试中计算')
    chip('chat', 'done').click()
    assert.equal(t.all('#ap-rows tr').length, 0)
    assert.equal(t.q('#ap-empty').visible, true)
    t.q('#ap-empty [data-act=clear-filter]').click()
    assert.equal(t.all('#ap-rows tr').length, 4)
    assert.equal(t.q('#ap-empty').visible, false)
    assert.ok(chip('chat', 'all').classList.contains('is-on') && chip('agent', 'all').classList.contains('is-on'))
  })

  it('详情：重试中的附带说明是全称「第 n/m 次自动重试 · 时间」，下次时间不可知时写即将重试', async () => {
    const t = await boot()
    const next = new Date(2026, 11, 9, 14, 35, 20).toISOString()
    t.w.detail.agent_status = 'retry'; t.w.detail.agent_info = { retry: { attempt: 2, total: 3, next_at: next }, error: { text: '没有可用席位', at: next } }
    await t.go('#/links/lk_00000001')
    assert.equal(t.q('#ap-agent-note').textContent, '第 2/3 次自动重试 · 14:35:20最近一次失败：没有可用席位')
    assert.equal(t.q('#ap-agent-note b').textContent, '14:35:20')
    t.w.detail.agent_info = { retry: { attempt: 1, total: 3 } }
    await t.go('#/links'); await t.go('#/links/lk_00000001')
    assert.equal(t.q('#ap-agent-note').textContent, '第 1/3 次自动重试 · 即将重试最近一次失败：原因未记录')
  })

  it('详情：代理没起来时对话列顶部有横幅与原因，点重试起会话；代理状态区两行带附带说明；求助事件触发重新取数', async () => {
    const t = await boot()
    t.w.detail.agent_status = 'failed'
    t.w.detail.agent_info = { error: { text: '运行器拒绝启动（no_confine）：x', at: '2026-12-09T06:37:00.000Z' } }
    t.w.detail.actions.retry_prepare = true
    await t.go('#/links/lk_00000001')
    assert.equal(t.q('#ap-runner-failed').visible, true)
    assert.match(t.q('#ap-runner-failed').textContent, /代理没有起来：运行器拒绝启动（no_confine）：x/)
    assert.deepEqual(t.all('.ap-side .ap-kv dt').slice(0, 2).map((x) => x.textContent), ['对话状态', '代理状态'])
    assert.match(t.q('#ap-agent-note').textContent, /不再自动重试，需要你点「重试起会话」原因：运行器拒绝启动/)
    assert.match(t.q('.app-bar #ap-detail-badge').textContent, /代理没起来/)
    t.q('#ap-runner-failed [data-act=retry-runner]').click()
    await flush()
    assert.ok(t.w.calls.some((c) => c.method === 'POST' && c.path === '/links/lk_00000001/retry-prepare'))
    t.w.detail.agent_status = 'help'; t.w.detail.agent_info = { pending_asks: 2 }; t.w.detail.actions.retry_prepare = false
    t.w.es!.emit({ type: 'help_new', link_id: 'lk_00000001', ask_id: 'ask_9' })
    await flush()
    assert.equal(t.q('#ap-runner-failed').visible, false)
    assert.match(t.q('#ap-agent-note').textContent, /^2 条求助等你回答/)
    t.w.detail.agent_status = 'failed'; t.w.detail.agent_info = {}
    t.w.es!.emit({ type: 'link_updated', link_id: 'lk_00000001' })
    await flush()
    assert.match(t.q('#ap-runner-failed').textContent, /原因未记录/)
  })

  it('一览：行的单元格结构——头像、IP 小字与锁（空心实心两个图标）、项目与分支分段等宽、剩余天数、查看按钮', async () => {
    const w = makeWorld()
    w.rows[0].client = { ip: '10.0.0.5', host_name: '甲的电脑' }
    w.rows[0].expires_in_days = 12
    w.rows[0].progress_first = '当前：第 2 步'
    w.rows[1].client = {}; delete w.rows[1].last_activity; w.rows[1].created_at = new Date(Date.now() - 86_400_000).toISOString()
    w.rows[3].chat_status = 'expired'
    const t = await boot({ world: w })
    const [r0, r1, , r3] = t.all('#ap-rows tr')
    const c0 = r0.children
    assert.equal(c0[0].querySelector('.ap-avatar')!.textContent, '产')
    assert.equal(c0[1].querySelector('.ap-ip')!.textContent, '10.0.0.5')
    assert.equal(c0[1].querySelectorAll('.ap-lock svg').length, 2)
    assert.ok(c0[1].querySelector('.ap-lock .ap-lk-off') && c0[1].querySelector('.ap-lock .ap-lk-on'))
    assert.equal(c0[1].classList.contains('ap-mono'), false, 'IP 的等宽样式在 .ap-ip 上，单元格本身不是')
    assert.deepEqual(c0[3].querySelectorAll('.ap-mono').map((e) => e.textContent), ['Ace', 'feat/a'])
    assert.equal(c0[3].textContent, 'Ace · feat/a')
    assert.equal(c0[4].textContent, '当前：第 2 步', '进度列显示进度面板第一行')
    assert.equal(r1.children[4].textContent, '', '未上报的行进度列为空')
    assert.equal(c0[8].textContent, '剩 12 天')
    const open = c0[9].querySelector('[data-act=open-link]')!
    assert.equal(open.textContent, '查看')
    assert.equal(c0[9].classList.contains('ap-right'), true)
    assert.ok(c0[9].querySelector('[data-act=copy-link]'), '操作列在「查看」旁有复制链接')
    assert.equal(r1.children[1].querySelector('.ap-lock'), null, '还没上报 IP 的行不显示锁')
    assert.equal(r1.children[1].textContent, '—')
    assert.match(r1.children[7].textContent, /^昨天 \d{2}:\d{2} 创建$/)
    assert.equal(r3.children[8].textContent, '已过期')
    assert.equal(r3.children[8].classList.contains('ap-muted'), true)
  })

  it('详情：侧栏会话信息按原型分行；产物有打开与文件操作；往来文件的操作在文字列里；运行日志是右侧抽屉', async () => {
    const t = await boot()
    t.w.detail.link.workspace = { root: '/Users/x/agent-portal/work/k7', inbox: '/i', preview: '/p', project: 'Ace' }
    t.w.detail.artifacts.push({ id: 'art_2', kind: 'file', title: '方案', note: '', registered_at: new Date().toISOString(), file_id: 'f_2' })
    await t.go('#/links/lk_00000001')
    assert.deepEqual(t.all('.ap-kv dt').map((e) => e.textContent), ['对话状态', '代理状态', '运行方式', '对方电脑', '会话', '链接有效期', '工作区'])
    assert.match(t.q('.ap-kv').textContent, /已续用 1 次，累计 2 小时 0 分钟/)
    assert.match(t.q('.ap-kv').textContent, /剩 \d+ 天（\d{2}-\d{2} 到期）/)
    assert.equal(t.q('.ap-kv .ap-mono').textContent, '/Users/x/agent-portal/work/k7')
    const prev = t.q('[data-art=art_1]')
    assert.equal(prev.querySelector('[data-act=open-preview]')!.textContent, '打开')
    const fileArt = t.q('[data-art=art_2]')
    assert.deepEqual(fileArt.querySelectorAll('.ap-facts.ap-fcol .ap-lnk').map((e) => e.textContent), ['在访达中显示', '下载'])
    const item = t.q('[data-file=f_2]')
    assert.ok(item.querySelector('.ap-facts'))
    assert.equal(item.children.filter((c) => c.classList.contains('ap-facts')).length, 0, '往来文件的操作行在文字列里，不是条目的第三列')
    assert.ok(t.q('.ap-files .ap-fl'))
    t.q('[data-act=open-log]').click()
    await flush()
    assert.equal(t.all('.ap-modal').length, 0)
    assert.ok(t.q('.ap-drawer .ap-dhead .ap-x'))
    assert.ok(t.q('.ap-drawer .ap-logbody.ap-mono'))
    t.q('.ap-drawer .ap-x').click()
    assert.equal(t.all('.ap-drawer').length, 0)
  })

  it('收件箱：卡片头带项目与分支；「其他」选项带说明、用圆点、输入框收在同一容器；补充说明占位文字与原型一致；自由回答题没有补充说明', async () => {
    const t = await boot()
    t.w.pending = [ask('ask_1')]
    await t.go('#/inbox')
    assert.equal(t.q('.ap-hh .ap-mono.ap-muted').textContent, 'Ace · feature/contract-approval')
    const wrap = t.q('.ap-qb[data-pane=0] .ap-opt-wrap')
    const other = wrap.querySelector('.ap-opt.ap-other')!
    assert.ok(other.querySelector('.ap-ind.ap-ci'), '单选题的「其他」是圆点')
    assert.match(other.textContent, /其他（自己写）选项里没有合适的，直接写答案/)
    assert.equal(wrap.querySelector('.ap-otherin'), null, '没点「其他」前没有输入框')
    other.click()
    assert.ok(t.q('.ap-qb[data-pane=0] .ap-opt-wrap .ap-otherin'))
    assert.equal(t.q('[data-note="0"]').getAttribute('placeholder'), '补充说明（可选，可以和选项同时填）')
    assert.equal(t.all('[data-note="2"]').length, 0, '自由回答题只有文本框')
    assert.equal(t.all('[data-free="2"]').length, 1)
  })

  it('收件箱：已处理的时间写今天 / 昨天', async () => {
    const t = await boot()
    t.w.history = [ask('h1', { status: 'answered', answers: [{ index: 0, selected: ['x'] }], answered_at: new Date(Date.now() - 86_400_000).toISOString() })]
    await t.go('#/inbox')
    assert.match(t.q('#ap-hist-body tr').children[3].textContent, /^昨天 \d{2}:\d{2}$/)
  })

  it('新建链接弹层：表单区就是 .ap-dbody（不再套一层）；运行方式文字；创建后复制按钮与完成行与原型一致', async () => {
    const t = await boot()
    t.q('[data-act=open-new]').click()
    await flush()
    const body = t.q('#ap-newform')
    assert.ok(body.classList.contains('ap-dbody'))
    assert.equal(t.all('.ap-dbody').length, 1)
    assert.match(t.q('[data-runner=dwc]').textContent, /通过 dwc 运行（本机目前只能这样）/)
    t.q('#new-who').value = '产品经理壬'
    await pickFav(t, 'Ace')
    await flush()
    t.q('select[data-param=branch]').value = 'main'; t.q('select[data-param=branch]').dispatch('change')
    t.q('[data-act=create-link]').click()
    await flush()
    assert.match(t.q('#new-done').textContent, /链接已创建，工作区已准备好（Ace · main）/)
    assert.equal(t.q('[data-act=copy-words]').textContent, '复制这段话')
  })

  it('样式表：锁图标没有与原型不符的额外规则；状态小标不再借用 .ap-tag（黑底白字）', () => {
    const css = readFileSync(join(WEB, 'style.css'), 'utf8')
    assert.doesNotMatch(css, /\.ap-lock\.is-locked svg\{fill/)
    assert.doesNotMatch(css, /\.ap-lock:not\(\.is-locked\)\{opacity/)
    const util = readFileSync(join(WEB, 'views/util.mjs'), 'utf8')
    assert.doesNotMatch(util, /ap-badge[^']*ap-tag/)
  })

  it('对话页样式取原型的浅色主题（深色主按钮、#f5f6f8 底、8px 圆角），不再用另一套蓝色', () => {
    const css = readFileSync(join(import.meta.dirname, '../../web/chat/style.css'), 'utf8')
    for (const k of ['--primary: #222', '--background: #f5f6f8', '--border: #e1e4e8', '--radius: 8px']) assert.ok(css.includes(k), k)
    assert.doesNotMatch(css, /#175cd3|#dbeafe|#bfdbfe/)
  })
})

describe('通知控件只在求助收件箱显示，提醒在任何页面都照常触发', () => {
  for (const [name, hash] of [['一览', '#/links'], ['设置', '#/settings'], ['详情', '#/links/lk_00000001'], ['收件箱', '#/inbox']] as const) {
    it(name + '页：新求助到达仍有浏览器通知、三声提示音、标题闪烁与顶部横幅', async () => {
      const t = await boot()
      await t.go(hash)
      t.w.pending = [ask('ask_1')]
      t.w.es!.emit({ type: 'help_new', link_id: 'lk_00000001', ask_id: 'ask_1' })
      await flush()
      assert.deepEqual(t.b.log.notes, [{ title: '代理有事等你回答', body: '产品经理乙：审批级数没写' }])
      assert.equal(t.b.log.starts, 3)
      if (hash !== '#/inbox') {
        assert.match(doc.title, /^【新求助】/)
        assert.equal(t.q('#top-banner').visible, true)
        assert.equal(t.q('.app-bar .ap-ctrlwrap').visible, false)
      }
    })
  }

  it('其他页面上的告警同样提醒；提示音与通知开关的设置（存在本地）在没有控件的页面也生效', async () => {
    const t = await boot()
    await t.go('#/inbox')
    t.q('#sw-sound').click()
    await t.go('#/links')
    t.w.es!.emit({ type: 'alert', code: 'new_ip', text: '新来源' })
    await flush()
    assert.equal(t.b.log.notes.length, 1)
    assert.equal(t.b.log.starts, 0, '提示音开关关着')
    assert.match(t.q('#top-banner').textContent, /新来源/)
  })
})

describe('详情对话里的文件缩略图（原型 .ap-thumb）', () => {
  it('图片显示缩略图并可点开，非图片是图标，已删除的没有缩略图也不可点', async () => {
    const t = await boot()
    t.w.detail.messages.push(msg(7, 'client', '看这些', { file_ids: ['f_1', 'f_2'] }))
    await t.go('#/links/lk_00000001')
    const img = t.q('[data-file-ref=f_1] img.ap-thsvg')
    assert.match(img.getAttribute('src')!, /\/links\/lk_00000001\/files\/f_1$/)
    assert.equal(t.all('[data-file-ref=f_2] img').length, 0)
    t.q('[data-file-ref=f_1]').click()
    await flush()
    assert.ok(t.w.calls.some((c) => c.path === '/links/lk_00000001/files/f_1/open'))
    doc.body.replaceChildren()
    const t2 = await boot()
    t2.w.detail.files[0].deleted_at = '2026-11-26T05:00:00.000Z'
    t2.w.detail.messages.push(msg(7, 'client', '看', { file_ids: ['f_1'] }))
    await t2.go('#/links/lk_00000001')
    assert.equal(t2.all('[data-file-ref=f_1] img').length, 0)
    assert.equal(t2.q('[data-file-ref=f_1]').hasAttribute('data-act'), false)
  })
})

describe('管理台界面修复（登录页对齐原型、排除目录输入框高度）', () => {
  const css = (): string => readFileSync(join(WEB, 'style.css'), 'utf8')
  const proto = (): string => readFileSync(join(import.meta.dirname, '../../docs/prototype/agent-portal-原型.html'), 'utf8')
  const defined = (sheet: string, cls: string): number => (sheet.match(new RegExp('\\.' + cls + '(?![\\w-])[^{}]*\\{', 'g')) ?? []).length
  const classesUnder = (el: FElement): string[] => [...el.className.split(/\s+/), ...el.children.flatMap(classesUnder)].filter(Boolean)

  it('登录页：居中卡片 + 标题 + 口令框 + 错误提示位 + 主按钮；用到的类样式表里都有定义，沿用类与原型一致', async () => {
    const t = await boot({ authed: false })
    const page = t.q('.ap-loginpage')
    assert.ok(page.classList.contains('status') && page.classList.contains('is-default'), '登录页根节点要挂在 .screen 下显示的状态层上')
    const form = t.q('form.ap-card.ap-login')
    assert.equal(form.parentNode, page)
    assert.equal(form.querySelector('.ap-login-title')!.textContent, '登录管理台')
    const pw = t.q('#login-pw')
    assert.equal(pw.getAttribute('type'), 'password')
    assert.ok(pw.classList.contains('ap-in'))
    assert.equal(t.q('label.ap-lab').getAttribute('for'), 'login-pw')
    const msg = t.q('#login-msg')
    assert.equal(msg.hidden, true, '没有错误时提示位是隐藏的')
    assert.ok(msg.classList.contains('ap-formmsg'))
    assert.equal(msg.getAttribute('style'), null, '提示位不再用行内样式去压 .ap-nhint 的浮层定位')
    assert.ok(!msg.classList.contains('ap-nhint'))
    const go = t.q('[data-act=login]')
    for (const c of ['ap-btn', 'ap-primary', 'ap-block']) assert.ok(go.classList.contains(c), c)
    assert.equal(go.getAttribute('type'), 'submit')
    // 登录页不出现退出、导航与通知控件
    assert.equal(t.q('[data-act=logout]').visible, false)
    assert.equal(t.q('.ap-nav').visible, false)
    // 每个类在样式表里都有规则；来自原型的类原型里也有
    const used = new Set(classesUnder(page))
    const own = new Set(['ap-loginpage', 'ap-login', 'ap-login-head', 'ap-login-title', 'ap-formmsg', 'is-bad'])
    for (const c of used) {
      if (c === 'status' || c === 'is-default') continue
      assert.ok(defined(css(), c) >= 1, '样式表缺 .' + c)
      if (!own.has(c)) assert.ok(defined(proto(), c) >= 1, '原型里没有 .' + c)
    }
    for (const c of own) assert.ok(defined(css(), c) >= 1, c)
    // 自有类各只在「管理台自有补充」里定义一次主规则，不与原型类重名
    for (const c of ['ap-loginpage', 'ap-login-head', 'ap-login-title', 'ap-formmsg']) assert.equal(defined(proto(), c), 0, c + ' 与原型类重名')
    assert.equal((css().match(/(?<![\w-])\.ap-login\s*\{/g) ?? []).length, 1, '.ap-login 主规则只能有一条')
  })

  it('登录页样式：卡片限宽、在状态层里水平居中（auto 外边距会让 flex 子项收缩成内容宽）', () => {
    const sheet = css()
    assert.match(sheet, /\.ap-loginpage\s*\{[^}]*align-items:\s*center/)
    assert.match(sheet, /\.ap-login\s*\{[^}]*width:\s*100%[^}]*max-width:\s*380px/)
    assert.doesNotMatch(sheet, /\.ap-login\s*\{[^}]*margin:\s*80px auto/)
  })

  it('新建链接的「追加排除目录」：多行输入有最小高度，不再吃 .ap-ta2 的 flex:1（弹层主体是纵向 flex，flex:1 会把高度压成不确定值）', async () => {
    const t = await boot()
    t.q('[data-act=open-new]').click()
    await flush()
    const excl = t.q('#new-excl')
    assert.ok(excl.classList.contains('ap-in'))
    assert.ok(excl.classList.contains('ap-ta-form'))
    assert.ok(!excl.classList.contains('ap-ta2'))
    assert.equal(excl.getAttribute('rows'), '3')
    const rule = /\.ap-ta-form\s*\{([^}]*)\}/.exec(css())
    assert.ok(rule, '样式表缺 .ap-ta-form')
    assert.match(rule[1], /flex:\s*none/)
    assert.match(rule[1], /min-height:\s*\d+px/)
    assert.doesNotMatch(rule[1], /(^|;)\s*height:\s*\d+px/, '不写死高度，随行数撑开')
    // 同页单行输入框与它共用 .ap-in 的边框、内边距、字号
    assert.ok(t.q('#new-who').classList.contains('ap-in'))
  })
})

describe('设置页：修改管理口令', () => {
  async function openSettings() {
    const t = await boot()
    await t.go('#/settings')
    return t
  }
  const fill = (t: Awaited<ReturnType<typeof boot>>, cur: string, next: string, again: string): void => {
    t.q('#set-pw-cur').value = cur; t.q('#set-pw-new').value = next; t.q('#set-pw-new2').value = again
  }
  const passwordCalls = (t: Awaited<ReturnType<typeof boot>>): { body?: any }[] => t.w.calls.filter((c) => c.path === '/password')

  it('结构：「管理口令」一节有三个口令框（当前、新、再输一次）、修改口令按钮、本节内的提示位；原有姓名一节不变', async () => {
    const t = await openSettings()
    const card = t.q('#set-pw-form')
    assert.ok(card.classList.contains('ap-card'))
    assert.equal(card.querySelector('.ap-ct')!.textContent, '管理口令')
    for (const [id, auto] of [['set-pw-cur', 'current-password'], ['set-pw-new', 'new-password'], ['set-pw-new2', 'new-password']]) {
      const el = t.q('#' + id)
      assert.equal(el.getAttribute('type'), 'password'); assert.equal(el.getAttribute('autocomplete'), auto)
      assert.ok(el.classList.contains('ap-in'))
    }
    assert.deepEqual(card.querySelectorAll('label.ap-lab').map((l) => l.textContent), ['当前口令', '新口令', '再输一次新口令'])
    assert.equal(t.q('[data-act=change-password]').textContent, '修改口令')
    assert.equal(t.q('#set-pw-msg').hidden, true)
    assert.ok(t.q('#set-name'), '管理员姓名一节仍在')
    assert.equal(t.q('#set-pw-form').parentNode, t.q('#set-name').parentNode!.parentNode, '两节同级，在同一个状态层里')
  })

  it('客户端先挡：缺当前口令、新口令太短、与当前相同、两次不一致都不发请求，提示在本节内', async () => {
    const t = await openSettings()
    for (const [cur, next, again, re] of [
      ['', 'abcdefgh', 'abcdefgh', /当前口令/], ['old-secret', 'short', 'short', /至少 8/], ['old-secret', 'old-secret', 'old-secret', /不能和当前口令相同/], ['old-secret', 'abcdefgh', 'abcdefgx', /不一致/],
    ] as const) {
      fill(t, cur, next, again)
      t.q('#set-pw-form').dispatch('submit')
      await flush()
      assert.equal(t.q('#set-pw-msg').hidden, false)
      assert.match(t.q('#set-pw-msg').textContent, re)
      assert.ok(t.q('#set-pw-msg').classList.contains('is-bad'))
    }
    assert.equal(passwordCalls(t).length, 0)
  })

  it('提交：按钮禁用并显示「修改中…」，连点只发一次；成功后清空输入框并在本节提示，按钮复原；请求体是 {current, next}', async () => {
    const t = await openSettings()
    fill(t, 'old-secret', 'new-secret-1', 'new-secret-1')
    let release!: () => void
    t.w.passwordGate = new Promise<void>((r) => { release = r })
    const b = t.q('[data-act=change-password]')
    b.click(); t.q('#set-pw-form').dispatch('submit')
    await flush()
    assert.equal(b.disabled, true)
    assert.equal(b.textContent, '修改中…')
    t.q('#set-pw-form').dispatch('submit'); b.click()
    release()
    await flush()
    assert.equal(passwordCalls(t).length, 1)
    assert.deepEqual(passwordCalls(t)[0].body, { current: 'old-secret', next: 'new-secret-1' })
    assert.equal(b.disabled, false); assert.equal(b.textContent, '修改口令')
    for (const id of ['set-pw-cur', 'set-pw-new', 'set-pw-new2']) assert.equal(t.q('#' + id).value, '')
    const m = t.q('#set-pw-msg')
    assert.equal(m.hidden, false); assert.ok(m.classList.contains('is-ok')); assert.ok(!m.classList.contains('is-bad'))
    assert.match(m.textContent, /口令已修改/)
    assert.doesNotMatch(m.textContent, /new-secret-1|old-secret/)
    assert.equal(t.q('[data-act=logout]').visible, true, '当前会话保留，页面不回登录页')
  })

  it('当前口令不对（401 bad_password）：提示在本节内，页面留在设置页；锁定（429）与其他错误各有提示，输入保留', async () => {
    const t = await openSettings()
    fill(t, 'wrong-one', 'new-secret-1', 'new-secret-1')
    t.w.passwordError = { status: 401, body: { error: 'bad_password' } }
    t.q('#set-pw-form').dispatch('submit')
    await flush()
    assert.match(t.q('#set-pw-msg').textContent, /当前口令不对/)
    assert.ok(t.q('#set-pw-msg').classList.contains('is-bad'))
    assert.ok(t.q('#set-pw-form'), '没有被踢回登录页')
    assert.equal(t.q('#set-pw-new').value, 'new-secret-1')
    t.w.passwordError = { status: 429, body: { error: 'locked' } }
    t.q('#set-pw-form').dispatch('submit'); await flush()
    assert.match(t.q('#set-pw-msg').textContent, /锁定/)
    t.w.passwordError = { status: 422, body: { error: 'validation', errors: ['口令至少 8 个字符'] } }
    t.q('#set-pw-form').dispatch('submit'); await flush()
    assert.match(t.q('#set-pw-msg').textContent, /口令至少 8 个字符/)
    assert.equal(t.q('[data-act=change-password]').disabled, false)
  })

  it('会话过期（401 unauthorized）仍回登录页', async () => {
    const t = await openSettings()
    fill(t, 'old-secret', 'new-secret-1', 'new-secret-1')
    t.w.authed = false
    t.q('#set-pw-form').dispatch('submit')
    await flush()
    assert.ok(t.q('#login-pw'))
  })
})

describe('新建链接：项目目录选择器（type=dir）', () => {
  async function openPicker(t: Awaited<ReturnType<typeof boot>>) {
    t.q('[data-act=open-new]').click()
    await flush()
    t.q('#new-who').value = '产品经理壬'
    t.q('[data-act=open-picker]').click()
    await flush()
    return t.q('[data-panel=dirs]')
  }
  const paths = (panel: FElement) => panel.querySelectorAll('.ap-dir').map((r) => r.getAttribute('data-path'))

  it('面板结构：面包屑、git 标记；git 为 optional 时任何目录都能选；进入、回上级、过滤；选 git 仓库后出现分支', async () => {
    const t = await boot()
    const panel = await openPicker(t)
    assert.equal(t.all('select[data-param=project]').length, 0, '项目不是下拉')
    assert.equal(t.all('select[data-param=branch]').length, 0, '还没选目录，没有分支')
    assert.ok(panel.visible)
    // 只有一个根目录：直接进入；面包屑到根为止
    assert.deepEqual(panel.querySelectorAll('.ap-crumb').map((x) => x.textContent), ['/r'])
    assert.deepEqual(paths(panel), ['/r/Ace', '/r/notes', '/r/Other'])
    const rows = panel.querySelectorAll('.ap-dir')
    assert.deepEqual(rows.map((r) => r.querySelectorAll('.ap-gitbadge').length), [1, 0, 1])
    assert.deepEqual(rows.map((r) => r.querySelector('[data-act=pick-dir]')!.disabled), [false, false, false], 'git 标记只是标记，不限制可选')
    // 进入子目录、按名称过滤、回上级
    rows[1].querySelector('[data-act=enter-dir]')!.click()
    await flush()
    assert.deepEqual(panel.querySelectorAll('.ap-crumb').map((x) => x.textContent), ['/r', 'notes'])
    t.q('[data-dir-q]').type('repo')
    await flush()
    assert.deepEqual(paths(panel), ['/r/notes/repo2'])
    t.q('[data-dir-q]').type('')
    await flush()
    panel.querySelector('.ap-crumb')!.click()
    await flush()
    assert.equal(panel.querySelectorAll('.ap-dir').length, 3)
    // 选 git 仓库：显示目录名与完整路径，分支下拉出现并按该路径加载
    panel.querySelectorAll('.ap-dir')[0].querySelector('[data-act=pick-dir]')!.click()
    await flush()
    assert.ok(!panel.visible)
    assert.equal(t.q('[data-pick-name]').textContent, 'Ace')
    assert.equal(t.q('[data-pick-full]').textContent, '/r/Ace')
    assert.equal(t.all('select[data-param=branch]').length, 1)
    assert.ok(t.w.calls.some((c) => c.method === 'GET' && c.path.startsWith('/scenarios/prd/options?param=branch') && c.path.includes('project=' + encodeURIComponent('/r/Ace'))))
    t.q('select[data-param=branch]').value = 'main'; t.q('select[data-param=branch]').dispatch('change')
    t.q('[data-act=create-link]').click()
    await flush()
    const post = t.w.calls.find((c) => c.method === 'POST' && c.path === '/links')!
    assert.deepEqual(post.body.params, { project: '/r/Ace', branch: 'main' })
    assert.match(t.q('#new-done').textContent, /（Ace · main）/)
  })

  it('选普通目录：没有分支下拉，提交里不带分支；从 git 仓库改选普通目录后分支消失且不提交', async () => {
    const t = await boot()
    const panel = await openPicker(t)
    await pickFav(t, 'Ace')
    t.q('select[data-param=branch]').value = 'main'; t.q('select[data-param=branch]').dispatch('change')
    t.q('[data-act=open-picker]').click()
    await flush()
    t.q('.ap-dir[data-path=/r/notes] [data-act=pick-dir]').click()
    await flush()
    assert.equal(t.q('[data-pick-name]').textContent, 'notes')
    assert.equal(t.all('select[data-param=branch]').length, 0)
    t.q('[data-act=create-link]').click()
    await flush()
    const post = t.w.calls.find((c) => c.method === 'POST' && c.path === '/links')!
    assert.deepEqual(post.body.params, { project: '/r/notes' })
    assert.match(t.q('#new-done').textContent, /（notes）/)
    void panel
  })

  it('场景声明 git 为 required：非 git 目录的「选这个目录」禁用且点击无效', async () => {
    const t = await boot()
    t.w.scenarios[0].params[0].git = 'required'
    const panel = await openPicker(t)
    const rows = panel.querySelectorAll('.ap-dir')
    assert.deepEqual(rows.map((r) => r.querySelector('[data-act=pick-dir]')!.disabled), [false, true, false])
    rows[1].querySelector('[data-act=pick-dir]')!.click()
    await flush()
    assert.match(t.q('[data-pick-name]').textContent, /选择目录/)
    assert.ok(panel.visible)
  })

  it('建链接后列出工作区准备时跳过的条目', async () => {
    const t = await boot()
    await openPicker(t)
    await pickFav(t, 'Ace')
    t.q('select[data-param=branch]').value = 'main'; t.q('select[data-param=branch]').dispatch('change')
    t.w.createResult = { removed_paths: ['.env', 'node_modules/', 'big.bin（超过单文件上限 50 MB）'] }
    t.q('[data-act=create-link]').click()
    await flush()
    assert.match(t.q('#new-skipped').textContent, /跳过了 3 项/)
    assert.match(t.q('#new-skipped').textContent, /big\.bin/)
  })
})
