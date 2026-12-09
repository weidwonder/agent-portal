import { request } from 'node:http'
import { rm } from 'node:fs/promises'
import type { AgentFacade, RegisterRequest } from '../types/api.js'
import type { ArtifactRecord } from '../types/message.js'
import type { LinkRecord } from '../types/link.js'
import { A, T } from '../guard/texts.js'
import { clip } from '../engine/external.js'
import { recordForbidden } from '../engine/forbidden.js'
import { createWindowLimiter } from '../util/ratelimit.js'
import { EngineError, HttpError, TooLargeError, ValidationError } from '../util/errors.js'
import { withLink } from '../util/mutex.js'
import { safeJoin, sanitizeFileName } from '../util/safepath.js'
import { storeBody, type BodyWritten } from '../store/transfer.js'
import { TransferError } from '../workspace/transfer.js'
import type { Core } from './context.js'
import { endLink } from './lifecycle.js'
import { previewUrl } from './vars.js'

const MiB = 1024 * 1024
const PROBE_TIMEOUT_MS = 3000
const STATUS_MAX_LINES = 20
const STATUS_MAX_BYTES = 2048
const NOTICE_MAX_CHARS = 500
const NOTICE_LIMIT = 6
const NOTICE_WINDOW_MS = 60_000

/** 对 127.0.0.1:<port> 发一次 HEAD /：有响应（不论状态码）即视为可达。 */
export function probePreview(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path: '/', method: 'HEAD', timeout: PROBE_TIMEOUT_MS }, (res) => { res.resume(); resolve(true) })
    req.on('timeout', () => { req.destroy(); resolve(false) })
    req.on('error', () => { resolve(false) })
    req.end()
  })
}

