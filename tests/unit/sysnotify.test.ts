import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { adminBaseUrl, clickUrl, createSystemNotifier, NOTIFIER_CANDIDATES, notifierGroup, notifierText, NOTIFY_SCRIPT, OSASCRIPT, sanitize, type SystemNotice } from '../../src/engine/sysnotify.js'
import type { Exec } from '../../src/runner/dwc.js'

const ADMIN = 'http://127.0.0.1:7301/admin/'
const TN = NOTIFIER_CANDIDATES[0]

/** executables：哪些路径算可执行（缺省一个都没有，即只有 osascript）。 */
function rig(over: { enabled?: boolean; platform?: string; exec?: Exec; executables?: string[]; notifierPath?: string } = {}) {
  const calls: string[][] = []
  const failures: string[] = []
  const probes: string[] = []
  const exec: Exec = over.exec ?? (async () => ({ stdout: '', stderr: '', exitCode: 0 }))
  const wrapped: Exec = async (argv, o) => { calls.push(argv); return exec(argv, o) }
  const n = createSystemNotifier({
    enabled: () => over.enabled ?? true, platform: over.platform ?? 'darwin', exec: wrapped,
    notifierPath: () => over.notifierPath ?? '', adminUrl: () => ADMIN,
    isExecutable: async (p) => { probes.push(p); return (over.executables ?? []).includes(p) },
    logFailure: async (t) => { failures.push(t) },
  })
  return { n, calls, failures, probes }
}
const notice = (o: Partial<SystemNotice> = {}): SystemNotice => ({ title: 't', body: 'b', group: 'help', ...o })

describe('系统通知（macOS osascript）', () => {
  it('darwin 且开启：固定脚本 + 标题与正文只作为独立参数传入', async () => {
    const { n, calls } = rig()
    assert.equal(await n.notify({ title: '代理有事等你回答', body: '产品经理乙：审批级数没写', group: 'test' }), 'sent')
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
    await n.notify({ title: 'x" & (do shell script "id") & "', body: evil, group: 'test' })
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
    assert.equal(await a.n.notify({ title: 't', body: 'b', group: 'test' }), 'unsupported')
    assert.equal(a.calls.length, 0)
    const b = rig({ enabled: false })
    assert.equal(await b.n.notify({ title: 't', body: 'b', group: 'test' }), 'disabled')
    assert.equal(b.calls.length, 0)
    assert.equal(a.probes.length + b.probes.length, 0, '不发就不探测通知器')
  })

  it('osascript 失败（抛错或非零退出）：只记失败原因、不抛错', async () => {
    const a = rig({ exec: async () => { throw new Error('spawn ENOENT') } })
    assert.equal(await a.n.notify({ title: 't', body: 'b', group: 'test' }), 'failed')
    assert.match(a.failures[0], /系统通知失败.*ENOENT/)
    const b = rig({ exec: async () => ({ stdout: '', stderr: 'not allowed', exitCode: 1 }) })
    assert.equal(await b.n.notify({ title: 't', body: 'b', group: 'test' }), 'failed')
    assert.match(b.failures[0], /退出码 1.*not allowed/)
    const c = createSystemNotifier({ enabled: () => true, platform: 'darwin', exec: async () => { throw new Error('x') }, notifierPath: () => '', adminUrl: () => ADMIN, isExecutable: async () => false, logFailure: async () => { throw new Error('log broken') } })
    assert.equal(await c.notify(notice()), 'failed', '日志也写不进去时仍不外抛')
  })
})

