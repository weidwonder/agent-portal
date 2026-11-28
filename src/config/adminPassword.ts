import { readFile, stat } from 'node:fs/promises'
import { atomicWriteText } from '../util/atomic.js'

/**
 * 把管理口令散列写进配置文件的 admin.password_hash（init-admin 与管理台改口令共用）。
 * 读出整份 JSON，只替换这一个字段，按 2 空格缩进加末尾换行写回；先写同目录临时文件再 rename，
 * 读者只会看到旧文件或完整的新文件。文件权限沿用原文件。配置文件不是合法 JSON 时抛错，原文件不动。
 */
export async function writeAdminPasswordHash(path: string, hash: string): Promise<void> {
  const raw = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  const admin = (raw.admin ?? {}) as Record<string, unknown>
  admin.password_hash = hash
  raw.admin = admin
  const mode = (await stat(path)).mode & 0o777
  await atomicWriteText(path, JSON.stringify(raw, null, 2) + '\n', mode)
}
