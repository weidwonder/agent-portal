/** 入参校验失败，errors 为可直接展示的逐条原因（对应 HTTP 422）。 */
export class ValidationError extends Error {
  readonly errors: string[]
  constructor(errors: string[]) {
    super(errors.join('; '))
    this.name = 'ValidationError'
    this.errors = errors
  }
}

/** 流式写入超过字节上限（对应 HTTP 413）。 */
export class TooLargeError extends Error {
  readonly limit: number
  constructor(limit: number) {
    super('body exceeds ' + limit + ' bytes')
    this.name = 'TooLargeError'
    this.limit = limit
  }
}

/**
 * 带 HTTP 状态的业务拒绝：三个监听的路由层统一把数字 status（4xx）原样映射成响应码，
 * 其余异常一律 500 且不带内部信息。引擎、门面与工作区的拒绝都从这里派生，不各自造带 status 的类。
 */
export class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}

/** 引擎层业务拒绝：404 不存在、409 状态冲突、410 链接已失效、429 过频。 */
export class EngineError extends HttpError {
  declare readonly status: 404 | 409 | 410 | 429
  constructor(status: 404 | 409 | 410 | 429, message: string) {
    super(status, message)
    this.name = 'EngineError'
  }
}
