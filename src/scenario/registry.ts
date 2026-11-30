import { readdir, readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { ScenarioManifest } from '../types/scenario.js'
import { ValidationError } from '../util/errors.js'
import { TEMPLATE_VAR_NAMES } from '../core/vars.js'
import { deliverablePatternProblem } from '../workspace/deliverables.js'
import { compileForbidden, setForbiddenRules } from '../engine/forbidden.js'
import { TRANSFER_PARAM_REF } from '../workspace/transfer.js'

const REQUIRED_FILES = ['scenario.json', 'instruction.md', 'client.md']
const PARAM_TYPES = ['project', 'branch', 'string', 'select', 'dir']
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isStr = (v: unknown): v is string => typeof v === 'string' && v !== ''
export const ACTION_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/
const intIn = (v: unknown, lo: number, hi: number): boolean => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi

/** 命令模板里的变量必须是已知变量（固定变量与已声明参数）。 */
function checkCommandVars(where: string, cmd: unknown, keys: Set<string>, errs: string[]): void {
  if (!Array.isArray(cmd) || cmd.length === 0 || !cmd.every(isStr)) { errs.push(where + '.command must be a non-empty array of non-empty strings'); return }
  const allowed = new Set<string>([...TEMPLATE_VAR_NAMES, ...[...keys].map((k) => 'params.' + k)])
  for (const part of cmd as string[]) {
    for (const m of part.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_-]+)?)\}/g)) {
      if (!allowed.has(m[1])) errs.push(where + '.command: unknown template variable {' + m[1] + '}')
    }
  }
}

function checkHostActions(raw: unknown, keys: Set<string>, errs: string[]): void {
  if (!isRecord(raw)) { errs.push('host_actions must be an object'); return }
  for (const [name, a] of Object.entries(raw)) {
    const where = 'host_actions.' + name
    if (!ACTION_NAME_RE.test(name)) errs.push(where + ': name must match ' + String(ACTION_NAME_RE))
    if (!isRecord(a)) { errs.push(where + ' must be an object'); continue }
    checkCommandVars(where, a.command, keys, errs)
    if (!isStr(a.description)) errs.push(where + '.description must be a non-empty string')
    if (a.timeout_s !== undefined && !intIn(a.timeout_s, 1, 600)) errs.push(where + '.timeout_s must be an integer 1-600')
    if (a.max_output_kb !== undefined && !intIn(a.max_output_kb, 1, 256)) errs.push(where + '.max_output_kb must be an integer 1-256')
  }
}

/** 读规则文件并编译，登记到清单对象上；返回问题。 */
async function loadForbidden(sdir: string, m: ScenarioManifest): Promise<string[]> {
  const f = (m as { outbound_forbidden?: unknown }).outbound_forbidden
  if (f === undefined) return []
  if (!isRecord(f) || !isStr(f.file)) return ['outbound_forbidden.file must be a non-empty string']
  const rest = f.file.replace(/\{scenario_dir\}/g, '').match(/\{[^}]*\}/)
  if (rest) return ['outbound_forbidden.file: only {scenario_dir} is allowed, got ' + rest[0]]
  const path = resolve(sdir, f.file.replace(/\{scenario_dir\}/g, sdir))
  let raw: unknown
  try { raw = JSON.parse(await readFile(path, 'utf8')) } catch { return ['outbound_forbidden.file is not readable valid JSON: ' + f.file] }
  const r = compileForbidden(raw)
  if (!r.rules) return r.errors.map((e) => 'outbound_forbidden: ' + e)
  setForbiddenRules(m, r.rules)
  return []
}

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
    if (p.type === 'dir') {
      const roots = p.roots
      if (!Array.isArray(roots) || roots.length === 0 || !roots.every((r) => isStr(r) && (r === '~' || r.startsWith('~/') || r.startsWith('/')))) errs.push('param ' + p.key + ': roots must be a non-empty array of absolute paths or ~ paths')
      if (p.git !== undefined && !['required', 'optional', 'none'].includes(String(p.git))) errs.push('param ' + p.key + ': git must be required, optional or none')
    }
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
  if (hs !== undefined) checkCommandVars('hosted_service', isRecord(hs) ? hs.command : undefined, keys, errs)
  if (raw.host_actions !== undefined) checkHostActions(raw.host_actions, keys, errs)
  const adn = raw.admin_display_name
  if (adn !== undefined && (!isStr(adn) || Array.from(adn).length > 8 || /[\[\]［］【】\r\n\u0085\u2028\u2029]/.test(adn))) errs.push('admin_display_name must be 1-8 characters without brackets or line breaks')
  const td = raw.transfer_dir
  if (td !== undefined) {
    if (!isStr(td)) errs.push('transfer_dir must be a non-empty string')
    else {
      for (const m of td.matchAll(TRANSFER_PARAM_REF)) {
        const p = (params ?? []).find((x) => isRecord(x) && x.key === m[1])
        if (!isRecord(p) || (p.type !== 'dir' && p.type !== 'project')) errs.push('transfer_dir: {param:' + m[1] + '} must name a declared dir or project param')
      }
      const rest = td.replace(TRANSFER_PARAM_REF, '').match(/\{[^}]*\}/)
      if (rest) errs.push('transfer_dir: only {param:<key>} is allowed, got ' + rest[0])
      if (!td.replace(TRANSFER_PARAM_REF, '/x').match(/^(~(\/|$)|\/)/)) errs.push('transfer_dir must be an absolute path or start with ~')
    }
  }
  const ro = isRecord(raw.access) && Array.isArray(raw.access.ro) ? raw.access.ro : []
  for (const p of ro) if (typeof p === 'string' && p.includes('{scenario_data}')) errs.push('access.ro must not contain {scenario_data}')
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
    const forbiddenErrs = await loadForbidden(sdir, raw as ScenarioManifest)
    if (forbiddenErrs.length > 0) { for (const p of forbiddenErrs) errors.push(ent.name + ': ' + p); continue }
    out.set(ent.name, raw as ScenarioManifest)
  }
  if (errors.length > 0) throw new ValidationError(errors)
  return out
}
