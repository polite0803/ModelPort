/**
 * 豆包工作会话层：SSE 流式对话、错误分类、有限重试与签到基础。
 *
 * 本层只产出客户端原文增量（上游 text_block 的逐字内容），不写任何网关文本：
 * 不补 [DONE]、不补提示词、不补角色标签。上游没有 usage，本层也不产出 usage。
 *
 * 错误语义原样保留：登录态过期 / 风控 / 任务运行时不可用 / 系统错误 /
 * 输入过长 / 并发槽满，各自的 code 不改写、不吞掉；只有风控与并发槽满允许
 * 「零字节已发出」时的有限退避重试，确定性错误一律直接抛。
 */
import {
  DOUBAO_CHAT_PATH,
  DOUBAO_ENDPOINTS,
  DOUBAO_ERROR,
  DOUBAO_SSE_EVENTS,
  buildDoubaoChatBody,
  buildDoubaoHeaders,
  buildDoubaoQuery,
  collectDoubaoText,
  DoubaoError,
  doubaoFailureKind,
  doubaoMsToken,
  isDoubaoRetryable,
  isDoubaoTextFrame,
  parseDoubaoSseFrames,
  readDoubaoConversationId,
  readDoubaoStreamError,
  type DoubaoChatOptions,
  type DoubaoCredential,
  type DoubaoSseFrame,
} from './doubao.js'
import { doubaoPost, type DoubaoRequestOptions } from './doubao-auth.js'

/** 每会话一个实例；对话 id 由服务端在 SSE_ACK 里给出，用于多轮历史保真。 */
export class DoubaoSession {
  private conversationId: string

  constructor(
    private readonly credential: DoubaoCredential,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.conversationId = ''
  }

  /** 复用服务端会话；不通过往 prompt 写历史文本保真。 */
  setConversationId(id: string): void {
    this.conversationId = id
  }

  currentConversationId(): string {
    return this.conversationId
  }

  private chatUrl(): string {
    const token = doubaoMsToken(this.credential.cookieHeader)
    const query = buildDoubaoQuery(
      this.credential.cookieHeader,
      token === '' ? {} : { msToken: token },
    )
    return `${'https://www.doubao.com'}${DOUBAO_CHAT_PATH}?${query}`
  }

