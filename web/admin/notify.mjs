// 新求助提醒：浏览器通知 + 三声提示音 + 标签页标题闪烁（页内横幅由调用方显示）。
// 浏览器能力经 env 注入，测试用替身断言调用次数与参数。

const FLASH_TEXT = '【新求助】'

/**
 * @param {{
 *   Notification?: any, AudioContext?: any, document: { title: string },
 *   setInterval: Function, clearInterval: Function, storage?: { getItem(k: string): string | null, setItem(k: string, v: string): void },
 * }} env
 */
export function createNotifier(env) {
  const store = env.storage
  const flag = (k, d) => { const v = store?.getItem(k); return v == null ? d : v === '1' }
  const state = { notify: flag('portal.notify', true), sound: flag('portal.sound', true) }
  const hintListeners = new Set()
  let baseTitle = null
  let timer = null
  let ctx = null

  const permission = () => (env.Notification ? env.Notification.permission : 'unsupported')
  const emitHint = (text) => { for (const f of hintListeners) f(text) }

  const DENIED_HINT = '浏览器挡住了通知：点地址栏左侧的锁形图标，把「通知」改为允许后刷新本页。页内提醒（标题闪烁与顶部横幅）不受影响。'
  const DEFAULT_HINT = '浏览器还没有授权通知：点一下页面或「发一条测试通知」，在浏览器弹出的询问里选「允许」。在此之前只有页内提醒（标题闪烁与顶部横幅）。'
  const UNSUPPORTED_HINT = '这个浏览器不支持系统通知，只会有页内提醒（标题闪烁与顶部横幅）。'

  /** 授权状态提示：已授权返回空串。 */
  function hintFor(p) {
    if (p === 'denied') return DENIED_HINT
    if (p === 'default') return DEFAULT_HINT
    if (p === 'unsupported') return UNSUPPORTED_HINT
    return ''
  }

  /**
   * 浏览器还没授权（default）且通知开关开着时申请授权，返回最终状态。
   * 通知开关默认是开的，不申请就永远弹不出来；申请必须在用户操作（点击）里调用，浏览器才肯弹询问。
   */
  async function ensurePermission() {
    let p = permission()
    if (!state.notify || p !== 'default' || !env.Notification?.requestPermission) return p
    try { p = (await env.Notification.requestPermission()) ?? permission() } catch { p = permission() }
    if (p === 'default') p = permission()
    emitHint(hintFor(p))
    return p
  }

  function beep() {
    if (!env.AudioContext) return
    try {
      ctx = ctx || new env.AudioContext()
      for (let i = 0; i < 3; i++) {
        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        osc.frequency.value = 880
        gain.gain.value = 0.2
        osc.connect(gain)
        gain.connect(ctx.destination)
        const at = ctx.currentTime + i * 0.28
        osc.start(at)
        osc.stop(at + 0.16)
      }
    } catch { /* 提示音失败不影响其它提醒 */ }
  }

  function flashTitle() {
    if (timer != null) return
    baseTitle = env.document.title
    let on = false
    timer = env.setInterval(() => {
      on = !on
      env.document.title = on ? FLASH_TEXT + ' ' + baseTitle : baseTitle
    }, 800)
    env.document.title = FLASH_TEXT + ' ' + baseTitle
  }

  function stopFlash() {
    if (timer == null) return
    env.clearInterval(timer)
    timer = null
    env.document.title = baseTitle
  }

  return {
    get notifyOn() { return state.notify },
    get soundOn() { return state.sound },
    permission,
    ensurePermission,
    onHint(fn) { hintListeners.add(fn); return () => hintListeners.delete(fn) },

    /** 打开开关时先申请授权；被拒时给出怎么在浏览器里打开的提示。 */
    async setNotify(on) {
      state.notify = on
      store?.setItem('portal.notify', on ? '1' : '0')
      if (!on) { emitHint(''); return }
      let p = permission()
      if (p === 'default') p = await env.Notification.requestPermission()
      emitHint(hintFor(p))
    },
    setSound(on) { state.sound = on; store?.setItem('portal.sound', on ? '1' : '0') },
    /** 试听：只响提示音。 */
    preview: beep,

    /**
     * 提醒一条事件：系统通知（开关开且已授权）、提示音（开关开）、标题闪烁（恒有）。
     * 系统通知被挡时页内兜底仍然生效。
     */
    alert({ title, body }) {
      const p = permission()
      if (state.notify) {
        if (p === 'granted') {
          try { new env.Notification(title, { body }) } catch { /* 页内兜底仍生效 */ }
        } else {
          emitHint(hintFor(p))
        }
      }
      if (state.sound) beep()
      flashTitle()
    },
    stopFlash,
  }
}
