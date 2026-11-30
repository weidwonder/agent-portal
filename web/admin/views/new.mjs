import { ApiError } from '../api.mjs'
import { append, btn, h, icon, modal, replace, showError, toast } from './util.mjs'

const TTLS = [1, 7, 14, 30]
// 四项用量上限：键与服务端 link.limits 一致。每日回合数留空即不限（提交 null）；其余三项留空走配置里的默认值（占位文字显示默认值）。
const LIMITS = [['daily_turns', '每日回合数'], ['disk_mb', '磁盘占用（MB）'], ['file_mb', '单个文件（MB）'], ['exchange_mb', '文件往来总量（MB）']]

/**
 * 新建链接：可搜索的场景列表 → 场景卡片与参数表单 → 「给谁」、有效期、排除目录、运行方式、（配置打开时）自测。
 * 创建成功后给出链接与可复制的话。
 */
export async function openNewLink(app, onCreated) {
  let scenarios
  try { scenarios = await app.api.scenarios() } catch (e) { showError(e); return }
  const m = modal({ title: '新建链接' })
  let selected = scenarios[0] || null
  const values = {} // 参数值
  const optionCache = {} // 参数 → 选项

  const search = h('input', { class: 'ap-in', id: 'scen-q', placeholder: '搜索场景名或说明', oninput: drawList })
  const list = h('div', { class: 'ap-srows', id: 'ap-srows' })
  const card = h('div', { class: 'ap-pcards' })
  const errBox = h('div', { class: 'ap-nhint ap-bad', id: 'new-errors', hidden: true, style: 'position:static;width:auto;border:0;box-shadow:none;padding:0;white-space:pre-line' })

  const who = h('input', { class: 'ap-in', id: 'new-who', maxlength: '40', placeholder: '例如：产品经理甲' })
  const ttl = h('select', { class: 'ap-in', id: 'new-ttl' }, TTLS.map((d) => h('option', { value: String(d), selected: d === 14 }, d + ' 天')))
  const excl = h('textarea', { class: 'ap-in ap-ta-form', rows: '3', id: 'new-excl', placeholder: '每行一个目录，对方的工作区里不会有它们' })
  const defaults = (app.me && app.me.link_limits) || {}
  const limitInputs = LIMITS.map(([key, label]) => ({ key, label, input: h('input', { class: 'ap-in', type: 'number', min: '1', step: '1', 'data-limit': key, placeholder: key === 'daily_turns' ? '不填即不限' : defaults[key] === undefined ? '默认' : '默认 ' + defaults[key] }) }))
  let runner = 'dwc'
  const claudeOk = !!(app.me && app.me.claude_enabled)
  const radios = h('div', { class: 'ap-radios' },
    radioEl('dwc', claudeOk ? '通过 dwc 运行' : '通过 dwc 运行（本机目前只能这样）', true),
    radioEl('claude', '直接运行 claude', claudeOk, claudeOk ? '' : '　本机不可用'))
  const selfTest = h('input', { type: 'checkbox', id: 'new-selftest' })
  const selfTestRow = app.me && app.me.allow_unconfined
    ? h('label', { class: 'ap-radio' }, selfTest, '本机自测（不加限定，只接受本机来访；整个管理台顶部会出现红条）')
    : null

  function radioEl(value, label, enabled, extra) {
    const dot = h('label', { class: 'ap-radio' + (value === runner ? ' is-on' : '') + (enabled ? '' : ' is-off'), 'data-runner': value,
      onclick: () => { if (!enabled) return; runner = value; for (const r of radios.children) r.classList.toggle('is-on', r.getAttribute('data-runner') === runner) } },
    h('span', { class: 'ap-dot' }), label, extra ? h('span', { class: 'ap-muted' }, extra) : null)
    return dot
  }

  function drawList() {
    const q = search.value.trim().toLowerCase()
    const shown = scenarios.filter((s) => !q || (s.title + s.summary + s.name).toLowerCase().includes(q))
    replace(list, shown.map((s) => h('button', { class: 'ap-srow' + (selected && s.name === selected.name ? ' is-on' : ''), 'data-scen': s.name, type: 'button',
      onclick: () => { selected = s; for (const k of Object.keys(values)) delete values[k]; drawList(); drawCard() } },
    h('b', {}, s.title), h('span', {}, s.summary))))
    if (shown.length === 0) append(list, [h('div', { class: 'ap-muted ap-xs ap-sempty' }, '没有匹配的场景')])
  }

  async function loadOptions(p) {
    const ctx = {}
    if (p.depends_on) ctx[p.depends_on] = values[p.depends_on] || ''
    if (p.depends_on && !ctx[p.depends_on]) return []
    return app.api.scenarioOptions(selected.name, p.key, ctx)
  }

  function paramField(p) {
    const wrap = h('div', {}, h('label', { class: 'ap-lab' }, p.label + (p.required ? ' *' : '')))
    let input
    if (p.type === 'string') {
      input = h('input', { class: 'ap-in', 'data-param': p.key, value: values[p.key] || '', oninput: (ev) => { values[p.key] = ev.target.value } })
    } else {
      input = h('select', { class: 'ap-in', 'data-param': p.key, onchange: (ev) => { values[p.key] = ev.target.value; if (p.type === 'project') drawCard() } })
      const fill = (opts) => {
        replace(input, h('option', { value: '' }, '请选择'), opts.map((o) => h('option', { value: o, selected: values[p.key] === o }, o)))
        input.value = values[p.key] || ''
      }
      if (p.type === 'select') fill(p.options || [])
      else {
        fill([])
        loadOptions(p).then((o) => { optionCache[p.key] = o; fill(o) }).catch(showError)
      }
    }
    append(wrap, [input, p.help ? h('div', { class: 'ap-muted ap-xs' }, p.help) : null])
    return wrap
  }

  function drawCard() {
    if (!selected) { replace(card, h('div', { class: 'ap-muted' }, '没有可用的场景')); return }
    const c = selected.card
    replace(card, h('div', { class: 'ap-scard is-on', 'data-card': selected.name },
      h('div', { class: 'ap-ct' }, selected.title),
      h('div', { class: 'ap-note' }, c.description),
      c.artifacts.length ? h('div', {}, h('div', { class: 'ap-lab' }, '会产出'), h('ul', { class: 'ap-ul' }, c.artifacts.map((a) => h('li', {}, a)))) : null,
      c.notes.length ? h('div', {}, h('div', { class: 'ap-lab' }, '注意'), h('ul', { class: 'ap-ul' }, c.notes.map((a) => h('li', {}, a)))) : null,
      selected.params.length ? h('div', { class: 'ap-lab' }, '需要填写的参数') : null,
      h('div', { class: 'ap-two' }, selected.params.map(paramField))))
  }

  // 表单区就是弹层的 .ap-dbody（本身是纵向 flex、间距 8px），不再套一层。
  m.body.setAttribute('id', 'ap-newform')
  append(m.body, [
    h('label', { class: 'ap-lab' }, '场景'),
    h('div', { class: 'ap-picker' }, h('div', { class: 'ap-plist' }, h('div', { class: 'ap-input-search' }, search), list), card),
    h('div', { class: 'ap-two' },
      h('div', {}, h('label', { class: 'ap-lab' }, '给谁（备注名）*'), who),
      h('div', {}, h('label', { class: 'ap-lab' }, '有效期'), ttl)),
    h('label', { class: 'ap-lab' }, '追加排除目录（可选）'), excl,
    h('label', { class: 'ap-lab' }, '用量上限（可选；每日回合数不填即不限，其余留空用默认）'),
    h('div', { class: 'ap-two' }, limitInputs.map((x) => h('div', {}, h('label', { class: 'ap-lab ap-xs' }, x.label), x.input))),
    h('label', { class: 'ap-lab' }, '运行方式'), radios, selfTestRow, errBox])
  drawList(); drawCard()

  const create = btn('创建链接', { cls: 'ap-primary', act: 'create-link', onclick: submit })
  let submitting = false
  /** 同一个弹层里的所有提交共用一个编号：失败重试、网络抖动后重发都不会在服务端建出第二条。 */
  const requestId = globalThis.crypto?.randomUUID?.() ?? 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
  const setBusy = (on) => {
    submitting = on
    create.disabled = on
    replace(create, on ? [icon('loader'), '创建中…'] : '创建链接')
  }
  append(m.foot, [btn('取消', { onclick: m.close }), create])

  function errors(list) {
    errBox.hidden = false
    errBox.textContent = list.join('\n')
  }

  async function submit() {
    if (submitting) return
    errBox.hidden = true
    const label = who.value.trim()
    if (!selected) return errors(['请先选一个场景'])
    if (!label) return errors(['请填写「给谁」'])
    const req = {
      scenario: selected.name, params: { ...values }, label, ttl_days: Number(ttl.value), runner, request_id: requestId,
      exclude_paths: excl.value.split('\n').map((s) => s.trim()).filter(Boolean),
    }
    const limits = {}
    for (const x of limitInputs) {
      const v = x.input.value.trim()
      if (v === '') { if (x.key === 'daily_turns') limits.daily_turns = null; continue }
      if (!/^[1-9]\d*$/.test(v)) return errors([x.label + '必须是正整数'])
      limits[x.key] = Number(v)
    }
    if (Object.keys(limits).length) req.limits = limits
    if (selfTest.checked) req.self_test = true
    setBusy(true)
    try {
      const res = await app.api.createLink(req)
      onCreated?.()
      showDone(res)
    } catch (e) {
      if (e instanceof ApiError && Array.isArray(e.body && e.body.errors)) errors(e.body.errors)
      else if (e instanceof ApiError && e.status === 409) errors([e.message].concat(Array.isArray(e.body && e.body.steps) ? e.body.steps : []))
      else errors([e.message])
    } finally { setBusy(false) }
  }

  const doneWhere = () => [values.project, values.branch].filter(Boolean).join(' · ')

  function showDone(res) {
    const words = h('textarea', { class: 'ap-in ap-ta', id: 'new-words', readOnly: true }, res.words || '')
    words.value = res.words || ''
    replace(m.body,
      h('div', { class: 'ap-okline', id: 'new-done' }, icon('check-circle'), ' 链接已创建，工作区已准备好' + (doneWhere() ? '（' + doneWhere() + '）' : '')),
      h('label', { class: 'ap-lab' }, '链接'), h('div', { class: 'ap-linkbox ap-mono', id: 'new-url' }, res.url),
      res.words ? [h('label', { class: 'ap-lab' }, '复制发给对方的话'), words,
        h('div', { class: 'ap-muted ap-xs' }, '这个链接是给对方的 AI 读的；对方自己用浏览器打开，只会看到一段提示和上面那句话。')]
        : h('div', { class: 'ap-muted ap-xs' }, '这是自测链接，只接受本机来访，没有要发给对方的话。'))
    replace(m.foot,
      res.words ? btn('复制这段话', { icon: 'copy', act: 'copy-words', onclick: async () => { try { await navigator.clipboard.writeText(res.words); toast('已复制') } catch { words.select?.(); toast('请手动复制') } } }) : null,
      btn('完成', { cls: 'ap-primary', act: 'close-new', onclick: m.close }))
  }
}
