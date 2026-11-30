// 管理台只经 /admin/api 取数据（eng-spec §3.3）。同源 fetch，浏览器自动带 Origin 与 cookie。

export class ApiError extends Error {
  constructor(status, body) {
    super(describe(status, body))
    this.status = status
    this.body = body
  }
}

function describe(status, body) {
  if (body && typeof body === 'object') {
    if (Array.isArray(body.errors) && body.errors.length) return body.errors.join('；')
    if (typeof body.message === 'string') return body.message
    if (typeof body.error === 'string') return body.error
  }
  return '请求失败（' + status + '）'
}

/**
 * @param {{ fetchImpl?: typeof fetch, base?: string, onUnauthorized?: () => void }} [opts]
 * 401 时调用 onUnauthorized（页面回到登录页），登录请求自身的 401 不触发。
 */
export function createApi({ fetchImpl = (...a) => globalThis.fetch(...a), base = '/admin/api', onUnauthorized = () => {} } = {}) {
  async function req(method, path, body, { noAuthRedirect = false } = {}) {
    const init = { method, credentials: 'same-origin', headers: {} }
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await fetchImpl(base + path, init)
    const text = await res.text()
    const isJson = (res.headers.get('content-type') || '').includes('json')
    let data = text
    if (isJson && text) { try { data = JSON.parse(text) } catch { data = text } }
    // 改口令时「当前口令不对」也是 401，但会话仍有效，不能把页面踢回登录页
    if (res.status === 401 && !noAuthRedirect && !(data && data.error === 'bad_password')) onUnauthorized()
    if (!res.ok) throw new ApiError(res.status, data)
    return data
  }
  const enc = encodeURIComponent
  const link = (id) => '/links/' + enc(id)
  return {
    login: (password) => req('POST', '/login', { password }, { noAuthRedirect: true }),
    logout: () => req('POST', '/logout'),
    me: () => req('GET', '/me', undefined, { noAuthRedirect: true }),
    scenarios: () => req('GET', '/scenarios'),
    scenarioOptions: (name, param, ctx = {}) =>
      req('GET', '/scenarios/' + enc(name) + '/options?' + new URLSearchParams({ param, ...ctx })),
    scenarioDirs: (name, param, path, q) => {
      const qs = new URLSearchParams({ param })
      if (path) qs.set('path', path)
      if (q) qs.set('q', q)
      return req('GET', '/scenarios/' + enc(name) + '/dirs?' + qs)
    },
    createLink: (body) => req('POST', '/links', body),
    listLinks: (status) => req('GET', '/links' + (status ? '?status=' + enc(status) : '')),
    linkDetail: (id) => req('GET', link(id)),
    extend: (id, days = 7) => req('POST', link(id) + '/extend', { days }),
    restore: (id) => req('POST', link(id) + '/restore'),
    unpause: (id) => req('POST', link(id) + '/unpause'),
    revoke: (id) => req('POST', link(id) + '/revoke'),
    retryPrepare: (id) => req('POST', link(id) + '/retry-prepare'),
    purge: (id) => req('DELETE', link(id)),
    purgeEnded: (statuses, ids) => req('POST', '/links/purge', { statuses, ...(ids ? { ids } : {}) }),
    setIpLock: (id, locked) => req('POST', link(id) + '/ip-lock', { locked }),
    say: (id, text) => req('POST', link(id) + '/say', { text }),
    takeover: (id, cancelAsk = false) => req('POST', link(id) + '/takeover', { cancel_ask: cancelAsk }),
    cancelTakeover: (id) => req('POST', link(id) + '/cancel-takeover'),
    releasePreview: (id) => req('GET', link(id) + '/release-preview'),
    release: (id, note) => req('POST', link(id) + '/release', note ? { note } : {}),
    deleteFile: (id, fid) => req('DELETE', link(id) + '/files/' + enc(fid)),
    deleteAllFiles: (id) => req('DELETE', link(id) + '/files'),
    openFile: (id, fid) => req('POST', link(id) + '/files/' + enc(fid) + '/open'),
    revealFile: (id, fid) => req('POST', link(id) + '/files/' + enc(fid) + '/reveal'),
    fileUrl: (id, fid) => base + link(id) + '/files/' + enc(fid),
    zipUrl: (id) => base + link(id) + '/files.zip',
    log: (id, tail = 200) => req('GET', link(id) + '/log?tail=' + tail),
    requests: (id) => req('GET', link(id) + '/requests'),
    mergePreview: (id) => req('GET', link(id) + '/merge-preview'),
    mergeBack: (id, digest) => req('POST', link(id) + '/merge-back', { digest }),
    asks: (status) => req('GET', '/asks?status=' + status),
    answerAsk: (askId, answers) => req('POST', '/asks/' + enc(askId) + '/answer', { answers }),
    settings: () => req('GET', '/settings'),
    updateSettings: (s) => req('PUT', '/settings', s),
    changePassword: (current, next) => req('POST', '/password', { current, next }),
    notifyTest: () => req('POST', '/notify-test'),
    notifySystemTest: () => req('POST', '/notify-system-test'),
    streamUrl: base + '/stream',
  }
}
