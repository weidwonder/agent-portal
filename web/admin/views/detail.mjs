import { renderMarkdown } from '../../shared/markdown.mjs'
import { ApiError } from '../api.mjs'
import { purgeLinkFlow } from './purge.mjs'
import { agentBadge, agentNote, append, btn, chatBadge, confirmDialog, copyLinkBtn, failureText, fmtBytes, fmtDayTime, fmtDuration, fmtTime, h, icon, lockIcons, modal, replace, showError, toast } from './util.mjs'

// 本机默认软件只打开这些类型；其余走下载。服务端另有白名单兜底（eng-spec §3.3）。
const IMAGE = /\.(png|jpe?g|gif|webp)$/i
const OPENABLE = /\.(png|jpe?g|gif|webp|pdf|txt|md)$/i

const ROLE = { client: ['ap-m-user'], agent: ['ap-m-agent', '代理'], admin: ['ap-m-admin', '管理员插话'], system: ['ap-m-sys', '系统'] }
const DAY = 86_400_000
const USAGE = { daily_turns: '当日回合数', disk: '磁盘', file_size: '单文件大小', exchange_total: '往来总量' }

/** 链接详情：对话（对方靠左，代理与管理员靠右）、代理与会话、产物、往来文件、操作。 */
export async function renderDetail(app, id) {
  let d = await app.api.linkDetail(id)
  // 对话区是整列一屏高的独立滚动容器：消息列表在 chat 里滚动，插话框固定在底部。
  // pinned：管理员停在底部附近（含刚打开时）。新消息只在 pinned 时自动跟随，否则亮「有新消息」提示。
  let pinned = true
  let lastSeq = -1
  const nearBottom = () => chat.scrollTop + chat.clientHeight >= chat.scrollHeight - 40
  const toEnd = () => { chat.scrollTop = chat.scrollHeight; pinned = true; newHint.hidden = true }
  const chat = h('div', { class: 'ap-chat', id: 'ap-chat', onscroll: () => { pinned = nearBottom(); if (pinned) newHint.hidden = true } })
  const newHint = h('button', { class: 'ap-newmsg', id: 'ap-newmsg', type: 'button', hidden: true, onclick: () => toEnd() }, icon('arrow-right'), '有新消息')
  const banner = h('div', { class: 'ap-banner', id: 'ap-banner', hidden: true })
  const pausedBar = h('div', { class: 'ap-banner', id: 'ap-paused', hidden: true })
  const failedBar = h('div', { class: 'ap-banner ap-banner-bad', id: 'ap-runner-failed', hidden: true })
  const progress = h('div', { class: 'ap-card ap-progress', id: 'ap-progress', hidden: true })
  const say = h('textarea', { class: 'ap-in ap-ta2', id: 'ap-say', placeholder: '以管理员身份插话，对方和代理都会看到。对方用 AI 助手时，要等他下次说话才会收到；急的话请他说一声「有新消息吗」，或改用浏览器对话' })
  const sayBtn = btn('发送', { icon: 'arrow-right', cls: 'ap-primary', act: 'admin-say', onclick: async () => {
    const text = say.value.trim()
    if (!text) return
    sayBtn.disabled = true
    try { await app.api.say(id, text); say.value = ''; pinned = true; await reload() } catch (e) { showError(e) } finally { sayBtn.disabled = false }
  } })
  const side = h('aside', { class: 'ap-side', id: 'ap-side' })

  const fileName = (fid) => (d.files.find((f) => f.id === fid) || {}).name || fid
  /** 对话与产物里引用的文件名；本体已删除的加「（已删除）」。 */
  const fileLabel = (fid) => {
    const f = d.files.find((x) => x.id === fid)
    return f ? (f.deleted_at ? f.name + '（已删除）' : f.name) : fid
  }
  const pendingAsk = () => d.asks.find((a) => a.status === 'pending')

  function msgEl(m) {
    const [cls, name] = ROLE[m.role] || ROLE.system
    const who = m.role === 'client' ? (d.link.label + (m.from_host ? ' · ' + m.from_host : '')) : name
    return h('div', { class: 'ap-msg ' + cls, 'data-role': m.role, 'data-seq': String(m.seq) },
      h('div', { class: 'ap-mhead' }, h('b', {}, who), h('span', { class: 'ap-muted' }, fmtTime(m.ts)),
        m.takeover ? h('span', { class: 'ap-dir ap-in2' }, '接管期间') : null, m.kind === 'hold' ? h('span', { class: 'ap-dir ap-in2' }, '等待语') : null),
      h('div', { class: 'ap-mbody' }, renderMarkdown(m.text, document), m.file_ids.map(thumb)))
  }

  /** 对话里的文件引用：图片显示缩略图，其余是文件图标；能用本机软件打开的点一下就打开（原型的 .ap-thumb）。 */
  function thumb(fid) {
    const f = d.files.find((x) => x.id === fid)
    const live = f && !f.deleted_at
    const openable = live && OPENABLE.test(f.name)
    const pic = live && IMAGE.test(f.name) ? h('img', { class: 'ap-thsvg', src: app.api.fileUrl(id, fid), alt: '', loading: 'lazy' }) : icon('file')
    return h('span', { class: 'ap-thumb', 'data-file-ref': fid, ...(openable ? { 'data-act': 'open-file' } : {}), ...(openable ? { onclick: act(() => app.api.openFile(id, fid)) } : {}) }, pic, h('span', {}, fileLabel(fid)))
  }

  function drawChat() {
    const top = d.messages.reduce((n, m) => Math.max(n, m.seq), -1)
    const fresh = lastSeq >= 0 && top > lastSeq
    lastSeq = top
    const keep = chat.scrollTop
    replace(chat, d.messages.map(msgEl))
    if (pinned) toEnd()
    else { chat.scrollTop = keep; if (fresh) newHint.hidden = false }
  }

  function drawBanners() {
    const mode = d.link.mode
    banner.hidden = mode === 'auto'
    if (mode === 'manual') {
      const n = d.messages.filter((m) => m.takeover).length
      replace(banner, icon('lock'), '你已接管对话：代理暂停自动回复，你写的内容会直接发给' + d.link.label + '。接管期间已往来 ',
        h('b', { id: 'ap-tk-n' }, String(n)), ' 条。', d.actions.release ? btn('交还给代理', { cls: 'ap-sm', act: 'release', onclick: doRelease }) : null)
    } else if (mode === 'takeover_pending') {
      replace(banner, icon('clock'), '接管等待中：代理这一轮的回复交付后生效。',
        d.actions.cancel_takeover ? btn('取消接管', { cls: 'ap-sm', act: 'cancel-takeover', onclick: act(() => app.api.cancelTakeover(id), '已取消接管') }) : null)
    }
    const p = d.link.paused
    pausedBar.hidden = !p
    if (p) replace(pausedBar, icon('alert-triangle'), '已暂停：' + (USAGE[p.reason] || p.reason) + '达到上限。',
      d.actions.unpause ? btn('恢复', { cls: 'ap-sm', act: 'unpause', onclick: act(() => app.api.unpause(id), '已恢复') }) : null)
    const failed = d.agent_status === 'failed'
    failedBar.hidden = !failed
    if (failed) replace(failedBar, icon('alert-triangle'), h('span', {}, '代理没有起来：' + failureText(d.agent_info)),
      d.actions.retry_prepare ? btn('重试起会话', { cls: 'ap-sm', act: 'retry-runner', onclick: act(() => app.api.retryPrepare(id), '已重试') }) : null)
  }

  /** 场景进度面板：代理或宿主动作上报的多行文字；没上报过就不显示。 */
  function drawProgress() {
    const p = d.link.progress
    progress.hidden = !p
    if (!p) return
    replace(progress, h('div', { class: 'ap-prow' }, h('div', { class: 'ap-ct' }, '进度'), h('span', { class: 'ap-muted ap-xs', id: 'ap-progress-at' }, '更新于 ' + fmtDayTime(p.updated_at))),
      h('pre', { class: 'ap-progress-body', id: 'ap-progress-lines' }, p.lines.join('\n')))
  }

  const act = (fn, done) => async () => {
    try { await fn(); if (done) toast(done); await reload() } catch (e) { showError(e) }
  }

  async function doRelease() {
    let preview
    try { preview = await app.api.releasePreview(id) } catch (e) { return showError(e) }
    const note = h('input', { class: 'ap-in', id: 'release-note', placeholder: '给代理的备注（可选）' })
    const ok = await confirmDialog({
      title: '交还给代理',
      text: '接管期间的全部往来（' + preview.count + ' 条）会合成一条系统消息发给代理；代理对它的回复不会转给对方。',
      confirmText: '交还', extra: [h('pre', { class: 'ap-doc', id: 'release-summary' }, preview.summary), note],
    })
    if (ok) { try { await app.api.release(id, note.value.trim() || undefined); toast('已交还给代理'); await reload() } catch (e) { showError(e) } }
  }

  async function doTakeover() {
    const pend = pendingAsk()
    const ok = await confirmDialog({
      title: pend ? '取消求助并接管' : '接管对话',
      text: pend
        ? '代理正在等你回答一条求助。接管会先取消这条求助，之后对方的话只进你的页面，你的回复直达对方。'
        : '接管后代理暂停自动回复；对方的话只进你的页面，你的回复直达对方，对方无感知。',
      confirmText: pend ? '取消求助并接管' : '接管',
    })
    if (ok) await act(() => app.api.takeover(id, !!pend), '已接管')()
  }

  /** 点锁先确认：锁定会让其他电脑被拒绝，解除会放开。 */
  async function toggleIpLock() {
    const l = d.link
    const next = !l.ip_lock.locked
    const ok = await confirmDialog(next
      ? { title: '锁定到这台电脑', text: '锁定后，只有「' + l.client.ip + '」这台电脑能用这条链接，换电脑会被拒绝。', confirmText: '锁定' }
      : { title: '解除锁定', text: '解除后，其他电脑也能打开这条链接（新来源会通知你）。', confirmText: '解除' })
    if (ok) await act(() => app.api.setIpLock(id, next), next ? '已锁定' : '已解除锁定')()
  }

  const fileBtn = (f) => {
    if (f.deleted_at) return h('span', { class: 'ap-muted' }, f.name + '（已删除）')
    if (OPENABLE.test(f.name)) return h('button', { class: 'ap-fname', type: 'button', 'data-act': 'open-file', onclick: act(() => app.api.openFile(id, f.id)) }, f.name)
    return h('a', { class: 'ap-fname', href: app.api.fileUrl(id, f.id), download: f.name }, f.name)
  }

  function drawSide() {
    const l = d.link
    const lockBtn = h('button', { class: 'ap-lock' + (l.ip_lock.locked ? ' is-locked' : ''), type: 'button', 'data-act': 'ip-lock', disabled: !d.actions.ip_lock || !l.client.ip,
      'aria-label': '锁定 IP', title: l.ip_lock.locked ? '已锁定到这台电脑，点击解锁' : '点一下锁定：只允许这个 IP 访问此链接', onclick: toggleIpLock }, lockIcons())
    const leftText = () => {
      if (d.chat_status === 'expired') return '已过期（' + fmtTime(l.expires_at).slice(0, 5) + ' 到期）'
      if (d.chat_status === 'revoked') return '已收回'
      return '剩 ' + Math.max(0, Math.ceil((Date.parse(l.expires_at) - Date.now()) / DAY)) + ' 天（' + fmtTime(l.expires_at).slice(0, 5) + ' 到期）'
    }
    const session = h('div', { class: 'ap-card' }, h('div', { class: 'ap-ct' }, '代理与会话'),
      h('dl', { class: 'ap-kv' },
        kv('对话状态', chatBadge(d.chat_status)),
        kv('代理状态', agentBadge(d.agent_status, d.agent_info), h('div', { class: 'ap-agentnote', id: 'ap-agent-note' }, agentNote(d.agent_status, d.agent_info, { onInbox: () => app.go('#/inbox') }))),
        kv('运行方式', l.runner),
        kv('对方电脑', h('span', { class: 'ap-ip', id: 'ap-ip' }, l.client.ip || '尚未来访'), l.client.host_name ? ' · ' + l.client.host_name : '', lockBtn),
        kv('会话', d.session.name ? '已续用 ' + d.session.resumes + ' 次，累计 ' + fmtDuration(d.session.running_ms) : '尚未开始'),
        kv('链接有效期', leftText()),
        l.workspace ? kv('工作区', h('span', { class: 'ap-mono ap-sm2' }, l.workspace.root)) : null),
      l.status === 'prepare_failed' ? h('div', { class: 'ap-nhint ap-bad', style: 'position:static;width:auto;margin-top:8px' }, '工作区准备失败：' + (l.prepare_error || '')) : null)

    const artifactActions = (a) => {
      if (a.kind === 'preview') return a.url ? h('a', { class: 'ap-btn ap-sm', href: a.url, target: '_blank', rel: 'noopener', 'data-act': 'open-preview' }, '打开') : null
      const f = a.file_id && d.files.find((x) => x.id === a.file_id)
      if (!f || f.deleted_at) return null
      return h('div', { class: 'ap-facts ap-fcol' },
        h('button', { class: 'ap-lnk', type: 'button', 'data-act': 'reveal-file', onclick: act(() => app.api.revealFile(id, f.id)) }, '在访达中显示'),
        h('a', { class: 'ap-lnk', href: app.api.fileUrl(id, f.id), download: f.name }, '下载'))
    }
    const artFile = (fid) => { const f = d.files.find((x) => x.id === fid); return f ? fileBtn(f) : fid }
    const arts = h('div', { class: 'ap-card' }, h('div', { class: 'ap-ct' }, '代理登记的产物'),
      h('div', { class: 'ap-muted ap-xs', id: 'ap-vis' }, d.preview_via_portal
        ? '预览地址经门户转发，含预览密钥：持有地址的人可以打开并写回，受 IP 锁约束，链接收回/到期即停止；地址不带令牌，只放可以给对方看的内容。'
        : '预览地址对网段内可见，不受 IP 锁约束，链接收回/到期即停止；地址不带令牌，只放可以给对方看的内容。'),
      d.artifacts.length === 0 ? h('div', { class: 'ap-noprod' }, '代理还没登记产物')
        : h('div', { class: 'ap-prods' }, d.artifacts.map((a) => h('div', { class: 'ap-item ap-prod', 'data-art': a.id },
          icon(a.kind === 'preview' ? 'eye' : 'file'),
          h('div', {}, h('b', {}, a.title), h('div', { class: 'ap-muted ap-xs' }, a.note),
            h('div', { class: 'ap-muted ap-xs', 'data-reg': a.id }, '登记于 ' + fmtDayTime(a.registered_at) + (a.kind === 'preview' ? ' · 端口 ' + a.port + ' 由服务分配给这条链接' : '')),
            a.kind === 'preview' ? [h('div', { class: 'ap-muted ap-xs ap-mono' }, a.url || ('端口 ' + a.port)),
              h('div', { class: 'ap-xs ' + (a.reachable === false ? 'ap-warn' : 'ap-ok') }, d.preview_via_portal ? (a.reachable === false ? '预览服务暂时连不上' : '预览服务在线') : (a.reachable === false ? '局域网内暂时连不上' : '局域网内可访问'))]
              : a.file_id ? h('div', { class: 'ap-xs' }, artFile(a.file_id)) : null),
          artifactActions(a)))))

    const live = d.files
    const files = h('div', { class: 'ap-card' },
      h('div', { class: 'ap-prow' }, h('div', { class: 'ap-ct' }, '往来文件'),
        h('div', { class: 'ap-acts2' },
          h('a', { class: 'ap-btn ap-sm', href: app.api.zipUrl(id), download: '', 'data-act': 'zip' }, icon('download'), '全部下载'),
          btn('全部删除', { cls: 'ap-sm ap-danger', act: 'delete-all-files', disabled: live.every((f) => f.deleted_at) || live.length === 0, onclick: async () => {
            if (await confirmDialog({ title: '删除全部往来文件', text: '这条链接上双向传过的文件本体会全部删除，记录保留。删除后无法恢复。', confirmText: '全部删除', danger: true })) await act(() => app.api.deleteAllFiles(id), '已删除')()
          } }))),
      h('div', { class: 'ap-muted ap-xs ap-gap', id: 'files-dir' }, '双向传过的文件都在这里存档；实际位置：' + d.files_dir),
      live.length === 0 ? h('div', { class: 'ap-noprod' }, '还没有往来文件')
        : h('div', { class: 'ap-files' }, h('div', { class: 'ap-fl' }, live.map((f) => h('div', { class: 'ap-item ap-fitem', 'data-file': f.id }, icon('file'),
          h('div', {}, fileBtn(f),
            h('div', { class: 'ap-muted ap-xs' }, h('span', { class: 'ap-dir ' + (f.direction === 'agent_to_client' ? 'ap-out' : 'ap-in2') }, f.direction === 'agent_to_client' ? '代理 → 对方' : '对方 → 代理'),
              '　' + fmtBytes(f.bytes) + ' · ' + fmtDayTime(f.ts), f.note ? ' · ' + f.note : ''),
            f.deleted_at ? null : h('div', { class: 'ap-facts' },
              h('button', { class: 'ap-lnk', type: 'button', 'data-act': 'reveal', onclick: act(() => app.api.revealFile(id, f.id)) }, '在访达中显示'),
              h('a', { class: 'ap-lnk', href: app.api.fileUrl(id, f.id), download: f.name, 'data-act': 'download-file' }, '下载'),
              h('button', { class: 'ap-lnk', type: 'button', 'data-act': 'delete-file', onclick: async () => {
                if (await confirmDialog({ title: '删除文件', text: '删除「' + f.name + '」的本体，记录保留。删除后无法恢复。', confirmText: '删除', danger: true })) await act(() => app.api.deleteFile(id, f.id), '已删除')()
              } }, '删除'))))))))

    const a = d.actions
    const ops = h('div', { class: 'ap-card' }, h('div', { class: 'ap-ct' }, '操作'), h('div', { class: 'ap-acts' },
      btn('查看代理运行日志', { icon: 'file', act: 'open-log', onclick: () => openLog(app, id) }),
      a.takeover ? btn(pendingAsk() ? '取消求助并接管' : '接管对话', { icon: 'user', act: 'takeover', onclick: doTakeover }) : null,
      a.cancel_takeover ? btn('取消接管', { icon: 'user', act: 'cancel-takeover-op', onclick: act(() => app.api.cancelTakeover(id), '已取消接管') }) : null,
      a.release && d.link.mode !== 'manual' ? btn('交还给代理', { icon: 'user', act: 'release', onclick: doRelease }) : null,
      a.retry_prepare ? btn(d.link.status === 'prepare_failed' ? '重试准备' : '重试起会话', { icon: 'loader', act: 'retry-prepare', onclick: act(() => app.api.retryPrepare(id), '已重试') }) : null,
      a.extend ? btn('延期 7 天', { icon: 'calendar', act: 'extend', onclick: async () => {
        if (await confirmDialog({ title: '延期 7 天', text: '从当前到期时间与现在中较晚者起算，再延长 7 天；累计不超过上限。', confirmText: '延期' })) await act(() => app.api.extend(id, 7), '已延期')()
      } }) : null,
      a.merge_back ? btn('合回源仓库', { icon: 'save', act: 'merge-back', onclick: () => openMerge(app, id, reload) }) : null,
      a.revoke ? btn('收回链接', { icon: 'lock', cls: 'ap-danger', act: 'revoke', onclick: async () => {
        if (await confirmDialog({ title: '收回链接', text: '收回后对方的下一次请求就会被拒绝，代理会话随之结束。', confirmText: '收回', danger: true })) await act(() => app.api.revoke(id), '已收回')()
      } }) : null,
      a.purge ? btn('彻底删除', { icon: 'trash', cls: 'ap-danger', act: 'purge', onclick: async () => { if (await purgeLinkFlow(app, d.link)) app.go('#/links') } }) : null,
      a.restore ? btn('撤销收回', { icon: 'arrow-left', act: 'restore', onclick: async () => {
        if (await confirmDialog({ title: '撤销收回', text: '链接恢复可用，对方可以继续对话。', confirmText: '撤销收回' })) await act(() => app.api.restore(id), '已恢复')()
      } }) : null))
    const log = d.action_log || []
    const actionLog = log.length === 0 ? null : h('div', { class: 'ap-card', id: 'ap-action-log' }, h('div', { class: 'ap-ct' }, '宿主动作记录'),
      h('div', { class: 'ap-muted ap-xs ap-gap' }, '代理调用的宿主动作，最近 ' + log.length + ' 条；点开看输入原文'),
      log.slice().reverse().map((x) => h('details', { class: 'ap-item', 'data-action': x.action },
        h('summary', {}, fmtTime(x.ts) + ' ' + x.action + ' · ' + (x.exit_code === null ? '超时' : '退出码 ' + x.exit_code) + ' · ' + x.ms + ' 毫秒'),
        h('div', { class: 'ap-muted ap-xs' }, '输入 ' + fmtBytes(x.input_bytes) + '，输出 ' + fmtBytes(x.output_bytes)),
        h('pre', { class: 'ap-doc' }, x.input))))
    replace(side, session, actionLog, arts, files, ops)
  }

  function kv(k, ...v) { return h('div', {}, h('dt', {}, k), h('dd', {}, v)) }

  /** 标题栏：返回键 + 标题 + 「对话」「代理」两枚带名称的徽章，退出键在最右。 */
  const barBadge = h('span', { class: 'ap-bar-badges', id: 'ap-detail-badge' })
  const barCopy = h('span', { id: 'ap-detail-copy' })
  function drawBar() {
    replace(barCopy, copyLinkBtn(d.url, d.chat_status, { label: '复制链接' }))
    replace(barBadge, d.link.self_test ? h('span', { class: 'ap-badge ap-b-help ap-mtag' }, '自测') : null,
      h('span', { class: 'ap-named' }, h('span', { class: 'ap-named-k' }, '对话'), chatBadge(d.chat_status)),
      h('span', { class: 'ap-named' }, h('span', { class: 'ap-named-k' }, '代理'), agentBadge(d.agent_status, d.agent_info)))
  }

  function draw() { drawProgress(); drawChat(); drawBanners(); drawSide(); drawBar() }

  let reloading = null
  async function reload() {
    if (reloading) return reloading
    reloading = (async () => { try { d = await app.api.linkDetail(id); draw() } catch (e) { showError(e) } finally { reloading = null } })()
    return reloading
  }

  draw()
  return {
    bare: true,
    barTitle: [btn('返回', { icon: 'arrow-left', cls: 'ap-sm', act: 'back', onclick: () => app.go('#/links') }),
      h('span', { id: 'detail-title', ...(d.link.params && d.link.params.project ? { title: d.link.params.project } : {}) }, '　' + d.link.label + (d.link.params && d.link.params.branch ? ' · ' + d.link.params.branch : '')),
      barBadge],
    headerExtra: barCopy,
    mounted: toEnd,
    el: h('div', { class: 'status is-default ap-detailview' },
      h('div', { class: 'ap-split' },
        h('div', { class: 'ap-chatcol' }, progress, failedBar, banner, pausedBar, h('div', { class: 'ap-chatwrap' }, chat, newHint), h('div', { class: 'ap-composer' }, say, sayBtn)),
        side)),
    // 求助新增、答复、取消会改变代理状态（等管理员回答），同样要重新取数。
    onEvent: (e) => { if (['link_updated', 'message', 'help_new', 'help_answered', 'help_cancelled'].includes(e.type) && e.link_id === id) reload() },
    onResync: reload,
  }
}

