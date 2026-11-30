import { join } from 'node:path'
import type { LinkRecord } from '../types/link.js'
import type { ScenarioManifest } from '../types/scenario.js'
import type { Core } from './context.js'
import { renderTemplate } from '../scenario/render.js'

/** 回环网段：自测链接的预览工具要放行本机管理员，把它们并进 {allow_cidrs}。 */
const LOOPBACK_CIDRS = ['127.0.0.0/8', '::1/128']

/** 对方可访问的预览根地址：public_base 的协议与主机，端口换成预览端口。 */
function previewBase(publicBase: string, port: number): string {
  const u = new URL(publicBase)
  return u.protocol + '//' + u.hostname + ':' + port + '/'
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
    allow_cidrs: [...cfg.inbound.cidrs, ...(link.self_test ? LOOPBACK_CIDRS : [])].join(' '),
    node_path: core.nodePath,
    preview_url: previewBase(cfg.public_base, link.preview_port),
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
