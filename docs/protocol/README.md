# 协议契约快照与字段处置登记表

这一格解决的是一个来回重复发生过的问题：**不是不知道官方协议有什么，而是没人拿官方全集对过一遍**。
缺字段的方式有两种，都很难在事后看出来：

- 入向：客户端传了 `response_format`，内置供应商把它静默剥掉，JSON 模式静默变自由文本；
- 出向：`Response` 官方 40 个字段，网关只回 9 个，严格的客户端直接判反序列化失败。

两种都不会抛错、不会进日志，只能靠用户报「怎么不生效」才发现。所以把官方类型固化成快照，
再要求每个字段在 `field-disposition.json` 里有且仅有 `map` / `pass` / `reject` / `drop` 之一。

## 文件

| 文件 | 内容 |
| --- | --- |
| `contracts/openai_responses.d.ts` | OpenAI SDK `responses` 类型快照（请求 / 响应 / 流事件联合） |
| `contracts/openai_chat_completions.d.ts` | OpenAI SDK `chat/completions` 类型快照 |
| `contracts/anthropic_messages.d.ts` | Anthropic SDK `messages` 类型快照（请求 / Message / Usage / 流事件） |
| `contracts/anthropic_errors.d.ts` | Anthropic SDK 错误类型快照（仅存档，字段未登记） |
| `field-disposition.json` | 逐字段处置登记表 |

快照原样保留官方声明，不允许手改。抓取时间记录在 `field-disposition.json` 的 `contracts.capturedAt`。
最近一次核对基线：openai SDK `7.82.1`、@anthropic-ai/sdk `1.25.0`。

## 登记面与口径

| 面 | 字段数 | 说明 |
| --- | --- | --- |
| `openai.chat.ChatCompletionCreateParamsBase` | 37 | Chat 入向参数 |
| `openai.responses.ResponseCreateParamsBase` | 35 | Responses 入向参数 |
| `openai.responses.Response` | 40 | Responses 响应对象出向字段 |
| `openai.responses.ResponseStreamEvent` | 59 | Responses SSE 事件联合的 59 个成员 |
| `anthropic.messages.MessageCreateParamsBase` | 19 | Anthropic 入向参数 |
| `anthropic.messages.Message` | 11 | Anthropic Message 出向字段 |
| `anthropic.messages.Usage` | 10 | Anthropic Usage 顶层字段 |
| `anthropic.messages.Usage.CacheCreation` | 2 | 嵌套 `cache_creation.{ephemeral_1h,ephemeral_5m}_input_tokens` |
| `anthropic.messages.OutputTokensDetails` | 1 | 嵌套 `output_tokens_details.thinking_tokens` |
| `anthropic.messages.ServerToolUsage` | 2 | 嵌套服务端工具用量（`web_search_requests` / `web_fetch_requests`） |
| `anthropic.messages.RawMessageStreamEvent` | 6 | Anthropic Messages SSE 事件联合的 6 个成员 |

Anthropic Usage 官方是「10 个顶层字段 + `cache_creation` 下 2 个子字段」共 12 项口径，
所以拆成顶层面与嵌套面分别登记，既不丢子字段，也不篡改官方顶层计数。

## 四类处置

| 处置 | 含义 | 必填 |
| --- | --- | --- |
| `map` | 有语义翻译，写到 `to` 指的字段 | `to` |
| `pass` | 原样搬运，不做语义变换 | `to` |
| `reject` | 明确 400，不允许静默降级 | `note`（为什么不能降级） |
| `drop` | 收下但不使用 | `note`；若用户可感知，还要有出口或 `plannedIn` |

`drop` 不等于可以悄悄丢：

- 供应商剥掉的参数一律经响应头 `X-ModelPort-Params-Dropped` 与请求日志 `paramsDropped`
  对外可见，登记表里用 `builtin.observed` 指向那个出口；`builtin` 是「同一字段对内置供应商与
  自定义供应商处置不同」的登记位，剥离名单必须与 `parameterPolicy.STRIPPED_FOR_BUILTIN` 完全一致。
- Anthropic 入向未翻译的字段 / 块经 `X-ModelPort-Anthropic-Dropped` 与日志对外可见；
  Responses 入向被丢弃的托管工具声明经 `X-ModelPort-Tools-Dropped` 暴露。
