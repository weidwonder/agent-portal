import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/**
 * 同目录写临时文件，fsync 后 rename 覆盖目标：读者只会看到旧内容或完整新内容。
 * 写入或 rename 失败时清掉临时文件，旧文件不动。
 */
export async function atomicWriteText(path: string, text: string, mode?: number): Promise<void> {
  const tmp = join(dirname(path), '.' + basename(path) + '.' + randomBytes(6).toString('hex') + '.tmp')
  await mkdir(dirname(path), { recursive: true })
  const fh = await open(tmp, 'w', mode ?? 0o644)
  try {
    if (mode !== undefined) await fh.chmod(mode) // 不受 umask 影响
    await fh.writeFile(text)
    await fh.sync()
  } catch (e) {
    await fh.close().catch(() => {})
    await unlink(tmp).catch(() => {})
    throw e
  }
  await fh.close()
  try {
    await rename(tmp, path)
  } catch (e) {
    await unlink(tmp).catch(() => {})
    throw e
  }
}

/** 原子写 JSON。序列化先于任何落盘，序列化失败不碰旧文件。 */
export async function atomicWriteJson(path: string, value: unknown, mode?: number): Promise<void> {
  const text = JSON.stringify(value, null, 2)
  if (text === undefined) throw new TypeError('value is not JSON-serializable')
  await atomicWriteText(path, text + '\n', mode)
}

/** 读 JSON；文件不存在返回 fallback，内容损坏抛错（不静默当空）。 */
export async function readJsonOr<T>(path: string, fallback: T): Promise<T> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw e
  }
  return JSON.parse(text) as T
}
