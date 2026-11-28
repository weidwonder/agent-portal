import { execFile } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

/**
 * 每次 git 调用都带的固定参数：关 fsmonitor 与钩子、不读全局属性与忽略文件、不签名、收对象时做 fsck；
 * 本地路径之间允许 file 协议（clone、fetch 用）。门户只在自己建的目录里跑 git，这些参数是第二道防线。
 */
export const SAFE_GIT_ARGS = [
  '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always',
  '-c', 'commit.gpgsign=false', '-c', 'core.attributesFile=/dev/null', '-c', 'core.excludesFile=/dev/null',
  '-c', 'fetch.fsckObjects=true', '-c', 'transfer.fsckObjects=true',
]

/**
 * 在 cwd 里跑 git 并返回 stdout。环境隔离系统与全局配置、禁交互提示、路径参数按字面解释，
 * 且不向 cwd 的父目录找仓库（GIT_CEILING_DIRECTORIES），失败抛 Error（带 git 的 stderr）。
 * 只能用于门户自己建的目录：代理可写的 .git 不得作为 cwd。
 */
export async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', [...SAFE_GIT_ARGS, ...args], {
    cwd, maxBuffer: 256 * 1024 * 1024,
    env: {
      ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_LITERAL_PATHSPECS: '1', GIT_CEILING_DIRECTORIES: dirname(resolve(cwd)),
    },
  })
  return stdout
}

const PORTAL_IDENT = ['-c', 'user.name=portal', '-c', 'user.email=portal@localhost']

/**
 * 把 src 的 branch 克隆到 dest 并返回源仓库里的基线提交（合回时的父提交）。独立克隆：不硬链接对象库、只取该分支、去掉 origin。
 * dest 的父目录须已存在。克隆带着源仓库的历史，调用方清除敏感文件后必须再调 makeOrphanBaseline 丢弃它。
 */
export async function cloneRepo(src: string, dest: string, branch: string): Promise<string> {
  await runGit(dirname(dest), ['clone', '--local', '--no-hardlinks', '--single-branch', '-b', branch, '--', src, dest])
  return (await runGit(dest, ['rev-parse', 'HEAD'])).trim()
}

/**
 * 以 repo 当前工作树重建无历史的孤儿基线：删掉整个 .git（对象库、历史、索引一并丢弃），重新 init 并提交一次。
 * 代理工作区里因此没有清除前的敏感文件内容，也没有源仓库历史。返回孤儿提交。
 */
export async function makeOrphanBaseline(repo: string): Promise<string> {
  await rm(join(repo, '.git'), { recursive: true, force: true })
  await runGit(repo, ['init', '-q', '--template=', '-b', 'main'])
  await runGit(repo, ['add', '-A'])
  await runGit(repo, [...PORTAL_IDENT, 'commit', '-q', '--no-verify', '--allow-empty', '-m', 'portal baseline'])
  return (await runGit(repo, ['rev-parse', 'HEAD'])).trim()
}