- `plannedIn` 标出后续阶段才实现的缺口（`P1` / `P2` / `P3`），没有计划的必须写清为什么永远不做。
- `outOfScope: true` 标记「官方有、但本代理设计上不提供的官方能力位」（例如 Responses 的
  `image`、`storage_routing`、`tool_usage` 等），避免和「登记了却忘了做」混为一谈。

## 网关协议服务矩阵

入向 HTTP 面（均要求启用 key 后鉴权、携带 `X-Request-Id`）：

| 端点 | 入口 | 入向翻译 | 出向形态 |
| --- | --- | --- | --- |
| `POST /v1/chat/completions` | `src/main/proxy/routes/chat.ts` | chat 原生；`normalizeOutputCap` 折叠输出上限 | chat 响应 / SSE `[DONE]` |
| `POST /v1/responses` | `src/main/proxy/routes/responses.ts` | `responsesToChatRequest` 投影到 chat（`include` / `metadata` / `store` / `truncation` / `top_logprobs` 等均映射）；`previous_response_id` / `conversation` / `background_options` / 非空 `prompt` 等要求服务端状态或模板的形态明确 400 | `chatResponseToResponseBody` + `responsesEchoOf` 回声 24 个字段（Response 共 34 个 map 字段）；流式 16 种 SSE 事件 |
| `POST /v1/messages` | `src/main/proxy/routes/messages.ts` | `anthropicToChatRequest`（tools / tool_choice / thinking / output_config / documents / service_tier / cache_control 等） | `chatResponseToAnthropicMessage` / `createAnthropicStreamTranslator`：Message 11 字段与 Usage 10 字段完整输出（缺值填 null），发 6 种 SSE 事件 |
| `POST /v1/messages/count_tokens` | `src/main/proxy/routes/messages.ts` | 本地估算，未能计入的块写入 `uncounted_blocks`（不编造上游计数） | JSON |
| `POST /v1/completions` | `src/main/proxy/routes/completions.ts` | 旧补全接口，投影到 chat | chat 兼容响应 |
| `GET /v1/models`、`GET /v1/models/:model` | `src/main/proxy/routes/models.ts` | 路由名域；`advertisedContextWindow` 过闸才报 | OpenAI model 列表 |

上游报文形态由 `provider.wire` / `forwarder.ts` 决定：

| 上游 wire | 说明 |
| --- | --- |
| `openai-chat`（默认） | `buildRequestBody` 白名单透传参数；内置供应商先过 `parameterPolicy` 剥离 |
| `openai-responses` | `forwardResponsesWire`，Responses 形状上游 |
| `anthropic-messages` | `adapters/anthropic.ts`，Messages 形状上游 |

模型 / 供应商差异：

- 内置供应商会静默剥离 `response_format`、`stream_options`、`logit_bias`、`seed`、`max_tokens`、
  `top_p`、`stop`、各 penalty 与 `metadata` / `store` / `verbosity` / `web_search_options` /
  `safety_identifier` / `moderation` / `prompt_cache_options` / `prompt_cache_retention` 等
  （`STRIPPED_FOR_BUILTIN`，共 25 项），统一经 `X-ModelPort-Params-Dropped` 与日志暴露；
  `n > 1` 返回 400。
- 自定义 / 聚合供应商按白名单透传；聚合渠道另按 `dropParams` 裁剪。
- 三家协议的参数语义不同：Anthropic `thinking` / `output_config`、Responses `text` / `reasoning`
  都会折叠成 chat 的 `reasoning_effort` / `response_format`；Chat 旧式 `functions` / `function_call`
  归一为 `tools` / `tool_choice`（现代字段优先，响应头 `X-ModelPort-Legacy-Tools` 报出）。
  `usage` 缺失时 Anthropic 不回该键、OpenAI 侧保持 `null`，绝不编造；有 usage 时 Anthropic
  按官方必填可空形状补齐字段。
- Responses `include: ['message.output_text.logprobs']` 与 `top_logprobs` 驱动上游 `logprobs`，
  非流式 `output[].content[].logprobs` 与流式 `response.output_text.delta/done.logprobs` 按官方形状输出。
- Responses/Anthropic 入向到 Responses wire / Anthropic wire 的新增参数由各自转换器透传；
  `truncation: 'disabled'` 同时让网关跳过本地上下文裁剪。

## 已补齐的 P1 / P2 与剩余 P3

P1 / P2 缺口已全部落地，登记表中不再有 `plannedIn: "P1"` 或 `plannedIn: "P2"`：

