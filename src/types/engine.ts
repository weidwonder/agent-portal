import type { LinkId } from './link.js'

/** 回合调度对外的两个入口；求助、接管、用量、生命周期模块只依赖这个接口，不引用调度实现。 */
export interface TurnEngine {
  /** 推进一个链接的回合状态机；持链接锁，幂等，可随时多次调用。 */
  tick(id: LinkId): Promise<void>
  /** 客户端消息已入队（或因接管、暂停另行处理）后调用：暂停期间回 T09，随后 tick。 */
  onClientMessage(id: LinkId): Promise<void>
}