describe('系统通知（terminal-notifier，点击打开管理台）', () => {
  it('探测到 Homebrew 的 terminal-notifier：参数数组固定为 -title -message -group -open，求助点开求助收件箱', async () => {
    const { n, calls } = rig({ executables: [TN] })
    assert.equal(await n.notify({ title: '代理有事等你回答', body: '产品经理乙：审批级数没写', group: 'help', linkId: 'lk_0123abcd', inbox: true }), 'sent')
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], [TN, '-title', '代理有事等你回答', '-message', '产品经理乙：审批级数没写', '-group', 'agent-portal.help.lk_0123abcd', '-open', ADMIN + '#/inbox'])
  })

  it('探测顺序：/opt/homebrew 优先，没有再找 /usr/local；都没有用 osascript', async () => {
    const a = rig({ executables: NOTIFIER_CANDIDATES })
    await a.n.notify(notice())
    assert.equal(a.calls[0][0], NOTIFIER_CANDIDATES[0])
    const b = rig({ executables: [NOTIFIER_CANDIDATES[1]] })
    await b.n.notify(notice())
    assert.equal(b.calls[0][0], NOTIFIER_CANDIDATES[1])
    const c = rig()
    assert.equal(await c.n.notify(notice()), 'sent')
    assert.equal(c.calls[0][0], OSASCRIPT)
    assert.deepEqual(c.probes, NOTIFIER_CANDIDATES)
  })

  it('配置了 notify.notifier_path：只用它，不再探测缺省位置；不可执行时改用 osascript，events.log 每个路径只记一次', async () => {
    const ok = rig({ notifierPath: '/opt/tools/tn', executables: ['/opt/tools/tn', TN] })
    await ok.n.notify(notice())
    assert.equal(ok.calls[0][0], '/opt/tools/tn')
    const bad = rig({ notifierPath: '/opt/tools/missing', executables: [TN] })
    assert.equal(await bad.n.notify(notice()), 'sent')
    assert.equal(await bad.n.notify(notice()), 'sent')
    assert.deepEqual(bad.calls.map((c) => c[0]), [OSASCRIPT, OSASCRIPT])
    assert.deepEqual(bad.probes, ['/opt/tools/missing', '/opt/tools/missing'])
    assert.equal(bad.failures.length, 1)
    assert.match(bad.failures[0], /notify\.notifier_path.*改用 osascript/)
  })

  it('点击地址：链接告警到该链接详情；无链接、编号格式不符时到管理台首页，分组不带编号', async () => {
    const { n, calls } = rig({ executables: [TN] })
    await n.notify(notice({ group: 'link', linkId: 'lk_deadbeef' }))
    await n.notify(notice({ group: 'alert.config_reload_failed' }))
    for (const bad of ['lk_DEADBEEF', 'lk_0123abc', 'lk_0123abcdd', 'lk_../../x', 'lk_0123abcd/#/settings', '../x', '']) await n.notify(notice({ group: 'link', linkId: bad }))
    await n.notify(notice({ group: 'Evil -open x' }))
    const open = (argv: string[]) => argv[argv.indexOf('-open') + 1]
    const group = (argv: string[]) => argv[argv.indexOf('-group') + 1]
    assert.equal(open(calls[0]), ADMIN + '#/links/lk_deadbeef')
    assert.equal(group(calls[0]), 'agent-portal.link.lk_deadbeef')
    assert.equal(open(calls[1]), ADMIN)
    assert.equal(group(calls[1]), 'agent-portal.alert.config_reload_failed')
    for (const c of calls.slice(2, -1)) { assert.equal(open(c), ADMIN); assert.equal(group(c), 'agent-portal.link') }
    assert.equal(group(calls.at(-1)!), 'agent-portal.misc')
  })

  it('不可信文字不能变成选项、不能改点击地址：首字符是 - [ ( { < " \' \\ / 的换成全角，参数个数与位置不变', async () => {
    const { n, calls } = rig({ executables: [TN] })
    const evil = ['-open', '-open http://evil.example/', ' -execute rm', '(a, b)', '[x] 选项', '{a = b;}', '<0a0b>', '"引号"', "'单引号'", '\\-open', '/* 注释 */ (a)', '// x', '--', '-']
    for (const t of evil) await n.notify({ title: t, body: t + ' #/links/lk_ffffffff', group: 'help', linkId: 'lk_0123abcd' })
    for (const c of calls) {
      assert.equal(c.length, 9)
      assert.deepEqual([c[1], c[3], c[5], c[7]], ['-title', '-message', '-group', '-open'])
      assert.equal(c[8], ADMIN + '#/links/lk_0123abcd', '点击地址只由门户拼')
      for (const v of [c[2], c[4]]) {
        assert.ok(v.length > 0)
        assert.doesNotMatch(v, /^[\s\-[({<"'\\/]/, '首字符不是选项或 plist 语法：' + v)
      }
    }
    assert.equal(calls[0][2], '－open')
    assert.equal(calls[3][4].startsWith('（a, b)'), true)
    assert.doesNotMatch(calls[1][4], /evil\.example/, '正文里的网址照旧占位')
  })

  it('notifierText：正常文字原样；空串与只剩空白用占位；sanitize 规则照旧（令牌占位、截断）', () => {
    assert.equal(notifierText('产品经理乙：没写', 40, 'x'), '产品经理乙：没写')
    assert.equal(notifierText('', 40, '（无正文）'), '（无正文）')
    assert.equal(notifierText(' \n\t ', 40, '（无正文）'), '（无正文）')
    assert.doesNotMatch(notifierText('/l/AbCdEfGhIjKlMnOp 0123456789abcdef0123456789abcdef', 140, 'x'), /AbCdEfGh|0123456789abcdef/)
    assert.equal(Array.from(notifierText('字'.repeat(300), 140, 'x')).length, 140)
  })

  it('terminal-notifier 失败（非零退出或起不来）：记原因后这一条改用 osascript；两个都失败回 failed', async () => {
    const a = rig({ executables: [TN], exec: async (argv) => ({ stdout: '', stderr: 'not allowed', exitCode: argv[0] === TN ? 3 : 0 }) })
    assert.equal(await a.n.notify(notice()), 'sent')
    assert.deepEqual(a.calls.map((c) => c[0]), [TN, OSASCRIPT])
    assert.match(a.failures[0], /terminal-notifier 退出码 3.*not allowed/)
    const b = rig({ executables: [TN], exec: async () => { throw new Error('spawn EACCES') } })
    assert.equal(await b.n.notify(notice()), 'failed')
    assert.equal(b.failures.length, 2)
  })

  it('管理台根地址：取 listen.admin，IPv6 回环加方括号；clickUrl 与 notifierGroup 只认合格编号', () => {
    assert.equal(adminBaseUrl({ host: '127.0.0.1', port: 7301 }), 'http://127.0.0.1:7301/admin/')
    assert.equal(adminBaseUrl({ host: 'localhost', port: 9 }), 'http://localhost:9/admin/')
    assert.equal(adminBaseUrl({ host: '::1', port: 7301 }), 'http://[::1]:7301/admin/')
    assert.equal(clickUrl(ADMIN, { linkId: 'lk_00000000' }), ADMIN + '#/links/lk_00000000')
    assert.equal(clickUrl(ADMIN, {}), ADMIN)
    assert.equal(clickUrl(ADMIN, { linkId: 'bad', inbox: true }), ADMIN + '#/inbox')
    assert.equal(notifierGroup({ title: '', body: '', group: 'test' }), 'agent-portal.test')
  })
})
