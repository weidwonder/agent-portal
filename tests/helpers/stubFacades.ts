import { createHash } from 'node:crypto'
import type { AdminFacade, AgentFacade, ClientFacade, ClientMessage, LinkRow } from '../../src/types/api.js'
import type { AskRecord } from '../../src/types/ask.js'
import type { PortalEvent } from '../../src/types/events.js'
import type { LinkRecord } from '../../src/types/link.js'
import type { MessageRecord } from '../../src/types/message.js'

/** 三个桩门面共享的内存世界；S6/S7/S8 测路由时用它代替真实引擎。 */
export interface StubWorld {
  links: LinkRecord[]
  messages: Map<string, MessageRecord[]>
  asks: AskRecord[]
  listeners: Set<(e: PortalEvent) => void>
  calls: string[] // 按顺序记录被调用的门面方法名
}

export function createStubWorld(init: { links?: LinkRecord[] } = {}): StubWorld {
  return { links: init.links ?? [], messages: new Map(), asks: [], listeners: new Set(), calls: [] }
}

function push(w: StubWorld, id: string, role: MessageRecord['role'], text: string, fileIds: string[] = []): number {
  const list = w.messages.get(id) ?? []
  const seq = list.length + 1
  list.push({ seq, ts: new Date(0).toISOString(), role, kind: 'chat', text, file_ids: fileIds, client_visible: role !== 'system', takeover: false })
  w.messages.set(id, list)
  return seq
}

const toClient = (m: MessageRecord): ClientMessage => ({
  seq: m.seq, ts: m.ts, role: m.role === 'client' ? 'peer' : m.role === 'admin' ? 'agent' : m.role, text: m.text, files: [],
})

export function stubClientFacade(w: StubWorld = createStubWorld()): ClientFacade {
  const visible = (id: string, after: number): MessageRecord[] =>
    (w.messages.get(id) ?? []).filter((m) => m.seq > after && m.client_visible && m.role !== 'client')
  return {
    async resolve(token) {
      w.calls.push('client.resolve')
      const link = w.links.find((l) => l.token === token)
      return link ? { link } : { error: 401 }
    },
    async resolvePreview(key) {
      w.calls.push('client.resolvePreview')
      const link = w.links.find((l) => l.preview_key === key)
      return link ? { link } : { error: 404 }
    },
    async noteRequest() { w.calls.push('client.noteRequest') },
    async hello(link, hostName) { w.calls.push('client.hello'); link.client.host_name = hostName },
    async say(link, text, fileIds) { w.calls.push('client.say'); return { seq: push(w, link.id, 'client', text, fileIds) } },
    async wait(link, after) {
      w.calls.push('client.wait')
      const ms = visible(link.id, after)
      if (ms.length === 0) return null // 桩不真等：没有新消息就当超时
      return { messages: ms.map(toClient), last_seq: ms[ms.length - 1].seq, state: 'idle' }
    },
    async messages(link, after, limit) {
      w.calls.push('client.messages')
      const ms = visible(link.id, after).slice(0, limit)
      return { messages: ms.map(toClient), last_seq: ms.length ? ms[ms.length - 1].seq : after }
    },
    async upload(_link, name, body) {
      w.calls.push('client.upload')
      let bytes = 0
      for await (const c of body as AsyncIterable<Buffer>) bytes += c.length
      return { id: 'f_00000001', name, bytes }
    },
    async file() { throw new Error('stub: no files') },
    async entryDocument(_link, kind) { w.calls.push('client.entryDocument'); return kind === 'md' ? '# stub' : '<p>stub</p>' },
  }
}

export function stubAgentFacade(w: StubWorld = createStubWorld()): AgentFacade {
  return {
    async resolve(key) { w.calls.push('agent.resolve'); return w.links.find((l) => l.agent_key === key) ?? null },
    async ask(link, req) {
      w.calls.push('agent.ask')
      const id = 'ask_' + (w.asks.length + 1)
      w.asks.push({ ...req, id, ts: new Date(0).toISOString(), status: 'pending', hold_text: '稍等', origin: 'agent' })
      void link
      return { ask_id: id, hold_sent: true }
    },
    async awaitAsk(_link, askId) {
      w.calls.push('agent.awaitAsk')
      const a = w.asks.find((x) => x.id === askId)
      if (!a || a.status === 'pending') return { status: 'pending' }
      return a.status === 'answered' ? { status: 'answered', answers: a.answers ?? [], client_messages: [] } : { status: 'cancelled', reason: a.cancelled_reason ?? 'takeover' }
    },
    async say(link, text) { w.calls.push('agent.say'); return { seq: push(w, link.id, 'agent', text) } },
    async sendFile(_link, _name, _note, body) {
      w.calls.push('agent.sendFile')
      const h = createHash('sha256'); let bytes = 0
      for await (const c of body as AsyncIterable<Buffer>) { bytes += c.length; h.update(c) }
      return { id: 'f_00000002', bytes, sha256: h.digest('hex') }
    },
    async registerArtifact() { w.calls.push('agent.registerArtifact'); return { id: 'art_1', reachable: true } },
    async postEvent() { w.calls.push('agent.postEvent'); return { queued: true, merged: false } },
    async runAction() { w.calls.push('agent.runAction'); return { exit_code: 0, output: 'ok' } },
    async setStatus(_link, lines) { w.calls.push('agent.setStatus'); return { lines: lines.length } },
    async notice() { w.calls.push('agent.notice'); return { ok: true as const } },
  }
}

