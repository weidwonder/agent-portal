import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isHuman, renderEntry, type EntryTexts } from '../../src/http/client/entry.js'
import { sampleLink } from '../helpers/sampleLink.js'
import type { PortalConfig } from '../../src/types/config.js'

const cfg = { public_base: 'https://p.example.com' } as PortalConfig
const texts: EntryTexts = {
  humanPage: '<h1>{{title}}</h1><input value="{{prompt}}"><small>{{md_url}}</small>',
  protocol: '# 任务：{{title_line}}\n{{scenario_hints}}\n到 {{expires_date}}\ncurl.exe "{{base}}/hello"\n',
  humanPrompt: '请打开此链接，按照其中的指导帮助我完成任务：{{url}}',
  humanTitle: '这个页面不是给你看的',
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
test('renderEntry：html 转义提示词里的引号', () => {
  const t = { ...texts, humanPrompt: 'a"b<{{url}}' }
  const html = renderEntry(sampleLink({ token: 'T' }), 'html', t, cfg)
  assert.ok(html.includes('a&quot;b&lt;'))
})
