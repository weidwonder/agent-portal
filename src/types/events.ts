import type { LinkId } from './link.js'

export type AlertCode =
  | 'runner_failed' | 'turn_timeout' | 'prepare_failed' | 'ip_mismatch' | 'new_ip' | 'expiring' | 'expired'
  | 'outbound_blocked' | 'config_reload_failed' | 'send_unverified' | 'usage_paused' | 'ask_unanswered'
  | 'takeover_idle' | 'login_flood' | 'port_pool_missing' | 'no_seat' | 'event_flood' | 'preview_unreachable'
  | 'quota_unreadable' | 'cleanup_failed' | 'stop_failed'
  | 'hosted_service_failed' | 'scenario_notice' | 'outbound_forbidden' | 'round_already_delivered'

export type PortalEvent =
  | { type: 'help_new'; link_id: LinkId; ask_id: string }
  | { type: 'help_answered' | 'help_cancelled'; link_id: LinkId; ask_id: string }
  | { type: 'link_updated' | 'message'; link_id: LinkId }
  | { type: 'alert'; code: AlertCode; link_id?: LinkId; text: string } // 同时追加 events.log
  | { type: 'selftest_banner'; on: boolean }
  | { type: 'notify_test' }

/** 单链接 events.jsonl 的一行：状态迁移与运维事件。 */
export interface LinkEventRecord { ts: string; kind: string; text: string; data?: Record<string, unknown> }
