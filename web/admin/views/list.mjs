import { badge, btn, h, icon, relTime, replace, showError } from './util.mjs'
import { openNewLink } from './new.mjs'

const FILTERS = [['all', '全部'], ['help', '等管理员回答'], ['work', '代理在干活'], ['talk', '对话中'], ['wait', '等待对方打开'], ['done', '已完成'], ['expired', '已过期'], ['revoked', '已收回']]
// 与原型一致的列宽；表头与数据行同在一张表里，列宽天然逐列相同。
const COLS = [['给谁', 13], ['对方 IP', 12], ['场景', 11], ['项目与分支', 22], ['状态', 12], ['最后活动', 11], ['有效期', 9], ['', 10]]

export const projectAndBranch = (row) => {
  const p = row.params || {}
  if (p.project || p.branch) return [p.project, p.branch].filter(Boolean).join(' · ')
  return Object.values(p).join(' · ')
}

/** agent 一览：状态筛选芯片、求助横幅、表格、新建链接。 */
export async function renderList(app) {
  let rows = await app.api.listLinks()
  let filter = 'all'
  const banner = h('div', { class: 'ap-alert ap-alert-help', id: 'help-banner', hidden: true, onclick: () => app.go('#/inbox') })
  const chips = h('div', { class: 'ap-chips', id: 'ap-chips' })
  const tbody = h('tbody', { id: 'ap-rows' })
  const table = h('table', { class: 'ap-table' },
    h('colgroup', {}, COLS.map(([, w]) => h('col', { style: 'width:' + w + '%' }))),
    h('thead', {}, h('tr', {}, COLS.map(([t]) => h('th', {}, t)))),
    tbody)
  const empty = h('div', { class: 'ap-muted ap-xs', hidden: true }, '没有符合的链接。')

  const count = (k) => (k === 'all' ? rows.length : rows.filter((r) => r.display_status === k).length)

  function drawBanner() {
    const n = app.pending.length
    banner.hidden = n === 0
    if (n === 0) return
    const who = [...new Set(app.pending.map((a) => a.link_label))].slice(0, 3).join('、')
    replace(banner, icon('alert-triangle'),
      h('div', {}, h('b', {}, n + ' 条求助等你回答'), h('span', { class: 'ap-muted' }, '　' + who + ' 的代理在等你拿主意，对方此刻看到的是「稍等」。')),
      btn('去回答', { cls: 'ap-primary ap-sm', act: 'go-inbox' }))
  }

  function draw() {
    replace(chips, FILTERS.map(([k, label]) => h('button', {
      class: 'ap-chip' + (k === filter ? ' is-on' : ''), 'data-filter': k, type: 'button',
      onclick: () => { filter = k; draw() },
    }, label + ' ' + count(k))))
    const shown = filter === 'all' ? rows : rows.filter((r) => r.display_status === filter)
    replace(tbody, shown.map(rowEl))
    empty.hidden = shown.length > 0
    app.setSelfTest(rows.some((r) => r.self_test && r.display_status !== 'expired' && r.display_status !== 'revoked'))
  }

  function rowEl(r) {
    const locked = r.ip_lock && r.ip_lock.locked
    return h('tr', { class: 'ap-clickrow', 'data-link': r.id, 'data-st': r.display_status, onclick: () => app.go('#/links/' + encodeURIComponent(r.id)) },
      h('td', {}, h('span', { class: 'ap-avatar' }, [...(r.label || '?')][0]), r.label, r.self_test ? h('span', { class: 'ap-badge ap-b-help', style: 'margin-left:6px' }, '自测') : null),
      h('td', { class: 'ap-mono' }, r.client && r.client.ip ? r.client.ip : '—', locked ? h('span', { class: 'ap-lock is-locked', title: '已锁定到这台电脑' }, icon('lock', 'icon ap-lk')) : null),
      h('td', {}, r.scenario),
      h('td', { class: 'ap-mono', title: projectAndBranch(r) }, projectAndBranch(r)),
      h('td', {}, badge(r.display_status, r.paused)),
      h('td', { class: 'ap-muted' }, relTime(r.last_activity)),
      h('td', {}, r.display_status === 'expired' || r.display_status === 'revoked' ? '已结束' : r.expires_in_days + ' 天'),
      h('td', { class: 'ap-right' }, icon('chevron-right')))
  }

  const newBtn = btn('新建链接', { icon: 'plus', cls: 'ap-primary', act: 'open-new', onclick: () => openNewLink(app, async () => { rows = await app.api.listLinks(); draw() }) })

  async function reload() {
    try { rows = await app.api.listLinks(); draw() } catch (e) { showError(e) }
  }

  draw(); drawBanner()
  return {
    el: h('div', { class: 'status is-default' }, banner, chips,
      h('div', { class: 'ap-card ap-flush' }, table), empty,
      h('p', { class: 'ap-muted ap-xs' }, '已过期和已收回的链接保留 30 天，对话存档不会删除。')),
    headerExtra: newBtn,
    onPending: drawBanner,
    onEvent: (e) => { if (e.type === 'link_updated' || e.type === 'message' || e.type === 'help_new' || e.type === 'help_answered' || e.type === 'help_cancelled') reload() },
    onResync: reload,
  }
}

