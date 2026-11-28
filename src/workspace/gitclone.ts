import { execFile } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

/**
 * 每次 git 调用都带的固定参数：关 fsmonitor 与钩子、不读全局属性文件、不签名；本地路径之间允许 file 协议（clone、fetch 用）。
 * 克隆里的 .git/config、钩子与属性过滤器是代理可写的不可信输入，不能依赖仓库自身配置来关掉它们。
 */
export const SAFE_GIT_ARGS = [
  '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always',
  '-c', 'commit.gpgsign=false', '-c', 'core.attributesFile=/dev/null',
]

/**
 * 在 cwd 里跑 git 并返回 stdout。环境隔离系统与全局配置、禁交互提示、路径参数按字面解释，
 * 且不向 cwd 的父目录找仓库（GIT_CEILING_DIRECTORIES），失败抛 Error（带 git 的 stderr）。
 */
export async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', [...SAFE_GIT_ARGS, ...args], {
    cwd, maxBuffer: 256 * 1024 * 1024,
    env: {
      ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
      GIT_LITERAL_PATHSPECS: '1', GIT_CEILING_DIRECTORIES: dirname(resolve(cwd)),
    },
  })
  return stdout
}

/**
 * 把 src 的 branch 克隆到 dest 并返回基线提交。独立克隆：不硬链接对象库、只取该分支、去掉 origin；
 * 不建工作分支、不设提交身份（提交由合回时的门户代做）。dest 的父目录须已存在。
 */
export async function cloneRepo(src: string, dest: string, branch: string): Promise<string> {
  await runGit(dirname(dest), ['clone', '--local', '--no-hardlinks', '--single-branch', '-b', branch, '--', src, dest])
  await runGit(dest, ['remote', 'remove', 'origin'])
  return (await runGit(dest, ['rev-parse', 'HEAD'])).trim()
}
