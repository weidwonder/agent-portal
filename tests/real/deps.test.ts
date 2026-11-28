import { test } from 'node:test'
import { spawnSync } from 'node:child_process'

/**
 * 真实依赖用例的入口：缺依赖时跳过并输出「未执行」清单。没执行 ≠ 通过，验收报告里单列。
 * 真实联调用例（AC-044、AC-061、AC-045）由 S13、S14 补进本目录。
 */
const dwc = spawnSync('dwc', ['sub', '--help'], { encoding: 'utf8' })
const dwcSub = spawnSync('dwc-sub', ['--help'], { encoding: 'utf8' })
const hasDwc = dwc.status === 0 || dwcSub.status === 0

test('真实依赖探测', { skip: hasDwc ? false : '未执行：本机没有可运行的 dwc / dwc-sub（AC-044、AC-061 需要）' }, () => {})
test('AC-045 WorkBuddy 实测', { skip: '未执行：需用户安排真实客户端（S14）' }, () => {})
