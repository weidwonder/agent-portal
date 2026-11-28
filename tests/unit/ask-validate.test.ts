import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateAnswers, validateAsk } from '../../src/engine/asks.js'
import { renderT04 } from '../../src/guard/texts.js'
import { ValidationError } from '../../src/util/errors.js'
import { sampleRequest } from '../helpers/s3Env.js'

const bad = (mut: (r: ReturnType<typeof sampleRequest>) => void): ValidationError => {
  const r = sampleRequest(); mut(r)
  try { validateAsk(r) } catch (e) { assert.ok(e instanceof ValidationError); return e }
  assert.fail('应当拒绝')
}

test('AC-016 等待语：槽值去掉首尾空白与结尾标点，按模板拼接', () => {
  const n = validateAsk({ ...sampleRequest(), reason: '  数据库连不上。 ', matter: '要不要重建索引！' })
  assert.equal(n.reason, '数据库连不上'); assert.equal(n.matter, '要不要重建索引')
  assert.equal(renderT04({ reason: n.reason, admin_name: '小王', verb: '确认', matter: n.matter }), '稍等，因为数据库连不上，我在请小王确认要不要重建索引。')
})

test('AC-016 槽值非法整条拒绝：超长、换行、反引号、URL、空', () => {
  assert.match(bad((r) => { r.reason = '长'.repeat(61) }).message, /reason/)
  assert.match(bad((r) => { r.matter = '长'.repeat(41) }).message, /matter/)
  assert.match(bad((r) => { r.reason = '第一行\n第二行' }).message, /reason/)
  assert.match(bad((r) => { r.matter = '运行`rm`' }).message, /matter/)
  assert.match(bad((r) => { r.reason = '见 https://x.example/a' }).message, /reason/)
  assert.match(bad((r) => { r.reason = '见 www.example.com' }).message, /reason/)
  assert.match(bad((r) => { r.reason = '。' }).message, /reason/)
  assert.match(bad((r) => { (r as { verb: string }).verb = '批准' }).message, /verb/)
})

test('AC-016 恰在长度上限内的槽值通过', () => {
  validateAsk({ ...sampleRequest(), reason: '长'.repeat(60), matter: '长'.repeat(40) })
})

test('AC-016 提问校验：题数、标题、选项数、选项说明、free 无选项', () => {
  const q = () => ({ header: '标题', question: '问', kind: 'single' as const, options: [{ label: 'a', description: 'x' }, { label: 'b', description: 'y' }] })
  assert.match(bad((r) => { r.questions = [] }).message, /题/)
  assert.match(bad((r) => { r.questions = [q(), q(), q(), q(), q()] }).message, /题/)
  assert.match(bad((r) => { r.questions = [{ ...q(), header: '一二三四五六七八九十一二三' }] }).message, /header|标题/)
  assert.match(bad((r) => { r.questions = [{ ...q(), options: [{ label: 'a', description: 'x' }] }] }).message, /选项/)
  assert.match(bad((r) => { r.questions = [{ ...q(), options: [1, 2, 3, 4, 5].map((i) => ({ label: 'o' + i, description: 'd' })) }] }).message, /选项/)
  assert.match(bad((r) => { r.questions = [{ ...q(), options: [{ label: 'a', description: '' }, { label: 'b', description: 'y' }] }] }).message, /说明|description/)
  assert.match(bad((r) => { r.questions = [{ ...q(), kind: 'free' as never }] }).message, /free|选项/)
  validateAsk({ ...sampleRequest(), questions: [{ header: '十二个字十二个字十二个字', question: '问', kind: 'free' }, q(), q(), q()].slice(0, 4) as never })
})

test('答复校验：与题目一一对应、标签合法、单选恰好一个或其他', () => {
  const r = sampleRequest()
  assert.deepEqual(validateAnswers(r, [{ index: 0, selected: ['是'] }]), [{ index: 0, selected: ['是'] }])
  assert.deepEqual(validateAnswers(r, [{ index: 0, selected: [], other: '都不是', note: '补充' }])[0].other, '都不是')
  assert.throws(() => validateAnswers(r, []), ValidationError)
  assert.throws(() => validateAnswers(r, [{ index: 0, selected: ['乱写'] }]), ValidationError)
  assert.throws(() => validateAnswers(r, [{ index: 0, selected: ['是', '否'] }]), ValidationError)
  assert.throws(() => validateAnswers(r, [{ index: 0, selected: [] }]), ValidationError)
  assert.throws(() => validateAnswers(r, [{ index: 0, selected: ['是'] }, { index: 0, selected: ['否'] }]), ValidationError)
  const free = { ...r, questions: [{ header: 'h', question: 'q', kind: 'free' as const }] }
  assert.equal(validateAnswers(free, [{ index: 0, selected: [], text: '写点啥' }])[0].text, '写点啥')
  assert.throws(() => validateAnswers(free, [{ index: 0, selected: [] }]), ValidationError)
  const multi = { ...r, questions: [{ ...r.questions[0], kind: 'multi' as const }] }
  assert.equal(validateAnswers(multi, [{ index: 0, selected: ['是', '否'] }])[0].selected.length, 2)
  assert.throws(() => validateAnswers(multi, [{ index: 0, selected: [] }]), ValidationError)
})

test('FR-013 答复口径与收件箱界面一致：单选可选项加「其他」同填，多选可只写补充说明', () => {
  const r = sampleRequest()
  const both = validateAnswers(r, [{ index: 0, selected: ['是'], other: '再加一条' }])[0]
  assert.deepEqual([both.selected, both.other], [['是'], '再加一条'])
  assert.throws(() => validateAnswers(r, [{ index: 0, selected: [], other: '  ' }]), ValidationError, '单选什么都没填仍拒绝')
  assert.throws(() => validateAnswers(r, [{ index: 0, selected: ['是', '否'], other: 'x' }]), ValidationError, '单选最多一个选项')
  const multi = { ...r, questions: [{ ...r.questions[0], kind: 'multi' as const }] }
  const noteOnly = validateAnswers(multi, [{ index: 0, selected: [], note: '只写说明' }])[0]
  assert.deepEqual([noteOnly.selected, noteOnly.note], [[], '只写说明'])
  assert.throws(() => validateAnswers(multi, [{ index: 0, selected: [], note: '   ' }]), ValidationError, '多选选项与说明都空仍拒绝')
  assert.throws(() => validateAnswers(multi, [{ index: 0, selected: ['是'], other: 'x' }]), ValidationError, '多选没有「其他」')
})
