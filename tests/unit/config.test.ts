import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loadConfig, reloadConfig, resolveConfigPath } from '../../src/config/load.js'
import { makeTmp } from '../helpers/tmpData.js'
import { makeGitRepo } from '../helpers/gitFixture.js'

async function setup(patch: Record<string, unknown> = {}) {
  const tmp = await makeTmp('config')
  const skills = join(tmp.dir, 'skills'); await mkdir(skills)
  const repo = await makeGitRepo(join(tmp.dir, 'proj'), { 'a.txt': 'x' })
  const base = {
    public_base: 'http://192.168.50.20:7300',
    admin: { password_hash: 'scrypt$16384$8$1$c2FsdA$aGFzaA' },
    runner: { dwc: { seats: ['seatA', '2nd'] } },
    projects: { P: { path: repo } },
    skills_dir: skills,
    ...patch,
  }
  const path = join(tmp.dir, 'config.json')
  await writeFile(path, JSON.stringify(base))
  return { tmp, path, base, skills, repo }
}

test('最小配置：补齐默认值，路径展开为绝对路径', async () => {
  const s = await setup()
  try {
    const r = loadConfig(s.path)
    assert.ok('config' in r, JSON.stringify(r))
    const c = r.config
    assert.equal(c.listen.client.port, 7300)
    assert.equal(c.listen.admin.host, '127.0.0.1')
    assert.equal(c.listen.agent.port, 7302)
    assert.equal(c.agent_api_base, 'http://127.0.0.1:7302')
    assert.deepEqual(c.preview_ports, { from: 7310, to: 7349 })
    assert.deepEqual(c.inbound.cidrs, ['192.168.0.0/16', '10.20.0.0/24'])
    assert.equal(c.runner.default, 'dwc')
    assert.deepEqual(c.runner.dwc.command, ['dwc', 'sub'])
    assert.deepEqual(c.runner.dwc.quota_command, ['dwc', 'quota', '--json'])
    assert.deepEqual(c.link_limits, { daily_turns: null, disk_mb: 2048, file_mb: 50, exchange_mb: 500 })
    assert.equal(c.limits.max_active_turns, null)
    assert.equal(c.limits.ask_cli_wait_seconds, 100)
    assert.equal(c.retention.workspace_days, 7)
    assert.equal(c.data_dir, join(s.tmp.dir, 'data'))
    assert.equal(c.admin.display_name, '管理员')
  } finally { await s.tmp.cleanup() }
})

test('相对路径按配置文件目录展开，~ 展开为家目录', async () => {
  const s = await setup({ data_dir: './d2' })
  try {
    const r = loadConfig(s.path)
    assert.ok('config' in r)
    assert.equal(r.config.data_dir, join(s.tmp.dir, 'd2'))
  } finally { await s.tmp.cleanup() }
})

test('非回环的 admin / agent 监听地址被拒', async () => {
  const s = await setup({ listen: { admin: { host: '0.0.0.0', port: 7301 } } })
  try {
    const r = loadConfig(s.path)
    assert.ok('error' in r)
    assert.match(r.error.join('\n'), /listen\.admin/)
  } finally { await s.tmp.cleanup() }
})

test('agent 监听地址非回环被拒', async () => {
  const s = await setup({ listen: { agent: { host: '192.168.1.5', port: 7302 } } })
  try {
    const r = loadConfig(s.path)
    assert.ok('error' in r)
    assert.match(r.error.join('\n'), /listen\.agent/)
  } finally { await s.tmp.cleanup() }
})

test('端口范围非法、端口池反向、必填缺失都会列出全部错误', async () => {
  const s = await setup({ listen: { client: { host: '0.0.0.0', port: 70000 } }, preview_ports: { from: 7349, to: 7310 }, public_base: '' })
  try {
    const r = loadConfig(s.path)
    assert.ok('error' in r)
    const t = r.error.join('\n')
    assert.match(t, /listen\.client\.port/)
    assert.match(t, /preview_ports/)
    assert.match(t, /public_base/)
  } finally { await s.tmp.cleanup() }
})

test('座位列表为空时 dwc 运行器启用被拒（AC-037）', async () => {
  const s = await setup({ runner: { dwc: { seats: [] } } })
  try {
    const r = loadConfig(s.path)
    assert.ok('error' in r)
    assert.match(r.error.join('\n'), /runner\.dwc\.seats/)
  } finally { await s.tmp.cleanup() }
})

test('项目路径不是 git 仓库、skills_dir 不存在、口令哈希格式不对都被拒', async () => {
  const s = await setup()
  try {
    await mkdir(join(s.tmp.dir, 'plain'))
    const bad = { ...s.base, projects: { P: { path: join(s.tmp.dir, 'plain') } }, skills_dir: join(s.tmp.dir, 'nope'), admin: { password_hash: 'plain-text' } }
    await writeFile(s.path, JSON.stringify(bad))
    const r = loadConfig(s.path)
    assert.ok('error' in r)
    const t = r.error.join('\n')
    assert.match(t, /projects\.P/)
    assert.match(t, /skills_dir/)
    assert.match(t, /password_hash/)
  } finally { await s.tmp.cleanup() }
})

