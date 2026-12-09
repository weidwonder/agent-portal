import { randomBytes } from 'node:crypto'

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const REJECT_FROM = 248 // 62 的最大整倍数；≥248 的字节丢弃，避免取模偏差

export type RandomSource = (bytes: number) => Buffer

export interface Ids {
  linkId(): string
  token(): string
  agentKey(): string
  fileId(): string
  envelopeTag(): string
  /** 预览密钥：24 字节随机的 base64url（192 位），与令牌各自独立取随机数。 */
  previewKey(): string
  /** `<前缀>_<8 位十六进制>`，用于队列项、求助、产物等内部编号。 */
  generic(prefix: string): string
}

/** 标识生成器；随机源可注入，测试用固定种子。 */
export function createIds(random: RandomSource = randomBytes): Ids {
  const hex = (n: number): string => random(n).toString('hex')
  return {
    linkId: () => 'lk_' + hex(4),
    agentKey: () => hex(32),
    fileId: () => 'f_' + hex(4),
    envelopeTag: () => hex(3),
    previewKey: () => random(24).toString('base64url'),
    generic: (prefix) => prefix + '_' + hex(4),
    token() {
      let out = ''
      while (out.length < 16) {
        for (const b of random(16)) {
          if (b < REJECT_FROM && out.length < 16) out += ALNUM[b % 62]
        }
      }
      return out
    },
  }
}

/** 连接来源 IP 归一：IPv4-mapped IPv6 归为 IPv4；MUST NOT 信任转发头。 */
export function normalizeIp(ip: string): string {
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip)
  return m ? m[1] : ip
}
