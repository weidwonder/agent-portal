import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AskQuestion } from '../../src/types/ask.js'
import {
  advance, buildAnswers, canSend, goTo, initState, isAnswered, nextUnanswered, pickSingle, setNote, setOther, setText,
  toggleMulti, toggleOther, unansweredCount,
} from '../../web/admin/inbox-logic.mjs'

const opts = [{ label: 'A', description: '' }, { label: 'B', description: '' }]
const qs: AskQuestion[] = [
  { header: '级数', question: '最多几级？', kind: 'single', options: opts },
  { header: '通知', question: '通知谁？', kind: 'multi', options: opts },
  { header: '补充', question: '还有什么？', kind: 'free' },
]

describe('inbox-logic（AC-017）', () => {
  it('单选点中后自动停到下一道未答题', () => {
    const s = pickSingle(initState(qs), 0, 'A')
    assert.equal(s.current, 1)
    assert.equal(isAnswered(s, 0), true)
  })

  it('单选自动前进会跳过已答题', () => {
    let s = initState(qs)
    s = setText(s, 2, '先答最后一题')
    s = pickSingle(s, 0, 'B')
    assert.equal(s.current, 1)
    s = toggleMulti(s, 1, 'A')
    s = pickSingle(s, 0, 'A')
    assert.equal(canSend(s), true)
    assert.equal(s.current, 0, '全部答完时停在原题')
  })

  it('多选与自由题不自动前进，要点「下一题」', () => {
    let s = initState(qs)
    s = { ...s, current: 1 }
    s = toggleMulti(s, 1, 'A')
    assert.equal(s.current, 1)
    s = advance(s)
    assert.equal(s.current, 2)
    s = setText(s, 2, '写点东西')
    assert.equal(s.current, 2)
    assert.equal(advance(s).current, 2, '最后一题上「下一题」原地不动')
  })

  it('单选再点另一个选项是替换，不是追加', () => {
    let s = pickSingle(initState(qs), 0, 'A')
    s = pickSingle({ ...s, current: 0 }, 0, 'B')
    assert.deepEqual(s.answers[0].selected, ['B'])
    s = toggleMulti(s, 1, 'A'); s = setText(s, 2, 'x')
    assert.deepEqual(buildAnswers(s)[0].selected, ['B'], '提交的单选答案只有一个选项')
  })

  it('goTo 夹取在题号范围内', () => {
    const s = initState(qs)
    assert.equal(goTo(s, 99).current, 2)
    assert.equal(goTo(s, -3).current, 0)
    assert.equal(goTo(s, 1).current, 1)
  })

  it('nextUnanswered：只剩当前题没答时回到当前题', () => {
    let s = initState(qs)
    s = pickSingle(s, 0, 'A'); s = toggleMulti(s, 1, 'A'); s = setText(s, 2, 'x')
    s = setText({ ...s, current: 2 }, 2, '   ') // 第 3 题改回空白
    assert.equal(s.current, 2)
    assert.equal(nextUnanswered(s), 2, '环绕一圈后只有它自己未答')
  })

  it('多选可以取消已选项', () => {
    let s = toggleMulti(initState(qs), 1, 'A')
    s = toggleMulti(s, 1, 'B')
    s = toggleMulti(s, 1, 'A')
    assert.deepEqual(s.answers[1].selected, ['B'])
  })

  it('答完最后一题之前不能发送', () => {
    let s = initState(qs)
    assert.equal(canSend(s), false)
    s = pickSingle(s, 0, 'A')
    s = toggleMulti(s, 1, 'B')
    assert.equal(canSend(s), false)
    assert.equal(unansweredCount(s), 1)
    s = setText(s, 2, '   ')
    assert.equal(canSend(s), false, '只有空白不算答')
    s = setText(s, 2, '好')
    assert.equal(canSend(s), true)
  })

  it('nextUnanswered 环绕查找，全部答完返回 -1', () => {
    let s = initState(qs)
    s = { ...s, current: 2 }
    assert.equal(nextUnanswered(s), 0)
    s = pickSingle(s, 0, 'A')
    s = toggleMulti(s, 1, 'A')
    s = setText(s, 2, 'x')
    assert.equal(nextUnanswered(s), -1)
  })

  it('「其他」可只写其他，也可与选项同填；补充说明可与选项同填', () => {
    let s = initState(qs)
    s = toggleOther(s, 0)
    s = setOther(s, 0, '  三级  ')
    assert.equal(isAnswered(s, 0), true)
    s = pickSingle(s, 0, 'A')
    s = setNote(s, 0, '备注')
    s = toggleMulti(s, 1, 'B')
    s = setNote(s, 1, '多选补充')
    s = setText(s, 2, '自由')
    assert.deepEqual(buildAnswers(s), [
      { index: 0, selected: ['A'], other: '三级', note: '备注' },
      { index: 1, selected: ['B'], note: '多选补充' },
      { index: 2, selected: [], text: '自由' },
    ])
  })

  it('关掉「其他」会清掉已写内容；多选只有补充说明也算答', () => {
    let s = toggleOther(initState(qs), 0)
    s = setOther(s, 0, 'x')
    s = toggleOther(s, 0)
    assert.equal(s.answers[0].other, '')
    assert.equal(isAnswered(s, 0), false)
    s = setNote(s, 1, '只写说明')
    assert.equal(isAnswered(s, 1), true)
  })

  it('状态不可变', () => {
    const s0 = initState(qs)
    pickSingle(s0, 0, 'A')
    assert.equal(s0.answers[0].selected.length, 0)
    assert.equal(s0.current, 0)
  })

  it('空字段不进答案', () => {
    let s = pickSingle(initState(qs), 0, 'A')
    s = toggleMulti(s, 1, 'A')
    s = setText(s, 2, 'z')
    const a = buildAnswers(s)
    assert.equal('other' in a[0], false)
    assert.equal('note' in a[0], false)
    assert.equal('text' in a[1], false)
  })
})
