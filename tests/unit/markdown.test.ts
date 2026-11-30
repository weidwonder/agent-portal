import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FDocument, FElement, type FNode } from '../e2e/fakeDom.js'
// @ts-expect-error 无构建的 ES module，没有类型声明
import { renderMarkdown, linkKind } from '../../web/shared/markdown.mjs'

const doc = new FDocument()
const ALLOWED_TAGS = new Set(['div', 'p', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'strong', 'em', 'del', 'a'])
const ALLOWED_ATTRS = new Set(['class', 'href', 'rel', 'target', 'start'])

/** 序列化成简化 HTML 便于断言结构；文字原样输出（不转义），属性只带 href。 */
function ser(n: FNode): string {
  if (!(n instanceof FElement)) return n.textContent
  const href = n.getAttribute('href')
  const tag = n.tagName
  return '<' + tag + (href !== null ? ' href="' + href + '"' : '') + '>' + n.childNodes.map(ser).join('') + '</' + tag + '>'
}
const md = (t: string) => ser(renderMarkdown(t, doc))
const body = (t: string) => md(t).replace(/^<div>/, '').replace(/<\/div>$/, '')
const walk = (n: FNode, fn: (e: FElement) => void): void => { if (n instanceof FElement) { fn(n); n.childNodes.forEach((c) => walk(c, fn)) } }

/** 渲染结果里不得出现白名单外的标签与属性，链接目标必须通过 linkKind；返回所有链接。 */
function audit(t: string): FElement[] {
  const links: FElement[] = []
  walk(renderMarkdown(t, doc), (e) => {
    assert.ok(ALLOWED_TAGS.has(e.tagName), '标签 ' + e.tagName)
    for (const k of e.attrs.keys()) assert.ok(ALLOWED_ATTRS.has(k), '属性 ' + k)
    if (e.tagName === 'a') {
      links.push(e)
      assert.ok(linkKind(e.getAttribute('href') ?? ''), 'href ' + e.getAttribute('href'))
      assert.equal(e.getAttribute('rel'), 'noopener noreferrer')
    }
  })
  return links
}

test('标题、段落、单个换行保留为换行', () => {
  assert.equal(body('# 一级\n## 二级\n正文第一行\n第二行\n\n新段'), '<h1>一级</h1><h2>二级</h2><p>正文第一行<br></br>第二行</p><p>新段</p>')
  assert.equal(body('#不是标题'), '<p>#不是标题</p>')
})

test('加粗、斜体、删除线、行内代码、转义', () => {
  assert.equal(body('**粗** *斜* _斜2_ __粗2__ ~~删~~ `c`'), '<p><strong>粗</strong> <em>斜</em> <em>斜2</em> <strong>粗2</strong> <del>删</del> <code>c</code></p>')
  assert.equal(body('snake_case_name 2*3*4'), '<p>snake_case_name 2<em>3</em>4</p>')
  assert.equal(body('\\*不是斜体\\*'), '<p>*不是斜体*</p>')
  assert.equal(body('行内 `**不解析** <b>`'), '<p>行内 <code>**不解析** <b></code></p>')
})

test('代码块：内容原样，不解析语法', () => {
  assert.equal(body('```js\nconst a = **1**\n\n<b>x</b>\n```\n后文'), '<pre><code>const a = **1**\n\n<b>x</b></code></pre><p>后文</p>')
  assert.equal(body('~~~\n未闭合\n- 项'), '<pre><code>未闭合\n- 项</code></pre>')
})

test('列表：有序、无序、嵌套、起始序号', () => {
  assert.equal(body('- a\n- b\n  - b1\n  - b2\n- c'), '<ul><li>a</li><li>b<ul><li>b1</li><li>b2</li></ul></li><li>c</li></ul>')
  assert.equal(body('1. 一\n2. 二\n   - 子\n3. 三'), '<ol><li>一</li><li>二<ul><li>子</li></ul></li><li>三</li></ol>')
  assert.equal(body('3. 三\n4. 四'), '<ol><li>三</li><li>四</li></ol>')
  assert.equal(renderMarkdown('3. 三\n4. 四', doc).querySelector('ol')!.getAttribute('start'), '3')
  assert.equal(body('文字\n- 紧跟的列表'), '<p>文字</p><ul><li>紧跟的列表</li></ul>')
  assert.equal(body('- a\n\n- b'), '<ul><li><p>a</p></li><li><p>b</p></li></ul>')
})