  /**
   * 单次对话：逐块 yield 上游回答原文。
   *
   * `SSE_REPLY_END` 是唯一正常结束帧；思考块文本丢弃；STREAM_ERROR 原样抛
   * DoubaoError。若整轮没有任何文本也没有结束帧，抛 EMPTY_REPLY（不伪造回答）。
   * `emitted` 通过 `onFirstText` 告知外层是否已经吐过字节（决定能否重试）。
   */
  private async *streamOnce(
    prompt: string,
    options: DoubaoChatOptions & DoubaoRequestOptions & {
      onFirstText?: () => void
    },
  ): AsyncGenerator<string> {
    if (prompt === '') {
      throw Object.assign(new Error('空的提问'), { code: 'EMPTY_PROMPT' })
    }
    const controller = new AbortController()
    const timeoutMs = options.timeoutMs ?? 120_000
    const timer = setTimeout(() => controller.abort(new Error('豆包对话超时')), timeoutMs)
    const forward = (): void => { try { controller.abort(options.signal?.reason) } catch { /* 已断开 */ } }
    if (options.signal?.aborted) forward()
    else options.signal?.addEventListener('abort', forward, { once: true })
    try {
      const headers = buildDoubaoHeaders(this.credential.cookieHeader, { accept: 'text/event-stream' })
      const body = JSON.stringify(buildDoubaoChatBody(prompt, {
        ...options,
        conversationId: options.conversationId ?? this.conversationId,
      }))
      const response = await this.fetchImpl(this.chatUrl(), {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      })
      if (response.status === 401) {
        throw new DoubaoError(DOUBAO_ERROR.SESSION_EXPIRED, '登录态失效（HTTP 401）', 401)
      }
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw Object.assign(new Error(`HTTP ${response.status}：${detail.slice(0, 160)}`), {
          code: `HTTP_${response.status}`,
          status: response.status,
        })
      }
      if (response.body === null || typeof response.body.getReader !== 'function') {
        throw Object.assign(new Error('上游没有返回事件流'), { code: 'NO_STREAM' })
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let ended = false
      let sawText = false
      const state = { thinkingIds: new Set<string>() }
      // 帧处理只把文本切片塞进队列；生成器循环负责逐个 yield，避免回调嵌套。
      const pending: string[] = []
      const handle = (frame: DoubaoSseFrame): void => {
        if (frame.event === DOUBAO_SSE_EVENTS.ACK) {
          const id = readDoubaoConversationId(frame)
          if (id !== '') this.conversationId = id
          return
        }
        if (frame.event === DOUBAO_SSE_EVENTS.ERROR) {
          throw readDoubaoStreamError(frame)
        }
        if (frame.event === DOUBAO_SSE_EVENTS.REPLY_END) {
          ended = true
          return
        }
        if (!isDoubaoTextFrame(frame.event)) return
        let payload: unknown
        try {
          payload = JSON.parse(frame.data) as unknown
        } catch {
          return
        }
        const pieces: string[] = []
        collectDoubaoText(payload, pieces, state)
        for (const piece of pieces) {
          if (piece === '') continue
          if (!sawText) {
            sawText = true
            options.onFirstText?.()
          }
          pending.push(piece)
        }
      }
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const parsed = parseDoubaoSseFrames(buffer)
          buffer = parsed.rest
          for (const frame of parsed.frames) handle(frame)
          while (pending.length > 0) yield pending.shift() as string
          if (ended) break
        }
        buffer += decoder.decode()
        if (!ended) {
          const parsed = parseDoubaoSseFrames(`${buffer}\n\n`)
          for (const frame of parsed.frames) handle(frame)
          while (pending.length > 0) yield pending.shift() as string
        }
      } finally {
        void reader.cancel().catch(() => { /* 已关闭 */ })
      }
      if (!ended && !sawText) {
        throw Object.assign(new Error('没有收到任何回复内容'), { code: 'EMPTY_REPLY' })
      }
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', forward)
    }
  }

  /**
   * 有限重试：只有风控 / 并发槽满，且「零字节已发出」时重试。
   * `RUNTIME_UNAVAILABLE` / `INVALID_PARAM` / `SYSTEM_ERROR` 是确定性拒绝，
   * 绝不原地重试打满。逐块 yield 客户端原文，不做任何缓存或改写。
   */
  async *chat(
    prompt: string,
    options: DoubaoChatOptions & DoubaoRequestOptions & {
      maxAttempts?: number
      sleep?: (ms: number) => Promise<void>
    } = {},
  ): AsyncGenerator<string> {
    const maxAttempts = Math.min(3, Math.max(1, options.maxAttempts ?? 3))
    const delays = [1500, 4000, 9000]
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    for (let attempt = 1; ; attempt += 1) {
      let emitted = false
      try {
        yield* this.streamOnce(prompt, {
          ...options,
          onFirstText: () => { emitted = true },
        })
        return
      } catch (error) {
        const code = error !== null && typeof error === 'object' && 'code' in error
          ? String((error as { code?: unknown }).code ?? '') : ''
        const retry = !emitted && attempt < maxAttempts && isDoubaoRetryable(code)
        if (!retry) throw error
        await sleep(delays[Math.min(attempt - 1, delays.length - 1)])
      }
    }
  }
}

export interface DoubaoLaunchInfo {
  campaign: string
  campaignGroup: string
  loggedIn: boolean
  assistantBotId: string
  secUserId: string
}

export function parseDoubaoLaunch(payload: unknown): DoubaoLaunchInfo {
  const data = payload !== null && typeof payload === 'object' ? payload as Record<string, unknown> : {}
  const info = data.ug_campaign_info !== null && data.ug_campaign_info !== undefined
    && typeof data.ug_campaign_info === 'object'
    ? data.ug_campaign_info as Record<string, unknown> : {}
  const extra = data.extra !== null && data.extra !== undefined && typeof data.extra === 'object'
    ? data.extra as Record<string, unknown> : {}
  return {
    campaign: String(data.ug_campaign ?? ''),
    campaignGroup: String(info.campaign_group_code ?? ''),
    loggedIn: extra.is_login === '1' || extra.is_login === 1,
    assistantBotId: String(data.assistant_bot_id ?? ''),
    secUserId: String(data.sec_user_id ?? ''),
  }
}

