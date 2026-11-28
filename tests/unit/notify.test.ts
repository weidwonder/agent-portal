import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createNotifier, type NotifyEnv } from '../../web/admin/notify.mjs'

function fakeEnv(permission: string) {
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
  const doc = { title: '管理台' }
  const env: NotifyEnv = {
    Notification: FakeNotification, AudioContext: FakeAudio, document: doc,
    setInterval: (fn) => { timers.push(fn); return timers.length }, clearInterval: () => { timers.length = 0 },
  }
  return { env, calls, doc, timers }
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

  it('试听只响声音', () => {
    const { env, calls } = fakeEnv('granted')
    createNotifier(env).preview()
    assert.equal(calls.starts, 3)
    assert.equal(calls.notes.length, 0)
  })
})
