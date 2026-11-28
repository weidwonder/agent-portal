export interface NotifyEnv {
  Notification?: any
  AudioContext?: any
  document: { title: string }
  setInterval: (fn: () => void, ms: number) => unknown
  clearInterval: (id: unknown) => void
  storage?: { getItem(k: string): string | null; setItem(k: string, v: string): void }
}
export interface Notifier {
  readonly notifyOn: boolean
  readonly soundOn: boolean
  permission(): string
  ensurePermission(): Promise<string>
  onHint(fn: (text: string) => void): () => boolean
  setNotify(on: boolean): Promise<void>
  setSound(on: boolean): void
  preview(): void
  alert(e: { title: string; body: string }): void
  stopFlash(): void
}
export function createNotifier(env: NotifyEnv): Notifier
