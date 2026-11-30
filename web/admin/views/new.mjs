import { ApiError } from '../api.mjs'
import { append, btn, h, icon, modal, projectLabel, replace, showError, toast } from './util.mjs'

const TTLS = [1, 7, 14, 30]
// 四项用量上限：键与服务端 link.limits 一致。留空不带该项，走配置（或场景）里的默认值；每日回合数的默认是不限，占位文字写「不填即不限」。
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
  const limitInputs = LIMITS.map(([key, label]) => ({ key, label, input: h('input', { class: 'ap-in', type: 'number', min: '1', step: '1', 'data-limit': key, placeholder: defaults[key] == null ? (key === 'daily_turns' ? '不填即不限' : '默认') : '默认 ' + defaults[key] }) }))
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

  const gitOf = {} // dir 参数键 → 所选目录是否 git 仓库（决定依赖它的分支参数出不出现）

  /**
   * 目录选择器（type=dir）：按钮显示当前选中，点开是可浏览的面板——面包屑（到根为止）、子目录列表、名称过滤。
   * git 仓库带「git 仓库」标记；git 声明为 required 时只有 git 仓库能选，否则任何目录都能选。
   */
  function dirPicker(p) {
    const needGit = p.git === 'required'
    const label = h('span', { class: 'ap-pick-name', 'data-pick-name': '' }, values[p.key] ? projectLabel(values[p.key]) : '选择目录…')
    const full = h('span', { class: 'ap-pick-full ap-mono ap-muted', 'data-pick-full': '' }, values[p.key] || '')
    const panel = h('div', { class: 'ap-dirpanel', 'data-panel': 'dirs', hidden: true })
    const crumbs = h('div', { class: 'ap-crumbs' })
    const here = h('div', { class: 'ap-dirhere' })
    const filter = h('input', { class: 'ap-in', 'data-dir-q': '', placeholder: '在当前目录里按名称过滤', oninput: () => load(cur.path, filter.value.trim()) })
    const rows = h('div', { class: 'ap-dirs', 'data-dirs': '' })
    const cur = { path: null, rootsCount: 0, rootsOnly: null }
    let seq = 0

    const choose = (path, isGit) => {
      values[p.key] = path
      gitOf[p.key] = isGit
      for (const q of selected.params) if (q.depends_on === p.key) delete values[q.key] // 换了目录，分支重选
      panel.hidden = true
      drawCard()
    }
    const pickBtn = (path, isGit) => {
      const ok = !needGit || isGit
      return btn('选这个目录', { cls: 'ap-pickdir', act: 'pick-dir', disabled: !ok, title: ok ? '' : '这里只能选 git 仓库', onclick: (ev) => { ev.stopPropagation(); choose(path, isGit) } })
    }
    const gitTag = (isGit) => (isGit ? h('span', { class: 'ap-gitbadge' }, 'git 仓库') : null)

    function draw(d) {
      cur.path = d.path
      if (d.path === null) { cur.rootsCount = d.entries.length; cur.rootsOnly = d.entries[0] ? d.entries[0].path : null }
      const trail = d.path === null ? [] : [...(cur.rootsCount > 1 ? [{ name: '全部根目录', path: '' }] : []), ...d.crumbs]
      replace(crumbs, trail.map((c, i) => [i ? h('span', { class: 'ap-muted' }, ' / ') : null,
        h('button', { class: 'ap-crumb', type: 'button', 'data-path': c.path, onclick: () => { filter.value = ''; load(c.path || null, '') } }, c.name)]))
      replace(here, d.path === null ? h('span', { class: 'ap-muted ap-xs' }, '选择一个根目录开始浏览')
        : [h('span', { class: 'ap-mono ap-xs', 'data-here': d.path }, d.path), gitTag(d.git), pickBtn(d.path, d.git)])
      replace(rows, d.entries.map((e) => h('div', { class: 'ap-dir' + (e.git ? ' is-git' : ''), 'data-path': e.path },
        h('button', { class: 'ap-dirname', type: 'button', 'data-act': 'enter-dir', onclick: () => { filter.value = ''; load(e.path, '') } }, icon('folder'), e.name),
        gitTag(e.git),
        pickBtn(e.path, e.git))),
      d.entries.length === 0 ? h('div', { class: 'ap-muted ap-xs ap-sempty' }, filter.value ? '没有匹配的子目录' : '这个目录下没有子目录') : null,
      d.truncated ? h('div', { class: 'ap-muted ap-xs', 'data-truncated': '' }, '子目录太多，只显示了前 ' + d.entries.length + ' 个；输入名称过滤可缩小范围') : null)
    }

    async function load(path, q, quiet = false) {
      const mine = ++seq
      try {
        const d = await app.api.scenarioDirs(selected.name, p.key, path, q)
        if (mine === seq) draw(d)
        return true
      } catch (e) { if (mine === seq && !quiet) showError(e); return false }
    }

    async function open() {
      if (!panel.hidden) { panel.hidden = true; return }
      panel.hidden = false
      filter.value = ''
      const v = values[p.key]
      // 已选过：从它的上一级打开，方便换同级目录；上一级出了根就退回根目录列表
      const parent = v ? v.replace(/\/[^/]+\/?$/, '') : ''
      if (!parent || !(await load(parent, '', true))) await load(null, '')
      // 只有一个根目录且还没选过：直接进去
      if (cur.path === null && cur.rootsCount === 1) await load(cur.rootsOnly, '')
    }

    append(panel, [crumbs, here, h('div', { class: 'ap-input-search' }, filter), rows])
    return [h('button', { class: 'ap-in ap-pickbtn', type: 'button', 'data-act': 'open-picker', 'data-param': p.key, title: values[p.key] || '', onclick: open }, icon('folder'), label, full), panel]
  }

  function paramField(p) {
    const dep = p.type === 'branch' && p.depends_on ? selected.params.find((x) => x.key === p.depends_on) : null
    if (dep && dep.type === 'dir' && !gitOf[dep.key]) { delete values[p.key]; return null } // 所选目录不是 git 仓库：没有分支可选
    const wrap = h('div', p.type === 'dir' ? { style: 'grid-column:1/-1' } : {}, h('label', { class: 'ap-lab' }, p.label + (p.required ? ' *' : '')))
    let input
    if (p.type === 'dir') {
      input = dirPicker(p)
    } else if (p.type === 'string') {
      input = h('input', { class: 'ap-in', 'data-param': p.key, value: values[p.key] || '', oninput: (ev) => { values[p.key] = ev.target.value } })
    } else {
      input = h('select', { class: 'ap-in', 'data-param': p.key, onchange: (ev) => { values[p.key] = ev.target.value } })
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
      h('div', { class: 'ap-two' }, selected.params.map(paramField).filter(Boolean))))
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
    h('label', { class: 'ap-lab' }, '用量上限（可选，留空用默认；每日回合数默认不限）'),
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
      if (v === '') continue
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

  const doneWhere = () => selected.params.filter((p) => values[p.key] && ['dir', 'project', 'branch'].includes(p.type)).map((p) => (p.type === 'branch' ? values[p.key] : projectLabel(values[p.key]))).join(' · ')

  function showDone(res) {
    const skipped = (res.link && res.link.removed_paths) || []
    const transfer = res.link && res.link.workspace && res.link.workspace.transfer
    const words = h('textarea', { class: 'ap-in ap-ta', id: 'new-words', readOnly: true }, res.words || '')
    words.value = res.words || ''
    replace(m.body,
      h('div', { class: 'ap-okline', id: 'new-done' }, icon('check-circle'), ' 链接已创建，工作区已准备好' + (doneWhere() ? '（' + doneWhere() + '）' : '')),
      skipped.length ? h('div', { class: 'ap-note', id: 'new-skipped' }, h('div', {}, '准备工作区时跳过了 ' + skipped.length + ' 项（敏感文件、.git、node_modules、符号链接、超大文件与你追加排除的目录）：'),
        h('div', { class: 'ap-mono ap-xs', style: 'white-space:pre-wrap;word-break:break-all' }, skipped.slice(0, 20).join('\n') + (skipped.length > 20 ? '\n……另有 ' + (skipped.length - 20) + ' 项' : ''))) : null,
      transfer && transfer.git_unignored ? h('div', { class: 'ap-note', id: 'new-transfer-hint' }, '往来文件会存到「' + transfer.root + '/.tmp/transfer/」下；该目录是 git 仓库，但 .gitignore 没有忽略 .tmp/，请自己加上，门户不会替你改。') : null,
      h('label', { class: 'ap-lab' }, '链接'), h('div', { class: 'ap-linkbox ap-mono', id: 'new-url' }, res.url),
      res.words ? [h('label', { class: 'ap-lab' }, '复制发给对方的话'), words,
        h('div', { class: 'ap-muted ap-xs' }, '这个链接是给对方的 AI 读的；对方自己用浏览器打开，只会看到一段提示和上面那句话。')]
        : h('div', { class: 'ap-muted ap-xs' }, '这是自测链接，只接受本机来访，没有要发给对方的话。'))
    replace(m.foot,
      res.words ? btn('复制这段话', { icon: 'copy', act: 'copy-words', onclick: async () => { try { await navigator.clipboard.writeText(res.words); toast('已复制') } catch { words.select?.(); toast('请手动复制') } } }) : null,
      btn('完成', { cls: 'ap-primary', act: 'close-new', onclick: m.close }))
  }
}
