import { join } from 'node:path'
import type { PortalConfig } from '../types/config.js'
import type { LinkRecord } from '../types/link.js'
import type { ScenarioManifest } from '../types/scenario.js'
import type { Core } from './context.js'
import { renderTemplate } from '../scenario/render.js'

/** 回环网段：自测链接的预览工具要放行本机管理员，经门户转发预览时要放行门户自己，把它们并进 {allow_cidrs}。 */
const LOOPBACK_CIDRS = ['127.0.0.0/8', '::1/128']

/**
 * 对方可访问的预览地址（path 为预览根下的相对路径，缺省是预览根）。
 * preview_proxy 关：public_base 的协议与主机，端口换成该链接的预览端口；
 * preview_proxy 开：preview_public_base（空串时取 public_base，去尾斜杠）+ /pv/<预览密钥>/，经客户端监听转发。
 */
export function previewUrl(cfg: Pick<PortalConfig, 'public_base' | 'preview_proxy' | 'preview_public_base'>, link: Pick<LinkRecord, 'id' | 'preview_port' | 'preview_key'>, path?: string): string {
  const rel = (path ?? '').replace(/^\/+/, '')
  if (cfg.preview_proxy) {
    if (!link.preview_key) throw new Error('link has no preview_key: ' + link.id)
    return (cfg.preview_public_base || cfg.public_base).replace(/\/+$/, '') + '/pv/' + link.preview_key + '/' + rel
  }
  const u = new URL(cfg.public_base)
  return u.protocol + '//' + u.hostname + ':' + link.preview_port + '/' + rel
}

/** 预览与门户分属两个主机时的两个 Host（小写，不含 80、443 端口）：配了 preview_public_base 且主机与 public_base 不同；否则 null，不按 Host 限制。 */
export function previewHosts(cfg: Pick<PortalConfig, 'public_base' | 'preview_public_base'>): { portal: string; preview: string } | null {
  if (!cfg.preview_public_base) return null
  const portal = normalizeHost(new URL(cfg.public_base).host)
  const preview = normalizeHost(new URL(cfg.preview_public_base).host)
  return portal === preview ? null : { portal, preview }
}

/** Host 头归一：小写，去掉 80 与 443 端口（与 URL 对缺省端口的处理一致）。 */
export const normalizeHost = (h: string): string => h.toLowerCase().replace(/:(80|443)$/, '')

/** 请求的 Host 是不是预览主机：预览与门户不分主机时 null（不限制），否则 'preview' 或 'other'。 */
export function previewHostRole(cfg: Pick<PortalConfig, 'public_base' | 'preview_public_base'>, host: string | undefined): 'preview' | 'other' | null {
  const hosts = previewHosts(cfg)
  if (!hosts) return null
  return normalizeHost(host ?? '') === hosts.preview ? 'preview' : 'other'
}

/** 托管预览服务放行的来源网段：经门户转发时只放行回环（对外只剩带密钥的转发入口），否则是入站网段（自测链接再加回环）。 */
function allowCidrs(cfg: PortalConfig, link: LinkRecord): string[] {
  if (cfg.preview_proxy) return LOOPBACK_CIDRS
  return [...cfg.inbound.cidrs, ...(link.self_test ? LOOPBACK_CIDRS : [])]
}

/** templateVars 产出的固定变量名（不含 params.<key>）；场景加载时据此校验托管服务命令。 */
export const TEMPLATE_VAR_NAMES = [
  'link_id', 'workspace', 'repo', 'inbox', 'transfer_in', 'preview_dir', 'preview_port', 'allow_cidrs', 'node_path',
  'preview_url', 'agent_cli', 'scenario_dir', 'skills_dir', 'ask_wait', 'envelope_tag',
  'scenario_data',
] as const

/** 场景模板变量（eng-spec §2.6）；令牌、代理密钥、管理员姓名不在其中。 */
export function templateVars(core: Core, link: LinkRecord, m: ScenarioManifest): Record<string, string> {
  const cfg = core.cfg()
  const root = link.workspace?.root ?? join(cfg.data_dir, 'workspaces', link.id)
  const vars: Record<string, string> = {
    link_id: link.id,
    workspace: root,
    repo: link.workspace?.repo ?? root,
    inbox: link.workspace?.inbox ?? join(root, 'inbox'),
    /** 对方上传的附件所在目录：有 transfer 目录取「收到」，否则同 inbox。 */
    transfer_in: link.workspace?.transfer?.in ?? link.workspace?.inbox ?? join(root, 'inbox'),
    preview_dir: link.workspace?.preview ?? join(root, 'preview'),
    preview_port: String(link.preview_port),
    allow_cidrs: allowCidrs(cfg, link).join(' '),
    node_path: core.nodePath,
    preview_url: previewUrl(cfg, link),
    agent_cli: core.nodePath + ' ' + join(core.repoRoot, 'agent-cli', 'portal.mjs'),
    scenario_dir: core.scenarioDir(m.name),
    skills_dir: cfg.skills_dir,
    ask_wait: String(cfg.limits.ask_cli_wait_seconds),
    envelope_tag: link.envelope_tag,
    scenario_data: join(cfg.data_dir, 'scenario-data', m.name),
  }
  for (const [k, v] of Object.entries(link.params)) vars['params.' + k] = v
  return vars
}

/** 给对方看的文本（client.md）只能用不含内部路径与暗号的变量。 */
export function clientVars(core: Core, link: LinkRecord, m: ScenarioManifest): Record<string, string> {
  const all = templateVars(core, link, m)
  const out: Record<string, string> = { link_id: all.link_id, preview_port: all.preview_port, ask_wait: all.ask_wait }
  // dir 参数的值是宿主上的绝对路径，不给对方看的文本
  const hidden = new Set(m.params.filter((p) => p.type === 'dir').map((p) => 'params.' + p.key))
  for (const [k, v] of Object.entries(all)) if (k.startsWith('params.') && !hidden.has(k)) out[k] = v
  return out
}

export { renderTemplate }
