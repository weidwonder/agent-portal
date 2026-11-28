import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ScenarioManifest } from '../types/scenario.js'
import { ValidationError } from '../util/errors.js'
import { TEMPLATE_VAR_NAMES } from '../core/vars.js'
import { deliverablePatternProblem } from '../workspace/deliverables.js'

const REQUIRED_FILES = ['scenario.json', 'instruction.md', 'client.md']
const PARAM_TYPES = ['project', 'branch', 'string', 'select']
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isStr = (v: unknown): v is string => typeof v === 'string' && v !== ''

/** 清单结构问题（逐条）；通过返回空数组。 */
function checkManifest(dirName: string, raw: unknown): string[] {
  if (!isRecord(raw)) return ['scenario.json is not an object']
  const errs: string[] = []
  if (raw.name !== dirName) errs.push('name "' + String(raw.name) + '" differs from directory name')
  for (const f of ['title', 'summary']) if (!isStr(raw[f])) errs.push(f + ' must be a non-empty string')
  if (!isRecord(raw.card)) errs.push('card is missing')
  const params = Array.isArray(raw.params) ? raw.params : null
  if (!params) errs.push('params must be an array')
  const keys = new Set<string>()
  for (const p of params ?? []) {
    if (!isRecord(p) || !isStr(p.key) || !PARAM_TYPES.includes(String(p.type))) { errs.push('invalid param entry'); continue }
    if (keys.has(p.key)) errs.push('duplicate param key: ' + p.key)
    keys.add(p.key)
  }
  const ws = raw.workspace
  if (!isRecord(ws) || (ws.kind !== 'git-clone' && ws.kind !== 'empty-dir')) errs.push('workspace.kind must be git-clone or empty-dir')
  else if (ws.kind === 'git-clone') {
    for (const f of ['project_param', 'branch_param']) {
      if (!isStr(ws[f]) || !keys.has(ws[f])) errs.push('workspace.' + f + ' must name a declared param')
    }
  }
  const dl = raw.deliverables
  if (dl !== undefined) {
    if (!Array.isArray(dl)) errs.push('deliverables must be an array of glob patterns')
    else for (const p of dl) { const why = deliverablePatternProblem(p); if (why) errs.push('deliverables: ' + JSON.stringify(p) + ' ' + why) }
  }
  const hs = raw.hosted_service
  if (hs !== undefined) {
    const cmd = isRecord(hs) ? hs.command : undefined
    if (!Array.isArray(cmd) || cmd.length === 0 || !cmd.every(isStr)) errs.push('hosted_service.command must be a non-empty array of non-empty strings')
    else {
      const allowed = new Set<string>([...TEMPLATE_VAR_NAMES, ...[...keys].map((k) => 'params.' + k)])
      for (const part of cmd as string[]) {
        for (const m of part.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_-]+)?)\}/g)) {
          if (!allowed.has(m[1])) errs.push('hosted_service.command: unknown template variable {' + m[1] + '}')
        }
      }
    }
  }
  return errs
}

/**
 * 读取场景目录下的全部场景（每个子目录一个，目录名即场景名）。
 * 每个场景需要 scenario.json、instruction.md、client.md；任何一个场景有问题都不返回部分结果，
 * 而是把全部问题（带场景目录名）一次抛出为 ValidationError。目录不存在返回空表。
 */
export async function loadScenarios(dir: string): Promise<Map<string, ScenarioManifest>> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return []
    throw e
  })
  const out = new Map<string, ScenarioManifest>()
  const errors: string[] = []
  for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory()) continue
    const sdir = join(dir, ent.name)
    const missing: string[] = []
    for (const f of REQUIRED_FILES) {
      if (!(await stat(join(sdir, f)).then((s) => s.isFile(), () => false))) missing.push(f)
    }
    if (missing.length > 0) { errors.push(ent.name + ': missing ' + missing.join(', ')); continue }
    let raw: unknown
    try { raw = JSON.parse(await readFile(join(sdir, 'scenario.json'), 'utf8')) } catch {
      errors.push(ent.name + ': scenario.json is not valid JSON'); continue
    }
    const problems = checkManifest(ent.name, raw)
    if (problems.length > 0) { for (const p of problems) errors.push(ent.name + ': ' + p); continue }
    out.set(ent.name, raw as ScenarioManifest)
  }
  if (errors.length > 0) throw new ValidationError(errors)
  return out
}
