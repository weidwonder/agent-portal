import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { renderEntry, type EntryTexts } from '../http/client/entry.js'
import { clientVars, renderTemplate } from './vars.js'
import type { ClientFacade, ClientFileRef, ClientFrom, ClientMessage, ClientState } from '../types/api.js'
import type { LinkRecord } from '../types/link.js'
import type { MessageRecord } from '../types/message.js'
import { HttpError, TooLargeError } from '../util/errors.js'
import { withLink } from '../util/mutex.js'
import { sanitizeFileName } from '../util/safepath.js'
import { copyInto, createNewFileInside } from '../util/safewrite.js'
import { storeBody, type BodyWritten } from '../store/transfer.js'
import { TransferError } from '../workspace/transfer.js'
import type { Core } from './context.js'

// 对方侧文字只来自存档里的消息与 guard/texts 的固定文字；本文件不写中文字面量（text-scan 会扫描）。
const MiB = 1024 * 1024
const HOST_MAX = 100
const UA_MAX = 200
const MAX_PARALLEL_UPLOADS = 3

/** 客户端门面（监听 A 的业务实现）：令牌解析、报到、发话、等待、文件往来、入口文档。 */
export function createClientFacade(core: Core): ClientFacade {
  const { stores } = core

  const iso = (): string => core.clock.now().toISOString()

  async function stateOf(link: LinkRecord): Promise<ClientState> {
    const cur = (await stores.links.get(link.id)) ?? link
    if (cur.paused) return 'paused'
    if ((await stores.asks.list(cur.id)).some((a) => a.status === 'pending' && a.origin === 'agent')) return 'waiting_admin'
    const turn = await stores.turn.get(cur.id)
    const queued = (await stores.queue.read(cur.id)).some((q) => q.status === 'pending')
    return turn.phase !== 'idle' || queued || cur.mode !== 'auto' ? 'working' : 'idle'
  }

  /** 对方可见的消息：自己的发话不回显，另一台电脑的发话是 peer，管理员与代理一律表现为 agent。 */
  async function visible(link: LinkRecord, after: number, limit: number, from?: ClientFrom): Promise<{ messages: ClientMessage[]; last_seq: number }> {
    const all = await stores.messages.readAll(link.id)
    const files = new Map((await stores.files.list(link.id)).map((f) => [f.id, f]))
    const out: ClientMessage[] = []
    for (const m of all) {
      if (m.seq <= after || !m.client_visible || m.kind === 'sync') continue
      if (m.role === 'client' && (!from || m.from_ip === from.ip)) continue
      const refs: ClientFileRef[] = []
      for (const id of m.file_ids) { const f = files.get(id); if (f) refs.push({ id: f.id, name: f.name, bytes: f.bytes }) }
      out.push({ seq: m.seq, ts: m.ts, role: roleOf(m), text: m.text, files: refs })
      if (out.length >= limit) break
    }
    return { messages: out, last_seq: out.length ? out[out.length - 1].seq : after }
  }
  const roleOf = (m: MessageRecord): ClientMessage['role'] => (m.role === 'client' ? 'peer' : m.role === 'system' ? 'system' : 'agent')

  async function entryTexts(link: LinkRecord): Promise<EntryTexts> {
    const m = core.scenarios().get(link.scenario)
    return {
      protocol: core.coreTexts.clientProtocolTpl,
      humanPage: core.coreTexts.clientHumanTpl,
      titleLine: m?.title ?? '',
      scenarioHints: m ? renderTemplate(await core.scenarioText(m.name, 'client.md'), clientVars(core, link, m)).trim() : '',
    }
  }

  const uploading = new Map<string, number>()

  async function doUpload(cur: LinkRecord, name: string, body: NodeJS.ReadableStream): Promise<{ id: string; name: string; bytes: number; dup_of?: string }> {
    if ((await core.usage.checkUpload(cur, 0)) !== 'ok') { body.resume(); throw new TooLargeError(0) }
    const max = cur.limits.file_mb * MiB
    const fileId = core.ids.fileId()
    const clean = sanitizeFileName(name)
    let written: BodyWritten
    try { written = await storeBody(stores.files, cur, 'client_to_agent', fileId, clean, body, max) } catch (e) {
      if (e instanceof TooLargeError) await core.usage.checkUpload(cur, max + 1)
      if (e instanceof TransferError) await stores.events.append(cur.id, { kind: 'transfer_error', text: e.message.slice(0, 300) })
      throw e
    }
    if ((await core.usage.checkUpload(cur, written.bytes)) !== 'ok') {
      await rm(written.path, { force: true })
      throw new TooLargeError(max)
    }
    return withLink(cur.id, async () => {
      const incoming = (await stores.files.list(cur.id)).filter((f) => f.direction === 'client_to_agent')
      // 往来文件在 transfer 目录时，只和同在 transfer 目录里的记录比对重复；重复的内容不再存第二份，记录指向已有本体。
      const dup = incoming.find((f) => !f.deleted_at && f.sha256 === written.sha256 && (!written.transfer || !!f.path))
      let workspacePath = dup?.workspace_path
      let path: string | undefined
      if (written.transfer) {
        if (dup) await rm(written.path, { force: true })
        path = dup ? dup.path : written.path
      }
      const inbox = cur.workspace?.inbox
      if (!dup && inbox && !written.transfer) {
        // 收件目录在代理可写区：只往真实目录里新建文件，不覆盖、不跟随链接。
        const root = cur.workspace?.root ?? join(inbox, '..')
        workspacePath = await createNewFileInside(inbox, root, (n) => String(incoming.length + n).padStart(4, '0') + '-' + clean, (fh) => copyInto(written.path, fh))
      }
      await stores.files.add(cur.id, {
        id: fileId, name: clean, bytes: written.bytes, sha256: written.sha256, direction: 'client_to_agent',
        ...(dup ? { dup_of: dup.id } : {}), ...(workspacePath ? { workspace_path: workspacePath } : {}), ...(path ? { path } : {}),
      })
      core.emit({ type: 'link_updated', link_id: cur.id })
      return { id: fileId, name: clean, bytes: written.bytes, ...(dup ? { dup_of: dup.id } : {}) }
    })
  }

  return {
    async resolve(token, ip) {
      const r = await core.ipguard.resolveClient(token, ip, true)
      if ('link' in r) return r
      if (r.error === 403) {
        const l = await stores.links.findByToken(token)
        return { error: 403, ...(l?.self_test ? { self_test: true } : {}) }
      }
      return r
    },

    resolvePreview: (key, ip) => core.ipguard.resolvePreview(key, ip),

    async noteRequest(link, ip, headers, entry, meta) {
      if (entry) {
        const { cookie: _c, authorization: _a, ...kept } = headers
        await stores.requests.append(link.id, {
          ip, method: 'GET', path: meta?.path ?? '/l/<token>', headers: kept, ...(meta ? { verdict: meta.verdict } : {}),
        })
        return
      }
      await core.ipguard.resolveClient(link.token, ip, false) // 登记来源 IP；新 IP 通知在其中
      const now = iso()
      let first = false
      await withLink(link.id, () => stores.links.update(link.id, (l) => {
        first = l.client.first_seen === undefined
        l.client.first_seen ??= now
        l.client.last_seen = now
        l.client.ip ??= ip
        if (l.client.user_agent === undefined && headers['user-agent']) l.client.user_agent = headers['user-agent'].slice(0, UA_MAX)
      }))
      if (first) core.emit({ type: 'link_updated', link_id: link.id })
    },

    async hello(link, hostName) {
      const host = hostName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, HOST_MAX)
      if (!host) return
      await withLink(link.id, () => stores.links.update(link.id, (l) => { l.client.host_name = host }))
      core.emit({ type: 'link_updated', link_id: link.id })
    },

    async say(link, text, fileIds, from) {
      const seq = await withLink(link.id, async () => {
        const cur = await stores.links.get(link.id)
        if (!cur || cur.status !== 'active') throw new HttpError(410, 'link not active')
        const known = await stores.files.list(cur.id)
        for (const id of fileIds) {
          const f = known.find((x) => x.id === id)
          if (!f || f.direction !== 'client_to_agent' || f.deleted_at) throw new HttpError(400, 'unknown file id')
        }
        const manual = cur.mode === 'manual'
        const msg = await stores.messages.append(cur.id, {
          role: 'client', kind: 'chat', text, file_ids: fileIds, client_visible: true, takeover: manual,
          ...(from ? { from_ip: from.ip } : {}), ...(cur.client.host_name ? { from_host: cur.client.host_name } : {}),
        })
        // 接管期间对方的话只存档，不进给代理的队列；交还时由同步消息带上。
        if (!manual) {
          await stores.queue.add(cur.id, { id: core.ids.generic('q'), ts: msg.ts, kind: 'chat', text, file_ids: fileIds, msg_seq: msg.seq, deliver_reply: true, status: 'pending' })
        }
        return msg.seq
      })
      core.emit({ type: 'message', link_id: link.id })
      await core.turns.onClientMessage(link.id)
      return { seq }
    },

    async wait(link, after, timeoutMs, signal, from) {
      let poked = false
      let wake: (() => void) | null = null
      const off = core.subscribe((e) => {
        if ((e.type === 'message' || e.type === 'link_updated') && e.link_id === link.id) { poked = true; wake?.() }
      })
      let timedOut = false
      const cancelTimer = core.clock.setTimer(() => { timedOut = true; wake?.() }, timeoutMs)
      const onAbort = (): void => { timedOut = true; wake?.() }
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        for (;;) {
          poked = false
          const r = await visible(link, after, 200, from)
          if (r.messages.length > 0) return { ...r, state: await stateOf(link) }
          if (timedOut || signal.aborted) return { messages: [], last_seq: after, state: await stateOf(link) }
          if (!poked) await new Promise<void>((resolve) => { wake = resolve; if (poked || timedOut) resolve() })
          wake = null
        }
      } finally { off(); cancelTimer(); signal.removeEventListener('abort', onAbort) }
    },

    messages: (link, after, limit, from) => visible(link, after, limit, from),

    async upload(link, name, body) {
      const cur = await stores.links.get(link.id)
      if (!cur || cur.status !== 'active') { body.resume(); throw new HttpError(410, 'link not active') }
      // 同一链接同时进行的上传有上限：额度检查先于写盘，并发请求会各自通过检查再一起写满。
      if ((uploading.get(cur.id) ?? 0) >= MAX_PARALLEL_UPLOADS) { body.resume(); throw new HttpError(429, 'too many uploads') }
      uploading.set(cur.id, (uploading.get(cur.id) ?? 0) + 1)
      try { return await doUpload(cur, name, body) } finally { uploading.set(cur.id, (uploading.get(cur.id) ?? 1) - 1) }
    },

    async file(link, fileId) {
      const rec = await stores.files.get(link.id, fileId)
      if (!rec || rec.direction !== 'agent_to_client') throw new HttpError(404, 'file not found')
      if (rec.deleted_at) throw new HttpError(410, 'file deleted')
      const path = stores.files.bodyPath(link.id, rec)
      const st = await stat(path).catch(() => null)
      if (!st) throw new HttpError(410, 'file missing')
      return { path, name: rec.name, bytes: st.size }
    },

    async entryDocument(link, kind) {
      return renderEntry(link, kind, await entryTexts(link), core.cfg())
    },
  }
}
