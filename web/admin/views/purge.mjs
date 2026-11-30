import { append, btn, confirmDialog, h, modal, replace, showError, toast } from './util.mjs'

// 彻底删除：只对已收回、已过期、准备失败的链接开放；删除不可恢复，确认层逐项写明删什么、不删什么。
const STATUS_NAME = { revoked: '已收回', expired: '已过期', prepare_failed: '准备失败' }
const STATUSES = Object.keys(STATUS_NAME)
const GONE = '对话记录与往来文件、工作区（含克隆或复制的副本、收件目录、预览）、求助与事件记录、用量等这条链接的全部数据，并释放预览端口；对方手里的链接永久失效。'
const KEPT = '不会删除：原项目目录与已合回的内容、场景数据目录、全局事件日志（只追加一行删除记录）。'

/** 单条彻底删除：确认后调接口。返回是否已删除。 */
export async function purgeLinkFlow(app, link) {
  const ok = await confirmDialog({
    title: '彻底删除链接',
    text: '将彻底删除「' + link.label + '」（' + (STATUS_NAME[link.status] || link.status) + '）。',
    confirmText: '彻底删除', danger: true,
    extra: [h('div', { class: 'ap-muted ap-xs', id: 'purge-gone' }, '会删除：' + GONE), h('div', { class: 'ap-muted ap-xs', id: 'purge-kept' }, KEPT),
      h('div', { class: 'ap-warn', id: 'purge-warn' }, '删除后无法恢复。')],
  })
  if (!ok) return false
  try { await app.api.purge(link.id); toast('已彻底删除'); return true } catch (e) { showError(e); return false }
}

/** 批量清除已结束的链接：勾选状态、列出将删除的名单，确认后按名单调批量接口。onDone 在有链接被删后调用。 */
export async function openPurgeEnded(app, onDone) {
  const m = modal({ title: '清除已结束的链接' })
  replace(m.body, '读取名单…')
  let rows
  try { rows = (await app.api.listLinks('all')).filter((r) => STATUSES.includes(r.status)) } catch (e) { m.close(); return showError(e) }
  const on = new Set(STATUSES.filter((s) => rows.some((r) => r.status === s)))
  const boxes = h('div', { class: 'ap-acts', id: 'purge-statuses' })
  const names = h('ul', { class: 'ap-purge-list', id: 'purge-list' })
  const go = btn('', { cls: 'ap-danger', act: 'confirm-purge-ended' })

  const chosen = () => rows.filter((r) => on.has(r.status))
  function draw() {
    replace(boxes, STATUSES.map((s) => {
      const n = rows.filter((r) => r.status === s).length
      const cb = h('input', { type: 'checkbox', 'data-status': s, checked: on.has(s), disabled: n === 0, onclick: () => { if (cb.checked) on.add(s); else on.delete(s); draw() } })
      return h('label', { class: 'ap-fname' }, cb, ' ' + STATUS_NAME[s] + '（' + n + '）')
    }))
    const list = chosen()
    replace(names, list.map((r) => h('li', { 'data-link': r.id }, r.label + ' · ' + STATUS_NAME[r.status])))
    go.textContent = list.length ? '彻底删除 ' + list.length + ' 条' : '没有可删除的链接'
    go.disabled = list.length === 0
  }
  draw()
  replace(m.body,
    h('div', { class: 'ap-muted ap-xs' }, '勾选要清除的状态，下面是将被删除的链接名单。'),
    boxes, names,
    h('div', { class: 'ap-muted ap-xs', id: 'purge-gone' }, '每条会删除：' + GONE), h('div', { class: 'ap-muted ap-xs', id: 'purge-kept' }, KEPT),
    h('div', { class: 'ap-warn', id: 'purge-warn' }, '删除后无法恢复。'))
  go.addEventListener('click', async () => {
    const list = chosen()
    if (list.length === 0) return
    go.disabled = true
    try {
      const r = await app.api.purgeEnded([...on], list.map((x) => x.id))
      toast('已彻底删除 ' + r.deleted.length + ' 条' + (r.failed.length ? '，' + r.failed.length + ' 条失败' : ''))
      if (r.deleted.length) onDone?.()
      if (r.failed.length === 0) { m.close(); return }
      replace(m.body, h('div', { class: 'ap-warn', id: 'purge-failed-head' }, '以下链接没有删除：'),
        h('ul', { id: 'purge-failed' }, r.failed.map((x) => h('li', { 'data-link': x.id }, x.label + '：' + x.reason))))
      replace(m.foot, btn('关闭', { cls: 'ap-primary', onclick: m.close }))
    } catch (e) { go.disabled = false; showError(e) }
  })
  append(m.foot, [btn('取消', { onclick: m.close }), go])
}
