import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig, resolveConfigPath } from './config/load.js'
import { checkFirewall } from './guard/firewall.js'
import { A, loadCoreTexts, scanGlobalInstructions } from './guard/texts.js'
import { makePasswordHash } from './http/admin/login.js'
import { loadScenarios } from './scenario/registry.js'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const out = (s: string): void => { process.stdout.write(s + '\n') }
const err = (s: string): void => { process.stderr.write(s + '\n') }

async function readStdinLine(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0] ?? ''
}

/** init-admin：从标准输入读口令（一行），把 scrypt 哈希写进配置文件的 admin.password_hash；口令明文不落盘。 */
async function initAdmin(path: string): Promise<number> {
  const password = process.env.PORTAL_ADMIN_PASSWORD ?? (await readStdinLine())
  if (password.length < 8) { err('口令至少 8 个字符（从标准输入读一行，或设环境变量 PORTAL_ADMIN_PASSWORD）'); return 2 }
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  const admin = (raw.admin ?? {}) as Record<string, unknown>
  admin.password_hash = makePasswordHash(password)
  raw.admin = admin
  writeFileSync(path, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 })
  out('已写入 ' + path + ' 的 admin.password_hash')
  return 0
}

/** check-config：配置、场景目录、核心文本与全局说明的静态检查；返回非零表示不可启动。 */
async function checkConfig(path: string): Promise<number> {
  const r = loadConfig(path)
  if ('error' in r) { err('配置不可用：'); for (const e of r.error) err('  - ' + e); return 1 }
  const problems: string[] = []
  try { await loadScenarios(join(REPO, 'scenarios')) } catch (e) { problems.push('场景目录：' + (e as { errors?: string[] }).errors?.join('；') ) }
  try {
    const t = await loadCoreTexts(join(REPO, 'core-text'))
    problems.push(...scanGlobalInstructions(t.globalInstructions).map((p) => '全局说明含不允许的内容：' + p))
  } catch (e) { problems.push('核心文本：' + (e instanceof Error ? e.message : String(e))) }
  if (problems.length) { err('检查未通过：'); for (const p of problems) err('  - ' + p); return 1 }
  out('配置检查通过')
  return 0
}

/** check-firewall：端口池放行自检；未装时打印管理员一次性安装步骤。 */
async function checkFw(path: string): Promise<number> {
  const r = loadConfig(path)
  if ('error' in r) { err('配置不可用：' + r.error.join('；')); return 1 }
  const c = await checkFirewall(r.config)
  if (c.ok) { out('端口池放行条齐全'); return 0 }
  err(A.firewallSteps(r.config, c.missing))
  return 1
}

/** render-plist：用本机 node 与仓库路径渲染 launchd 模板，输出到标准输出。 */
function renderPlist(path: string): number {
  const tpl = readFileSync(join(REPO, 'deploy', 'com.agent-portal.plist.tpl'), 'utf8')
  const nodeDir = dirname(process.execPath)
  // dwc 默认装在 ~/.local/bin，launchd 的默认 PATH 不含它
  const pathDirs = [...new Set([nodeDir, join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/opt/homebrew/opt/node@22/bin', '/usr/local/bin', '/usr/bin', '/bin'])]
  const vars: Record<string, string> = {
    LABEL: 'com.agent-portal', NODE: process.execPath, REPO, CONFIG: resolve(path), PATH: pathDirs.join(':'), LOG_DIR: join(REPO, 'data', 'logs'),
  }
  out(tpl.replace(/\{\{(\w+)\}\}/g, (m, k: string) => vars[k] ?? m))
  return 0
}

async function main(): Promise<number> {
  const [cmd, ...rest] = process.argv.slice(2)
  const i = rest.indexOf('--config')
  const path = i >= 0 ? rest[i + 1] : resolveConfigPath(process.env, process.cwd())
  switch (cmd) {
    case 'init-admin': return initAdmin(path)
    case 'check-config': return checkConfig(path)
    case 'check-firewall': return checkFw(path)
    case 'render-plist': return renderPlist(path)
    default:
      err('用法：cli.ts <init-admin | check-config | check-firewall | render-plist> [--config <配置文件>]')
      return 2
  }
}

main().then((code) => { process.exit(code) }, (e: unknown) => { err(e instanceof Error ? e.message : String(e)); process.exit(1) })
