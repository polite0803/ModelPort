/**
 * Proxy Service Module - OpenAI Responses Route
 *
 * 给只会说 Responses API 的客户端（Codex CLI、openai SDK 的 `client.responses.create`、
 * 各类 agent 框架）提供 `POST /v1/responses`。
 *
 * 实现与 `/v1/messages` 同一套做法：**入向翻译 + 回环复用** —— 请求在这里翻成 chat
 * 请求体，再以本机 HTTP 打回同一进程的 `/v1/chat/completions`。路由选择、故障转移、
 * 账号池、配额计量、上下文压缩、请求日志、Tool 违规检测因此只有一份实现；在这个文件里
 * 重写一遍迟早和 chat 那条分叉。代价是每次请求多一个本机 socket，没有网络开销。
 *
 * 与 anthropic 入口的两处**有意**不同：
 *
 * 1. **不做模型名兜底。** Claude Code 只会发 `claude-*`，改不了，所以那边必须落到
 *    `auto`；Codex 的模型名是用户自己的配置项，名字不认识就让它落到 chat 既有的
 *    `503 no_available_account`（或路由的 404），不替客户端猜一个模型跑 —— 那是
 *    「说的模型」与「跑的模型」不一致，比报错更糟。
 * 2. **有状态参数直接 400。** 本代理不保存任何 response，`previous_response_id`、
 *    `background: true`、`input[].item_reference` 都要求「网关记得上一次」，
 *    静默接受会让客户端以为后面还取得回来（见 `responsesUnsupportedParams`）。
 *    `store: true` 不拒绝（客户端只是申报允许保存），但用响应头声明这里没有留存。
 */

import Router from '@koa/router'
import type { Context } from 'koa'
import { PassThrough } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { storeManager } from '../../store/store'
import { rejectionEntryFromContext } from '../rejectionLog'
import {
  adoptInnerRequestId,
  copyModelPortHeaders,
  loopbackHostOf,
  loopbackRequestHeaders,
  readUpstreamError,
  setSseHeaders,
} from '../utils/inboundLoopback'
import { outputCapFallbackOf } from '../utils/outputCap.ts'
import { clientSessionKey } from '../../../shared/clientSessionKey.ts'
import { CLIENT_HEADER, clientStatsKey, identifyClient } from '../../../shared/clientProfile'
import { describeTransportError, mapForwardFailure, withRequestId } from '../errorMapping'
import { startSseHeartbeat } from '../utils/sseHeartbeat'
import { readStreamOutcome } from '../utils/streamOutcome'
import {
  chatResponseToResponseBody,
  createResponsesStreamTranslator,
  freeformToolNamesOf,
  namespaceChildrenOf,
  responsesHasInput,
  responsesToChatRequest,
  responsesUnsupportedParams,
  undeliverableToolDeclarations,
} from '../../../shared/responsesInbound'
import { responsesEchoOf } from '../../../shared/responsesEcho.ts'
import { toHeaderValue } from '../utils/headerValue'
import {
  DEFAULT_REPETITION_GUARD,
  RUNAWAY_MIN_CHARS,
  createChatStreamProbe,
  extractStreamText,
  judgeRunawayText,
  judgeRunawayTurn,
  looksLikeUnfinishedStep,
  measureTextRepetition,
  type RunawayTurnReading,
} from '../../../shared/streamRepetition'

type Payload = Record<string, any>

/**
 * 「宣布即停」的判据 —— 细则在 `shared/streamRepetition.ts` 的 `looksLikeUnfinishedStep`。
 *
 * Codex 的 agent 循环靠 output 里的 `function_call` 推进：拿到 `response.completed`
 * 且没有任何调用，它就把整轮判成做完了，界面停在最后一句上 —— 用户读到的就是
 * 「说了一句，然后没有下文」。Claude Desktop 走 `/v1/messages`，同样一句正文只是
 * 「答得短」，所以同一路由、同一模型在那边不复现。
 *
 * 判据取三种特征同时成立：这一轮带了工具、零调用、正文短到只够一句承诺，且
 * 句尾在宣布下一步（冒号收尾，或前瞻词 + 句末标点）。2026-12-25 前只认冒号，
 * 实测漏判了「我下一步打算执行 shell 命令查看 /tmp 目录下的文件。」这种句号收尾。
 */

/** 重发时补进 `messages` 的一句指令：把「说」变成「做」。 */
const CONTINUE_INSTRUCTION =
  '继续执行，不要只说明计划：直接调用工具完成当前这一步，完成后简要汇报结果。'

/**
 * 客户端算出来的输出上限，低于这个数就按算错处理。
 *
 * Codex 会按自己申报的上下文窗口反推这一轮还能输出多少，长会话跑到后面那个残值会
 * 掉到几十、几百 token。把残值当真转给上游，正文就会在说到一半时被截断，网关照实
 * 回 response.incomplete，客户端读成整轮失败：Incomplete response returned,
 * reason: max_output_tokens。残值不是「用户只要一小段」，按它截断没有一方受益。
 */
