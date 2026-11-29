import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compileForbidden, forbiddenHits } from '../../src/engine/forbidden.js'

const rules = (raw: unknown) => { const r = compileForbidden(raw); assert.deepEqual(r.errors, []); return r.rules! }

test('词表命中：全角半角与大小写归一；词表命中报规则里的词', () => {
  const r = rules({ terms: ['Alpha', '内部代号'] })
  assert.deepEqual(forbiddenHits(r, '这里有 ＡＬＰＨＡ 出现'), ['alpha'])
  assert.deepEqual(forbiddenHits(r, '没有'), [])
})

test('「」里的文字豁免词表与普通正则，不豁免 strict_patterns', () => {
  const r = rules({ terms: ['代号'], patterns: ['卡\\s?\\d{3}'], strict_patterns: ['【[^】]*】'] })
  assert.deepEqual(forbiddenHits(r, '你说的「代号」我记下了'), [])
  assert.deepEqual(forbiddenHits(r, '你说的「代号」我记下了，代号是真的'), ['代号'])
  assert.deepEqual(forbiddenHits(r, '屏幕上写着「卡 123」'), [], '普通正则对去掉「」内文字后的文本匹配')
  assert.deepEqual(forbiddenHits(r, '这是卡 123'), ['卡 123'])
  assert.deepEqual(forbiddenHits(r, '照着「【某某】」做'), ['【某某】'], 'strict_patterns 对全文匹配')
})

test('正则区分大小写；全角写法经 NFKC 归一后同样命中', () => {
  const r = rules({ patterns: ['[UF]\\d', 'S\\d{1,2}'] })
  assert.deepEqual(forbiddenHits(r, '看 f5 和 u2'), [], '小写不命中（与原系统一致）')
  assert.deepEqual(forbiddenHits(r, '这是 F5'), ['F5'])
  assert.deepEqual(forbiddenHits(r, '这是 Ｓ１２'), ['S12'], '全角数字与字母归一后命中')
})

test('规则文件的校验：结构、无效正则、全空', () => {
  assert.ok(compileForbidden([]).errors.length > 0)
  assert.ok(compileForbidden({ terms: [1] }).errors[0].includes('terms'))
  assert.ok(compileForbidden({ patterns: ['('] }).errors[0].includes('无效正则'))
  assert.ok(compileForbidden({ strict_patterns: ['('] }).errors[0].includes('strict_patterns'))
  assert.ok(compileForbidden({}).errors[0].includes('不能同时为空'))
  assert.ok(compileForbidden({ terms: [''] }).errors.length > 0)
  assert.deepEqual(compileForbidden({ strict_patterns: ['x'] }).errors, [])
})
