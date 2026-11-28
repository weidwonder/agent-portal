import { ApiError } from '../api.mjs'
import { btn, h, icon } from './util.mjs'

/** 登录页：居中卡片里一个口令框；失败延迟与锁定由服务端给出，页面只显示结果。 */
export function renderLogin(app) {
  const pw = h('input', { class: 'ap-in', type: 'password', id: 'login-pw', placeholder: '管理口令', autocomplete: 'current-password' })
  const msg = h('div', { class: 'ap-formmsg is-bad', id: 'login-msg', role: 'alert', hidden: true })
  const go = btn('登录', { cls: 'ap-primary ap-block', act: 'login' })
  go.setAttribute('type', 'submit')
  const form = h('form', { class: 'ap-card ap-login', onsubmit: async (ev) => {
    ev.preventDefault()
    go.disabled = true
    msg.hidden = true
    go.textContent = '验证中…'
    try {
      await app.api.login(pw.value)
      await app.afterLogin()
    } catch (e) {
      msg.hidden = false
      if (e instanceof ApiError && e.status === 429) msg.textContent = '尝试次数太多，登录已暂时锁定，请过一会儿再试。'
      else if (e instanceof ApiError && e.status === 401) msg.textContent = '口令不对。'
      else msg.textContent = e.message
    } finally {
      go.disabled = false
      go.textContent = '登录'
    }
  } },
  h('div', { class: 'ap-login-head' }, icon('lock'), h('span', { class: 'ap-login-title' }, '登录管理台')),
  h('label', { class: 'ap-lab', for: 'login-pw' }, '管理口令'), pw, msg, go)
  return { el: h('div', { class: 'status is-default ap-loginpage' }, form) }
}
