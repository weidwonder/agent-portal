import { join } from 'node:path'
import type { PortalConfig } from '../../src/types/config.js'
import type { ScenarioManifest } from '../../src/types/scenario.js'

/** 工作区与合回测试共用的最小配置：项目白名单指向 projects。 */
export function testConfig(dataDir: string, projects: Record<string, { path: string }>): PortalConfig {
  return {
    public_base: 'http://127.0.0.1:7300', data_dir: dataDir,
    listen: { client: { host: '127.0.0.1', port: 7300 }, admin: { host: '127.0.0.1', port: 7301 }, agent: { host: '127.0.0.1', port: 7302 } },
    agent_api_base: 'http://127.0.0.1:7302', preview_ports: { from: 7310, to: 7312 },
    inbound: { cidrs: ['192.168.0.0/16'], anchor_file: join(dataDir, 'anchor') }, trusted_proxies: [], preview_proxy: false, preview_public_base: '',
    admin: { display_name: '管理员', password_hash: 'x' },
    runner: { default: 'dwc', dwc: { command: ['dwc', 'sub'], quota_command: ['dwc', 'quota'], seats: ['a'] }, claude: { enabled: false, command: 'claude' } },
    allow_unconfined: false, projects, skills_dir: dataDir,
    sensitive_patterns: ['.env*', '.secrets/', '*.pem', '*.key', 'id_rsa*', 'credentials*', '*.p12'],
    doc_extensions: ['md', 'html', 'txt', 'png'],
    link_limits: { daily_turns: 50, disk_mb: 2048, file_mb: 50, exchange_mb: 500 },
    limits: { max_active_turns: null, turn_minutes: 30, inbox_files: 200, max_total_days: 90, ask_cli_wait_seconds: 100, ask_reminder_minutes: 10, ask_escalate_minutes: 30, takeover_idle_minutes: 30 },
    retention: { workspace_days: 7, ended_list_days: 30, done_after_hours: 24 },
    notify: { system: false, notifier_path: '' },
  }
}

export const gitScenario: ScenarioManifest = {
  name: 'demo', title: '演示', summary: '一句话', card: { description: 'd', artifacts: [], notes: [] },
  params: [
    { key: 'project', label: '项目', required: true, type: 'project' },
    { key: 'branch', label: '分支', required: true, type: 'branch', depends_on: 'project' },
  ],
  workspace: { kind: 'git-clone', project_param: 'project', branch_param: 'branch' },
  merge_hint: '合回前看改动清单',
}

export const emptyScenario: ScenarioManifest = {
  name: 'empty', title: '空', summary: 's', card: { description: 'd', artifacts: [], notes: [] },
  params: [], workspace: { kind: 'empty-dir' },
}