test('引用、分隔线', () => {
  assert.equal(body('> 引用一\n> 引用二\n>\n> - 列表'), '<blockquote><p>引用一<br></br>引用二</p><ul><li>列表</li></ul></blockquote>')
  assert.equal(body('上\n\n---\n\n下'), '<p>上</p><hr></hr><p>下</p>')
  assert.equal(body('> > 嵌套'), '<blockquote><blockquote><p>嵌套</p></blockquote></blockquote>')
})

test('表格：GFM 管道表，单元格内行内语法生效，列数以表头为准', () => {
  assert.equal(body('| 名称 | 值 |\n| --- | :-: |\n| **a** | 1 |\n| b |\n\n后'),
    '<div><table><thead><tr><th>名称</th><th>值</th></tr></thead><tbody><tr><td><strong>a</strong></td><td>1</td></tr><tr><td>b</td><td></td></tr></tbody></table></div><p>后</p>')
  assert.equal(body('a | b\nnot a table'), '<p>a | b<br></br>not a table</p>')
  assert.equal(renderMarkdown('|a|b|\n|-|-|\n|1|2|', doc).querySelector('div')!.className, 'md-scroll')
})

test('链接：写法链接、裸网址（去尾标点）、站内相对路径、mailto', () => {
  assert.equal(body('见 [文档](https://example.com/a?b=1) 与 http://192.168.1.5:5301/x。'), '<p>见 <a href="https://example.com/a?b=1">文档</a> 与 <a href="http://192.168.1.5:5301/x">http://192.168.1.5:5301/x</a>。</p>')
  assert.equal(body('(see https://a.example/p).'), '<p>(see <a href="https://a.example/p">https://a.example/p</a>).</p>')
  assert.equal(body('[x](/l/tok/files/a.png) [y](mailto:a@b.cc) [z](./a.html#h)'), '<p><a href="/l/tok/files/a.png">x</a> <a href="mailto:a@b.cc">y</a> <a href="./a.html#h">z</a></p>')
  const [ext, rel] = audit('[e](https://e.example) [r](/p)')
  assert.equal(ext.getAttribute('target'), '_blank'); assert.equal(ext.getAttribute('rel'), 'noopener noreferrer')
  assert.equal(rel.getAttribute('target'), null)
})

test('图片不渲染：显示为链接文字', () => {
  assert.equal(body('![示意图](https://e.example/a.png)'), '<p><a href="https://e.example/a.png">示意图</a></p>')
  assert.equal(body('![](javascript:alert(1))'), '<p>![](javascript:alert(1))</p>')
  audit('![x](https://e.example/a.png) ![y](data:image/png;base64,AAAA)')
})

test('XSS：原始 HTML 一律当文字，不产生元素或属性', () => {
  const payloads = ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '<a href="javascript:alert(1)" onclick="x()">k</a>', '<iframe src="//e"></iframe>', '<svg/onload=alert(1)>', '<div style="x">']
  for (const p of payloads) {
    audit(p)
    assert.equal(body(p), '<p>' + p + '</p>')
    audit('# ' + p); audit('> ' + p); audit('- ' + p); audit('**' + p + '**'); audit('| ' + p + ' | x |\n|---|---|\n| ' + p + ' | y |')
  }
})

test('XSS：危险协议与变形写法都显示为纯文字', () => {
  for (const u of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html;base64,PHNjcmlwdD4=', 'vbscript:x', 'java\tscript:alert(1)', ' javascript:alert(1)', '//evil.example/x', '\\\\evil\\x', 'file:///etc/passwd', 'foo:bar', '&#106;avascript:alert(1)']) {
    const links = audit('[点我](' + u.replace(/ /g, '%20').replace(/^%20/, ' ') + ') ' + u)
    for (const a of links) assert.ok(!/^(javascript|data|vbscript|file):/i.test((a.getAttribute('href') ?? '').trim()), u)
  }
  assert.equal(body('[点我](javascript:alert(1))'), '<p>[点我](javascript:alert(1))</p>')
  assert.equal(body('javascript:alert(1)'), '<p>javascript:alert(1)</p>')
  assert.equal(linkKind('//evil.example'), null); assert.equal(linkKind('foo:bar'), null); assert.equal(linkKind('/ok?a=b:c'), 'relative')
})

