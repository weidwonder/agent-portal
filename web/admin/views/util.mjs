// 视图公用件：建节点、时间格式、状态徽章、确认层、提示条。
// 所有来自对方或代理的文字一律经 textContent / 文本节点进页面，不拼 HTML。

const SVG_NS = 'http://www.w3.org/2000/svg'

/** h('div', { class: 'x', onclick: fn, hidden: true, 'data-k': 'v' }, 子节点或字符串...) */
export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v)
    else if (k === 'class') el.className = v
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'readOnly') el[k] = v
    else el.setAttribute(k, v === true ? '' : String(v))
  }
  append(el, kids)
  return el
}

export function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue
    el.append(k instanceof Node ? k : document.createTextNode(String(k)))
  }
  return el
}

export function replace(el, ...kids) { el.replaceChildren(); return append(el, kids) }

export function icon(name, cls = 'icon') {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', cls)
  const use = document.createElementNS(SVG_NS, 'use')
  use.setAttribute('href', '#i-' + name)
  svg.append(use)
  return svg
}

/** 锁图标：与原型同一套两个 SVG（空心 lk-off、实心 lk-on），由 .ap-lock / .is-locked 切换显示。 */
export function lockIcons() {
  const svg = (cls, bodyCls, d) => {
    const s = document.createElementNS(SVG_NS, 'svg')
    s.setAttribute('class', 'ap-lk ' + cls)
    s.setAttribute('viewBox', '0 0 24 24')
    const rect = document.createElementNS(SVG_NS, 'rect')
    for (const [k, v] of Object.entries({ x: '5', y: '11', width: '14', height: '9', rx: '2', class: bodyCls })) rect.setAttribute(k, v)
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    path.setAttribute('class', 'lk-o')
    s.append(rect, path)
    return s
  }
  return [svg('ap-lk-off', 'lk-o', 'M8 11V8a4 4 0 0 1 7.5-1.5'), svg('ap-lk-on', 'lk-s', 'M8 11V8a4 4 0 0 1 8 0v3')]
}

export function btn(label, { icon: ic, cls = '', onclick, title, disabled, act } = {}) {
  return h('button', { class: 'ap-btn ' + cls, onclick, title, disabled, 'data-act': act, type: 'button' }, ic ? icon(ic) : null, label)
}

/** 项目参数值的显示名：绝对路径取目录名（完整路径放悬停），配置键原样。 */
export const projectLabel = (v) => (typeof v === 'string' && v.startsWith('/') ? v.replace(/\/+$/, '').split('/').pop() || v : v)

const pad = (n) => String(n).padStart(2, '0')
export function fmtTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
}

/** 今天 / 昨天 / 更早的 MM-DD HH:MM（原型里文件、产物与历史的时间写法）。 */
export function fmtDayTime(iso, now = Date.now()) {
  if (!iso) return ''
  const d = new Date(iso)
  const n = new Date(now)
  const day = (x) => x.getFullYear() * 10000 + (x.getMonth() + 1) * 100 + x.getDate()
  const yesterday = new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1)
  const hm = pad(d.getHours()) + ':' + pad(d.getMinutes())
  if (day(d) === day(n)) return '今天 ' + hm
  if (day(d) === day(yesterday)) return '昨天 ' + hm
  return fmtTime(iso)
}

export function relTime(iso, now = Date.now()) {
  if (!iso) return '—'
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000))
  if (s < 60) return '刚刚'
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前'
  if (s < 86400) return Math.floor(s / 3600) + ' 小时前'
  return fmtTime(iso)
}

export function fmtDuration(ms) {
  const m = Math.round(ms / 60000)
  if (m < 60) return m + ' 分钟'
  return Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分钟'
}

export function fmtBytes(n) {
  if (n < 1024) return n + ' B'
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'
  return (n / 1048576).toFixed(1) + ' MB'
}

/** 状态徽章：与推导规则的 DisplayStatus 一一对应（设计 §7.1）。 */
export const STATUS = {
  preparing: { label: '准备中', cls: 'ap-b-wait' },
  prepare_failed: { label: '准备失败', cls: 'ap-b-help' },
  help: { label: '等管理员回答', cls: 'ap-b-help' },
  work: { label: '代理在干活', cls: 'ap-b-work' },
  talk: { label: '对话中', cls: 'ap-b-talk' },
  wait: { label: '等待对方打开', cls: 'ap-b-wait' },
  done: { label: '已完成', cls: 'ap-b-done' },
  expired: { label: '已过期', cls: 'ap-b-exp' },
  revoked: { label: '已收回', cls: 'ap-b-rev' },
}

