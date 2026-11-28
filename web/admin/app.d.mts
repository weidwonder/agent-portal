export interface AdminApp {
  notifier: { stopFlash(): void }
  [k: string]: unknown
}
export function startApp(env?: Record<string, unknown>): AdminApp
