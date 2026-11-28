import type { LinkRecord } from '../../src/types/link.js'

/** 测试用的完整 LinkRecord，字段按需覆盖。 */
export function sampleLink(over: Partial<LinkRecord> = {}): LinkRecord {
  return {
    id: 'lk_00000001', token: 'TTTTTTTTTTTTTTTT', agent_key: 'a'.repeat(64),
    scenario: 'demo', params: {}, exclude_paths: [], removed_paths: [],
    limits: { daily_turns: 50, disk_mb: 2048, file_mb: 50, exchange_mb: 500 },
    envelope_tag: 'abc123', label: '测试', ttl_days: 7,
    created_at: '2026-01-01T00:00:00.000Z', expires_at: '2026-01-08T00:00:00.000Z',
    status: 'active', mode: 'auto', runner: 'fake', self_test: false, preview_port: 7310,
    agent: { turns: 0, resumes: 0, running_ms: 0, start_failures: 0, runner_failed: false },
    client: { ips_seen: [] }, ip_lock: { locked: false }, version: 1,
    ...over,
  }
}
