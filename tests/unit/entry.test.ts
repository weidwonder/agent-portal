import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isHuman, renderEntry, type EntryTexts } from '../../src/http/client/entry.js'
import { sampleLink } from '../helpers/sampleLink.js'
import type { PortalConfig } from '../../src/types/config.js'

const cfg = { public_base: 'https://p.example.com' } as PortalConfig
const texts: EntryTexts = {
  humanPage: '<div id="prompt">请打开此链接，按照其中的指导帮助我完成任务：{{url}}</div><small>{{md_url}}</small>',
  protocol: '# 任务：{{title_line}}\n{{scenario_hints}}\n到 {{expires_date}}\ncurl.exe "{{base}}/hello"\n',
  scenarioHints: '11. 场景提示',
  titleLine: '演示',
}

test('isHuman：Accept 含 text/html 或 Sec-Fetch-Dest=document 为人', () => {
  assert.equal(isHuman({ accept: 'text/html,application/xhtml+xml', query: {} }), true)
  assert.equal(isHuman({ secFetchDest: 'document', query: {} }), true)
})
test('isHuman：curl 默认头与 Accept */* 为 AI', () => {
  assert.equal(isHuman({ query: {} }), false)
  assert.equal(isHuman({ accept: '*/*', query: {} }), false)
})
test('isHuman：format 参数覆盖判据', () => {
  assert.equal(isHuman({ accept: 'text/html', query: { format: 'md' } }), false)
  assert.equal(isHuman({ accept: '*/*', query: { format: 'html' } }), true)
  assert.equal(isHuman({ secFetchDest: 'document', query: { format: 'md' } }), false)
})

test('renderEntry md：展开地址、有效期，不含管理员与内部信息', () => {
  const link = sampleLink({ token: 'TOK123', agent_key: 'SECRETKEY', label: '给张三' })
  const md = renderEntry(link, 'md', texts, cfg)
  assert.ok(md.includes('https://p.example.com/l/TOK123/hello'))
  assert.ok(md.includes('2026-01-08'))
  assert.ok(md.includes('场景提示'))
  assert.ok(!md.includes('SECRETKEY'))
  assert.ok(!md.includes('给张三'))
  assert.ok(!/<[a-z]+[ >]/i.test(md), '无 HTML 标签')
  assert.ok(!md.includes('{{'))
})
test('renderEntry html：提示词含链接，底部小字指向 format=md，转义', () => {
  const link = sampleLink({ token: 'TOK123' })
  const html = renderEntry(link, 'html', texts, cfg)
  assert.ok(html.includes('请打开此链接，按照其中的指导帮助我完成任务：https://p.example.com/l/TOK123'))
  assert.ok(html.includes('https://p.example.com/l/TOK123?format=md'))
  assert.ok(!html.includes('{{'))
})
test('renderEntry：public_base 末尾斜杠不产生双斜杠', () => {
  const md = renderEntry(sampleLink({ token: 'T' }), 'md', texts, { public_base: 'https://p.example.com/' } as PortalConfig)
  assert.ok(md.includes('https://p.example.com/l/T/hello'))
})
test('renderEntry：html 转义地址里的引号与尖括号', () => {
  const html = renderEntry(sampleLink({ token: 'T' }), 'html', texts, { public_base: 'https://p.example.com/a"b<c' } as PortalConfig)
  assert.ok(html.includes('a&quot;b&lt;c'))
  assert.ok(!html.includes('a"b'))
})

test('renderEntry html：人看的页不含 AI 读的说明原文，没有未展开的占位', () => {
  const link = sampleLink({ token: 'TOK123' })
  const cfg2 = { public_base: 'https://p.example.com' } as PortalConfig
  const real = { ...texts, humanPage: readFileSync(join(import.meta.dirname, '../../core-text/client-human.html.tpl'), 'utf8') }
  const md = renderEntry(link, 'md', real, cfg2)
  const html = renderEntry(link, 'html', real, cfg2)
  const firstMdLine = md.split('\n').find((l) => l.trim().length > 8)!
  assert.ok(!html.includes(firstMdLine.trim()), '说明原文只给 AI，不出现在人看的页里')
  assert.ok(html.includes('https://p.example.com/l/TOK123?format=md'), '底部保留给 AI 的退路地址')
  assert.ok(!html.includes('{{'))
  assert.ok(!html.includes(link.agent_key))
})

test('真实的人提示页模板：单栏只放给人的提示，沿用原型主题，没有另一套蓝色', () => {
  const tpl = readFileSync(join(import.meta.dirname, '../../core-text/client-human.html.tpl'), 'utf8')
  assert.doesNotMatch(tpl, /md_text|class="two"|<pre/)
  assert.match(tpl, /class="bar"><span class="mono">\{\{url\}\}/)
  for (const k of ['--background: #f5f6f8', '--primary: #222', '--border: #e1e4e8']) assert.ok(tpl.includes(k), k)
  assert.doesNotMatch(tpl, /#2563eb|#1d4ed8/)
  assert.ok(tpl.includes('id="copy"') && tpl.includes('id="prompt"'))
})
