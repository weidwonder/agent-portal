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
