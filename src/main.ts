import { loadConfig, resolveConfigPath } from './config/load.js'
import { createPortal } from './core/portal.js'
import { startServers } from './server.js'

/** 宿主常驻入口：读配置、装配、起三个监听；SIGHUP 重载，SIGINT / SIGTERM 退出。 */
async function main(): Promise<void> {
  const path = resolveConfigPath(process.env, process.cwd())
  const loaded = loadConfig(path)
  if ('error' in loaded) {
    process.stderr.write('配置不可用，拒绝启动：\n' + loaded.error.map((e) => '  - ' + e).join('\n') + '\n')
    process.exit(1)
  }
  const portal = await createPortal({ config: loaded.config, configPath: path })
  await portal.start()
  const running = await startServers(portal, loaded.config.listen)
  process.stdout.write('agent-portal 已启动：客户端 ' + running.ports.client + '，管理 ' + running.ports.admin + '，代理 ' + running.ports.agent + '\n')

  process.on('SIGHUP', () => {
    void portal.reload().then((r) => {
      process.stdout.write(r.ok ? '配置已重载\n' + (r.ignored?.length ? '需重启才生效的字段已忽略：' + r.ignored.join('、') + '\n' : '') : '配置重载失败，沿用上一份：' + (r.errors ?? []).join('；') + '\n')
    })
  })
  const shutdown = (): void => {
    void running.close().then(() => portal.stop()).then(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((e: unknown) => {
  process.stderr.write('启动失败：' + (e instanceof Error ? e.message : String(e)) + '\n')
  process.exit(1)
})
