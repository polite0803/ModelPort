/**
 * MiMo 会话层：用长期 cookie 换取短期 `serviceToken`。
 *
 * `GET /api/user/xiaomi/me` 会连续重定向；serviceToken 在任一跳的 Set-Cookie
 * 里出现。参照官方协议手工跟随最多 6 跳，避免 fetch 自动跟随时丢失 cookie。
 */
import {
  MIMO_SERVER,
  MIMO_SERVICE_TOKEN_TTL_MS,
  MIMO_USER_AGENT,
  type MimoCredential,
  mimoSeedCookies,
} from './mimo.js'

type HeadersLike = Pick<Headers, 'get' | 'getSetCookie'> & {
  getSetCookie?: () => string[]
}

function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/^\./, '')
}

function domainMatches(domain: string, host: string): boolean {
  const d = normalizeDomain(domain)
  const h = normalizeDomain(host)
  return d.length > 0 && h.length > 0 && (h === d || h.endsWith(`.${d}`))
}

function parseSetCookie(line: string, fallbackHost: string): { domain: string; name: string; value: string; path: string } | undefined {
  const parts = line.split(';')
  const pair = parts[0] ?? ''
  const eq = pair.indexOf('=')
  if (eq <= 0) return undefined
  const name = pair.slice(0, eq).trim()
  let value = pair.slice(eq + 1).trim()
  const quoted = /^"(.*)"$/.exec(value)
  if (quoted !== null) value = quoted[1]
  let domain = normalizeDomain(fallbackHost)
  let path = '/'
  for (const attr of parts.slice(1)) {
    const i = attr.indexOf('=')
    const key = (i === -1 ? attr : attr.slice(0, i)).trim().toLowerCase()
    if (key === 'domain') domain = normalizeDomain(i === -1 ? '' : attr.slice(i + 1).trim())
    else if (key === 'path') {
      const raw = i === -1 ? '' : attr.slice(i + 1).trim()
      if (raw.startsWith('/')) path = raw
    }
  }
  return domain.length > 0 ? { domain, name, value, path } : undefined
}

function pathMatches(cookiePath: string, requestPath: string): boolean {
  const cookie = cookiePath === '' ? '/' : cookiePath
  const request = requestPath === '' ? '/' : requestPath
  return cookie === request || (request.startsWith(cookie)
    && (cookie.endsWith('/') || request.charAt(cookie.length) === '/'))
}

/** 极简 cookie jar：只保存本任务需要的 cookie，域/路径按 RFC 6265 最小实现。 */
export class MimoCookieJar {
  private readonly byDomain = new Map<string, Map<string, { value: string; path: string }>>()

  constructor(seed?: Record<string, Record<string, string>>) {
    if (seed !== undefined) {
      for (const [domain, cookies] of Object.entries(seed)) {
        for (const [name, value] of Object.entries(cookies)) this.set(domain, name, value)
      }
    }
  }

  set(domain: string, name: string, value: string, path = '/'): void {
    const d = normalizeDomain(domain)
    if (d.length === 0) return
    let bucket = this.byDomain.get(d)
    if (bucket === undefined) {
      bucket = new Map()
      this.byDomain.set(d, bucket)
    }
    if (value.trim() === '' || value === 'EXPIRED') bucket.delete(name)
    else bucket.set(name, { value, path: path.startsWith('/') ? path : '/' })
  }

  get(domain: string, name: string, requestPath = '/'): string | undefined {
    const entry = this.byDomain.get(normalizeDomain(domain))?.get(name)
    return entry !== undefined && pathMatches(entry.path, requestPath) ? entry.value : undefined
  }

  headerFor(url: string): string {
    try {
      const parsed = new URL(url)
      const host = parsed.hostname
      const requestPath = parsed.pathname === '' ? '/' : parsed.pathname
      const matches: Array<{ domain: string; cookies: Map<string, { value: string; path: string }> }> = []
      for (const [domain, cookies] of this.byDomain) {
        if (domainMatches(domain, host)) matches.push({ domain, cookies })
      }
      matches.sort((a, b) => b.domain.length - a.domain.length)
      const chosen = new Map<string, string>()
      for (const { cookies } of matches) {
        for (const [name, entry] of cookies) {
          if (pathMatches(entry.path, requestPath) && !chosen.has(name)) chosen.set(name, entry.value)
        }
      }
      return [...chosen].map(([name, value]) => `${name}=${value}`).join('; ')
    } catch {
      return ''
    }
  }

  absorb(headers: HeadersLike, host: string): void {
    const lines = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : []
    for (const line of lines) {
      const parsed = parseSetCookie(line, host)
      if (parsed !== undefined) this.set(parsed.domain, parsed.name, parsed.value, parsed.path)
    }
  }
}

/** 每个账号一个会话实例；serviceToken 只在内存里缓存，不落盘。 */
export class MimoSession {
  private readonly jar: MimoCookieJar
  private mintedAtMs = 0

  constructor(
    private readonly credential: MimoCredential,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.jar = new MimoCookieJar(mimoSeedCookies(credential))
  }

  private get serverHost(): string {
    return new URL(MIMO_SERVER).hostname
  }

  serviceToken(): string | undefined {
    return this.jar.get(this.serverHost, 'serviceToken', '/')
  }

  private needsRenewal(): boolean {
    return this.serviceToken() === undefined || Date.now() - this.mintedAtMs > MIMO_SERVICE_TOKEN_TTL_MS
  }

  clearServiceToken(): void {
    this.jar.set(this.serverHost, 'serviceToken', '')
    this.mintedAtMs = 0
  }

  async ensureSession(signal?: AbortSignal): Promise<string> {
    const existing = this.serviceToken()
    if (existing !== undefined && !this.needsRenewal()) return existing

    let url = `${MIMO_SERVER}/api/user/xiaomi/me`
    const abort = new AbortController()
    const relay = (s?: AbortSignal): void => {
      if (s === undefined) return
      if (s.aborted) abort.abort(s.reason)
      else s.addEventListener('abort', () => abort.abort(s.reason), { once: true })
    }
    relay(signal)
    const timeout = setTimeout(() => abort.abort(new Error('MiMo 会话建立超时')), 15_000)
    try {
      for (let hop = 0; hop < 6; hop++) {
        const response = await this.fetchImpl(url, {
          method: 'GET',
          redirect: 'manual',
          headers: {
            'Accept': 'application/json',
            'User-Agent': MIMO_USER_AGENT,
            'Cookie': this.jar.headerFor(url),
          },
          signal: abort.signal,
        })
        this.jar.absorb(response.headers as HeadersLike, new URL(url).hostname)
        const token = this.serviceToken()
        if (token !== undefined && token.length > 0) {
          this.mintedAtMs = Date.now()
          return token
        }
        const location = response.headers.get('location')
        if (location === null || location.length === 0) break
        url = new URL(location, url).toString()
      }
      throw new Error('MiMo 会话建立失败：未取得 serviceToken')
    } finally {
      clearTimeout(timeout)
    }
  }

  cookieHeader(): string {
    return this.jar.headerFor(MIMO_SERVER)
  }

  /**
   * studio 域（`mimo.mi.com`）专用 Cookie 头：官方 Studio Web 只靠
   * `credentials:"same-origin"`，积分端点只认浏览器在该域自然持有的会话
   * cookie。**绝不拼桌面 API 的 `serviceToken`**——那是另一棵域树的东西，
   * 塞过去只会让 studio 继续 401（2026-12-16 官方 bundle 实证）。
   */
  studioCookieHeader(): string {
    return this.jar.headerFor('https://mimo.mi.com/studio/')
  }
}
