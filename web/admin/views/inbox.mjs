import {
  advance, buildAnswers, canSend, goTo, initState, isAnswered, pickSingle, setNote, setOther, setText,
  toggleMulti, toggleOther, unansweredCount,
} from '../inbox-logic.mjs'
import { btn, fmtTime, h, icon, relTime, replace, showError, toast } from './util.mjs'

const PICK_DELAY_MS = 300

function questionSummary(a) { return (a.questions || []).map((q) => q.question).join(' / ') }
function answerSummary(a) {
  if (a.status === 'cancelled') return '（已取消）'
  return (a.answers || []).map((x) => [...(x.selected || []), x.other, x.text, x.note].filter(Boolean).join('、')).join(' / ')
}

/** 求助收件箱：待处理（按题分标签页）与已处理历史；标题栏右侧通知控件。 */
export async function renderInbox(app) {
  const drafts = new Map() // askId → 题目状态，重绘时保留已填内容
  const pendingBox = h('div', { id: 'ap-pending' })
  const empty = h('div', { class: 'ap-pempty', id: 'ap-pempty', hidden: true }, icon('check-circle'),
    h('div', {}, h('b', {}, '没有待处理的求助'), h('div', { class: 'ap-muted ap-xs' }, '代理遇到处理不了的事时，会出现在这里。')))
  const histBody = h('tbody', { id: 'ap-hist-body' })
  let shownIds = null // null：还没画过，空集合也要画出空态
  await app.refreshAsks() // 以服务端为准，避免停在过期的待处理列表上

  function askCard(ask) {
    let st = drafts.get(ask.id)
    if (!st) { st = initState(ask.questions); drafts.set(ask.id, st) }
    const tabs = h('div', { class: 'ap-qtabs', role: 'tablist' })
    const panes = h('div', { class: 'ap-qpanes' })
    const left = h('span', { class: 'ap-muted ap-xs ap-left-n' })
    const send = btn('发送回答', { icon: 'arrow-right', cls: 'ap-primary', act: 'answer', onclick: async () => {
      if (!canSend(st)) return
      send.disabled = true
      try {
        await app.api.answerAsk(ask.id, buildAnswers(st))
        drafts.delete(ask.id)
        toast('已发送回答')
        await app.refreshAsks()
      } catch (e) { showError(e); send.disabled = !canSend(st) }
    } })
    let timer = null
    const set = (next) => { clearTimeout(timer); st = next; drafts.set(ask.id, st); draw() }
    // 单选点中：先在原题上显示选中，约 0.3 秒后再切到下一道未答题。
    const pick = (i, label) => {
      const next = pickSingle(st, i, label)
      set({ ...next, current: i })
      timer = setTimeout(() => { st = { ...st, current: next.current }; drafts.set(ask.id, st); draw() }, PICK_DELAY_MS)
    }

    function pane(q, i) {
      const a = st.answers[i]
      const kids = [h('div', { class: 'ap-qh' }, h('b', {}, q.question), h('span', { class: 'ap-muted ap-xs' }, { single: '单选', multi: '多选', free: '自由回答' }[q.kind]))]
      if (q.kind === 'free') {
        kids.push(h('textarea', { class: 'ap-in ap-ta2 ap-free', 'data-free': String(i), value: a.text, placeholder: '直接写下你的想法，代理会原话转述给对方并继续工作',
          oninput: (ev) => { st = setText(st, i, ev.target.value); drafts.set(ask.id, st); refreshState() } }))
      } else {
        const multi = q.kind === 'multi'
        kids.push(h('div', { class: 'ap-opts' }, (q.options || []).map((o) => h('button', {
          class: 'ap-opt' + (a.selected.includes(o.label) ? ' is-on' : ''), type: 'button', 'data-opt': o.label,
          onclick: () => (multi ? set(toggleMulti(st, i, o.label)) : pick(i, o.label)),
        }, h('span', { class: 'ap-ind ' + (multi ? 'ap-sq' : 'ap-ci') }, multi ? icon('check') : null),
        h('span', { class: 'ap-opt-wrap' }, h('b', {}, o.label), o.description ? h('span', { class: 'ap-d ap-muted ap-xs' }, o.description) : null)))))
        if (!multi) {
          kids.push(h('button', { class: 'ap-opt' + (a.otherOn ? ' is-on' : ''), type: 'button', 'data-other': String(i), onclick: () => set(toggleOther(st, i)) },
            h('span', { class: 'ap-ind ap-sq' }, icon('check')), h('span', { class: 'ap-other' }, '其他（自己写）')))
          if (a.otherOn) kids.push(h('input', { class: 'ap-in ap-otherin', 'data-other-in': String(i), value: a.other, placeholder: '写下你的答案',
            oninput: (ev) => { st = setOther(st, i, ev.target.value); drafts.set(ask.id, st); refreshState() } }))
        }
      }
      kids.push(h('input', { class: 'ap-in ap-note-in', 'data-note': String(i), value: a.note, placeholder: '补充说明（可选）',
        oninput: (ev) => { st = setNote(st, i, ev.target.value); drafts.set(ask.id, st); refreshState() } }))
      if (q.kind !== 'single' && i < st.questions.length - 1) kids.push(h('div', { class: 'ap-nextrow' }, btn('下一题', { icon: 'arrow-right', act: 'next', onclick: () => set(advance(st)) })))
      return h('div', { class: 'ap-qb' + (i === st.current ? ' is-on' : ''), 'data-qtype': q.kind, 'data-pane': String(i) }, kids)
    }

    function refreshState() {
      const n = unansweredCount(st)
      left.textContent = n === 0 ? '答完即可发送' : '还差 ' + n + ' 题没答'
      send.disabled = !canSend(st)
      for (const t of tabs.children) t.classList.toggle('is-done', isAnswered(st, Number(t.getAttribute('data-qtab'))))
    }

    function draw() {
      replace(tabs, ask.questions.map((q, i) => h('button', {
        class: 'ap-qtab' + (i === st.current ? ' is-on' : '') + (isAnswered(st, i) ? ' is-done' : ''), role: 'tab', 'aria-selected': String(i === st.current), 'data-qtab': String(i), type: 'button',
        onclick: () => set(goTo(st, i)),
      }, h('span', { class: 'ap-tick' }, icon('check')), q.header)))
      replace(panes, ask.questions.map(pane))
      refreshState()
    }
    draw()

    return h('div', { class: 'ap-card ap-help', 'data-help': ask.id },
      h('div', { class: 'ap-hh' }, h('span', { class: 'ap-avatar' }, [...(ask.link_label || '?')][0]), h('b', {}, ask.link_label),
        ask.origin === 'system' ? h('span', { class: 'ap-badge ap-b-help' }, '系统') : null,
        h('span', { class: 'ap-muted ap-right2' }, relTime(ask.ts))),
      h('div', { class: 'ap-q' }, h('div', { class: 'ap-lab' }, '代理写的背景'), ask.background),
      h('div', { class: 'ap-cols' },
        h('div', {}, h('div', { class: 'ap-lab' }, '它已经尝试过'), h('ul', { class: 'ap-ul' }, (ask.tried || []).map((t) => h('li', {}, t)))),
        h('div', {}, h('div', { class: 'ap-lab' }, '对方现在看到的'), h('div', { class: 'ap-wait' }, icon('clock'), ask.hold_text))),
      tabs, panes,
      h('div', { class: 'ap-prow' }, left, send))
  }

  function drawPending() {
    const asks = app.pending
    const ids = asks.map((a) => a.id).join(',')
    if (ids === shownIds) return // 求助集合没变就不重绘，免得冲掉正在填的内容
    shownIds = ids
    for (const k of [...drafts.keys()]) if (!asks.some((a) => a.id === k)) drafts.delete(k)
    replace(pendingBox, asks.map(askCard))
    empty.hidden = asks.length > 0
  }

  async function drawHistory() {
    let hist = []
    try { hist = await app.api.asks('history') } catch (e) { showError(e); return }
    replace(histBody, hist.map((a) => h('tr', { 'data-ask': a.id },
      h('td', {}, a.link_label), h('td', { title: questionSummary(a) }, questionSummary(a)),
      h('td', { title: answerSummary(a) }, answerSummary(a)), h('td', { class: 'ap-muted' }, fmtTime(a.answered_at || a.ts)))))
  }

  const controls = notifyControls(app)
  drawPending(); await drawHistory()
  return {
    el: h('div', { class: 'status is-default' },
      h('div', { class: 'ap-ct' }, '待处理'), pendingBox, empty,
      h('div', { class: 'ap-ct' }, '已处理'),
      h('div', { class: 'ap-card ap-flush' }, h('table', { class: 'ap-table', id: 'ap-hist' },
        h('colgroup', {}, [14, 36, 36, 14].map((w) => h('col', { style: 'width:' + w + '%' }))),
        h('thead', {}, h('tr', {}, ['来自', '代理问的', '你的回答', '处理时间'].map((t) => h('th', {}, t)))), histBody))),
    headerExtra: controls,
    onPending: () => { drawPending(); drawHistory() },
    onResync: () => { shownIds = ''; drawPending(); drawHistory() },
  }
}

