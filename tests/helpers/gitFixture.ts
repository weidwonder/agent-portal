import { execFile } from 'node:child_process'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  })
  return stdout
}

async function put(root: string, rel: string, content: string): Promise<void> {
  const p = join(root, rel)
  await mkdir(dirname(p), { recursive: true })
  await writeFile(p, content)
}

/** 建一个临时 git 仓库（分支 main，一次提交）；files 为 相对路径 → 内容。返回仓库路径。 */
export async function makeGitRepo(path: string, files: Record<string, string>): Promise<string> {
  await mkdir(path, { recursive: true })
  await git(path, 'init', '-q', '-b', 'main')
  for (const [rel, content] of Object.entries(files)) await put(path, rel, content)
  await git(path, 'add', '-A')
  await git(path, 'commit', '-q', '-m', 'init')
  return path
}

/**
 * 含敏感文件的仓库夹具（test-spec §5.4）：.env、.secrets/、a.pem、id_rsa_x、credentials.json、b.p12，
 * 外加一个指向仓库外目录的符号链接 link-out（目标目录里有 keep.txt，清除敏感文件时不得被碰）。
 */
export async function makeSensitiveRepo(path: string): Promise<{ path: string; outsideDir: string }> {
  const outsideDir = path + '-outside'
  await mkdir(outsideDir, { recursive: true })
  await writeFile(join(outsideDir, 'keep.txt'), 'keep')
  await mkdir(path, { recursive: true })
  await git(path, 'init', '-q', '-b', 'main')
  const files: Record<string, string> = {
    'README.md': '# demo', '.env': 'K=v', '.secrets/k': 'secret', 'a.pem': 'pem', 'id_rsa_x': 'rsa',
    'credentials.json': '{}', 'b.p12': 'p12', 'docs/a.md': 'doc',
  }
  for (const [rel, content] of Object.entries(files)) await put(path, rel, content)
  await symlink(outsideDir, join(path, 'link-out'))
  await git(path, 'add', '-A')
  await git(path, 'commit', '-q', '-m', 'init')
  return { path, outsideDir }
}
