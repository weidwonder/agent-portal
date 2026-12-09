import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { copyFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createLoginGuard } from '../../src/http/admin/login.js'
import { systemClock } from '../../src/util/clock.js'
import { http, makeEnv, PASSWORD } from '../helpers/portalEnv.js'

const run = promisify(execFile)
const REPO = join(import.meta.dirname, '..', '..')
const cli = (args: string[], env: Record<string, string> = {}, input?: string) => {
  const p = run(process.execPath, ['--import', 'tsx', join(REPO, 'src', 'cli.ts'), ...args], { cwd: REPO, env: { ...process.env, ...env } })
  if (input !== undefined) p.child.stdin?.end(input)
  return p.then((r) => ({ code: 0, out: r.stdout, err: r.stderr }), (e: { code?: number; stdout?: string; stderr?: string }) => ({ code: e.code ?? 1, out: e.stdout ?? '', err: e.stderr ?? '' }))
}

test('AC-041 launchd 模板：渲染后通过 plutil 校验，PATH 含 node 所在目录，入口是 tsx 加载的 main', async (t) => {
  const plutil = await run('plutil', ['-help']).then(() => true, () => false)
  const e = await makeEnv({ noLogin: true })
  try {
    const out = await cli(['render-plist', '--config', join(e.tmp.dir, 'config.json')])
    assert.equal(out.code, 0, out.err)
    assert.ok(!out.out.includes('{{'), '占位符全部展开')
    const file = join(e.tmp.dir, 'portal.plist')
    await writeFile(file, out.out)
    if (plutil) await run('plutil', ['-lint', file]); else t.diagnostic('本机没有 plutil，跳过校验')
    const nodeDir = join(process.execPath, '..')
    assert.match(out.out, new RegExp('<key>PATH</key>\\s*<string>[^<]*' + nodeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[^<]*</string>'))
    assert.ok(out.out.includes('/opt/homebrew/bin') && out.out.includes('node@22'))
    assert.ok(out.out.includes('<string>' + process.execPath + '</string>') && out.out.includes('src/main.ts'))
    assert.ok(out.out.includes('<string>' + join(e.tmp.dir, 'config.json') + '</string>'))
    assert.ok(out.out.includes('<key>KeepAlive</key>'))
  } finally { await e.close() }
})

test('AC-041 init-admin 写入口令哈希、check-config 报可读错误、check-firewall 未装时给安装步骤', async () => {
  const e = await makeEnv({ noLogin: true, noAnchor: true })
  try {
    const path = join(e.tmp.dir, 'config.json')
    const copy = join(e.tmp.dir, 'config2.json')
    await copyFile(path, copy)
    assert.equal((await cli(['init-admin', '--config', copy], {}, 'short\n')).code, 2, '口令太短不写入')
    const ok = await cli(['init-admin', '--config', copy], {}, 'a long enough password\n')
    assert.equal(ok.code, 0, ok.err)
    const written = JSON.parse(await readFile(copy, 'utf8'))
    assert.match(written.admin.password_hash, /^scrypt\$\d+\$\d+\$\d+\$/)
    assert.ok(!(await readFile(copy, 'utf8')).includes('a long enough password'), '口令明文不落盘')
    const g = createLoginGuard({ passwordHash: written.admin.password_hash })
    assert.equal((await g.attempt('a long enough password', systemClock)).ok, true)

    assert.equal((await cli(['check-config', '--config', path])).code, 0)
    const bad = { ...JSON.parse(await readFile(path, 'utf8')), listen: { admin: { host: '0.0.0.0', port: 7301 } }, skills_dir: '/no/such/dir' }
    await writeFile(copy, JSON.stringify(bad))
    const r = await cli(['check-config', '--config', copy])
    assert.equal(r.code, 1)
    assert.match(r.err, /listen\.admin\.host.*回环/); assert.match(r.err, /skills_dir/)

    const fw = await cli(['check-firewall', '--config', path])
    assert.equal(fw.code, 1); assert.match(fw.err, /dwc install --system/)
    assert.equal(PASSWORD.length > 0, true)

    // 开启 preview_proxy：预览不对外开放端口，自检直接通过
    await writeFile(copy, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), preview_proxy: true }))
    const viaPortal = await cli(['check-firewall', '--config', copy])
    assert.equal(viaPortal.code, 0, viaPortal.err); assert.match(viaPortal.out, /preview_proxy/)
  } finally { await e.close() }
})

test('AC-041 宿主启动：main 起三个监听，管理页可取、客户端与代理口按各自路由应答，SIGHUP 重载、SIGTERM 退出', { timeout: 60_000 }, async () => {
  const e = await makeEnv({ noLogin: true })
  const path = join(e.tmp.dir, 'config.json')
  await e.servers.close(); await e.portal.stop() // 让出端口，改由独立进程监听
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], { cwd: REPO, env: { ...process.env, PORTAL_CONFIG: path } })
  let out = ''
  child.stdout.on('data', (d: Buffer) => { out += d.toString() })
  child.stderr.on('data', (d: Buffer) => { out += d.toString() })
  const until = async (re: RegExp): Promise<void> => { for (let i = 0; i < 300 && !re.test(out); i++) await new Promise((r) => { setTimeout(r, 100) }); assert.match(out, re) }
  try {
    await until(/agent-portal 已启动/)
    assert.equal((await http(e.client, 'GET', '/l/NOSUCH/messages')).status, 401)
    const admin = await http(e.admin, 'GET', '/admin/')
    assert.equal(admin.status, 200); assert.match(admin.text, /<html/i)
    assert.equal((await http(e.admin, 'GET', '/')).status, 302)
    assert.equal((await http(e.agentBase, 'GET', '/agent/whoami')).status, 401)
    child.kill('SIGHUP')
    await until(/配置已重载/)
    child.kill('SIGTERM')
    const code = await new Promise<number | null>((r) => { child.once('exit', (c) => { r(c) }) })
    assert.equal(code, 0)
  } finally { child.kill('SIGKILL'); await e.tmp.cleanup().catch(() => undefined) }
})

test('配置非法时 main 拒绝启动并列出原因', async () => {
  const e = await makeEnv({ noLogin: true })
  try {
    const path = join(e.tmp.dir, 'bad.json')
    await writeFile(path, JSON.stringify({ public_base: 'nope' }))
    const r = await run(process.execPath, ['--import', 'tsx', 'src/main.ts'], { cwd: REPO, env: { ...process.env, PORTAL_CONFIG: path } }).then(() => ({ code: 0, err: '' }), (x: { code?: number; stderr?: string }) => ({ code: x.code ?? 1, err: x.stderr ?? '' }))
    assert.equal(r.code, 1); assert.match(r.err, /拒绝启动/); assert.match(r.err, /public_base/)
  } finally { await e.close() }
})