/** 代理运行日志：右侧抽屉（原型）；另有访问记录一页。 */
async function openLog(app, id) {
  const view = h('div', { class: 'ap-logbody ap-mono', id: 'log-view' }, '读取中…')
  let tab = 'log'
  const tabs = h('div', { class: 'ap-ptabs' })
  const close = () => drawer.remove()
  const drawer = h('div', { class: 'ap-drawer', id: 'ap-log', role: 'dialog', 'aria-label': '代理运行日志' },
    h('div', { class: 'ap-dhead' }, h('b', {}, '代理运行日志'), h('button', { class: 'ap-x', 'aria-label': '关闭', type: 'button', 'data-act': 'close-log', onclick: close }, icon('x'))),
    tabs, view)
  document.querySelector('.ap-drawer')?.remove()
  document.body.append(drawer)
  async function load() {
    replace(tabs, [['log', '运行日志'], ['requests', '访问记录']].map(([k, t]) => h('button', { class: 'ap-ptab' + (tab === k ? ' is-on' : ''), type: 'button', 'data-tab': k,
      onclick: () => { tab = k; load() } }, t)))
    view.textContent = '读取中…'
    try {
      if (tab === 'log') {
        const r = await app.api.log(id, 200)
        view.textContent = typeof r === 'string' ? r : Array.isArray(r.lines) ? r.lines.join('\n') : (r.text || '')
        if (!view.textContent) view.textContent = '（还没有日志）'
      } else {
        const r = await app.api.requests(id)
        const list = Array.isArray(r) ? r : (r.requests || [])
        view.textContent = list.length ? list.map((x) => typeof x === 'string' ? x : JSON.stringify(x)).join('\n') : '（还没有访问记录）'
      }
    } catch (e) { view.textContent = e.message }
  }
  await load()
}

