export interface HttpResult { status: number; headers: Record<string, string>; text: string; json<T = unknown>(): T }
export interface HttpOptions { headers?: Record<string, string>; body?: string | Uint8Array }

/** 集成测试用的最小 HTTP 客户端：不跟随重定向，返回状态、头（小写键）与文本。 */
export async function httpRequest(method: string, url: string, opts: HttpOptions = {}): Promise<HttpResult> {
  const res = await fetch(url, { method, headers: opts.headers, body: typeof opts.body === 'string' ? opts.body : opts.body ? Buffer.from(opts.body) : undefined, redirect: 'manual' })
  const text = await res.text()
  const headers: Record<string, string> = {}
  res.headers.forEach((v, k) => { headers[k] = v })
  return { status: res.status, headers, text, json: <T>() => JSON.parse(text) as T }
}