/** 标题栏右侧：浏览器通知开关、「发一条测试通知」、提示音开关、「试听」。 */
export function notifyControls(app) {
  const n = app.notifier
  const sw = (id, label, on, onToggle) => {
    const b = h('button', { class: 'ap-switch' + (on ? ' is-on' : ''), role: 'switch', 'aria-checked': String(on), id, type: 'button' })
    b.addEventListener('click', async () => {
      const next = !b.classList.contains('is-on')
      b.classList.toggle('is-on', next)
      b.setAttribute('aria-checked', String(next))
      await onToggle(next)
    })
    return h('label', { class: 'ap-sw' }, b, label)
  }
  const hint = h('div', { class: 'ap-nhint ap-bad', id: 'notify-hint', hidden: true })
  n.onHint((t) => { hint.hidden = !t; hint.textContent = t })
  return h('div', { class: 'ap-ctrlwrap' },
    h('div', { class: 'ap-ctrls' },
      sw('sw-notify', '浏览器通知', n.notifyOn, (on) => n.setNotify(on)),
      btn('发一条测试通知', { cls: 'ap-sm', act: 'test-notify', onclick: async () => { try { await app.api.notifyTest() } catch (e) { showError(e) } } }),
      sw('sw-sound', '提示音', n.soundOn, (on) => n.setSound(on)),
      btn('试听', { cls: 'ap-sm', act: 'preview-sound', onclick: () => n.preview() })),
    hint)
}
