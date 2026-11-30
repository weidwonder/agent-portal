import { mkdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { dataPaths } from '../store/paths.js'
import type { MergePreview } from '../types/api.js'
import type { PortalConfig } from '../types/config.js'
import type { LinkRecord } from '../types/link.js'
import type { ScenarioManifest } from '../types/scenario.js'
import { atomicWriteJson } from '../util/atomic.js'
import { makeSkeleton } from './emptydir.js'
import { cloneRepo, makeOrphanBaseline } from './gitclone.js'
import { copyBack, copyPreview } from './copyback.js'
import { copyDirectory } from './dircopy.js'
import { resolveSource } from './dirs.js'
import { mergeBack, mergePreview } from './mergeback.js'
import type { PortAllocator } from './ports.js'
import { purge } from './sensitive.js'
import { prepareTransfer, TransferError, transferRootOf } from './transfer.js'

/**
 * prepare 的结果：写进 LinkRecord.workspace 的字段，加上调用方要写回链接的 preview_port 与 removed_paths。
 */
export interface WorkspaceInfo extends NonNullable<LinkRecord['workspace']> {
  preview_port: number
  removed_paths: string[]
}

export type WorkspaceErrorCode =
  | 'workspace_exists' | 'project_unknown' | 'clone_failed' | 'copy_failed' | 'purge_failed' | 'port_exhausted' | 'write_failed'
  | 'transfer_dir_invalid' | 'transfer_dir_forbidden' | 'transfer_dir_unwritable'

/** prepare 失败；code 就是链接 prepare_error 的原因码。 */
export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode
  constructor(code: WorkspaceErrorCode, detail: string) {
    super(code + ': ' + detail)
    this.name = 'WorkspaceError'
    this.code = code
  }
}

export interface WorkspaceManager {
  /** §4.7：建目录、克隆、清敏感、分端口、写代理接口配置。失败回滚（目录删除、端口释放）并抛 WorkspaceError；链接状态由调用方置。 */
  prepare(link: LinkRecord, m: ScenarioManifest): Promise<WorkspaceInfo>
  /** 删除工作区并释放端口；调用方须已停掉会话。目录不存在也不报错。 */
  cleanup(link: LinkRecord): Promise<void>
  mergePreview(link: LinkRecord): Promise<MergePreview>
  mergeBack(link: LinkRecord, digest: string): Promise<{ branch: string; copied?: number }>
}

export interface WorkspaceDeps {
  dataDir: string
  /** 取当前配置：重载后下一次调用读到新值。 */
  config: () => PortalConfig
  ports: PortAllocator
  /** 按场景名取清单，合回确认层的 merge_hint 来自它。 */
  scenario: (name: string) => ScenarioManifest | undefined
  /** 场景目录：往来文件目录不得落在其中。 */
  scenariosDir?: string
}

const MiB = 1024 * 1024
const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false)

async function step<T>(code: WorkspaceErrorCode, fn: () => Promise<T> | T): Promise<T> {
  try { return await fn() } catch (e) {
    if (e instanceof WorkspaceError) throw e
    throw new WorkspaceError(code, e instanceof Error ? e.message : String(e))
  }
}

/**
 * 工作区管理。同一链接的 prepare / cleanup / 合回由调用方用链接锁（withLink）串行；
 * 本对象不加锁，避免与调用方的锁嵌套死锁。
 */
export function createWorkspaceManager(deps: WorkspaceDeps): WorkspaceManager {
  const rootOf = (id: string): string => join(deps.dataDir, 'workspaces', id)
  return {
    async prepare(link, m) {
      const cfg = deps.config()
      const root = rootOf(link.id)
      if (await exists(root)) {
        if (link.status !== 'preparing') throw new WorkspaceError('workspace_exists', root)
        await rm(root, { recursive: true, force: true })
      }
      try {
        await mkdir(root, { recursive: true })
        const { inbox, preview, portal } = await makeSkeleton(root)
        const info: WorkspaceInfo = { root, inbox, preview, preview_port: 0, removed_paths: [] }
        if (m.workspace.kind === 'git-clone') {
          const project = link.params[m.workspace.project_param]
          const branch = link.params[m.workspace.branch_param]
          const src = resolveSource(cfg, m, link.params)
          if (!src.ok) throw new WorkspaceError('project_unknown', String(project))
          const repo = join(root, 'repo')
          const patterns = [...cfg.sensitive_patterns, ...link.exclude_paths]
          info.repo = repo
          info.project = project
          info.source = src.path
          if (src.git) {
            if (branch === undefined || branch === '') throw new WorkspaceError('clone_failed', 'missing branch')
            info.source_kind = 'git'
            info.base_commit = await step('clone_failed', () => cloneRepo(src.path, repo, branch))
            info.base_branch = branch
            info.removed_paths = await step('purge_failed', () => purge(repo, patterns))
            // 代理工作区的基线是清除后的孤儿提交；base_commit 记源仓库里的基线提交，合回时作父提交。
            await step('clone_failed', () => makeOrphanBaseline(repo))
          } else {
            // 普通目录：复制一份作工作区（跳过敏感文件、.git、node_modules、符号链接与超大文件），基线哈希留在门户数据目录。
            info.source_kind = 'copy'
            const r = await step('copy_failed', () => copyDirectory(src.path, repo, { patterns, maxFileBytes: cfg.link_limits.file_mb * MiB, maxTotalBytes: cfg.link_limits.disk_mb * MiB }))
            info.removed_paths = r.skipped
            await step('write_failed', async () => {
              const f = dataPaths(deps.dataDir).linkFile(link.id, 'copy-base.json')
              await mkdir(dirname(f), { recursive: true })
              await atomicWriteJson(f, { files: r.baseline }, 0o600)
            })
          }
        }
        // 往来文件目录：场景声明或由目录参数推出；解析不出来就沿用门户 data/（链接记录没有 transfer）。
        const troot = transferRootOf(cfg, m, link.params)
        if (troot) {
          if (!troot.ok) throw new WorkspaceError('transfer_dir_invalid', troot.reason)
          const forbidden = [deps.dataDir, ...(deps.scenariosDir ? [deps.scenariosDir] : [])]
          info.transfer = await step('transfer_dir_unwritable', async () => {
            try { return await prepareTransfer(link, troot.path, forbidden) } catch (e) {
              if (e instanceof TransferError) throw new WorkspaceError(e.code, e.message)
              throw e
            }
          })
        }
        info.preview_port = await step('port_exhausted', () => deps.ports.allocate(link.id))
        await step('write_failed', () => atomicWriteJson(join(portal, 'agent.json'), {
          api: cfg.agent_api_base, link_id: link.id, key: link.agent_key, preview_port: info.preview_port,
        }, 0o600))
        return info
      } catch (e) {
        await rm(root, { recursive: true, force: true })
        deps.ports.release(link.id)
        throw e
      }
    },
    async cleanup(link) {
      await rm(rootOf(link.id), { recursive: true, force: true })
      deps.ports.release(link.id)
    },
    mergePreview: (link) => (link.workspace?.source_kind === 'copy' ? copyPreview(deps, link) : mergePreview(deps, link)),
    mergeBack: (link, digest) => (link.workspace?.source_kind === 'copy' ? copyBack(deps, link, digest) : mergeBack(deps, link, digest)),
  }
}
