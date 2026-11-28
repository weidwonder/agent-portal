import type { Exec } from '../runner/dwc.js'

/** 一条系统通知：标题与正文都已是给人看的文字，发出前再经 sanitize 清洗。 */
export interface SystemNotice { title: string; body: string }
/** sent 已交给系统；disabled 配置关闭；unsupported 不是 macOS；failed osascript 起不来或非零退出（原因已写 events.log）。 */
export type SystemNotifyResult = 'sent' | 'disabled' | 'unsupported' | 'failed'
export interface SystemNotifier { notify(n: SystemNotice): Promise<SystemNotifyResult> }

export interface SystemNotifierDeps {
  /** 配置开关（notify.system）；每次发送时读取，重载配置后立即生效。 */
  enabled(): boolean
  platform: string
  exec: Exec
  /** 失败原因写 events.log；本身出错也不外抛。 */
  logFailure(text: string): Promise<void>
}

export const OSASCRIPT = '/usr/bin/osascript'
/**
 * 固定脚本：标题与正文只经 argv 传入，MUST NOT 拼进脚本字符串（否则正文里的引号、反斜杠会变成脚本代码）。
 * 求助原因与告警文字来自代理或对方，不可信。
 */
export const NOTIFY_SCRIPT = [
  'on run argv',
  'display notification (item 2 of argv) with title (item 1 of argv)',
  'end run',
]

const TITLE_MAX = 40
const BODY_MAX = 140

/** 去控制字符与换行、链接与长随机串（令牌、代理密钥、口令哈希）改为占位，再截断；不以 - 开头，免被 osascript 当选项。 */
export function sanitize(text: string, max: number): string {
  let s = text
    .replace(/https?:\/\/\S+/gi, '[链接]')
    .replace(/\/l\/[A-Za-z0-9]{8,}\S*/g, '[链接]')
    .replace(/scrypt\$\S+/g, '[已隐藏]')
    .replace(/[A-Za-z0-9_+/=-]{20,}/g, '[已隐藏]')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(s)
  if (chars.length > max) s = chars.slice(0, max - 1).join('') + '…'
  return s.startsWith('-') ? ' ' + s : s
}

export function createSystemNotifier(deps: SystemNotifierDeps): SystemNotifier {
  const fail = async (text: string): Promise<'failed'> => {
    try { await deps.logFailure(text) } catch { /* 日志写不进去也不影响主流程 */ }
    return 'failed'
  }
  return {
    async notify(n) {
      if (deps.platform !== 'darwin') return 'unsupported'
      if (!deps.enabled()) return 'disabled'
      const argv = [OSASCRIPT, ...NOTIFY_SCRIPT.flatMap((l) => ['-e', l]), sanitize(n.title, TITLE_MAX) || 'agent-portal', sanitize(n.body, BODY_MAX) || ' ']
      try {
        const r = await deps.exec(argv, { timeoutMs: 10_000 })
        if (r.exitCode !== 0) return await fail('系统通知失败：osascript 退出码 ' + r.exitCode + '（' + sanitize(r.stderr, 100) + '）')
        return 'sent'
      } catch (e) {
        return await fail('系统通知失败：' + sanitize(e instanceof Error ? e.message : String(e), 100))
      }
    },
  }
}