/** 合回源仓库：改动清单（非文档类醒目标出）与确认层。 */
async function openMerge(app, id, onDone) {
  const m = modal({ title: '合回源仓库' })
  async function load() {
    replace(m.body, '读取改动清单…'); replace(m.foot)
    let p
    try { p = await app.api.mergePreview(id) } catch (e) { replace(m.body, e.message); append(m.foot, [btn('关闭', { onclick: m.close })]); return }
    const copy = p.mode === 'copy'
    const nonDoc = p.files.filter((f) => !f.is_doc && !f.out_of_scope).length
    const copyable = p.files.filter((f) => !f.out_of_scope && !f.source_changed).length
    replace(m.body,
      copy ? h('div', { id: 'merge-copy' }, '相对复制时共 ' + p.files.length + ' 个文件新增或修改；确认后把其中 ' + copyable + ' 个（在场景交付物范围内、原目录没有变过）复制回原目录「' + p.target_dir + '」，其余只列出、不复制。')
        : h('div', {}, '相对基线共 ' + p.files.length + ' 个文件有改动，约 ' + p.commits_hint + ' 次提交；确认后会提交到源仓库的新分支「' + p.target_branch + '」，不改任何已有分支、不推远端。'),
      p.merge_hint ? h('div', { class: 'ap-note', id: 'merge-hint' }, p.merge_hint) : null,
      nonDoc ? h('div', { class: 'ap-nhint ap-bad', style: 'position:static;width:auto', id: 'merge-nondoc' }, '其中 ' + nonDoc + ' 个不是文档类文件（标红），请逐个看过再确认。') : null,
      h('table', { class: 'ap-table', id: 'merge-files' }, h('colgroup', {}, [h('col', { style: 'width:70%' }), h('col', { style: 'width:15%' }), h('col', { style: 'width:15%' })]),
        h('thead', {}, h('tr', {}, ['文件', '变化', '类型'].map((t) => h('th', {}, t)))),
        h('tbody', {}, p.files.map((f) => h('tr', { class: f.is_doc ? '' : 'ap-nodoc', 'data-doc': String(f.is_doc), style: f.is_doc ? '' : 'color:var(--destructive);font-weight:600' },
          h('td', { title: f.path }, f.link_to !== undefined ? f.path + ' → ' + f.link_to : f.path,
            f.out_of_scope ? h('span', { class: 'ap-ign', 'data-out': 'true', style: 'margin-left:8px;font-size:11.5px;font-weight:400;color:var(--muted-foreground);background:var(--muted);border-radius:4px;padding:1px 6px' }, '范围外，不复制') : null,
            f.source_changed ? h('span', { class: 'ap-ign', 'data-changed': 'true', style: 'margin-left:8px;font-size:11.5px;font-weight:400;color:var(--destructive);background:var(--muted);border-radius:4px;padding:1px 6px' }, '原目录已变化，不覆盖') : null,
            f.ignored_by_source ? h('span', { class: 'ap-ign', 'data-ignored': 'true', style: 'margin-left:8px;font-size:11.5px;font-weight:400;color:var(--muted-foreground);background:var(--muted);border-radius:4px;padding:1px 6px' }, '源仓库默认不收录，按交付物带入') : null), h('td', {}, { added: '新增', modified: '修改', deleted: '删除' }[f.status]), h('td', {}, f.link_to !== undefined ? '链接' : f.is_doc ? '文档' : '非文档'))))))
    append(m.foot, [btn('取消', { onclick: m.close }), btn('确认合回', { cls: 'ap-primary', act: 'confirm-merge', disabled: copy ? copyable === 0 : p.files.length === 0, onclick: async () => {
      try {
        const r = await app.api.mergeBack(id, p.digest)
        m.close(); toast(r.branch ? '已提交到源仓库分支 ' + r.branch : '已复制 ' + r.copied + ' 个文件回原目录'); onDone?.()
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) { toast('改动清单变了，请重新看一遍'); await load() } else showError(e)
      }
    } })])
  }
  await load()
}