export async function fetchDoubaoLaunch(
  credential: DoubaoCredential,
  fetchImpl: typeof fetch = fetch,
  options: DoubaoRequestOptions = {},
): Promise<DoubaoLaunchInfo> {
  const data = await doubaoPost(DOUBAO_ENDPOINTS.launch, credential, {}, fetchImpl, options)
  return parseDoubaoLaunch(data)
}

/** 只做签到相关的结构化解析，不替用户输出任何文字。 */
export function readDoubaoCheckinState(task: unknown): {
  checkedInToday?: boolean
  continuousDays: number
  lastCheckinDate: string
  totalDays: number
} {
  const record = task !== null && typeof task === 'object' ? task as Record<string, unknown> : {}
  const daily = record.daily_checkin !== null && record.daily_checkin !== undefined
    && typeof record.daily_checkin === 'object'
    ? record.daily_checkin as Record<string, unknown> : {}
  const campaign = record.campaign_task_data !== null && record.campaign_task_data !== undefined
    && typeof record.campaign_task_data === 'object'
    ? record.campaign_task_data as Record<string, unknown> : {}
  const raw = typeof daily.checked_in_today === 'boolean'
    ? daily.checked_in_today
    : typeof campaign.checked_in_today === 'boolean'
      ? campaign.checked_in_today
      : typeof record.checked_in_today === 'boolean' ? record.checked_in_today : undefined
  return {
    ...raw === undefined ? {} : { checkedInToday: raw },
    continuousDays: Number(daily.continuous_days) || 0,
    lastCheckinDate: String(daily.last_checkin_date ?? ''),
    totalDays: Number(daily.total_days) || 0,
  }
}

/** 领取签到：返回原始结果，由接线层决定状态文案。 */
export async function claimDoubaoCheckin(
  credential: DoubaoCredential,
  group: string,
  fetchImpl: typeof fetch = fetch,
  options: DoubaoRequestOptions = {},
): Promise<{ checkedIn: boolean; checkedInToday: boolean; raw: unknown }> {
  const data = await doubaoPost(DOUBAO_ENDPOINTS.checkin, credential, {
    scene: group,
    biz_params: {},
    AgwCommonParam: {
      aid: 497858,
      app_name: 'doubao',
      device_platform: 'web',
      pc_version: '3.45.7',
      language: 'zh',
      region: 'CN',
      samantha_web: 1,
    },
  }, fetchImpl, options)
  const record = data !== null && typeof data === 'object' ? data as Record<string, unknown> : {}
  return {
    checkedIn: record.checked_in === true,
    checkedInToday: record.checked_in_today === true,
    raw: data,
  }
}

/** 供主会话做错误归类 UI；不把错误文本写进对话。 */
export function doubaoErrorHint(code: string): string {
  switch (code) {
    case DOUBAO_ERROR.SESSION_EXPIRED: return '豆包登录态已失效，请重新粘贴 cookie'
    case DOUBAO_ERROR.RISK_CONTROL: return '豆包风控/限速，稍后重试或更换账号'
    case DOUBAO_ERROR.CONCURRENT_SLOTS_FULL: return '豆包这个账号的并发会话已满，稍后再试'
    case DOUBAO_ERROR.RUNTIME_UNAVAILABLE: return '任务运行时不可用：这是确定性拒绝，换对话类模型'
    case DOUBAO_ERROR.SYSTEM_ERROR: return '豆包系统错误：确定性拒绝，不要原地重试'
    case DOUBAO_ERROR.INVALID_PARAM: return '输入过长：请缩短内容，重试不会成功'
    default: return `豆包返回错误${code === '' ? '' : ` ${code}`}`
  }
}

export { doubaoFailureKind }
