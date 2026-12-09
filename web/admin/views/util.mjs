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

/** 对话状态（对方那一侧走到哪了）：与 engine/status.ts#deriveChatStatus 的取值一一对应。 */
export const CHAT = {
  preparing: { label: '准备中', cls: 'ap-b-wait' },
  prepare_failed: { label: '准备失败', cls: 'ap-b-help' },
  wait: { label: '等待对方打开', cls: 'ap-b-wait' },
  talk: { label: '对话中', cls: 'ap-b-talk' },
  done: { label: '已完成', cls: 'ap-b-done' },
  expired: { label: '已过期', cls: 'ap-b-exp' },
  revoked: { label: '已收回', cls: 'ap-b-rev' },
}

/** 代理状态（代理此刻在做什么）：与 engine/status.ts#deriveAgentStatus 的取值一一对应。 */
export const AGENT = {
  failed: { label: '没起来', cls: 'ap-b-bad' },
  paused: { label: '已暂停', cls: 'ap-b-help' },
  help: { label: '等管理员回答', cls: 'ap-b-help' },
  manual: { label: '已接管', cls: 'ap-b-help' },
  takeover_pending: { label: '待接管', cls: 'ap-b-wait' },
  retry: { label: '重试中', cls: 'ap-b-help' },
  queued: { label: '排队中', cls: 'ap-b-wait' },
  starting: { label: '启动中', cls: 'ap-b-talk' },
  working: { label: '干活中', cls: 'ap-b-work' },
  idle: { label: '空闲', cls: 'ap-b-idle' },
  not_started: { label: '未启动', cls: 'ap-b-wait' },
  stopped: { label: '已停止', cls: 'ap-b-exp' },
}

const hms = (iso) => { const d = new Date(iso); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) }

/** 失败说明：取不到时写「原因未记录」。 */
export const failureText = (info) => (info && info.error ? info.error.text : '原因未记录')

/** 重试简写：「第 2/3 次 · 14:35:20」；门户重启后下次时间不可知时为「即将重试」。 */
export function retryShort(info) {
  const r = info && info.retry
  if (!r) return ''
  return '第 ' + r.attempt + '/' + r.total + ' 次 · ' + (r.next_at ? hms(r.next_at) : '即将重试')
}

export function chatBadge(status) {
  const s = CHAT[status] || { label: status, cls: '' }
  return h('span', { class: 'ap-badge ' + s.cls, 'data-chat': status }, s.label)
}

/** 代理状态徽章；重试中与没起来悬停显示最近一次失败原因。 */
export function agentBadge(status, info) {
  const s = AGENT[status] || { label: status, cls: '' }
  const title = status === 'failed' || status === 'retry' ? failureText(info) : undefined
  return h('span', { class: 'ap-badge ' + s.cls, 'data-agent': status, ...(title ? { title } : {}) }, s.label)
}

const USAGE_LABEL = { daily_turns: '当日回合数', disk: '磁盘', file_size: '单文件大小', exchange_total: '往来总量' }

/** 详情「代理状态」下的一行附带说明（PRD 代理状态表的附带说明列）。返回文本或节点数组。 */
export function agentNote(status, info, { now = Date.now(), onInbox } = {}) {
  const i = info || {}
  switch (status) {
    case 'failed': return [(i.error ? fmtTime(i.error.at) + ' 起' : '') + '不再自动重试，需要你点「重试起会话」', h('br', {}), '原因：' + failureText(i)]
    case 'paused': return (USAGE_LABEL[i.paused_reason] || i.paused_reason || '用量') + '达到上限'
    case 'help': return [(i.pending_asks || 1) + ' 条求助等你回答 · ', h('button', { class: 'ap-lnk', type: 'button', 'data-act': 'go-inbox', onclick: onInbox }, '去求助收件箱')]
    case 'manual': return (i.takeover_since ? fmtTime(i.takeover_since) + ' 起' : '') + '由你接管，代理暂停自动回复'
    case 'takeover_pending': return i.takeover_interrupted ? '代理这一轮中断了，接管还没生效；取消接管后代理会重新处理' : '代理这一轮还在干活，交付后生效'
    case 'retry': return [i.retry ? ['第 ' + i.retry.attempt + '/' + i.retry.total + ' 次自动重试 · ', h('b', {}, i.retry.next_at ? hms(i.retry.next_at) : '即将重试')] : '即将重试', h('br', {}), '最近一次失败：' + failureText(i)]
    case 'queued': return '同时干活的代理已满，等名额'
    case 'starting': return '正在把消息交给代理'
    case 'working': return i.turn_sent_at ? '本轮 ' + fmtTime(i.turn_sent_at).slice(6) + ' 发出，已进行 ' + fmtDuration(Math.max(0, now - Date.parse(i.turn_sent_at))) : '代理在跑这一轮'
    case 'idle': return (i.last_turn_at ? '上一轮 ' + fmtTime(i.last_turn_at) + ' 结束 · ' : '') + '等对方或管理员的新消息'
    case 'not_started': return '对方说第一句话或你插话时起会话'
    case 'stopped': return '链接已结束，代理会话已停'
    default: return ''
  }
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
