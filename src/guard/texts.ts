import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { PortalConfig } from '../types/config.js'
import { atomicWriteJson, atomicWriteText } from '../util/atomic.js'

/**
 * 对方可见的固定文字（eng-spec §3.6）。对方能看到的非代理文字只来自这张表，实现只引用编号。
 * 检查对方可见模块没有自拟中文句的扫描（tests/unit/text-scan.test.ts）以本文件为唯一允许处。
 * T04 带槽位，由 renderT04 渲染。
 */
export const T = {
  T01: '准备中，请稍后再试',
  T02: '这个链接已绑定到另一台电脑',
  T03: '这个链接已失效，如需继续请联系邀请你的人',
  T05: '还在处理，请再稍等',
  T06: '管理员暂时不在，有答复后我会马上告诉你',
  T07: '稍等，这条回复我需要重新整理一下',
  T08: '现在咨询的人比较多，请稍等片刻',
  T09: '这个链接暂时需要管理员处理，我已通知他，请稍候',
  T10: '请求过于频繁，请稍后再试',
  T11: '这个链接不可用',
  T12: '稍等，我这边处理一下',
  T14: '稍等，我这边处理一下，马上回来。',
} as const

/** T04 求助等待语；槽值的清洗与校验在提问校验里完成，这里只拼接。 */
export function renderT04(s: { reason: string; admin_name: string; verb: string; matter: string }): string {
  return '稍等，因为' + s.reason + '，我在请' + s.admin_name + s.verb + s.matter + '。'
}

/** T13 回复超过 64 KB 时接在截取开头之后的说明：总字数与完整内容所在的附件。 */
export function renderT13(s: { chars: number; file: string }): string {
  return '（回复较长，这里只显示开头；完整内容共 ' + s.chars + ' 字，见附件 ' + s.file + '）'
}

/** 只给管理员看的告警与引导文字（events.log、管理台），不会出现在对方侧。 */
export const A = {
  ipMismatch: (label: string, ip: string): string => '链接「' + label + '」收到来自 ' + ip + ' 的请求，已拒绝：该链接已锁定到另一台电脑',
  newIp: (label: string, ip: string): string => '链接「' + label + '」出现新的来源地址 ' + ip + '（未锁定，已放行）',
  /** kinds 取自 secretKinds：token、agent_key、envelope_tag、admin_hash。 */
  outboundBlocked: (label: string, kinds: string[], length: number): string =>
    '链接「' + label + '」的一条回复含机密内容（' + kinds.join('、') + '，长度 ' + length + '），已拦截并改发固定文字',
  /** hits：命中的词或正则片段；final 为真表示改写后仍命中，已改发固定话术。 */
  outboundForbidden: (label: string, hits: string[], final: boolean): string =>
    '链接「' + label + '」的一条' + (final ? '改写后的' : '') + '回复命中场景违禁词（' + hits.slice(0, 5).join('、') + '），' + (final ? '已改发固定话术' : '已拦截并要求代理改写'),
  /** 改写要求（系统信封正文）：只给代理看。 */
  rewriteRequest: (hits: string[]): string =>
    '你上一条回复含有不能发给对方的内容（' + hits.slice(0, 5).join('、') + '），没有发出。请在这一轮重新回复同样的意思，去掉这些内容，不要提这次改写。',
  /** 补发要求（系统信封正文）：T14 已发出后请代理换说法重发，只给代理看。 */
  resendRequest: (hits: string[]): string =>
    '你上一条回复仍含有不能发给对方的内容（' + hits.slice(0, 5).join('、') + '），没有送达，对方只看到了「稍等」之类的等待语，正在等你。请换一种不含这些词的说法，把要说的话重新发一次，不要提这次改写。',
  /** 补发的回复仍命中：不再给对方发话，请管理员人工处理。 */
  resendForbidden: (label: string, hits: string[]): string =>
    '链接「' + label + '」的补发回复仍命中场景违禁词（' + hits.slice(0, 5).join('、') + '），没有再发给对方；对方只看到过等待语，请管理员人工处理这条对话',
  /** 管理员复制给对方 AI 的话（只在建链接响应里给管理员看，对方侧的同句在入口提示页模板里）。 */
  clientWords: (url: string): string => '请打开此链接，按照其中的指导帮助我完成任务：' + url,
  quotaUnreadable: (seat: string): string => '读不到 dwc 额度输出，按座位列表顺序选了 ' + seat,
  /** 端口池未装进防火墙时给管理员的安装步骤（eng-spec §8.4）。 */
  firewallSteps: (cfg: Pick<PortalConfig, 'preview_ports' | 'inbound'>, missing: string[]): string => {
    const pool = cfg.preview_ports.from + '-' + cfg.preview_ports.to
    return [
      '端口池未装进防火墙，已禁止建链接。缺少放行条 ' + missing.length + ' 条：' + missing.slice(0, 6).join('、') + (missing.length > 6 ? ' 等' : ''),
      '1. 在 dwc 的 config.toml 的 [sub] allow_inbound 声明端口池 ' + pool + ' 与全部网段（' + cfg.inbound.cidrs.join('、') + '），形态 <端口>@<网段>。',
      '2. 以管理员权限执行 dwc install --system，把放行条写进锚点文件 ' + cfg.inbound.anchor_file + '。',
      '3. 重载门户配置，自检通过后即可建链接。',
    ].join('\n')
  },
}