export function stubAdminFacade(w: StubWorld = createStubWorld()): AdminFacade {
  const emit = (e: PortalEvent): void => { for (const f of w.listeners) f(e) }
  const find = (id: string): LinkRecord => {
    const l = w.links.find((x) => x.id === id)
    if (!l) throw new Error('stub: no link ' + id)
    return l
  }
  const row = (l: LinkRecord): LinkRow => ({
    id: l.id, label: l.label, client: { ip: l.client.ip, host_name: l.client.host_name }, ip_lock: l.ip_lock,
    scenario: l.scenario, params: l.params, chat_status: 'wait', agent_status: 'not_started', agent_info: {}, status: l.status, created_at: l.created_at, last_activity: l.client.last_seen,
    expires_in_days: 7, self_test: l.self_test, mode: l.mode, paused: l.paused, queued: false, url: 'http://stub.example/l/' + l.token,
  })
  return {
    async scenarios() { return [] },
    async scenarioOptions() { return [] },
    async listDirs() { return { path: null, git: false, crumbs: [], entries: [], truncated: false } },
    async createLink() { throw new Error('stub: createLink not implemented') },
    async listLinks() { w.calls.push('admin.listLinks'); return w.links.map(row) },
    async linkDetail(id) {
      const link = find(id)
      return {
        link, messages: w.messages.get(id) ?? [], session: { turns: 0, resumes: 0, running_ms: 0, runner_failed: false },
        artifacts: [], files: [], files_dir: '/stub/data/links/' + id + '/files', asks: w.asks, chat_status: 'wait', agent_status: 'not_started', agent_info: {}, queued: false, url: 'http://stub.example/l/' + link.token,
        actions: { extend: true, restore: false, revoke: true, retry_prepare: false, unpause: false, takeover: true, cancel_takeover: false, release: false, ip_lock: true, merge_back: false, purge: false },
      }
    },
    async extend() { w.calls.push('admin.extend') },
    async revoke() { w.calls.push('admin.revoke') },
    async retryPrepare() { w.calls.push('admin.retryPrepare') },
    async purge(id) { w.calls.push('admin.purge:' + id) },
    async purgeEnded(statuses, ids) { w.calls.push('admin.purgeEnded:' + statuses.join(',') + ':' + (ids ?? []).join(',')); return { deleted: [], failed: [] } },
    async setIpLock(id, locked) { w.calls.push('admin.setIpLock'); find(id).ip_lock.locked = locked },
    async adminSay(id, text) { w.calls.push('admin.adminSay'); push(w, id, 'admin', text); emit({ type: 'message', link_id: id }) },
    async takeover() { w.calls.push('admin.takeover') },
    async cancelTakeover() { w.calls.push('admin.cancelTakeover') },
    async releasePreview() { return { summary: '', count: 0 } },
    async release() { w.calls.push('admin.release') },
    async asks(status) { return w.asks.filter((a) => (status === 'pending') === (a.status === 'pending')).map((a) => ({ ...a, link_id: w.links[0]?.id ?? '', link_label: w.links[0]?.label ?? '', link_params: w.links[0]?.params ?? {} })) },
    async answerAsk(askId, answers) {
      w.calls.push('admin.answerAsk')
      const a = w.asks.find((x) => x.id === askId)
      if (a) { a.status = 'answered'; a.answers = answers }
    },
    async restore() { w.calls.push('admin.restore') },
    async deleteFile() { w.calls.push('admin.deleteFile') },
    async deleteAllFiles() { w.calls.push('admin.deleteAllFiles') },
    async mergePreview() { return { files: [], commits_hint: 0, target_branch: 'portal/stub', digest: 'stub' } },
    async mergeBack() { return { branch: 'portal/stub' } },
    async settings() { return {} },
    async updateSettings(s) { return s },
    subscribe(fn) { w.listeners.add(fn); return () => { w.listeners.delete(fn) } },
  }
}
