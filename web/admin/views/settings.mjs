import { btn, h, showError, toast } from './util.mjs'

/** 设置：管理员姓名（填进求助等待语）。 */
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
      h('div', { class: 'ap-nextrow' }, save))) }
}