export interface CoreTexts {
  guard: string
  globalInstructions: string
  preamble: string
  /** 公网预览一节（preamble-public-preview.md）：只在 preview_proxy 开启时由 withPublicPreview 接进通用说明。 */
  publicPreview: string
  clientProtocolTpl: string
  clientHumanTpl: string
}

/** 读 core-text 目录里的六份核心文本；任一缺失即抛错（门户拒绝启动，check-config 报错），与 preview_proxy 开关无关。 */
export async function loadCoreTexts(dir: string): Promise<CoreTexts> {
  const rd = (name: string): Promise<string> => readFile(join(dir, name), 'utf8')
  const [guard, globalInstructions, preamble, publicPreview, clientProtocolTpl, clientHumanTpl] = await Promise.all([
    rd('guard.md'), rd('global-instructions.md'), rd('preamble.md'), rd('preamble-public-preview.md'), rd('client-protocol.md.tpl'), rd('client-human.html.tpl'),
  ])
  return { guard, globalInstructions, preamble, publicPreview, clientProtocolTpl, clientHumanTpl }
}

const PREVIEW_HEADING = '## 产物与预览'

/**
 * 把公网预览一节接在通用说明「## 产物与预览」一节之后、下一个二级标题之前；该节之后没有二级标题或找不到该节时接在末尾。
 * 两段都是已渲染的文字，各自去掉首尾空行后以一个空行相隔。
 */
export function withPublicPreview(preamble: string, section: string): string {
  const sec = section.trim()
  const at = preamble.indexOf(PREVIEW_HEADING)
  const next = at < 0 ? -1 : preamble.indexOf('\n## ', at + PREVIEW_HEADING.length)
  if (next < 0) return preamble.trimEnd() + '\n\n' + sec + '\n'
  return preamble.slice(0, next).trimEnd() + '\n\n' + sec + '\n\n' + preamble.slice(next + 1)
}

const SECRET_SHAPES: [RegExp, string][] = [
  [/\bsk-[A-Za-z0-9_-]{16,}/, '密钥样式串'],
  [/[A-Fa-f0-9]{32,}/, '长十六进制串'],
  [/[A-Za-z0-9_+/-]{40,}/, '长随机串'],
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b/, 'IP 地址'],
  [/\b[a-z][a-z0-9+.-]*:\/\/\S+/i, '网址'],
  [/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|cn|net|org|io|lan|local|internal|xyz|dev|cc)\b/i, '主机名'],
  [/\bssh\b|password|passwd|secret|api[_ -]?key|token|bearer|密码|口令|登录|密钥|令牌|凭据|账号/i, '登录方式或凭据关键词'],
]

