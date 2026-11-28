import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

export interface Tmp { dir: string; cleanup(): Promise<void> }

/** 临时数据目录：建在仓库自己的 .tmp/tests/ 下（不用系统临时目录），cleanup 递归删除。 */
export async function makeTmp(prefix: string): Promise<Tmp> {
  const base = join(repoRoot, '.tmp', 'tests')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, prefix + '-'))
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
}
