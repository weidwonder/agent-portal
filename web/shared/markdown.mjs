// 消息文字的 Markdown 渲染：管理台与浏览器对话页共用，无依赖、无外部资源。
// 文字一律视为不可信：只用 createElement / createTextNode 构建节点，不拼 HTML、不用 innerHTML；
// 原始 HTML 当文字显示；链接只放行 http/https/mailto 与站内相对路径；图片不渲染。

const MAX_DEPTH = 12

/** 链接目标检查：返回 'http'（外链）、'mailto'、'relative'，不允许的返回 null。 */
export function linkKind(raw) {
  const u = String(raw).trim()
  if (!u || /[\s\u0000-\u001f\u007f\\]/.test(u)) return null
  if (/^https?:\/\/[^/?#]+/i.test(u)) return 'http'
  if (/^mailto:\S+$/i.test(u)) return 'mailto'
  if (u.startsWith('//')) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return null
  if (u.split(/[/?#]/)[0].includes(':')) return null
  return 'relative'
}

function makeLink(doc, href, kind) {
  const a = doc.createElement('a')
  a.setAttribute('href', href)
  a.setAttribute('rel', 'noopener noreferrer')
  if (kind === 'http') a.setAttribute('target', '_blank')
  return a
}

const INLINE = new RegExp([
  /\\([\\\x60*_{}\[\]()#+\-.!~|>])/,                                   // 1 转义
  /(\x60+)([\s\S]*?[^\x60])\2(?!\x60)/,                                // 2,3 行内代码
  /(!?)\[([^\]\n]*)\]\(\s*((?:[^\s()]|\([^\s()]*\))+)(?:\s+"[^"\n]*")?\s*\)/,   // 4,5,6 链接 / 图片（目标允许一层成对括号）
  /(https?:\/\/(?:[^\s<>"'）()，。；！？]|\([^\s()<>]*\))+)/,                // 7 裸网址（允许一层成对括号）
  /\*\*(?=\S)([\s\S]*?\S)\*\*(?!\*)/,                                // 8 加粗
  /(?<![A-Za-z0-9_])__(?=\S)([\s\S]*?\S)__(?![A-Za-z0-9_])/,           // 9 加粗
  /~~(?=\S)([\s\S]*?\S)~~/,                                            // 10 删除线
  /\*(?=[^\s*])([\s\S]*?[^\s*])\*/,                                    // 11 斜体
  /(?<![A-Za-z0-9_])_(?=[^\s_])([\s\S]*?[^\s_])_(?![A-Za-z0-9_])/,     // 12 斜体
].map((r) => r.source).join('|'), 'g')

/** 文字节点；换行变成 <br>（段落内的单个换行保留为换行）。 */
function addText(doc, parent, s) {
  s.split('\n').forEach((part, k) => {
    if (k) parent.append(doc.createElement('br'))
    if (part) parent.append(doc.createTextNode(part))
  })
}

// 行内文本过长（或嵌套过深）时不再解析语法，避免未闭合标记造成二次方耗时。
const MAX_INLINE = 5000
// 一条消息里参与语法解析的行内文字总量上限，超出的段落按纯文字显示；单段上限封不住由许多段拼成的超长消息。
const INLINE_BUDGET = 60000
let budget = INLINE_BUDGET

function inline(doc, parent, text, depth = 0, noLinks = false) {
  if (depth === 0) budget -= text.length
  if (depth > 8 || text.length > MAX_INLINE || budget < 0) { addText(doc, parent, text); return }
  const re = new RegExp(INLINE.source, 'g')
  let last = 0
  const flush = (to) => { if (to > last) addText(doc, parent, text.slice(last, to)) }
  for (let m; (m = re.exec(text)); ) {
    flush(m.index)
    last = m.index + m[0].length
    const wrap = (tag, inner) => { const el = doc.createElement(tag); inline(doc, el, inner, depth + 1, noLinks); parent.append(el) }
    if (m[1] !== undefined) parent.append(doc.createTextNode(m[1]))
    else if (m[2] !== undefined) {
      const c = doc.createElement('code')
      c.append(doc.createTextNode(m[3].replace(/\n/g, ' ').replace(/^ (.*) $/s, '$1')))
      parent.append(c)
    } else if (m[6] !== undefined) {
      const kind = noLinks ? null : linkKind(m[6])
      if (!kind) { parent.append(doc.createTextNode(m[0])); continue }
      const a = makeLink(doc, m[6].trim(), kind)
      if (m[4]) a.append(doc.createTextNode(m[5] || m[6]))
      else inline(doc, a, m[5] || m[6], depth + 1, true)
      parent.append(a)
    } else if (m[7] !== undefined) {
      let url = m[7]
      const tail = /[.,;:!?*_~]+$/.exec(url)
      if (tail) { url = url.slice(0, -tail[0].length); last -= tail[0].length; re.lastIndex = last }
      if (noLinks || linkKind(url) !== 'http') { parent.append(doc.createTextNode(url)); continue }
      const a = makeLink(doc, url, 'http')
      a.append(doc.createTextNode(url))
      parent.append(a)
    } else if (m[8] !== undefined) wrap('strong', m[8])
    else if (m[9] !== undefined) wrap('strong', m[9])
    else if (m[10] !== undefined) wrap('del', m[10])
    else wrap('em', m[11] ?? m[12])
  }
  flush(text.length)
}

const FENCE = /^ {0,3}(\x60{3,}(?=[^\x60]*$)|~{3,})/
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const QUOTE = /^ {0,3}>/
const ITEM = /^( *)([-*+]|\d{1,9}[.)])( +)(\S.*)$/
const SEP = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/

const cells = (line) => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'))
const isTableStart = (lines, i) => lines[i].includes('|') && i + 1 < lines.length && SEP.test(lines[i + 1]) && cells(lines[i]).length === cells(lines[i + 1]).length
const indentOf = (l) => l.length - l.trimStart().length
const closesFence = (l, ch, n) => { const t = l.trim(); return t.length >= n && t === ch.repeat(t.length) }
const startsBlock = (lines, i) => {
  const l = lines[i]
  if (FENCE.test(l) || HEADING.test(l) || HR.test(l) || QUOTE.test(l) || isTableStart(lines, i)) return true
  const m = ITEM.exec(l)
  return !!m && (/^[-*+]$/.test(m[2]) || parseInt(m[2], 10) === 1)
}

function blocks(doc, parent, lines, depth) {
  if (depth > MAX_DEPTH) {
    const p = doc.createElement('p')
    p.append(doc.createTextNode(lines.join('\n')))
    parent.append(p)
    return
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }
    let m = FENCE.exec(line)
    if (m) {
      const ch = m[1][0], n = m[1].length
      const body = []
      for (i++; i < lines.length && !closesFence(lines[i], ch, n); i++) body.push(lines[i])
      i++
      const pre = doc.createElement('pre'), code = doc.createElement('code')
      code.append(doc.createTextNode(body.join('\n')))
      pre.append(code)
      parent.append(pre)
      continue
    }
    if ((m = HEADING.exec(line))) {
      const h = doc.createElement('h' + m[1].length)
      inline(doc, h, m[2])
      parent.append(h)
      i++
      continue
    }
    if (HR.test(line)) { parent.append(doc.createElement('hr')); i++; continue }
    if (QUOTE.test(line)) {
      const inner = []
      for (; i < lines.length && QUOTE.test(lines[i]); i++) inner.push(lines[i].replace(/^ {0,3}> ?/, ''))
      const bq = doc.createElement('blockquote')
      blocks(doc, bq, inner, depth + 1)
      parent.append(bq)
      continue
    }
    if (isTableStart(lines, i)) {
      const head = cells(line)
      const row = (vals, tag) => {
        const tr = doc.createElement('tr')
        for (let c = 0; c < head.length; c++) { const td = doc.createElement(tag); inline(doc, td, vals[c] ?? ''); tr.append(td) }
        return tr
      }
      const table = doc.createElement('table'), thead = doc.createElement('thead'), tbody = doc.createElement('tbody')
      thead.append(row(head, 'th'))
      table.append(thead)
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes('|'); i++) tbody.append(row(cells(lines[i]), 'td'))
      table.append(tbody)
      const box = doc.createElement('div')
      box.className = 'md-scroll'
      box.append(table)
      parent.append(box)
      continue
    }
    if (ITEM.test(line)) { i = list(doc, parent, lines, i, depth); continue }
    const para = [line]
    for (i++; i < lines.length && lines[i].trim() && !startsBlock(lines, i); i++) para.push(lines[i])
    const p = doc.createElement('p')
    inline(doc, p, para.map((l) => l.trim()).join('\n'))
    parent.append(p)
  }
}

/** 解析从 start 起的一个列表（同级同类型），返回下一个未消费的行号。 */
function list(doc, parent, lines, start, depth) {
  const first = ITEM.exec(lines[start])
  const base = first[1].length
  const ordered = /\d/.test(first[2])
  const items = []
  let loose = false
  let i = start
  while (i < lines.length) {
    const m = ITEM.exec(lines[i])
    if (!m || m[1].length > base + 1 || /\d/.test(m[2]) !== ordered) break
    const body = [m[4]]
    const strip = new RegExp('^ {0,' + (m[1].length + m[2].length + m[3].length - base) + '}')
    let j = i + 1
    while (j < lines.length) {
      const l = lines[j]
      if (!l.trim()) {
        let k = j
        while (k < lines.length && !lines[k].trim()) k++
        if (k >= lines.length) break
        const nm = ITEM.exec(lines[k])
        if (indentOf(lines[k]) >= base + 2 || (nm && nm[1].length <= base + 1 && /\d/.test(nm[2]) === ordered)) {
          loose = true
          for (; j < k; j++) body.push('')
          continue
        }
        break
      }
      if (indentOf(l) >= base + 2) { body.push(l.replace(strip, '')); j++; continue }
      if (ITEM.test(l) || startsBlock(lines, j)) break
      body.push(l.trim()) // 懒续行
      j++
    }
    items.push(body)
    i = j
  }
  const el = doc.createElement(ordered ? 'ol' : 'ul')
  if (ordered) { const n = parseInt(first[2], 10); if (n !== 1) el.setAttribute('start', String(n)) }
  for (const body of items) {
    const li = doc.createElement('li'), tmp = doc.createElement('div')
    blocks(doc, tmp, body, depth + 1)
    for (const c of [...tmp.childNodes]) {
      if (!loose && c.tagName.toLowerCase() === 'p') for (const k of [...c.childNodes]) li.append(k)
      else li.append(c)
    }
    el.append(li)
  }
  parent.append(el)
  return i
}

/** 把一条消息文字渲染成 div.md（DOM 节点）；doc 是 document 或同形替身。 */
export function renderMarkdown(text, doc = globalThis.document) {
  const root = doc.createElement('div')
  root.className = 'md'
  budget = INLINE_BUDGET
  blocks(doc, root, String(text ?? '').replace(/\r\n?/g, '\n').split('\n'), 0)
  return root
}
