import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Stores } from '../store/index.js'
import type { AskRecord } from '../types/ask.js'
import type { LinkRecord, UsageLimit } from '../types/link.js'
import { type Clock, localDate } from '../util/clock.js'
import { withLink } from '../util/mutex.js'
import type { Alerter } from './lifecycle.js'

const MiB = 1024 * 1024

export interface UsageGuard {
  /**
   * 回合结束时调用：累计当日回合数，检查回合数与磁盘占用，超限则暂停。
   * MUST 在链接锁之外调用——暂停时要创建系统求助，求助引擎自己会取链接锁。
   */
  afterTurn(link: LinkRecord): Promise<void>
  /** 上传与 send-file 开始前按声明长度判定：单文件、往来总量与收件文件数。返回非 ok 时已暂停该链接，调用方回 413。 */
  checkUpload(link: LinkRecord, bytes: number): Promise<'ok' | 'file_size' | 'exchange_total'>
}

export interface UsageDeps {
  stores: Stores
  clock: Clock
  config: { limits: { inbox_files: number } }
  /** 创建 origin='system' 的求助（题目固定，不对对方发等待语）。 */
  createSystemAsk(link: LinkRecord, action: NonNullable<AskRecord['system_action']>): Promise<AskRecord>
  alert: Alerter
}

const REASON_TEXT: Record<UsageLimit, string> = {
  daily_turns: '当日回合数已用尽', disk: '工作区磁盘占用超限', file_size: '单个文件超过大小上限', exchange_total: '往来文件总量或数量超限',
}

/** 目录下普通文件的总字节数；符号链接既不跟随也不计，避免把工作区外的内容算进占用。 */
async function dirSize(dir: string): Promise<number> {
  let total = 0
  for (const name of await readdir(dir)) {
    const st = await lstat(join(dir, name))
    if (st.isDirectory()) total += await dirSize(join(dir, name))
    else if (st.isFile()) total += st.size
  }
  return total
}

export function createUsageGuard(d: UsageDeps): UsageGuard {
  const { stores } = d

  /** 先在锁内占位 paused，其他调度立刻看到暂停；再在锁外建系统求助并回填 ask_id。已暂停返回 false。 */
  async function pause(link: LinkRecord, reason: UsageLimit): Promise<boolean> {
    const at = d.clock.now().toISOString()
    const claimed = await withLink(link.id, async () => {
      const cur = await stores.links.get(link.id)
      if (!cur || cur.paused) return false
      await stores.links.update(link.id, (l) => { l.paused = { reason, at, ask_id: '' } })
      return true
    })
    if (!claimed) return false
    try {
      const ask = await d.createSystemAsk(link, { kind: 'usage_pause', link_id: link.id, limit: reason })
      await withLink(link.id, () => stores.links.update(link.id, (l) => { if (l.paused) l.paused.ask_id = ask.id }))
    } catch (e) {
      await withLink(link.id, () => stores.links.update(link.id, (l) => { delete l.paused }))
      throw e
    }
    const u = await stores.usage.get(link.id)
    await stores.usage.save(link.id, { ...u, paused_reason: reason })
    await d.alert('usage_paused', link.id, '链接已暂停：' + REASON_TEXT[reason])
    return true
  }

  return {
    async afterTurn(link) {
      const cur = (await stores.links.get(link.id)) ?? link
      const today = localDate(d.clock.now())
      const u = await stores.usage.get(link.id)
      const next = u.date === today ? { ...u } : { ...u, date: today, turns: 0 }
      next.turns += 1
      await stores.usage.save(link.id, next)
      if (cur.paused) return
      if (next.turns >= cur.limits.daily_turns) { await pause(cur, 'daily_turns'); return }
      const root = cur.workspace?.root
      if (!root) return
      let bytes: number
      try { bytes = await dirSize(root) } catch (e) {
        await stores.events.append(link.id, { kind: 'usage_disk_unknown', text: '磁盘占用计算失败，按未超限处理：' + (e as Error).message })
        return
      }
      if (bytes > cur.limits.disk_mb * MiB) await pause(cur, 'disk')
    },

    async checkUpload(link, bytes) {
      const cur = (await stores.links.get(link.id)) ?? link
      if (bytes > cur.limits.file_mb * MiB) { await pause(cur, 'file_size'); return 'file_size' }
      const live = (await stores.files.list(link.id)).filter((f) => !f.deleted_at)
      const total = live.reduce((n, f) => n + f.bytes, 0)
      const inboxCount = live.filter((f) => f.direction === 'client_to_agent').length
      if (total + bytes > cur.limits.exchange_mb * MiB || inboxCount >= d.config.limits.inbox_files) {
        await pause(cur, 'exchange_total'); return 'exchange_total'
      }
      return 'ok'
    },
  }
}
