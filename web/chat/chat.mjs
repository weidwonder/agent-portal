// 浏览器对话页：与 AI 客户端走同一组客户端接口（POST /say、GET /wait、PUT /upload、GET /messages、GET /files）。
// 请求基址取自页面路径（去掉末尾 /chat），令牌不由页面脚本另行传入。
// 除 mount 外不依赖 DOM，集成测试直接在 Node 里驱动。

/** 终止性错误（令牌、IP 锁、到期收回）不重试；其余可重试。文字与服务端固定文案无关，只说明处境。 */
const ERRORS = {
  401: { fatal: true, message: '链接无效，请向发给你链接的人确认。' },
  403: { fatal: true, message: '当前电脑无权使用这个链接。' },
  410: { fatal: true, message: '链接已到期或已被收回。' },
  413: { fatal: false, message: '文件或内容超过大小限制。' },
  429: { fatal: false, message: '请求过于频繁，请稍后再试。' },
  503: { fatal: false, message: '对方环境准备中，请稍候。' },
}

export function describeError(status) {
  return ERRORS[status] ?? { fatal: false, message: '网络或服务异常（' + status + '），请稍后再试。' }
}

export function baseFromPath(pathname) {
  return pathname.replace(/\/chat\/?$/, '')
}

function httpError(status) {
  const d = describeError(status)
  return Object.assign(new Error(d.message), { status, fatal: d.fatal })
}

export function createClient({ base, fetchImpl = globalThis.fetch.bind(globalThis) }) {
  async function call(method, path, opts = {}) {
    const res = await fetchImpl(base + path, { method, body: opts.body, signal: opts.signal })
    if (res.status === 204) return null
    if (!res.ok) throw httpError(res.status)
    return res
  }
  return {
    async say(text, fileIds = []) {
      const q = fileIds.length ? '?files=' + fileIds.map(encodeURIComponent).join(',') : ''
      return (await call('POST', '/say' + q, { body: text })).json()
    },
    async upload(name, bytes) {
      return (await call('PUT', '/upload?name=' + encodeURIComponent(name), { body: bytes })).json()
    },
    /** 长轮询；无新消息返回 null。 */
    async wait(after, signal) {
      const res = await call('GET', '/wait?after=' + after, { signal })
      return res ? res.json() : null
    },
    async messages(after, limit = 200) {
      return (await call('GET', '/messages?after=' + after + '&limit=' + limit)).json()
    },
    fileUrl(file) {
      return file.url ?? base + '/files/' + encodeURIComponent(file.id) + '/' + encodeURIComponent(file.name)
    },
  }
}

/** 持续长轮询并按 seq 去重；终止性错误停下，其余错误等 retryMs 后重试。 */
export function startPolling(client, { after = 0, onMessages, onError, retryMs = 2000 }) {
  let last = after
  let stopped = false
  const ctl = new AbortController()
  ;(async () => {
    while (!stopped) {
      try {
        const out = await client.wait(last, ctl.signal)
        if (stopped) return
        if (out) {
          const fresh = out.messages.filter((m) => m.seq > last)
          last = Math.max(last, out.last_seq)
          if (fresh.length) onMessages(fresh)
        }
      } catch (e) {
        if (stopped) return
        onError(e)
        if (e.fatal) return
        await new Promise((r) => setTimeout(r, retryMs))
      }
    }
  })()
  return { stop() { stopped = true; ctl.abort() } }
}