test('XSS：代码块与表格里的 HTML 与链接语法不被解释', () => {
  assert.equal(body('```html\n<script>alert(1)</script>\n[x](javascript:1)\n```'), '<pre><code><script>alert(1)</script>\n[x](javascript:1)</code></pre>')
  const out = md('| a | b |\n|---|---|\n| <img src=x onerror=alert(1)> | `<script>` |')
  assert.ok(out.includes('<td><img src=x onerror=alert(1)></td>') && out.includes('<td><code><script></code></td>'))
  assert.equal(audit('| a | b |\n|---|---|\n| <img src=x onerror=alert(1)> | [x](javascript:1) |').length, 0)
})

test('评审回归：围栏不吞行内三反引号、成对括号的链接、跨行强调、粗斜体、紧凑列表在大写 tagName 下也拆掉段落', () => {
  assert.equal(body('\x60\x60\x60inline code\x60\x60\x60 后文\n\n下一段'), '<p><code>inline code</code> 后文</p><p>下一段</p>')
  assert.equal(body('https://x.com/a_b/(d)_e 与 [t](https://x.com/a_(b)) 与 (见 https://x.com/y)'),
    '<p><a href="https://x.com/a_b/(d)_e">https://x.com/a_b/(d)_e</a> 与 <a href="https://x.com/a_(b)">t</a> 与 (见 <a href="https://x.com/y">https://x.com/y</a>)</p>')
  assert.equal(body('**跨\n行** 与 ***粗斜***'), '<p><strong>跨<br></br>行</strong> 与 <strong><em>粗斜</em></strong></p>')
  const upper = { createElement: (t: string) => new FElement(t.toUpperCase()), createTextNode: (s: string) => doc.createTextNode(s) }
  const ul = renderMarkdown('- a\n- b', upper).childNodes[0] as FElement
  assert.deepEqual(ul.children.map((li) => li.children.length), [0, 0])
})

test('评审回归：许多段拼成的 1 MiB 消息总耗时有界；深层嵌套不溢出；前端源码不用 innerHTML 一类接口', async () => {
  const t0 = Date.now()
  for (const unit of ['[', '![', '**a ', '_a ']) {
    const text = Array(210).fill(unit.repeat(Math.floor(4999 / unit.length))).join('\n\n')
    audit(text)
    audit(Array(200).fill('| ' + unit.repeat(Math.floor(4990 / unit.length)) + ' | b |').join('\n').replace(/^/, '| h | h |\n|---|---|\n'))
  }
  assert.ok(Date.now() - t0 < 10000, '耗时 ' + (Date.now() - t0))
  audit('>'.repeat(100000)); audit('- '.repeat(5000) + 'x')
  const { readFile, readdir } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const root = join(import.meta.dirname, '../../web')
  for (const dir of ['shared', 'chat']) for (const f of await readdir(join(root, dir))) {
    if (!f.endsWith('.mjs')) continue
    const src = (await readFile(join(root, dir, f), 'utf8')).replace(/\/\/.*$/gm, '')
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/.test(src), dir + '/' + f)
  }
})

test('健壮性：深层嵌套、未闭合标记、超长输入不抛错也不卡死', () => {
  const t0 = Date.now()
  for (const t of ['>'.repeat(200) + ' x', '- '.repeat(100) + 'x', '*'.repeat(5000), '['.repeat(3000), '**a '.repeat(3000), '`'.repeat(3000), '_a '.repeat(3000), '**a '.repeat(30000), '[a'.repeat(20000), '', '\n\n\n']) audit(t)
  assert.ok(Date.now() - t0 < 10000, '耗时 ' + (Date.now() - t0))
  assert.equal(body(''), '')
})
