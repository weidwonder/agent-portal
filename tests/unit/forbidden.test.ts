import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compileForbidden, forbiddenHits } from '../../src/engine/forbidden.js'

const rules = (raw: unknown) => { const r = compileForbidden(raw); assert.deepEqual(r.errors, []); return r.rules! }

test('词表命中：全角半角与大小写归一；词表命中报规则里的词', () => {
  const r = rules({ terms: ['Alpha', '内部代号'] })
  assert.deepEqual(forbiddenHits(r, '这里有 ＡＬＰＨＡ 出现'), ['alpha'])
  assert.deepEqual(forbiddenHits(r, '没有'), [])
})

test('「」里的文字豁免词表，不豁免正则', () => {
  const r = rules({ terms: ['代号'], patterns: ['卡\\s?\\d{3}'] })
  assert.deepEqual(forbiddenHits(r, '你说的「代号」我记下了'), [])
  assert.deepEqual(forbiddenHits(r, '你说的「代号」我记下了，代号是真的'), ['代号'])
  assert.deepEqual(forbiddenHits(r, '「卡 123」'), ['卡 123'])
})

test('规则文件的校验：结构、无效正则、全空', () => {
  assert.ok(compileForbidden([]).errors.length > 0)
  assert.ok(compileForbidden({ terms: [1] }).errors[0].includes('terms'))
  assert.ok(compileForbidden({ patterns: ['('] }).errors[0].includes('无效正则'))
  assert.ok(compileForbidden({}).errors[0].includes('不能同时为空'))
  assert.ok(compileForbidden({ terms: [''] }).errors.length > 0)
})
