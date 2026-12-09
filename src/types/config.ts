import type { LinkLimits, RunnerKind } from './link.js'

export interface HostPort { host: string; port: number }
/** 解析管线（eng-spec §2.5）补完默认值、展开路径之后的配置。 */
export interface PortalConfig {
  public_base: string
  data_dir: string
  listen: { client: HostPort; admin: HostPort; agent: HostPort }
  agent_api_base: string
  preview_ports: { from: number; to: number }
  inbound: { cidrs: string[]; anchor_file: string }
  /** 客户端监听前的受信反向代理（IP 或 CIDR）：TCP 对端在名单内时来源 IP 取 X-Real-IP。缺省空。 */
  trusted_proxies: string[]
  /** 开启时预览经客户端监听 /pv/<预览密钥>/ 由门户转发，不再对外开放预览端口。缺省 false；需重启生效。 */
  preview_proxy: boolean
  /** 开启 preview_proxy 时预览地址用的公网基址；空串（缺省）等于 public_base。主机与 public_base 不同时 /pv/ 只认这个主机、/l/ 不认它。重载即生效。 */
  preview_public_base: string
  admin: { display_name: string; password_hash: string }
  runner: {
    default: Extract<RunnerKind, 'dwc' | 'claude'>
    dwc: { command: string[]; quota_command: string[]; seats: string[] }
    claude: { enabled: boolean; command: string }
  }
  allow_unconfined: boolean
  projects: Record<string, { path: string }>
  skills_dir: string
  sensitive_patterns: string[]
  doc_extensions: string[]
  link_limits: LinkLimits
  limits: {
    max_active_turns: number | null; turn_minutes: number; inbox_files: number; max_total_days: number
    ask_cli_wait_seconds: number; ask_reminder_minutes: number; ask_escalate_minutes: number; takeover_idle_minutes: number
  }
  retention: { workspace_days: number; ended_list_days: number; done_after_hours: number }
  /**
   * 提醒管理员的方式：system 为 true 时，在宿主（macOS）上弹系统通知；默认开启。
   * notifier_path 是 terminal-notifier 的绝对路径，空串（缺省）时自动探测 Homebrew 的安装位置；找到就用它（点击打开管理台），找不到用 osascript。
   */
  notify: { system: boolean; notifier_path: string }
}

/** 运行期可改项（settings.json）；缺字段取配置里的值。 */
export interface Settings { admin_name?: string }
