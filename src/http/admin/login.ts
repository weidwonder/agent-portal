import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'
import type { Clock } from '../../util/clock.js'

const WINDOW_MS = 10 * 60_000
const MAX_FAILURES = 20
const LOCK_MS = 10 * 60_000
const MAX_DELAY_S = 30
/** 同时排队等待校验的登录请求上限；超出的直接按锁定处理，不再进 scrypt。 */
const MAX_PENDING = 4
/** 会话绝对有效期（登录起算，不因活动续期）。 */
export const SESSION_TTL_MS = 7 * 24 * 3600_000
/** 同时有效的会话数上限；超出时淘汰最早登录的。 */
export const MAX_SESSIONS = 10

export type LoginResult = { ok: true; cookie: string } | { ok: false; status: 401 | 429; delayMs: number }
export type ChangePasswordResult = { ok: true } | { ok: false; status: 401 | 429; delayMs: number }

/** 管理口令的最短长度；init-admin 与管理台改口令共用同一条规则。 */
export const MIN_PASSWORD_LENGTH = 8

/** 口令不合规时返回原因，合规返回 null。 */
export function passwordProblem(password: unknown): string | null {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) return '口令至少 ' + MIN_PASSWORD_LENGTH + ' 个字符'
  return null
}

/** 管理台登录与会话。会话只在内存里，进程重启后需重新登录。 */
export interface LoginGuard {
  /**
   * 失败按全局计数（代理从回环来，按来源 IP 计数无效）：近 10 分钟已有 n 次失败时，本次响应先等
   * min(2^(n-1), 30) 秒；累计 20 次失败即锁定 10 分钟，锁定期间正确口令也返回 429。
   * 成功清零延迟计数，不解除锁定。
   */
  attempt(password: string, clock: Clock): Promise<LoginResult>
  /**
   * 改口令：先按 attempt 同一套失败延迟与锁定校验 current（错误同样计入失败）；通过后用 persist 保存 next 的新散列，
   * 保存成功才在内存里换用新散列，并让 keepCookie 之外的全部会话失效。persist 抛错则口令与会话原样不动、错误原样上抛。
   */
  changePassword(o: { keepCookie: string; current: string; next: string; persist: (hash: string) => Promise<void> }, clock: Clock): Promise<ChangePasswordResult>
  verify(cookie: string): boolean
  logout(cookie: string): void
}

export interface LoginGuardOptions {
  /** 配置里的 admin.password_hash：scrypt$N$r$p$<salt_b64>$<hash_b64>。 */
  passwordHash: string
  /** 进入锁定时调用一次（对应 login_flood 告警）。 */
  onFlood?: (text: string) => void
}

function scryptAsync(password: string, salt: Buffer, keylen: number, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 }, (err, key) => { if (err) reject(err); else resolve(key) })
  })
}

/** 生成配置用的口令哈希。N 默认 16384。 */
export function makePasswordHash(password: string, o: { N?: number; r?: number; p?: number } = {}): string {
  const N = o.N ?? 16384; const r = o.r ?? 8; const p = o.p ?? 1
  const salt = randomBytes(16)
  const key = scryptSync(password, salt, 32, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 })
  return ['scrypt', N, r, p, salt.toString('base64'), key.toString('base64')].join('$')
}

async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [tag, n, r, p, salt, hash] = stored.split('$')
  if (tag !== 'scrypt' || !hash) return false
  const want = Buffer.from(hash, 'base64')
  const got = await scryptAsync(password, Buffer.from(salt, 'base64'), want.length, Number(n), Number(r), Number(p))
  return got.length === want.length && timingSafeEqual(got, want)
}

export function createLoginGuard(o: LoginGuardOptions): LoginGuard {
  let passwordHash = o.passwordHash
  let failures: number[] = []
  let lockedUntil = 0
  let pending = 0
  let chain: Promise<unknown> = Promise.resolve()
  let lastClock: Clock | null = null
  const sessions = new Map<string, number>() // cookie → 登录时刻；Map 保持插入顺序，首项最旧

  type Checked = { ok: true; t: number } | { ok: false; status: 401 | 429; delayMs: number }

  /** 失败计数、延迟与锁定决策在同一时刻只有一个请求在做：并发的错误口令不能都在零失败的状态下通过校验。 */
  async function check(password: string, clock: Clock): Promise<Checked> {
    const now = clock.now().getTime()
    if (now < lockedUntil) return { ok: false, status: 429, delayMs: 0 }
    failures = failures.filter((t) => now - t < WINDOW_MS)
    const delayMs = failures.length === 0 ? 0 : Math.min(2 ** (failures.length - 1), MAX_DELAY_S) * 1000
    if (delayMs > 0) await clock.sleep(delayMs)
    const t = clock.now().getTime()
    if (t < lockedUntil) return { ok: false, status: 429, delayMs }
    if (await checkPassword(password, passwordHash)) {
      failures = []
      return { ok: true, t }
    }
    failures.push(t)
    if (failures.length >= MAX_FAILURES) {
      lockedUntil = t + LOCK_MS
      failures = []
      o.onFlood?.('管理台登录失败过多，已锁定 10 分钟')
    }
    return { ok: false, status: 401, delayMs }
  }

  /** 登录与改口令排进同一条队列、共用同一个排队上限。 */
  async function serialized<T>(clock: Clock, work: () => Promise<T>, busy: T): Promise<T> {
    lastClock = clock
    if (pending >= MAX_PENDING) return busy
    pending++
    const run = chain.then(work)
    chain = run.catch(() => undefined)
    try { return await run } finally { pending-- }
  }

  return {
    attempt: (password, clock) => serialized<LoginResult>(clock, async () => {
      const c = await check(password, clock)
      if (!c.ok) return c
      const cookie = randomBytes(32).toString('base64url')
      sessions.set(cookie, c.t)
      while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string)
      return { ok: true, cookie }
    }, { ok: false, status: 429, delayMs: 0 }),
    changePassword: (c, clock) => serialized<ChangePasswordResult>(clock, async () => {
      const checked = await check(c.current, clock)
      if (!checked.ok) return checked
      const hash = makePasswordHash(c.next)
      await c.persist(hash)
      passwordHash = hash
      for (const k of [...sessions.keys()]) if (k !== c.keepCookie) sessions.delete(k)
      return { ok: true }
    }, { ok: false, status: 429, delayMs: 0 }),
    verify(cookie) {
      const at = sessions.get(cookie)
      if (at === undefined) return false
      if ((lastClock ? lastClock.now().getTime() : Date.now()) - at >= SESSION_TTL_MS) { sessions.delete(cookie); return false }
      return true
    },
    logout: (cookie) => { sessions.delete(cookie) },
  }
}
