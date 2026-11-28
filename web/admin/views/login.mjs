import { ApiError } from '../api.mjs'
import { btn, h } from './util.mjs'

/** 登录页：口令登录；失败延迟与锁定由服务端给出，页面只显示结果。 */
export function renderLogin(app) {
  const pw = h('input', { class: 'ap-in', type: 'password', id: 'login-pw', placeholder: '管理口令', autocomplete: 'current-password' })
  const msg = h('div', { class: 'ap-nhint ap-bad', id: 'login-msg', hidden: true, style: 'position:static;width:auto;border:0;box-shadow:none;padding:0' })
  const go = btn('登录', { cls: 'ap-primary', act: 'login' })
  go.type = 'submit'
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
  h('div', { class: 'ap-ct' }, '登录管理台'),
  h('label', { class: 'ap-lab' }, '管理口令'), pw, msg,
  h('div', { class: 'ap-nextrow' }, go))
  return { el: h('div', { class: 'status is-default' }, form) }
}