/** 代理门面（监听 C 的业务实现）。 */
export function createAgentFacade(core: Core): AgentFacade {
  const { stores } = core

  async function active(link: LinkRecord): Promise<LinkRecord> {
    const cur = await stores.links.get(link.id)
    if (!cur || cur.status !== 'active') throw new HttpError(410, 'link not active')
    return cur
  }

  const noticeLimiter = createWindowLimiter(NOTICE_LIMIT, NOTICE_WINDOW_MS)

  /** 对方可见的代理文字（说明、标题）过场景违禁词：命中即 422，让代理改写后重发；机密命中已换成 T07 的不再查。 */
  async function rejectForbidden(link: LinkRecord, where: string, text: string): Promise<void> {
    if (!text) return
    const hits = text === T.T07 ? [] : core.forbiddenHits(link, text)
    if (hits.length === 0) return
    await recordForbidden(stores, link, where, hits, text)
    await core.alert('outbound_forbidden', link.id, A.outboundForbidden(link.label, hits, false))
    throw new ValidationError([where + ' 含有不能发给对方的内容（' + hits.slice(0, 5).join('、') + '），没有发出。请去掉这些内容后重试。'])
  }

  const setRewritePending = (id: string, on: boolean): Promise<LinkRecord> =>
    withLink(id, () => stores.links.update(id, (l) => { if (on) l.rewrite_pending = true; else delete l.rewrite_pending }))

  /**
   * 代理在首个回合完成前做了对方或管理员可见、重做会重复的动作（发话、发文件、求助、宿主动作）：记 agent.acted_at。
   * 回合引擎据此不丢弃首个回合前失败的会话，照旧续聊（src/engine/turns.ts#handleRunnerFailure）：新会话不知道这些动作，会重复发话、求助答复与求助期间折叠的对方消息也到不了新会话。
   * 产物登记不算：同一预览或文件重复登记只更新原记录。给管理员的提醒（notice）不算：只是提醒、有限频，重复一次无害。
   * markActed 由已持链接锁的调用方在同一临界区里调用，存档与 acted_at 之间不留引擎丢弃会话的窗口；noteActed 自己取锁。
   */
  async function markActed(cur: LinkRecord): Promise<void> {
    if (cur.agent.turns > 0 || cur.agent.acted_at) return
    await stores.links.update(cur.id, (l) => { l.agent.acted_at ??= core.clock.now().toISOString() })
  }
  const noteActed = (link: LinkRecord): Promise<void> => withLink(link.id, async () => { const cur = await stores.links.get(link.id); if (cur) await markActed(cur) })

  /** 把一条对方可见的代理文字写进存档（出站脱敏之后）；持链接锁保证 seq 连续。scanned 为真表示调用方已做过出站脱敏。 */
  async function deliver(link: LinkRecord, text: string, fileIds: string[], kind: 'chat' | 'file', scanned = false): Promise<number> {
    const safe = scanned ? text : await core.scanText(link, text)
    const seq = await withLink(link.id, async () => {
      const cur = await active(link)
      const n = (await stores.messages.append(link.id, { role: 'agent', kind, text: safe, file_ids: fileIds, client_visible: true, takeover: false })).seq
      await markActed(cur)
      return n
    })
    core.emit({ type: 'message', link_id: link.id })
    return seq
  }

  return {
    async resolve(key) {
      const link = await stores.links.findByKey(key)
      if (link?.status === 'active' && Date.parse(link.expires_at) <= core.clock.now().getTime()) return (await endLink(core, link.id, 'expired')) ?? link
      return link
    },

    async ask(link, req) {
      const r = await core.asks.create(link, req)
      await noteActed(link)
      return r
    },
    awaitAsk: (link, askId, waitMs, signal) => core.asks.await(link, askId, waitMs, signal),

    /**
     * 对方可见的代理话语：先过机密与路径脱敏（机密命中即换成固定文字，不再查违禁词），再过场景违禁词。
     * 违禁词第一次命中不发，向代理返回 422 要求改写；改写后仍命中发固定话术 T14 并告警。
     */
    async say(link, text) {
      const cur = await active(link)
      const safe = await core.scanText(cur, text)
      const hits = safe === T.T07 ? [] : core.forbiddenHits(cur, safe)
      if (hits.length === 0) {
        if (cur.rewrite_pending) await setRewritePending(cur.id, false)
        return { seq: await deliver(cur, safe, [], 'chat', true) }
      }
      await recordForbidden(stores, cur, 'say', hits, safe)
      // 与回合回复共用 link.rewrite_pending：第一次命中置标记并要求改写，之后仍命中发 T14 并清除标记。
      if (!cur.rewrite_pending) {
        await setRewritePending(cur.id, true)
        await core.alert('outbound_forbidden', cur.id, A.outboundForbidden(cur.label, hits, false))
        throw new ValidationError([A.rewriteRequest(hits)])
      }
      await setRewritePending(cur.id, false)
      await core.alert('outbound_forbidden', cur.id, A.outboundForbidden(cur.label, hits, true))
      return { seq: await deliver(cur, T.T14, [], 'chat', true) }
    },

    async sendFile(link, name, note, body) {
      const cur = await active(link)
      if ((await core.usage.checkUpload(cur, 0)) !== 'ok') { body.resume(); throw new TooLargeError(0) }
      const max = cur.limits.file_mb * MiB
      const clean = sanitizeFileName(name)
      // 文件名随文件发给对方，同样过出站扫描；命中（机密或路径被改写）就拒收，不改名发送。
      if ((await core.scanText(cur, clean)) !== clean) { body.resume(); throw new ValidationError(['文件名含不可外发的内容']) }
      const id = core.ids.fileId()
      let w: BodyWritten
      try { w = await storeBody(stores.files, cur, 'agent_to_client', id, clean, body, max) } catch (e) {
        if (e instanceof TooLargeError) await core.usage.checkUpload(cur, max + 1)
        if (e instanceof TransferError) await stores.events.append(cur.id, { kind: 'transfer_error', text: e.message.slice(0, 300) })
        throw e
      }
      if ((await core.usage.checkUpload(cur, w.bytes)) !== 'ok') { await rm(w.path, { force: true }); throw new TooLargeError(max) }
      const safeNote = note ? await core.scanText(cur, note) : ''
      try { await rejectForbidden(cur, '文件说明', safeNote) } catch (e) { await rm(w.path, { force: true }); throw e }
      await withLink(cur.id, async () => {
        const fresh = await active(cur)
        await stores.files.add(cur.id, { id, name: clean, bytes: w.bytes, sha256: w.sha256, direction: 'agent_to_client', ...(w.transfer ? { path: w.path } : {}), ...(safeNote ? { note: safeNote } : {}) })
        await stores.messages.append(cur.id, { role: 'agent', kind: 'file', text: safeNote, file_ids: [id], client_visible: true, takeover: false })
        await markActed(fresh)
      })
      core.emit({ type: 'message', link_id: cur.id })
      return { id, bytes: w.bytes, sha256: w.sha256 }
    },

    async registerArtifact(link, req: RegisterRequest) {
      const cur = await active(link)
      const at = core.clock.now().toISOString()
      await rejectForbidden(cur, '产物标题', await core.scanText(cur, req.title))
      await rejectForbidden(cur, '产物说明', await core.scanText(cur, req.note))
      if (req.kind === 'file') {
        const f = await stores.files.get(cur.id, req.file_id)
        if (!f || f.direction !== 'agent_to_client' || f.deleted_at) throw new ValidationError(['file_id 不是本链接发给对方的文件：' + req.file_id])
        const rec: ArtifactRecord = { id: core.ids.generic('art'), kind: 'file', title: req.title, note: req.note, registered_at: at, file_id: f.id }
        await withLink(cur.id, () => stores.artifacts.add(cur.id, rec))
        core.emit({ type: 'link_updated', link_id: cur.id })
        return { id: rec.id }
      }
      if (req.port !== cur.preview_port) throw new ValidationError(['port 必须等于本链接分配的预览端口 ' + cur.preview_port])
      if (req.path !== undefined) {
        const roots = [cur.workspace?.repo, cur.workspace?.preview].filter((x): x is string => !!x)
        if (!roots.some((r) => safeJoin(r, req.path!) !== null)) throw new ValidationError(['path 必须是工作区 repo 或 preview 目录内的相对路径'])
      }
      await core.hosted.ensure(cur)
      const reachable = await probePreview(req.port)
      const url = previewUrl(core.cfg(), cur, req.path)
      const id = await withLink(cur.id, async () => {
        const all = await stores.artifacts.list(cur.id)
        const same = all.find((a) => a.kind === 'preview' && a.port === req.port && a.path_rel === req.path)
        const patch = { title: req.title, note: req.note, url, port: req.port, reachable, last_probe_at: at, ...(req.path !== undefined ? { path_rel: req.path } : {}) }
        if (same) { await stores.artifacts.update(cur.id, same.id, (a) => { Object.assign(a, patch) }); return same.id }
        const rec: ArtifactRecord = { id: core.ids.generic('art'), kind: 'preview', registered_at: at, ...patch }
        await stores.artifacts.add(cur.id, rec)
        return rec.id
      })
      core.emit({ type: 'link_updated', link_id: cur.id })
      return { id, url, reachable }
    },

    postEvent: (link, ev) => core.external.post(link, ev),

    async runAction(link, name, input, signal) {
      await noteActed(link) // 动作一旦开跑就可能有宿主侧副作用，失败也算
      return core.actions.run(link, name, input, signal)
    },

    async setStatus(link, raw) {
      const lines = raw.flatMap((s) => s.split(/\r\n|[\r\n\u0085\u2028\u2029]/))
      while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
      const errors: string[] = []
      if (lines.length > STATUS_MAX_LINES) errors.push('进度最多 ' + STATUS_MAX_LINES + ' 行')
      if (Buffer.byteLength(lines.join('\n')) > STATUS_MAX_BYTES) errors.push('进度最多 ' + STATUS_MAX_BYTES + ' 字节')
      if (errors.length > 0) throw new ValidationError(errors)
      await withLink(link.id, async () => {
        await active(link)
        await stores.links.update(link.id, (l) => {
          if (lines.length > 0) l.progress = { lines, updated_at: core.clock.now().toISOString() }
          else delete l.progress
        })
      })
      core.emit({ type: 'link_updated', link_id: link.id })
      return { lines: lines.length }
    },

    async notice(link, text) {
      const cur = await active(link)
      const now = core.clock.now().getTime()
      if (!noticeLimiter.hit(cur.id, now)) throw new EngineError(429, 'too many notices')
      await core.alert('scenario_notice', cur.id, clip(text.replace(/\s+/g, ' ').trim(), NOTICE_MAX_CHARS))
      return { ok: true }
    },
  }
}
