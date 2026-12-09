import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureGuardFiles, verifyGuardFiles, scanGlobalInstructions, loadCoreTexts } from '../../src/guard/texts.js'
import { makeTmp } from '../helpers/tmpData.js'

const coreText = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'core-text')
const sha = (s: string): string => createHash('sha256').update(s).digest('hex')

async function srcDir(root: string, guard: string, global: string): Promise<string> {
  const d = join(root, 'src-text'); await mkdir(d, { recursive: true })
  await writeFile(join(d, 'guard.md'), guard); await writeFile(join(d, 'global-instructions.md'), global)
  return d
}

// AC-027
test('AC-027 首次落盘：两份文件 0444、index.json 记 sha256、返回绝对路径', async () => {
  const tmp = await makeTmp('guard')
  try {
    const src = await srcDir(tmp.dir, '守则 v1\n', '说明 v1\n')
    const r = await ensureGuardFiles(join(tmp.dir, 'data'), src)
    assert.equal(r.guardFile, join(tmp.dir, 'data', 'guard', 'guard.md'))
    assert.equal(r.globalFile, join(tmp.dir, 'data', 'guard', 'global.md'))
    assert.equal((await stat(r.guardFile)).mode & 0o777, 0o444)
    assert.equal((await stat(r.globalFile)).mode & 0o777, 0o444)
    assert.equal(await readFile(r.guardFile, 'utf8'), '守则 v1\n')
    const idx = JSON.parse(await readFile(join(tmp.dir, 'data', 'guard', 'index.json'), 'utf8'))
    assert.equal(idx.guard.sha256, sha('守则 v1\n')); assert.equal(idx.global.sha256, sha('说明 v1\n'))
  } finally { await tmp.cleanup() }
})

test('AC-027 源文本变化后重启：原子替换、仍 0444、index.json 同步；未变化时不重写', async () => {
  const tmp = await makeTmp('guard')
  try {
    const data = join(tmp.dir, 'data')
    const src = await srcDir(tmp.dir, '守则 v1\n', '说明 v1\n')
    const a = await ensureGuardFiles(data, src)
    const ino1 = (await stat(a.guardFile)).ino
    await ensureGuardFiles(data, src)
    assert.equal((await stat(a.guardFile)).ino, ino1) // 未变化不替换
    await writeFile(join(src, 'guard.md'), '守则 v2\n')
    await ensureGuardFiles(data, src)
    assert.equal(await readFile(a.guardFile, 'utf8'), '守则 v2\n')
    assert.equal((await stat(a.guardFile)).mode & 0o777, 0o444)
    assert.equal((await stat(a.guardFile)).ino === ino1, false) // rename 替换
    const idx = JSON.parse(await readFile(join(data, 'guard', 'index.json'), 'utf8'))
    assert.equal(idx.guard.sha256, sha('守则 v2\n')); assert.equal(idx.global.sha256, sha('说明 v1\n'))
  } finally { await tmp.cleanup() }
})

test('AC-027 目标文件被改成可写或被篡改时，启动会修回内容与权限', async () => {
  const tmp = await makeTmp('guard')
  try {
    const data = join(tmp.dir, 'data'); const src = await srcDir(tmp.dir, 'G\n', 'X\n')
    const a = await ensureGuardFiles(data, src)
    await chmod(a.guardFile, 0o644); await writeFile(a.guardFile, '被改过\n')
    await ensureGuardFiles(data, src)
    assert.equal(await readFile(a.guardFile, 'utf8'), 'G\n')
    assert.equal((await stat(a.guardFile)).mode & 0o777, 0o444)
  } finally { await tmp.cleanup() }
})

test('AC-050 源文件缺失拒绝（缺失即拒绝启动）', async () => {
  const tmp = await makeTmp('guard')
  try {
    const d = join(tmp.dir, 'empty'); await mkdir(d)
    await assert.rejects(ensureGuardFiles(join(tmp.dir, 'data'), d), /guard\.md/)
  } finally { await tmp.cleanup() }
})

