import { TooLargeError } from '../util/errors.js'
import type { LinkRecord } from '../types/link.js'
import type { FileRecord } from '../types/message.js'
import { ensureTransferDirs, TransferError } from '../workspace/transfer.js'
import type { FilesStore } from './files.js'

export type BodyWritten = { path: string; bytes: number; sha256: string; /** 本体落在 transfer 目录（记录须带 path） */ transfer: boolean }

/**
 * 往来文件本体的唯一落盘入口（对方上传、代理发出、超长回复转文件都经它）：
 * 链接有 transfer 目录就写进「收到」或「发出」，失败抛 TransferError（不回落 data/）；没有就写门户 data 里的存档副本。
 */
export async function storeBody(
  files: FilesStore, link: LinkRecord, direction: FileRecord['direction'], fileId: string, name: string, body: NodeJS.ReadableStream, maxBytes: number,
): Promise<BodyWritten> {
  const t = link.workspace?.transfer
  if (!t) return { ...(await files.writeBodyStream(link.id, fileId, name, body, maxBytes)), transfer: false }
  try { await ensureTransferDirs(t) } catch (e) { body.resume(); throw e }
  let w: { path: string; bytes: number; sha256: string }
  try { w = await files.writeInto(direction === 'client_to_agent' ? t.in : t.out, name, body, maxBytes) } catch (e) {
    if (e instanceof TooLargeError) throw e
    body.resume()
    throw new TransferError('transfer_dir_unwritable', e instanceof Error ? e.message : String(e))
  }
  return { ...w, transfer: true }
}
