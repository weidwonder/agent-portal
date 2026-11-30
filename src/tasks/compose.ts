import { createHash } from 'node:crypto'
import { basename, relative } from 'node:path'
import type { LinkRecord } from '../types/link.js'
import type { FileRecord, QueueItem } from '../types/message.js'
import type { ScenarioManifest } from '../types/scenario.js'

/** composeBatch 的附加输入：条目附件的文件记录，用来写出相对路径与重复提示。缺记录的附件只写文件编号。 */
export interface ComposeContext { files?: FileRecord[] }

// 行首可有空白与零宽字符；括号含半角、全角与方头括号；括号后可有空白与零宽字符。
const INVISIBLE = '\\s\\u00ad\\u200b-\\u200f\\u2060\\ufeff'
const ENVELOPE_HEAD = new RegExp('^([' + INVISIBLE + ']*)[[［【](?=[' + INVISIBLE + ']*(?:对方|管理员|系统))')
const pad = (n: number): string => String(n).padStart(2, '0')
const hhmm = (iso: string): string => {
  const d = new Date(iso)
  return pad(d.getHours()) + ':' + pad(d.getMinutes())
}

/**
 * 信封防伪（eng-spec §4.2）：进入信封前，每行去前导空白后以「[」或「［」开头且紧接「对方」「管理员」「系统」的，
 * 行首括号改写为「〔」；文字里出现本链接暗号的，整串替换为「****」。没有这一步，对方可以伪造带暗号以外的信封行冒充管理员或系统。
 * 对象：对方文字、外部事件文字、文件名。
 */
export function neutralizeEnvelope(text: string, tag: string): string {
  const lines = text.split(/\r\n|[\r\n\u0085\u2028\u2029]/).map((line) => line.replace(ENVELOPE_HEAD, '$1〔'))
  const out = lines.join('\n')
  if (!tag) return out
  // 暗号的字符之间允许夹零宽字符，插进去也抹得掉。
  const pattern = Array.from(tag).map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\u00ad\\u200b-\\u200f\\u2060\\ufeff]*')
  return out.replace(new RegExp(pattern, 'gi'), '****')
}

/** 已由外部事件与交还模块写成完整信封的条目（以「[系统·暗号」开头）原样放行，否则补一个系统信封头。 */
const isSystemEnvelope = (text: string, tag: string): boolean => text.startsWith('[系统·' + tag)

/**
 * 附件目录相对代理真实工作目录的前缀：git-clone 的工作目录是 repo（前缀 ../inbox），empty-dir 的工作目录是工作区根（前缀 inbox）。
 * 链接没有工作区记录时按 git-clone 的布局。
 */
function inboxPrefix(link: LinkRecord): string {
  const ws = link.workspace
  if (!ws) return '../inbox'
  return relative(ws.repo ?? ws.root, ws.inbox) || '.'
}

function attachmentLines(head: string, item: QueueItem, link: LinkRecord, files: Map<string, FileRecord>): string[] {
  return item.file_ids.map((id) => {
    const rec = files.get(id)
    if (!rec) return head + '（附件）' + neutralizeEnvelope(id, link.envelope_tag)
    // 往来文件在 transfer 目录时给绝对路径（在工作区之外、只读）；否则是相对工作目录的 inbox 路径。
    const path = rec.path && link.workspace?.transfer ? rec.path : inboxPrefix(link) + '/' + basename(rec.workspace_path ?? rec.name)
    let line = head + '（附件）' + neutralizeEnvelope(path, link.envelope_tag)
    if (rec.dup_of) {
      const dup = files.get(rec.dup_of)
      const n = dup?.workspace_path ? /(\d+)-/.exec(basename(dup.workspace_path))?.[1] : undefined
      line += n !== undefined ? '（与第 ' + Number(n) + ' 条相同）' : '（与已有文件相同）'
    }
    return line
  })
}

function renderItem(link: LinkRecord, item: QueueItem, files: Map<string, FileRecord>): string {
  const tag = link.envelope_tag
  const time = hhmm(item.ts)
  if (item.kind === 'external_event') {
    return isSystemEnvelope(item.text, tag) ? item.text : '[系统·' + tag + ' · 外部事件] ' + item.text
  }
  if (item.kind === 'sync') {
    return isSystemEnvelope(item.text, tag) ? item.text : '[系统·' + tag + ' · 管理员接管期间的往来，仅同步，回复不会转给对方] ' + item.text
  }
  const head = item.kind === 'admin_say'
    ? '[管理员插话·' + tag + ' ' + time + ' · 对方也已看到，不要重复] '
    : '[对方·' + tag + ' ' + time + '] '
  const lines: string[] = []
  if (item.text.trim()) lines.push(head + neutralizeEnvelope(item.text, tag))
  lines.push(...attachmentLines(head, item, link, files))
  return lines.join('\n')
}

/**
 * 把队列里的待发条目合成一次发送的文本（eng-spec §4.1、§4.2）。
 * 条目按 ts 升序（同时刻保持入队顺序），每条带信封，条目间空行分隔。
 * batch_id 只由条目编号决定：同一批条目重新合成得到同一个批次号，重发时靠它认出是同一批。
 * deliver_reply：任一条目为 true；批次里 sync 与别的条目并存时整批为 true。
 */
export function composeBatch(link: LinkRecord, items: QueueItem[], ctx: ComposeContext = {}): { text: string; batch_id: string; deliver_reply: boolean } {
  const files = new Map((ctx.files ?? []).map((f) => [f.id, f]))
  const sorted = items.map((it, i) => ({ it, i })).sort((a, b) => a.it.ts.localeCompare(b.it.ts) || a.i - b.i).map((x) => x.it)
  const text = sorted.map((it) => renderItem(link, it, files)).join('\n\n')
  const batch_id = 'b_' + createHash('sha256').update(sorted.map((it) => it.id).join(',')).digest('hex').slice(0, 8)
  const hasSync = sorted.some((it) => it.kind === 'sync')
  const deliver_reply = sorted.some((it) => it.deliver_reply) || (hasSync && sorted.length > 1)
  return { text, batch_id, deliver_reply }
}

/**
 * 任务书 = 通用说明（渲染后，含暗号）+ 场景 instruction（渲染后）+ 首批消息。守则不进任务书。
 * 渲染由调用方完成；这里只按固定顺序拼接，段间空行分隔，缺省的 instruction 跳过。
 */
export function composeTask(_link: LinkRecord, _m: ScenarioManifest, firstBatch: string, texts: { preamble: string; instruction?: string }): string {
  return [texts.preamble, texts.instruction, firstBatch].filter((s): s is string => !!s && s.length > 0).join('\n\n')
}
