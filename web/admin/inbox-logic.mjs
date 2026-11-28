// 求助收件箱的题目状态机：无 DOM 依赖的纯函数。状态不可变，每个操作返回新状态。
// 状态：{ questions: AskQuestion[], answers: Answer[], current: number }
// Answer：{ selected: string[], otherOn: boolean, other: string, note: string, text: string }

const blank = () => ({ selected: [], otherOn: false, other: '', note: '', text: '' })

/** 为一条求助建立初始状态，当前停在第 0 题。 */
export function initState(questions) {
  return { questions: questions.map((q) => ({ ...q })), answers: questions.map(blank), current: 0 }
}

/**
 * 某题是否已答：单选选了选项或「其他」写了字；多选至少选一项或补充说明有字；自由题有文字。
 * 「补充说明」对单选与自由题只是附注，不算作答。
 */
export function isAnswered(state, i) {
  const q = state.questions[i]
  const a = state.answers[i]
  if (!q || !a) return false
  if (q.kind === 'free') return a.text.trim() !== ''
  if (q.kind === 'multi') return a.selected.length > 0 || a.note.trim() !== ''
  return a.selected.length > 0 || a.other.trim() !== ''
}

export function unansweredCount(state) {
  let n = 0
  for (let i = 0; i < state.questions.length; i++) if (!isAnswered(state, i)) n++
  return n
}

/** 从当前题之后（环绕）找第一道未答题的下标；全部答完返回 -1。 */
export function nextUnanswered(state) {
  const n = state.questions.length
  for (let step = 1; step <= n; step++) {
    const i = (state.current + step) % n
    if (!isAnswered(state, i)) return i
  }
  return -1
}

/** 全部题目都答完才能发送。 */
export function canSend(state) {
  return state.questions.length > 0 && unansweredCount(state) === 0
}

const setAnswer = (state, i, patch) => ({
  ...state,
  answers: state.answers.map((a, k) => (k === i ? { ...a, ...patch } : a)),
})

export const goTo = (state, i) => ({ ...state, current: Math.max(0, Math.min(state.questions.length - 1, i)) })

/**
 * 单选点中一个选项：替换已选项；随后停到下一道未答题（界面延迟约 0.3 秒后切换）。
 * 全部答完时停在原题。
 */
export function pickSingle(state, i, label) {
  const s = setAnswer({ ...state, current: i }, i, { selected: [label] })
  const next = nextUnanswered(s)
  return next === -1 ? s : goTo(s, next)
}

/** 多选切换一个选项。不自动前进。 */
export function toggleMulti(state, i, label) {
  const a = state.answers[i]
  const selected = a.selected.includes(label) ? a.selected.filter((x) => x !== label) : [...a.selected, label]
  return setAnswer(state, i, { selected })
}

/** 单选「其他（自己写）」开关；关掉时清空已写内容。 */
export function toggleOther(state, i) {
  const a = state.answers[i]
  return setAnswer(state, i, a.otherOn ? { otherOn: false, other: '' } : { otherOn: true })
}
export const setOther = (state, i, other) => setAnswer(state, i, { other })
export const setNote = (state, i, note) => setAnswer(state, i, { note })
export const setText = (state, i, text) => setAnswer(state, i, { text })

/** 「下一题」：多选与自由题手动前进；已是最后一题则原地不动。 */
export function advance(state) {
  return goTo(state, Math.min(state.current + 1, state.questions.length - 1))
}

/** 组装 AskAnswer[]（eng-spec §2.4）：空字段不带。 */
export function buildAnswers(state) {
  return state.questions.map((q, index) => {
    const a = state.answers[index]
    const out = { index, selected: q.kind === 'free' ? [] : [...a.selected] }
    if (q.kind === 'single' && a.other.trim() !== '') out.other = a.other.trim()
    if (a.note.trim() !== '') out.note = a.note.trim()
    if (q.kind === 'free') out.text = a.text.trim()
    return out
  })
}
