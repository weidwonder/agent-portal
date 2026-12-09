import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { PortalConfig } from '../types/config.js'
import { validateConfig } from './validate.js'

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** 缺省配置；admin.password_hash、public_base、skills_dir 是必填，这里留空由校验报错。 */
function defaults(): Json {
  return {
    public_base: '',
    data_dir: './data',
    listen: {
      client: { host: '0.0.0.0', port: 7300 },
      admin: { host: '127.0.0.1', port: 7301 },
      agent: { host: '127.0.0.1', port: 7302 },
    },
    preview_ports: { from: 7310, to: 7349 },
    inbound: { cidrs: ['192.168.0.0/16', '10.20.0.0/24'], anchor_file: '/etc/pf.anchors/com.dwclaude' },
    trusted_proxies: [],
    preview_proxy: false,
    preview_public_base: '',
    admin: { display_name: '管理员', password_hash: '' },
    runner: {
      default: 'dwc',
      dwc: { command: ['dwc', 'sub'], quota_command: ['dwc', 'quota', '--json'], seats: [] },
      claude: { enabled: false, command: 'claude' },
    },
    allow_unconfined: false,
    projects: {},
    skills_dir: '',
    sensitive_patterns: [
      '.env*', '.secrets/', '*.pem', '*.key', 'id_rsa*', 'id_ed25519*', 'id_ecdsa*', 'id_dsa*', 'credentials*', '*.p12', '*.pfx', '*.jks', '*.keystore', '.npmrc', '.netrc', '.pypirc', '.git-credentials', '.aws/', '.ssh/', '.docker/config.json',
    ],
    doc_extensions: ['md', 'html', 'htm', 'txt', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'pdf'],
    link_limits: { daily_turns: null, disk_mb: 2048, file_mb: 50, exchange_mb: 500 },
    limits: {
      max_active_turns: null, turn_minutes: 30, inbox_files: 200, max_total_days: 90,
      ask_cli_wait_seconds: 100, ask_reminder_minutes: 10, ask_escalate_minutes: 30, takeover_idle_minutes: 30,
    },
    retention: { workspace_days: 7, ended_list_days: 30, done_after_hours: 24 },
    notify: { system: true, notifier_path: '' },
  }
}

/** 对象逐层合并；数组与标量整体替换；projects 是用户自定义键的映射，直接取用户值。 */
function merge(base: Json, over: Json): Json {
  const out: Json = { ...base }
  for (const [k, v] of Object.entries(over)) {
    const b = out[k]
    out[k] = isObj(b) && isObj(v) && k !== 'projects' ? merge(b, v) : v
  }
  return out
}

function expand(p: string, baseDir: string): string {
  if (typeof p !== 'string' || p === '') return p
  const home = p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p
  return isAbsolute(home) ? home : resolve(baseDir, home)
}

export function resolveConfigPath(env: Record<string, string | undefined>, cwd: string): string {
  return env.PORTAL_CONFIG ? env.PORTAL_CONFIG : join(cwd, 'config.json')
}

/**
 * 解析管线：读文件 → JSON 解析 → 补默认值 → 路径展开 → 校验。
 * 失败不抛错，返回全部问题。配置里不放密钥明文，口令只存哈希。
 */
export function loadConfig(path: string): { config: PortalConfig } | { error: string[] } {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (e) {
    return { error: ['无法读取或解析 ' + path + '：' + (e as Error).message] }
  }
  if (!isObj(raw)) return { error: [path + ': 顶层必须是对象'] }
  const dir = dirname(resolve(path))
  const m = merge(defaults(), raw)
  const listen = m.listen as { agent: { host: string; port: number } }
  if (raw.agent_api_base === undefined) m.agent_api_base = 'http://' + listen.agent.host + ':' + listen.agent.port
  const c = m as unknown as PortalConfig
  c.data_dir = expand(c.data_dir, dir)
  c.skills_dir = expand(c.skills_dir, dir)
  c.inbound.anchor_file = expand(c.inbound.anchor_file, dir)
  for (const p of Object.values(c.projects)) if (isObj(p)) p.path = expand(p.path, dir)
  const error = validateConfig(c)
  return error.length ? { error } : { config: c }
}

/** 需要重启才生效的字段（eng-spec §2.5 动态列为「否」）：重载时保留旧值。 */
const STATIC_FIELDS = ['data_dir', 'listen', 'preview_ports', 'preview_proxy'] as const

/**
 * SIGHUP 重载：校验失败保留上一份可用配置并返回错误；成功时需重启的字段沿用旧值并列入 ignored。
 */
export function reloadConfig(path: string, current: PortalConfig): { config: PortalConfig; error?: string[]; ignored: string[] } {
  const r = loadConfig(path)
  if ('error' in r) return { config: current, error: r.error, ignored: [] }
  const next = r.config as unknown as Record<string, unknown>
  const cur = current as unknown as Record<string, unknown>
  const ignored: string[] = []
  for (const f of STATIC_FIELDS) {
    if (JSON.stringify(next[f]) !== JSON.stringify(cur[f])) { ignored.push(f); next[f] = cur[f] }
  }
  // 口令散列由登录守卫持有，只有管理台改口令（同时更新内存里的这份）才会换：直接改文件后重载不换，保留旧值并列入 ignored，需重启。
  const nextAdmin = next.admin as { password_hash: string }
  const curAdmin = cur.admin as { password_hash: string }
  if (nextAdmin.password_hash !== curAdmin.password_hash) { ignored.push('admin.password_hash'); nextAdmin.password_hash = curAdmin.password_hash }
  return { config: next as unknown as PortalConfig, ignored }
}