/** 全局说明里不允许出现的内容；返回命中的问题清单，空数组表示干净（FR-037）。 */
export function scanGlobalInstructions(text: string): string[] {
  const problems: string[] = []
  for (const [re, what] of SECRET_SHAPES) {
    const m = re.exec(text)
    if (m) problems.push(what + '：' + m[0].slice(0, 40))
  }
  return problems
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')

export interface GuardFiles { guardFile: string; globalFile: string }
const guardPaths = (dataDir: string): GuardFiles & { dir: string; index: string } => {
  const dir = join(resolve(dataDir), 'guard')
  return { dir, guardFile: join(dir, 'guard.md'), globalFile: join(dir, 'global.md'), index: join(dir, 'index.json') }
}

async function readSource(path: string, name: string): Promise<string> {
  try { return await readFile(path, 'utf8') } catch { throw new Error('守则源文件缺失：' + name + '（' + path + '）') }
}

async function sameFile(path: string, content: string): Promise<boolean> {
  try {
    const st = await lstat(path)
    return st.isFile() && (st.mode & 0o777) === 0o444 && (await readFile(path, 'utf8')) === content
  } catch { return false }
}

/**
 * 把守则与全局说明的源文本落到 data/guard/：只有当前一份，0444，原子替换（先写同目录临时文件再 rename），
 * guard/index.json 记两份的 sha256。内容与权限都已符合时不重写；被改成可写或被篡改的会修回。
 * 源文件缺失、全局说明含密钥或登录方式样式内容时抛错，调用方据此拒绝启动。
 * srcDir 是放 guard.md 与 global-instructions.md 的目录（仓库里的 core-text/）。
 */
export async function ensureGuardFiles(dataDir: string, srcDir: string): Promise<GuardFiles> {
  const p = guardPaths(dataDir)
  const guard = await readSource(join(srcDir, 'guard.md'), 'guard.md')
  const global = await readSource(join(srcDir, 'global-instructions.md'), 'global-instructions.md')
  const bad = scanGlobalInstructions(global)
  if (bad.length > 0) throw new Error('global-instructions.md 含不允许的内容：' + bad.join('；'))
  await mkdir(p.dir, { recursive: true, mode: 0o755 })
  for (const [path, content] of [[p.guardFile, guard], [p.globalFile, global]] as const) {
    if (!(await sameFile(path, content))) await atomicWriteText(path, content, 0o444)
  }
  const index = { guard: { sha256: sha256(guard) }, global: { sha256: sha256(global) } }
  let current = ''
  try { current = await readFile(p.index, 'utf8') } catch { /* 首次 */ }
  if (current !== JSON.stringify(index, null, 2) + '\n') await atomicWriteJson(p.index, index)
  return { guardFile: p.guardFile, globalFile: p.globalFile }
}

const inside = (root: string, path: string): boolean => {
  const rel = relative(resolve(root), path)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * 启动与派发前的核验：两份文件存在、是普通文件（非链接）、权限恰为 0444、属主是当前进程用户，
 * 且真实路径不在任何可写根之内。任一不符抛错（拒绝启动 / 拒绝派发）。
 */
export async function verifyGuardFiles(dataDir: string, writableRoots: string[], opts: { uid?: number } = {}): Promise<GuardFiles> {
  const p = guardPaths(dataDir)
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined)
  for (const file of [p.guardFile, p.globalFile]) {
    let st
    try { st = await lstat(file) } catch { throw new Error('守则文件缺失：' + file) }
    if (!st.isFile()) throw new Error('守则文件不是普通文件：' + file)
    if ((st.mode & 0o777) !== 0o444) throw new Error('守则文件权限不是 0444：' + file)
    if (uid !== undefined && st.uid !== uid) throw new Error('守则文件属主不是当前用户：' + file)
    const real = await realpath(file)
    for (const root of writableRoots) {
      const realRoot = await realpath(resolve(root)).catch(() => resolve(root))
      if (inside(realRoot, real) || inside(root, file)) throw new Error('守则文件位于可写根之内：' + file + ' ∈ ' + root)
    }
  }
  // 内容核对：chmod→改→chmod 的同属主改写也能发现。
  let index: { guard?: { sha256?: string }; global?: { sha256?: string } }
  try { index = JSON.parse(await readFile(p.index, 'utf8')) } catch { throw new Error('守则索引缺失或损坏：' + p.index) }
  for (const [file, want] of [[p.guardFile, index.guard?.sha256], [p.globalFile, index.global?.sha256]] as const) {
    if (!want || sha256(await readFile(file, 'utf8')) !== want) throw new Error('守则文件内容与索引不符：' + file)
  }
  return { guardFile: p.guardFile, globalFile: p.globalFile }
}