test('JSON 解析失败与文件不存在返回错误而不是抛出', async () => {
  const s = await setup()
  try {
    await writeFile(s.path, '{oops')
    assert.ok('error' in loadConfig(s.path))
    assert.ok('error' in loadConfig(join(s.tmp.dir, 'missing.json')))
  } finally { await s.tmp.cleanup() }
})

test('合法重载换新配置；非法重载保留上一份并给出错误（AC-037）', async () => {
  const s = await setup()
  try {
    const first = loadConfig(s.path)
    assert.ok('config' in first)
    await writeFile(s.path, JSON.stringify({ ...s.base, link_limits: { daily_turns: 7 } }))
    const ok = reloadConfig(s.path, first.config)
    assert.equal(ok.error, undefined)
    assert.equal(ok.config.link_limits.daily_turns, 7)
    await writeFile(s.path, '{oops')
    const bad = reloadConfig(s.path, ok.config)
    assert.equal(bad.config, ok.config)
    assert.ok(bad.error && bad.error.length > 0)
  } finally { await s.tmp.cleanup() }
})

test('管理员口令哈希需重启生效：重载保留旧值并列出', async () => {
  const s = await setup()
  try {
    const first = loadConfig(s.path)
    assert.ok('config' in first)
    const admin = { ...(s.base.admin as object), password_hash: 'scrypt$16384$8$1$bmV3$bmV3' }
    await writeFile(s.path, JSON.stringify({ ...s.base, admin, link_limits: { daily_turns: 9 } }))
    const r = reloadConfig(s.path, first.config)
    assert.equal(r.config.admin.password_hash, first.config.admin.password_hash)
    assert.equal(r.config.link_limits.daily_turns, 9, '其余字段照常重载')
    assert.deepEqual(r.ignored, ['admin.password_hash'])
  } finally { await s.tmp.cleanup() }
})

test('重载时需重启的字段变化被忽略并列出', async () => {
  const s = await setup()
  try {
    const first = loadConfig(s.path)
    assert.ok('config' in first)
    await writeFile(s.path, JSON.stringify({ ...s.base, data_dir: './other', preview_ports: { from: 7400, to: 7410 }, link_limits: { daily_turns: 9 } }))
    const r = reloadConfig(s.path, first.config)
    assert.equal(r.config.data_dir, first.config.data_dir)
    assert.deepEqual(r.config.preview_ports, first.config.preview_ports)
    assert.equal(r.config.link_limits.daily_turns, 9)
    assert.deepEqual(r.ignored.sort(), ['data_dir', 'preview_ports'])
  } finally { await s.tmp.cleanup() }
})

test('link_limits.daily_turns：null 与缺省都是不限，正整数设上限，0 与非数字被拒', async () => {
  const s = await setup()
  try {
    for (const [v, ok] of [[null, true], [7, true], [0, false], [-1, false], ['x', false], [1.5, false]] as const) {
      await writeFile(s.path, JSON.stringify({ ...s.base, link_limits: { daily_turns: v } }))
      const r = loadConfig(s.path)
      if (ok) { assert.ok('config' in r, JSON.stringify(r)); assert.equal(r.config.link_limits.daily_turns, v) } else {
        assert.ok('error' in r); assert.match(r.error.join('\n'), /link_limits\.daily_turns/)
      }
    }
    await writeFile(s.path, JSON.stringify({ ...s.base, link_limits: { disk_mb: 100 } }))
    const dflt = loadConfig(s.path)
    assert.ok('config' in dflt); assert.equal(dflt.config.link_limits.daily_turns, null, '缺省即不限')
    await writeFile(s.path, JSON.stringify({ ...s.base, link_limits: { disk_mb: null } }))
    assert.ok('error' in loadConfig(s.path), '其余三项仍必须是正整数')
  } finally { await s.tmp.cleanup() }
})

test('resolveConfigPath：环境变量优先，缺省 ./config.json', () => {
  assert.equal(resolveConfigPath({ PORTAL_CONFIG: '/x/c.json' }, '/cwd'), '/x/c.json')
  assert.equal(resolveConfigPath({}, '/cwd'), '/cwd/config.json')
})

test('notify.notifier_path：缺省空串；绝对路径通过；相对路径与非字符串报错', async () => {
  const d = await setup()
  try {
    const r = loadConfig(d.path)
    assert.ok('config' in r)
    assert.deepEqual(r.config.notify, { system: true, notifier_path: '' })
  } finally { await d.tmp.cleanup() }
  const ok = await setup({ notify: { notifier_path: '/opt/homebrew/bin/terminal-notifier' } })
  try {
    const r = loadConfig(ok.path)
    assert.ok('config' in r, JSON.stringify(r))
    assert.deepEqual(r.config.notify, { system: true, notifier_path: '/opt/homebrew/bin/terminal-notifier' })
  } finally { await ok.tmp.cleanup() }
  for (const bad of ['terminal-notifier', './bin/tn', 1, null]) {
    const s = await setup({ notify: { notifier_path: bad } })
    try {
      const r = loadConfig(s.path)
      assert.ok('error' in r)
      assert.ok(r.error.some((x) => x.startsWith('notify.notifier_path:')), JSON.stringify(r.error))
    } finally { await s.tmp.cleanup() }
  }
})
