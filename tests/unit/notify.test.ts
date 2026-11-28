import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createNotifier, type NotifyEnv } from '../../web/admin/notify.mjs'

function fakeStorage(init: Record<string, string> = {}) {
  const data = new Map(Object.entries(init))
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v) } }
}

function fakeEnv(permission: string, storage?: ReturnType<typeof fakeStorage>) {
  const calls = { notes: [] as { title: string; body?: string }[], starts: 0, ctx: 0, perm: 0 }
  class FakeNotification {
    static permission = permission
    static async requestPermission() { calls.perm++; FakeNotification.permission = 'denied'; return 'denied' }
    constructor(title: string, o?: { body?: string }) { calls.notes.push({ title, body: o?.body }) }
  }
  class FakeAudio {
    currentTime = 0
    destination = {}
    constructor() { calls.ctx++ }
    createOscillator() { return { frequency: { value: 0 }, connect() {}, start() { calls.starts++ }, stop() {} } }
    createGain() { return { gain: { value: 0 }, connect() {} } }
  }
  const timers: (() => void)[] = []
  const cleared: unknown[] = []
  const live = new Map<number, () => void>()
  let nextId = 0
  const doc = { title: '管理台' }
  const env: NotifyEnv = {
    Notification: FakeNotification, AudioContext: FakeAudio, document: doc,
    setInterval: (fn) => { const id = ++nextId; live.set(id, fn); timers.push(fn); return id },
    clearInterval: (id) => { cleared.push(id); const fn = live.get(id as number); live.delete(id as number); const i = fn ? timers.indexOf(fn) : -1; if (i >= 0) timers.splice(i, 1) },
    ...(storage ? { storage } : {}),
  }
  return { env, calls, doc, timers, cleared, live }
}

describe('notify（AC-019）', () => {
  it('已授权：一次提醒 = 一条通知 + 三声提示音 + 标题闪烁', () => {
    const { env, calls, doc, timers } = fakeEnv('granted')
    const n = createNotifier(env)
    n.alert({ title: '新求助', body: '产品经理乙在等你' })
    assert.deepEqual(calls.notes, [{ title: '新求助', body: '产品经理乙在等你' }])
    assert.equal(calls.starts, 3)
    assert.match(doc.title, /^【新求助】/)
    assert.equal(timers.length, 1)
    n.stopFlash()
    assert.equal(doc.title, '管理台')
  })

  it('通知被挡时页内兜底仍生效并给出提示', () => {
    const { env, calls, doc } = fakeEnv('denied')
    const n = createNotifier(env)
    const hints: string[] = []
    n.onHint((t) => hints.push(t))
    n.alert({ title: 'x', body: 'y' })
    assert.equal(calls.notes.length, 0)
    assert.equal(calls.starts, 3)
    assert.match(doc.title, /【新求助】/)
    assert.match(hints[0], /通知/)
  })

  it('开关：关掉声音不响，关掉通知不弹，标题闪烁恒有', () => {
    const { env, calls, doc } = fakeEnv('granted')
    const n = createNotifier(env)
    n.setSound(false)
    void n.setNotify(false)
    n.alert({ title: 'x', body: 'y' })
    assert.equal(calls.notes.length, 0)
    assert.equal(calls.starts, 0)
    assert.match(doc.title, /【新求助】/)
  })

  it('打开通知开关时先申请授权，被拒给提示', async () => {
    const { env, calls } = fakeEnv('default')
    const n = createNotifier(env)
    const hints: string[] = []
    n.onHint((t) => hints.push(t))
    await n.setNotify(true)
    assert.equal(calls.perm, 1)
    assert.match(hints.at(-1) ?? '', /浏览器挡住/)
  })

  it('连续提醒两次只有一个闪烁定时器（防重入）', () => {
    const { env, doc, timers } = fakeEnv('granted')
    const n = createNotifier(env)
    n.alert({ title: 'a', body: '1' }); n.alert({ title: 'b', body: '2' })
    assert.equal(timers.length, 1)
    n.stopFlash()
    assert.equal(doc.title, '管理台', '标题回到原样，没被叠加')
  })

  it('停止闪烁会清掉定时器：之后再走时间标题也不会被改回', () => {
    const { env, doc, cleared, live } = fakeEnv('granted')
    const n = createNotifier(env)
    n.alert({ title: 'a', body: '1' })
    const [id] = [...live.keys()]
    n.stopFlash()
    assert.deepEqual(cleared, [id])
    assert.equal(live.size, 0)
    assert.equal(doc.title, '管理台')
    n.stopFlash()
    assert.deepEqual(cleared, [id], '没有在闪烁时 stopFlash 不再清定时器')
  })

  it('开关持久化：关掉的状态重建后保持，缺省都是开', () => {
    const storage = fakeStorage()
    assert.equal(createNotifier(fakeEnv('granted', storage).env).soundOn, true)
    assert.equal(createNotifier(fakeEnv('granted', storage).env).notifyOn, true)
    const a = createNotifier(fakeEnv('granted', storage).env)
    a.setSound(false)
    void a.setNotify(false)
    const b = createNotifier(fakeEnv('granted', storage).env)
    assert.equal(b.soundOn, false); assert.equal(b.notifyOn, false)
    b.setSound(true)
    assert.equal(createNotifier(fakeEnv('granted', storage).env).soundOn, true)
  })

  it('试听只响声音', () => {
    const { env, calls } = fakeEnv('granted')
    createNotifier(env).preview()
    assert.equal(calls.starts, 3)
    assert.equal(calls.notes.length, 0)
  })

  it('开关默认开着但浏览器还没授权（default）：ensurePermission 在用户操作里申请，已授权或开关关闭不申请（通知弹不出来的根因）', async () => {
    const a = fakeEnv('default')
    const n = createNotifier(a.env)
    assert.equal(n.notifyOn, true, '开关默认是开的')
    const hints: string[] = []
    n.onHint((t) => hints.push(t))
    assert.equal(await n.ensurePermission(), 'denied')
    assert.equal(a.calls.perm, 1)
    assert.match(hints.at(-1) ?? '', /浏览器挡住/)
    const b = fakeEnv('granted')
    assert.equal(await createNotifier(b.env).ensurePermission(), 'granted')
    assert.equal(b.calls.perm, 0)
    const c = fakeEnv('default')
    const off = createNotifier(c.env)
    await off.setNotify(false)
    const before = c.calls.perm
    await off.ensurePermission()
    assert.equal(c.calls.perm, before, '开关关着不打扰')
  })

  it('还没授权（default）时提醒：弹不出系统通知，要给出怎么授权的提示，页内兜底照常', () => {
    const { env, calls, doc } = fakeEnv('default')
    const n = createNotifier(env)
    const hints: string[] = []
    n.onHint((t) => hints.push(t))
    n.alert({ title: 'x', body: 'y' })
    assert.equal(calls.notes.length, 0)
    assert.match(hints.at(-1) ?? '', /允许/)
    assert.equal(calls.starts, 3)
    assert.match(doc.title, /【新求助】/)
  })

  it('ensurePermission：requestPermission 不返回值（旧 Safari）时以 Notification.permission 为准', async () => {
    const { env } = fakeEnv('default')
    ;(env.Notification as any).requestPermission = async () => { (env.Notification as any).permission = 'granted' }
    assert.equal(await createNotifier(env).ensurePermission(), 'granted')
  })
})
