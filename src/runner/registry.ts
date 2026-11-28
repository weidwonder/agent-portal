import type { PortalConfig } from '../types/config.js'
import type { RunnerKind } from '../types/link.js'
import type { Runner } from '../types/runner.js'
import { createClaudeRunner } from './claude.js'
import { createDwcRunner, type Exec } from './dwc.js'

export interface RunnerRegistry {
  /** 取某种运行器；配置禁用或未提供时抛错（直接 claude 运行器配置禁用时无法选择）。 */
  get(kind: RunnerKind): Runner
  /** 当前可选的运行器种类。 */
  kinds(): RunnerKind[]
}

/** 按配置装出可用的运行器。fake 只在调用方传入时可选（测试与装配）。 */
export function createRunnerRegistry(cfg: PortalConfig['runner'], deps: { exec: Exec; fake?: Runner }): RunnerRegistry {
  const all = new Map<RunnerKind, Runner>()
  all.set('dwc', createDwcRunner(cfg.dwc, deps.exec))
  if (cfg.claude.enabled) all.set('claude', createClaudeRunner(cfg.claude, deps.exec))
  if (deps.fake) all.set('fake', deps.fake)
  return {
    get(kind) {
      const r = all.get(kind)
      if (!r) throw new Error('运行器不可用：' + kind)
      return r
    },
    kinds: () => [...all.keys()],
  }
}
