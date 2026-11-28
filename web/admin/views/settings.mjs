import { ApiError } from '../api.mjs'
import { btn, h, showError, toast } from './util.mjs'

const MIN_PASSWORD = 8 // 与服务端 MIN_PASSWORD_LENGTH 一致；服务端是最终判据

/** 设置：管理员姓名（填进求助等待语）、管理口令。 */
export async function renderSettings(app) {
  const s = await app.api.settings()
  const name = h('input', { class: 'ap-in', id: 'set-name', value: s.admin_name || '', maxlength: '20' })
  const save = btn('保存', { cls: 'ap-primary', act: 'save-settings', onclick: async () => {
    try {
      await app.api.updateSettings({ admin_name: name.value.trim() })
      toast('已保存')
    } catch (e) { showError(e) }
  } })
  return { el: h('div', { class: 'status is-default' },
    h('div', { class: 'ap-card' },
      h('div', { class: 'ap-ct' }, '设置'),
      h('label', { class: 'ap-lab' }, '管理员姓名'), name,
      h('div', { class: 'ap-muted ap-xs' }, '对方在等待时看到的话是「稍等，因为…，我在请〈这个姓名〉确认…」。'),
      h('div', { class: 'ap-nextrow' }, save)),
    passwordCard(app)) }
}

/** 管理口令一节：当前口令 + 两遍新口令；提示留在本节内，口令明文只在输入框和这次请求里出现。 */
function passwordCard(app) {
  const field = (id, autocomplete) => h('input', { class: 'ap-in', type: 'password', id, autocomplete })
  const cur = field('set-pw-cur', 'current-password')
  const next = field('set-pw-new', 'new-password')
  const again = field('set-pw-new2', 'new-password')
  const msg = h('div', { class: 'ap-formmsg', id: 'set-pw-msg', role: 'status', hidden: true })
  const say = (text, bad) => {
    msg.hidden = !text
    msg.textContent = text
    msg.classList.toggle('is-bad', !!bad)
    msg.classList.toggle('is-ok', !bad)
  }
  const go = btn('修改口令', { cls: 'ap-primary', act: 'change-password' })
  go.setAttribute('type', 'submit')
  const form = h('form', { class: 'ap-card', id: 'set-pw-form', onsubmit: async (ev) => {
    ev.preventDefault()
    if (go.disabled) return // 提交中，回车或连点都不再发第二次
    if (!cur.value) return say('请填写当前口令。', true)
    if (next.value.length < MIN_PASSWORD) return say('新口令至少 ' + MIN_PASSWORD + ' 个字符。', true)
    if (next.value === cur.value) return say('新口令不能和当前口令相同。', true)
    if (next.value !== again.value) return say('两次输入的新口令不一致。', true)
    go.disabled = true
    go.textContent = '修改中…'
    say('')
    try {
      await app.api.changePassword(cur.value, next.value)
      cur.value = ''; next.value = ''; again.value = ''
      say('口令已修改。其他浏览器里登录的管理台需要用新口令重新登录，当前页面不受影响。', false)
    } catch (e) {
      if (e instanceof ApiError && e.status === 401 && e.body && e.body.error === 'bad_password') say('当前口令不对。', true)
      else if (e instanceof ApiError && e.status === 429) say('尝试次数太多，已暂时锁定，请过一会儿再试。', true)
      else if (e instanceof ApiError && e.status === 401) say('登录已失效，请重新登录。', true)
      else say(e.message, true)
    } finally {
      go.disabled = false
      go.textContent = '修改口令'
    }
  } },
  h('div', { class: 'ap-ct' }, '管理口令'),
  h('label', { class: 'ap-lab', for: 'set-pw-cur' }, '当前口令'), cur,
  h('label', { class: 'ap-lab', for: 'set-pw-new' }, '新口令'), next,
  h('label', { class: 'ap-lab', for: 'set-pw-new2' }, '再输一次新口令'), again,
  h('div', { class: 'ap-muted ap-xs' }, '口令至少 ' + MIN_PASSWORD + ' 个字符。修改后，除当前页面外的其他登录会话都会失效。'),
  msg,
  h('div', { class: 'ap-nextrow' }, go))
  return form
}
