import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

/** 工作区骨架：root 以及其下的 inbox、preview、.portal；已存在的目录不报错。 */
export async function makeSkeleton(root: string): Promise<{ inbox: string; preview: string; portal: string }> {
  const inbox = join(root, 'inbox')
  const preview = join(root, 'preview')
  const portal = join(root, '.portal')
  for (const d of [inbox, preview, portal]) await mkdir(d, { recursive: true })
  return { inbox, preview, portal }
}