test('AC-027 全局说明含密钥样式串、IP、主机名、登录方式关键词时拒绝', async () => {
  const bad = [
    '密钥 sk-abcdefghijklmnopqrstuvwxyz012345', '服务器 192.168.50.20', '主机 nas.example.com', '用 ssh 连', '密码是',
    'token=abc', '0123456789abcdef0123456789abcdef0123', '登录方式', 'https://llm.dxn.com.cn/v1',
  ]
  for (const b of bad) assert.ok(scanGlobalInstructions('说明\n' + b + '\n').length > 0, b)
  assert.deepEqual(scanGlobalInstructions('只在被允许的目录内工作。\n回复语言跟随对方。\n'), [])
  const tmp = await makeTmp('guard')
  try {
    const src = await srcDir(tmp.dir, 'G', '连 192.168.50.20')
    await assert.rejects(ensureGuardFiles(join(tmp.dir, 'data'), src), /global-instructions/)
  } finally { await tmp.cleanup() }
})

test('AC-027 仓库里的全局说明通过扫描，守则含附录 A 的八条', async () => {
  const t = await loadCoreTexts(coreText)
  assert.deepEqual(scanGlobalInstructions(t.globalInstructions), [])
  for (let i = 1; i <= 8; i++) assert.ok(t.guard.includes('\n' + i + '. '), '守则缺第 ' + i + ' 条')
  assert.ok(t.globalInstructions.includes('不使用 git'))
})

// AC-050
test('AC-050 verifyGuardFiles：就绪时返回路径；缺失、权限不符、位于可写根内都拒绝', async () => {
  const tmp = await makeTmp('guard')
  try {
    const data = join(tmp.dir, 'data'); const src = await srcDir(tmp.dir, 'G\n', 'X\n')
    await assert.rejects(verifyGuardFiles(data, []), /missing|缺失|ENOENT/)
    const ok = await ensureGuardFiles(data, src)
    assert.deepEqual(await verifyGuardFiles(data, [join(data, 'workspaces')]), ok)
    await assert.rejects(verifyGuardFiles(data, [data]), /writable|可写/)
    await chmod(ok.globalFile, 0o644)
    await assert.rejects(verifyGuardFiles(data, []), /0444|权限/)
  } finally { await tmp.cleanup() }
})

test('AC-050 verifyGuardFiles：守则文件换成符号链接被拒；属主不是当前用户被拒', async () => {
  const tmp = await makeTmp('guard')
  try {
    const data = join(tmp.dir, 'data'); const src = await srcDir(tmp.dir, 'G\n', 'X\n')
    const ok = await ensureGuardFiles(data, src)
    const myUid = process.getuid!()
    await assert.rejects(verifyGuardFiles(data, [], { uid: myUid + 1 }), /属主/)
    assert.deepEqual(await verifyGuardFiles(data, [], { uid: myUid }), ok)
    // 把 guard.md 换成指向另一份 0444 文件的符号链接：链接目标内容无关紧要，链接本身就不允许
    const other = join(tmp.dir, 'other.md'); await writeFile(other, 'G\n'); await chmod(other, 0o444)
    await rm(ok.guardFile, { force: true }); await symlink(other, ok.guardFile)
    await assert.rejects(verifyGuardFiles(data, []), /不是普通文件/)
  } finally { await tmp.cleanup() }
})

test('核心文本加载：五份都在且含必要占位', async () => {
  const t = await loadCoreTexts(coreText)
  for (const k of ['{envelope_tag}', '{transfer_in}', '{preview_port}', '{preview_dir}', '{agent_cli}']) assert.ok(t.preamble.includes(k), k)
  for (const k of ['{{title_line}}', '{{scenario_hints}}', '{{expires_date}}', '{{base}}']) assert.ok(t.clientProtocolTpl.includes(k), k)
  assert.ok(t.clientHumanTpl.includes('{{url}}') && t.clientHumanTpl.includes('{{md_url}}'))
  assert.ok(!t.clientHumanTpl.includes('{{md_text}}'), '人看的页不放 AI 读的说明原文')
  // 公网预览一节只用现有变量，不含预览密钥或令牌类变量（密钥只经 register 的返回值给到代理）
  assert.ok(t.publicPreview.startsWith('## 公网预览') && t.publicPreview.includes('{preview_port}'))
  assert.deepEqual([...new Set(t.publicPreview.match(/\{[a-z_.]+\}/g))], ['{preview_port}'])
})