const MIN_HONORED_OUTPUT_CAP = 4096

const router = new Router({ prefix: '/v1' })

function errorTypeOf(status: number): string {
  if (status === 401 || status === 403) return 'authentication_error'
  if (status === 429) return 'rate_limit_error'
  if (status >= 400 && status < 500) return 'invalid_request_error'
  return 'api_error'
}

/** Responses 用的就是 OpenAI 的错误信封，所以这里只补形状、不改状态码。 */
function failWith(ctx: Context, status: number, message: string, code: string, param?: string): void {
  ctx.status = status
  ctx.set('Content-Type', 'application/json')
  ctx.body = {
    error: {
      message,
      type: errorTypeOf(status),
      ...(param ? { param } : {}),
      code,
    },
  }
}

/**
 * 本入口自己拒掉的请求到不了任何供应商，也就没有任何路由会记它。
 * 不写这行，客户端狂打一个错误参数在面板上读作「无流量」，而它自己看到的是错误。
 * 行上的 id 取响应头已挂的那把，否则客户端拿着 id 也查不到这条行。
 */
function recordRejection(ctx: Context, status: number, code: string, message: string): void {
  const entry = rejectionEntryFromContext(ctx, status, code, message, ctx.response.get('X-Request-Id'))
  storeManager.addRequestLog(entry)
  const client = identifyClient({
    declared: ctx.headers[CLIENT_HEADER],
    userAgent: ctx.headers['user-agent'],
    apiKeyName: typeof ctx.state.clientKeyName === 'string' ? ctx.state.clientKeyName : undefined,
  })
  storeManager.recordRequestInStats(
    false,
    entry.latency,
    entry.model || undefined,
    undefined,
    undefined,
    clientStatsKey(client),
  )
}

/**
 * 「重发」是网关单方面的决定，客户端看不见（响应头早已发出），因此必须留一行日志：
 * 否则同一回合的两次上游消耗在面板上只是两条互不相关、都写 success 的请求行。
 */
function logRunawayRetry(
  requestId: string,
  model: string,
  attempt: number,
  verdict: RunawayTurnReading,
): void {
  storeManager.addLog('warn', `Responses runaway turn re-issued (attempt ${attempt} -> ${attempt + 1})`, {
    requestId,
    data: {
      model,
      contentChars: verdict.contentChars,
      toolCallDeltas: verdict.toolCallDeltas,
      lines: verdict.repetition?.lines,
      dedupRatio: verdict.repetition?.dedupRatio,
    },
  })
}

/**
 * 交付之后再判一次跑飞，是**掐断**而不是重发：字节已经在客户端那边了，没有
 * 「还没被看到」这个前提，重发只会让同一段正文出现两次。
 */
function logRunawayAbort(requestId: string, model: string, verdict: RunawayTurnReading): void {
  storeManager.addLog('warn', 'Responses runaway turn aborted after release', {
    requestId,
    data: {
      model,
      contentChars: verdict.contentChars,
      lines: verdict.repetition?.lines,
      dedupRatio: verdict.repetition?.dedupRatio,
    },
  })
}

/**
 * 交付后监测的最小探测步长（可见正文字符）。
 *
 * 早放行与 `holdTimeoutMs` 都只能回答「**此刻**在不在复读」：2026-11-20 20:00 的
 * Codex 会话里，前 2400 字是一段干净的中文计划（去重率 1.000），两窗不下降即放行，
 * 之后模型从第 15405 字起滚进 `Let's./Go./Tool./Now./I'll call./Okay.` 六行循环，
 * 一直滚到 183901 字撞满 65536 输出 token —— 从放行那一刻起判据一次都没再跑，
 * 客户端历史里落进整整 18 万字。放行之后必须继续盯。
 *
 * 2000 字只是**探测粒度**，不是安全边界：`judgeRunawayTurn` 本身要 6000 字才可能
 * 成立，所以第一次探测从 `RUNAWAY_MIN_CHARS` 开始；之后的间隔按已收正文的 1/8
 * 几何增长（下限仍是这个数）。单次判据是 O(已收字节) 的全量扫描，固定步长会让
 * 整轮开销变成二次方 —— 这段 18 万字的正文用几何间隔只要 8 次判据、3 ms。
 */
const RUNAWAY_WATCH_CHARS = 2_000

/**
 * 交付后掐断时写给客户端的那一句话。
 *
 * 它必须是失败而不是「正常结束」：这一轮确实没做完，客户端要按失败重试，而不是
 * 把半截复读当成完整回答写进历史。措辞只描述事实（这一轮退化成循环、被上游截断），
 * 不带任何提示词 —— 网关不向用户对话说话（AGENTS 铁律）。
 */
