import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loadConfig } from '../../src/config/load.js'
import { ensureGuardFiles, verifyGuardFiles } from '../../src/guard/texts.js'
import { createLoginGuard, makePasswordHash, MAX_SESSIONS, SESSION_TTL_MS } from '../../src/http/admin/login.js'
import { dataPaths } from '../../src/store/paths.js'
import { matchesSensitive } from '../../src/workspace/sensitive.js'
import { FakeClock } from '../helpers/fakeClock.js'
import { makeTmp } from '../helpers/tmpData.js'

// F11 / 拍板 10：敏感名单
test('F11 敏感模式大小写不敏感', () => {
  for (const p of ['.ENV', 'KEY.PEM', 'ID_RSA', 'Credentials.json', 'a.P12', '.SECRETS/k', 'sub/.Env.local']) {
    assert.equal(matchesSensitive(p, ['.env*', '.secrets/', '*.pem', 'id_rsa*', 'credentials*', '*.p12']), true, p)
  }
})

test('拍板 10 默认敏感名单含新增的密钥、凭据与云配置路径', async () => {
  const tmp = await makeTmp('cfg')
  try {
    const path = join(tmp.dir, 'config.json')
    await writeFile(path, JSON.stringify({
      public_base: 'http://127.0.0.1:7300', data_dir: join(tmp.dir, 'd'), agent_api_base: 'http://127.0.0.1:7302',
      inbound: { cidrs: ['192.168.0.0/16'], anchor_file: join(tmp.dir, 'a') }, admin: { display_name: 'x', password_hash: makePasswordHash('p', { N: 1024 }) },
      skills_dir: tmp.dir, projects: {}, runner: { dwc: { seats: ['a'] } },
    }))
    const r = loadConfig(path)
    if ('error' in r) throw new Error(r.error.join(';'))
    const pats = r.config.sensitive_patterns
    for (const f of ['id_ed25519', 'id_ed25519.pub', 'id_ecdsa', 'a.pfx', '.npmrc', '.netrc', '.pypirc', '.aws/credentials', '.ssh/config', '.docker/config.json', 'a.keystore', 'b.jks', '.git-credentials']) {
      assert.equal(matchesSensitive(f, pats), true, f)
    }
    assert.equal(matchesSensitive('README.md', pats), false)
  } finally { await tmp.cleanup() }
})

// F5 / 拍板 12：登录
const hash = makePasswordHash('right', { N: 1024 })

test('F5 并发错误口令：同一时刻只校验有限个，其余直接拒绝，不能 200 个全零延迟通过校验', async () => {
  const g = createLoginGuard({ passwordHash: hash })
  const instant = { now: () => new Date(), sleep: async () => {}, setTimer: () => () => {} }
  const results = await Promise.all(Array.from({ length: 50 }, () => g.attempt('wrong', instant)))
  const verified = results.filter((r) => !r.ok && r.status === 401).length
  assert.ok(verified <= 5, 'verified ' + verified)
  assert.ok(results.filter((r) => !r.ok && r.status === 429).length >= 45)
})

test('拍板 12 会话：7 天绝对过期，不因使用续期', async () => {
  const clock = new FakeClock(); const g = createLoginGuard({ passwordHash: hash })
  const r = await g.attempt('right', clock)
  assert.ok(r.ok)
  if (!r.ok) return
  await clock.advance(SESSION_TTL_MS - 1000)
  assert.equal(g.verify(r.cookie), true)
  await clock.advance(2000)
  assert.equal(g.verify(r.cookie), false)
})

test('拍板 12 会话：同时有效上限 10，超出淘汰最旧的', async () => {
  const clock = new FakeClock(); const g = createLoginGuard({ passwordHash: hash })
  const cookies: string[] = []
  for (let i = 0; i < MAX_SESSIONS + 2; i++) { const r = await g.attempt('right', clock); if (r.ok) cookies.push(r.cookie) }
  assert.equal(g.verify(cookies[0]), false)
  assert.equal(g.verify(cookies[1]), false)
  assert.equal(g.verify(cookies[2]), true)
  assert.equal(g.verify(cookies[cookies.length - 1]), true)
})

// F16 守则内容核对
test('F16 守则文件内容被改写（权限仍是 0444）时核验失败', async () => {
  const tmp = await makeTmp('gh')
  try {
    const src = join(tmp.dir, 'src'); await mkdir(src)
    await writeFile(join(src, 'guard.md'), '守则\n'); await writeFile(join(src, 'global-instructions.md'), '说明\n')
    const data = join(tmp.dir, 'data')
    const g = await ensureGuardFiles(data, src)
    await verifyGuardFiles(data, [join(tmp.dir, 'ws')])
    await chmod(g.guardFile, 0o644); await writeFile(g.guardFile, '被改写\n'); await chmod(g.guardFile, 0o444)
    await assert.rejects(verifyGuardFiles(data, [join(tmp.dir, 'ws')]), /内容与索引不符/)
  } finally { await tmp.cleanup() }
})

// F17
test('F17 链接编号拼路径前校验，.. 与分隔符被拒', () => {
  const p = dataPaths('/data')
  assert.equal(p.link('lk_00000001'), '/data/links/lk_00000001')
  for (const bad of ['..', '../x', 'lk_/../x', '', 'lk_a/b', 'x']) assert.throws(() => p.link(bad), /invalid link id/, bad)
})