export function badge(status, paused) {
  if (paused) return h('span', { class: 'ap-badge ap-b-help' }, '已暂停')
  const s = STATUS[status] || { label: status, cls: '' }
  return h('span', { class: 'ap-badge ' + s.cls }, s.label)
}

/** 接管状态标：manual 显示「已接管」，等回合交付的显示「待接管」；auto 不显示。 */
export function modeTag(mode) {
  if (mode === 'manual') return h('span', { class: 'ap-badge ap-b-help ap-mtag', 'data-tag': 'mode' }, '已接管')
  if (mode === 'takeover_pending') return h('span', { class: 'ap-badge ap-b-wait ap-mtag', 'data-tag': 'mode' }, '待接管')
  return null
}

/** 并发上限下排队等名额。 */
export function queueTag(queued) {
  return queued ? h('span', { class: 'ap-badge ap-b-wait ap-mtag', 'data-tag': 'queued' }, '排队中') : null
}

let toastTimer = null
export function toast(text) {
  document.querySelector('.ap-toast')?.remove()
  const el = h('div', { class: 'ap-toast', role: 'status' }, text)
  document.body.append(el)
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => el.remove(), 2600)
}

/** 通用弹层。返回 { el, close, body, foot }。 */
export function modal({ title, narrow = false, onclose }) {
  const body = h('div', { class: 'ap-dbody' })
  const foot = h('div', { class: 'ap-dfoot' })
  const close = () => { el.remove(); onclose?.() }
  const el = h('div', { class: 'ap-modal', role: 'dialog', 'aria-label': title },
    h('div', { class: 'ap-dialog' + (narrow ? ' ap-narrow' : '') },
      h('div', { class: 'ap-dhead' }, h('b', {}, title), h('button', { class: 'ap-x', 'aria-label': '关闭', type: 'button', onclick: close }, icon('x'))),
      body, foot))
  document.body.append(el)
  return { el, close, body, foot }
}

/** 确认层：返回 Promise<boolean>。extra 为放进正文的节点。 */
export function confirmDialog({ title, text, confirmText = '确定', danger = false, extra }) {
  return new Promise((resolve) => {
    const m = modal({ title, narrow: true, onclose: () => resolve(false) })
    append(m.body, [h('div', {}, text), extra])
    append(m.foot, [
      btn('取消', { onclick: () => { m.close() } }),
      btn(confirmText, { cls: danger ? 'ap-danger' : 'ap-primary', act: 'confirm', onclick: () => { m.el.remove(); resolve(true) } }),
    ])
  })
}

/** 复制文字到剪贴板并提示；剪贴板不可用时弹出可选中的文本框让管理员手动复制。 */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    toast('已复制')
  } catch {
    const box = h('textarea', { class: 'ap-in ap-ta-form', id: 'ap-copy-box', readOnly: true })
    box.value = text
    const m = modal({ title: '复制链接', narrow: true })
    append(m.body, [h('div', { class: 'ap-muted ap-xs' }, '浏览器不允许自动复制，请选中下面的文字手动复制。'), box])
    append(m.foot, [btn('完成', { cls: 'ap-primary', act: 'close-copy', onclick: m.close })])
    box.focus?.(); box.select?.()
  }
}

/** 链接已结束（过期或收回）时地址已失效，不再给复制入口。 */
const linkEnded = (status) => status === 'expired' || status === 'revoked'

/** 复制链接地址的按钮；已结束的链接不出现。 */
export function copyLinkBtn(url, status, { label = '' } = {}) {
  if (linkEnded(status)) return null
  const b = btn(label, { icon: 'copy', cls: 'ap-sm', act: 'copy-link', title: '复制链接', onclick: (ev) => { ev.stopPropagation(); return copyText(url) } })
  b.setAttribute('aria-label', '复制链接')
  return b
}

/** 把接口错误显示成提示条；会话过期（401）由 api 层统一处理，这里不重复提示。 */
export function showError(e) {
  if (e && e.status === 401) return
  toast(e && e.message ? e.message : String(e))
}