// GATEWAY-TEXT: runaway-abort-frame
// 这一句只走 response.failed 的 error 字段，不进请求、不进模型上下文。
const RUNAWAY_ABORT_MESSAGE =
  'Upstream turn degenerated into a repetition loop and was aborted by the gateway; '
  + 'the text above is incomplete and should be retried.'

/**
 * 回环那笔 chat 请求的首块/静默宽限。
 *
 * Codex 的 `model_reasoning_effort=high` 回合里，上游先安静思考几十秒再开口是常态：
 * 2026-12-25 05:14:21 现网在 60s 判了「上游流在 60s 内没有新数据，已中止」，Codex
 * 拿到 stream error 后 `responses_retry`，把 9.4 万 token 的历史重发了一遍 —— 换来
 * 的是同一次推理从头再想。这条链路的静默不是渠道假死，等它比换家重来便宜。
 * 180s 覆盖实测最长的思考静默（含 Codex 单回合 3 分多钟的推理），仍小于客户端的
 * 请求超时口径，真挂死时客户端会先放弃，信号联动已经会把上游一起停掉。
 */
const RESPONSES_INBOUND_GRACE_MS = 180_000

router.post('/responses', async (ctx: Context) => {
  const requestId = randomUUID()
  const started = Date.now()
  const body = (ctx.request.body ?? {}) as Payload

  // 不变量：每个 `/v1/*` 响应都带 `X-Request-Id`。先挂本路由自己的 id，保证任何一条
  // 出口都有；拿到回环那笔 chat 的 id 后再换成它（日志行归的是那一笔）。
  ctx.set('X-Request-Id', requestId)

  const requestedModel = typeof body.model === 'string' ? body.model.trim() : ''
  if (requestedModel === '') {
    const message = "Missing required parameter: 'model'."
    failWith(ctx, 400, message, 'missing_required_parameter', 'model')
    recordRejection(ctx, 400, 'missing_required_parameter', message)
    return
  }

  // 语义上做不到的参数：点名拒绝，并给「怎么办」而不是只给参数名。
  const unsupported = responsesUnsupportedParams(body)
  if (unsupported.length > 0) {
    const stateful = unsupported.filter(name => name !== 'prompt')
    const causes: string[] = []
    if (stateful.length > 0) {
      causes.push(`This proxy does not store responses, so ${stateful.join(', ')} cannot be honored.`)
    }
    if (unsupported.includes('prompt')) {
      causes.push('`prompt` requires server-side templates, which this proxy does not store or resolve; expand it into `instructions`/`input` instead.')
    }
    if (stateful.length > 0) causes.push('Send the full conversation in `input` on every request instead.')
    const message = causes.join(' ')
    failWith(ctx, 400, message, 'unsupported_parameter', unsupported[0])
    recordRejection(ctx, 400, 'unsupported_parameter', message)
    return
  }

  // 空 `input` 会投影成 `messages: []`，而那是上游按 OpenAI 规范直接拒的形状；被拒的
  // 字段名会变成代理内部的 `messages`，客户端只会以为自己什么都没发。这里按客户端
  // 自己那个名字报错。
  if (!responsesHasInput(body)) {
    const message = "Missing required parameter: 'input'."
    failWith(ctx, 400, message, 'missing_required_parameter', 'input')
    recordRejection(ctx, 400, 'missing_required_parameter', message)
    return
  }

  const wantsStream = body.stream === true
  const config = storeManager.getConfig()
  const chatRequest = responsesToChatRequest(body, { model: requestedModel, stream: wantsStream })
  const requestedCap = typeof chatRequest.max_tokens === 'number' ? chatRequest.max_tokens : undefined
  /**
   * 本入口替客户端补齐的输出上限下限。
   *
   * 只在「客户端给了个太小的残值」时抬到 4096 是不够的：长会话里更常见的是客户端
   * **根本没给**这一格，上游于是按自己的默认值（实测 4096）截断，正文说到一半停住，
   * 网关照实回 incomplete —— 客户端读成整轮失败。兜底口径与 anthropic wire 一致：
   * 取设置里的 defaultMaxOutputTokens（设置缺失时才是代码里的 4096）。
   */
  const outputCapFloor = Math.max(MIN_HONORED_OUTPUT_CAP, outputCapFallbackOf(config.defaultMaxOutputTokens))
  let capSynthesized = false
  if (requestedCap === undefined || requestedCap <= 0) {
    chatRequest.max_tokens = outputCapFloor
    capSynthesized = true
    ctx.set('X-ModelPort-Output-Cap-Defaulted', String(outputCapFloor))
    storeManager.addLog('warn', `Responses output cap defaulted: none -> ${outputCapFloor}`, { requestId })
  } else if (requestedCap < outputCapFloor) {
    chatRequest.max_tokens = outputCapFloor
    capSynthesized = true
    ctx.set('X-ModelPort-Output-Cap-Raised', `${requestedCap}->${outputCapFloor}`)
    storeManager.addLog('warn', `Responses output cap raised: ${requestedCap} -> ${outputCapFloor}`, { requestId })
  }
  // 自由文本工具（Codex 的 apply_patch）的名字要一路带到出向：回来的调用项得是
  // `custom_tool_call`，客户端才会真的执行它。
  const freeformTools = freeformToolNamesOf(body)
  // 出向 `response` 对象上的请求回声（P1）：客户端发来的配置原样还给它。
  // 放在输出上限补齐之后取 `chatRequest`，回显的 `max_output_tokens` 才是这一轮
  // 真正送给上游的值（被抬到下限也是真的抬了）。
  const responseEcho = responsesEchoOf({ request: body, chatRequest, freeformTools })
  // 声明了但 chat 协议表达不了的条目（无名托管工具），逐请求报出来。
  // `type:'namespace'` 分组不在这里：子工具已展开成可调用条目，另有 `…-Expanded` 头。
  const undeliverable = undeliverableToolDeclarations(body)
  if (undeliverable.length > 0) {
    ctx.set(
      'X-ModelPort-Tools-Dropped',
      toHeaderValue(undeliverable.map(entry => (entry.name === '' ? entry.kind : `${entry.kind}/${entry.name}`)).join(',')),
    )
  }
  // namespace 分组的子工具已展开送出：数量写进响应头，排障时能分清「模型不肯用」
  // 与「网关没送到」。
  const expandedChildren = namespaceChildrenOf(body)
  if (expandedChildren.length > 0) {
    ctx.set(
      'X-ModelPort-Tools-Expanded',
      toHeaderValue(`${expandedChildren.length}(${[...new Set(expandedChildren.map(child => child.namespace))].join('+')})`),
    )
  }
  // 客户端声明了工具、最后一条都没送到上游：这一轮模型手里没有任何可调用对象。
  // 不伪造占位定义（那等于网关替客户端发明工具），也不退回原始定义（严格上游会整条
  // 400，把本来能用的回合打没），但必须让这件事可见 —— 2026-11-20 实测正是这种
  // 「空工具集」促使模型自己发明调用语法（`<tool_call>` / DSML 文本）。
  const declaredCount = Array.isArray((body as Payload)?.tools) ? (body as Payload).tools.length : 0
  if (declaredCount > 0 && chatRequest.tools === undefined) {
    ctx.set('X-ModelPort-Tools-Empty', '1')
    storeManager.addLog('warn', '客户端声明了工具但一条都没送到上游', {
      requestId,
      data: { declared: declaredCount, dropped: undeliverable.map(entry => entry.kind) },
    })
  }

  // 客户端申报「允许保存这次 response」。本代理没有 response 存储，这一格是 no-op，
  // 但必须说出来：不然客户端会以为后面能按 id 取回（而那个 GET 本来也不存在）。
  if (body.store === true) ctx.set('X-ModelPort-Responses-Store', 'not-retained')

  const endpoint = `http://${loopbackHostOf(config)}:${config.proxyPort}/v1/chat/completions`
  // 「本轮带了工具」是跑飞判据的前提：纯问答客户端里一段长正文就是合法答案，只有
  // agent 回合里「一个工具调用都没有」才等于这一轮什么也没做。
  const toolsOffered = Array.isArray(chatRequest.tools) && chatRequest.tools.length > 0
  const repetitionGuard = config.streamRepetitionGuard ?? DEFAULT_REPETITION_GUARD
  // 重发上限：两发都跑飞说明上游这一刻就是这个状态，再重发只是多烧一遍配额。
  const maxAttempts = toolsOffered && repetitionGuard.enabled ? 2 : 1

  // 客户端断开就掐掉回环请求：否则已经在跑的转发会继续占着账号和上游配额。
  // 每次重发换一个 controller，但「断开」是粘的 —— 断开之后不再发起新的一发。
  let clientGone = false
  let attemptAbort = new AbortController()
  /** 上一发被判定为「只承诺不动手」时的正文：重发前补进 messages 当上下文。 */
  let continuationHint: string | undefined
  /**
   * 重发时是否要补一句「直接动手」。
   *
   * 与 `continuationHint` 分开是因为有两种触发源：一种是「说了计划没动手」（有正文，
   * 接进对话当 assistant 轮），另一种是**空正文 + 零工具调用**（没有正文可接，
   * 只能给指令）。合成一个字段会让后一种往历史里塞一条空的 assistant 消息。
   */
  let askContinue = false
  ctx.res.once('close', () => {
    if (ctx.res.writableEnded) return
    clientGone = true
    attemptAbort.abort()
  })

  const requestChat = (): Promise<Response> => {
    attemptAbort = new AbortController()
    if (clientGone) attemptAbort.abort()
    return fetch(endpoint, {
      method: 'POST',
      headers: loopbackRequestHeaders({
        authorization: ctx.get('Authorization'),
        xApiKey: ctx.get('x-api-key'),
        userAgent: ctx.get('User-Agent'),
        trace: ctx.get('x-modelport-trace'),
        capSynthesized,
        upstreamGraceMs: RESPONSES_INBOUND_GRACE_MS,
        // 客户端给的会话标识（Responses 的 prompt_cache_key / user，Anthropic 的
        // metadata.user_id）—— chat 侧拿它当粘性键，摘要改历史就不会中途换家
        ...(() => {
          const session = clientSessionKey({ body, headers: ctx.headers })
          return session === undefined
            ? {}
            : { sessionId: session.value, sessionSource: session.source }
        })(),
      }),
      body: JSON.stringify(chatRequest),
      signal: attemptAbort.signal,
    })
  }

  let response: Response
  try {
    response = await requestChat()
  } catch (error) {
    if (attemptAbort.signal.aborted) return
    const detail = error instanceof Error ? error.message : String(error)
    const cause = (error as { cause?: unknown }).cause
    // Node 的 `fetch failed` 把真正的原因（ECONNREFUSED / ENETUNREACH）藏在 cause 里，
    // 只印 message 会让回环失败在日志里永远是一句查不下去的「fetch failed」。
    const reason = cause === undefined ? detail : `${detail} (${describeTransportError(cause)})`
    const message = `Cannot reach internal chat endpoint: ${reason}`
    failWith(ctx, 502, message, 'internal_relay_failed')
    recordRejection(ctx, 502, 'internal_relay_failed', message)
    return
  }

  // 之后客户端可见的 id 引用一律用认领后的这把：外层 id 没有日志行。
  const relayRequestId = adoptInnerRequestId(ctx, response, requestId)
  // 路由名、被剔除的渠道、降级说明都是 chat 那条链算好的，不透出去这个入口就成了
  // 「看得见答案、看不见依据」。
  copyModelPortHeaders(ctx, response)

  if (!response.ok) {
    // 内层已经是 OpenAI 信封（本代理自己的错误也在这个形状里）：保留状态码、
    // type、code、param，只补客户端可见的 request id。经过回环不应换名字。
    const innerError = await readUpstreamError(response)
    const mapped = mapForwardFailure({
      status: innerError.status,
      message: innerError.message,
      details: innerError,
      retryAfter: innerError.retryAfter,
    })
    ctx.status = mapped.status
    ctx.set('Content-Type', 'application/json')
    if ((mapped.status === 429 || mapped.status === 503) && mapped.retryAfter) {
      ctx.set('Retry-After', mapped.retryAfter)
    }
    ctx.body = {
      error: {
        message: withRequestId(mapped.message, relayRequestId),
        type: mapped.type,
        param: mapped.param,
        code: mapped.code,
        ...(mapped.metadata === undefined ? {} : { metadata: mapped.metadata }),
      },
    }
    return
  }

  if (!wantsStream) {
    let payload: unknown
    for (let attempt = 1; ; attempt += 1) {
      try {
        payload = await response.json()
      } catch {
        failWith(ctx, 502, 'Upstream returned a non-JSON response', 'invalid_upstream_response')
        return
      }
      if (attempt >= maxAttempts) break
      const message = (payload as Payload | undefined)?.choices?.[0]?.message as Payload | undefined
      const text = typeof message?.content === 'string' ? message.content : ''
      const said = text.trim()
      const calls = Array.isArray(message?.tool_calls) ? message.tool_calls.length : 0
      const verdict = judgeRunawayText(text, calls, toolsOffered, repetitionGuard)
      // 与流式同一套收尾判据，非流式这条链原先只判跑飞，短回合照样交付：
      // 宣布即停（说了下一步却零调用）与空转（一个字都没有 + 零调用）都要重发一次。
      const noCall = calls === 0
      const emptyTurn = toolsOffered && noCall && said === ''
      const announced = toolsOffered && noCall && said !== '' && looksLikeUnfinishedStep(said)
      if (!verdict.degenerate && !emptyTurn && !announced) break
      // 跑飞的一发不进客户端历史：重发同一条请求，把第二发当交付物。
      logRunawayRetry(
        relayRequestId,
        requestedModel,
        attempt,
        emptyTurn || announced
          ? { degenerate: true, contentChars: said.length, toolCallDeltas: 0, repetition: null }
          : verdict,
      )
      if (emptyTurn || announced) {
        // 续写上下文：把上一发的正文接进对话再明示「直接动手」。空转没有正文可接，
        // 只补指令 —— 硬塞一条空 assistant 会让模型更倾向继续沉默。
        const messages = chatRequest.messages
        if (Array.isArray(messages)) {
          if (said !== '') messages.push({ role: 'assistant', content: said })
          messages.push({ role: 'user', content: CONTINUE_INSTRUCTION })
        }
      }
      let next: Response | undefined
      try {
        next = await requestChat()
      } catch {
        next = undefined
      }
      if (next === undefined || !next.ok) break // 重发打不通：第一发至少有内容，交它
      response = next
    }
    // 回显客户端发来的模型名：它按这个名字做上下文预算与计费，换成网关内部
    // 名字（比如客户端点名路由、实际跑的是某个真模型）会被读成「模型被换了」。
    ctx.set('Content-Type', 'application/json')
    ctx.body = chatResponseToResponseBody(payload, {
      model: requestedModel,
      fallbackId: relayRequestId,
      clientPlatform: process.platform,
      freeformTools,
      echo: responseEcho,
    })
    return
  }

  if (!response.body) {
    failWith(ctx, 502, 'Upstream returned an empty stream', 'invalid_upstream_response')
    return
  }

  // Responses 的 `usage` 在没报到时就是 `null`（本仓不变量），没有 anthropic 那个
  // 「`message_start` 必须给数字」的坑，所以这里不需要估算，也不需要估算声明头。
  const makeTranslator = () => createResponsesStreamTranslator({
    model: requestedModel,
    fallbackId: relayRequestId,
    clientPlatform: process.platform,
    freeformTools,
    echo: responseEcho,
  })
  const out = new PassThrough()
  out.on('error', () => {})

  /** 一发里攒下的、**还没交给客户端**的翻译帧（重发时整发丢弃）。 */
  type Held = { pieces: string[]; translator: ReturnType<typeof makeTranslator> }

  const finishHeld = (held: Held): void => {
    if (!out.destroyed) for (const piece of held.pieces) out.write(piece)
    held.pieces.length = 0
    const tail = held.translator.end()
    if (tail !== '' && !out.destroyed) out.write(tail)
  }

  type AttemptResult =
    | { kind: 'delivered' }
    | { kind: 'end'; held: Held }
    | { kind: 'retry'; held: Held; verdict: RunawayTurnReading }
    /**
     * 正文已经交付过了，随后才判出跑飞：错误帧已写进 `out`，不重发、不再收尾。
     *
     * 与 `delivered` 分开是因为**日志行与账号结算的口径不同**：`delivered` 记成功，
     * 这里要么不改判据（正文确实到了客户端）、要么由调用方决定记什么；混成一个
     * 值会让「交付后掐断」在排障时看起来和正常完成一模一样。
     */
    | { kind: 'aborted'; verdict: RunawayTurnReading }

  /**
   * 跑一发回环流，并决定「交出去」还是「整发丢掉重发」。
   *
   * 为什么要缓冲：重发的前提是客户端还没看到第一发。assistant 正文从第一个字节起
   * 就压着不交，直到 (a) 出现工具调用增量 —— 说明这一轮确实在干活，立刻放行并转为
   * 实时转发；或 (b) 流结束 —— 判跑飞（0 调用 + ≥6000 字 + 尾部去重率塌了），
   * 判中就整发丢弃；或 (c) 中途已经攒到 6000 字还没调用且尾部塌了 —— 不必等模型
   * 把输出上限撞满（2026-11-19 那一轮跑了 5 分钟），当场掐掉这一发上游再重发。
   *
   * **放行之后继续监判**：早放行与 `holdTimeoutMs` 兜底都是「此刻看起来健康」，
   * 不是「这一轮不会塌」。2026-11-20 20:00 那轮 2400 字放行、15500 字塌进六行
   * 循环、183901 字撞满上限，中间判据一次没跑。所以 `holding` 落下之后判据照跑，
   * 判中就 `cancel()` 上游并写一条错误帧 —— 此时正文已经在客户端那边了，重发会
   * 让同一段文字出现两次，唯一能做的止损就是掐断并让客户端按失败重试。
   *
   * 代价：带工具且「只有正文」的回合，正文会等到回合结束才一次出现。这类回合在
   * Codex goal 循环里通常只有一两句计划（本机实测 ~4-11 s）；长正文回合很少。
   * 换来的是客户端历史里不会再落进 16 KB 的 `执行。` 复读。
   */
  const runAttempt = async (incoming: Response, attempt: number): Promise<AttemptResult> => {
    const translator = makeTranslator()
    const held: Held = { pieces: [], translator }
    // 守卫关掉时不押正文：没有重发就没有「客户端还没看到」这个前提。
    let holding = repetitionGuard.enabled
    // 交付之后的监视与「押着还是放手」是两件事：放行的三种理由（工具调用、早放行、
    // `holdTimeoutMs` 兜底）都不等于「这一轮不会塌」。2026-11-20 20:00 那轮就是
    // 2400 字早放行、15500 字塌进循环、183901 字撞满上限，中间判据一次没跑。
    let watching = repetitionGuard.enabled
    let nextWatchAt = RUNAWAY_MIN_CHARS
    const probe = createChatStreamProbe()
    let raw = ''
    // 早放行探测的节拍与上一窗去重率：只在每 `earlyReleaseMinChars` 字探一次，
    // 不让判据变成逐块的全量正则。
    let nextProbeAt = Math.max(1, Number(repetitionGuard.earlyReleaseMinChars) || 0)
    let lastEarlyRatio: number | undefined
    const flush = (): void => {
      holding = false
      if (out.destroyed) return
      for (const piece of held.pieces) out.write(piece)
      held.pieces.length = 0
    }
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      reader = (incoming.body as ReadableStream<Uint8Array>).getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = Buffer.from(value).toString('utf8')
        raw += chunk
        probe.push(chunk)
        const piece = translator.push(chunk)
        if (!holding) {
          if (piece !== '' && !out.destroyed) out.write(piece)
          // 已交付不等于已判过：早放行 / 超时兜底只说明「开头不像复读」。
          // 塌陷发生在放行之后的，这里当场掐断 —— 攒到 18 万字再交收尾帧就晚了。
          const released = probe.reading()
          if (released.toolCallDeltas > 0) {
            watching = false
            continue
          }
          if (watching && released.contentChars >= nextWatchAt) {
            // 步长随已收正文增长：`judgeRunawayTurn` 每次都要重扫全文，固定步长在
            // 长篇上是二次方复杂度。几何增长让整轮的判据总开销保持线性量级。
            nextWatchAt = released.contentChars + Math.max(RUNAWAY_WATCH_CHARS, Math.floor(released.contentChars / 8))
            const verdict = judgeRunawayTurn(raw, toolsOffered, repetitionGuard)
            if (verdict.degenerate) {
              await reader.cancel().catch(() => {})
              logRunawayAbort(relayRequestId, requestedModel, verdict)
              const frame = translator.fail(RUNAWAY_ABORT_MESSAGE)
              if (frame !== '' && !out.destroyed) out.write(frame)
              return { kind: 'aborted', verdict }
            }
          }
          continue
        }
        if (piece !== '') held.pieces.push(piece)
        const reading = probe.reading()
        if (reading.toolCallDeltas > 0) {
          flush()
          continue
        }
        // 硬上限：上游慢预热 + 长正文的回合不该被防复读闸门变成无限等待。
        if (repetitionGuard.holdTimeoutMs > 0 && Date.now() - started > repetitionGuard.holdTimeoutMs) {
          flush()
          continue
        }
        if (reading.contentChars < RUNAWAY_MIN_CHARS) {
          // 早放行：两窗去重率不下降 = 不在复读，交出去比让客户端干等整轮更值。
          // 一旦下降就继续押着，等 6000 字那道判据说话。
          if (
            repetitionGuard.earlyReleaseMinChars > 0 &&
            reading.contentChars >= nextProbeAt
          ) {
            const window = measureTextRepetition(extractStreamText(raw), repetitionGuard)
            // 只有本来就健康的窗口才够格早放行：「不下降」本身不够 —— 一整段从头
            // 就在复读的流，两窗去重率可以同样低、同样「不下降」。
            if (
              window !== null &&
              !window.degraded &&
              window.dedupRatio > repetitionGuard.maxDedupRatio
            ) {
              if (lastEarlyRatio !== undefined && window.dedupRatio >= lastEarlyRatio) {
                flush()
                continue
              }
              lastEarlyRatio = window.dedupRatio
            }
            nextProbeAt = reading.contentChars + repetitionGuard.earlyReleaseMinChars
          }
          continue
        }
        const verdict = judgeRunawayTurn(raw, toolsOffered, repetitionGuard)
        if (!verdict.degenerate || attempt >= maxAttempts) continue
        await reader.cancel().catch(() => {})
        return { kind: 'retry', held, verdict }
      }
    } catch (error) {
      if (out.destroyed) return { kind: 'delivered' }
      const message = error instanceof Error ? error.message : 'stream failed'
      if (!holding) {
        const frame = translator.fail(message)
        if (frame !== '' && !out.destroyed) out.write(frame)
        storeManager.addLog('error', `Responses stream error: ${message}`, {
          requestId: relayRequestId,
          data: { requestedModel, latency: Date.now() - started },
        })
        return { kind: 'delivered' }
      }
      // 一个字节都还没交出去：把这一发的部分帧与错误帧一起给出，不能静默断开。
      const frame = translator.fail(message)
      if (frame !== '') held.pieces.push(frame)
      return { kind: 'end', held }
    } finally {
      if (reader !== undefined) {
        try {
          reader.releaseLock()
        } catch {
          // 已 cancel 的 reader releaseLock 会抛，这里不关心。
        }
      }
    }
    if (readStreamOutcome(raw).finishReason === 'length') {
      storeManager.addLog('warn', `Responses upstream truncated by output cap (attempt ${attempt})`, { requestId: relayRequestId })
    }
    if (holding) {
      const verdict = judgeRunawayTurn(raw, toolsOffered, repetitionGuard)
      if (verdict.degenerate && attempt < maxAttempts) return { kind: 'retry', held, verdict }
      /**
       * 宣布即停：本轮带了工具、零工具调用、正文短到只够一句承诺且在宣布下一步
       * （冒号收尾，或前瞻词 + 句末标点，细则见 `looksLikeUnfinishedStep`）。
       * 这一发还在 holding（客户端一个字节都没看到），整发押下重发最划算 ——
       * 交出去就是「说一句然后没有下文」。
       *
       * 空转：**正文一个字都没有 + 零工具调用**。这一发同样什么都没做，但比「说一句」
       * 更难查 —— 客户端拿到的是一个 `response.completed` 加零内容，Codex 会把它读成
       * 「这一步做完了但没什么可说的」，agent 循环于是原地踏步。实测 Codex 主会话
       * 123 条 assistant 消息里有 40 条正文只有 `\n\n`（2026-12-25 统计），其中绝大多数
       * 既没有工具调用也没有后续，正是这种静默空转。判据要求 `said === ''`（连同纯空白
       * 一起算空），有正文的回合交给上面那条「宣布即停」判据，两者不重叠。
       */
      if (toolsOffered && attempt < maxAttempts) {
        const reading = probe.reading()
        const said = extractStreamText(raw).trim()
        const noCall = reading.toolCallDeltas === 0
        const emptyTurn = noCall && said === ''
        const announced = noCall && reading.contentChars > 0 && looksLikeUnfinishedStep(said)
        if (emptyTurn || announced) {
          continuationHint = said === '' ? undefined : said
          askContinue = true
          return {
            kind: 'retry',
            held,
            verdict: {
              degenerate: true,
              contentChars: reading.contentChars,
              toolCallDeltas: 0,
              repetition: null,
            },
          }
        }
      }
      flush()
    }
    const tail = translator.end()
    if (tail !== '' && !out.destroyed) out.write(tail)
    return { kind: 'delivered' }
  }

  void (async () => {
    let current = response
    for (let attempt = 1; ; attempt += 1) {
      const result = await runAttempt(current, attempt)
      if (result.kind === 'delivered') return
      // 交付后掐断：错误帧已经写出去了，这里既不能重发（正文已在客户端）也不能
      // 再补 `response.completed`（会把这次失败读成一次短回答）。
      if (result.kind === 'aborted') {
        // 终态帧在 runAttempt 里已经写进 out（`translator.fail`），这里只补流尾：
        // 直接 return 会让 `finally` 之外的路径留下一条悬着的流，客户端侧就是
        // 「聊到一半凭空断掉」。
        if (!out.destroyed) out.end()
        return
      }
      if (result.kind === 'end') {
        finishHeld(result.held)
        return
      }
      logRunawayRetry(relayRequestId, requestedModel, attempt, result.verdict)
      // 「只承诺不动手」的续写上下文：把上一发的正文接进对话，再明示「直接动手」。
      // 不这样做，重发只会拿到同一句计划 —— 模型看不出自己刚才什么都没做。
      if (askContinue) {
        const messages = chatRequest.messages
        if (Array.isArray(messages)) {
          // 有正文才接进对话；空转那一发没有东西可接，硬塞一条空 assistant 会让模型
          // 更倾向继续沉默。
          if (continuationHint !== undefined) {
            messages.push({ role: 'assistant', content: continuationHint })
          }
          messages.push({ role: 'user', content: CONTINUE_INSTRUCTION })
        }
        continuationHint = undefined
        askContinue = false
      }
      let next: Response | undefined
      try {
        next = await requestChat()
      } catch {
        next = undefined
      }
      if (next === undefined || !next.ok) {
        // 重发打不通：把跑飞的那一发交出去并正常收尾。它至少是上游的真实回答，
        // 比让客户端空等到超时强。
        finishHeld(result.held)
        return
      }
      current = next
    }
  })().finally(() => {
    if (!out.destroyed) out.end()
  })

  setSseHeaders(ctx)
  ctx.status = 200
  ctx.body = out
  // 与 /v1/messages 同口径：先交响应头，再用心跳覆盖上游的长 prefill。
  ctx.res.flushHeaders()
  const heartbeat = startSseHeartbeat(out)
  const stopPing = heartbeat.stop
  out.once('finish', stopPing)
  out.once('close', stopPing)
  ctx.res.once('close', () => {
    stopPing()
    if (!out.destroyed) out.destroy()
  })
})

export default router
