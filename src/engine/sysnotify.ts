import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import type { Exec } from '../runner/dwc.js'
import type { HostPort } from '../types/config.js'

/**
 * 一条系统通知：标题与正文都已是给人看的文字，发出前再经 sanitize 清洗。
 * group 与 linkId 决定 terminal-notifier 的同类替换分组与点击打开的管理台位置；osascript 用不上。
 */
export interface SystemNotice {
  title: string
  body: string
  /** 分组名：help、link、test 或 alert.<告警码>；不合 [a-z_] 段的按 misc。 */
  group: string
  /** 相关链接；格式不符（见 NOTICE_LINK_ID）时当作没有，点击打开管理台首页。 */
  linkId?: string
  /** 点击打开求助收件箱（求助在那里答，管理台没有单条求助的页面）；不看 linkId。 */
  inbox?: boolean
}
/** sent 已交给系统；disabled 配置关闭；unsupported 不是 macOS；failed 通知器起不来或非零退出（原因已写 events.log）。 */
export type SystemNotifyResult = 'sent' | 'disabled' | 'unsupported' | 'failed'
export interface SystemNotifier { notify(n: SystemNotice): Promise<SystemNotifyResult> }

export interface SystemNotifierDeps {
  /** 配置开关（notify.system）；每次发送时读取，重载配置后立即生效。 */
  enabled(): boolean
  /** 配置 notify.notifier_path：terminal-notifier 的绝对路径，空串表示按 NOTIFIER_CANDIDATES 自动探测；每次发送时读取。 */
  notifierPath(): string
  /** 管理台根地址（adminBaseUrl 的结果），点击通知打开它下面的页面。 */
  adminUrl(): string
  platform: string
  exec: Exec
  /** 路径是否为可执行的普通文件；缺省查文件系统，测试换成替身。 */
  isExecutable?: (path: string) => Promise<boolean>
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
/** notify.notifier_path 为空时按序探测的 terminal-notifier 位置（Apple 芯片与 Intel 的 Homebrew）。 */
export const NOTIFIER_CANDIDATES = ['/opt/homebrew/bin/terminal-notifier', '/usr/local/bin/terminal-notifier']
/** 门户生成的链接编号格式（util/ids.ts 的 linkId，比 store/paths.ts 收得严）；只有合格的编号才拼进点击地址与分组名。 */
const NOTICE_LINK_ID = /^lk_[0-9a-f]{8}$/
const GROUP = /^[a-z_]+(?:\.[a-z_]+)?$/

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

/**
 * terminal-notifier 经 NSUserDefaults 读参数：以 - 开头的参数被当成选项名，参数值按旧式 plist 解析
 * （以 ( { < " ' 开头会变成数组、字典、数据或去掉引号，/ 开头可能被当成注释跳过，[ 开头它的文档要求转义），
 * 以 \ 开头的值还会被它剥掉一个反斜杠。不是字符串或为空时它报错退出，通知就丢了。
 * 所以首字符（去掉 sanitize 加的前导空格后）落在这些字符里时换成对应的全角字符，空串用 fallback。
 */
const LEADING: Record<string, string> = { '-': '－', '[': '［', '(': '（', '{': '｛', '<': '＜', '"': '＂', "'": '＇', '\\': '＼', '/': '／' }
export function notifierText(text: string, max: number, fallback: string): string {
  const s = sanitize(text, max).trimStart()
  if (s === '') return fallback
  const head = LEADING[s[0]]
  return head ? head + s.slice(1) : s
}

/** 管理台根地址：listen.admin 只能是回环（配置校验），IPv6 加方括号；管理接口只认 127.0.0.1、localhost、[::1] 这三种 Host。 */
export function adminBaseUrl(listen: HostPort): string {
  const host = listen.host.includes(':') ? '[' + listen.host + ']' : listen.host
  return 'http://' + host + ':' + listen.port + '/admin/'
}

/** 点击打开的地址（管理台前端路由）：求助到收件箱 #/inbox；有合格链接编号时到该链接详情 #/links/<编号>；否则管理台首页。 */
export function clickUrl(adminUrl: string, n: Pick<SystemNotice, 'linkId' | 'inbox'>): string {
  if (n.inbox) return adminUrl + '#/inbox'
  return n.linkId && NOTICE_LINK_ID.test(n.linkId) ? adminUrl + '#/links/' + n.linkId : adminUrl
}

/** terminal-notifier 的分组：同组新通知替换旧通知，免得同一条链接或同一类告警刷屏。 */
export function notifierGroup(n: SystemNotice): string {
  const g = GROUP.test(n.group) ? n.group : 'misc'
  return 'agent-portal.' + g + (n.linkId && NOTICE_LINK_ID.test(n.linkId) ? '.' + n.linkId : '')
}

const defaultIsExecutable = async (p: string): Promise<boolean> => {
  try { await access(p, constants.X_OK); return (await stat(p)).isFile() } catch { return false }
}

export function createSystemNotifier(deps: SystemNotifierDeps): SystemNotifier {
  const isExecutable = deps.isExecutable ?? defaultIsExecutable
  /** 配置的路径不可执行时每个路径只记一次，免得每条通知都写一行。 */
  const warned = new Set<string>()
  const log = async (text: string): Promise<void> => {
    try { await deps.logFailure(text) } catch { /* 日志写不进去也不影响主流程 */ }
  }

  async function findNotifier(): Promise<string | undefined> {
    const configured = deps.notifierPath()
    if (configured) {
      if (await isExecutable(configured)) return configured
      if (!warned.has(configured)) { warned.add(configured); await log('系统通知：notify.notifier_path 指向的文件不存在或不可执行，改用 osascript') }
      return undefined
    }
    for (const p of NOTIFIER_CANDIDATES) if (await isExecutable(p)) return p
    return undefined
  }

  /** 跑一条命令；成功回 true，失败把原因写 events.log 后回 false。 */
  async function run(argv: string[], who: string): Promise<boolean> {
    try {
      const r = await deps.exec(argv, { timeoutMs: 10_000 })
      if (r.exitCode === 0) return true
      await log('系统通知失败：' + who + ' 退出码 ' + r.exitCode + '（' + sanitize(r.stderr, 100) + '）')
    } catch (e) {
      await log('系统通知失败：' + who + ' ' + sanitize(e instanceof Error ? e.message : String(e), 100))
    }
    return false
  }

  return {
    async notify(n) {
      if (deps.platform !== 'darwin') return 'unsupported'
      if (!deps.enabled()) return 'disabled'
      const tn = await findNotifier()
      if (tn) {
        const argv = [tn,
          '-title', notifierText(n.title, TITLE_MAX, 'agent-portal'),
          '-message', notifierText(n.body, BODY_MAX, '（无正文）'),
          '-group', notifierGroup(n),
          '-open', clickUrl(deps.adminUrl(), n)]
        if (await run(argv, 'terminal-notifier')) return 'sent'
        // terminal-notifier 失败时这一条改用 osascript 发，提醒不丢
      }
      const argv = [OSASCRIPT, ...NOTIFY_SCRIPT.flatMap((l) => ['-e', l]), sanitize(n.title, TITLE_MAX) || 'agent-portal', sanitize(n.body, BODY_MAX) || ' ']
      return await run(argv, 'osascript') ? 'sent' : 'failed'
    },
  }
}
