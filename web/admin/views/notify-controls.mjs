import { btn, h } from './util.mjs'

/** 标题栏右侧：浏览器通知开关、「发一条测试通知」、提示音开关、「试听」；授权提示挂在控件下方。 */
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
      btn('发一条测试通知', { cls: 'ap-sm', act: 'test-notify', onclick: () => app.runNotifyTest() }),
      sw('sw-sound', '提示音', n.soundOn, (on) => n.setSound(on)),
      btn('试听', { cls: 'ap-sm', act: 'preview-sound', onclick: () => n.preview() })),
    hint)
}
