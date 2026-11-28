import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scanOutbound } from '../../src/engine/outbound.js'
import { T } from '../../src/guard/texts.js'
import { sampleLink } from '../helpers/sampleLink.js'

const link = sampleLink({ token: 'MINETOKEN0000001', agent_key: 'k'.repeat(64), envelope_tag: 'a3f9c1' })
const ADMIN_HASH = 'scrypt$16384$8$1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo'
const ctx = {
  allTokens: new Set(['MINETOKEN0000001', 'OTHERTOKEN000002']),
  adminHash: ADMIN_HASH,
  privatePaths: ['/Users/w/portal/data', '/Users/w/portal/data/workspaces/lk_1', '/Users/w/projects/Ace', '/Users/w'],
}

// AC-034
for (const [name, secret] of [
  ['本链接令牌', 'MINETOKEN0000001'],
  ['他链接令牌', 'OTHERTOKEN000002'],
  ['agent_key', 'k'.repeat(64)],
  ['暗号', 'a3f9c1'],
  ['口令哈希', ADMIN_HASH],
] as const) {
  test('AC-034 出站脱敏：含' + name + '整条替换为 T07', () => {
    const r = scanOutbound(link, '好的，地址是 http://x/l/' + secret + ' 请看', ctx)
    assert.equal(r.blocked, true)
    assert.equal(r.text, T.T07)
    assert.equal(r.masked, 0)
    assert.ok(!r.text.includes(secret))
  })
}

test('AC-034 空的机密值不参与匹配', () => {
  const r = scanOutbound(link, '你好', { ...ctx, allTokens: new Set(['']), adminHash: '' })
  assert.deepEqual(r, { text: '你好', blocked: false, masked: 0 })
})

test('AC-034 fail-closed：扫描过程抛错按未通过处理', () => {
  const bad = { ...ctx, allTokens: { [Symbol.iterator]() { throw new Error('boom') } } as unknown as Set<string> }
  const r = scanOutbound(link, '你好', bad)
  assert.equal(r.blocked, true)
  assert.equal(r.text, T.T07)
})

// AC-057
test('AC-057 路径遮蔽为末段，其余文字不变', () => {
  const r = scanOutbound(link, '文件在 /Users/w/portal/data/workspaces/lk_1/repo/docs/prd.md 里，已写好。', ctx)
  assert.equal(r.blocked, false)
  assert.equal(r.text, '文件在 …/prd.md 里，已写好。')
  assert.equal(r.masked, 1)
})

test('AC-057 数据目录、工作区根、源项目、家目录四类都遮蔽', () => {
  const r = scanOutbound(link, '见 /Users/w/portal/data/settings.json 与 /Users/w/projects/Ace/src 以及 /Users/w/.zshrc 和 /Users/w。', ctx)
  assert.equal(r.text, '见 …/settings.json 与 …/src 以及 …/.zshrc 和 …/w。')
  assert.equal(r.masked, 4)
})

test('AC-057 不误伤前缀相近的路径与相对路径', () => {
  const t = '看 /Users/wang/x 和 ../inbox/0007-截图.png 以及 docs/spec/a.md'
  const r = scanOutbound(link, t, ctx)
  assert.equal(r.text, t)
  assert.equal(r.masked, 0)
})

test('AC-057 同一回复里多处命中逐个遮蔽，路径末尾的标点保留', () => {
  const r = scanOutbound(link, '/Users/w/projects/Ace/a.ts, /Users/w/projects/Ace/b.ts.', ctx)
  assert.equal(r.text, '…/a.ts, …/b.ts.')
  assert.equal(r.masked, 2)
})

test('AC-057 配置里的根路径带尾斜杠或为空时不出错、空与根不匹配', () => {
  const r = scanOutbound(link, '在 /tmp/a 与 /Users/w/projects/Ace/x', {
    ...ctx, privatePaths: ['', '/', '/Users/w/projects/Ace/'],
  })
  assert.equal(r.text, '在 /tmp/a 与 …/x')
  assert.equal(r.masked, 1)
})

test('机密命中优先于路径遮蔽，且 masked 为 0', () => {
  const r = scanOutbound(link, '/Users/w/portal/data/x ' + 'k'.repeat(64), ctx)
  assert.equal(r.blocked, true)
  assert.equal(r.masked, 0)
})

// F13 / 拍板 2：机密比对前归一
for (const [name, text] of [
  ['插入空格', '令牌 MINE TOKEN 0000 001 如上'],
  ['插入零宽字符与连字符', '令牌 MINE\u200bTOKEN-0000_001'],
  ['改大小写', 'minetoken0000001'],
  ['全角书写', 'ＭＩＮＥＴＯＫＥＮ００００００１'],
  ['换行分段', 'MINETOKEN\n0000001'],
] as const) {
  test('F13 出站归一：' + name + '仍被拦', () => {
    assert.equal(scanOutbound(link, text, ctx).blocked, true)
  })
}

test('F13 出站归一：暗号大小写不同、带分隔符也拦', () => {
  assert.equal(scanOutbound(link, 'A3-F9 C1', ctx).blocked, true)
})

test('F13 路径遮蔽：连写的斜杠仍按同一目录处理', () => {
  const r = scanOutbound(link, '见 /Users//w//portal/data/x/secret.md 这里', ctx)
  assert.equal(r.text, '见 …/secret.md 这里')
  assert.equal(r.masked, 1)
})

test('A#10 路径前一字符：= 与 , 之后的路径遮蔽，接在更长路径后面的不遮蔽', () => {
  assert.equal(scanOutbound(link, 'p=/Users/w/projects/Ace/x.md 好', ctx).text, 'p=…/x.md 好')
  assert.equal(scanOutbound(link, 'a,/Users/w/projects/Ace/x.md', ctx).text, 'a,…/x.md')
  const kept = scanOutbound(link, '见 /foo/Users/w/projects/Ace/x.md', ctx)
  assert.equal(kept.masked, 0)
})
