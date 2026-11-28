// 管理台冒烟用的最小 DOM 替身：只实现 web/admin 视图用到的那部分。
// 它能验证结构、事件接线与显隐，不能验证真实排版（列宽、对齐），后者需要真实浏览器。

type Listener = (ev: any) => void

export class FNode {
  parentNode: FElement | null = null
  get textContent(): string { return '' }
  remove(): void { this.parentNode?.removeChild(this) }
}
export class FText extends FNode {
  constructor(public data: string) { super() }
  override get textContent(): string { return this.data }
}

export class FElement extends FNode {
  childNodes: FNode[] = []
  attrs = new Map<string, string>()
  listeners = new Map<string, Listener[]>()
  private explicit: string | undefined
  /** select 没被显式赋值时取带 selected 的 option，否则第一个 option，与浏览器一致。 */
  get value(): string {
    if (this.explicit !== undefined) return this.explicit
    if (this.tagName === 'select') {
      const opts = this.children.filter((c) => c.tagName === 'option')
      const o = opts.find((x) => x.selected || x.hasAttribute('selected')) ?? opts[0]
      return o ? o.value : ''
    }
    if (this.tagName === 'option') return this.getAttribute('value') ?? this.textContent
    return ''
  }
  set value(v: string) { this.explicit = v }
  selected = false
  checked = false
  disabled = false
  hidden = false
  readOnly = false
  scrollTop = 0
  clientHeight = 0
  scrollHeight = 0
  constructor(public tagName: string) { super() }

  get children(): FElement[] { return this.childNodes.filter((n): n is FElement => n instanceof FElement) }
  get className(): string { return this.attrs.get('class') ?? '' }
  set className(v: string) { this.attrs.set('class', v) }
  get id(): string { return this.attrs.get('id') ?? '' }
  get classList() {
    const self = this
    const list = () => self.className.split(/\s+/).filter(Boolean)
    return {
      contains: (c: string) => list().includes(c),
      add: (c: string) => { if (!list().includes(c)) self.className = [...list(), c].join(' ') },
      remove: (c: string) => { self.className = list().filter((x) => x !== c).join(' ') },
      toggle: (c: string, force?: boolean) => {
        const on = force ?? !list().includes(c)
        self.className = list().filter((x) => x !== c).concat(on ? [c] : []).join(' ')
        return on
      },
    }
  }
  setAttribute(k: string, v: string): void { this.attrs.set(k, String(v)) }
  getAttribute(k: string): string | null { return this.attrs.get(k) ?? null }
  hasAttribute(k: string): boolean { return this.attrs.has(k) }
  addEventListener(t: string, fn: Listener): void { this.listeners.set(t, [...(this.listeners.get(t) ?? []), fn]) }
  focus(): void {}
  select(): void {}
  removeChild(n: FNode): void { this.childNodes = this.childNodes.filter((c) => c !== n); n.parentNode = null }
  append(...kids: (FNode | string)[]): void {
    for (const k of kids) {
      const n = typeof k === 'string' ? new FText(k) : k
      n.parentNode?.removeChild(n)
      n.parentNode = this
      this.childNodes.push(n)
    }
  }
  replaceChildren(...kids: (FNode | string)[]): void {
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = []
    this.append(...kids)
  }
  override get textContent(): string { return this.childNodes.map((c) => c.textContent).join('') }
  override set textContent(v: string) { this.replaceChildren(v) }

  /** 派发事件；click 对已禁用的按钮无效，与浏览器一致。 */
  dispatch(type: string, extra: Record<string, unknown> = {}): void {
    if (type === 'click' && this.disabled) return
    const ev = { type, target: this, preventDefault() {}, stopPropagation() {}, ...extra }
    for (const fn of this.listeners.get(type) ?? []) fn(ev)
  }
  click(): void { this.dispatch('click') }
  type(text: string): void { this.value = text; this.dispatch('input') }

  matches(sel: string): boolean {
    const re = /^([a-zA-Z][\w-]*)?((?:[#.][\w-]+|\[[\w-]+(?:=[^\]]*)?\])*)$/
    const m = re.exec(sel)
    if (!m) throw new Error('fakeDom: 不支持的选择器 ' + sel)
    if (m[1] && m[1].toLowerCase() !== this.tagName.toLowerCase()) return false
    for (const part of m[2].match(/[#.][\w-]+|\[[\w-]+(?:=[^\]]*)?\]/g) ?? []) {
      if (part[0] === '#') { if (this.id !== part.slice(1)) return false }
      else if (part[0] === '.') { if (!this.classList.contains(part.slice(1))) return false }
      else {
        const [k, v] = part.slice(1, -1).split('=')
        const got = this.attrs.get(k)
        if (got === undefined) return false
        if (v !== undefined && got !== v.replace(/^["']|["']$/g, '')) return false
      }
    }
    return true
  }
  querySelectorAll(selector: string): FElement[] {
    const steps = selector.trim().split(/\s+/)
    const out: FElement[] = []
    const walk = (el: FElement, stepIdx: number): void => {
      for (const c of el.children) {
        const hit = c.matches(steps[stepIdx])
        if (hit && stepIdx === steps.length - 1) out.push(c)
        walk(c, hit && stepIdx < steps.length - 1 ? stepIdx + 1 : stepIdx)
      }
    }
    walk(this, 0)
    return [...new Set(out)]
  }
  querySelector(selector: string): FElement | null { return this.querySelectorAll(selector)[0] ?? null }
  /** 自己与所有祖先都没有 hidden，且自己或祖先带 ap-zero 时算不可见。 */
  get visible(): boolean {
    for (let n: FElement | null = this; n; n = n.parentNode) {
      if (n.hidden || n.classList.contains('ap-zero')) return false
    }
    return true
  }
}

export class FDocument {
  title = '管理台'
  body = new FElement('body')
  createElement(tag: string): FElement { return new FElement(tag) }
  createElementNS(_ns: string, tag: string): FElement { return new FElement(tag) }
  createTextNode(t: string): FText { return new FText(t) }
  querySelector(sel: string): FElement | null { return this.body.querySelector(sel) }
  querySelectorAll(sel: string): FElement[] { return this.body.querySelectorAll(sel) }
}
