import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createSystemNotifier, NOTIFY_SCRIPT, OSASCRIPT, sanitize } from '../../src/engine/sysnotify.js'
import type { Exec } from '../../src/runner/dwc.js'

function rig(over: { enabled?: boolean; platform?: string; exec?: Exec } = {}) {
  const calls: string[][] = []
  const failures: string[] = []
  const exec: Exec = over.exec ?? (async (argv) => { calls.push(argv); return { stdout: '', stderr: '', exitCode: 0 } })
  const wrapped: Exec = async (argv, o) => { if (over.exec) calls.push(argv); return exec(argv, o) }
  const n = createSystemNotifier({ enabled: () => over.enabled ?? true, platform: over.platform ?? 'darwin', exec: wrapped, logFailure: async (t) => { failures.push(t) } })
  return { n, calls, failures }
}

describe('系统通知（macOS osascript）', () => {
  it('darwin 且开启：固定脚本 + 标题与正文只作为独立参数传入', async () => {
    const { n, calls } = rig()
    assert.equal(await n.notify({ title: '代理有事等你回答', body: '产品经理乙：审批级数没写' }), 'sent')
    assert.equal(calls.length, 1)
    const argv = calls[0]
    assert.equal(argv[0], OSASCRIPT)
    assert.deepEqual(argv.slice(1, 1 + NOTIFY_SCRIPT.length * 2), NOTIFY_SCRIPT.flatMap((l) => ['-e', l]))
    assert.deepEqual(argv.slice(-2), ['代理有事等你回答', '产品经理乙：审批级数没写'])
    assert.ok(!NOTIFY_SCRIPT.join('\n').includes('产品经理'), '脚本是常量，不含通知文字')
  })

  it('注入：引号、反斜杠、换行、AppleScript 与 shell 片段原样（清洗控制字符后）只出现在参数里，脚本不变', async () => {
    const evil = '"; do shell script "touch /tmp/pwned" -- \\ \n second line `id` $(id)'
    const { n, calls } = rig()
    await n.notify({ title: 'x" & (do shell script "id") & "', body: evil })
    const argv = calls[0]
    assert.deepEqual(argv.slice(1, 1 + NOTIFY_SCRIPT.length * 2), NOTIFY_SCRIPT.flatMap((l) => ['-e', l]))
    assert.equal(argv.length, 1 + NOTIFY_SCRIPT.length * 2 + 2)
    assert.ok(!/[\r\n]/.test(argv.at(-1)!), '换行被折成空格')
    assert.match(argv.at(-1)!, /do shell script/, '文字内容保留给人看，只是不会被当成脚本')
  })

  it('不含令牌与密钥：链接、/l/令牌路径、长随机串、口令哈希都被占位', () => {
    const t = '链接 http://192.168.50.20:7300/l/AbCdEfGhIjKlMnOp 与 /l/AbCdEfGhIjKlMnOp/chat 以及密钥 0123456789abcdef0123456789abcdef0123456789abcdef 和 scrypt$16384$8$1$c2FsdA$aGFzaA'
    const s = sanitize(t, 400)
    assert.doesNotMatch(s, /AbCdEfGh|0123456789abcdef|c2FsdA|https?:/)
    assert.match(s, /\[链接\]/)
  })

  it('过长截断；以 - 开头的文字加前导空格，不会被 osascript 当选项', () => {
    assert.equal(Array.from(sanitize('字'.repeat(300), 140)).length, 140)
    assert.ok(sanitize('字'.repeat(300), 140).endsWith('…'))
    assert.equal(sanitize('-e evil', 40), ' -e evil')
  })

  it('非 darwin 不执行；配置关闭不执行', async () => {
    const a = rig({ platform: 'linux' })
    assert.equal(await a.n.notify({ title: 't', body: 'b' }), 'unsupported')
    assert.equal(a.calls.length, 0)
    const b = rig({ enabled: false })
    assert.equal(await b.n.notify({ title: 't', body: 'b' }), 'disabled')
    assert.equal(b.calls.length, 0)
  })

  it('osascript 失败（抛错或非零退出）：只记失败原因、不抛错', async () => {
    const a = rig({ exec: async () => { throw new Error('spawn ENOENT') } })
    assert.equal(await a.n.notify({ title: 't', body: 'b' }), 'failed')
    assert.match(a.failures[0], /系统通知失败.*ENOENT/)
    const b = rig({ exec: async () => ({ stdout: '', stderr: 'not allowed', exitCode: 1 }) })
    assert.equal(await b.n.notify({ title: 't', body: 'b' }), 'failed')
    assert.match(b.failures[0], /退出码 1.*not allowed/)
    const c = createSystemNotifier({ enabled: () => true, platform: 'darwin', exec: async () => { throw new Error('x') }, logFailure: async () => { throw new Error('log broken') } })
    assert.equal(await c.notify({ title: 't', body: 'b' }), 'failed', '日志也写不进去时仍不外抛')
  })
})
