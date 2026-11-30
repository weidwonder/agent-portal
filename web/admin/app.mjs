// 管理台入口：登录门、路由、提醒与 SSE。数据只经 /admin/api（api.mjs）。
import { createApi } from './api.mjs'
import { createNotifier } from './notify.mjs'
import { renderDetail } from './views/detail.mjs'
import { renderInbox } from './views/inbox.mjs'
import { renderList } from './views/list.mjs'
import { renderLogin } from './views/login.mjs'
import { notifyControls } from './views/notify-controls.mjs'
import { renderSettings } from './views/settings.mjs'
import { btn, h, icon, replace, showError, toast } from './views/util.mjs'

/**
 * @param {object} [env] 浏览器能力；测试注入替身。缺省取全局对象。
 *   { root, fetchImpl, EventSource, Notification, AudioContext, storage, getHash, setHash, onHashChange }
 */
export function startApp(env = {}) {
  const root = env.root || document.getElementById('app')
  const getHash = env.getHash || (() => location.hash)
  const setHash = env.setHash || ((x) => { location.hash = x })
  const onHashChange = env.onHashChange || ((fn) => addEventListener('hashchange', fn))
  const ES = env.EventSource || globalThis.EventSource

  const app = {
    me: null,
    pending: [],
    selfTestBySse: false,
    selfTestByRows: false,
    current: null,
    api: null,
    notifier: createNotifier({
      Notification: env.Notification ?? globalThis.Notification,
      AudioContext: env.AudioContext ?? globalThis.AudioContext ?? globalThis.webkitAudioContext,
      document,
      setInterval: (f, ms) => setInterval(f, ms),
      clearInterval: (i) => clearInterval(i),
      storage: env.storage ?? globalThis.localStorage,
    }),
    go: (hash) => { if (getHash() === hash) route(); else setHash(hash) },
  }
  const testEchoMs = env.testEchoMs ?? 1500
  app.api = createApi({ fetchImpl: env.fetchImpl, onUnauthorized: () => { app.me = null; stopStream(); route() } })

  // ---- 外壳 ----
  const selfBar = h('div', { class: 'ap-selftest', id: 'selftest-bar', hidden: true, role: 'alert' }, '本机自测模式：自测链接不加限定，代理可以读写本机文件。只在自己的电脑上用，不要把自测链接发给别人。')
  const topBanner = h('div', { class: 'ap-topbanner', id: 'top-banner', hidden: true })
  const pill = h('span', { class: 'ap-pill ap-helpcount ap-zero', id: 'help-pill' }, '0')
  const navList = h('button', { class: 'ap-navbtn', 'data-go': 'links', type: 'button', onclick: () => app.go('#/links') }, 'agent 一览')
  const navInbox = h('button', { class: 'ap-navbtn', 'data-go': 'inbox', type: 'button', onclick: () => app.go('#/inbox') }, '求助收件箱 ', pill)
  const navSet = h('button', { class: 'ap-navbtn', 'data-go': 'settings', type: 'button', onclick: () => app.go('#/settings') }, '设置')
  const nav = h('nav', { class: 'ap-nav' }, navList, navInbox, navSet)
  const logout = btn('退出', { cls: 'ap-sm', act: 'logout', onclick: async () => { try { await app.api.logout() } catch { /* 退出失败也回登录页 */ } app.me = null; stopStream(); route() } })
  logout.hidden = true // 登录后才显示
  const extra = h('div', { class: 'row', id: 'header-extra' })
  const titleEl = h('span', { class: 'app-title' })
  const defaultTitle = () => [icon('inbox'), ' agent-portal 管理台']
  replace(titleEl, defaultTitle())
  // 标题栏右侧一排通知控件（原型）：只在求助收件箱显示。
  const controls = notifyControls(app)
  const bar = h('div', { class: 'app-bar' }, titleEl, nav, controls, extra, logout)
  const view = h('div', { class: 'screen', id: 'view' })
  const shell = h('div', { class: 'device' }, bar, view)
  replace(root, selfBar, topBanner, shell)

  // 浏览器通知要在用户操作里申请授权：登录后的第一次点击（任意位置）触发一次，不每次点击都问。
  let askedPermission = false
  root.addEventListener('click', () => {
    if (askedPermission || !app.me) return
    askedPermission = true
    void app.notifier.ensurePermission()
  })

  app.setSelfTest = (rowsOn) => { app.selfTestByRows = rowsOn; drawSelfTest() }
  function drawSelfTest() { selfBar.hidden = !(app.me && (app.selfTestBySse || app.selfTestByRows)) }

  function drawPending() {
    const n = app.pending.length
    pill.textContent = String(n)
    pill.classList.toggle('ap-zero', n === 0)
    if (n === 0) { topBanner.hidden = true; app.notifier.stopFlash() }
    app.current?.onPending?.(app.pending)
  }

  app.refreshAsks = async () => {
    try { app.pending = await app.api.asks('pending') } catch (e) { showError(e); return }
    drawPending()
  }

  function showTopBanner(text) {
    replace(topBanner, icon('bell'), text,
      btn('去看看', { cls: 'ap-sm', act: 'banner-go', onclick: () => app.go('#/inbox') }),
      btn('知道了', { cls: 'ap-sm', act: 'banner-dismiss', onclick: () => { topBanner.hidden = true; app.notifier.stopFlash() } }))
    topBanner.hidden = false
  }

  // 「发一条测试通知」：先在点击里申请授权，再同时请求页内提醒（走事件流）与宿主系统通知；
  // 事件流没回显（连接断了）时由页面自己演示，保证浏览器通知与页内兜底总能看到。
  let echo = null
  const SYSTEM_RESULT = {
    sent: '系统通知已发出（看屏幕右上角）。',
    disabled: '宿主的系统通知在配置里关闭了（notify.system）。',
    unsupported: '这台电脑不是 macOS，不弹系统通知。',
    failed: '系统通知没弹出来，原因见 data/events.log。',
  }
  app.runNotifyTest = async () => {
    askedPermission = true
    await app.notifier.ensurePermission()
    const waitEcho = new Promise((resolve) => { echo = { resolve, got: false } })
    const [page, system] = await Promise.allSettled([app.api.notifyTest(), app.api.notifySystemTest()])
    if (page.status === 'rejected') showError(page.reason)
    else {
      const timer = setTimeout(() => echo?.resolve(), testEchoMs)
      await waitEcho
      clearTimeout(timer)
      if (!echo.got) demoNotify()
    }
    echo = null
    if (system.status === 'rejected') showError(system.reason)
    else toast(SYSTEM_RESULT[system.value.system] ?? '系统通知已请求。')
  }
  function demoNotify() {
    app.notifier.alert({ title: '测试通知', body: '收到这条说明通知和页内提醒都正常。' })
    showTopBanner('这是一条测试通知')
  }

  // ---- SSE ----
  let es = null
  function stopStream() { es?.close(); es = null }
  function startStream() {
    if (es || !ES) return
    es = new ES(app.api.streamUrl)
    es.onopen = () => { resync() }
    es.onmessage = (ev) => { try { handle(JSON.parse(ev.data)) } catch { /* 忽略坏帧 */ } }
  }
  async function resync() { await app.refreshAsks(); app.current?.onResync?.() }

  async function handle(e) {
    if (e.type === 'help_new') {
      await app.refreshAsks()
      const ask = app.pending.find((a) => a.id === e.ask_id)
      const body = ask ? ask.link_label + '：' + ask.reason : '有一条新的求助'
      app.notifier.alert({ title: '代理有事等你回答', body })
      showTopBanner('有新求助：' + body + '（共 ' + app.pending.length + ' 条待处理）')
    } else if (e.type === 'help_answered' || e.type === 'help_cancelled') {
      await app.refreshAsks()
    } else if (e.type === 'alert') {
      toast(e.text)
      app.notifier.alert({ title: '需要你处理', body: e.text })
      showTopBanner(e.text)
    } else if (e.type === 'notify_test') {
      demoNotify()
      if (echo) { echo.got = true; echo.resolve() }
    } else if (e.type === 'selftest_banner') {
      app.selfTestBySse = e.on
      drawSelfTest()
    }
    app.current?.onEvent?.(e)
  }
  app.handleEvent = handle

  // ---- 路由 ----
  let routeSeq = 0
  async function route() {
    const seq = ++routeSeq
    app.current?.dispose?.()
    app.current = null
    drawSelfTest()
    if (!app.me) {
      nav.hidden = true; logout.hidden = true; controls.hidden = true; replace(titleEl, defaultTitle()); replace(extra) // 登录页不显示导航、通知控件与退出
      const v = renderLogin(app)
      replace(view, v.el)
      return
    }
    nav.hidden = false; logout.hidden = false; controls.hidden = true; replace(titleEl, defaultTitle())
    const hash = getHash() || '#/links'
    const m = /^#\/(links|inbox|settings)(?:\/(.+))?$/.exec(hash)
    const name = m ? m[1] : 'links'
    for (const [b, k] of [[navList, 'links'], [navInbox, 'inbox'], [navSet, 'settings']]) b.classList.toggle('is-on', k === name)
    let v
    try {
      v = name === 'inbox' ? await renderInbox(app)
        : name === 'settings' ? await renderSettings(app)
          : m && m[2] ? await renderDetail(app, decodeURIComponent(m[2])) : await renderList(app)
    } catch (e) {
      if (seq !== routeSeq) return
      showError(e)
      replace(view, h('div', { class: 'status is-default' }, h('div', { class: 'ap-card' }, '页面加载失败：' + e.message)))
      return
    }
    if (seq !== routeSeq) return // 期间又切了页面
    app.current = v
    replace(view, v.el)
    nav.hidden = !!v.bare; controls.hidden = name !== 'inbox' // 原型里这排控件只在求助收件箱的标题栏；提醒本身（通知、提示音、标题闪烁、横幅）与页面无关
    if (v.barTitle) replace(titleEl, v.barTitle)
    replace(extra, v.headerExtra)
    v.mounted?.() // 视图挂上页面后才有真实尺寸，滚动位置等在这里定
    if (name === 'inbox') { topBanner.hidden = true; app.notifier.stopFlash() }
  }

  app.afterLogin = async () => {
    app.me = await app.api.me()
    await app.refreshAsks()
    startStream()
    await route()
  }

  onHashChange(() => route())
  ;(async () => {
    try { app.me = await app.api.me() } catch { app.me = null }
    if (app.me) { await app.refreshAsks(); startStream() }
    await route()
  })()
  return app
}
