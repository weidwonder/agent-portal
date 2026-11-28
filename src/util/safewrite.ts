import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rm, type FileHandle } from 'node:fs/promises'
import { join, sep } from 'node:path'

const MAX_ATTEMPTS = 1000

/**
 * 在 dir 里新建一个文件并填内容，返回路径。dir 位于代理可写的工作区，代理可以预先放符号链接或把目录换成链接，
 * 而写入由门户（不在沙箱内）执行，所以：dir 必须是真实目录（不是链接）且解析后仍在 root 之内；
 * 新文件用 O_EXCL|O_NOFOLLOW 创建，目的名已存在（含符号链接）就换下一个名字；创建后再核对解析路径仍在 root 之内才写入。
 * 目录不存在时创建（root 须已存在）。
 */
export async function createNewFileInside(
  dir: string, root: string, nameFor: (attempt: number) => string, fill: (fh: FileHandle) => Promise<void>,
): Promise<string> {
  const st = await lstat(dir).catch(() => null)
  if (!st) await mkdir(dir)
  else if (!st.isDirectory()) throw new Error('target directory is not a real directory')
  const realRoot = await realpath(root)
  const realDir = await realpath(dir)
  if (!realDir.startsWith(realRoot + sep)) throw new Error('target directory escapes workspace root')
  for (let n = 1; n <= MAX_ATTEMPTS; n++) {
    const path = join(dir, nameFor(n))
    let fh: FileHandle
    try { fh = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644) } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'EEXIST' || code === 'ELOOP') continue
      throw e
    }
    try {
      const real = await realpath(path)
      if (!real.startsWith(realRoot + sep)) { await rm(path, { force: true }); throw new Error('target escapes workspace root') }
      await fill(fh)
    } finally { await fh.close().catch(() => {}) }
    return path
  }
  throw new Error('no free file name in ' + dir)
}

/** 把 src 的内容流式写进 fh（不关闭 fh）。 */
export async function copyInto(src: string, fh: FileHandle): Promise<void> {
  const input = await open(src, constants.O_RDONLY)
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024)
    for (;;) {
      const { bytesRead } = await input.read(buf, 0, buf.length, null)
      if (bytesRead === 0) return
      await fh.write(buf, 0, bytesRead)
    }
  } finally { await input.close() }
}