const URL_RE = /https?:\/\/[^\s<>"'）)，。；！？]+/g

/** 把文本切成纯文字段与 http(s) 链接段；只产出数据，不产出 HTML。 */
export function splitText(text) {
  const parts = []
  let i = 0
  for (const m of text.matchAll(URL_RE)) {
    if (m.index > i) parts.push({ type: 'text', text: text.slice(i, m.index) })
    parts.push({ type: 'link', text: m[0], href: m[0] })
    i = m.index + m[0].length
  }
  if (i < text.length) parts.push({ type: 'text', text: text.slice(i) })
  return parts
}

export function formatSize(n) {
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  return (n / 1024 / 1024).toFixed(1) + ' MB'
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i

function mount(doc, loc) {
  const $ = (id) => doc.getElementById(id)
  const client = createClient({ base: baseFromPath(loc.pathname) })
  const log = $('log'), text = $('text'), send = $('send'), pendingBox = $('pending'), banner = $('banner')
  let pending = [] // { name, id?, error? }
  let busy = false

  function bubble(cls, body, files = []) {
    const el = doc.createElement('div')
    el.className = 'msg ' + cls
    for (const p of splitText(body)) {
      if (p.type === 'link') {
        const a = doc.createElement('a')
        a.href = p.href; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = p.text
        el.append(a)
      } else el.append(doc.createTextNode(p.text))
    }
    if (files.length) {
      const box = doc.createElement('div'); box.className = 'files'
      for (const f of files) {
        const url = client.fileUrl(f)
        const a = doc.createElement('a')
        a.href = url; a.download = f.name; a.textContent = f.name + (f.bytes != null ? '（' + formatSize(f.bytes) + '）' : '')
        box.append(a)
        if (IMAGE_EXT.test(f.name)) { const img = doc.createElement('img'); img.src = url; img.alt = f.name; box.append(img) }
      }
      el.append(box)
    }
    log.append(el)
    log.scrollTop = log.scrollHeight
  }

  function showError(e) {
    banner.textContent = e.message; banner.hidden = false
    if (e.fatal) { send.disabled = true; text.disabled = true }
  }

  function renderPending() {
    pendingBox.replaceChildren()
    pendingBox.hidden = pending.length === 0
    for (const p of pending) {
      const c = doc.createElement('span')
      c.className = 'chip' + (p.error ? ' err' : '')
      c.textContent = p.name + (p.error ? '（' + p.error + '）' : p.id ? '' : '（上传中）')
      pendingBox.append(c)
    }
  }

  async function addFiles(list) {
    for (const f of list) {
      const item = { name: f.name || 'image.png' }
      pending.push(item); renderPending()
      try {
        item.id = (await client.upload(item.name, new Uint8Array(await f.arrayBuffer()))).id
      } catch (e) { item.error = e.message; showError(e) }
      renderPending()
    }
  }

  async function submit() {
    const body = text.value.trim()
    const ready = pending.filter((p) => p.id)
    if (busy || (!body && !ready.length) || pending.some((p) => !p.id && !p.error)) return
    busy = true; send.disabled = true
    try {
      await client.say(body || '（已发送文件）', ready.map((p) => p.id))
      bubble('me', body, ready.map((p) => ({ id: p.id, name: p.name })))
      text.value = ''; pending = []; renderPending(); banner.hidden = true
    } catch (e) { showError(e) } finally { busy = false; if (!text.disabled) send.disabled = false }
  }

  $('composer').addEventListener('submit', (e) => { e.preventDefault(); void submit() })
  text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void submit() } })
  $('pick').addEventListener('change', (e) => { void addFiles([...e.target.files]); e.target.value = '' })
  text.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files ?? [])]
    if (files.length) { e.preventDefault(); void addFiles(files) }
  })
  const comp = $('composer')
  comp.addEventListener('dragover', (e) => { e.preventDefault(); comp.classList.add('drag') })
  comp.addEventListener('dragleave', () => comp.classList.remove('drag'))
  comp.addEventListener('drop', (e) => { e.preventDefault(); comp.classList.remove('drag'); void addFiles([...(e.dataTransfer?.files ?? [])]) })

  const render = (ms) => { for (const m of ms) bubble(m.role === 'agent' ? 'agent' : m.role === 'peer' ? 'peer' : 'system', m.text, m.files) }
  ;(async () => {
    let after = 0
    try {
      const hist = await client.messages(0, 200)
      render(hist.messages); after = hist.last_seq
    } catch (e) { showError(e); if (e.fatal) return }
    startPolling(client, { after, onMessages: (ms) => { banner.hidden = true; render(ms) }, onError: showError })
  })()
}

if (typeof document !== 'undefined' && document.getElementById('composer')) mount(document, location)
