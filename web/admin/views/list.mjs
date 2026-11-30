import { badge, btn, confirmDialog, copyLinkBtn, fmtDayTime, h, icon, lockIcons, modeTag, projectLabel, queueTag, relTime, replace, showError, toast } from './util.mjs'
import { openNewLink } from './new.mjs'
import { openPurgeEnded } from './purge.mjs'

// 与原型一致：已过期与已收回合为一枚芯片。
const FILTERS = [['all', '全部'], ['help', '等管理员回答'], ['work', '代理在干活'], ['talk', '对话中'], ['wait', '等待对方打开'], ['done', '已完成'], ['end', '已过期 / 已收回']]
const matches = (r, k) => (k === 'all' ? true : k === 'end' ? r.display_status === 'expired' || r.display_status === 'revoked' : r.display_status === k)
// 与原型一致的列宽；表头与数据行同在一张表里，列宽天然逐列相同。
const COLS = [['给谁', 12], ['对方 IP', 11], ['场景', 9], ['项目与分支', 16], ['进度', 14], ['状态', 11], ['最后活动', 10], ['有效期', 7], ['', 10]]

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
  const purgeBtn = btn('清除已结束的链接…', { icon: 'trash', cls: 'ap-sm ap-danger', act: 'open-purge', onclick: () => openPurgeEnded(app, reload) })
  const empty = h('div', { class: 'ap-muted ap-xs', hidden: true }, '没有符合的链接。')
  const queuedNote = h('div', { class: 'ap-muted ap-xs', id: 'ap-queued', hidden: true })

  const count = (k) => rows.filter((r) => matches(r, k)).length

  function drawBanner() {
    const n = app.pending.length
    banner.hidden = n === 0
    if (n === 0) return
    const who = [...new Set(app.pending.map((a) => a.link_label))].slice(0, 3).join('、')
    replace(banner, icon('alert-triangle'),
      h('div', {}, h('b', {}, h('span', { class: 'ap-helpcount' }, String(n)), ' 条求助等你回答'), h('span', { class: 'ap-muted' }, '　' + who + ' 的代理在等你拿主意，对方此刻看到的是「稍等」。')),
      btn('去回答', { cls: 'ap-sm', act: 'go-inbox' }))
  }

  function draw() {
    replace(chips, FILTERS.map(([k, label]) => h('button', {
      class: 'ap-chip' + (k === filter ? ' is-on' : ''), 'data-filter': k, type: 'button',
      onclick: () => { filter = k; draw() },
    }, label + ' ' + count(k))))
    // 「已过期 / 已收回」视图总是给入口（超过保留天数、一览里已隐藏的也在清除范围内）；其余视图有已结束、已清理或准备失败的行时才给
    purgeBtn.hidden = !(filter === 'end' || rows.some((r) => r.display_status === 'prepare_failed' || r.display_status === 'expired' || r.display_status === 'revoked'))
    const shown = rows.filter((r) => matches(r, filter))
    replace(tbody, shown.map(rowEl))
    empty.hidden = shown.length > 0
    const q = rows.filter((r) => r.queued).length
    queuedNote.hidden = q === 0
    queuedNote.textContent = q + ' 个链接在排队等名额（已达同时干活的上限）'
    app.setSelfTest(rows.some((r) => r.self_test && r.display_status !== 'expired' && r.display_status !== 'revoked'))
  }

  function rowEl(r) {
    const locked = r.ip_lock && r.ip_lock.locked
    const hasIp = !!(r.client && r.client.ip)
    const toggleLock = async (ev) => {
      ev.stopPropagation()
      const next = !locked
      const ok = await confirmDialog(next
        ? { title: '锁定到这台电脑', text: '锁定后，只有「' + r.client.ip + '」这台电脑能用这条链接，换电脑会被拒绝。', confirmText: '锁定' }
        : { title: '解除锁定', text: '解除后，其他电脑也能打开这条链接（新来源会通知你）。', confirmText: '解除' })
      if (!ok) return
      try { await app.api.setIpLock(r.id, next); toast(next ? '已锁定' : '已解除锁定'); await reload() } catch (e) { showError(e) }
    }
    const ended = r.display_status === 'expired' || r.display_status === 'revoked'
    const p = r.params || {}
    const where = p.project || p.branch ? [projectLabel(p.project), p.branch].filter(Boolean) : Object.values(p)
    return h('tr', { class: 'ap-clickrow', 'data-link': r.id, 'data-st': r.display_status, onclick: () => app.go('#/links/' + encodeURIComponent(r.id)) },
      h('td', {}, h('span', { class: 'ap-avatar' }, [...(r.label || '?')][0]), r.label, r.self_test ? h('span', { class: 'ap-badge ap-b-help ap-mtag' }, '自测') : null),
      h('td', { 'data-col': 'ip' },
        hasIp ? h('span', { class: 'ap-ip', ...(r.client.host_name ? { title: '电脑名：' + r.client.host_name } : {}) }, r.client.ip) : h('span', { class: 'ap-muted' }, '—'),
        hasIp ? h('button', { class: 'ap-lock' + (locked ? ' is-locked' : ''), type: 'button', 'data-act': 'row-lock', 'aria-label': '锁定 IP', title: locked ? '已锁定到这台电脑，点击解除' : '点一下锁定：只允许这个 IP 访问此链接', onclick: toggleLock }, lockIcons()) : null),
      h('td', {}, r.scenario),
      h('td', { title: projectAndBranch(r) }, where.flatMap((x, i) => (i ? [' · ', h('span', { class: 'ap-mono' }, x)] : [h('span', { class: 'ap-mono' }, x)]))),
      h('td', { class: 'ap-muted ap-ellipsis', 'data-col': 'progress', ...(r.progress_first ? { title: r.progress_first } : {}) }, r.progress_first || ''),
      h('td', {}, badge(r.display_status, r.paused), modeTag(r.mode), queueTag(r.queued)),
      h('td', { class: 'ap-muted' }, r.last_activity ? relTime(r.last_activity) : fmtDayTime(r.created_at) + ' 创建'),
      h('td', { class: ended ? 'ap-muted' : '' }, ended ? (r.display_status === 'expired' ? '已过期' : '已收回') : '剩 ' + r.expires_in_days + ' 天'),
      h('td', { class: 'ap-right ap-rowacts' }, copyLinkBtn(r.url, r.display_status), btn('查看', { cls: 'ap-sm', act: 'open-link', onclick: (ev) => { ev.stopPropagation(); app.go('#/links/' + encodeURIComponent(r.id)) } })))
  }

  const newBtn = btn('新建链接', { icon: 'plus', cls: 'ap-primary', act: 'open-new', onclick: () => openNewLink(app, async () => { rows = await app.api.listLinks(); draw() }) })

  async function reload() {
    try { rows = await app.api.listLinks(); draw() } catch (e) { showError(e) }
  }

  draw(); drawBanner()
  return {
    el: h('div', { class: 'status is-default' }, banner, chips, h('div', { class: 'ap-prow ap-purge-row', id: 'ap-purge-row' }, purgeBtn),
      queuedNote, h('div', { class: 'ap-card ap-flush' }, table), empty,
      h('p', { class: 'ap-muted ap-xs' }, '已过期和已收回的链接在一览里保留 30 天；要清掉已结束、已清理或准备失败的链接，用「清除已结束的链接…」彻底删除（对话存档一并清除，不可恢复）。')),
    headerExtra: newBtn,
    onPending: drawBanner,
    onEvent: (e) => { if (e.type === 'link_updated' || e.type === 'message' || e.type === 'help_new' || e.type === 'help_answered' || e.type === 'help_cancelled') reload() },
    onResync: reload,
  }
}