- **Responses 入向**：`include`、`metadata`、`store`、`service_tier`、`safety_identifier`、`truncation`、
  `max_tool_calls`、`moderation`、`prompt_cache_retention`、`prompt_cache_options`、`top_logprobs` 已映射转发；
  `include: ['message.output_text.logprobs']` / `top_logprobs` 驱动 chat `logprobs`，非流式
  `output[].content[].logprobs` 与流式 `response.output_text.delta/done.logprobs` 均按官方形状输出；
  `truncation: 'disabled'` 让本地上下文裁剪跳过；非空 `prompt` 明确 400 `unsupported_parameter`；
  `stream_options` 标 `outOfScope`（网关不生成 obfuscation padding）。
- **Responses 出向**：`max_tool_calls`、`moderation`、`prompt`、`prompt_cache_options`、
  `prompt_cache_retention`、`safety_identifier`、`service_tier`、`top_logprobs`、`truncation` 已回声；
  `Response` 40 个字段中 34 个 `map`、6 个 `outOfScope` drop。
- **Chat 入向**：legacy `functions` / `function_call` 归一为现代 `tools` / `tool_choice`（现代字段优先，
  响应头 `X-ModelPort-Legacy-Tools` 报出）；`metadata`、`store`、`verbosity`、`web_search_options`、
  `safety_identifier`、`moderation`、`prompt_cache_options`、`prompt_cache_retention` 已进白名单透传，
  内置供应商走统一剥离并计入 `X-ModelPort-Params-Dropped`。
- **Anthropic 入向**：`service_tier`（`auto` / `standard_only`）与顶层 `cache_control`（合法 ephemeral
  5m/1h）已映射转发，非法值进 `X-ModelPort-Anthropic-Dropped`。
- **Anthropic 出向 / Usage**：`Message` 11 个字段全部映射，`container` / `diagnostics` / `stop_details`
  无值输出 null；`Usage` 10 个顶层字段与 `cache_creation` 两个 TTL 子字段全部输出，无值填 null 不编造；
  `service_tier` / `speed` / `inference_geo` / `server_tool_use` 有上游证据才填；流式
  `message_delta.usage` 同样按 `MessageDeltaUsage` 完整输出。`usage` 整格仍只在已有 usage 时出现，
  不凭空造 usage 对象。

仍保留的 P3 缺口（登记表标 `plannedIn: "P3"` 或 `outOfScope`）：

- **Responses 入向 P3（能力位）**：`access_programs`、`context_management`、`image`、`storage_routing`
  丢弃并保留登记。
- **Anthropic 入向 P3**：`speed`、`container`、`diagnostics`、`inference_geo`、`user_profile_id`、
  `workspace_id` 丢弃并进 dropped 头；服务端工具（`web_search_*` 等）不代跑、丢弃并进 dropped 头。
- **Responses 流事件**：59 个成员里翻译器实发 16 种；音频、托管工具（web_search / file_search /
  code_interpreter / image_generation / MCP 等）、推理摘要、图像生成等 43 种不发出。
- **Anthropic `ServerToolUsage` 嵌套字段**：`web_search_requests` / `web_fetch_requests` 登记为 drop
  （网关不代跑托管工具；上游没给 `server_tool_use` 时输出 null）。

## 更新流程

1. 重新抓取官方类型，覆盖 `contracts/*.d.ts`；
2. `node scripts/run-tests.mjs "tests/protocol/field-disposition.test.ts"`；
3. 测试列出**新增未登记**与**陈旧已删除**的字段名；
4. 给每个新字段补一条处置结论——想清楚 map / pass / reject / drop，再动实现。

登记表与代码的一致性由测试强制，不靠自觉：

- 集合双向比对（官方有、登记没有 → 红；登记有、官方没有 → 红），流事件联合按成员逐个比对；
- `map` / `pass` 缺 `to`、`reject` / `drop` 缺理由 → 红；
- `builtin.observed` 不在已知出口集合内 → 红；
- 登记表里的内置剥离名单与 `parameterPolicy.STRIPPED_FOR_BUILTIN` 必须完全一致（造一个全参数请求实测）→ 不一致即红；
- `Response` 出向的回显字段集合被钉死，且与 `chatResponseToResponseBody` 实际输出键集合逐一相等；
- 流事件登记与实际翻译器发出的 SSE 事件集合互相对拍（Responses 16 种、Anthropic 6 种）；
- Responses / Anthropic 关键字段的映射方向、拒绝条件与 dropped 清单有行为测试兜底。
