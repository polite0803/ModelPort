# AGENTS.md

> 本文件是 Obsidian 知识库中的完整规则参考。仓库根 `AGENTS.md` 只保留执行摘要，项目文档唯一入口是
> `[[02 项目/项目工作区/ModelPort-cb344be0/01 Docs]]`。后续新增细则写在这里，不再向仓库 `docs/` 落盘。

> 适用版本：v1.7.3 ｜ 最后核对：2026-11-04 ｜ 状态：现行

This file provides guidance to Codex (Codex.ai/code) when working with code in this repository.

## Project Overview

ModelPort is an Electron desktop application that provides an OpenAI-compatible API proxy for standard HTTP model endpoints. It ships three provider classes: a 92-entry aggregate catalogue of key-based / key-less endpoints (see "Aggregate Provider Catalogue"), the fifteen account channels served by the vendored channel pack (see "Account Channels"), and user-defined custom providers. It runs on macOS, Windows, and Linux.

## Build Commands

```bash
# Development
npm run dev              # Start dev server (macOS/Linux)
npm run dev:win          # Start dev server (Windows)

# Build
npm run build            # Build the application
npm run build:mac        # Build for macOS (dmg only)
npm run build:win        # Build for Windows (nsis)
npm run build:linux      # Build for Linux (AppImage, deb)
npm run build:all        # Build for all platforms

# Preview production build
npm run preview
```

## Verification

`.github/workflows/ci.yml` runs the full gate (build + typecheck + suite) on every push and pull
request across Linux, Windows and macOS; `.github/workflows/release.yml` builds and publishes the
installers on a tag push matching `v*.*.*` / `v*.*.*-*`. `electron-vite build` transpiles without type
checking - a green build says nothing about types - which is why the gate runs both `tsc` programs.

The suite runs on Node's built-in test runner and must run on a Node that strips TypeScript natively
(22.18+ / 23.6+ / 24; CI pins 24). `scripts/check-node-version.mjs` fails fast with the fix when the
`node` on PATH is an older 22.x, where every `.test.ts` dies with `ERR_UNKNOWN_FILE_EXTENSION` - a
runtime problem, not a test failure. `npm run gate` is exactly what CI runs:

```bash
npm run gate                                           # build + tsc x2 + full suite
# equivalently, step by step:
npm run build                                          # bundle + check-source-artifacts guard
npx tsc --noEmit -p tsconfig.json                      # renderer + shared
npx tsc --noEmit -p tsconfig.node.json                 # main + preload
node --test "tests/**/*.test.ts" "tests/**/*.test.mjs" "tests/**/*.test.js"
```

Both `tsc -p tsconfig.json` (renderer + shared) and `tsc -p tsconfig.node.json` (main + preload +
shared) are clean - 0 errors. The two configs are standalone `tsconfig`s with no `references` /
`composite` wiring: each one includes `src/shared/**/*.ts` directly, so any error either one reports is
real. Do not reintroduce a project reference between them - a composite `tsconfig.node.json` makes the
renderer program resolve `@shared/*` through not-yet-built declaration outputs, which surfaces as
`TS6305` "output file has not been built" and silently suppresses the real downstream type errors.

**Eight test files cannot run in a pipe-blocking sandbox, and that is not a regression.** They fail
with `spawn EPERM` before any assertion executes, on both of the suite's two child-process paths:

| Files | Mechanism |
|-------|-----------|
| `tests/channels/{qoder-plan-gate,qoder-session-payload,workbuddy-port,minimax-tool-call-name}.test.ts` | `esbuild.build()` spawns the esbuild service binary |
| `tests/skills/modelport-{har-tool-fixture,tool-client-replay,provider-model-matrix,management-api}.test.mjs` | `spawnSync('node', …)` captures the child's stdout through a pipe |

Both hit the same boundary: a confined process cannot open a named pipe. (`node --test` spawns one
child per test file, so in a spawn-blocking sandbox the *whole* command fails regardless of content;
running a single file as `node tests/…/<file>.test.ts` works for every dependency-free test, just
not for the esbuild ones.) Counting these as regressions costs real time - re-run the same command in
a normal environment before touching source. Before attributing a red to your own change, check
whether the failing file mentions `esbuild` or `child_process` at all, and whether the file it reads
is one you edited: this checkout carries a large body of uncommitted work, so a red in
`tests/api/parameter-policy.test.ts` (which asserts on strings inside
`src/main/proxy/forwarder.ts`) or a `tsconfig.node.json` error coming
from `src/main/index.ts` can be somebody else's pending edit rather than your regression.

Two further `tests/skills/` cases fail on a Windows checkout for environmental reasons independent
of the above (a child process spawned with a macOS-style `/private/tmp` fixture path, and a `\n`-only
regex against CRLF files).

Packaging constraints worth knowing before a release: macOS produces **dmg only** (no zip), which
breaks `electron-updater` on macOS; no build is code-signed and macOS is not notarized; the
`build.publish` block decides where `--publish=always` uploads and which repo the packaged
auto-update feed points at, so it must match the repository you are releasing from.

The packaged asar ships **no `node_modules`** (`build.files` excludes the directory), so every
main-process runtime dependency must be bundled by rollup - an external dependency is a startup
crash, not a size saving. 1.4.5 externalized `electron-store` and left every install at
`Storage not initialized, please call initialize() first`; `tests/build/main-bundle-deps.test.ts`
keeps it bundled, and `store.ts` loads it inside `initialize()`'s try so a future packaging mistake
surfaces as a real error instead of that generic message.

## Architecture

```
src/
├── main/                    # Electron main process
│   ├── index.ts            # App entry point
│   ├── ipc/                # IPC handlers (main ↔ renderer communication)
│   ├── proxy/              # Proxy server (Koa)
│   │   ├── server.ts       # HTTP server, API-key middleware, `proxyServer` singleton
│   │   ├── forwarder.ts    # Request forwarding; dispatch via the `providerForwarders` registry
│   │   ├── loadbalancer.ts # Account selection (round-robin / fill-first / failover)
│   │   ├── modelMapper.ts  # Model -> actual model / preferred provider / preferred account
│   │   ├── adapters/       # Provider-specific adapters (+ stream handlers)
│   │   ├── routes/         # chat.ts, completions.ts, models.ts
│   │   │   └── management/ # /v1/management/* HTTP API
│   │   ├── middleware/     # managementAuth
│   │   └── services/       # contextManagementService (history trimming)
│   ├── oauth/              # OAuth authentication
│   │   ├── manager.ts      # OAuth flow orchestration
│   │   ├── inAppLogin.ts   # In-app browser login with token auto-extraction
│   │   └── adapters/       # Provider-specific OAuth adapters
│   ├── channelPack/         # Vendor channel-pack host: worker.ts + compat shims + bridge.ts
│   ├── providers/          # Provider configurations
│   │   ├── builtin/        # Built-in provider configs (one file per provider)
│   │   ├── aggregate/      # Aggregate catalogue (registry data + manager)
│   │   ├── accountChannels/ # Thirteen login channels: catalogue, vault, manager, runtimeState
│   │   └── custom.ts       # Custom provider support
│   ├── store/              # Persistent storage (electron-store)
│   │   ├── store.ts        # Main store manager with IPC bridge
│   │   ├── types.ts        # Type definitions and default values
│   │   └── config.ts       # Configuration management
│   └── tray/               # System tray integration
├── preload/                # Context bridge (IPC API exposure)
├── renderer/               # React frontend
│   ├── components/         # UI components
│   ├── pages/              # Page components
│   ├── stores/             # Zustand state management
│   └── i18n/               # Internationalization (en-US, zh-CN)
└── shared/                 # Shared types between main and renderer
```

## Key Concepts

### Provider Adapters
Each AI provider has a dedicated adapter in `src/main/proxy/adapters/` that handles:
- Message format conversion (OpenAI format → provider-specific format)
- Authentication header construction
- Stream response parsing
- Multi-turn conversation context

Adapters share no interface: each `chatCompletion()` returns a different shape
(`{response, sessionId}`, `{response, conversationId}`, `{stream, sessionId}`, ...) and session
teardown is variously named `deleteSession` / `deleteConversation` / `deleteChat`. The forwarder
only needs `is<Provider>Provider(provider)` plus the call signature it handles.

To add a new provider:
1. Create config in `src/main/providers/builtin/<provider>.ts`
2. Register it in `src/main/providers/builtin/index.ts` (both `builtinProviders` and `builtinProviderMap`)
3. Create OAuth adapter in `src/main/oauth/adapters/<provider>.ts` and register it in that folder's `index.ts` (two switches)
4. Create proxy adapter in `src/main/proxy/adapters/<provider>.ts`; keep its stream handler class in the
   same file (no provider keeps a separate `-stream.ts` any more) and export it from `adapters/index.ts`
5. Add one entry to the `providerForwarders` array in `src/main/proxy/forwarder.ts`
6. Add the UI icon mapping and i18n entries

`src/main/store/types.ts` needs no edit: it re-exports `builtinProviders` as `BUILTIN_PROVIDERS`.

### Online Model List Update
One model-list source exists after the web-provider retirement and the OpenCode runtime
retirement: `src/main/providers/modelListSource.ts` answers `http` for a builtin that declares
`modelsFetch`, and `unsupported` for everything else. The `runtime` branch is gone with the
flag it keyed on (`runtimeModels`).

- `http` - a builtin that declares `modelsFetch` (`url`, optional `method`/`body`, `reader`,
  `auth`, extra `headers`). `src/main/providers/modelCatalog.ts` makes the request;
  `modelListReaders.ts` turns the payload into `{ displayName, actualModelId }` pairs.
- `unsupported` - everything else. Startup writes `supportsModelFetch` from this, so a provider
  with neither source shows "does not support dynamic model updates".

Two readers exist, tried in this order under `reader: 'auto'`: `openai-list`
(`data: [{id, name?}]`, also `{models: [...]}`-shaped payloads that carry `id`) and
`openai-free-list` (the same payload filtered to `isFree === true`, used for the Kilo free pool;
a catalogue with no free model reports `empty`, never a paid model). An unrecognised payload
reports `unrecognized_shape` instead of returning an empty list, so an upstream change never
looks like "this provider has no models".

The `auth` rule list (`{ from, into: 'header', header, prefix }`, `{ from, into: 'cookie', cookie }`,
`{ from: 'cookies', into: 'cookie-map' }`) is unchanged and unused by any shipped provider: no
builtin declares `modelsFetch` now. `{uuid}` placeholders in the url/body are still substituted
with a fresh `crypto.randomUUID()` per call for any future declaration.

Aggregate providers do not use `modelsFetch`; their sync path lives in
`providers/aggregate/manager.ts`. `syncModels(id)` probes the catalogue's `modelsUrl`, or
`<baseUrl>/models` when the catalogue declares none, with every stored key in turn, then **merges**
the upstream ids into the provider's namespaced model list (see "Aggregate Provider Catalogue").

**models.dev is a fallback, and the upstream answer is tri-state.** When the probe fails
(`no_model_list`, `invalid_api_key`, `http_status`, `network_error`) `syncModels` retries the
**models.dev** catalogue (`https://models.dev/api.json`, read by `src/shared/modelsDev.ts`) under the
same entry id, and the result carries `modelSource: 'models.dev'` so the UI can say the list may lag
upstream. The decision lives in `planSyncModelIds()` and is unit-tested, because the easy mistake is
treating "upstream answered zero models" as "unavailable":

- `null` (probe failed) - **only** this unlocks the models.dev fallback;
- `[]` (probe succeeded, zero models) - the upstream's own answer; it must never be replaced by a
  third-party list, or a request is sent to a model the vendor does not serve;
- `[...]` - upstream wins outright, even when models.dev lists more, so a curated registry list is
  never widened behind the user's back.

The reader is deliberately narrow: it takes only `id` + `name`, drops every non-chat `type`
(`embedding` / `reranking` / `transcription` / `image` / `video` / `speech`), and never reads
`cost` / `limit` / `tool_call` from models.dev - those belong to `aggregateQuota.ts` and
`modelCapabilities.ts`, and copying them here would create a second source of truth.


Fetched models are stored in `userModelOverrides[providerId].fetchedModels` (+ `fetchedAt`), **not** in
`provider.supportedModels` - the startup sync rewrites that field from code. They merge into
`getEffectiveModels()` as `source: 'fetched'`, after built-in and user-added entries, skipping names
that already exist or are excluded, and `providers:resetModels` clears them along with the rest of the
overrides.

The action is the single `providers:updateModels` channel. The card menu renders it for a builtin whose
record carries `supportsModelFetch`, and for every `type: 'aggregate'` record; an aggregate id is
routed to `aggregateProviderManager.syncModels` instead of the builtin `modelsFetch` path. Failures
return a typed `reason` (`unsupported`, `no_active_account`, `http_status`, `empty`,
`unrecognized_shape`, `network_error`, plus aggregate-only `invalid_api_key`), each with its own
message in the UI.

### Aggregate Provider Catalogue

`src/main/providers/aggregate/registry.ts` is data transcribed from the reference registry:
92 entries / 580 models. Beyond dropping `openai` and `github_copilot` (browser-login account
channels - the class that was retired) and `fleetrelay_t1` (responses-only relay), seven model rows
were removed on 2026-10-29 because upstream no longer serves them (3 anthropic ids the API answers
with an error, 4 xai ids retired 2026-05-15 whose slugs still resolve and silently redirect), and
`mistral_codestral` was withdrawn as a whole because its host is absent from Mistral's published
docs while `codestral-latest` is already covered by `mistral`. `agnes` was switched on the same day
to the vendor's China host (`https://api.agnes-ai.cn/v1`) with `agnes-3.0-flash` / `agnes-2.5-flash`
in place of the deprecated `agnes-2.0-flash` (`agnes-3.0-pro` is still 即将上线). `qiniu` was added
for the Conatus campaign (model `qiniu/conatus-free`, 1亿 tokens/day for verified accounts to
2026-11-30); its receipt carries `tpd`/`contextWindow`, and the entry must be withdrawn when the
campaign ends because the vendor stops serving the model entirely. `sensenova` was added for the
Token Plan public beta; its schema rejects fields the official table does not list, so the entry
declares `dropParams` (`response_format`, `enable_thinking`, `tool_choice=auto`,
`tools[].function.strict`).
`tests/aggregate/registry.test.ts` pins that list so a re-transcription cannot resurrect them.
`openai_api` stays and is served over the chat wire. `vertex` / `vertex-partner` are listed with
`authKind: 'unsupported'` because Google ADC cannot be produced here.

Ten domestic entries were added on 2026-11-03: Baichuan
(`https://api.baichuan-ai.com/v1`), Alibaba Cloud Bailian pay-as-you-go
(`https://dashscope.aliyuncs.com/compatible-mode/v1`) and Token Plan
(`https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`), SiliconFlow China
(`https://api.siliconflow.cn/v1`), iFlytek Spark (`https://spark-api-open.xf-yun.com/v1`), StepFun
pay-as-you-go (`https://api.stepfun.com/v1`) and Step Plan
(`https://api.stepfun.com/step_plan/v1`), Volcengine Ark platform
(`https://ark.cn-beijing.volces.com/api/v3`) and Agent Plan
(`https://ark.cn-beijing.volces.com/api/plan/v3`), and Yi
(`https://api.lingyiwanwu.com/v1`). A vendor's pay-as-you-go endpoint and each subscription endpoint
**must stay separate entries**: the vendors isolate the API key and base URL per billing channel, so
sharing an entry either returns 401/403 or silently bills the payg account. The existing
`volcengine-ark` entry is the Coding Plan (`/api/coding/v3`); its model list was refreshed on the
same day (GLM-5.1 left upstream on 2026-06-30). All four subscription entries
(`bailian_token_plan`, `stepfun_step_plan`, `volcengine-ark`, `volcengine_ark_agent_plan`) are in
`AGGREGATE_PLAN_ENTRIES`, so their zero marginal price reads as `included`, never `free`.

- `manager.ts` only writes a provider record when the user saves one, so the provider list never
  carries 70+ unusable rows. The record is `type: 'aggregate'`, `id` = registry id, and carries
  `wire`, `authHeader`/`authPrefix`, `aggregateId`, `supportedModels`, `modelMappings`.
  `initializeDefaultProviders()` only repairs `type === 'builtin'` records, so aggregate records
  survive a restart.
- Accounts: a keyed entry stores **one account per key** (the config dialog takes one key per line);
  the load balancer round-robins the entry's requests over them, so a rate-limited key falls through
  to the next. A key-less entry (`kilo`, `ollama`, `lmstudio`, `llamacpp`) gets a credential-less
  active account so the load balancer can route it.
- Display names are `<providerId>/<modelId>`. `save()` writes `provider.modelMappings`
  (displayName -> upstream id), which is what the load balancer translates through; the name is
  pinned to that entry by its `<providerId>/` prefix (`modelServing::derivePreferredProvider`), so
  the global `config.modelMappings` table stays user data (aliases, pins, stopped names). Removing
  the provider drops any row pinned to it the next time the config is read.
- Wires: `openai-chat` reuses the forwarder's default branch (86 entries).
  `anthropic-messages` (`anthropic`, `glm`'s `/api/anthropic`, `minimax-cn`) uses
  `proxy/adapters/anthropic.ts`, which converts messages/system/tool_use blocks and re-emits the
  SSE stream as OpenAI chunks with `skipTransform`.
- `openai-responses` is **outbound only** (`wire: 'openai-responses'`, path `/responses`), for
  endpoints that expose nothing but the Responses API. `forwarder.forwardResponsesWire()` takes the
  request over from the default branch *before* any chat body is built, because the two differ in
  three ways:
  - no prompt-based tool injection - Responses has native tools, and layering the managed prompt
    on top would double the tool description;
  - the body is rebuilt by `chatToResponsesRequest()` rather than copied field by field;
  - the stream is translated per event, not buffered to the end, so time-to-first-byte stays equal
    to the upstream's first delta.

  `src/shared/responsesWire.ts` holds all of it as pure functions (`chatToResponsesRequest`,
  `responsesBodyToChat`, `responsesEventToChatChunks`) so the translation is testable without
  network. Four rules are load-bearing and each has a test in `tests/shared/responses-wire.test.ts`:
  - `usage` is `null` when upstream did not report it - never zero-filled;
  - exactly one `[DONE]`, emitted once even if upstream closes without `response.completed`;
  - `response.failed` / `error` becomes a `{"error": ...}` frame, never assistant text;
  - `refusal` and `function_call` output items never leak into `message.content`.

  There is **no inbound `/v1/responses` route** in this bullet's scope: the bullet above is about
  *outbound* wires. The client-facing endpoint is a separate surface - see *Inbound Protocols*.
- Auth header: `Authorization: Bearer` by default, `x-api-key` for the anthropic wire, `api-key`
  for `azure_openai`; `forwarder.buildHeaders()` reads `provider.authHeader`/`authPrefix`.
- A baseUrl containing `{placeholders}` is never expanded: the user has to override it. `test`
  probes the list endpoint for connectivity; `syncModels` merges what it answers into the exposed
  list (only adds, never removes, so curated lists and per-model parameters survive). `kilo`
  uses the `openai-free-list` reader, so only `isFree: true` models are exposed.
- Parametpolicy passes every parameter through for any `type !== 'builtin'` provider, so aggregate
  requests are never silently stripped.

### Inbound Protocols

The internal canonical shape is OpenAI chat. Two client-facing endpoints speak a different protocol
and reach it the same way: translate the request, then loop it back over local HTTP to
`/v1/chat/completions`. Routing, failover, account pools, quota metering, context compression,
request logs and tool-violation detection therefore stay one implementation - re-implementing them
per protocol is how two behaviors appear and later fork (the reason stated in `routes/messages.ts`).

- `POST /v1/messages`, plus `POST /v1/messages/count_tokens` (local estimate, never forwarded).
  Codec: `src/shared/anthropicWire.ts`. Because a refusal has to be readable by an anthropic client,
  the auth middleware chooses the error envelope by path (`server.ts`). Claude Code only ever sends
  `claude-*` names, so this entry resolves the model through `anthropicInbound.modelMap` /
  `defaultModel` (four ordered sources in `resolveAnthropicModel`) and publishes what actually ran in
  `X-ModelPort-Anthropic-Resolved`, because echoing the client's own name is necessary but not
  honest on its own.
- `POST /v1/responses`. Codec: `src/shared/responsesInbound.ts` (`responsesToChatRequest`,
  `chatResponseToResponseBody`, `createResponsesStreamTranslator`). No model-name fallback here: a
  Codex-family client lets the user set the name, so an unknown name keeps chat's
  `503 no_available_account` instead of silently running a substitute model. Parameters that require
  the gateway to remember an earlier turn - `previous_response_id`, `conversation`,
  `background: true`, `input[].item_reference` - are refused `400 unsupported_parameter` naming the
  parameter, and the refusal is written to the request log (a refusal that reaches no provider is
  otherwise invisible on the dashboard). `store: true` is accepted but answered with
  `X-ModelPort-Responses-Store: not-retained`. A Responses stream ends in exactly one
  `response.completed` / `response.incomplete` / `response.failed` and never carries `[DONE]`;
  `usage` stays `null` until upstream reports it, so unlike the anthropic stream there is no
  required-but-unavailable token cell to estimate and no `X-ModelPort-Usage-Estimated` header.

The protocol-neutral half of the loopback (target host, credential forwarding, the caller's
`User-Agent`, SSE headers, upstream error text, inner `X-Request-Id` adoption, `X-ModelPort-*`
passthrough) lives in `proxy/utils/inboundLoopback.ts` - shared by both entries precisely because a
second copy drifts. Forwarding `User-Agent` is not cosmetic: the request log's `client` and the
`X-ModelPort-Client` response header are classified from the caller's identity
(`shared/clientProfile.ts`), so an entry that drops it reports every caller as the proxy's own
fetch client (`node` / `undici`), which is exactly the lead an operator needs when a harness
misbehaves. The UA goes through `toHeaderValue` like every other dynamic header value.

**Freeform (`custom`) tools are a separate contract from functions, and both halves are
load-bearing.** Codex declares `apply_patch` as `{type: 'custom', format: …}` - its argument is raw
text, not a JSON object - and its call/result items are `custom_tool_call` / `custom_tool_call_output`.
Chat has exactly one place to express an argument contract (`tools[].function.parameters`), so the
inbound folds a freeform tool into a single required string `input` (`freeformToolNamesOf` +
`FREEFORM_INPUT_PARAMETERS`), and the outbound must return the call as a `custom_tool_call` item whose
`input` is that raw text, because the client dispatches on the item's `type` and does not execute a
`function_call` for a tool it declared custom. Measured 2026-11-03 on a 1568-line Codex session: 304
calls - 298 `exec_command`, each with a result, and 6 `apply_patch`, **none** with a result, 4 of them
with `arguments: {}`. Because the history projection recognized only `function_call`, the patch text
never reached the model again (the next four turns' request bodies contain no `Begin Patch`), so the
agent re-declared "我现在直接落盘" turn after turn against a clean working tree - the "says it is done,
nothing changed" report. Hosted tools (`web_search`) are not freeform and get no invented schema. In
streaming mode the freeform `input` is delivered once, in `response.custom_tool_call_input.done`:
forwarding partial JSON as `arguments.delta` would corrupt the patch.

One parameter is carried in both directions under the same name: `prompt_cache_key`. Inbound
translates it onto the chat request, `buildRequestBody` passes it to the upstream (it is in the
undeclared-field list next to `response_format` / `stream_options` / `seed`), and the outbound
responses wire folds it back in - dropping it is silent, and all the operator sees is a slower
upstream.

**One assistant message per batch of parallel calls.** Responses' `input` is one `function_call` item
per call, and the chat lane (and every Anthropic-shaped upstream behind the channel pack) requires the
whole batch on a single assistant message with the results immediately after it. Projecting each item
into its own assistant message produced `assistant(A) / assistant(B) / tool(A) / tool(B)`; MiniMax
rejected exactly that on 2026-11-12 16:39 (`invalid params, tool call result does not follow tool call
(2013)`) and the route's other 31 candidates were never tried. `pushToolCall` in the inbound codec now
merges consecutive call items into the batch's assistant, appends a reasoning item to that same
message rather than inserting a standalone assistant, and closes the batch as soon as a result (or any
text/user message) arrives. The predicate `isToolCallOrderingError` keeps a still-bad legacy history
from ending the chain on its first candidate; it is a capability mismatch, never an account fault.

Tests split by layer: `tests/shared/anthropic-wire.test.ts` and
`tests/shared/responses-inbound.test.ts` for the codecs, `tests/routes/anthropic-inbound.test.ts`
and `tests/routes/responses-inbound.test.ts` for the entries end to end (real `ProxyServer` looping
back into real `routes/chat.ts`, with a `node:http` stand-in upstream).

### Anthropic server-side safeguards (`safeguards`) passthrough (2026-11-21)

**The symptom.** Claude Desktop running against a third-party gateway showed a card: *"Auto mode
switched to its built-in safety check for this session"*, with a link to
`https://claude.com/docs/third-party/claude-desktop/gateway#auto-mode-checks`. Auto mode's action
review had been delegated to the gateway and the verdict never came back, so every reviewed action
cost an extra request billed like the rest of the work.

**Why the card appears.** Read out of the `claude.exe` shipped with the local Claude Desktop
install, not guessed from the page: `gatewayHost` is taken from `ANTHROPIC_BASE_URL`'s host whenever
the provider is `firstParty` and the host is not `api.anthropic.com`, and `desktopTurnedCheckOn`
requires `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1`. Both present ⇒ the client expects the gateway to
run the review and renders the card when no verdict arrives. Pointing at ModelPort satisfies both
by construction, so for a gateway client the card is not a warning to dismiss - it is a statement
that the gateway is dropping the protocol.

**The protocol is a pair.** On the wire (Anthropic Messages):

- request: `anthropic-beta: dangerous-tool-use-2026-09-03` header **and** a top-level body field
  `safeguards` (the session's review context: rules, folders, user name, git state). The upstream
  runs the review inside the same `/v1/messages` call - *"The session sends no separate request for
  an action that gets a verdict"* - so there is no second endpoint to forward to.
- response, streaming: `message_delta.delta.safeguard_results`. The client's own test is
  `"safeguard_results" in delta`, so an explicit `null` reads as "a verdict was given" rather than
  "none came".
- response, non-streaming: top-level `message.safeguard_results`.
- payload: an array of objects; the one type the client acts on is `dangerous_tool_use`, whose
  `status` is `{type:'available', tool_uses: Record<tool_use_id, string>}`, `{type:'unsupported'}`
  or `{type:'unavailable', reason}`.

**Why this bridge dropped it.** `/v1/messages` is translate → loopback → translate back. The inbound
codec's whitelist dropped `safeguards` (it landed in `dropped` as `body:safeguards` and was reported
in `X-ModelPort-Anthropic-Dropped`), the outbound adapter never sent the beta header, and the
stream re-encode had no place to put the verdict even if the upstream had sent one. Three separate
gaps, each silent on its own.

**Where the gate lives, and why there.** The `/v1/messages` route cannot know which upstream will
serve the request (routing, failover and the account pool resolve later), so it always carries the
field into the chat request (`forwardsSafeguards: true`) and the *real* decision is made in
`AnthropicAdapter` at forward time. `shared/anthropicSafeguards.ts::anthropicSafeguardsCapable` is
the single judgement point: `type === 'aggregate'` **and** `wire === 'anthropic-messages'` **and**
the catalogue entry declares `serverSideSafeguards: true`. Today exactly one entry does -
`providers/aggregate/registry.ts`'s `anthropic` (`baseUrl: https://api.anthropic.com/v1`; its model
list is empty by design because the transcribed ids were retired upstream). z.ai's
`/api/anthropic` and minimax-cn speak the same wire and would accept the field without performing
the review, and `safeguards` describes the operator's session (paths, user name, git state) - so
forwarding it there would hand real context to a party that can never answer, for a verdict that can
never arrive. Strict third-party endpoints would also 400 on the unknown top-level field. The
OpenAI-wire `buildRequestBody` whitelist never carries `safeguards` at all, so a chat-wire fallback
cannot leak it either.

**The pair is enforced literally.** `buildHeaders(promptCache, forwardsSafeguards)` adds the beta
value only when `body.safeguards !== undefined` - i.e. the same call really carries the field - and
`withSafeguardsBeta` appends to any existing `anthropic-beta` list instead of replacing it (z.ai
cache-TTL values and the file's own `extended-cache-ttl-2025-04-11` must survive). The response
side uses the *same* per-call flag, not "this provider could do it": a verdict appearing in a
response to a request that never asked for a review is cross-talk or a mis-pairing, and delivering
it would let an unrequested verdict clear (or block) an action.

**Not solved by passthrough alone.** No configured upstream in this deployment performs the review
today (`/v1/models` exposes six routes; `/stats` shows bailian / qodercn / opencode_go traffic and no
Anthropic account), so the card will not disappear until an Anthropic-native entry with a key is
wired. The code is the precondition; the verdict requires an upstream that can produce one. The
`CLAUDE_CODE_AUTO_MODE_SERVER=0` environment variable suppresses the card by turning the delegated
review off entirely - that is disabling Auto mode's server-side check, not fixing it.

Tests: `tests/shared/anthropic-safeguards.test.ts` (the predicates plus
`anthropicToChatRequest` / `chatResponseToAnthropicMessage` / `createAnthropicStreamTranslator` in
both directions, with the "no verdict ⇒ no key, not `null`" negative) and
`tests/routes/anthropic-safeguards-http.test.ts` (real `ProxyServer` → loopback chat → real
`AnthropicAdapter` → `node:http` stand-in: a capable entry receives header **and** field together and
the verdict returns in `message_delta.delta` with `tool_use` ids untouched; an `anthropic-messages`
entry without the flag receives neither and its (hypothetical) verdict is not forwarded; a request
without `safeguards` gets no beta header even on a capable entry).

### Load Balance Strategies

`LoadBalanceStrategy` is `round-robin | fill-first | failover | smart | pace`. The first three use
pool order and failure history only. The last two are driven by the quota ledger
(`src/main/proxy/quota/ledger.ts` + the pure logic in `src/shared/quotaPacing.ts`):

- **`smart`** picks the candidate whose quota window **resets soonest**, so allowance that is about
  to roll over gets used instead of wasted;
- **`pace`** picks the candidate with the most **remaining allowance per hour** until its window
  closes.

Three rules, all encoded in `tests/shared/quota-pacing.test.ts`:

1. **Reset time is derived, never stored.** The ledger keeps usage only; `quotaPacing` recomputes the
   boundary from the window definition (rolling minute / rolling 24h aligned to whole windows, UTC
   calendar month). `quota-ledger.json` keeps its current format.
2. **No derivable reset means no opinion.** A candidate with no enforceable cap **and** no
   user-declared window (`AccountQuotaFacts.declared`, see §The Fifth Quota Layer), or whose ledger
   read failed, does not participate; `selectByQuotaPacing()` returns `null` and `selectAccount()`
   falls back to `fill-first` order. Never a forced pick, never a dropped candidate - "cannot
   compute" is not "cannot serve".
3. **An exhausted candidate is a last resort.** `pickBestPace` skips candidates with zero remaining
   when any usable one exists; `pickSoonestReset` ranks full candidates after every candidate that
   still has allowance, even when the full one resets sooner.

`auto` has its own scoring profile per strategy (`AutoRoutingStrategy` mirrors the same five values).
Its `smart`/`pace` branches cannot see reset times - scoring runs before selection - so they only
raise the weight of `headroom` and `quota`; the actual reset-aware step happens later in
`loadbalancer`.

The union is declared **twice** (`src/shared/types.ts` and `src/main/store/types.ts`) with no type
wiring between them, and the UI carries two hard-coded maps plus the selector list.
`tests/shared/load-balance-strategies.test.ts` pins all five values across the two unions, the auto
enum, the selector, both label maps and both locales, because missing one produces a strategy that
silently cannot be selected or renders as `undefined`.

### Aggregate Free-Quota Layer

The free-tier caps of the aggregate catalogue live in a generated sidecar,
`src/shared/aggregateQuota.ts` (`entryId -> { rpm, rpd, tpm, tpd, monthlyTokens, contextWindow,
source, perModel, docUrl, asOf, officialNote }`). It is produced by
`scripts/build-aggregate-quota.mjs` from the evidence receipts in
`docs/data/free-quota-research/*.json`; edit the receipts, then re-run the script - never hand-edit
the output. Each receipt row must carry a verbatim quote and a `docUrl`, and the generator flips
`source` to `documented` **only** when at least one number is present (a page that was found but
publishes nothing is `undocumented`). Receipts may set `withdrawn: true` to keep the evidence for an
entry that left the catalogue.

Current coverage: 16 of 89 entries have at least one documented number; the rest are `undocumented`.
Two rules follow from that and are easy to break:

- **`undocumented` never blocks a candidate.** "No published cap" is not "no quota": the gate
  (`proxy/quota/gate.ts`) and `limits.resolveCaps()` only enforce when a real cap exists, otherwise
  the entry routes as before. 73 of 89 entries depend on this.
- **A cap that is not in tokens is never converted.** `officialNote` carries the vendor's own unit
  and conditions (Cloudflare's Neurons/day, kilo's requests/hour/IP, concurrency limits, monthly USD
  spend, minimum-purchase thresholds). The panel displays it verbatim; it takes no part in
  enforcement.

Runtime accounting and enforcement:

- `proxy/quota/ledger.ts` keeps per `(providerId, accountId, modelId)` counters in
  `quota-ledger.json` (debounced write, temp-file rename, corrupt file set aside). Windows are
  **rolling** last-minute / last-24h plus a **UTC calendar month** - intentionally not the vendor's
  calendar day, so an exhausted window is detected earlier rather than later.
- `proxy/quota/observations.ts` learns caps from what the user's own traffic already returned:
  `x-ratelimit-limit-*` headers and `limit: N` plus an axis keyword in a 429 body. Learning is
  fill-or-lower only, never raise, and an unparsable axis is not guessed. This is the only channel
  through which `undocumented` entries ever gain a number.
- `proxy/quota/limits.ts` merges entry caps, per-model caps and learned caps (each only lowers) and
  reports which window is full; `monthlyTokens` > `rpd`/`tpd` > `rpm`/`tpm` in reporting order.
- `routes/chat.ts` meters every success exit (non-stream body, both stream branches) and feeds the
  learner from every response. Usage the upstream did not report is estimated for the ledger only -
  it is never written into the client's response body, which stays `usage: null`.

**The estimate has two rules that used to be violated in both directions at once**
(`proxy/quota/usage.ts`, pinned by `tests/proxy/quota-usage.test.ts` and fenced by
`tests/proxy/quota-metering.test.ts`):

- **`sseDeltaText()` strips the SSE framing before estimating output.** Feeding the raw collected
  stream to `chars/4` counts every frame envelope as model text — ~150-260 characters per emitted
  token, i.e. output inflated 40-65x. Measured on this machine after the fix: raccoon's
  ledger average fell **4.7x** (48,695 → 10,345 tokens/request) and loomy's 1.5x on identical
  traffic, the difference being exactly the frame bytes. Do not read this as "every provider number
  was 40x wrong": TRAE's 503,769 estimated tokens/request happened to sit within 0.1% of TRAE's own
  reported 503,128 - the estimate was inflated there too, but its requests were near-empty of deltas,
  so the two errors cancelled. An estimate is only trustworthy per provider, which is why the
  upstream/estimated pools stay separate. Text with no `data:` lines passes through unchanged (the
  non-stream path hands in plain content; returning `''` for it would erase real output). SSE with no
  deltas at all estimates 0, because frame bytes are not the model's answer. Tool-call
  `name`/`arguments` count as output.
- **`usageInputText()` counts `messages` + `system` + `tools`.** The old
  `JSON.stringify(request.messages ?? [])` omitted tool schemas, which for agent clients are
  usually the largest part of the request - so input was underestimated while output was
  overestimated, and the number that decides "is prefix replay worth fixing" was wrong in the
  flattering direction.
- **`cacheReadTokens` is an upstream-reported subset of input, and is absent, never 0, when the
  upstream did not report it.** `0` is a claim ("nothing was cached"); absence is the fact ("this
  path does not tell us"). The day counter stores `upstreamCacheRead` and the dashboard row renders
  only above zero, so a channel that reports nothing cannot be read as "caching failed". Caps are
  deliberately **unchanged**: `ledger.record()` still subtracts `totalTokens`, because whether a
  cache read also consumes the vendor's own allowance is unevidenced, and crediting it as free would
  make `smart`/`pace` believe a fuller window than we can prove.
- `normalizeDayBucket()` derives its field list from `emptyBucket()` (loop, not transcription), and
  `accumulateDayBucket()` runs its persisted input through it. Both exist because buckets come off
  the disk: an older `data.json` predating any added field would otherwise make `base.field + x`
  `NaN` and poison the whole day.

**Inside the pack, `TokenUsage.inputTokens` means "input *excluding* cache reads."** The gateway adds
`cacheReadTokens`/`cacheWriteTokens` back (`openai-gateway/usage.ts::toOpenAiUsage`) - that convention
is what the documented 2026-10-04 Codex under-count fix rests on. So an adapter that starts reporting a
cache field must know which convention that field carries, and `vendor/channel-pack/src/usage-cache.ts`
is the single place that decides, **by field name rather than by provider** (a provider can change
gateway without changing its name): `prompt_tokens_details.cached_tokens` and
`prompt_cache_hit_tokens` are **subsets** of `prompt_tokens` → subtract; `cache_read_input_tokens`
(Anthropic) is **parallel** to `input_tokens` → never subtract. Reversing it either double-counts the
cache (inflated context, the client compacts too early) or double-deducts it (reported context pinned
near zero, auto-compaction never fires). Pinned by `tests/channels/usage-cache.test.ts`, including
"absent stays absent" and the `cached > prompt` clamp. TRAE previously read only three usage keys, so
its cache-read total of 0 on this machine is *either* "TRAE does not cache" *or* "TRAE reports it and
we never looked" - indistinguishable until this landed.

Bare model names across entries:

- A request for `glm-5.2` (no `<entry>/` prefix) is expanded by
  `shared/aggregateRouting.ts` into an ordered chain over every entry serving that exact id, ordered
  by headroom, and `loadbalancer.selectChainCandidates()` turns it into candidates. A prefixed name
  (`glm/glm-5.2`) is a pinned choice and is never expanded; `preferredAccountId` is likewise a hard
  pin.
- `forwarder.forwardChainCompletion()` and `forwardAutoCompletion()` share one loop
  (`forwardFirstReachable`), so both fail over on 429/5xx/no-status and stop on other 4xx. When the
  chain is used, `routes/chat.ts` adopts the account that actually answered and sets
  `X-ModelPort-Aggregate-Chain` to its entry id - observability without log-reading.

The aggregate page renders one quota cell per entry with five mutually exclusive states
(`needs-key`, `exhausted`, `documented`, `undocumented`, `absent`) plus a separate free-pool badge;
the numbers always carry their window, and "exhausted" means the documented cap against **this
app's** metering, not a live balance. The two are separate rows on purpose - see the live-credit layer below.

**Live account credit exists, but it is a gate, never a number.** Two catalogue entries declare an account-level
credit endpoint through `AggregateEntry.quotaProbe` (`open_router` → `/key`, `siliconflow` → `/user/info`); the
path is resolved against the **provider record's own `apiEndpoint`** and authenticated through
`buildProbeHeaders`, so the query follows the same host and key that chat traffic already uses instead of
inventing a second credential path. Nothing is polled and opening the page never asks: the aggregate detail
panel sends exactly one GET per stored key per click, capped at `CREDIT_QUERY_KEY_CAP` with the un-queried
remainder stated out loud. The single authority for "does this affect routing" is
`shared/aggregateCredit.ts::creditSnapshotExhausted` - the row must be complete, explicitly not `unlimited`,
carry an actual number, be `<= 0`, and be inside `CREDIT_SNAPSHOT_TTL_MS` (15 min, because a hand-clicked
reading must not steer routing for a day). A hit folds `aggregateHeadroom` to the existing `-1` and adds the
`'no-credit'` reason; everything else returns the token-window computation untouched. USD credit, CNY balance
and this app's token ledger are three incomparable count domains, so `QuotaBlockReason` is split into
`QuotaWindowBlockReason | 'no-credit'` and the metric/reason tables only cover the window half - turning a
balance into a token ratio is not just discouraged, it does not typecheck. A response whose field names are not
recognised is reported as `unexpected-shape` in the UI rather than guessed into a number: both endpoint shapes
came from a transcribed record, not from a captured payload, so the first real click is what confirms them.

### The Fifth Quota Layer and the Recommendation Queue (2026-11-16)

Ruling: the `/routes` page must answer two questions that no existing surface answered - **which
allowance is about to expire**, and **in what order should the pool be tried**. Both are display
concerns with one deliberate consequence for routing; the rest of this section is why each part is
shaped the way it is.

**A user-declared window is the fifth quota layer** (`src/shared/declaredQuota.ts`). The catalogue
publishes nothing for the 20 plan entries (`AGGREGATE_PLAN_ENTRIES` are *all* `undocumented`), so the
existing four layers - documented caps, our ledger, live money balance, witnessed upstream refusal -
leave `smart` / `pace` with no number to sort on exactly where the user cares most. The declaration
is an account-level `declaredQuota` of at most `DECLARED_QUOTA_MAX_WINDOWS` entries:

- windows `fiveHour` / `day` (rolling) and `week` / `month` (UTC natural boundaries); units
  `tokens` / `requests`, **never interchangeable**, and no field converts a currency amount into
  either ("$5 = ? tokens" is not offered, because a conversion rate would be invented).
- normalized at the write boundary (`normalizeDeclaredQuota`): invalid entries dropped, the same
  `(window, unit)` pair folds to the **smaller** ceiling (fill-or-lower, same rule as learned caps),
  an empty list stores no key at all.
- **enforced, not annotated.** `quotaBlockDetail` evaluates the declaration after the four
  aggregate layers and for **every** provider type - a cap written on a `builtin` or `custom`
  account is still the user's cap, and the four aggregate layers deliberately do not fire there
  because those providers have no quota sidecar. The resulting reason is `declared-exhausted`,
  and its `until` comes from `declaredResetAt`: rolling windows report the instant the oldest
  counted request slides out (`resetSource: 'estimated'` - an estimate, the UI writes 「约」),
  natural week/month report our own bookkeeping edge (`'local'`), and a window with no usage yet
  reports **no instant at all** rather than a guessed boundary.
- it feeds `smart` / `pace` through `AccountQuotaFacts.declared` (`shared/quotaPacing.ts`), so
  "use the allowance before it rolls over" now has a real opinion on a declared-only account
  instead of falling back to `fill-first`. The fallback remains, but only for a turn where **no**
  candidate carries any evidence (no enforceable cap *and* no declaration).

**`preview.models[]` carries the queue, `status` and `blocked` are orthogonal.** The bug this
replaced: `preview` derived its config keys from `rankInputs`, so when an account was fully out of
quota every model of that provider disappeared from the list entirely - the page could not say
"configured fine, quota is the reason nothing was dispatched". Now the config layer is computed over
`[...rankInputs, ...blockedCandidates]`, and each row reports two independent facts:

- `status` (`kept` / `included` / `excluded` / `filtered` / `below-tier` / `not-pinned` /
  `unavailable`) - a **configuration** conclusion.
- `blocked: { reason, until?, untilSource? }` - this turn's **temporary** state. A row can be
  `kept` *and* `blocked`; that is the queue's whole point.

Three rules follow, all pinned by `tests/routes/route-queue-blocked-pin.test.ts`:

1. **A configuration conclusion is never restated as a temporary one.** A model dropped by a pool
   strategy or manually excluded keeps its own status and carries **no** `blocked`, even when its
   quota is also gone - otherwise the page tells the user to wait for a window that will not bring
   the model back.
2. **Blocked candidates never enter `rankInputs`.** Display and dispatch are two different name
   sets; folding them once dispatches a model whose window is empty.
3. **`counts.candidates` counts dispatchable models**, `new Set(rankInputs…)`, never "rows without
   `blocked`" - strategy-filtered and excluded rows are equally `blocked`-free.

**The queue's routing decision is the user's pin, and nothing else.** There is no priority field,
no soft ordering, no score that the queue writes. `sortByRating` on `/routes` is a **display** sort:
dispatchable rows first, then blocked ones, each segment by star count, stable within a segment. The
star itself absorbs the transient state (`recommendModelStars`: non-money `blocked` −2,
`quotaBand: 'tight'` −1, both counting once) so the two signals agree, but the segment boundary is
hard rather than numeric - a strong model can still out-score a fast one, and the queue must say
what happens *if you click now*. Since 2026-11-16 the star is also a monotone image of the routing
score itself (see §Star ratings on the pool), so within a segment the star order and the dispatch
order point the same way; the pin remains the only thing that *changes* routing. A blocked model stays pinnable: `switchModel` accepts it (ruling
2026-11-16, manual pin is the highest response), and the pinned turn then refuses **in place** with
`pinTransient` (429 + `Retry-After`, cause `quota`) rather than silently switching models - which is
the exact behaviour the queue exists to prevent.

`shared/routeQuotaView.ts` holds the projection as pure functions (no electron, no store):
`summarizeQuotaRows` folds per-account row groups into a summary where **`band` is the best account**
(can we dispatch at all?) while **`rows` are the tightest per `(window, unit, source, limit)`**
(which allowance is about to expire?) - averaging either one lies in the opposite direction from
the other. `ROUTE_QUOTA_TIGHT_RATIO = 0.8` is a display threshold only; a model with no enforceable
number at all is `undocumented`, never `ample`, and money (`isMoneyBlock`) never enters a ratio, a
band, or a star. `soonestExpiryAt` ignores full windows (that is "gone", not "about to expire"),
`describeDelay` rounds up so "1 minute" never means zero, and the renderer recomputes countdown
labels from absolute instants on a 15 s local clock - `routes:menu` is a full-pool scan (p50 4.7 s)
and must never be polled as a timer.

Tests: `tests/routes/route-quota-view.test.ts` (the projection contract, including bidirectional
enum parity with `QuotaBlockReason`), `tests/proxy/declared-quota-gate.test.ts` (enforcement:
per-provider-type, all four windows, duplicates folding down, ledger bucket families, persistence),
`tests/proxy/quota-pacing-declared.test.ts` (declared facts actually change `smart` / `pace`
selection, and no-evidence accounts fall back), `tests/shared/quota-pacing.test.ts` (the pure
ordering rules including declared windows with and without a derivable reset),
`tests/routes/route-queue-blocked-pin.test.ts` (the three rules above end to end through preview,
select and pin), `tests/routes/recommend-model-stars.test.ts` (the star absorption, money exempt).

### Aggregate Per-Model Cost Classification

Quota answers "how much may I send"; cost answers "does this model cost extra". Separate sidecars,
because the sources differ in kind:

- `src/shared/aggregateQuota.ts` - **vendor-official** caps, every number with `docUrl` + `asOf`.
- `src/shared/aggregatePricing.ts` - **third-party** prices (`models.dev`, USD / 1M tokens) **and**
  the vendor-official free list. Generated by `scripts/build-aggregate-pricing.mjs` from
  `docs/data/models-dev-cost.json`; refresh the snapshot with `--payload <api.json>`, then re-run.
- `src/shared/aggregateCapabilities.ts` - **third-party capabilities** (`tools` / `reasoning` /
  input modalities / context window), generated by `scripts/build-aggregate-capabilities.mjs` from
  `docs/data/models-dev-capabilities.json`. Same exact-`baseUrl` alignment and the same
  skip-on-ambiguity rule as the pricing sidecar; only `tool_call: true` / `reasoning: true` count as
  evidence, because a community `false` usually means "unfilled" and treating it as "no" would
  silently over-filter. It is the lowest capability layer, so it never overrides anything above it.
  Never hand-edit any of these sidecars.

`src/shared/aggregateCost.ts` is the single classifier (`aggregateCostOf`); consumers read
`AggregateModelInfo.cost` rather than inspecting prices. Four classes, in evidence order:

| class | evidence | meaning |
|-------|----------|---------|
| `free` | `official` > `catalogue` > `third-party` | no extra cash outlay |
| `included` | `plan` | allowance already inside a subscription |
| `priced` | `third-party` | metered by token |
| `unknown` | `none` | nothing known - neither free nor paid |

Four rules are load-bearing, each pinned by `tests/aggregate/aggregate-cost.test.ts`:

1. **A zero price is not "free".** Subscription endpoints (`AGGREGATE_PLAN_ENTRIES`: `kimi_code`,
   `zai`, `glm-cn`, `qwencloud`, `qwencloud_coding`, `bailian_token_plan`, `xiaomi-tokenplan`,
   `sensenova`, `stepfun_step_plan`, `volcengine-ark`, `volcengine_ark_agent_plan`) show a zero
   *marginal* price on models.dev because the allowance was bought up front; calling that "free"
   says a user can run without paying when the plan allowance simply ends. The list is hand-written
   with a per-entry reason - **do not** regex on "plan" in the id: `sensenova`'s host is
   `token.sensenova.cn` (no "plan" substring), while `zai_api` is the same vendor's *metered*
   endpoint (`api.z.ai/api/paas/v4`) and keeps its real prices.
2. **Alignment is by exact `baseUrl` only** (host + path, trailing slash ignored). Brand names and
   bare hosts collide: `zai` (coding-plan, zero) and `zai_api` (pay-as-you-go, metered) serve the
   same ids at contradictory prices. A `baseUrl` matching more than one models.dev provider is
   skipped, never guessed.
3. **USD is never folded into a multiplier.** A multiplier is *relative*; a price is absolute.
   Converting needs a base this repo does not have, so `costBucketOfAggregateClass` answers only
   "does it cost extra": `free`/`included` -> `free`, `priced` -> `above-base`, `unknown` ->
   `unknown` (neutral). No ordering, no price comparison.
4. **Unknown is a real answer.** An unmarked, unpriced model stays `unknown`, never folded into the
   free bucket. `aggregateCostCounts` keeps four separate counts so the panel shows "N free / N in
   plan / N metered / N unlabelled" instead of a misleading free/paid split.

`auto` routing reads this through `costBucketFor` in `autoRouter.ts`, replacing the old
`freeModelsHint`-only branch that sent all 91 priced rows and every subscription endpoint to
`unknown` (which left `cheap` preference unable to avoid paid models). The panel renders one badge
per row plus a cost filter, and the free badge carries its evidence in the label ("Free
(vendor-declared)" / "Free (catalogue)" / "Free (third-party price)") because only the first is a
vendor claim.

`AGGREGATE_OFFICIAL_FREE` reuses the `freeModelIds` the quota receipts were already collecting but
the quota generator discarded; it keeps only ids the catalogue ships, since claiming a free model we
cannot route to advertises something that never answers.

### Prompt Cache and Compression Economics (2026-11-14)

- **Capabilities** live in `AggregateEntry.promptCache` (`src/shared/promptCache.ts`): `mode`,
  `readDiscount`, `writeMultiplier`, `maxBreakpoints`, `ttlMinutes`. `unknown` means "do nothing",
  never "assume cache-friendly".
- **Break-even** is `1 - c/(1+w)` (`cacheEconomicsOf` / `acceptCompression`); the declared `0.1`
  floor applies only when no economics are known. Anthropic's 1h tier has `w = 1`; the 5m tier 0.25.
- **Two-round attribution** is recorded per provider per day: `byProvider[*].compression.{applied,
  refused}` holds upstream prompt, cache-reporting requests/tokens, cache reads and the ESTIMATED
  `savedTokens`. `summarizeCompressionCache` returns the realized saving, both cache shares and
  `clearsBreakEven`; `GET /v1/management/compression/economics?days=7` renders it. Absent fields are
  `null`, never 0.
- **Affinity is capped by the documented TTL** (`effectiveAffinityMinutes`): `cacheAffinityMinutes`
  (240) may not outlive the cache - Anthropic 5m tier → 5m, 1h tier → 60m; an undocumented TTL keeps
  the configured value. Rationale: a pin past the cache only blocks a better candidate. The affinity table is
  persisted (`cacheAffinity` in `data.json`, selection coordinates and expiry only) so a restart
  does not throw every live conversation back into re-routing.
- **Cache-first skips live-zone compression for documented, cheap caches**
  (`CompressionConfig.cacheFirst`, default **on** as shipped in `DEFAULT_COMPRESSION_CONFIG`). The
  rule: when a provider documents a prefix cache (`promptCache` known) and the saving from compressing
  beats `1 - c/(1+w)`, compressing is a net loss - every rewritten byte invalidates a cache that was
  already going to be cheap. A per-provider `providerOverrides[providerId]` wins over the global
  switch, and only `cacheFirst` truthiness enables the skip (an absent key takes the shipped default
  rather than silently flipping the policy). Volc/AFP is the case that made this visible: its plan
  lane documents no cache discount, so `cacheFirst` never touches it and its compressed saving is
  real; on a lane that *does* discount, the skip is what keeps the cached prefix intact.
- **Held, deliberately**: the fourth Anthropic breakpoint (a mid-history marker moves every turn and
  rewrites a large prefix each time) and adaptive 5m/1h TTL (the 1h tier doubles the write price and
  the next turn's gap is unknown). Both wait for `/economics` to show a warm cache and a saving
  above break-even; see `docs/plan/PLAN-prompt-cache.md` P3 (2026-11-14 ruling).
- **Compaction is followed by a prefix warm-up** (`src/main/proxy/cacheWarm.ts`,
  `promptCaching.warmAfterCompaction`, default on, 2026-11-20). Measured on
  `opencode_go/deepseek-v4.1-flash`, one session, consecutive turns: 99.9 % hit, then a turn whose
  prompt grew to 185 789 tokens with **zero cache read** (the client shipped the whole history to
  produce a summary), then the next turn at 28 910 tokens and 15.5 %, climbing 65.3 % → 91.3 % over
  the following turns. The compaction request itself can never hit - its prefix differs from the
  previous turn - but the *new* prefix was being re-read every turn afterwards, and that part is
  removable. The trigger is one structural fact: **this turn's prompt is less than half of the
  previous turn's, and the previous turn was at least 8 000 tokens**. On a hit the gateway re-sends
  the *same* request body (byte-identical prefix, `tools`/`tool_choice` retained as part of the
  prompt prefix) with `max_tokens: 1` and `stream: false`, through `probe: true` so the
  extra call never touches the dispatch ledger, AIMD, Bandit or cooldowns. Guard rails, all
  measured rather than assumed: a 5-minute cooldown per request path so repeated compactions cannot
  multiply requests, a short backoff after consecutive upstream rejections (47 of 67 warm-ups on
  2026-11-20 returned 400; the error bodies were not captured, so no field-stripping guess is made),
  no warm-up when the provider's `promptCache.mode` is `unknown` (sending a request proves nothing
  about what got written), and the operator switch
  `promptCaching.warmAfterCompaction` in the cache settings card. On 2026-11-21 the rejected warm-up's
  error body was captured: `stream_options should be set along with stream = true`. The gateway
  injected `stream_options` for the real streamed request; `warmRequestOf()` turned `stream` off but
  kept the field, so the strict upstream rejected the whole call. It now deletes `stream_options`
  whenever it disables streaming. After redeploy, all 59 warm-ups in the one-hour replay window
  returned 200. Cost accounting is honest: the
  warm-up itself is a full-price prompt read of the new prefix (~30 k tokens in the reference
  session) and buys back roughly the same amount on each of the next few turns; on a session that
  compacts and then ends immediately it is a net loss. The two *client* compaction turns themselves
  (`compactionTurnOf()` recognizes `CONTEXT CHECKPOINT COMPACTION` / `handoff summary` and the
  summary-rebuild request from the user messages) can never reuse the previous prefix, so they are
  excluded from the warm-up trigger only. Their misses are *still* classified and recorded - the
  spend is real and must not be hidden by skipping the ledger. The gateway never writes those
  strings into the conversation.
- **Session keys are split by task, not just by client session id** (2026-11-21). One
  `prompt_cache_key` in the live 06:15 replay carried `CLAUDE.md` config injections, `Read tool`
  results, the real task, and `# Environment update` messages; the cache-miss ledger treated them
  as consecutive turns of one conversation and read each prompt as the previous prompt, which
  amplified the miss figures. With a client session, `autoRouter.conversationKeyFor()` now returns
  `session:<hash>-<task>`, where `taskAnchorOf()` hashes the first 512 chars of the first user
  message. Client-injected broadcasts (`CLAUDE.md` config, environment updates,
  `<system-reminder>`, "new message while you were working", on-disk-change notices) are skipped
  to find the real user message. Compaction/summary rewrites do not mint a new task: the last
  effective anchor for that session is kept in a bounded, in-memory map, preserving stickiness
  through summary rewrites. Requests without a usable user message fall back to the plain session
  key, and requests without a client session keep `conversationKey(request)` unchanged. The same
  key drives route stickiness, session pins, cache-miss classification, and named-lane account
  affinity. Tests: `tests/proxy/autoRouting.test.ts` (broadcast skipping, summary rewrites,
  different tasks), `tests/proxy/completions-session-stickiness.test.ts` (task split plus
  continuation/compaction stability), and the unchanged compaction-stickiness case in
  `tests/routes/routes-pool-and-sticky.test.ts`.
  Tests: `tests/proxy/cache-warm.test.ts` (the
  real turn numbers, the growth/small-drop negatives, capability and cooldown gates, the
  byte-identical-prefix guarantee, and compaction-turn recognition) plus wiring gates in
  `tests/proxy/cache-miss-wiring.test.ts` and `tests/proxy/cache-warm-wiring.test.ts`.
- **`LoadBalanceStrategy` is declared twice on purpose**: `shared/types.ts` (the renderer's copy) and
  `main/store/types.ts` (the store schema's copy), plus UI label maps and both locales. Adding a
  strategy means five edits; missing the store copy type-checks and then fails at load, missing a
  locale renders the raw id. Same pattern, same reason as `ModelMapping.disabled` being declared in
  both `types.ts` files.

### Account Channels

Thirteen login channels - `lobsterai`, `qoder`, `qodercn`, `trae`, `cline`, `loomy`,
`raccoon`, `minimax`, `zcode`, `gemini`, `workbuddy`, `buddy`, `opencode` - are not HTTP endpoints
either. Twelve prove ownership through a browser / device-code / OAuth flow; `opencode` is the
exception (`loginKind: 'api-key'`): the pack adds an anonymous slot or a pasted `sk-` key and opens
no browser, so `account.create` has no branch for it and the host must call `opencode.addAccount` /
`opencode.addAnonymous` instead. Three consequences follow, and each has a gate:

- the add-account UI branches on `channelAddFlowOf(loginKind)` (`shared/channels.ts`): `redirect`
  runs the browser flow + `login.poll`, `credential` opens a local form that posts the method names
  the catalogue declares in `credentialAdd` - so a new `api-key` channel is data, not a UI fork;
- the host must resync itself after those methods (`accountChannels/rpcSync.ts`,
  `resyncsAfterChannelRpc` + `notifyChanged()`), because the pack **does not** broadcast `changed`
  for `opencode.addAccount` / `opencode.addAnonymous` - skip it and the slot lands in the pool while
  the provider record never appears, leaving the card stuck at "not configured" behind a "success"
  toast;
- the two gates live in `tests/channels/rpc-resync.test.ts` and `tests/channels/catalogue.test.ts`
  (method-name ownership, flow mapping, locale parity, and the wiring itself).

Each one is a DSH
"channel pack" provider that owns its own login flow, account pool, daily credit claim and model
gating. The upstream implementation is **vendored as source**, not as a bundle:

- `vendor/channel-pack/src/` is the upstream tree (149 upstream TS files plus the local
  `qoder-plan-gate.ts`, `qoder-session.ts`, `queue-wait.ts` and the WorkBuddy family: `buddy.ts`,
  `buddy-auth.ts`, `buddy-oauth.ts`,
  `buddy-adapter.ts`, `buddy-balance-*.ts`, `product.ts`, `openai-gateway/tencent-fingerprint.ts`).
  `qoder-session.ts` and `queue-wait.ts` are deliberately **import-free** so their rules can be
  unit-tested by `import()`ing the source directly - vendor files carrying TS parameter properties
  (`qoder-wasm.ts`) cannot be, and need the esbuild path.
- Both buddy products resolve an account through `BuddyBalanceSelector` (`buddy-balance-rank.ts`
  supplies the 15-day expiring/permanent split). A product with `permanentLocked` and no expiring
  credits throws instead of falling back to pool order: the fallback would burn permanent credits
  and make the lock meaningless. Free models skip the balance query entirely, since they cost 0.
- `src/main/channelPack/compat/` holds the shims for the private packages the upstream imports
  (`virtual:*`, `@deepseek-ai/*`, `undici`, `image-pricing`). They are only reachable through
  esbuild aliases; `src/main/types/channelPack.d.ts` declares the virtual modules so `tsc` never
  walks into the vendor tree.
- `scripts/build-channel-pack.mjs` bundles `src/main/channelPack/worker.ts` into
  `resources/channel-pack/worker.mjs` (gitignored; the `.wasm` / `LICENSE` / `NOTICE.md` next to it
  are vendored and tracked). `npm run build` and both dev scripts run it first.
- The worker **cannot live inside the asar**: `package.json` copies `resources/channel-pack` to
  `extraResources`, and `bridge.ts` resolves it from `process.resourcesPath` when packaged
  (`resources/channel-pack` in dev).
- Two env vars are mandatory at spawn. `DSH_CHANNEL_PACK_STATE_DIR=<dataDir>` (the pack appends
  its own `channel-pack/` subdirectory, so state lands next to our `credentials.json`); without it
  the pack writes its accounts into the user's real `~/.dsh`; and
  `DSH_OPENAI_GATEWAY_ENABLED=0`, otherwise the pack mounts its own fixed-port (8326) OpenAI
  gateway and the second instance dies with `EADDRINUSE`.

Flow: `bridge.ts` (main) spawns the worker and shuttles
`credential | log | changed | ready | sse | completion | done | result | error` up and
`credential-result | cancel | close | models | rpc | complete` down. Credentials never travel by
message value: the worker asks, `vault.ts` resolves from
`<dataDir>/channel-pack/credentials.json` (values encrypted through `storeManager`), and only
`{value}` / `undefined` goes back. Provider management is an in-worker HTTP route (`/api/channel-pack`)
whose result is `{ok:true,value}` / `{ok:false,error}`; the methods used here are `provider.status`,
`provider.setEnabled`, `account.list|create|update|delete`, `login.poll`, `credits.balances`,
`credits.claimAll`, `onboarding.claimAll`, `model.list` and `usage.autoCheckin` (the global one-switch daily auto-claim: no
argument reads its state, a boolean writes it. Completion is recorded **per channel** for the current
UTC+8 day; channels that failed or declared `retryLater` (Qoder before its 10:00 refresh) stay pending
and are retried every 30 minutes — `DSH_CHANNEL_PACK_AUTO_CHECKIN_RETRY_MS` — while finished channels
are not requested again; crossing midnight makes the next retry start a new day. The first round is
still scheduled 30s after the pack starts, and the switch defaults to off).

`onboarding.claimAll` is the second claim button on the channel card (「领取任务积分」) and is a
**different capability** from `credits.claimAll`: a daily check-in is one fixed action per day, a growth
task is one-shot and only claimable once the upstream marks it `completed`. Which channels expose it is
`ChannelDefinition.growthTasks` — required, not optional, for the same reason `dailyCheckin` is: an
optional flag lets a new channel simply not state it, and the UI renders a button that can only fail.
The pack supports exactly one channel there today (`buddy`), and the case rejects the rest with a
readable message rather than the generic `unsupported provider`. Rewards come back in **two separate
domains** (`reward_credit` 积分 and `reward_energy` 能量, measured 2026-11-08): they are summed within a
domain and never across one, which is why the response carries `gained: {credit, energy}` instead of a
single number.

The model catalogue comes from `model.list`, **not** from `bridge.models()` — with exactly one
exception: `model.list` carries no context window, so `manager.models()` pulls the OpenAI-shaped
`/v1/models` view **once per cache refresh** (shared by all fifteen channels) and merges only
`context_window` into the catalogue (`modelCatalog.ts::attachContextWindows`). The view cannot say a
model's multiplier or its `disabled` / `dead` state, which is why `model.list` stays authoritative.
`model.list` returns `{models: [{id, name, disabled, dead, isFree?}]}` and is the only place
that knows a model's **credit weight** - there is no numeric field for it, the multiplier is appended
to the display name in one of three shapes:

```
MiniMax M3 · x4.0          rate only          (loomy / lobsterai / qoder)
GLM-5-3-Flash · x0.2→x0.1  base → effective   (qoder promo / raccoon)
Qwen3.8-Flash · 免费        free               (qoder priceFactor 0 / cline / raccoon)
```

`providers/accountChannels/modelCatalog.ts` is the single parser (`splitModelLabel` +
`readModelList`); everything else reads `ChannelModelInfo`. Three rules: a missing `weight` stays
`undefined`, **never** `0` - trae / minimax report no rate at all, and treating "unknown" as free
would make a user pick a metered model expecting a free quota; an upstream `isFree: true` wins
over the label, so a model is free when `isFree` is set **or** the weight parses to 0; and a missing
`contextWindow` stays missing, **never** a guess - `autoRouting` hard-filters on `contextTokens`, so
inventing a small number silently removes whole channels from every long-context request, which is
the opposite of the "unknown is a real answer" rule the router is built on.

`capabilityHintOf` writes `free` in **both** directions, but only from evidence: `· 免费` /
`isFree: true` gives `free: true`, and an explicit positive multiplier (`· x2`, `x0.2→x0.1`) gives
`free: false` — a model the channel prices by weight cannot simultaneously be a free model, so this
is read off the channel's own quote, not "unknown folded into false". No rate label at all (trae /
minimax) writes neither value, and the attribute stays `unclassified`. Routing is unaffected either
way: `costBucketOf` keys off `weight`, so `false` behaves exactly like absent there, and the
`free === true` short-circuit in `costSignalFor` only applies when no discount window came with it
(§Time-varying discounts); what changes is annotation coverage, where `free` used to be unfillable
for every metered channel model.

The IPC surface is `channels:models` (one channel's catalogue, 30s cache),
`channels:refreshModels` (re-read online, then rewrite the provider record and the global model
mappings; failures return `reason: 'empty'` while keeping the old record), and the two model
mutations `channels:setModelDisabled` / `channels:clearDeadModels` (`model.setDisabled` /
`model.clearDead`, both returning the fresh catalogue). All three clear the **whole** catalogue cache
and run a full `syncProviders()` rather than refreshing one channel: a partial cache would make
`syncProviders` see the other channels as having no models, and an enabled record with an empty model
list becomes a wildcard route target.

`syncProviders` writes only the models that are neither `disabled` nor `dead` into
`supportedModels` / `modelMappings`. `model.list` deliberately keeps both in the catalogue - a model
the user switched off has to stay visible or it can never be switched back on, and a dead model needs
to stay visible for `model.clearDead` - but exposing them as routable would send requests to models
that are guaranteed to fail (disabled) or that the pack pruned for repeatedly failing (dead; the only
self-heal is a 30-day TTL, so the clear button is the sole manual recovery). Account credentials are
renewed through `channels:rpc('account.refresh', {accountId})` and the pool order through
`channels:rpc('account.reorder', {provider, orderedIds})` - the load balancer hands requests out in
pool order, so reordering is how a user picks the preferred account.

**Auto-refresh reads the credential, never the pool's `refreshable` boolean (2026-11-16).** The
30-minute sweep (`index.ts`'s `refreshTargets` + `refreshAllCredentials`) exists precisely to correct
mis-marked accounts, so any provider whose `refreshAll` started with `if (!entry.refreshable) continue`
turned that boolean into a **one-way door**: one transient server rejection (or a concurrent refresh
that burned the `refresh_token` and got misjudged as terminal) writes `false`, and from then on the
timer skips the account forever - the refresh loop never even reads the credential again, so nothing
can self-heal and only a manual re-login recovers it. `codearts` (`service.ts::refreshAll`) is the
reference shape, and by 2026-11-16 `lobsterai`, `qoder`, `trae`, `cline`, `buddy`, `raccoon`,
`gemini` and `minimax` all follow it: resolve the credential first, treat "has refresh material" as
the only criterion for attempting a refresh, and **write `refreshable: false` only when the material
is genuinely absent** (and only when the pool value actually changed, since the account list is
written as a whole). A `false` that disagrees with a healthy credential is corrected by the same
round - `syncAccountExpiry` writes `refreshableOf(credential)` back after the reconcile, and where the
provider skips the network request entirely (`raccoon`'s still-valid branch) the reconcile is done
inline so the correction does not have to wait for expiry. Two further rules ride along: `enabled` is
never part of the criterion (a disabled account's refresh token rots just the same, and it used to),
and a *read* failure is not material absence - never write `false` because `credentials.resolve`
threw. The `!IKIRTT` lead-time gate is orthogonal to all of this: within an hour of expiry the sweep
really refreshes, outside it it only reconciles the pool values.

The same criterion applies outside the sweep: `channel-pack-rpc.ts`'s lobsterai balance path used to
skip `entry.refreshable === false` accounts before querying credits, which made the greyed-out
「余额查询失败」 permanent for exactly the accounts that needed the reconcile. Fenced by
`tests/channels/refresh-selfheal-all-channels.test.ts` (all six providers, both directions, plus
raccoon's still-valid branch) and `tests/channels/minimax-refresh-selfheal.test.ts`.

`manager.ts` mirrors that state into provider records. It only writes one when the channel has at
least one account, so the provider list never grows fifteen unusable rows; records are
`type: 'account'`, `apiEndpoint: channel://<id>` (a placeholder that is never requested),
`supportsModelFetch: false`, an identity `supportedModels` / `modelMappings` ledger (that ledger is
the pin - `derivePreferredProvider` returns the provider whose ledger lists the requested name - and
the global alias table is never written by the sync), and a credential-less local account so the load
balancer can route. Two rules are easy to get wrong: **zero accounts means the record is
deleted**, and **accounts but an empty model list means `enabled: false`** - an enabled provider with
no models is treated as a wildcard by `providerSupportsModel` and would swallow every model name.
Model ids are `<channel>/<model>`; the worker splits on the first `/`, so nothing plain-prefixes
them twice.

`checker.ts` answers `online` / `unknown` for these from `accountChannels/runtimeState.ts` - it must
never send HTTP to the `channel://` endpoint and never start the worker as a side effect of a status
check. The request path is one `providerForwarders` entry (`provider.type === 'account'`) that hands
the body to `bridge.complete` / `bridge.openStream`; the stream is already OpenAI-shaped, so it
returns `skipTransform: true`.

**The host retry budget is per provider class, and for account channels it is one short retry**
(`src/main/proxy/retryPolicy.ts::planForwardRetries`, the only consumer being
`forwardChatCompletion`'s loop). Account channels already own queueing, quota and account-switch
backoff inside the worker, so the old uniform `5000ms x retryCount(3)` stacked a second backoff on
top - and a host-side retry is not free there: it re-resolves the credential across the thread
boundary, re-encrypts the entire history through WASM and re-hits upstream. Dropping retries to zero
would be the opposite mistake, because the pack does *not* cover two transient classes (worker
restart, `TRANSPORT`), so the host keeps exactly one 500ms attempt. The policy only ever **lowers**
a caller-supplied budget: `forwardAutoCompletion` passes `{ maxRetries: 0 }` as an instruction
(fail the candidate, move to the next), and raising it would double the chain's wait.

**Tool calls round-trip through the pack gateway twice, and both hops can lose the name.** The
chat projection (`vendor/channel-pack/src/openai-gateway/stream.ts`) takes a tool call's `name`
**only** from the `tool-call-delta` chunk and ignores the one in `block-end`, so an adapter that
omits `name` on the delta yields an OpenAI-shaped `tool_calls` with no `function.name`. The client
echoes that history back, the gateway's inbound check
(`messages.ts` `convertToolCalls`) rejects it with `assistant.tool_calls contains an invalid
function call`, and the whole conversation dies on a request that looks fine. minimax hit exactly
this - it recorded the tool name in `content_block_start` but never put it on the delta; the fix
adds `name` there, and `tests/channels/minimax-tool-call-name.test.ts` drives the real vendor
parser plus the real gateway projection (bundled through esbuild, since vendor source cannot be
imported directly under `node --test`) so a regression is caught at the wire format, not at the
adapter's internals.

**The reverse hop loses the name the same way: an inbound anthropic stream must not open a
`tool_use` block before `function.name` arrives.** Measured 2026-11-14 (`chatcmpl-mwgfb5ax-xg72hv`):
Claude Code turned 10 on the `daily` route reached `openrouter/free` and was refused with
`tool_calls[1].function.name must be a non-empty string (got empty string)`. The name was empty in
the *replayed history*, not in that turn's output: `createAnthropicStreamTranslator` used to open
`content_block_start` on the first delta carrying an `id`, so an upstream that sends `id` first and
`name` on the next delta produced a `tool_use` snapshot with `name: ""`. The client stores that
snapshot verbatim and sends it back every turn, which makes the conversation fail until the history
is repaired. Two changes close it. The stream translator buffers `id`/`arguments` per tool index and
opens the block only once a non-blank name exists, replaying the buffered arguments as
`input_json_delta`; calls whose name never arrives cannot be represented, so they are dropped and
reported via `unresolvedToolCalls()` (a warn row, since the response headers are already gone).
On the inbound side, `utils/toolCallNames.ts` deletes assistant `tool_calls` whose name is blank
**and** the `role: tool` results that lose their pair, at the same chat-entry site as
`normalizeToolCallArguments` - deletion only, same ruling as `repairToolCallPairing`, with
`X-ModelPort-Tool-Name-Dropped` / `X-ModelPort-Tool-Result-Dropped` making the removal visible.
`chatResponseToAnthropicMessage` drops unnamed calls too and falls back to `end_turn` when every
call in a non-stream body was unnamed. Never invent a name: a blank name cannot be mapped to any
declared tool without guessing which one the model meant.

That inbound error is also why the worker pre-validates the history itself
(`src/main/channelPack/toolCallValidation.ts`, called from `worker.ts` before `toGenerateOptions`):
the pack's own message says only "invalid function call", so a client developer has no way to tell
which message, which call, or which field is wrong. The pre-check mirrors the gateway's rules
exactly - it must never reject what the gateway accepts - and reports the coordinates plus the
received type (`messages[2].tool_calls[0].function.arguments must be a string, received object`).
It throws with `status: 400` so the client sees `invalid_request_error` rather than a 500.

**Pairing is repaired, not rejected.** Shape is only half of what a strict upstream checks: it also
requires every `tool_calls` entry to have exactly one `role: tool` result and vice versa. Measured
2026-11-11 on a Codex turn routed through `codex`: the same history was refused by
`buddy/deepseek-v4-pro` and `buddy/kimi-k3.1-pro` with 502
`工具记录不完整，请新建任务 tool calls and tool results do not match` (that Chinese sentence is the
upstream's own - `grep -rn 工具记录不完整 src vendor` returns nothing), then served 200 by
`buddy/mimo-v2.6-pro`. The cost is three full attempts (each one a full prefill of the same history)
plus a mid-conversation model rotation: that session had been served by `cline/anthropic/claude-opus-4.5`
and `agnes-2.5-pro` up to 15:46, and after these rejections every following turn reports
`auto.reason: sticky` on mimo. Do not read the rotation as "fell back to a weak model" - measured on
this same session mimo drove `finishReason=tool_calls` correctly on turns 12 and 13 (including one
response with four parallel `exec_command` calls), so the two later `finish_reason=stop` turns are not
attributable to model quality; what they had in common was that no permission-request tool was listed
for the turn at all, which is a client-side approval-profile gap, not a routing one. So
`repairToolCallPairing` runs at the same worker site and **only deletes**: a call nobody answered, a
duplicate declaration of the same `call_id`, a result with no call, and the second result for one call.
It never invents a tool result, because the gateway authors no prompt text (裁定 2026-11-03) - a
synthetic "（无结果）" would be a third `GATEWAY-TEXT` site for what deletion already fixes. Deleting the
call keeps the assistant's text when it has any, and drops the message when it does not, since
`content: null` with no calls reads to the upstream as an empty reply. Rejecting locally instead was the
other option and is wrong here: 400 is terminal under the failover policy, so it would turn "slow but
working" into a hard failure. Two boundaries: this site sees only the OpenAI messages the host hands
the worker, so if the counts stay 0 while the upstream still answers that 502, the defect is being
introduced further down inside the pack's own harness conversion - do not "fix" it here; and the repair
is logged as a warn carrying `kind messages[i].tool_calls[j] (call_id)`, coordinates only, because the
body-logging route is structurally blind to the tail (see `countToolCallShapes`).

**Qoder's numeric business codes are classified by code/payload, never by HTTP status**, and each
one has exactly one home: `model-queue.ts` for `10605` (queue) and `110` (daily billing quota:
`QUOTA_EXCEEDED`, switch account and mark the model until 00:00 UTC+8), `qoder-plan-gate.ts` for
`112`. The `10605` wait is **sliced, not truncated**: `rawQueueDelayMs()` returns the server's
declared delay uncapped and `queue-wait.ts`'s `planQueueWait()` sleeps that whole delay in slices of
≤ 10s (`DSH_QODER_QUEUE_SLICE_MS`), honoring at most 30s of it (`DSH_QODER_QUEUE_MAX_WAIT_MS`)
before re-sending **once**. The old code clamped the *wait* to 10s and re-sent, so a server-said-30s
queue cost three full encrypted requests plus three full prefills. `queueDelayMs()` keeps the old
clamped semantics but is now only for callers that want a single `Retry-After` hint; the adapter must
use the uncapped one. `112` is a **plan/tier gate**, not quota: the
upstream answers (HTTP 200, inside the SSE envelope) with
`{"code":112,"message":"{\"isHighestTier\":false,\"pricingUrl\":\"https://qoder.com.cn/pricing?client=qoder\"}"}`
while a free model on the same account still works (measured 2026-10-29: `qodercn/dfmodel` gated,
`qodercn/qfmodel` fine), so only an upgrade changes the answer. It is recognised in all three
channels - the envelope-unwrapped frame, the bare frame, and a non-SSE JSON body - and becomes a
readable `PERMISSION_DENIED` (non-retryable) error carrying the pricing URL, never a credential
refresh. Leaving it as `SERVER` produced the reported symptom: raw JSON plus `(112/model_error)` in
the client, and five pointless retries. `compat/dshLlm.ts` also keeps the upstream status in
`failure.status` (the contract `openai-gateway/stream.ts` and `opencode-adapter.ts` already read),
so a 4xx survives to the client instead of degrading to 502. **The SSE frame has to carry it too**:
a pre-first-chunk failure only reaches the host as one error frame, and a frame without
`error.status` is judged by wording alone - `forwardAccountChannel` then records 502, the failover
loop books it as an account fault, and three cline `:batch` variants (upstream 404 `model not
supported`, every time) spend a `maxAttempts: 3` route whole and end the chain at attempt 7 of 1152
(2026-11-12 `chatcmpl-mwcbjari-izjtek`, client sees `503 no_available_model`). Both halves are
fenced: `tests/channels/openai-gateway-error-frame-status.test.ts` puts the number in the frame,
`tests/routes/account-channel-stream-error-status.test.ts` proves the loop reads it.

**Qoder's `session_id` is a conversation identity, not a per-request nonce**
(`qoder-session.ts::deriveQoderSessionId`, consumed by `buildQoderInferPayload` via
`QoderInferAsk.sessionId`). The adapter re-sends the **whole** history every turn, so a random
session id (`crypto.randomUUID()`, the old behaviour) makes turn N pay for a cold prefill of turns
1..N-1 on every single round - that is the measured-feel "much slower than the IDE", because the IDE
talks inside one server-side session. Derivation dims are `model / account / system / first user
text` (same set `gemini.ts::deriveGeminiSessionId` uses; the hash itself is not the vendor's), and
the value stays UUID-shaped so the wire does not change form. Three rules follow: **the first** user
message, never the last (the last one changes every turn and would recreate the bug); `generation 0`
must hash identically to "no generation" (otherwise shipping this rotates every live conversation
and throws away the cache it was meant to build); and the account is part of the seed, so a
queue/quota account switch rotates the session with it. Rotation is bounded and observed: a 409
`duplicate_request` bumps `sessionGeneration` (a same-content resend under a reused session would
otherwise hit the same dedupe), and `looksLikeSessionConflict` bumps it once more - but only on
wording that is actually about the session or the context length, never on `10605` / `110` / `112`,
each of which already has a correct handler. `DSH_QODER_SESSION_REUSE=0` restores random ids;
`onSessionConflictFallback` logging is the only signal that reuse is being rejected upstream.

**A test of the envelope path must peel the envelope first.** Production is
`consumeOpenAiSse(unwrapQoderEnvelopeStream(response, 'qoder'))` (`qoder-adapter.ts`), and the two
halves are not interchangeable: handing the raw envelope to `consumeOpenAiSse` shows it a frame with
no `choices` and none of the inner `code`, so it drops the frame silently and the stream ends
normally. A test written that way asserts on a `undefined` error and reads as a product regression -
`tests/channels/qoder-plan-gate.test.ts` hit exactly this (it even destructured
`unwrapQoderEnvelopeStream` and never called it), while every bare-frame and non-SSE case passed.
Any new case for this pipeline should drive the pair in production order rather than testing the
consumer in isolation.

**Reasoning is replayed into the inbound history, because the client does not send it back.**
DeepSeek-family upstreams reject an assistant turn that carries `tool_calls` without the
`reasoning_content` it produced (see the reasoning note in `openai-gateway/messages.ts`). Measured
2026-10-30 on one 274-turn capture: `trae/deepseek-v4.1-flash` was missing `reasoning_content` on
**253 of 274** tool-call turns (92%) while `loomy/GLM-5.3-Flash` missed only 4 of 41 (its upstream
does not require the pairing) - which is exactly why only the DeepSeek-family channels failed, with
the upstream's own generic `assistant.tool_calls contains an invalid function call`.
`channelPack/reasoningReplay.ts` fixes it on the proxy side: it observes **what we emit downstream**
(not what the upstream produces, because upstreams express reasoning either as a field or as an
inline `<think>` tag that `sse.ts` un-shifts, and the downstream is where those two forms have
already merged), caches it **by `tool_call.id`** - the only stable anchor both sides share, since the
client may rewrite content - and injects it on the next request when the client left it out.
Four rules: a turn the client already sent reasoning for is **never touched**; a turn with genuinely
no reasoning is never filled (no fabrication) and is not cached; the cache is **bounded**
(`REPLAY_MAX_IDS`, 4096 ids, oldest-first) because it is cross-request state and an unbounded one
would be a de-facto session table; and `DSH_REASONING_REPLAY=0` restores plain pass-through, which is
the first thing to try if an upstream ever starts validating that the replayed reasoning matches its
own record. Acceptance criterion, pinned by `tests/channels/reasoning-replay.test.ts`: after replay,
`countToolCallShapes().missingReasoning` is 0 with the `assistantWithCalls` denominator unchanged.

**The aggregate lane needed the same replay, and had never been wired to it.** The mechanism above
lives in the channel-pack worker, so it only covered `type: 'account'` channels; a client naming an
aggregate model directly (Qoder against the aggregate `deepseek` route, `api.deepseek.com`) goes
through `forwarder.ts`'s generic `openai-chat` branch instead. Three requests on 2026-11-07
(`chatcmpl-mw71last-4u3cl8`, `-mw71lf3u-rh0wto`, `-mw71linp-5lqnnm`) died with 400 `The
reasoning_content in the thinking mode must be passed back to the API.` `proxy/reasoningEcho.ts`
closes it without a second cache: it observes the upstream SSE where the chat route already collects
its tail (`routes/chat.ts`), splits frames **by line through a `StringDecoder`** (a chunk boundary can
land inside a multi-byte Chinese character, and a replacement character replayed upstream is worse
than no replay), and injects before the body is assembled (`forwarder.ts`). Scope is the **endpoint**
(`api.deepseek.com`), not a model list: the requirement is the upstream's, and `type: 'account'`
stays with the worker so nothing is observed twice. `ReasoningReplay` keeps one accumulator per
response and shares only the id→reasoning map (`ReasoningReplayCache`), because a single object used
as both cache and accumulator mixes two concurrent streams' deltas. `isMissingReasoningHistoryError`
also recognises DeepSeek's wording (`must be passed back`) so an `auto` route still switches past the
800 when the cache misses (e.g. right after a restart); a direct model name gets the honest 400.
Tests: `tests/proxy/reasoning-echo.test.ts`.

**The shadow counter exists because request-body logging structurally cannot answer this.**
`countToolCallShapes()` (same file as the validator, and **pure observation** - it never affects
validation) logs one line per request that has tool-call turns. Body logging was tried first and
failed for a concrete reason: a real request body measured **1.8 MB** while
`requestLogConfig.maxBodyChars` truncates **from the head** (8000 default, 40 000 at most), and
`tool_calls` necessarily live in the tail of `messages` - so the evidence was always cut off, and
raising the cap to fit would cost hundreds of MB per day. Logging counts instead of content answers
"how many turns are missing reasoning" with no user text on disk.

### Auto Routing (the virtual `auto` model)

`auto` is a reserved display name routed by `src/main/proxy/autoRouter.ts` (data collection, sticky
state, cooling) and `src/main/proxy/autoRouting.ts` (all pure decision logic, unit-tested directly).
Its candidate pool is exactly `getEffectiveModels(provider)`, i.e. the models the user kept served -
auto never widens that.

**Priority marks drive a per-route hard quota, with no model names in code.** A user flips a
dedicated **Priority** switch in the model list on the model-management page; it writes the separate
`keyModels[providerId] = displayName[]` table, never `userModelMarks`. Capability annotations answer
"what can this model do"; priority answers "how much dispatch should it get" — mixing the two would
make a model sync able to change token economics and force the annotation dialog to explain a
non-capability field. `autoRouter.select()` turns the marked models present in the current candidate
pool into equal shares of the 80% outside the 20% unmarked reserve (`DEFAULT_UNLISTED_SHARE`);
`rankCandidates` renormalizes those shares over the models that survived cooldown/capability filters,
so a marked model going cold gives
its slice to the other marked models while unmarked models keep exactly the 20% reserve. Sorting is
by dispatch deficit over a 30-minute route-scoped `dispatchLedger` window (cooldown/capability
filters still run first). `proxy/forwarder.ts` records every real upstream attempt under
`ProxyContext.routeName`, so routes do not borrow one another's history. Explicit hard pins still
win; fairness rotation and hard session stickiness stand aside while a quota is active. A route can
override the marks with `modelWeights` + `unlistedShare` via `routes:update`, but the UI deliberately
only exposes the boolean switch - one switch applies to every route, so changing token economics never
requires editing gateway code or each route separately.

**Preset routes are seeded once, the same way `auto` was migrated.** Since R2 (`/v1/models`
advertises enabled route names only), both a client that can only send one fixed model name and a
user picking a chat tier need a route of their own, so `store/modelRoutes.ts::PRESET_ROUTE_SEEDS`
lists them (today: `codex` for the Responses client, plus the three `/v1/chat` tiers `daily` /
`stable` / `performance`) and `store.ts::seedPresetRoutes` creates the missing ones at the end of
`initialize()`. Two rules keep that honest. First, the gate is the on-disk
`config.seededPresetRoutes` marker - never "is the table empty", which would resurrect a route the
user deleted; creation goes through `createRoute`, so the seed obeys the same charset / duplicate /
`conflicts_model` checks as the UI, and a name already held by a served model is skipped *and still
recorded as handled* so it is not retried on every start. Second, only a tier seed may carry a pool
filter, because the tier *is* its filter: `daily` = `free-only` (prefer `cheap`), `stable` =
`channel-only` (prefer `balanced`, i.e. account-channel quota rather than aggregate spend),
`performance` = `strong-tier` (prefer `strong`). The protocol seed intentionally carries none: the
capability predicates are strict (`tools-capable` drops every un-annotated candidate) and an
out-of-the-box filter there would advertise a name that can only answer 503. An empty tier pool is
not hidden either - the route is still advertised and answers `503 no_available_model` with
`details.missing = ['pool_strategy']`, which is the same state the route card warns about. Tool
capability needs no seed-level gate anyway: it is enforced per request (channel
`capabilities.tools === false`, `maxTools`). `auto` itself is left untouched by the seed, so existing
configs keep their behavior.

The same startup pass also runs the Anthropic discovery (`shared/anthropicDiscovery.ts` via
`store/anthropicRoutes.ts`). It has to: a route that only appears when someone clicks a button in
settings means every install that never clicked has zero Claude routes, and after R2 a bare model
name is no longer advertised for Claude's own name filter to see. Names are the leaf segment of real
`claude*` / `anthropic*` models, one route per model, `pinModels` set so the name cannot drift, and
the same recorded-name list is passed as `skipNames` so a route the user deleted is not re-created.
A catalogue entry without an active account yields no route and is deliberately *not* recorded, so
activating the account later lets the next start add it. The summary log
(`Anthropic discoverable routes seeded: N`) carries the skip reasons - the only way to explain a
client-side empty list (no active account / name not routable / name already taken).

**Capability is tri-state and unknown is a real answer.** `ModelCapability` (vision/tools/reasoning)
is `yes | no | unknown`; `contextTokens` is `undefined` when unknown and never defaulted to a number.
`resolveCapabilityDetail()` in `proxy/autoRouting.ts` merges six ordered layers, per field: manual
mark (`userModelMarks`) > provider record (`Provider.modelCapabilities`) > aggregate-official >
the static table in `src/main/proxy/modelCapabilities.ts` > the provider-level default there >
**third-party** (`shared/aggregateCapabilities.ts`, models.dev). `ModelCapability.sources` records
which layer won each field and `tierEvidenced` distinguishes a mark from a name heuristic, because
the route editor must be able to show "vision = yes (provider default)" instead of an assumption
dressed up as evidence. The static table is keyed by provider record id and *also* retried against
the part after the last `/`, because aggregate display names are `<entryId>/<modelId>` and the old
table silently missed every one of them.

**Manual marks are a separate store key, not an override.** `userModelMarks`
(`providerId -> displayName -> ModelCapabilityHint`) is written only by
`store.setUserModelMark` / `providers:setModelMark`. It is deliberately not part of
`userModelOverrides`, because every model sync rewrites that structure; a user's correction must
survive a sync. `store/modelMarks.ts::normalizeModelMark` keeps only explicitly set valid fields -
`unknown` is not a storable value (delete the entry to return to automatic), and an entry with no
valid field is removed rather than stored as an empty shell.

Filtering rules (`hardFilterFailure`, shared with `rankCandidates` and the route preview): an image
request only reaches a model whose vision is `yes` (an image dropped upstream is a wrong answer);
`tools: no` is excluded but unknown is allowed with a small penalty; a **published** `contextTokens`
smaller than the request's estimate filters here, and an unknown one is never filtered - "no
published ceiling" is not evidence of overflow, so the request goes out and, when that channel really
cannot fit it, its context-class 400 switches to the next candidate
(`failover.ts::isContextOverflowError`). `UNANNOTATED_CONTEXT_FLOOR` (64000) is therefore *not* an
admission threshold any more; it survives only as a scoring one - an un-annotated window costs 0.05
once the estimate passes half of it, because unknown should yield to evidenced. A request that names a
reasoning tier (`reasoning_effort` / `reasoningEffort`, anything but `none` - `none` means "explicitly
do not think" and must not filter non-reasoning models out) carries `profile.needsReasoning`: candidates
annotated `reasoning: 'no'` are dropped for that request, unannotated ones stay eligible with a 0.05
penalty, and `details.missing` may say `reasoning` only when **every** candidate is explicitly `no`.

**Contract filtering.** `contractNeeds()` derives what the response shape depends on - `n > 1` and
`response_format: json_object | json_schema`. Only builtin providers fail those (see
`parameterPolicy.ts`). If no candidate can satisfy the contract: `n > 1` is a 400
`unsupported_parameter`, while `response_format` still routes and sets
`X-ModelPort-Auto-Degraded: response_format` - returning free text beats refusing the request, but it
must never be silent.

**Cost and preference.** `costSignalFor` reads the multiplier **in force at `now`**
(`discountWindow.ts::effectiveCostOf`, §Time-varying discounts) and scores it on the `2^-w` curve;
`costBucketOf()` still labels the bucket for the UI. Unknown is neutral, never "cheap". `prefer` is
`balanced | fast | strong | cheap`, stored in `autoRouting.prefer`, overridable per request with
`X-Auto-Prefer`. It changes both the target tier and the weight the cost factor carries: balanced
0.2, fast 0.2, strong 0.1, cheap 0.6 (cost enters as `weight * (costScore - 0.5)`, so an unknown
cost contributes exactly zero). Builtin and custom providers have no cost data at all.

### Time-varying discounts (2026-11-16)

Several channels sell the same model at two prices depending on the clock, and until 2026-11-16 the
host could not see it. Every vendor adapter already parsed the schedule and then collapsed it into
one string in the display name (`Qwen3.8-Max · x0.5→x0.2`), emitted **only while the window was
open** — so a catalogue read at noon recorded `x0.5` and nothing remembered that `x0.2` exists at
night. Two defects followed: the fetched price was cached for the whole catalogue TTL, so a request
crossing a boundary was priced with the previous side; and a model that is `0` at night and `0.29`
by day was read as 24-hour free, which made `cheap` dispatch to a metered model all day.

The window is now a first-class catalogue fact and the effective price is computed **at evaluation
time from the local clock**, so there is no schedule table to keep in sync:

- **One ruler.** `shared/discountWindow.ts` owns it all: `DiscountWindow` (`daily` slots in an IANA
  `timezone`, plus an optional `validFrom`/`validUntil` span), `isDiscountWindowActive`,
  `effectiveWeightOf`, `effectiveCostOf`, `nextDiscountBoundary`, `discountWindowLabel`, and the
  cost curve. The channels page, the model list, the route preview and `autoRouter` all call it, so
  no two surfaces can disagree at the same instant.
- **The vendor carries the schedule.** `RpcDiscountWindow` / `RpcModelDiscount` in
  `vendor/channel-pack/src/types.ts`; buddy (`parsePromotionWindows` over `modelPromotions[].schedule`,
  `factor: 0` = genuinely free but windowed), qoder (`qoderDiscountOf`, 22:00–08:00
  `Asia/Singapore` — was hardcoded `+8`), trae (`traeDiscountOf`, `originalCreditsRate` +
  `discountEndsAtSec`). Raccoon reports effective vs base multiplier but **no schedule**, so it
  emits no `discount` at all; `readModelList` keeps its `x0.5→x0.2` reading as
  `weight`/`baseWeight`, which is correct when there is no window to switch on. A promo span with no
  end emits no time field, so the host never extends one.
- **Normalisation is defensive.** `modelCatalog.ts::readDiscount` narrows every field and drops what
  it cannot read — an unparseable slot is dropped, not widened to "all day". `readSchedule` in the
  pack returns `undefined` (not `{}`) when nothing is readable, because an empty `DiscountWindow`
  reads as 24/7.
- **The static `free` flag yields to a window.** `free: true` is a fetch-time conclusion
  (`weight === 0`); with a window it stops being a fact and `effectiveCostOf` decides. Without a
  window the flag is unchanged, so windowless entries behave exactly as before.
- **Failure direction is the cheaper price.** A zone `Intl` cannot resolve, or a slot nobody can
  parse, reads as **active**. Both sides are about money the user was already quoted: showing the
  discount the vendor's own client shows is recoverable, quietly charging double is not. Same rule
  `buddy.ts::promotionActiveNow` already applied.
- **The cost factor is a curve, not five buckets.** `costScoreOfWeight` is `2^-w`, clamped to
  [0, 16]. The old `COST_SCORE` table is exactly this curve sampled at its anchors (free 1, base
  0.5, above-base 0.25; the below-base 0.75 is the curve at w≈0.42), so base-price behaviour is
  unchanged — but five buckets could not see depth: x0.02 and x0.9 both scored `below-base`, so a
  50× price difference could not change a dispatch decision. On the curve they are 0.99 and 0.54.
  `costScoreOf` prefers the curve whenever a `weight` exists and keeps `COST_SCORE.free` for
  `costBucket === 'free'` (a reported free model is free; a missing weight only means "unreported").
- **Rendering at the boundary, not on a ticker.** `useDiscountClock` re-renders at the earliest
  `nextDiscountBoundary`, capped at 30 minutes so a DST-shifted boundary is late, never wrong. It
  keys on the windows' JSON content so an array rebuilt by `.map()` does not re-arm the timer on
  every keystroke.

Tests: `tests/shared/discount-window.test.ts` (slot parsing incl. unpadded `7:50`, three zones,
cross-midnight, validity spans, fail-open direction, the curve's anchors/clamping, boundary math
incl. "never 0"), `tests/channels/model-catalog.test.ts` (a reported window survives normalisation,
no window is not read as all-day, unreadable slots dropped, the capability hint keeps
`baseWeight`/`promoWeight`/`discountWindow`), `tests/proxy/autoRouting.test.ts` (the curve separates
depths five buckets collapsed; free short-circuits; no weight falls back to the bucket table), and
`tests/routes/discount-window-cost.test.ts` (through the real `autoRouter.preview()`: open window →
`promoWeight` and `free`, closed window → base price and `below-base` while the static `free` flag
no longer applies, windowless free model unchanged).

**Stickiness is a bonus, not a pin.** The previous candidate for the same conversation scores +0.12
(same account) or +0.06 (same model, another account). A cooled-down or exhausted candidate simply
leaves the pool.

"Same conversation" is keyed on the client's own session identity **when it supplies one**
(`shared/clientSessionKey.ts`: `prompt_cache_key` -> `user` -> `metadata.user_id` -> `session_id`
header, first non-blank wins; the inbound protocols resolve it once and hand it to the chat route over
`X-ModelPort-Session-Id` / `-Source`, and a forged source label degrades to `session_id_header`). The
two inbound lanes are not symmetric and that is why the header exists at all: the Responses translation
copies `prompt_cache_key` onto the chat body verbatim (dropping it would throw away the upstream's own
cache hint - `responsesInbound.ts`), so that lane resolves the session with or without the header,
while the Anthropic lane's `metadata.user_id` is deliberately *not* put on the chat body (forwarding it
as `user` is what got a reasoning model rejected with 400 by OVH), so there the header is the only
carrier. Identifiers *coarser* than a conversation (`installation_id`, window ids) are deliberately not
accepted - they would pin two different chats in one window to one candidate, which is worse than the
problem being fixed. Only when the client gives nothing does the key fall back to the content
fingerprint (`conversationKey` = system prompt + first user message), which is the whole pre-2026-11-03
behaviour.

The fingerprint alone was wrong for agent clients, measured: Codex desktop rewrites its own history
into a hand-off summary when it reaches its client-side budget, and that summary *becomes* the new
first user message - the fingerprint changes, stickiness is lost, and the conversation is re-dispatched
mid-session. One remote `prompt_cache_key` covering 79 turns was served by four different models
(raccoon x55 / loomy x20 / lobsterai x2 / qodercn x2) before this existed. `RequestLogEntry.auto
.sessionKeySource` (`client-session` / `content-hash`) records which key answered, so "we switched
because the client rewrote the history" and "we switched because scoring reordered the pool" are two
different readable states instead of one guess. The identifier's value never reaches a log row - only
its hash and the source label.

**Stickiness is a hard priority, per route.** The conversation's last succeeded model is moved to the head of
the ranked list inside `autoRouter::select` (`promoteSticky`), which is stronger than the `+0.12` / `+0.06`
bonus computed in `rankCandidates` - the bonus alone could not hold a Codex session on one model (measured: 21
requests jumping across 7 models before it). `ModelRoute.stickyHardPin` makes this per-route and **absent means
enabled** (the read is `!== false`), so records written before the field existed keep the behaviour they were
observed to need; `basedOnRoute` inherits it from the pool source like every other selection field, and preset
seeding copies it from the `auto` route so a user's deliberate "off" is never silently re-enabled by an upgrade.
Turning it off returns to pure-bonus semantics where scoring alone decides the head, which is why the two
settings are tested as a pair (same pool, a 0.3 cost gap, opposite winners). Note the layering trap: an
assertion over `rankCandidates` cannot see a regression in the promotion, so the sticky test that used to read
"never hard-pins it" is scoped to the layer it actually covers.

Response headers on every `auto` response: `X-ModelPort-Route` (winner), `X-ModelPort-Auto-Prefer`,
`X-ModelPort-Auto-Reason` (`only` / `sticky` / `score`), `X-ModelPort-Auto-Attempts` (set after
forwarding), and `X-ModelPort-Auto-Degraded` when a contract was relaxed. An empty candidate pool
answers 503 with `details.missing` (`vision` / `tools` / `context` for a request-shape gap,
`pool_strategy` / `manual_filter` when the route's own configuration emptied the pool) instead of a
bare "no model". `context` in that list is claimed only when **every** surviving candidate published a
window and each published window is smaller than the request: a candidate that published none is not
evidence it cannot fit, so the row never asserts a capability nobody proved (`explainMissing` - it
describes the pool, it does not change the verdict). The same decision record is stored on
`RequestLogEntry.auto`.

**A candidate that answers "this channel cannot serve this request" is switched past, not fatal.**
`isFailoverEligibleStatus` keeps its pure status-code meaning (429 / 5xx / no status), and a short list
of message-keyed classes is let through it in `forwardFirstReachable` **before** that check, each
without cooldown and without an account-failure count, because the request dies before generation and
the account is healthy: tool-count overflow (`isToolOverflowError`), missing `reasoning_content` in
history (`isMissingReasoningHistoryError`), the channel worker's own `模型不存在或已停用`
(`isChannelModelUnavailableError`, `src/main/channelPack/worker.ts::complete`), a forced
`tool_choice` the target refuses (`isForcedToolChoiceUnsupported`), a context window too small for the
request (`isContextOverflowError`, `failover.ts`), a model that rejects the client's
`reasoning_effort` (`isReasoningEffortUnsupportedError` - OVH's `Meta-Llama-3_3-70B-Instruct` answers
`feature 'reasoning_effort for this model' is not currently supported`, and because that catalogue
entry carries no reasoning annotation the route-side hard filter cannot catch it in advance), a
session-affinity header the upstream demands and we never sent
(`isMissingSessionAffinityError` - OpenCode Go answers 400 `Request is missing x-opencode-session and
cannot be routed efficiently`, 2026-11-11 16:51, `attempts: 1` with nine candidates untried), an
account that has not paid (`isAccountArrearsError` - Bailian answers 400 `Arrearage`, "make sure your
account is in good standing", 2026-11-12 05:24, and because 400 was terminal the whole chain died on
that one unpaid account), and
**any plain `404`** - a renamed or
capability-divergent model is "this channel does not supply it", not an account fault, so since
2026-11-02 (new-api parity) it switches too; previously 400/404 were terminal and one such answer ended
the whole chain (`attempts: 1`) while four other candidates went untried, which the client read as
"auto is unavailable". The third class exists because the two catalogue views of the pack disagree by
design: the host's `supportedModels` comes from `model.list` -> `listAllModels()` (**no** identity
gating), while the worker's request-time pre-check reads `listModels`, which for `opencode` is
free-only when no `oc_sk_` key was pasted - an anonymous-only install therefore advertises 6 paid models
it can never serve, and `auto` ranks one of them first (big window + tools + reasoning). Measured
2026-11-01 08:06:40 / 08:11:00, `opencode/qwen3.8-max`. An opaque aggregate 400 (empty body /
`Unknown error`) joins the same switch list via `isOpaqueAggregateBadRequest`, also without
account penalty; a *described* 400 is still terminal, because 400-means-client-error is what keeps a
wrong request from being retried down a whole pool. Message-keyed matching stays deliberately narrow
(each detector requires both a context word and the overflow phrase) and is pinned by
`tests/routes/proxy-routes-catalog-404.test.ts`, which drives a real local upstream and asserts the
reproducible candidate order, the catalogue-drift 404 switch and the plain-404 switch, plus
`tests/proxy/failover.test.ts` for the detectors themselves.

**OpenCode's session-affinity headers are sent, and only those.** Switching away from the 400 keeps the
turn alive but leaves `opencode_go` permanently at the head of the candidate list, paying one wasted
round-trip per turn, because the aggregate lane never sent the header at all
(`forwarder.ts::buildHeaders` had no request in scope). `src/main/proxy/utils/opencodeAffinity.ts`
sends the four same-value headers the endpoint names (`x-opencode-session`, `x-opencode-session-id`,
`x-session-affinity`, `x-session-id`), keyed on the **client's own** conversation identity where it
declared one (`prompt_cache_key` -> `user` -> `metadata.user_id` -> `x-opencode-session` -> generic
`session_id`, the same precedence as `clientSessionKey`) and falling back to a per-account value,
because "cannot be routed efficiently" is
an affinity request - a fresh random id per call would split one conversation into N sessions and
defeat the thing the header is for. Both branches are pure hashes, so there is **no cross-request cache**
to bound or leak. Two limits, both measured rather than assumed (a five-variant probe against
`/zen/go/v1/chat/completions` with the stored key, reading only status codes): the *value's shape does
not matter* - a plain `mp-<24hex>` clears the gate exactly as well as the pack's CLI-minted
`ses_+12hex+14base62` - so we do **not** copy `x-opencode-project` / `x-opencode-client` / the minted id
/ the v2 `user-agent`, which are a claim that this machine is the OpenCode client, and the gate does not
ask for them; and `x-opencode-request` stays unsent (v1-only, v2 answers 403). After this the same call
answers 403 `An active OpenCode Go subscription is required to use OpenCode Go models.` - the header
gate is cleared and what remains is an account entitlement we cannot and do not fabricate. Pinned by
`tests/proxy/opencode-affinity.test.ts` (host matching incl. `notopencode.ai` / `opencode.ai.example.com`
false positives, the four headers carrying one value, the identity headers asserted **absent**, value
stability and precedence, and a source pin that both `buildHeaders` call sites pass `request`).
The outbound UA is still the caller's own when it sent one (`clientShape`); when the caller sent no UA
or only a generic SDK / HTTP-library name (`axios`, `node`, `undici`, `Python-urllib`, ...), requests
to `*.opencode.ai` carry `ModelPort/<host version>` instead. Real coding-agent UAs (Claude Code,
Codex, OpenCode, ...) are preserved. This satisfies the OpenCode Go docs' "identify with your own user
agent" instruction and avoids the edge rule that rejects `Python-urllib`; `x-opencode-session` sent by
an inbound client is also accepted by `clientSessionKey` (ahead of a generic `session_id`), so
OpenCode-native clients keep per-conversation affinity instead of collapsing to the account fallback.
Pinned by `tests/proxy/opencode-affinity.test.ts` and `tests/shared/client-session-key.test.ts`.

**The aggregate model-test lane sends the same headers.** The console's per-model "test" button goes
through `aggregateProviderManager.testModel` → `buildChatHeaders`, not the forwarder - and until
2026-12-02 that lane sent no affinity headers at all, so every `opencode_go` model failed its test
with the same 400 `MissingSessionID` before the key was even examined (35/35 on the live list).
`buildChatHeaders` now appends `opencodeAffinityHeaders({ baseUrl: <the expanded request URL>,
accountId })` - the account-level branch of the same derivation, since a test has no client
conversation in scope, and the expanded URL (not the catalogue's `baseUrl`) decides host matching,
so a user-overridden base stays honest. `buildProbeHeaders` / `buildChatHeaders` also apply the same
host-gated `ensureOpencodeUserAgent`, so a model test with no caller UA sends `ModelPort/<version>`
instead of axios's generic default. Pinned by `tests/aggregate/opencode-test-affinity.test.ts`
(headers present and same-value on an `opencode.ai`-hosted local stand-in via a `dns.lookup` patch,
identity headers absent, value stable across calls, and **no** affinity headers on a non-opencode
upstream). The catalogue side moved the same day: the `opencode_go` baseline was refreshed to the
live `/zen/go/v1/models` list (35 ids on the wire) and the entry declares
`modelsReader: 'openai-chat-list'`, which drops every entry whose `type` is present and not `chat`
(3 `decision` + 3 `embedding` ids) while keeping untyped entries - so model discovery cannot re-add
rows that every real request fails on. GET `/models` needs no session header (anonymous 200), so
probe/sync lanes are unaffected.

**An account the upstream says it will not serve is parked, not rotated - on every channel.**
`vendor/channel-pack/src/account-stop.ts` holds the shared judgement (`ACCOUNT_STOP_MARKERS`:
停止提供服务 / 封禁 / 违规 / account suspended / abuse detected …, and deliberately *not*
generic `forbidden` / `unauthorized`, which are ordinary 403s, *not* 安全审核 / `request illegal`
(Tencent's per-request content interception), and *not* the "go use the official client" guidance
phrases - see the 11128 ruling below) plus `parkStoppedAccount`, which writes
`enabled: false` and `serviceStopped { at, text }` in one store write. Every adapter calls it at the
point where status and body are known: buddy/workbuddy (three paths), qoder (HTTP + in-stream),
trae (first response + rotation loop), cline (region-403 read + both error paths), loomy, raccoon,
minimax, zcode, gemini, opencode, lobsterai (its own `service-stopped` class over
`LOBSTERAI_SERVICE_STOPPED_MARKERS`, checked before the status code because the credit lane reports
the same stop as HTTP 200 + an in-stream error frame). A hit is terminal: no rotation, no token
refresh + resend, no rate-limit badge (a ban shown as "限额重置" is a false statement), and
`getAvailableAccount` / the balance gate / the catalogue pre-check stop selecting the account while
`enabled === false`; the daily claim and balance passes skip it under the same condition, and
re-enabling the row (per account or per channel) drops the record - that switch is the user's
explicit "try again". `tests/channels/account-stop.test.ts` pins the judgement, the write, the
failure-isolation, and a source scan that every adapter still calls it.

**Tencent `11128` is a channel-verification rejection - `11140` is account-level - and they share the same `msg`.**
Both answer `request illegal`, so wording cannot separate them; only the business code can
(`buddy-adapter.ts::isChannelVerificationRejection`). `isContentRejection` therefore excludes 11128
first: treating it as account-level rotated the pool and wrote a 30-minute cooldown per account for a
rejection that one rewritten sentence clears. Its `displayTips` ("possibly because it was not sent
from an official client" / 「可能不是官方客户端发出的」) also used to match `ACCOUNT_STOP_MARKERS`, which
permanently disabled a healthy login on 2026-11-15 (`workbuddy-aad65f7f`, parked 11:50 CST) and left
the pool answering 「没有其它可用账号可换」. The guidance phrases are gone from the marker table, the
three buddy stop checks go through `isAccountStop` (content-level first), and 11128 gets its own
`channelVerificationError` (`INVALID_REQUEST`, no cooldown, no rotation, no parking) on both the HTTP
and the in-stream path.

**11128 has two independent triggers: request *shape* and request *content*.** The wording of the
error must not assert either one exclusively. (2026-12-01 复核，本段此前把 11128 一概写成
「内容级」，是错的：上游按**请求形态**拒收时同样回这个码，而形态问题的表现与内容问题
完全一样 —— 同一条 400、同一句 `Illegal API invocation from an unapproved channel`。)

- **形态级**：上游按「客户端形态」判渠道授权，请求形态对不上就整笔拒收。可触发的
  差异有三类：**会话关联头缺失或头名大小写不对**（官方发首字母大写的
  `X-Conversation-ID` 等四头；上游按原始报文比对，wire 上必须逐字一致）、**首条不是
  system**（官方要求首条 system）、**客户端形态不符**（UA / `X-IDE-*` 头族与官方现役
  客户端不一致）。2026-12-01 按官方 WorkBuddy 国内版 5.11.3.43806934 安装包逐项核对
  后，本实现的出站形态已对齐官方 CLI 内核（`codebuddy-lite-wb.mjs`）：会话四头改回首
  字母大写；`X-IDE-Type` 改为平台类型 `WorkBuddy`（它与 `X-IDE-Name` **不同义** ——
  官方 `X-IDE-Name` 取的是 `platform`，不是 `productName`）；`X-Agent-Type` 取官方
  `resolveModelCallAgentType()` 的取值域（`compaction`/`auxiliary`/`team`/`subagent`/
  `main`，**不含** `craft` —— `craft` 是 `X-Agent-Intent` 的取值，两字段不同义），
  主循环走 `main`；`X-Product` 恢复发出且取**部署类型** `SaaS`（官方
  `ProductEndpointHttpInterceptor` 对每个 `restOperations.request` 无条件补它）；
  撤掉官方模型请求**一个都不发**的头（`X-Requested-With` 只出现在 web fetch /
  web search 两条路径，`X-Department-Info` 官方是有值才发、我们发的是空串，
  `caller_method` 是 trpc 语义名不是 HTTP 头，`traceparent` 官方由 OTel span 生成
  且同发 `b3`/`X-B3-*`/`X-Trace-ID` 一整套，`X-Product-Code` 官方内核零命中）。
  UA 是官方**桌面端托管形态**的三段式
  `WorkBuddy/<desktopVer> WorkBuddy/<desktopVer> CLI/<cliVer>`：官方
  `UserAgentHttpInterceptor.buildUserAgent()` 的三个槽全部取自
  `clientInfoProvider.get()`，而桌面端主进程向 CLI 子进程注入
  `CLIENT_INFO_PLATFORM`/`PLATFORM_VERSION`/`PRODUCT_VERSION`/`USER_AGENT_EXTENSION`
  （`client-info-env.js`），故真实流量就是三段。⚠️ **不要**改成「platform 在前的
  两段式」—— 那是**独立 CLI** 形态，而官方 `product.json` 未定义
  `platformVersion`/`productVersion`，按官方算法会渲染成
  `CLI/unknown WorkBuddy/unknown`，不是真实客户端会发的东西。UA 末段的 CLI 版本走
  `client-identity.ts::buddyCliVersion()` 的动态取值链（本机安装的
  `cli/package.json` → 兜底常量），写死会随官方客户端升级而过期。
  出站事实由 `tests/channels/buddy-outbound-shape.test.ts` 钉住：真起 HTTP 服务器抓
  **wire 原始头名**（`Headers` 枚举一律小写化，看不出大小写），两侧都断言 —— 该发的
  在、不该发的不在。
- **内容级**：客户端注入的模板句会让上游整笔拒收。触发句由
  `rewriteTencentSystemMessages`（`openai-gateway/tencent-fingerprint.ts`）改写，它在
  `buddy-adapter` 里紧接 wire messages 构造之后、**before** `prompt_cache_key` 派生 ——
  那是唯一同时覆盖 ModelPort 转发与 DSH 直连的位置（ModelPort 不经过 pack 自己的
  openai-gateway）。它**只改 `system`**（同一句在 `user`/`tool` 里不拦，实测）、
  大小写不敏感，无命中时返回**同一个数组引用**（前缀缓存逐字节不变）。每条规则都要
  有「被拦 + 改写后放行」两条实发证据。

两类触发由 `tests/channels/tencent-fingerprint.test.ts`（改写范围、引用同一性、接线顺序、
11128/11140 分流）与 `tests/channels/buddy-outbound-shape.test.ts`（形态对齐）共同钉住，
外加 `tests/channels/account-stop.test.ts` 里的真实 11128 报文作为反向对照。

Rotation is bounded everywhere: `BUDDY_MAX_ROTATE` replaced workbuddy/buddy's `for (;;)` until the
pool ran dry, and `QODER_MAX_ROTATE` bounds `switchAccountOnQuota`; the other channels already ran at
three. Selection inside a channel is sticky to the **current serving account** (`activeAccounts` +
`moveActiveFirst`): while it is eligible it stays first whatever the manual order says, and the pin
only moves when that account is excluded (it just failed), disabled, or rate-limited for the model.
A hand-over therefore switches once instead of leaving the channel running two accounts at the same
time - the last way one gateway could look like two clients. Re-ordering the accounts in the UI clears
the pin, because that is the user redefining which account should serve. Unattended traffic is
trimmed as well: auto check-in is now **off by default** (a round is
"channels × accounts" authenticated requests nobody asked for), the balance gate only *reads* on the
selection path (`usableFromCache`, background refresh) instead of awaiting a probe per pick, the badge
TTL is 10 minutes. Retired outright on 2026-11-05: trae's check-in device
generation and `DSH_TRAE_ROTATE_MACHINE_ID` machine-id rotation, and opencode's
`opencode.rotateFingerprint` - each of them existed to change device/project identity so a per-device
or per-project limit would not apply, which is evading the upstream's accounting rather than using
it. What none of this does is make the lanes safe: these channels drive consumer accounts through a
client the vendor does not authorise, and that is the stated reason for the stops.

**Pool strategies are set algebra read left-to-right, and a later `or` can void an earlier filter.**
`route.poolStrategies` is a sequence over the 17 predicates in `STRATEGY_PREDICATES`
(`AutoPoolStrategyId`), each carrying `operator: 'and' | 'or'`: `and` intersects the running set, `or`
unions it. So `[free-only, and tools-capable, or vision-capable]` does not mean "free AND tools AND
vision" - the last step re-adds every vision model the second step removed, including paid
tool-less ones. That is a real config, not a hypothetical, and the route must not silently promise one
thing and do another, so `applyPoolStrategies()` returns `conflicts`: one entry per `or` strategy that
voided an earlier strategy **of a different category** (`capability` / `channel` / `context` / `cost` /
`tier`, from `AUTO_POOL_STRATEGIES[].category` via `STRATEGY_CATEGORY`), with how many models it added
back and which steps it broke. Same-category unions are *not* reported - `(free ∪ low-weight ∪ in-plan)`
is exactly how the money-saving presets are written, and warning about it would train the user to
ignore the warning. `low-weight` reads `RankCandidate.weight` (the price in force, §Time-varying
discounts), not the fetched hint — otherwise a night-discount model would be judged the same at noon
and at 2 a.m. `RoutePoolEditor` renders `preview.conflicts` as a notice, and the 503
`details.missing` value `pool_strategy` is the same emptied-by-configuration state seen from the
request side.

**Route-level manual include/exclude is the correction for a wrong mark.** `ModelRoute.includeModels`
/ `excludeModels` (`RouteModelRef = {providerId, displayName}`) are applied by
`applyManualModelSelection()` **after** `poolStrategies` and **before** the contract filter:

- `excludeModels` always wins, so a hand-broken config can never reintroduce a model the user removed;
- `includeModels` can only resurrect a model from the caller-supplied base, and never bypasses
  the request-time hard filters or the contract filter - those protect correctness, not convenience.
  That base is the **whole candidate pool** (before `applyModelNamePin` and before `applyMinTier`).
  An include and a pin are both per-model name instructions; the route's name domain is their
  **union**, so an include works outside the pin list and overrides the capability floor - a manual
  add must take effect (2026-11-25, after the console showed "written but ignored" for models the
  user had added). Only `preferredModel` (the hard exclusive pin) and the request-time write floor
  (`writeToolTier`) still stop it, because those are request-time safety nets;
- a `basedOnRoute` route owns no pool of its own, so its include button explains which route to edit
  instead of writing a ref that can never be read;
- an include that no longer matches a served model is reported as `unresolved`, never silently
  ignored (the route editor lists it with a remove button; `routes:menu` with `includeDropped` carries
  the same list as `RouteMenuEntry.unresolved`, and the routes page shows it in the header). The only
  real causes are a candidate the base never collects: a stopped model, a disabled provider, a
  provider with no active account, or a channel not serving it now - neither the pin nor the floor
  is one of them any more.

Matching is trim + case-insensitive on both fields, the same normalisation `store/modelRoutes.ts`
uses for dedupe, so a ref typed with different casing is not treated as unresolved. Write-side
validation (`checkRouteModelRefs`) checks shape only - a stale ref must not make every later edit of
that route return 400.

`routes:preview` (`autoRouter.preview`) runs the same collection/strategy/manual pipeline as a real
request and returns one row per model with `status` (`kept` / `included` / `excluded` / `filtered` /
`unavailable` / `below-tier` / `not-pinned`), the first strategy that dropped it, the hard-filter reason, the resolved capability
(with sources) and cost bucket. It does **not** apply cooldown or the contract filter, because those
are request-time properties rather than route configuration. The renderer's route editor renders
exactly this result, so "which model gets routed, and by which step was it dropped" needs no log
reading. `RoutePreviewResult` lives in `shared/types.ts` because the renderer cannot import from
`main/proxy`; `autoRouter.ts` re-exports it.

### Degenerate Stream Detection (the second degraded class)

`isDegradedSuccess` used to recognise exactly one shape: HTTP 200 with
`finish_reason=length` while the client asked for no cap. The 2026-11-03 WorkBuddy agent
session exposed the other shape - **a stream that is protocol-perfect and content-degenerate**:
every turn returned 200 with `finish_reason=tool_calls`, and the client aborted it with its own
`REASONING_LOOP` guard. On our side that lands as `client_abort`, which the scorer skips
(`autoBandit.ts`), so the model that produced it was never penalised and stickiness kept
re-anchoring the conversation to it.

* **The measurement is a pure function over the SSE body** (`shared/streamRepetition.ts`):
  `content` / `reasoning` / `reasoning_content` deltas are re-joined, the verdict is taken over
  the **trailing 128 lines** (a late collapse must not be diluted by a clean opening), and the
  reading (`lines / uniqueLines / dedupRatio / runChars / degraded`) is stored on
  `streamTrace.repetition`. Only aggregates go into the row - never the text.
* **Thresholds are a setting**, `AppConfig.streamRepetitionGuard` (absent = shipped defaults, so
  an old config file neither disables the guard nor silently changes them). The defaults are
  calibrated on 99 real reasoning blocks from that session: healthy median is **1.000**, p10 sits
  between 0.648 and 0.982, and `maxDedupRatio: 0.8` flags 9 of the 99 blocks while never touching
  the cleanest model in the pool (`raccoon`, min 0.982). The client aborted at 0.35, so the gateway
  stays deliberately looser - it must not condemn a stream the client accepted.
* **`runChars` is evidence, not a judgement input.** The first draft required a long consecutive
  run alongside the ratio; the calibration showed long runs appear mostly in *healthy* blocks, so
  the AND rule would have flagged almost nothing. A knob with no consumer is worse than no knob, so
  `minRunChars` was dropped from the settings entirely rather than left decorative.
* **Stickiness is revoked, not merely un-promoted**: `autoRouter.revokeSticky()` is called at both
  stream settle paths when the verdict is degraded. The anchor is written at response-header time,
  so the correction has to happen after the stream ends.
* **Non-streaming responses are not judged, and the panel says so.** There is no per-chunk signal
  and the body only exists when body logging is on; claiming coverage there would be a fabricated
  reading. (The `/v1/responses` entry's runaway retry below is the one exception, and it is not a
  reading: it decides delivery from the response body itself and stores nothing.)
* **The repetition guard checks characters before it checks lines (2026-11-20).** Measured turn
  `chatcmpl-mwobthji-kpo7nq` (09:54:44, `codex` → `opencode_go/deepseek-v4.1-flash`): 83 358
  characters and 65 536 output tokens, `finish_reason=length`, **zero tool calls**, and the model had
  repeated the same passage inside a *single* line — `runChars` 81 892 but only **8 lines**. The old
  verdict required 40 tail lines before judging, so it returned `notJudged: 'too_short'`; the dedup
  ratio of 0.875 was also above the 0.8 threshold, so even without the line gate it would have passed.
  Both doors failed at once, and the client received a whole turn of the same paragraph. `runChars`
  is therefore now a judgement, not just evidence: a single repeated run of
  `REPETITION_RUN_CHARS_LIMIT` (6 000, same number as `RUNAWAY_MIN_CHARS`) marks the turn degraded
  before the `minLines` gate is consulted. Code blocks and other legitimately short repeats stay under
  that line, so the existing short-answer exemption is intact.
* **Eighth degradation class: `output-cap-cutoff` (`isTruncatedAgentTurn`).** Same turn family, judged
  without looking at repetition at all: `finish_reason === 'length'`, the client did **not** set an
  output cap, and the turn offered tools but produced zero tool-call deltas. Those two conditions
  together mean the model burned the whole budget on prose in an agent turn — a truncated fragment,
  not an answer. A client that sets its own `max_tokens` asked for truncation and is never judged; a
  turn that did emit tool calls is work, not a collapse; a client that offered no tools is writing
  prose, where length is legitimate. `outputCapRequested` is threaded from `requestedMaxTokens` in
  `routes/chat.ts`, and the trace now carries `finishReason` so the judgement reads the same SSE the
  settlement path does. Tests: `tests/proxy/output-cap-cutoff.test.ts` (the live turn plus every
  negative: client-set cap, tool calls present, no tools offered, `stop` instead of `length`, missing
  reading, and the existing repetition verdict taking precedence).
* **Responses-lane runaway turns are re-issued instead of delivered (2026-11-19).** That evening's
  Codex goal loop produced a turn with **zero tool calls and 16 384 characters of `执行。` repetition**
  (`routes/responses.ts`), cut by the output cap after five minutes; the client recorded
  `Incomplete response returned, reason: max_output_tokens`, stopped for two hours, and the garbage
  went into the conversation history. The same model, provider, pin and injected goal template served
  a parallel session that stayed healthy, and that session had the same ~46 % share of text-only
  turns - so the discriminator is a single turn collapsing into a repetition loop, not routing. The
  guard therefore judges the turn, not the route: client offered tools, zero tool-call deltas,
  ≥ `RUNAWAY_MIN_CHARS` (6000) characters of visible text, and the tail dedup ratio below the
  existing repetition threshold (`judgeRunawayTurn` / `judgeRunawayText`, same accumulators via
  `createChatStreamProbe`). On a hit the attempt is **discarded whole** - the entry holds assistant
  text from the first byte until a tool call appears (then it flushes and streams live) or the
  stream ends (then it judges) - and the same loopback request is re-posted once. If the re-issue
  cannot be reached, attempt one is delivered rather than leaving the client with nothing. Cost:
  tool-offering turns that end with prose only show their text at turn end (~4-11 s in the
  reference session). Evidence: `tests/routes/responses-inbound.test.ts` (runaway mode: stream and
  non-stream re-issue, and no re-issue when the client offered no tools).
* **Releasing the buffer is not a verdict — the judge keeps running after delivery (2026-11-20 20:00
  incident).** Early release (`earlyReleaseMinChars`, two healthy non-decreasing windows) and the
  `holdTimeoutMs` backstop only mean *the opening does not look like a repetition loop*; neither says
  anything about the rest of the turn. Codex session
  `rollout-2026-11-20T20-50-21-01a1f902…` (relayed through this gateway at 04:05 CST) released at
  ~2 400 healthy characters, collapsed into a six-line loop (`Let's.` / `Go.` / `Tool.` / `Now.` /
  `I'll call.` / `Okay.`) from character 15 405, ran to **183 901 characters / 65 536 output tokens**
  in 256 s and was stopped by the upstream cap; the client got
  `Incomplete response returned, reason: max_output_tokens` and the whole loop entered its history.
  `judgeRunawayTurn` was never consulted again after `holding` dropped. Now, once the buffer is
  released, each read that grows the visible body past `nextWatchAt` re-judges the turn; on a
  degenerate verdict the upstream is `cancel()`ed, a `warn` log records `contentChars` / `lines` /
  `dedupRatio`, and a `response.failed` frame is written with
  `RUNAWAY_ABORT_MESSAGE`. Re-issuing is **not** an option at that point (the text is already on the
  client, a second copy would follow) and `response.completed` must not be appended either (that
  would read as a short but valid answer) — the client has to see a failure and retry. `nextWatchAt`
  grows geometrically (`RUNAWAY_WATCH_CHARS` = 2 000, or an eighth of what has been received,
  whichever is larger) because `judgeRunawayTurn` rescans the whole body each time: a fixed step
  would make a long turn quadratic. `watching` turns itself off as soon as a tool-call delta shows up
  — a turn doing work is not a turn collapsing. Evidence:
  `tests/routes/responses-inbound.test.ts` (`late-collapse` mode: ~3 800 characters of healthy plan
  emitted in 15 ms batches so the early release fires *before* the collapse, then the six-line cycle;
  the test asserts the healthy prefix is still delivered, fewer than 600 cycle markers reach the
  client, `response.failed` is present, `response.completed` is absent, and only one upstream request
  was made).
* Tests: `tests/shared/stream-repetition.test.ts` (verdict, tail window, short-answer exemption,
  threshold-is-a-real-knob), `tests/proxy/bandit-repetition.test.ts` (streak + no regression on the
  length rule), `tests/renderer/repetition-guard-wiring.test.mjs` (wiring, with six in-memory
  mutations as negative controls).
* **Model-authored tool-call text is restored to real `tool_calls`, never shown as prose (2026-11-20).**
  Two formats are known and both are parsed. **DSML** is DeepSeek's native special-token syntax,
  byte-verified from the OpenCode Go leak on 2026-11-19 18:02 (Codex session
  `rollout-2026-11-19T17-49-36…`): `<｜DSML｜ calls>` / `<｜DSML｜ invoke name="exec_command">` /
  `<｜DSML｜ parameter name="cmd" string="true">…`, with U+FF5C bars, an optional space after the
  second bar, and `calls` / `tool_calls` both in use (the CodeArts channel pack emits the latter).
  **`<tool_call>` JSON** is the convention relayai-style "simulated tool" gateways define -
  `<tool_call>{"name":…,"arguments":…}</tool_call>`, also accepting `input` and `tool`+`parameters`
  spellings, arrays for parallel calls, and free-text arguments wrapped into `{input}` for freeform
  tools. Both appear when the model got no usable tool declaration and invented syntax instead: the
  gateway previously relayed them verbatim, so the markup was rendered in the conversation and, in
  the Codex thread, got folded into the compaction summary that keeps feeding the thread.
  `dsmlToolCallTap` (`src/main/proxy/utils/dsmlToolCallTap.ts` + `src/shared/dsmlToolCalls.ts`)
  converts such a turn into real `tool_calls` on a purely response-shaped test: the visible text
  starts with a call block before any prose, and nothing but whitespace or another block follows it.
  Any prose in front latches text mode for the rest of the turn, so a message *about* the syntax
  keeps its bytes and a provider that never emits these formats is untouched. **The declared-name
  check is deliberately not applied to the conversion**: the block carries the model's complete
  intent (name plus arguments), so discarding it because the name looks unfamiliar would erase a
  decision the model already made and leave the client with an empty turn; an unrecognized name is
  surfaced by the existing undeclared-name audit instead. When the upstream *also* emits structured
  `tool_calls`, the converted copy is dropped (same intent twice would run a write twice). Residual
  risk stated plainly: a turn that interleaves prose with calls is delivered as text, which is the
  pre-existing behaviour, not a regression. A second defect on the same path is repaired here: an
  upstream stream that ends with `[DONE]` but never sends a `finish_reason` gets a synthesised
  closing frame (`tool_calls` when calls were delivered, else `stop`) right before `[DONE]`, because
  Qoder rejects the whole turn as "Model stream ended before completion" otherwise. The request log
  still records the upstream fact (`streamTruncated: true`), so the repair never masks a truncated
  stream. Evidence: `tests/proxy/dsml-tool-call-tap.test.ts`, `tests/shared/dsml-tool-calls.test.ts`,
  `tests/routes/chat-dsml-tool-calls.test.ts` (end-to-end: with tools / without tools / upstream
  missing finish).
* **A dangling tail of closing tags is stripped, and the turn is marked degraded (2026-11-20).** Six
  assistant messages in the live 2026-11-19 18:55–19:02 session (258–430 characters each) end with
  three closing tags in a row - `</｜DSML｜ parameter>`, `</｜DSML｜ invoke>`, `</｜DSML｜ calls>` - and
  **not one of them contains an opening tag or a single `parameter name="…"`**. The model started a
  call and the opening tag plus every argument never arrived; all that reached the client was the
  punctuation at the end. There is nothing to restore from such a fragment (no tool name, no
  arguments), so the disposition differs from the rest of this section: keep the prose byte-for-byte,
  strip the fragment, and record the turn as degraded (`RequestStreamTrace.danglingCallMarkup`, warn
  log "正文尾部挂着残缺的调用标记，已剥离"). The predicate is deliberately narrow - it needs all
  three closers in sequence at the very end of the body, so a message that merely mentions `parameter`
  or `invoke` in prose is untouched. Implementation detail worth knowing: the content filter latches
  text mode as soon as it sees prose, so the strip cannot live inside it; the tap holds back up to
  ~120 characters of the trailing text that could be the start of `</｜DSML｜` and decides at `finish`,
  `[DONE]` or stream end. Held text that turns out not to be a fragment is re-emitted **before** the
  finish frame, because strict clients reject content that arrives after `finish_reason`.
  Tests: `tests/proxy/dsml-tool-call-tap.test.ts` (whole fragment, fragment split across 7-character
  chunks, and the negative where prose mentions the words) plus the end-to-end case in
  `tests/routes/chat-dsml-tool-calls.test.ts`.

### Pool failover, and latency as a gate (2026-11-12)

The user reported two defects with routing as shipped: it "feels an order of magnitude slower than one
direct model", and switching between models mid-conversation produces unexplainable client errors. The
five-part plan (lane split, latency gate, reasoning replay unification, `X-ModelPort-Switch`, compatibility
grouping) was approved in that order; this section records the two routing-layer pieces.

**The lane, and why it was retired the same day.** The first model put a per-model fence in the failover
loop: `autoRouter::select` pinned the head candidate's `displayName` as the lane, `forwardFirstReachable`
broke at the first candidate of another model unless `crossModelFailover === true` and the previous failure
was a `capabilityMismatch`, and one exception (`laneExhausted`) advanced past the fence when every account
of the lane model had failed with `isChannelHumanRequiredFailure`. The user's verdict after using it was
that the client aborts on the very first turn and "这种路由模式是死路一条". Live rows agree: `chainLength`
37-116 against `attempts` 1-2, every row carrying `lane.crossModel: false` - an OpenCode 404, a modelscope
`limit_burst_rate` 429 and a workbuddy risk-control 400 all ended the chain at the head model while dozens
of live candidates were never called. A hard failure of one model says nothing about the next one; that is
the premise the fence got wrong.

**The pool.** `autoRouter::select` still does a **stable partition** - one model's accounts contiguous, the
head model's `modelFamilyKey` family next, different names last - but it is **order only**. The loop carries
no fence, no per-model accounting and no lane field: any failure the status policy allows advances to the
next candidate, structurally including the next model, until a candidate answers or the 90 s wall clock /
`baseCap` (account faults: 5xx, network) stops it. `ModelRoute.crossModelFailover`,
`AutoRouteDecision.lane`, `anchorLaneToCandidates` and `RequestLogEntry.auto.lane` are retired; the
pre-dispatch prechecks (channel rate limit, pack service list) no longer need to re-anchor anything, because
there is no anchor to keep. Plain 400 is the one class the pool treats differently from the named-model
chain: on `auto` a bare 400 (not a client abort, not a `capabilityMismatch`) switches the candidate without
an account penalty, capped at `MAX_REJECTED_REQUEST_SWITCHES` = 2 in `forwarder.ts` - one provider refusing a
request body does not condemn the pool, two in a row more likely mean the request itself is malformed, and
`describeAttemptFailure` records such an attempt as `failover` because that is the branch actually taken.
A client abort is still terminal: it surfaces as 400 with `request.signal.aborted`.

**The latency gate.** `ewmaFirstTokenMs` used to be only a capped 0.2 penalty in `scoreCandidate`, which the
hard pin overrode - so a model measured at 9.7-35.1 s first token held the conversation for the whole sticky
window (routing p50 15.3 s / p75 90.2 s against direct p50 1.9 s over the same period; the 8x headline number
is not fully attributable - the routed sample was 17 rows against 281 direct ones - but the pinning mechanism
is). `autoRouting.ts::poolLatencyGateMs` computes the pool's p75 EWMA (needs 4 readable samples, ignores
missing/NaN/zero), `select` skips the hard-pin promotion when the would-be-promoted candidate exceeds it
(`stickyGated`), and the same figure is handed to `shouldRevokeStickyAfterStream` at the settle sites so a
completed-but-slow turn revokes the anchor. Bounded reading: this changes *who goes first*, not what the
pool contains; the sticky bonus (+0.12 / +0.06) still applies, so a slow-but-cheap model can still win on
score.

Header note: `X-ModelPort-Switch`, stickiness and the latency gate all still assume a session is happiest on
one model, so the pool spends its order on that preference first (head model's accounts, then its family).
What it no longer does is let the preference become a cliff: a conversation can move on to another model
inside the same request when the ones ahead of it fail, and the 503 + `Retry-After` collection at the chain
head is reserved for "the whole pool was tried and nothing answered".

### First-block wait with no fallback: a floor, not a ceiling (2026-11-13)

The user pushed back on the 504 text 「渠道 30s 内未产出任何首块…该模型没有可换的下家，等更久只会被客户端
自己的超时截断」 with 「对于某些账号 30 秒可能不够」, and the log agrees. In the 11:34-13:11 window on
2026-11-13, `codearts/DeepSeek-V4.1-Flash` succeeded 11 times and hit the 30 s cap 80 times; the successes'
first token was p50 28.5 s, p90 30.5 s, max 33.1 s (an hour earlier: p50 30.4 s, max 37.2 s - the log
rolls). The cap sat at the surviving edge of that channel's distribution, so "dead" requests were mostly
"queued for thirty seconds, killed at thirty seconds". The long-run mean (`slowFirstTokenMs`, α=0.1) was
about 22-25 s.

`planFirstEventWait` therefore treats `SINGLE_CANDIDATE_FIRST_EVENT_CAP_MS` (30 s) as a **floor** for
requests with no other candidate: the ceiling becomes `max(30 s, 2 × measured)` where measured is
`max(ewmaFirstTokenMs, slowFirstTokenMs)` for that `(account, model)`. 2 × 24 ≈ 48 s covers the observed
maximum and still finishes inside the client's ~60 s patience, so the original 11-12 goal (the gateway
answers before the client leaves, and the failure is attributable) survives. It only ever widens: fast
channels keep 30 s, accounts with no success reading yet keep 30 s (that is what a hang looks like), and
the in-chain path ignores the measurement entirely - with a fallback available, switching beats waiting.
The 504 message names the measurement when it applied (`已按该账号实测首字 24s 放宽到 48s`).

### Architecture A: one model per turn (2026-11-13)

The 2026-11-12 pool fixed the dead end by letting a turn walk the whole catalogue, and the user's verdict
after living with it was the opposite complaint: "延迟大；不可预知错误多（换模型契约难对齐）". Both readings
are the same fact from two sides - a turn that moves between *models* has to re-establish context
expectations, tool protocol and the prefix cache mid-conversation, and each new model is a new contract to
align. The approved answer is **A**: a turn serves **one model**; accounts of that model are still a
failover group; a *different model* is only ever reached at a turn boundary. The pool semantics above
remain, but they now describe `modelScope: 'pool'` rather than the default.

**The scope.** `ModelRoute.modelScope: 'single' | 'family' | 'pool'`, default `'single'` when the field is
absent (a route record written before this change keeps working and lands on the new default). `single`
trims the ordered list to the head model's accounts, `family` keeps everything sharing
`modelFamilyKey(head)`, `pool` keeps the previous behaviour. Trimming happens in `autoRouter::select`
*after* the pin and *after* the circuit reorder, so a user pick or a degraded model decides which
model the turn serves; nothing downstream re-expands it. **A pin overrides the scope entirely**
(ruling 2026-11-15): when a pin exists the trim keeps only the pinned model's accounts even under
`pool` - cross-model failover is off, the routing algorithm runs only when no pin exists. A single-scope turn gets
`AUTO_SINGLE_SCOPE_BUDGET_MS` = 40 s through `AutoRouteDecision.wallClockBudgetMs` instead of the 90 s
pool clock: with only accounts left in the chain, waiting longer cannot promote a new model (that can only
happen between turns) and only holds the client's socket.

**`minTier` is a floor, not an equality.** `ModelRoute.minTier` (`fast` / `balanced` / `strong`,
`AUTO_MODEL_TIERS`) drops every candidate below that tier via `applyMinTier`. It runs after
`applyModelNamePin` and before `applyPoolStrategiesWithTrace`, so a pool strategy cannot bring a
below-floor model back - that is the difference from the `strong-tier` / `balanced-tier` strategies,
which ask for *exactly* that tier. A **per-model** `includeModels` entry can, because its
resurrection base is the whole candidate pool (before both the pin and the floor): the include is
a direct name instruction about one model - on equal footing with `pinModels` - while the floor
and the pin are route-level scoping. It exists because a pool made of free /
small models made route mode behave dumber than a direct pick. The tier is never unknown
(`resolveCapabilityDetail` falls back to a name heuristic), so there is no third "unknown" path. An empty
result reports `missing: ['min_tier']` (not `pool_strategy`), the preview marks those rows `below-tier`,
the advertised context floor (`keptOfPool`) applies the same filter to the base and the same
whole-pool include base to `includeModels`, and the write path rejects an unknown value instead of
silently storing "no floor".

**Write requests get a higher floor than reads.** `ModelRoute.writeToolTier` (`off` / `balanced` /
`strong`, default `balanced`) raises the floor by one more tier when the request itself carries a
write tool (`apply_patch`, `Write`, `Edit`, `str_replace_editor`, ... - `WRITE_TOOL_NAMES` in
`proxy/writeToolFloor.ts`). The signal is the tool name only: the gateway cannot judge whether a task
is hard, but "this request will land on disk" is a structural fact, and a broken edit costs more than
a slow answer. `applyRequestTierFloor` runs immediately after `applyMinTier`, and the include
resurrection base is filtered through it too, so `includeModels` cannot bring a model below *this*
floor back while it is in force. If the raised floor would empty the pool the route **falls
back** to the pre-floor pool and reports a degraded token in `X-ModelPort-Auto-Degraded` - a write
request must never turn a usable route into a 503. The token distinguishes the two causes:
`write_tool_tier` means the pool itself has no model at that tier, `write_tool_tier_pin` means the
pool was already narrowed to a pin (`preferredModel` / header pin) that sits below the floor - the
fixes differ (add models vs. change the pin), so one umbrella token would send the reader to the
wrong place. `writeToolFloorDegraded` owns that mapping. The advertised floor (`keptOfPool`) and
the preview deliberately keep the route-level `minTier`: they describe what the route normally
serves, not what one request used. Names are matched exactly (lower-cased); custom/MCP tool names
are not recognized and are treated as ordinary requests.

**Truncated tool arguments never reach the client as executable parameters.** When upstream ends on
`finish_reason:"length"` mid-JSON (`{"input":"Begin Patch...`), three translation layers used to pass
it through: `sanitizeClientToolArguments` returned it verbatim, `freeformInputOf` treated the half
string as a freeform patch, and the non-streaming chat body was forwarded untouched. One predicate
(`looksLikeTruncatedToolArguments`: non-empty, starts with `{`/`[`, does not parse) now drives all
three: the responses translator emits `input: ''` (the patch fails immediately instead of writing half
a file), non-streaming chat drops the whole call and sets `X-ModelPort-Tool-Args-Truncated: n`, and
the streaming chat tap appends `x_modelport_tool_args_truncated` to the finish frame because a stream
cannot be retracted.

**Fast switching, and its precedence.** There is exactly one pin concept, 「固定」 (ruling 2026-11-15).
A route holds at most one pinned model, and both the console and the tray write it through
`routes:switch` into config `ModelRoute.preferredModel` - one persistent hard pin, never two stores.
`ModelPin` in memory now carries only session/header pins (`until: 0`, no countdown); route-level
switches do not write it. Precedence in `select` is **pin > sticky**: the pin reorders the list before
the latency gate and the circuit, so a pin is *not* vetoed by an automated ticket (user intent outranks
it; the menu still shows the model as circuited). While a pin exists the route serves **only** that
model - the scope trim filters to it even under `pool`; the routing algorithm runs only when no pin
exists. Retired surfaces: the soft-pin countdown (`DEFAULT_PIN_MINUTES` = 30 / `TRAY_PIN_MINUTES` = 10),
the `preferredModel` `'ignored'` fallback to the ordinary order, and the separate console/tray stores.

A pinned model that is not in the pool at all (disabled, no accounts) is **decision-time `pinStale`**,
and the turn **refuses and keeps the pin**: `candidates: []` → 503 `pin_stale` with
`details {pin, scope, source, action: 'held'}` and `X-ModelPort-Pin: stale=<name>;action=held`. No
algorithm may switch a pinned model away - only manual replacement (`routes:switch`) or clear
(`routes:unpin`) changes it. Serving the ordinary order instead was measured as 3x 504 - the client
believed it was still talking to the pinned model while every turn quietly changed implementation, and
each turn first paid a failure; that `'ignored'` fallback is exactly the "pinned but still switches"
bug this ruling retires. The selector never deletes the pin (only `routes:unpin` revokes config). The
decision also writes `pinMiss`, and the menu carries `pin.stale` so it never reads "pinned" while
another model actually runs - a silently ignored choice is how "the tray says X, the traffic says Y"
goes unnoticed.

**Cooling is not staleness (`pinCooling`).** `rankCandidates` removes cooling accounts from `ranked`
as soon as any warm candidate exists (`warm.length > 0 ? warm : soonestCooling(...)`), so
`promotePinned` misses for two very different reasons: the model left the eligible pool, or its
accounts are simply backing off (15 s → 2 min for a 5xx/network failure, 60 s → 10 min for a 429). The
selector used to treat both as `pinStale` and retire the pin, and the live log shows exactly that: a
pin on a model that had been serving, one 504 first-token timeout, and 25 s later `pin_stale` +
`action: 'retired'` (`codex-deepseek`, 2026-11-13 03:14). The criterion is now **presence in
`rankInputs`** (the pre-rank pool from `collectCandidates`, which still carries `coolingUntil`), not
"did this turn rank it". A pin whose model is present but unusable this turn keeps the pin and
returns zero candidates - switching models mid-conversation is the failure this mechanism exists to
avoid:

- all matching accounts cooling → `pinCooling {displayName, scope, source, retryAfterSeconds}` (at
  least 1 s), projected as 429 `model_temporarily_unavailable` + `Retry-After` and
  `X-ModelPort-Pin: cooling=<name>;retry=<s>`;
- every matching account transiently skipped (worker rate-limit window, daily limit, witnessed quota
  mark) → `pinTransient {displayName, scope, source, cause, retryAfterSeconds}`, projected as the same
  429 + `Retry-After` and `X-ModelPort-Pin: transient=<name>;retry=<s>`. These three prunes
  `continue` **before** `rankInputs.push`, so the pin name necessarily misses `promotePinned` - the
  old code read that as "the name left the pool" and answered 503 `pin_stale`, inviting the user to
  revoke a pin that returns by itself at the window reset. The disposition attributes the skip records
  **by the pin's own display name** (`TransientSkip.displayName`), never the whole pool's, and derives
  its own earliest unlock;
- a request-level miss (vision/tools/reasoning/context, or the contract filter) → `pinBlocked
  {displayName, scope, source, missing}` with the capability names `hardFilterFailure` reported,
  projected as the ordinary 503 `no_available_model` whose `details` become `{pin, missing}` and
  `X-ModelPort-Pin: blocked=<name>`. One image request must not revoke a pin.

`preferredModel` is the same hard pin, not a soft default (ruling 2026-11-15): cooling, a transient
block and a request-level miss all refuse the turn and keep the pin exactly like a header pin - there
is no "availability wins, serve the ordinary order" path left. The menu needs no special case:
`selectableModels` reads the pre-rank pool with `ignoreTransientAvailability` (and cooling accounts
stay in `rankInputs`), so neither a cooldown nor a transient skip marks `pin.stale`. All readings land
in the request log next to `auto.pinStale` as `auto.pinCooling` / `auto.pinTransient` /
`auto.pinBlocked`.

**Manual pin/unpin is the highest response (ruling 2026-11-16).** The user's explicit act outranks
every backoff ticket the gateway wrote for itself: `routes:switch`, after the config write and
`clearPin`, runs `autoRouter.releaseForManualPin(route, providerId, displayName)` - it tears the
target model's circuit ticket (a user naming the model is an endorsement), calls
`accountRuntime.clearManualOverride` for every account of that provider (failure cooldown +
`consecutiveFailures`, the `(account, model)` 429 tier - keyed by the **upstream actual name**,
resolved through `getEffectiveModels`, not the display name - and the silent-channel window), and
clears the route's sticky/cache-affinity inertia. The next request dispatches by the new pin
immediately instead of sitting in a "retry in N s" queue. `routes:unpin` runs `clearRouteInertia`
only: the circuit tickets are the algorithm's own quality signal and survive an unpin (the next turn
ranks by score, not by the last conversation's anchor).

The boundary is **ticket vs fact**. Never cleared: daily usage, witnessed quota marks
(`aggregateQuotaExhaustion`), worker rate limits (`accountChannelManager.modelRateLimitResetAt`),
catalog-miss cooldowns - those are what the upstream itself said, and clearing them only fabricates
capacity; a pin on a daily-capped account still refuses with `pinTransient` and keeps the pin.
Equally load-bearing: `clearManualOverride` is **not** `recordSuccess`/`clearAccountCooldown` - it
never writes `lastSuccessAt` and never touches AIMD or latency stats. No success happened; a
fabricated one would poison the silent-window "no success in 10 min" predicate and a dead channel
could never arm its fast-fail window again. Both switching surfaces toggle: the console row button
runs `runSwitch(model.pinned ? 'reset' : 'pin')` and stays enabled for a pinned row even with 0
accounts (unpin needs no account); the tray checkbox item sends a `reset` intent when checked, which
the page's `runCommand` already maps to `routes:unpin`. Tests:
`tests/routes/manual-pin-priority.test.ts` (cooldown/429-tier/silent/circuit yield, facts survive,
silent window re-arms after release, inertia cleared per-route, handler/UI/locale wiring).

**A pin refusal never borrows the pool's `transientUnavailable`.** That projection is gated on
`pinMiss === undefined` in `select()`: when a pin refused, the empty candidate list is the *pin's*
doing, and summing unrelated models' quota windows would answer for it with a wrong cause and a wrong
retry instant. Live shape (2026-11-15 18:59-19:03 UTC, 8 rows): route `stable` pinned
`agnes/agnes-3.0-flash`, a 764-turn conversation hit `pinBlocked.missing: ['context']`, yet the client
read 429 "quota or credit exhausted; retry in 1976408s" - bailian's faithful 12-08 monthly reset,
22.9 days away, unrelated to this turn. The four pin dispositions carry their own shapes; the pool
projection must not speak for them (branch order in the route handlers is no longer load-bearing).
Tests: `tests/routes/route-pin-transient-http.test.ts` (both HTTP entries: daily cap and quota mark →
429 + pin held, day-key rollover re-forwards, a vision block is not masked by an unrelated daily cap,
a ghost pin still answers `pin_stale`), `tests/routes/route-pin-stale-min-tier.test.ts` §7
(decision-level attribution, and mixed capped/healthy accounts still dispatch the healthy one).

**`auto.reason` is computed before the scope trim.** `pin` when a pin hit, `only` when the pre-trim pool
held exactly one display name, otherwise `cache-affinity` / `sticky` / `score`. Computing it after
`single` trimmed the list collapsed 29/29 observed rows to `only`, which says nothing about why this
model won. `auto.previousHint` records the anchor actually read this turn (whether or not the turn
switched) and `auto.pinStale` mirrors the decision above. `preferredModel` is the persistent form of the same choice (one `RouteModelRef`), surfaced with
`until: 0` - pinning is persistent, there is no countdown to draw. It is written by `routes:switch`
(`updateRoute` + `CONFIG_CHANGED` broadcast, then `clearPin` to sweep any in-memory header residue so
it cannot hide the config pin). A client that asks for a model with
`X-ModelPort-Model: <displayName>` (`autoModelFromHeader`) pins it for the conversation
(`source: 'header'`, session scope when a session key exists) - the same mechanism, so the next turn does
not "think for" the client and switch away.

**The model circuit - the between-turn switching channel.** Since a turn cannot change models, "this model
cannot do the job" has to become "start the next turn elsewhere". `tripModelCircuit` records
`(route, model) → until` for 5 minutes (`MODEL_CIRCUIT_MINUTES`), memory only, and `select` demotes those
models to the tail. It is tripped by `modelQualityDegradation` and by nothing else - the five classes
where the model itself failed to finish: ② repetition, ③ empty turn, ④ announced stop, ⑦ prose-only
fallback stop, ⑧ synthesized incomplete step (§Synthesized Incomplete Step, 2026-11-13). ① unrequested
`length`, ⑤ upstream truncation and ⑥ slow first token deliberately do not
trip it: a cap and a queue are events of one turn, and switching models over them is not more correct than
staying. The ticket demotes rather than deletes (a circuited model is still a valid last resort), is
disabled entirely when every model is circuited (an empty pool serves nobody), and is cleared by the first
successful turn on that model in `rememberRoute`. Account-level AIMD stays a separate domain: three
accounts of one model rate-limited say nothing about whether the model can work.

**One menu, three wires.** `autoRouter::routeMenu(route, limit = 8, now, channelAccounts?)` returns per
route: `enabled`, `modelScope`, `current` (what the next turn would serve), `pin`, the model list with
`pinned` / `circuitUntil`, and `totalModels` so a truncated menu does not read as the whole pool. A
channel row's account count comes from the Worker pool (`accountChannelManager.accountCounts()`, passed
in by all three handlers): the local table only ever holds one placeholder account per channel, so
counting it printed `1` for a pool of two. When the Worker is unreachable the placeholder count is kept,
never `0`.
`routes:menu` / `routes:switch` / `routes:unpin` are the channels; `switchModel` validates
(unknown route, disabled route, empty pool, session scope - header pins only) and returns the refreshed menu
entry even on a refusal, so a refused click still repaints the truth. The shell's tray cannot call them: it
does not hold the management secret, so it publishes `shell:route-menu-request`, the page runs
`routes:menu` on its own transport and answers with `shell:route-menu`, and a click comes back as a
`shell:route-command` intent.
Both directions are gated on `event.sender === window.webContents`. The tray keeps three absences
distinct - no snapshot yet (console not opened), read failed (`snapshot.error`), no enabled routes - and
the tooltip names the route and the model that would serve, because an icon with a menu nobody opens
answers nothing.

Tests: `tests/routes/model-scope-pin-circuit.test.ts` (22 cases: trimming per scope, pin exclusivity
under `pool`, wall clock, pin vs sticky, pin vs circuit, `pinMiss`, persistent pin, header pin, circuit
trip/expiry/clear on the *next* turn, all-circuited disabled, menu order and limit, channel account
counts per pool state, switch reasons, session-scope refusal),
`tests/shell/tray-model-menu.test.ts` (artifact-level: menu shape, the three channels on both sides, sender
gate, the four label markers, three absences), `tests/ipc/routes-menu-wire.test.ts` (channel strings, the
`error` shape, unpin clearing both the pin and `preferredModel`). The older pool tests declare
`modelScope: 'pool'` explicitly, which is what they actually prove.

### The console side of the same menu (2026-11-13)

Reported with a screenshot of the tray submenu: `…另有 48 个模型在控制台` was a dead line, and
`在控制台管理路由…` landed on the **models** page, which is neither per route nor able to switch. A
native menu cannot scroll through hundreds of rows and has no search box, so truncation there is
correct - but the truncated models were unreachable from every surface: the route editor changes
`includeModels`/`excludeModels` (config, not a selection), and the models page lists the catalogue.
The pool could only be sampled by luck.

`/routes?route=<name>` is that landing spot (`src/renderer/src/pages/Routes.tsx`, sidebar entry
`nav.routes`). It reads the **same** `routes:menu` snapshot - one call for the left column, one
`{ route, limit }` call for the detail, both through `autoRouter.routeMenu` - so the pool, the
serving model, the pin and the circuit read exactly what the tray draws; nothing is recomputed
from route config. `preview()` is short-cached (15 s, 64 entries, key = `route.name` + the
**dereferenced** pool so a `basedOnRoute` change invalidates it; `structuredClone` on the way in and
out) because one menu open measured p50 4.7 s / p90 10.2 s / max 11.0 s of full-pool scans. The range
arguments only **narrow** the query: `route` filters the route list,
`limit` is clamped in the handler to `1..ROUTE_MENU_MODELS_MAX` (2000) with
`ROUTE_MENU_MODELS_DEFAULT` (8) as the absent case, precisely so the tray keeps its short menu while
the console asks for all of them. Search filters the full result on `displayName` / `providerName` /
`providerId`. Pinning calls `routes:switch` with `source: 'console'`, which writes the route's
`preferredModel` in the main process (the page still never touches route config itself - one routing
decision, one writer) and clears any in-memory residue so the badge reads 「已固定」 (persistent).
There is no separate 「长期」 tier: pinning is always persistent (ruling 2026-11-15). "back to automatic order"
calls `routes:unpin` (which also clears the persistent `preferredModel`). Four absences stay distinct
in the page: API unavailable (no bridge), read failed (with `snapshot.error`), no enabled routes,
no switchable model right now, plus "no search match". The tray's overflow line and
`在控制台管理路由…` both deep-link to `/routes?<URLSearchParams>` so the console opens on that route
instead of the first one.

Tests: `tests/renderer/routes-console-surface.test.mjs` (entry points, the full-limit request, no
recomputation from `includeModels`, the three search fields, both management calls, the four
absences, locale slots in both languages), `tests/shell/tray-model-menu.test.ts` (the overflow line
is clickable and carries the route), `tests/ipc/routes-menu-wire.test.ts` (the range arguments only
narrow the query).

### Star ratings on the pool (2026-11-15, rescoped 2026-11-16)

Each pool row on `/routes` carries a 1–5 star recommendation (`StarRating` in `Routes.tsx`). By
default the star is a **system recommendation** (`recommendedStars`), and since 2026-11-16 that
value is **a projection of the routing score**, not a second derivation.

The old module computed stars from tier base + latency ±1 + health −2 while `scoreCandidate` ranked
the same models with a completely different formula. Two rules, same pool, no shared terms: a model
could top the stars and rank fifth in dispatch, and "stars first" sorted by the former. That is now
one ruler:

- `autoRouting.ts::scoreFactors(profile, candidate, capability, now, seed, strategy, maxRpmInPool,
  prefer, sticky) → ScoreFactor[]` is the factor table (`quota`, `usageRatio`, `tierFit`, `headroom`,
  `concurrency`, `idleness`, `dispersion`, `penalty`, `quotaPenalty`, `operational`, `cost`, `sticky`,
  `live`); `scoreCandidate` is `sumScoreFactors(...)` over it, and the four strategy formulas live in
  one `STRATEGY_FACTORS` table plus a shared `TAIL_FACTORS` tail. The split is **bit-identical** to
  the four return expressions it replaced (order of summation and weights unchanged).
- `recommendModelStars` evaluates that same table at `STAR_REFERENCE_PROFILE` (a `complex` request —
  at `standard` the tier fit is symmetric and strong/fast tie), `STAR_REFERENCE_PREFER` (`balanced`,
  never a user preference) and `STAR_REFERENCE_STRATEGY` (`round-robin`), drops `dispersion` and
  `sticky` (they are account/session state, not model properties), then maps through
  `shared/modelRecommendation.ts::starsFromScore`: linear on `STAR_SCORE_FLOOR`=0.5 ..
  `STAR_SCORE_CEILING`=1 onto 1..5. Sanity check that the endpoints were not arbitrary: base factor
  weights sum to 1 in every strategy, so the reference score lands inside 0..1, and the mapping reads
  exactly strong=4 / balanced=3 / fast=2.
- Eligibility facts that never reach ranking (circuit, zero accounts, blocked this turn, `tight`
  quota band) still cost stars, but they cost **score** through `STAR_SCORE_STEP` — one star is the
  same quantity in both lenses. `no-credit` stays exempt (`isMoneyBlock`): a balance in USD/CNY has
  no exchange rate into stars.
- `routeMenu` feeds the projection the model-level readings it needs (`costBucket`, Bandit `live`
  from `aggregateBanditStats`, lazily over just the rows being emitted). Without `live` the stars and
  the ranking would diverge again: same tier, same latency, one model on a 24h losing streak.
- Consequences to keep: `starsFromScore` must stay monotonic (the page's "stars first" sort must be
  the same direction as dispatch), and the projection must keep excluding `dispersion`.

Clicking the Nth star overrides
it with a **manual** rating (gold fill vs the recommendation's muted fill); clicking the same manual
star again clears back to the system recommendation, hover/focus previews the pending value. The
manual write is a fourth wire, `routes:rate` (`RouteRateRequest { route, providerId, model, stars }`,
`0` = clear), persisted as `ModelRoute.modelRatings` (`RouteModelRating[]`, ref key + `stars`). It is
a **pure annotation**: it never enters ranking, never pins, and does not require the model to be in
the dispatchable pool right now - cooldown/quota are transient states and must not refuse a user's
recommendation. Overwrite matches the ref case-insensitively (same dedup rule as the manual refs);
an empty list normalizes to the key being absent. Read-side normalization drops invalid entries
(stars must be an integer `1..ROUTE_RATING_MAX_STARS`), write-side validation returns a readable
error instead of silently filtering. `routeMenu` projects the manual rating onto each row as `rating`
(omitted when unrated) plus `recommendedStars` on every row; the tray ignores both. The page updates
optimistically and re-reads on failure; a "星级优先 / Stars first" toggle sorts the **display** only
(stable, by displayed value = manual ?? system recommendation) and says so in its tooltip - routing
order stays the snapshot order. Since stars are a monotone image of the routing score, that display
order now agrees in direction with dispatch instead of contradicting it.

Tests: `tests/routes/recommend-model-stars.test.ts` (stars are the `starsFromScore` image of the
reference score — asserted against `scoreFactors` directly, plus monotonicity, the 4/3/2 endpoint
check, cost bucket, latency, eligibility penalties measured in `STAR_SCORE_STEP`, Bandit record and
clamp), `tests/routes/route-model-ratings.test.ts`
(normalize/check/whole-table write validation),
`tests/routes/model-scope-pin-circuit.test.ts` (menu projection, rating never reorders selection,
clear drops the key, recommendedStars present on unrated rows), `tests/ipc/routes-menu-wire.test.ts`
(the fourth channel, shape/range guards, overwrite-not-append, no pin side effects),
`tests/renderer/routes-console-surface.test.mjs` (the control, manual-vs-recommended display, the
shared star constant, display-only sort, locale slots).

### An empty pool: three causes, three answers (2026-11-13)

Live report after A shipped: `unexpected status 503 Service Unavailable: No available model for route
'codex-deepseek'`. The shape of the message said which branch fired - `chat.ts`'s empty-pool 503 has no
`details` unless `missing` is non-empty, while `autoExhaustedResponse` only exists when `attempts > 1`
and quotes the last account - so this was "the selection produced zero candidates", not "the chain ran
out". Under `single` that is easy to reach: the scoped list is the head model's accounts, and every
prune that removes one of them can remove all of them.

Three prunes could empty it, and none of them is a configuration fact:

1. **Cooldown.** `rankCandidates` dropped every `coolingUntil > now` candidate. When every account of
   the head model had just been refused upstream, the pool became `[]` and the client was told the route
   had no model. It now falls back to the **soonest-waking group** (`soonestCooling`): the turn pays at
   most one doomed upstream round trip and returns that upstream's own 429/402 with its `Retry-After`.
   Same discipline as "a circuit that condemns every model is disabled": a prune with no landing spot
   manufactures an empty pool.
2. **A transient block.** Quota windows (`rpm/rpd/tpm/tpd/monthly_exhausted`), a witnessed exhaustion
   mark (`quota-exhausted`), live credit (`no-credit`) and the account daily limit all reset by
   themselves. `collectCandidates` now records them as `TransientSkip[]`; when those are the *only*
   reasons the pool is empty, `AutoRouteDecision.transientUnavailable` carries
   `{ cause: 'quota' | 'daily_limit' | 'mixed', skipped, retryAfterSeconds }` and both routes project
   429 `model_temporarily_unavailable` + `Retry-After` (see §Public API Contract). The named-model path
   (no route matched) shares the projection: `loadBalancer.transientEmptyPoolSkips` re-walks the
   `getAvailableAccounts` filters with the same predicates, and chat/completions flip their 503
   `no_available_account` to the same 429 only when every exclusion is transient - disabled accounts,
   failure cooldowns and unknown names keep the 503, and the 429 writes a request-log row
   (`selectionRefusalEntry`) like the route path. `retryAfterSeconds`
   is derived where a fact exists - an exhaustion mark's `until` (30 min TTL when absent) or the next
   local midnight for a daily limit - and falls back to 60 s for window reasons, whose reset instant the
   local ledger does not track. When a pin refused the turn (`pinMiss` set) this projection stays
   `undefined`: the empty candidate list is the pin's doing, and its four dispositions carry their own
   cause and retry instant (see the pin section above) - unrelated models' windows must not answer for
   the pin.
3. **The daily limit never reset.** `Account.todayUsed` only ever went up: `resetDailyUsage()`'s comment
   said "should be called at midnight" and nothing in the tree called it, so `dailyLimit` behaved as a
   lifetime cap and an account that crossed it was pruned forever. The counter is now day-keyed
   (`todayUsedDay`, `shared/dailyUsage.ts`): `dailyUsageOf(account, now)` reads 0 when the key is not
   today (a missing key reads 0 - keeping the stale value *is* the permanent block), `nextDailyUsage`
   stamps the key when incrementing, and the console's "used today" cards read the same function. The
   reset is a derived quantity, not a timer: sleep, restart and timezone changes cannot skip it.

Config-emptied pools (`pool_strategy`, `manual_filter`) and capability mismatches keep the 503 +
`details.missing`: those are the two cases where the user really does have to change something.

4. **The request-time preflight (2026-11-14).** `chat.ts` runs two async preflights after `select()`:
   the channel worker's model-level rate limits and the pack service list. Both used to run *after* the
   `single` scope trim, so stripping the head left the turn with zero candidates - on 2026-11-14 the
   `daily` route answered 27 `503 no_available_model` in three bursts while 51 other models in the pool
   were never dispatched (`OpenCode / Big Pickle`'s free daily quota was spent until 00:00 UTC).
   Two things changed:
   - the rate-limit reading is **mirrored** into `accountChannelManager.rateLimitMarks` (written by
     `modelRateLimits()` on every successful read, keyed `(channel, model) -> resetAtMs`, cleared with
     `clearRateLimitCache`), and `collectCandidates` reads it **before ranking**, so a rate-limited model
     never becomes the head. It joins `TRANSIENT_SKIP_REASONS` as `rate_limited`; `summarizeTransientSkips`
     takes its `until` as the unlock instant and the cause is `'rate_limit'`;
   - when a preflight strip does empty the turn, the route **re-selects** with those models excluded
     (`autoRouter.select(..., excludeModels)`, bounded at `MAX_PREFLIGHT_RESEELECTS` = 3). No upstream
     request has been sent yet, so this is still one model per turn. A pin (`pin` set on the decision) is
     never overridden by that re-selection: it answers 429 `model_temporarily_unavailable` with
     `cause: 'rate_limit'` instead. Only a strip that is entirely rate-limit caused projects the 429; a
     permanent strip keeps the 503.

   The refusal row also carries `providerId` / `providerName` / `actualModel` of the stripped model
   (`refusalAttribution`), so the row names what emptied the pool. Capacity failures are still excluded
   from the Bandit capability axis by ruling - this is diagnostic traceability, not a score change.
   Tests: `tests/routes/channel-rate-limit-reselect.test.ts`.

5. **A capacity refusal the preflight could not see (2026-11-14).** The worker's `model.rateLimits`
   does not cover every exhausted class - OpenCode's anonymous `free_usage_limit` only shows up as a
   429 when the request is dispatched. With `single` scope that refusal ended the turn. `chat.ts` now
   treats a **zero-output capacity failure** (`isZeroOutputCapacityFailure`: no stream, no
   `localAdmissionRejected`, status 402/429 or the narrow quota wording) as "the turn has not started"
   and re-selects with the tried models excluded (`MAX_CAPACITY_MODEL_SWITCHES` = 2 extra hops),
   replaying the same request before a byte reaches the client. A pin is never overridden this way.
   When the whole pool is out this way the existing `autoExhaustedResponse` still answers
   503 `no_available_model` + `Retry-After` (429 is terminal in clients such as Codex), and the
   tried models are named in `skipped` as `quota-exhausted`.

**A refused selection leaves a row.** Neither empty-pool answer (429 or 503) reaches a provider, and
until 2026-11-13 neither wrote anything: a client quoting one line of 503 was the whole evidence, and
the log panel showed no failure at all while the retained window held zero rows for that class. Both
branches now write a row through `selectionRefusalEntry` (`rejectionLog.ts`) carrying the `requestId`
the response already sets, `errorCode` / `errorType`, and the **same `auto` block a served row gets**
(`route`, `chainLength: 0`, `skipped` / `skippedMore`, `modelScope`) - `autoLogRecord` remains the one
authority for that block, so the refusal row cannot drift from the served row. The 503 body also
carries `details.skipped` when `missing` is empty: a pool emptied by prunes that name no capability
has no other explanation, and `X-ModelPort-Auto-Skipped` (capped at `AUTO_SKIPPED_REPORT_LIMIT` = 8,
now folded identically on the completions entry) is invisible to clients that only quote the message.
Rows for refusals count in `recordRequestInStats` exactly as the `route_disabled` row already did.

Tests: `tests/proxy/transient-empty-pool.test.ts` (an exhaustion mark's `until` becomes `Retry-After`;
a daily limit reports `daily_limit` and the account re-enters the pool once its day key rolls over),
`tests/routes/transient-empty-pool-http.test.ts` (both entries answer 429 + `Retry-After` +
`model_temporarily_unavailable`, and forward again after the rollover), `tests/shared/daily-usage.test.ts`
(day-key arithmetic), `tests/proxy/autoRouting.test.ts` (the all-cooling fallback keeps the soonest group
and still drops cooling accounts when a warm one exists).

### AIMD admission, the exhausted chain, and the cooldown tiers (2026-11-16)

Numbers live here rather than in `AGENTS.md`; every one of them was read off the code
(`accountRuntime.ts`, `failover.ts`) rather than recalled.

- **AIMD is per `(account, model)`**, `DEFAULT_MODEL_CONCURRENCY` = 4, clamped to
  `MIN_MODEL_CONCURRENCY` = 2 .. `MAX_MODEL_CONCURRENCY` = 16. The floor is 2, not 1, on purpose: a
  multiplicative drop to 1 lets one slow first-token stream own the only slot and 429 every other
  request for that model locally (measured 2026-11-11, the codearts 429 storm - four 502s in 23 s
  drove 4→2→1 and then 57-102 s fake-hang streams took turns). Shrinking is multiplicative on
  429/timeout/5xx with `DECREASE_COOLDOWN_MS` = 30 s between drops, so one outage wave drops once.
  Growth is additive: `INCREASE_STREAK` = 5 clean successes after `INCREASE_COOLDOWN_MS` = 30 s
  quiet. A local rejection is 429 `local_concurrency_limit` - failover, and never an account
  penalty (the account did nothing wrong; our own slot was full).
- **Exhausted chain = exactly one internal wait.** `planRecoveryWaitMs` =
  `min(remaining clock, upstream unlock, 15 s)`, default 5 s, taken after `endAttempt` so the wait
  holds no AIMD slot. Arrears / not-subscribed are out of the chain entirely, and so is anything
  `permanentRefusalCooldownMs` classifies: re-walking a permanent refusal only pays it twice.
- **Cooldown tiers.** Account 15 s → 2 min; per `(account, model)` 429 60 s → 10 min; credential
  5 → 30 min. Two terminal tiers are maxed with the exponential *and* with the upstream
  `Retry-After`: `PERMANENT_REFUSAL_COOLDOWN_MS` = 6 h for payment/subscription refusals (402, or
  the payment/subscription wording in `failover.ts`) and `QUOTA_WINDOW_COOLDOWN_MS` = 1 h for
  quota-window exhaustion (`free_usage_limit`, daily limit, all channels throttled). The classifier
  is narrow on purpose and never matches a bare 429, a bare "rate limit", or "for your
  subscription tier" - those are throughput facts, not verdicts about the account.
- **Client-facing `Retry-After` is capped; the account cooldown is not.** They are two different
  quantities. `coolingUntil` keeps the upstream's own reset instant - a `weekly usage quota` message
  legitimately parks an account for days, and shortening it only sends real requests into the same
  wall. `Retry-After` is only "come back and ask again", and clients read it literally: live
  2026-11-18 Codex logged `retrying sampling request (1/5 in 401893.998 s)`, spent its whole retry
  budget waiting, and the turn was dead for 4.65 days. Every client-visible value goes through
  `capClientRetryAfterSeconds` / `capRetryAfterHeader` (`CLIENT_RETRY_AFTER_CAP_SECONDS` = 5 min, the
  same order as the silent-channel window's upper bound). A capped client returns, the router
  re-decides, and a pin still cooling is pruned at candidate selection with no upstream call. The
  body's `retry_after_seconds` and `X-ModelPort-Pin: ...;retry=<s>` carry the same capped number
  (tests assert the header and the body agree). The raw upstream instant stays visible in the
  account's `coolingUntil` / `routes:preview`, which is where diagnosis belongs.

### Silent single-candidate channel: fast-fail before dispatch (2026-11-16)

Two consecutive first-block timeouts (504 carrying `FIRST_BLOCK_TIMEOUT_CODE`) with no success in
10 min arm a 60 s → 5 min window per `(account, model)` (`accountRuntime.recordFirstBlockTimeout` /
`silentChannel`). A success - or a channel pool/credential change - clears it. Slow-but-alive channels
(a success between the 504s) never trip: "slow" is not the predicate, "never succeeds" is.

The window was originally read only by the chat named-model lane. The auto/pin lane kept dispatching
into it: live 2026-11-15 18:49-19:07 UTC, routes `stable`/`daily` pinned `loomy/GLM-5.3-Flash`, ten
requests each burned 20-23 s on a first-block timeout against the same silent channel, ~19 min of
guaranteed-failure round trips while the window was already armed. `forwardFirstReachable` now
consults `silentChannel` for every candidate **before** `planAttemptDeadline`: a hit synthesizes 503
`first_block_silent_skip` + `Retry-After` (the window's remaining time) without dispatching, without
an account penalty (the window is the punishment), and fails over to the next candidate; a sole
candidate answers the client in milliseconds with the pin held. The recovery wait
(`planRecoveryWaitMs`) is skipped when the last failure is a silent skip - waiting 5 s only re-hits
the same 60 s-5 min window. The completions named lane carried the same gap (chat had the check,
completions did not) and now mirrors it; the messages/responses lanes relay through loopback chat and
inherit the coverage.

Tests: `tests/proxy/forward-retry-status.test.ts` pins the machine code, the real-traffic-only
accounting and every dispatch-lane call site (both named entries, auto/pin via
`forwardFirstReachable`, recovery-round exclusion).

### In-place retries stop when the pack says the request cannot be served (2026-11-16)

A channel pack can wrap a machine code in a 502 and still be telling the truth about the *request*:
`INVALID_REQUEST`, `UNSUPPORTED_CONTENT`, `MISSING_CREDENTIAL` and `AUTH` are not transport noise, they
mean this body will never be accepted by that entry. `isDeterministicChannelRejection` classifies them,
and the retry loop treats a hit as terminal **for that target**: no second attempt against the same
entry, no AIMD drop, no cooldown - the account did nothing wrong. Switching to a *different* candidate
stays allowed, because another provider may well accept the same body. The distinction matters because
the outer status is 502: reading status alone would burn the whole retry budget on a request no attempt
can fix.

### Fallback-served prose-only stop (2026-11-13, the seventh degraded class)

`codex-deepseek` kept stopping mid-task while the client reported no error. Row
`chatcmpl-mwdt3j2s-d8em3q` is the shape: the sticky anchor held `minimax/MiniMax-M3.1-Flash`, that
candidate produced no first block inside the lowered first-round slice (504, `budgetElapsedMs` 1643,
`attemptDeadlineMs` 20000), the pool advanced to `loomy/spark-x2.6`, and the substitute spent 29 067 ms to
the first token and then returned **35 characters of prose, zero `tool_calls` deltas,
`finish_reason=stop`** - "我先看最近几次提交的改动面——新代码最容易藏缺陷。". The client treats a `stop`
with no calls as a finished turn, so the task ends there while the gateway records a success.

None of the six earlier classes catches it: content > 0 (not the empty turn), one line (the dedup ratio
says `notJudged: too_short`), the last character is `。` not `：` (not the announced stop), the client sent
no cap, and `codex-deepseek`'s pool produced no `latencyGateMs` reading for that request.

`streamOutcomePolicy.ts::isProseOnlyStopAfterStream` is deliberately **not** a judgement on the prose. A
one-line answer with no tool call is exactly what a healthy finish looks like, so judging it on its own
would penalise every normal turn. What carries information is that **the first choice failed**: the pool was
never really sampled. The predicate therefore fires only when `auto.attempts > 1` - `settleSticky` passes
`autoAttempts > 1` as the fourth argument - and it lifts only the anchor: no AIMD reading, no Bandit
sample, no account cooldown or failure. Turning the anchor over once re-ranks the next turn; if the
substitute really was the best answer, it wins the ranking again.

Tests: `tests/proxy/sticky-revoke-policy.test.ts` pins the live row shape in both directions
(`servedByFallback` true revokes, false does not) plus the four-part conjunction controls (zero content is
class ③, tool deltas disqualify, tools not offered disqualify, `client_gone` disqualifies, no reading
disqualifies); `tests/renderer/repetition-guard-wiring.test.mjs` pins the call site's fourth argument and
the policy term.

### Synthesized incomplete step (2026-11-13, the eighth degraded class)

The user reported `codex-deepseek` "always" triggering
`Incomplete response returned, reason: max_output_tokens` in Codex. Two readings killed the stated
cause: every `codex-deepseek` row carries **no `maxTokens`** (the client never set a cap), and the
frequency is 1 turn in 61 across both Codex histories, not "always". The cap story was never true.

**The real mechanism is in the channel pack.** `vendor/channel-pack/src/openai-compat.ts` reused DSH's
`{kind: 'max-tokens'}` as a generic "this step is incomplete, re-run it" signal for seven conditions
that have nothing to do with an output cap: tool-arg JSON truncated, required args arriving empty, an
unnamed tool call dropped, the connection cut before any `stop_reason`, tool chunks announced but never
finished, prose cut by an upstream stop string, and a reasoning loop. `openai-gateway/stream.ts` mapped
that kind to `finish_reason: 'length'`, `shared/responsesInbound.ts::statusOf` turned it into
`response.incomplete` + `incomplete_details: {reason: 'max_output_tokens'}`, and Codex ended the turn
with a token-limit message that named a limit nobody set. DSH's remedy ("let the harness retry the
step") cannot run here: `src/main/channelPack/worker.ts:343-350` streams exactly once and ModelPort has
no harness.

**The fix keeps DSH's vocabulary and adds a cause.** `sse.ts` exports `incompleteStep(cause)` returning
`{kind: 'max-tokens', incompleteCause}` - seven causes, one label each - and every producer that used
to collapse the OR now labels: `openai-compat.ts`, `buddy-adapter.ts`, `lobsterai-adapter.ts`,
`trae-adapter.ts`, `llm-adapter.ts`, `minimax-messages.ts`. `gemini-messages.ts` and `zcode-anthropic.ts`
keep the plain kind because those are genuine upstream `MAX_TOKENS`. At the projection boundary
`openai-gateway/stream.ts::incompleteStepError` turns a *labeled* reason into a 502
`data: {"error": {code: "incomplete_step", ...}}` frame before `state.finishReason` is written, so an
unlabeled `length` (a real cap) still projects as `finish_reason: 'length'` and nothing else changes.
The Responses lane renders that frame as `response.failed` with `response.error.code`, which is the
gateway's existing post-stream failure contract rather than a fabricated token.

**Routing consequence.** `streamOutcomePolicy.ts::modelQualityDegradation` gained a fifth vote
(`'incomplete-step'`, read from the SSE error code in `routes/chat.ts`), so class ⑧ trips the **model**
circuit - the only between-turn switching channel under 架构 A. `accountRuntime.ts::recordStreamOutcome`
gained `modelQuality`, which keeps an `endReason: 'error'` outcome with a model-quality cause out of the
congestion path: AIMD does not shrink (the account answered; the model did not finish), but the success
streak resets. Before this, the only judge that noticed was class ⑤, and it read the synthesized
`length` as an upstream output cap: the anchor got revoked and the row scored as a degraded success,
while the model that could not finish the job took no ticket at all.

**What this does not cover.** (1) No step-level retry exists, so a dropped tool batch still costs the
turn - the fix makes the next turn start elsewhere and makes the message truthful, it does not recover
the current one. (2) Failover only happens when the error frame is the *first* frame (`probeSseHead`);
once prose has streamed, the client sees `response.failed` mid-turn. Whether Codex auto-retries on
`response.failed` was not verifiable from the shipped binary and is deliberately not claimed. (3) The
pack's own Responses projector (`openai-gateway/responses.ts:666`) still maps the kind to `length`;
ModelPort's worker imports only `toOpenAiSse` / `collectOpenAiCompletion`, so that path is unreachable
from this product and was left alone rather than patched blind. (4) The **non-streaming** leg of the same
pack throws `OpenAiGatewayError(502, code: 'incomplete_step')` (`worker.ts` → `bridge.ts:310`
`ChannelBridgeError`), and that leg is recorded by the attempt-outcome path, where `isCongestionFailure`
reads a bare 502 as account congestion and shrinks AIMD. The `modelQuality` bypass exists only on the
streaming settle path - extending it means editing `forwarder.ts` / `failover.ts`, which were mid-rewrite
by another session at the time of this change.

### OpenCode: three lanes, one shipped

"OpenCode" names three unrelated things in this repo; only the third is live.

- **Retired 2026-11-01 - the builtin `opencode` provider (local runtime).** It spawned
  `opencode-ai@1.19.4` (npx fallback) and drove its loopback HTTP/SSE server. The subsystem is
  gone: `src/main/opencode/`, `providers/builtin/opencode.ts`, `proxy/adapters/opencode.ts`, the
  `providerForwarders` entry, the `runtimeModels` flag, the `runtime` branch of
  `modelListSource`, the endpoint-policy runtime exemption, the `opencode` entry in the tool-profile
  registry (that whole subsystem went on 2026-11-03 - see §Tool Calling), and the `opencode:*`
  capability-probe IPC slice. Why: the free
  lane validates the **client shape** (`User-Agent: opencode/<channel>/<version>/<client>` with
  major >= 2; a 1.x client is rejected with `403 FreeTierError`), while the npm `opencode-ai`
  line is frozen at 1.19.5 (zero 2.x versions) and `opencode.ai/install` refuses to install 2.x
  - so the runtime this app could distribute can never be a client the server accepts. Every
  envelope / `permission` / `invalid`-tool finding that used to be documented here was read off
  1.19.4 line by line and is **not** re-verified against 2.x (whose `packages/opencode/src/server`
  no longer even exists); git history has them.
- **Aggregate entries `opencode_zen` (`/zen/v1`) and `opencode_go` (`/zen/go/v1`)** - keyed HTTP,
  unrelated to the runtime, unchanged.
- **The account channel `opencode`** (see "Account Channels") - the channel pack's own v2-shaped
  lane at `https://opencode.ai/inference`: anonymous slots need no credential, a pasted key
  unlocks paid models, and each account can carry its own exit proxy because the free lane is
  capped per source IP. Probe 2026-11-01 from this machine: `GET /inference/v1/models` -> 200,
  `POST /inference/v1/chat/completions` -> `429 FreeUsageLimitError` + `retry-after`. The 403/429
  split is the whole diagnosis: 403 means the client shape was rejected, 429 means the shape
  passed and this exit IP's anonymous allowance is spent. Onboarding the lane makes OpenCode
  reachable and honestly labelled, not immediately usable.

### IPC Communication
All main-renderer communication uses IPC channels defined in `src/main/ipc/channels.ts`. The naming convention is `domain:action` (e.g., `proxy:start`, `accounts:add`).

### Tool Calling (native passthrough only)

`tools` / `tool_choice` / `parallel_tool_calls` travel as the client sent them: `buildRequestBody`
whitelists all three (after `sanitizeChatToolDefinitions` drops unusable definitions, e.g. Codex's
empty-name placeholders), and the reply is forwarded as-is - upstream produces the `tool_calls`, the
client executes them and sends the results back. Nothing in the gateway rewrites either side.

**A Responses-side `type:'namespace'` group is expanded, not dropped** (`responsesInbound.ts`,
2026-11-20). Codex 0.169 sends `codex_app` / `multi_agent_v1` with their children nested (22 tools
under `codex_app`: worktrees, projects, threads, artifacts, sidebar preferences). Chat has no
namespace layer, so the children are sent as ordinary functions named
`mcp__<namespace>__<child>` - the shape the client's own router accepts (its `core/src/tools/router.rs`
carries four spellings, `app`/`apps` crossed with `__`/`_` separators, so this one dispatches).
Evidence for why dropping the group was wrong: the previous commit discarded it whole, the model
then called the bare group name 19 times and every call came back `unsupported call:
mcp__codex_app` / `unsupported call: codex_app` (verified in the 2026-11-18 rollouts), and once the
tool set was effectively empty the model started inventing call syntax - `<tool_call>{...}` in chat
and DSML markup in Responses. Children without `parameters` get an empty object schema so strict
upstreams do not reject the whole request. Expansion is reported per request in
`X-ModelPort-Tools-Expanded: <count>(<namespaces>)`.

Still dropped, honestly: unnamed hosted tools (`type:'web_search'`, `file_search`) - chat only has
the empty name left, which `sanitizeChatToolDefinitions` would delete anyway - reported in
`X-ModelPort-Tools-Dropped` as `<type>`. Name extraction for that judgement reads `name` **or**
`function.name`, because responses keeps the name at the top level while chat nests it; the
top-level-only check mislabelled working chat-shape functions as dropped
(`X-ModelPort-Tools-Dropped: function`, reproduced 2026-11-20).

When every declared tool is dropped the request carries no `tools` and no `tool_choice` - an
`auto`/`required` choice over an empty tool set is just a 400 waiting to happen - and that state is
now visible instead of silent: `X-ModelPort-Tools-Empty: 1` plus a warn log line
("客户端声明了工具但一条都没送到上游"). No placeholder tool is invented to paper over it: a
fabricated definition is the gateway writing on the client's behalf.

**Illegal tool names are renamed on the way out and restored on the way back** (`shared/toolNameSafety.ts`,
2026-11-20). MCP servers routinely use dots and slashes - `filesystem.read_file`, `shell/run` - which
the MCP spec allows but every OpenAI-compatible upstream rejects: reproduced live against WorkBuddy,
`{"message":"buddy: 工具名称不规范，请新建任务重试 the tool name is invalid or duplicated"}` with HTTP
400. The blast radius is the whole request: one illegal name means **no tool reaches the model**, and
an empty tool set is exactly the state where the model starts inventing call syntax. The gateway now
replaces every character outside `[A-Za-z0-9_-]` with `_`, truncates to 64 (OpenAI's limit; DeepSeek
allows 128 but the same character set), and resolves collisions by appending `_2`, `_3` so the mapping
stays one-to-one. The rename is a pure function of the name, so the same client always gets the same
safe name. On the response side the reverse mapping is applied before audit and pruning
(`createToolNameRestoreTap` for streams, `restoreToolNamesInBody` for one-shot bodies), so the client
gets back **its own** name and its dispatcher still matches; names the model invented are not in the
mapping and pass through untouched, where the existing undeclared-name audit reports them. Each rename
is logged once per request with up to 12 entries. Legal names - including the expanded
`mcp__<namespace>__<child>` form - are byte-identical to before, so providers that never saw this
defect are unaffected.

Since 2026-11-04 there is one observation-only exception on this path. When a request declared at
least one tool and the reply carries a `tool_calls[].function.name` outside that declared set,
`routes/chat.ts` writes a `warn` app-log line (serving model, offending names, up to 12 declared
names, `request_id`) through `utils/undeclaredToolNameAudit.ts`. It never validates, drops or
rewrites a byte - the client receives exactly what upstream produced. The line exists because the
request log does not record tool names, so a client-side `Model generated invalid tool call: <name>`
was otherwise indistinguishable from a gateway truncation. One line per `(model, name)` per 5
minutes, so a client retry loop cannot flood the app log. `/v1/messages` and `/v1/responses` need no
hook of their own: both translate inbound tools into chat `function` definitions (names kept verbatim)
and loop back through this same route, so one check covers all three entry points. `/v1/completions`
bypasses the chat route but has no `tool_calls` in its response shape, so it is out of scope.

The managed layer that used to render tool descriptions into a `system` turn and parse text replies
back into `tool_calls` (`src/main/proxy/toolCalling/`, `src/shared/toolCalling.ts`,
`config.toolCallingConfig`, `ToolCallingPanel`, `POST /v1/management/tool-calling/smoke`) was retired
on 2026-11-03 together with the ruling in §Gateway-Authored Text Reaching the Model. What covered the
"model behind this channel has no tools" case was never the prompt: `autoRouting::buildRequestProfile`
sets `needsTools` from the inbound `tools` array and `hardFilterFailure` drops candidates whose
capability says `tools: 'no'`; when every candidate says `no`, the 503 states `missing: ['tools']`.
`services/promptInjectionService.ts` and `proxy/prompt/` mentioned by older revisions of this
document no longer exist.

### Session Management Flow
Context continuity travels in the request itself: the forwarder hands the client's message history
to the provider adapter, which maps it onto that provider's conversation primitives. There is no
server-side session table: the `sessionManager.ts` store-backed table, its 60s sweeper, the
`session:*` IPC channels and the delete-after-chat switch were removed on 2026-11-11. Nothing had
populated the table for years, so the switch never had an effect - `data.json` no longer carries a
`sessions` key and `config.sessionConfig` is stripped on read. `/v1/management/sessions` still
answers 501, now for the same reason the code does: the concept does not exist.
A `sessions` key left behind in a pre-1.8.3 `data.json` is dropped on the next start
(`store.ts::dropRetiredTopLevelKeys` over `keyMigration.ts::retiredTopLevelKeys`).

### Main-Process Console Output
Neither packaged host has a terminal, so a bare `console.error` is a stream nobody reads. Both
install one bridge - `shared/logging/consoleBridge.ts`, which keeps the original console call and
hands a redacted, truncated copy to the sink its host injects:

- the gateway (`gateway/bootstrap.ts`) sends it to `storeManager.addLog`, so it lands in the app
  log the UI shows and a diagnostic bundle exports;
- the console app (`src/shell/consoleLogSink.ts`) appends NDJSON to `<userData>/logs/console.ndjson`,
  capped at 2 MB with one rotated sibling, because the console owns no gateway store and
  `tests/build/shell-entries.test.ts` fences it out of `src/main` imports.

The bridge lives under `shared/` for exactly that reason, as `shared/certificateTrust.ts` does. Two
rules follow from it: a sink reports its own failures on `process.stderr` and never through
`console.*` (that is a self-sustaining loop - `appLogs/manager.ts` and the shell sink both do this),
and only `error`/`warn` are captured, because `info`-level console output is startup narration and
would flush the log list.

## Public API Contract

- Auth is fail-closed: once any enabled API key exists, `/v1/*` always requires it
  (`Authorization: Bearer` or `X-API-Key`; `?api_key=` is no longer read, and comparison is a
  constant-time digest compare). With no key configured the server only binds a loopback host
  (`127.0.0.1` / `::1` / `localhost`) and `start()` refuses anything else; CORS `*` is sent only in
  that key-less loopback mode.
- A request with **no key at all** keeps its 401 `missing_api_key` body and request-log row, but
  is logged with `kind: 'probe'` and excluded from request/success statistics: it is a client that
  has not been configured yet, not a failed served request. An explicitly wrong key stays
  `invalid_api_key` and remains in the error count. `GET /health` is the keyless liveness probe
  the console's TLS handshake check uses, so opening the certificate panel does not generate a
  keyless `/v1/models` rejection.
- Config writes validate `apiKeys`, `proxyHost`; `/v1/management/proxy/start` and
  `/restart` reject non-loopback hosts with `invalid_host`.
- Errors use OpenAI shapes: 401/403 → `authentication_error`, 429 → `rate_limit_error` plus
  `Retry-After` (and the account is penalised), other 4xx → `invalid_request_error`, 5xx →
  `api_error`. A failure after the stream started is an `data: {"error": ...}` frame, never
  assistant text, and every stream carries exactly one `[DONE]`.
- **An empty candidate pool names its cause.** Configuration pruning (`pool_strategy`,
  `manual_filter`) and capability mismatch are 503 `no_available_model` with `details.missing`.
  A pool emptied only by self-resetting state is 429 `model_temporarily_unavailable` with
  `Retry-After` and `details: { cause, skipped, retry_after_seconds }` - retryable, and it makes no
  upstream call while it holds. Cooldown pruning never empties the pool (see §An empty pool).
  `no_available_model` with a 503 therefore always means "change a setting", never "wait".
- **A provider's own content-policy refusal is forwarded, never rewritten or routed around.** Bailian
  answers a request whose image it refuses with 400 `data_inspection_failed` and `[Input image [0]
  data may contain inappropriate content.]` (measured 2026-11-07: six rows on
  `bailian_token_plan/deepseek-v4.1-flash`, 3.5-5.6 s each, the client retrying the same turn). The
  upstream status, `type`, `code` and message reach the client untouched
  (`errorMapping.ts::mapForwardFailure`; pinned by `tests/proxy/error-fidelity.test.ts`), and this
  class is deliberately **not** in the failover exceptions: switching provider would reroute the
  user's bytes around a moderation verdict this gateway is not entitled to overrule, and the next
  candidate receives the same picture. What the gateway *can* decide is which models may see an
  image at all - that is the existing `needsVision` hard filter (`autoRouting.ts::hardFilterFailure`
  drops a candidate whose `vision` is not `'yes'`), which never applies to a request naming one
  model directly.
- `usage` is `null` unless the upstream reported real token counts; it is never fabricated.
- History trimming never empties the history: `TokenLimitStrategy` always keeps the newest
  non-system message. Shipping `messages: []` is not "compression" - the account-channel gateway
  rejects it with `messages must be a non-empty array`, which reads to the client as "you sent no
  messages" rather than "your message was too long" (reproduced live 2026-11-01 at `maxTokens: 8000`:
  24 000 chars 200, 26 000 chars 400). **Keeping it is not the same as keeping it whole** (2026-11-16
  ruling): a newest message that alone exceeds `maxTokens` is *truncated to its budget* with a
  retrievable pointer to the dropped tail (`truncateToBudget`), never forwarded verbatim. Verbatim was
  the old shape and it made the cap advisory - one tool result (a file read, a search) carried a live
  agent request to 125,024 tokens against a 65,536 cap, 1.9x, while the log claimed a successful trim.
  Three further repairs keep the cap a hard constraint rather than a target: the tool-group widening
  and task rescue run against a **copy** of the non-system array (re-slicing the original silently
  reverted a truncation), rescued task statements are fitted to `taskReserve` (a 30,000-token
  `AGENTS.md` first turn otherwise sailed past an 8,000 cap), and `enforceHardCap` halves the largest
  message until the measured total fits when the accounting disagrees with measurement. Truncation is
  re-entrant (`parseTruncationMarker`) so that last repair can still bind, and it reuses the original
  hash so the pointer keeps describing the real original. `estimateTokens` prices CJK at 1.5
  chars/token and everything else at 3 (`countCjkChars`, the same calibrated table the compression
  estimator uses): a flat `/3` under-counted Chinese by ~2x, which is the arithmetic behind the
  125,024-vs-65,536 gap.
- **A cap the system block alone exceeds is unreachable, and the degenerate branch must say so
  instead of spending the conversation.** When `availableTokens <= 0` the newest message used to be
  budgeted at that *negative* balance, so it was cut to `MIN_KEPT_TOKENS` (64) - a stub. With an
  untouchable system block (`maxSystemTokensByProvider` unset) no cut can reach `maxTokens` anyway,
  so that branch bought nothing and cost everything: live 2026-11-16, a Claude Code session whose own
  system prompt measured ~65,880 tokens against a 65,536 cap forwarded `"客\n… [626 of 627 chars
  dropped to fit the context budget. …]"` with **no conversation history at all**, every turn, and
  the client reported it as "the model keeps flipping between Chinese and English". Two rules now:
  the newest message is budgeted at `maxTokens` (a normal instruction passes through whole; a turn
  that is itself huge is still bounded), and both `taskReserve` and `enforceHardCap`/`keepToolGroupAndTask`
  run only when the cap is reachable (`systemBudget !== undefined || systemTokens < maxTokens`).
  `trimmed` stays `false` in the unreachable case, so the forwarder does not adopt a no-op. The cap
  being unreachable is a **configuration** fact, not a trimming bug: `glm-5.3-flash` advertises a
  1,000,000-token window while `maxTokensByProvider.volcengine_ark_agent_plan` was 65,536 and the
  client's own prompt alone was 65,880. The real repair is the budget source below, not another
  number in that table; do not re-introduce the stub.
- **The trim budget belongs to the model, not to the provider (2026-11-16).**
  `resolveTrimBudget(config, providerId, declaredContextWindow)` reads, in order: the serving
  model's own declared window → `contextWindowTier` (`200k` / `400k` / `1m`, the Qoder-style
  three-tier selector in 上下文管理) → `maxTokensByProvider[providerId]` → `maxTokens`. It is
  deliberately **not** a `min()`: a per-provider number is structurally wrong for a gateway whose
  routes may point at any model, because one provider serves a 128K and a 1M model at the same
  time — stacking the channel value on top of the model window would reproduce the very defect
  above. The tier exists because `volcengine_ark_agent_plan` and `bailian` carry empty
  `modelCapabilities` (the aggregate catalogue is generated and does not annotate windows), so for
  those there is no model annotation to prefer.
- **Only four layers count as "this model's declaration".** `modelTrimWindow.ts::declaredContextWindowOf`
  resolves the display name (catalogue first, `modelMappings` reverse lookup second) and then reads
  manual marks > provider-synced record > aggregate official table > probe. The result goes through
  `advertisedContextTokens`, the same gate the client-facing `context_window` uses, so static table
  rows and family rules (`glm-5.3` → 128000) are excluded — they are transcriptions of similar
  models, and pricing a 1M model at 128K is the same defect from another source. No evidence means
  `undefined`, which hands the decision to the tier; the function never guesses a number.
  `/v1/models` follows the same rule, and a **pinned** route advertises its pinned model's own
  window (`floorOfPool` in `autoRouter.ts`), not the pool minimum: once pinned the route only ever
  dispatches that model, so the pool floor would make the client summarize a 1M session at a 128K
  sibling's threshold. If the pin is not in the pool (`pin_stale`) the route dispatches nothing, so
  the pool floor stays the honest number there.
- **A cost target is a different number from the window, and it may never make a request
  unserviceable (2026-11-16).** Once the budget came from the model, the per-provider cap stopped
  binding — `trae` has 30 of 32 models declaring ≥65,536, the largest 1M — so its prompt volume
  could grow 15x. That 65,536 was never a window claim: trae bills credits by prompt volume and gets
  no prefix cache, so it was a **spending** decision. `TokenLimitConfig.costBudgetByProvider` now
  carries spending, resolved per provider into the internal `costBudget`, and it is consulted only
  through `TokenLimitStrategy::budgetFor`, which can only *tighten* the window. The invariant that
  keeps it honest: a target below `system + taskReserve + MIN_SERVICEABLE_TAIL_TOKENS` (256, i.e.
  four `MIN_KEPT_TOKENS`) cannot be met by any legal trim, so it is **declined** — the window wins,
  every byte is kept, and a warning names the target. Honouring it literally is exactly the
  unreachable-cap branch that threw the conversation away every turn, so the cost gate cannot reach
  that branch at all: `availableTokens <= 0` there always means the *window* is too small. There is
  no global cost fallback on purpose — `maxTokens` ships as 4000, and reading that as a spending
  target would truncate every annotated model to 4000 tokens. Configured in 上下文管理 as one
  `channel: tokens` line per channel; the renderer keeps it in a separate state field from the tier
  so an edit can never rewrite `maxTokens`.
- **A channel that has never produced a first block gets a narrowed *window*, not a cost target
  (2026-11-18).** Codex sends its whole conversation when its own catalogue carries no window, and
  the live failure was one ~380k-token request to `loomy/GLM-5.3-Flash` timing out nineteen times
  before a single byte (`first_block_timeout`). That path cannot be fixed with
  `costBudgetByProvider`: a target that does not fit is declined and the window wins, which is
  exactly "no tightening". So `forwarder.ts` asks
  `accountRuntime.firstBlockTimeoutSeen(account.id, actualModel)` and, when true, feeds
  `min(declaredWindow ?? PREFILL_SAFE_WINDOW_TOKENS, PREFILL_SAFE_WINDOW_TOKENS)` as the **window**.
  The number is measured, not picked: on 2026-11-18 the largest successful input estimate in the
  whole request log was 106,826 tokens and no ≥200k request succeeded, so 100,000 × the client's
  95% compaction point sits just under the observed ceiling. `min`, never replace - a model that
  already declares less must not be widened. One success clears the flag (`clearSilent`), because
  passing proves the size works; and it only applies where trimming runs at all
  (`contextManagement.channelIds`).
- **`trimmed` means "the bytes changed", not "fewer messages".** `ContextProcessResult.changed`
  is what the forwarder adopts (`if (processResult.changed)`); deriving it from `finalCount !==
  originalCount` threw away every truncation, because a truncation keeps the count and rewrites one
  message. `StrategyResult.rewrote` says which kind it was (surfaced in the log as
  `content truncated`), so a reader can tell a dropped turn from a shortened one.
- **The system block is trimmed only when a provider names a cap for it**
  (`TokenLimitConfig.maxSystemTokensByProvider`, resolved per `providerId` into the internal
  `systemMaxTokens`). Cutting the client's own prompt is a stronger act than dropping old turns, so
  absent = one byte untouched, and `enforceHardCap` will not touch a system message either. Measured
  on that same 125,024-token request: the system block was ~45,239 tokens (36.2%) and one tool result
  ~66,005, so the system block is large but not the bulk - it is opt-in rather than the default fix,
  and on a plan endpoint whose prefix cache carries no discount it is re-bought at full price every
  turn, which is the reason the switch exists at all. A stored `systemMaxTokens` is stripped by
  `normalizeContextManagementConfig` (it is a resolved value, not configuration state), which is why
  `createContextManagementService` resolves the per-provider override itself.
- **The first user turn is not necessarily the task.** `keepToolGroupAndTask` used to rescue the
  first non-system `user` message when the window stopped covering it, which is the question in a
  chat client but is `AGENTS.md` in Codex: the app injects the rulebook as the first user turn, so a
  mid-turn window made of tool traffic got `AGENTS.md` prepended and the current instruction dropped -
  the model answered "AGENTS.md instructions loaded … what would you like me to work on?", the turn
  closed, and the client showed a completed turn that had done nothing (2026-11-13, `codex-deepseek`
  on the only trimmed lane, `trae`; three occurrences in one session). Trimming is also
  message-counted, so ~20 tool calls fill a 40-message window. The repair now keeps the first user
  turn **and**, when the window itself carries no user message, the newest user turn before it;
  `TokenLimitStrategy.taskReserve` reserves for both. `channelIds` still decides who may be trimmed -
  turning trimming off for a provider remains the blunt alternative, not the fix.
- Built-in providers silently drop `response_format`, `stream_options`, `logit_bias`, `seed`,
  `max_tokens`, `top_p`, `stop`, `frequency_penalty` and `presence_penalty` in
  `proxy/parameterPolicy.ts`, because OpenAI-compatible clients send them by default and a `400`
  would take the whole client offline; only `n > 1` changes the response shape and still returns
  `400 unsupported_parameter`. Custom and aggregate providers keep passing all of them through.
  No endpoint exposes a token-limit field or a truncation signal, so the proxy never fabricates
  one and can never emit `finish_reason:"length"` on its own.
- The output cap arrives under either spelling, and the entry folds them together
  (`utils/outputCap.ts::normalizeOutputCap`, called from `routes/chat.ts` next to the role fold).
  Codex-family clients (DSH, Codex CLI) send **only** `max_completion_tokens` - DSH picks that
  spelling for any baseUrl outside its own host whitelist, which a loopback proxy always is - while
  every downstream builder reads `max_tokens`: the chat-wire whitelist, the anthropic wire's
  `max_tokens`, the responses wire's `max_output_tokens`. Unfolded the cap is not rejected, it is
  silently dropped, so upstream truncates at its own default (4096 on the anthropic wire) and the
  client's only signal is `finish_reason:"length"` - "已达到输出 token 上限", though no allowance
  was ever spent. Account channels never showed the symptom because the pack worker reads both
  spellings itself; that is also why the bug only reproduced on `auto`, whose pool leaves the worker.
  Alias wins when both are sent - same order as the worker and the request log's `maxTokens`.
  The anthropic wire's required `max_tokens` is no longer a code constant either: when neither the
  client nor `provider.modelParameters` supplied a cap, `forwarder.forwardChatCompletion` fills
  `config.defaultMaxOutputTokens` (`utils/outputCap.ts::ensureAnthropicOutputCap`, edited under
  高级设置, `outputCapFallbackOf` accepts positive integers only and falls back to
  `DEFAULT_MAX_OUTPUT_TOKENS` = 4096). The setting is **absent by default** and the renderer keeps
  no copy of that number - a second literal in the UI would save a stale default into the store
  the day the authority changes. Other wires are left uncapped on purpose: no cap there means "the
  upstream decides", which is not a number we invented.
- A `tool_choice:"required"` / forced call that the model did not make is reported on the
  non-stream response as `X-ModelPort-Tool-Violation: required`, and in streaming mode as an
  additive `x_modelport_tool_violation: "required"` field on the finish chunk (clients that ignore
  it see an unchanged stream).
- Every `/v1/*` response carries `X-Request-Id`; it matches the request log row.
  The id is assigned before CORS/auth/body parsing, so refusals that never reach a route
  (401/405/429, malformed or oversized bodies) carry it too and their model-API request-log row
  stores the same value. `/v1/models` and `/v1/models/:model` carry it on both the
  OpenAI and Anthropic shapes. Body-parser refusals answer with the OpenAI error
  envelope (Anthropic envelope on `/v1/messages*`) instead of Koa's plain-text
  `Bad Request`.
- Response headers that carry dynamic text (the `auto` winner in `X-ModelPort-Route` via
  `utils/headerValue.ts::routeHeaderValue`, `X-ModelPort-Aggregate-Chain`) go through
  `toHeaderValue`. Node validates header values as Latin-1 and throws `ERR_INVALID_CHAR`
  (`Invalid character in header content [...]`) on any character above `0xFF`; eight
  account-channel names contain Chinese (`TRAE (字节)`, `Qoder (中国版)`, …) and custom provider
  names are user-typed, so interpolating them raw turned a successful auto route into
  `500 {"type":"internal_error"}`. ASCII-only values pass through unchanged; anything else is
  percent-encoded per UTF-8 byte (so `decodeURIComponent` restores it, and CR/LF can never
  inject a header).
- `/v1/models` advertises **routes and nothing else**: one entry per enabled name in
  `AppConfig.routes`, `owned_by: auto-router`, in the order `store/modelRoutes.ts::enabledModelRoutes`
  sorts. `GET /v1/models/:model` uses that same name domain - a single model or a user alias gets
  `404 model_not_found`, because answering a name on the retrieve endpoint that the list refuses to
  advertise is how a gateway ends up with two contradictory catalogs. Whether a model is enabled
  therefore no longer decides what a client can *list*; it decides whether that model sits in any
  route's candidate pool (`store/modelServing.ts::applyServed` -> `userModelOverrides.excludedModels`,
  read back as the served slice by `store.ts::getEffectiveModels`) and whether a request naming it
  directly is accepted (`loadbalancer.ts::providerSupportsModel` through `isModelRoutable`, and
  `routes/messages.ts::gatewayKnowsModel` on the anthropic entry). A disabled user **alias** is stored
  on the mapping row itself (`ModelMapping.disabled`, declared twice: `shared/types.ts` and
  `main/store/types.ts`), because an alias belongs to no provider catalogue and `excludedModels`
  cannot record it; the gate is `store/modelServing.ts::isMappingActive`, and every read path must go
  through it - the one that forgets serves a name the user turned off. The per-provider and per-alias
  entry loops plus `contextWindowOf` and `aliasMappingKeys` were retired with this change, since no
  other consumer survived them.
- `context_window` on both endpoints is present **only when it can be proved**, never `0` and never a
  guessed default, because clients time their own compaction off this number and an over-stated
  ceiling turns into a hard upstream rejection. Route
  entries (`auto` plus every enabled `AppConfig.routes` name) carry the **smallest window among the
  candidates that route can actually serve** - `autoRouter::advertisedContextFloor(route)` (and
  `advertisedContextFloors(routes)` for the list, one pool walk for all routes) feeding the pure
  `autoRouting.ts::advertisedContextFloorOf`. Rules that keep it truthful: it is a floor, never an
  average (a route can land on any candidate in its own pool, so a number above the smallest one is
  a lie); **only readings that cannot over-promise participate** - upstream-published values, manual
  marks, and the measured lower bound recorded by `probe` (we proved that tier fits, so it can only
  report low) - while a family-rule or standard-catalogue single-point claim may be stale or simply
  too high, so it stays internal. Adopted catalogue values reach the public surface only by being
  re-entered as a manual mark, never by widening this gate; and a route whose candidates
  published none omits the key instead of advertising a guess. The earlier rule - an un-annotated
  candidate counted as `UNANNOTATED_CONTEXT_FLOOR` (64000), the same number the admission filter used
  - was a lie in the other direction and is what broke long agent sessions: Codex reads
  `context_window`, multiplies by 0.95 and sets its compaction point at 64000, so a real pool of
  200K-window models made it rewrite a 45-turn conversation into a hand-off summary at ~260K
  characters and tell the model the earlier turns no longer counted, which is the "no previous task to
  continue / repeated verbosity" the user reported; an un-annotated candidate may still be too small,
  and that case is now paid for with one pre-generation round trip (the context-class 400 switches to
  the next candidate) rather than with a fabricated ceiling; it is computed on **that route's** pool
  after `poolStrategies` and the manual
  include/exclude (candidates those steps drop no longer participate, which is why a route pinned to
  big-window models advertises that window instead of the global worst case; a pool narrowed to one
  model reports that model's own window); transient state (cooldown, quota, daily limit) is
  deliberately not deducted - `collectCandidates` takes `ignoreTransientAvailability` for exactly
  this - because a number that shrinks between requests is worse than a conservative one. An empty
  pool omits the key, which is the same route's own 503 rather than somebody else's window.
- The static floor cannot cover the case it exists for most: a route switching to a smaller model
  mid-conversation. So every routed response also carries `X-ModelPort-Context-Window` -
  `AutoRouteDecision.advertisedContextWindow`, the serving candidate's own window **after the same
  source gate**, set in `routes/chat.ts` and `routes/completions.ts`; the loopback anthropic and
  responses lanes inherit it through `utils/inboundLoopback.ts::copyModelPortHeaders` (prefix rule),
  and it is a header rather than a rewritten body `model` on purpose - clients key caches, pricing and
  their own model tables off that field, so replacing it with the upstream name breaks them and leaks
  channel identity. `decision.contextWindow` sits next to it **ungated** for logs and the UI, where an
  inferred value is useful; wiring the header to that field instead is the regression this line guards.
  A client that ignores custom headers is unaffected - the inbound hard filter still keeps the request
  off candidates that cannot hold it, and that half needs no client cooperation at all.
- Every request row also carries the **fit reading**, not just the outcome: `inputTokensEstimate`,
  `modelContextWindow`, `contextFit` (`fits` / `overflow` / `unknown`) and `contextFitSource`
  (`measured` when the verdict came from an upstream context-class 400 rather than our own estimate),
  produced by `shared/requestContextFit.ts::readRequestContextFit` and attached in
  `routes/chat.ts::contextReadingFor`. "The channel said it was too long" and "we guessed it was too
  long" must be distinguishable after the fact, because the first is a failover reason and the second
  is a bug in the estimate.
- Tool call ids are `call_<requestId>-<n>`. Managed markup that fails to parse is stripped from
  content while the surrounding text is preserved. The anthropic wire maps upstream `tool_use`
  blocks to native OpenAI `tool_calls`.
- `/v1/management/sessions*` is retired and answers 501: there is no server-side session table.

### HTTPS Listener and Certificate Trust

The proxy can run a TLS listener (`httpsPort`, default 8443) beside the HTTP one; both serve the same
Koa app. The presented certificate is either a custom PEM pair (`httpsCertPath` + `httpsKeyPath`,
all-or-nothing) or the managed self-signed one in `~/.modelport/tls/server.crt|server.key`, issued for
397 days, renewed inside the last 7 days and reissued whenever a host the clients actually connect by is
missing from its SAN (`proxy/tls.ts::loadTlsMaterial`).

* **Trust has two consumers, and `TlsStatus.trusted` only answers the first one.**
  `installCertificateTrust()` writes the *OS* store (`certutil -user -addstore Root` on Windows,
  `security add-trusted-cert` on macOS). Chromium/Schannel clients - Claude Desktop, browsers, Windows
  `curl` - read that store. **Node-based clients never do**: Codex CLI, the WorkBuddy/CodeBuddy agent
  and anything built on `node:https` or undici use Node's bundled CA set plus `NODE_EXTRA_CA_CERTS`.
  A green "Trusted" badge therefore does not mean a given client can connect. The settings panel prints
  the copyable `NODE_EXTRA_CA_CERTS=<certPath>` line next to it, and
  `GET /v1/management/tls/ca` hands the same PEM (certificate only, never the key) to a machine that is
  not this one. Measured 2026-11-03: WorkBuddy against `https://<lan-ip>:8443` produced 142 failed model
  calls, every one `DEPTH_ZERO_SELF_SIGNED_CERT`, while the very same certificate sat in
  `CurrentUser\Root` and `curl` on that machine shook hands fine. Diagnosing that from the gateway side
  was impossible - there was nothing to read.
* **A handshake the client refuses is the only client failure that produces no request row.** No route
  runs, so there is no request-log row, no `X-Request-Id`, no attempt list - the user sees "network
  error" and the gateway looks idle. `httpsServer.on('tlsClientError')` feeds
  `proxy/tls.ts::createHandshakeRejectionTracker`, which counts per OpenSSL code, writes one app-log line
  per code per 30s window (that client alone produced 567 identical failures in eight minutes), and
  exposes the numbers as `TlsStatus.handshakeRejections` - in the panel and through
  `GET /v1/management/tls/status`. Counting begins at the listener start and the counter is dropped when
  the listener stops, so a stopped listener never shows a stale "still refusing".
  `isCertificateRejection` is the classifier: a protocol failure (`ERR_SSL_WRONG_VERSION_NUMBER`,
  `EPROTO` - usually an HTTP client aimed at the HTTPS port) must not be worded as a trust problem,
  because the fix is different.
* Never report a client as working on the strength of the trust flag; the honest evidence is a handshake
  that turned into a request row.

### Host boundary: three hosts, one bootstrap (2026-11-16)

- **Three hosts share `bootstrapGateway()`**: windowless Electron (local desktop), the headless Node
  daemon (`daemon/entry.ts`, WSL / Docker), and the retired `--desktop` dev host. Anything that differs
  between them goes through `runtime/host.ts`; **nothing under `proxy/`, `providers/`, `store/`,
  `scheduler/` or `channelPack/` may import `electron`** (`tests/build/daemon-bundle.test.ts` - the
  daemon tarball has no Electron to import).
- **`store.key` on a keystore-less host is `sealed-unreadable`** (`keyMigration.ts::planKeySetup`). The
  key file proves the data was written under a keystore this host does not have, so `initialize()`
  throws and leaves the file alone - critically, it is **not** routed through the corrupted-data backup
  path, because the file is not corrupt. Treating "I cannot decrypt this" as "this data is broken"
  would overwrite a perfectly good store on first start.
- **Two management surfaces, one registry.** `/v1/management/rpc` (+ `/events`) is the handler registry
  minus `app:installUpdate` / `app:downloadUpdate` (those two are desktop-only) - never a second list
  maintained by hand. `/ui/` serves the built renderer where `getWebRoot()` exists (trailing slash, no
  auth: those are public build artifacts).
- **Backup has three entries, one engine.** Import arrives via the desktop dialog, the
  `--import-backup` argv flag, or `POST .../backup/stage`; all three funnel into `stageBackupFile()`
  (`backup/service.ts`), which owns the format checks and the sealed-file path. Export writes through
  the save dialog on desktop and returns the payload for a browser download on headless hosts
  (`delivery: 'payload'`) - a headless host has no dialog to write to. Management secrets: browser
  `sessionStorage`, or `secrets.json` per origin written `0600` and sealed by the console - which
  refuses to write with no keystore, so `gateways.json` stays credential-free.
- **Release shape.** One installer per platform, plus `dist/modelport-daemon-<ver>-<arch>.tar.gz` and a
  Docker image tarball (`modelport-daemon-<ver>-docker-<arch>.tar.gz`, `docker load`-ready). No
  `latest.yml` is published: updates are discovered from the repository's public `releases.atom` feed
  (`shell/updatePlan.ts::RELEASES_ATOM`) and asset URLs are **derived from the tag** by
  `releaseFromTag` - never the anonymous REST API, whose 60-per-hour-per-IP budget turns one spent
  quota into a bare 403 on every subsequent check, which reads as "up to date or broken?" with no way
  to tell. The console is a thin argv orchestrator (dynamic imports only,
  `tests/build/shell-entries.test.ts`), and headless persistence needs a **system-scope** systemd unit:
  a `systemctl --user` unit dies with the login session that started it (`docs/features/wsl-daemon.md`).

### Client Repointing (2026-11-14)

The console can point the clients installed on its own machine at the active gateway, so switching
gateways stops meaning "edit six config stores by hand". It is a **client capability**: the shell opens
no listener and never evaluates the gateway tree (`tests/build/shell-entries.test.ts` lists all four
`clientSync*` / `clientSqlite` files under that fence). Plan: `docs/plan/PLAN-client-config-switch.md`.

* **The page names ids, never paths.** `shellBridge.clients` has exactly two methods: `preview()` and
  `apply(clientIds)`. `shell/main.ts::clientSyncInputFor` re-derives every path from `app.getPath`, the
  address book and the sealed secrets, and gates on `activeGatewayForSender` like the TLS actions.
  `applySync` runs the **same `gather()`** as the preview, so a stale or forged preview cannot aim a
  write at another file; ids are filtered through `isClientId` first.
* **No plaintext key crosses the bridge.** Plans carry `KEY_PLACEHOLDER`; `materialize()` substitutes
  immediately before the write and **refuses** a file that still contains it (a placeholder on disk
  looks configured and fails every request). The preview carries `keyPreview` (masked) only.
* **One canonical key, distributed by append.** `ensureCanonicalKey` prefers the active gateway's first
  enabled key, then any gateway's, and only mints (`POST /v1/management/api-keys`) when none exists.
  The linchpin is that **`config:get` returns plaintext `apiKeys`** (`handlers.ts` → `store.ts`); the
  masking lives only in `apiKeys.ts`'s dedicated REST route. Distribution is `config:update` with the
  key appended - never a replacement - and an already-present key is a no-op (`already`).
  **The target must be reachable and must accept the key, or there is no key.** Every address-book url
  is `normalizeOrigin`-ed first (`readBook` keeps it as written, so a legacy trailing slash would lose
  the target); an unreachable target or a failed write to it returns `key: null` rather than a key
  borrowed from another gateway, which would look configured and 401 on arrival. Those rows then say
  so instead of looking finished: WorkBuddy carries `NO_KEY_MANUAL_STEP` ("address moved, enter
  the key yourself"), Codex names `MODELPORT_CODEX_API_KEY` because its UI has no key field at all.
  `applySync` refuses only when `plans.length === 0`, so address-only writes with a manual step stay
  possible; the placeholder guard is what keeps a keyless plan from writing a credential.
* **In place, never a new entry.** Each client's own marker selects the rows: WorkBuddy
  `vendor === 'Custom'`, CodeBuddy CN presence of `oaicopilot.baseUrl`, Trae
  `provider === 'custom_openai_compatible'`, Claude `env.ANTHROPIC_BASE_URL`, Codex
  `[model_providers.modelport]`. Address-book membership is **not** the predicate: measured clients
  pointed at `192.168.0.239:8080` and `192.168.85.131:8080`, neither listed. Stable ids (WorkBuddy
  `id`, Trae `custom_model_id`) are what preserve the user's selection.
* **Qoder / Qoder CN write through the app's own bridge, over a debug pipe.** The GUI's custom
  models live in Qoder's encrypted daemon store, and `settings.json` `providers` is a **derived
  export** for the CLI/agent SDK - the model picker never reads it (measured 2026-11-14: 11 stale
  entries survived every "switch"; the file-level writer `planQoderSettings` and its fixtures were
  removed). The writable face is the app itself: every Qoder page exposes the preload bridge
  `window.qoderDesktop` (`listByokConfigs`/`createByokConfig`/`updateByokConfig`; payload
  validators `LZr`/`y$e` in the asar pin exact key sets), and `qoderNative.ts` launches the
  desktop exe with `--remote-debugging-pipe` - CDP over anonymous fds 3/4, the controlled-launch
  pattern of the open-source qoder-model-bridge: no TCP port, nothing decrypted, no credential
  replay. The preview never spawns Qoder; at apply time the app must be closed first
  (`requestSingleInstanceLock` - a second spawn exits at once, so the row reads `app-running`
  until then), the pre-list decides create-one-config vs add-missing-models to the existing
  same-endpoint config (`decideQoderWrites`, endpoint + `openai` protocol match), and the
  read-back decides success (`verifyQoderReadback` - a model the list cannot see is a failure,
  never a success). Boundaries: the create payload takes at most 32 models
  (`QODER_NATIVE_MAX_MODELS`, overflow is `unserved`); vision/reasoning/efforts are not derivable
  from `/v1/models` and are written conservatively - Qoder's own model editor adjusts them; a
  model with no advertised window falls back to Qoder's 200000 preset
  (`QODER_DEFAULT_CONTEXT_WINDOW`) because the payload schema demands a positive int; no user
  config is ever deleted (their payloads are encrypted at rest, so deletion is irreversible).
* **Endpoint shape is per client, measured.** Codex/WorkBuddy take `origin + /v1`; Trae takes the
  full `origin + /v1/chat/completions`; Claude takes the **bare origin** (`ANTHROPIC_BASE_URL`). Claude
  needs no model name: `routes/messages.ts` maps inbound names itself (`anthropicInbound`).
* **Model lists are reported, not rewritten.** `unservedModels` names what the target does not serve;
  renaming would change what the client sends and, in Trae, is coupled to `custom_model_id`. Codex's
  `model_catalog_json` and `env_key` are deliberately untouched (bare-filename rule; `comp_hash`
  derivation unknown, so cloning it would be fabrication). `context_window` obeys the standing rule:
  absent stays absent, never `0`. Codex's top-level `model` moves only when the current name is
  unserved, preferring `auto`.
* **Seven states, the absences must not merge.** `ready`, `unchanged`, `not-installed`,
  `no-entry` (installed but nothing of ours to update - creating a provider entry needs a uuid and a
  model list the user has not chosen), `app-running`, `blocked`, `error`. `runningImageNames()` returns
  `{names, known}`: a failed `tasklist`/`ps` is `blocked`, **never** an empty set read as "nothing is
  running". Trae also refuses when `-wal`/`-shm` is non-empty.
* **SQLite via sql.js inline wasm.** Electron 33 is Node 20 (no `node:sqlite`), a native `.node` would
  need per-ABI rebuilds, and the asar ships no `node_modules` - so `sql.js/dist/sql-wasm-inline.js`
  (wasm as base64) is in `externalizeDepsPlugin`'s `exclude` and lazily imported.
  `writeSqliteItems` copies a `.bak`, preserves each value's storage class, writes through a temp file
  plus `renameSync`, then **reopens and verifies every item**, throwing (backup retained) on mismatch.
  Trae keys come in both `<uid>:AI.agent.model.model_list_map` and `<uid>_AI...` forms and **both carry
  endpoints**; the read is a `LIKE` over all of them, and every agent label is rewritten (measured: 3
  keys, 43 labels, 29 carrying custom models) so the client cannot behave differently per mode.
* **Two keys cannot be minted.** Trae's `ak` (108 base64 chars = 79 bytes = 51 + 12 IV + 16 tag) and
  CodeBuddy CN's are app-encrypted, so those rows carry a `manualStep`: enter the target gateway's key
  once in the client's own UI. That wording has to be true when no canonical key could be established
  too, so an always-manual row names the **target's** key, never "the canonical key".
  Codex's key is a **User environment variable** (`MODELPORT_CODEX_API_KEY`),
  written through PowerShell with the name and value in the *child's environment* (`MP_ENV_NAME` /
  `MP_ENV_VALUE`), never on the command line; non-Windows hosts get a manual step instead.
* **Claude's install test is the config dir OR the MSIX package family** `Claude_pzs8sxrjxfjjc` under
  `%LOCALAPPDATA%\Packages`. Desktop bundles the CLI but never writes `~/.claude/settings.json` until
  configured, so "not installed" and "installed, never configured" must stay different - otherwise the
  console creates a file for a client that is not there. `CLAUDE_CONFIG_DIR` overrides the location.
* Fences: `tests/shell/client-sync-plan.test.ts` (pure writers, measured fixtures),
  `tests/shell/client-sqlite.test.ts` (real SQLite round-trip, `-wal` refusal leaves the original
  byte-identical), `tests/shell/client-sync-key.test.ts` (url normalization, no key without a reachable
  and accepting target, append-only idempotent distribution, the keyless caveat, and no manual step
  naming a canonical key unconditionally),
  `tests/renderer/client-sync-surface.test.mjs` (in-page entry, host gate, id-only
  bridge, state labels enumerated from the shared union in both locales).

## Gateway-Authored Text Reaching the Model

Ruling (2026-11-03, 用户拍板): the gateway writes **no** prompt text into a user's conversation. What is
left below is the residue that survives that ruling because it is not a claim about the user's intent -
a self-describing compression marker and probes that never enter a conversation. Anything else must be
retired, not documented.

**Enforced by two tests, not by this paragraph (2026-11-18).** `gateway-authored-text.test.ts` keeps the
tag↔ledger diff exact in both directions; `no-gateway-system-text.test.ts` scans every
`{ role:'system', content: … }` write site under `src/`, and a site that is neither a declared client
passthrough nor `GATEWAY-TEXT`-tagged fails the gate. The second exists because the first is blind to
an untagged injection: it diffs two inventories, so a site missing from both is invisible to it - which
is exactly how `FREEFORM_INPUT_PARAMETERS` reached the model unaccounted for.

**Amendment (2026-11-12, 用户拍板)**: the ruling was lifted for exactly two blocks, `ccr-protocol` and
`say-less-contract`.

**Re-closed (2026-11-18, 用户拍板)**: both are retired. They existed only because the compression
marker was a bare hash (`<<ccr:0123… 42_rows_offloaded>>`) that could not explain itself, so a ~900-byte
leading `system` block had to. That block sat at the head of the prompt, cost bytes on every turn of a
compressed conversation, and needed a per-conversation memory (`gatewayProtocolMemory.ts`) purely to
stay byte-stable. The marker now carries its own retrieval line (`markers.ts::retrievalHint`), so the
explanation arrives exactly where the cut happened and nowhere else. `say-less-contract` went with it:
output length is the client's parameter (`model_verbosity` in Codex); a gateway deciding how much a
model should talk is a claim on the user's behalf, and the 2026-11-18 evidence was that no trajectory
ever selected it. Nothing the gateway writes reaches a user conversation today.

The three conditions the old amendment enforced are kept here as history, because any future attempt
to add prompt text has to answer them: it must state a protocol rather than a task, arrive as its own
leading `system` message rather than editing the client's, and be byte-identical on every turn.

Anything the gateway writes into an outbound request is a claim on the user's behalf, and it is
also text the model can echo back into the conversation. Every such site carries a
`GATEWAY-TEXT: <id>` tag at the point of injection, and `tests/proxy/gateway-authored-text.test.ts`
fails if a tagged site is missing from this table or a table row has no tag. Provenance below is
`git log -S` on the literal, not recollection.

| id | what it writes | provenance | why it exists |
| --- | --- | --- | --- |
| `ccr-sentinel` | appends `… N more items <<ccr:hash …_items_offloaded>>` / `[N lines compressed to M. Retrieve more: hash=…]` inside tool results; history trimming reuses the id for `… [N of M chars dropped to fit the context budget. Retrieve more: hash=…]` | `9d07417` 2026-10-30, 刘小平 | compression that stays honest about itself: the marker is the retrieval pointer, and re-compressing a payload that already carries one is never correct. `TokenLimitStrategy.truncateToBudget` shares the id because it is the same act and the same promise - a cut body says how much it lost and how to get it back, and `isAlreadyCompressed` keeps a second pass from cutting the tail of a tail. |
| `liveness-ping` | `messages:[{role:'user',content:'ping'}]` with `max_tokens:1` | `ddc566a` 2026-10-30, 刘小平 | catalogue liveness probe; never part of a user conversation. Two call sites share the id: `aggregateProviderManager.testModel` (aggregate detail page) and `providers/modelTest.ts` (the Models page "test" button). The latter carries `probe: true`, so it never enters the dispatch ledger, AIMD admission, Bandit or cooldowns. |
| `probe-context` | `buildContextProbePrompt()`: repeats `probe ` to push the input to a target token tier | `2026-11-04` 探测阶梯 | context-window ladder probe; carries `probe: true`, so it never enters a client conversation, never counts toward AIMD/Bandit, and is excluded from success statistics. |
| `probe-output` | `Write the word "ok" repeated on a single line until you are stopped. Do not stop on your own.` | `2026-11-04` 探测阶梯 | output-cap ladder probe: asks the model to keep going so `max_tokens` is the only stop reason; same `probe: true` isolation. |
| `probe-capability` | `Reply with the single word ok.` (tools) / `What color is this pixel? One word.` (vision) | `2026-11-04` 探测阶梯 | capability probe for `tools` / image input acceptance; same `probe: true` isolation. A one-pixel PNG rides the vision request, but the only authored text is the two short prompts above. |
| `freeform-input-schema` | `{type:'object',properties:{input:{type:'string'}},required:['input']}` as a freeform tool's `parameters` | `1775995` 2026-11-18 (previously untagged) | protocol translation, not a prompt: Responses `type:'custom'` tools carry no JSON schema, chat `tools[].function.parameters` requires one, and without a contract the model guessed - 4 of 6 `apply_patch` calls came back as `arguments: {}` with the patch body gone. Carries no authored sentence; `required` + `type` state the contract. Tagged on 2026-11-18 because it reached the model while being invisible to this table. |
| `vision-relay-prompt` | fixed transcription/description instruction sent with the images to the reader model in the relay hop (`probe: true`, separate lane) | `PLAN-vision-relay` 2026-11-19, 刘小平批准 | vision relay (two-stage): when this turn's served model cannot take images, a free vision model transcribes them first. The instruction only ever enters the hop request — never the user's conversation — and the hop carries `probe: true`, so it stays out of AIMD, Bandit, cooldowns and traffic stats. |
| `vision-relay-marker` | replaces each image part with `[Image relayed via <reader>: <description>]` in the main request | `PLAN-vision-relay` 2026-11-19, 刘小平批准 | the image is not dropped (1.8.29 rule: never silently lose images) — it is replaced by a self-describing pointer that names its source, same shape as the compression marker. LRU caches descriptions by image hash so an identical image yields byte-identical text on every turn (prompt cache stays stable). |
| `runaway-abort-frame` | `response.failed` error text when a released stream is later judged degenerate | `2026-11-21` 放行后复读掐断 | failure notice, not a prompt: the text is written **only** to the client-facing `response.failed` error field, never into an outbound request or model context. Tagged because the gateway-authored-text gate scans all of `src/main`/`src/shared`, and a client-visible sentence without provenance is exactly what the ledger exists to catch. |

### Retired, with the evidence that retired it

A retired site keeps its id here — never in the table above, which the gate reconciles against the
live `GATEWAY-TEXT:` tags — so the provenance survives without pretending the code still does it.

* **`ccr-protocol`** — retired 2026-11-18 under the re-closed ruling 本网关不向用户对话写入提示词. Provenance:
  `1775995` 2026-11-12, 刘小平, as one of the two exceptions that amendment allowed. It was a leading
  `system` block naming `<<ccr:hash>>` / `Retrieve more: hash=` and `GET /v1/ccr/<hash>`. Live reading
  before retirement: 16 of 26 request rows that carried a compression report still had
  `gatewayText.protocol: true`, i.e. one 900-byte block on every turn of every compressed conversation,
  solely to explain a marker whose text the gateway itself chose. Replaced by
  `markers.ts::retrievalHint`, which appends the endpoint and the 404 meaning to the marker at the cut
  site, so the explanation is scoped to the bytes it describes and costs nothing on turns with no cut.
* **`say-less-contract`** — retired 2026-11-18 with `ccr-protocol`. Provenance: `1775995` 2026-11-12,
  刘小平. A leading `system` block asking for `concise` / `minimal` output, opt-in per level, gated by
  `outputContractGuard.ts`. Never selected in the live `data.json` (0 rows with
  `gatewayText.outputContract !== 'default'`), and the underlying parameter belongs to the client
  (`model_verbosity` in Codex). The settings control, its two i18n keys and the config field were
  removed with the block.
* **`trailing-user-guard`** — retired 2026-11-03 under the ruling 本网关不注入任何提示词. It appended a
  **user** turn 「继续执行上一条消息中的任务，直接开始，不要向我确认。」 whenever the outbound sequence ended
  with `role:"tool"`. Provenance: `fb720f9` 2026-11-01, written while chasing the report named in its
  own commit subject ("VS Code agent 第 2 轮装死"), moved into `doForward` by `cb49a5c`, trigger narrowed
  by `c28c6c4` — all 刘小平. It is the reason this section exists: it was the only site added during
  troubleshooting and the only one whose text came back at us. In the 2026-11-03 WorkBuddy session 36 of
  267 reasoning blocks contain the sentence verbatim and 32 open with 「用户要求继续执行…」 — the model
  restates our imperative as its own opening line, the client stores that line, and the next turn opens
  the same way, which lowers the trailing-window dedup ratio the same session was later aborted on.
  Two things to keep straight about the removal:
  * The cost is the shape it papered over — large `system` × trailing tool result → an empty or
    asking-back reply. `7/10` was a **single-point measurement** (one provider, one model, n=10 on
    2026-11-01) against a `0/15` control on the same body with the line appended; it is not a settled
    rate, so do not re-cite it as one. What replaces injection is observation: `streamTrace.repetition`
    degrades and unpins the sticky anchor instead of the gateway speaking for the user.
  * Attribution lesson (still true for any synthetic turn anyone is tempted to add again): a turn the
    gateway writes exists only in the outbound request, so the client cannot show it and grepping
    `requestBody` counts **history**, not injections — once the sentence entered history it appeared in
    every later body, which is how 146 rows were misread as 146 injections. Per-request counters
    (`record`/`take`, the `compression/duplication.ts` shape) are the only honest form.

* **`managed-tool-prompt`** — retired 2026-11-03, the same ruling. It prepended a **system** turn
  (`## Available Tools … you can invoke the following tools …`) and **removed `tools` from the request**,
  then parsed the reply text back into `tool_calls` on both the non-stream and the stream path.
  Provenance: `aee98eb` 2026-03-02 (upstream `xiaoY233`, "Function Calling simulation for non-native
  models"), redesigned as the protocol set by `04e7ad2` 2026-05-08 — an upstream feature, not
  incident-driven. Whole subsystem gone: `src/main/proxy/toolCalling/`, `src/shared/toolCalling.ts`,
  `config.toolCallingConfig` (plus the pre-v2 `toolPromptConfig` migration), `ToolCallingPanel`,
  `POST /v1/management/tool-calling/*` and `tests/tool-calling/`. Tools now travel natively on every
  lane and the only "this model has no tools" handling is routing (`needsTools` → `hardFilterFailure` →
  `missing: ['tools']`), which is what the retired prompt was imitating.
  The parser that prompt fed was left behind in `proxy/stream.ts` and survived the retirement until
  2026-11-08: it buffered any content delta whose trailing text was a prefix of `[function_calls]`
  (`[` alone was enough), forwarded nothing while buffering, and swallowed the upstream
  `finish_reason` frame (`if (!isBufferingToolCall)`), so a prose answer containing a markdown link
  ended the stream with no stop reason — Qoder read that as `code=500` (「系统发生异常」) on every
  session-closing turn while mid-turn tool calls stayed clean. The buffer, the flush-time parse and
  the non-stream parse are gone along with `proxy/utils/toolParser*`; a text marker is now model
  prose like any other, and `tests/proxy/stream-finish-frame.test.ts` pins the finish frame.
  **Registry-scope lesson, kept because it generalises:** this prompt became far broader than its author
  intended without any commit touching its own text. `70ec39b` 2026-11-01 retired the OpenCode runtime,
  which deleted the only member of `providerProfiles`, so the fallback profile (`managedSupport: true`,
  `handlesToolsItself` unset) silently came to cover **every** provider — from then on the March-2026
  prompt was injected on every chat lane except account channels, Anthropic adapters and the Responses
  wire. Retiring one entry from a registry that has a default can flip the scope of a whole subsystem;
  read the fallback, not just the registry, before assuming a mode is narrow.
* **`output-steering`** — retired 2026-11-03, same ruling. It appended a sentinel-wrapped
  (`<modelport_output_shaping>…</modelport_output_shaping>`) **system** block of style instructions in
  three levels, to spend fewer completion tokens. Provenance: `9d07417` 2026-10-30, 刘小平 — ported from
  the compression work's headroom analysis, opt-in and `enabled:false` in the field, so retiring it costs
  no behaviour anyone was getting. The savings it chased are still available on the input side
  (`compression`, live-zone only); what it could not avoid is being a sentence the gateway wrote on the
  user's behalf, in every system prompt, cache-pinned for every install. Whole surface gone:
  `proxy/compression/outputSteering.ts`, `store/outputSteeringConfig.ts`, `config.outputSteering`,
  `OutputSteeringSettings` and its i18n block. The **goal** returned under the 2026-11-12 amendment as
  `say-less-contract`, in a different shape: a leading system block, default off, `tools`-only, and
  circuit-broken by the degradation window. Do not resurrect `output-steering` itself (no
  `outputSteering` config key, no settings panel re-export) - a renamed return of the retired shape is
  the failure this ledger exists to prevent.
* **`context-summary-prompt`** and **`context-summary-marker`** — retired 2026-11-03 as one feature (the
  Summary Compression strategy). Provenance: `8e744ec` 2026-03-31 (upstream). The prompt was the system
  turn of a **second, gateway-initiated model call** on the user's own history; the marker was
  `[Conversation Summary]\n…` pasted back as a `system` message replacing the summarised turns — i.e.
  the gateway both authored prose and made it look like the conversation's own system prompt. `enabled`
  defaulted to false in the field, and the `summaryPrompt` setting let a user type arbitrary text into
  that turn. What survives is deletion-only trimming: `slidingWindow` and `tokenLimit` keep their
  behaviour (including the invariant that trimming never empties history). `normalizeContextManagementConfig`
  drops a stored `strategies.summary` and filters `summary` out of `executionOrder`, so an upgraded
  `data.json` cannot resurrect it; the gate is `tests/proxy/context-summary-retired.test.ts`.

## Vision Relay

Ruling (2026-11-19, 用户拍板): 当这一轮**真正服务的模型**不能收图时，网关可以先把图片交给
一个**免费**视觉模型转述成文字，再按原文本目标继续；**已标注 vision=yes 的目标直发、零介入**。
读图器不锁死单一模型——「池中应该存在其它的免费视觉模型」。默认关闭（`visionRelay.enabled`
缺省 false），开关关时全链路字节不变。

- **触发判据与派发同源，不许第二份**：路由路径看 `select` 自己的结论
  （候选为空且 `missing`/`pinBlocked.missing` 含 `vision`，`visionRelay.ts::routeDecisionNeedsVisionRelay`）；
  具名路径看 `autoRouter.visionOf`（标注层与 `collectCandidates` 同一套）。候选非空 ⇔
  有能收图的候选（硬过滤保证）⇒ 不介入。
- **读图器链**：`autoRouter.relayCandidatePool()`（与选路同源采集）∩ vision=yes ∩ 免费
  （`costClass==='free'` 或渠道 `costBucket==='free'`；**`included` 套餐内不进**）；
  官方免费证据优先、目录其次、`openrouter/free` 元路由最后；同模型只取一个账号。
  显式 `visionRelay.reader` 点名时不换家，且按目录查（忽略瞬时限流，避免静默跳过）；
  设置页下拉额外列付费候选并标 `paid`，由用户显式点名。自动链为空 = 不介入，绝不静默用付费模型。
- **图片全部转述、绝不删除**（当轮 + 历史 + 工具结果）：1.8.29 的铁律是「不静默丢图」，
  替换成自解释标记 `[Image relayed via <reader>: <description>]`（`GATEWAY-TEXT:
  vision-relay-marker`）是合法形态。转述指令只进 hop 请求（`GATEWAY-TEXT: vision-relay-prompt`）。
  `file`/`video_url` 等转述不了的部件 → 整条 hop 放弃，绝不半转述。
- **缓存与稳定**：LRU 按 `sha256(模板版本 + reader + 图片 url)` 存转述文本（64 条），
  同一张图每轮逐字节相同 ⇒ 历史前缀稳定、prompt cache 不因措辞漂移失效。改转述模板必须
  递增 `RELAY_TEMPLATE_VERSION`。
- **隔离**：hop 走 `probe: true`（不占 AIMD、不进 Bandit/冷却、独立 `kind:'probe'` 日志行
  `url:'/__modelport/vision-relay'`）；429 按 5s/15s 退避最多 3 次/读图器；整条 hop 墙钟
  60s，客户端断开即中止；主响应带 `X-ModelPort-Vision-Relay`。
- **配置**：`appConfig.visionRelay {enabled, reader?, maxImageBytes}`（缺省 8MB；超限不静默
  压缩）。设置页在上下文管理区；读图器下拉来自只读 IPC `visionRelay:readers`。
  功能手册见 `[[02 项目/项目工作区/ModelPort-cb344be0/docs/features/vision-relay]]`。

## Client attribution

**Client attribution has three tiers, and the UA is the weakest.** `identifyClient`
(`shared/clientProfile.ts`) resolves the caller as *declared header > matched API key name > UA
classification*, and records which tier answered (`client.source`). The key tier exists because Node
clients (Qoder, Claude Desktop) send no `User-Agent` at all - measured 2026-11-17 on the WSL
gateway: 267 of 300 retained rows said `undici`, which cannot tell Qoder from Claude. The key tier
does not depend on the client cooperating: name each key in the console (`Qoder`, `Claude`, ...) and
the attribution follows the key the request authenticated with. A declared `X-ModelPort-Client`
header outranks the key, but it is caller-controlled text, so it only ever relabels the caller's own
traffic - it buys no access. None of the three tiers may be used as a security judgement.

**Per-client counters live in the day ledger, not in the rows.** `dailyStats[day].clientUsage` /
`clientSuccess` / `clientLatency` are keyed by the attributed client name (`clientStatsKey`), and
`clientUsageSince` says when that day's attribution started. The request log keeps a bounded window
(200 rows by default - measured 2026-11-17: 7,039 requests left 300 rows, ~2.5 hours), so "which
client sent what today" is only answerable from a ledger of its own; `statistics:getClientUsage`
reads it back per day.

The three maps are created on the **first attributed request of the day**, and the success rate
denominator is `clientSuccess[client] / clientUsage[client]` - the client's own requests, not the
day's total. That is what makes a mid-day start legitimate: the requests nobody attributed stay
out of every client's bucket. It is the opposite of the `providerSuccess` / `providerLatency` pair,
whose denominator (`providerUsage`) spans the attribution start, so that one must wait for the
build that owns the day to create it - otherwise the reported rate is simply wrong. The
`clientUsageSince` stamp is what tells a reader that the day's client figures cover a partial day.

## Logging

Request rows carry `requestId`, `attempts[]`, `streamTrace` (first token, total elapsed, bytes, end
reason, whether `[DONE]` was seen, ping count, upstream id), `errorType` / `errorCode` / `errorParam`
and `upstreamStatus` / upstream id.

**Retention is a floor bounded by time.** At least 100 error request rows and 500 error app logs are
kept, but both floors are capped by `logRetentionDays`: an unbounded floor turns "keep the errors"
into "keep everything", and the reading becomes the whole corpus. Log-panel counters are therefore
read from `statistics.dailyStats`, never by counting the rows that happen to survive.

**Bodies have exactly three knobs**, and none of them is a per-request default:
`includeBodies` (a config flag), a per-request `X-ModelPort-Trace: 1` header, and `bodySampleRate`
- sampled by **hashing the `requestId`**, never by a coin flip, so the same request is either
sampled for every observer or for none, and a rerun from the log reproduces the sample.
`bodyRetentionDays` (7) strips the stored body and the `captureBodies` flag but **keeps the row**, so
counters and error classifications survive body expiry. Sampling defaults to 0.

**Writes.** Timed log writes are async and atomic; `flushSync()` is the quit path (a normal shutdown
flushes, a crash loses at most the tail). `console.*` is mirrored by `consoleBridge.ts`; a sink must
never report its own failure through `console.*` - that recurses - so it writes to `process.stderr`.

**Settings forms must not render editable controls before `appConfig` loads** (`ProxyConfigForm`):
rendering against the empty default and then overwriting it with the loaded value races the user's
first keystroke into a lost edit.

## Data Storage

Application data lives in `~/.modelport/`. The Electron profile directory is pinned to
`<appData>/modelport` by `app.setPath('userData', ...)` in `src/main/index.ts` and must stay pinned:
`safeStorage` seals `store.key` and every credential against that profile, so letting the path follow
`package.json`'s `name` (which is what Electron does by default) makes an existing install unreadable
the moment the package is renamed.

- `data.json` - one electron-store file holding config, providers, accounts, statistics and
  app logs (there is no separate `providers.json` / `accounts.json`). Its `userModelMarks` key is the
  manual capability annotation table (`providerId -> displayName -> hint`), kept out of
  `userModelOverrides` so a model sync cannot erase a user's correction.
- `store.key` - this install's data key, sealed by the OS keystore
- `system-prompts.orphaned.json` - written once by the first start after the prompt library was
  removed: whatever a user had saved is moved here and the `systemPrompts` key is dropped
- `request-logs/` - detailed request logs
- `quota-ledger.json` - aggregate free-quota counters (per provider/account/model, rolling minute
  and 24h windows plus a UTC month) and the caps learned from upstream responses
- `channel-pack/` - the channel pack's own state (its account pool, whatever the upstream pack
  writes under `DSH_CHANNEL_PACK_STATE_DIR`) plus `credentials.json`, which holds the login
  credentials handed to the worker, one encrypted value per account

Credential protection has two layers, both with known limits: the store file is encrypted with a
random per-install key kept as `store.key`, sealed by the OS `safeStorage` (`resolveEncryptionKey()`
in `src/main/store/store.ts`), and individual credentials use `safeStorage` again. If `safeStorage`
is unavailable there is no key to bind to the machine, so the data file is written unencrypted and
only a console warning is logged.

Key migration and its edges: a `data.json` written by a release that still used the compiled-in
`chat2api-fixed-encryption-key-v1` is migrated on first start - read with the legacy key, copied to
`data.json.pre-key-migration.bak`, rewritten under the new key, then verified by comparing the
payload (`src/main/store/keyMigration.ts`). Any failure restores the backup and removes the key file,
so a half-finished migration never replaces real data with an empty store; for the same reason startup
refuses the "corrupted data" recovery path (which moves `data.json` aside) when a key file exists and
the data file predates this run. A missing `data.json` is not treated as a fresh install: startup
looks for `data.corrupted.<ts>.json` / `.pre-key-migration.bak` copies (newest first) and puts the
first readable one back - as-is when it is already under this install's key, re-encrypted when it is
a fixed-key file - so a downgrade-and-upgrade round trip recovers instead of starting empty. Downgrading to a release from before this change cannot read the new
file: it treats it as corrupt and moves it to `data.corrupted.<ts>.json`, so the data is recoverable
but not transparently.

## Tech Stack

| Component | Technology |
|-----------|------------|
| Framework | Electron 33+ |
| Frontend | React 18 + TypeScript |
| Styling | Tailwind CSS |
| State | Zustand |
| Build | Vite + electron-vite |
| Server | Koa |

## Coding Guidelines

### Immutability (CRITICAL)
ALWAYS create new objects, NEVER mutate existing ones. Use `update` functions that return new copies.

### Error Handling
Handle errors comprehensively:
- Validate all user input before processing
- Provide user-friendly error messages in UI-facing code
- Log detailed error context on the server side
- Never silently swallow errors

### Input Validation
Validate at system boundaries (user input, external APIs). Use schema-based validation where available.

### Security
- Validate all API keys before use
- Sanitize all user inputs
- Never trust external data (API responses, user input, file content)
- Rotate any exposed secrets immediately

## macOS Development Note

A workaround is applied for V8 JIT compiler crash on macOS ARM64 (Electron 33 bug):
```typescript
app.commandLine.appendSwitch('js-flags', '--jitless --no-opt')
```
This trades some performance for stability.

## Adding a New Provider

### Overview

Adding a new provider requires modifications across 4 layers: Provider Config, OAuth Authentication, Proxy Adapter, and UI. The following guide covers all necessary steps.

### Core File Modification Checklist

#### 1. Provider Config Layer (Required)

| File | Purpose |
|------|---------|
| `src/main/providers/builtin/<provider>.ts` | Provider configuration definition |
| `src/main/providers/builtin/index.ts` | Register in `builtinProviders` array **and** `builtinProviderMap` |

#### 2. OAuth Authentication Layer (Required)

| File | Purpose |
|------|---------|
| `src/main/oauth/adapters/<provider>.ts` | OAuth adapter implementation |
| `src/main/oauth/adapters/index.ts` | Register in `createAdapter()` and `getSupportedAuthMethods()` |
| `src/main/oauth/types.ts` | Add to `MANUAL_TOKEN_CONFIGS` (optional) |

#### 3. Proxy Adapter Layer (Required)

| File | Purpose |
|------|---------|
| `src/main/proxy/adapters/<provider>.ts` | Proxy adapter implementation |
| `src/main/proxy/adapters/<provider>-stream.ts` | Only if you want a separate stream handler file (no shipped provider does; all keep the handler class inside the adapter) |
| `src/main/proxy/adapters/index.ts` | Export adapter |
| `src/main/proxy/forwarder.ts` | Add `forward<Provider>()` method **and** one entry in the `providerForwarders` registry |

#### 4. UI Layer (Required)

| File | Purpose |
|------|---------|
| `src/renderer/src/i18n/locales/zh-CN.json` | Chinese translations |
| `src/renderer/src/i18n/locales/en-US.json` | English translations |
| `src/renderer/src/components/providers/ProviderCard.tsx` | Add icon mapping |
| `src/assets/providers/<provider>.svg` | Provider icon file |

### Step-by-Step Implementation

#### Step 1: Provider Configuration

```typescript
// src/main/providers/builtin/<provider>.ts
import type { BuiltinProviderConfig } from '../../store/types'

export const providerConfig: BuiltinProviderConfig = {
  id: 'provider-id',
  name: 'Provider Name',
  type: 'builtin',
  authType: 'userToken',  // See AuthType section below
  apiEndpoint: 'https://api.example.com',
  chatPath: '/chat/completions',
  headers: {
    'Content-Type': 'application/json',
    'Accept': '*/*',
    'Origin': 'https://example.com',
    'Referer': 'https://example.com/',
  },
  enabled: true,
  description: 'Provider description',
  supportedModels: ['Model-1', 'Model-2'],
  modelMappings: {
    'Model-1': 'model-1-id',
    'Model-2': 'model-2-id',
  },
  credentialFields: [
    {
      name: 'token',
      label: 'Token',
      type: 'password',
      required: true,
      placeholder: 'Enter token',
      helpText: 'How to get token',
    },
  ],
  tokenCheckEndpoint: '/api/user',    // Optional
  tokenCheckMethod: 'GET',            // Optional
}

export default providerConfig
```

#### Step 2: Register Provider

```typescript
// src/main/providers/builtin/index.ts
import providerConfig from './provider'

export const builtinProviders: BuiltinProviderConfig[] = [
  // ...existing
  providerConfig,
]

export const builtinProviderMap: Record<string, BuiltinProviderConfig> = {
  // ...existing
  'provider-id': providerConfig,
}

export { providerConfig }
```

**CRITICAL**: `builtinProviders` and `builtinProviderMap` in this file are two separate literals and
both must be updated. `src/main/store/types.ts` re-exports them as `BUILTIN_PROVIDERS`, so it needs
no edit.

#### Step 3: OAuth Adapter

```typescript
// src/main/oauth/adapters/<provider>.ts
import axios from 'axios'
import { BaseOAuthAdapter } from './base'
import { OAuthResult, OAuthOptions, TokenValidationResult, AdapterConfig } from '../types'

const API_BASE = 'https://api.example.com'

export class ProviderAdapter extends BaseOAuthAdapter {
  constructor(config: AdapterConfig) {
    super({
      ...config,
      providerType: 'provider-id',
      authMethods: ['manual'],
      loginUrl: API_BASE,
      apiUrl: API_BASE,
    })
  }

  async startLogin(options: OAuthOptions): Promise<OAuthResult> {
    await shell.openExternal(API_BASE)
    return {
      success: false,
      providerId: options.providerId,
      error: 'Please log in via browser and enter Token manually',
    }
  }

  async validateToken(credentials: Record<string, string>): Promise<TokenValidationResult> {
    const token = credentials.token
    if (!token) return { valid: false, error: 'Token cannot be empty' }

    try {
      const response = await axios.get(`${API_BASE}/api/user`, {
        headers: { Authorization: `Bearer ${token}` },
        timeout: 15000,
        validateStatus: () => true,
      })

      if (response.status !== 200) {
        return { valid: false, error: 'Token is invalid or expired' }
      }

      return {
        valid: true,
        tokenType: 'access',
        accountInfo: {
          userId: response.data.id,
          email: response.data.email,
          name: response.data.name,
        },
      }
    } catch (error) {
      return { valid: false, error: error instanceof Error ? error.message : 'Validation failed' }
    }
  }

  async refreshToken(credentials: Record<string, string>) {
    return null  // Optional
  }
}

export default ProviderAdapter
```

#### Step 4: Register OAuth Adapter

```typescript
// src/main/oauth/adapters/index.ts
export { ProviderAdapter } from './provider'

export function createAdapter(providerType: ProviderType, config: AdapterConfig): BaseOAuthAdapter {
  switch (providerType) {
    // ...existing
    case 'provider-id':
      return new ProviderAdapter(config)
    default:
      throw new Error(`Unsupported provider type: ${providerType}`)
  }
}

export function getSupportedAuthMethods(providerType: ProviderType): string[] {
  switch (providerType) {
    // ...existing
    case 'provider-id':
      return ['manual']
    default:
      return ['manual']
  }
}
```

#### Step 5: Proxy Adapter

```typescript
// src/main/proxy/adapters/<provider>.ts
import axios, { AxiosResponse } from 'axios'
import { Account, Provider } from '../../store/types'

const API_BASE = 'https://api.example.com'

export class ProviderAdapter {
  private provider: Provider
  private account: Account
  private token: string

  constructor(provider: Provider, account: Account) {
    this.provider = provider
    this.account = account
    this.token = account.credentials.token || ''
  }

  async chatCompletion(request: ChatCompletionRequest): Promise<{
    response: AxiosResponse
    sessionId: string
  }> {
    // 1. Get/refresh token
    // 2. Build request
    // 3. Send request
    // 4. Return response
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    return true
  }

  static isProviderProvider(provider: Provider): boolean {
    return provider.id === 'provider-id' || provider.apiEndpoint.includes('example.com')
  }
}

export const providerAdapter = { ProviderAdapter }
```

#### Step 6: Stream Handler

```typescript
// src/main/proxy/adapters/<provider>-stream.ts
import { PassThrough } from 'stream'

export class ProviderStreamHandler {
  private model: string
  private sessionId: string
  private isFirstChunk: boolean = true
  private created: number

  constructor(model: string, sessionId: string, onEnd?: () => void) {
    this.model = model
    this.sessionId = sessionId
    this.created = Math.floor(Date.now() / 1000)
  }

  async handleStream(stream: NodeJS.ReadableStream): Promise<NodeJS.ReadableStream> {
    const transStream = new PassThrough()
    
    stream.on('data', (chunk: Buffer) => {
      // Parse SSE data
      // Convert to OpenAI format
      // Write to transStream
    })

    stream.on('end', () => {
      transStream.write('data: [DONE]\n\n')
      transStream.end()
    })

    return transStream
  }

  async handleNonStream(stream: NodeJS.ReadableStream): Promise<any> {
    // Collect all data
    // Return OpenAI format response
  }

  private createChunk(delta: any, finishReason?: string): string {
    return `data: ${JSON.stringify({
      id: this.sessionId,
      model: this.model,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason: finishReason || null }],
      created: this.created,
    })}\n\n`
  }
}
```

#### Step 7: Register Proxy Adapter

```typescript
// src/main/proxy/adapters/index.ts
export { ProviderAdapter, ProviderStreamHandler, providerAdapter } from './provider'
```

#### Step 8: Add Forwarder Method

```typescript
// src/main/proxy/forwarder.ts
import { ProviderAdapter } from './adapters/provider'
import { ProviderStreamHandler } from './adapters/provider-stream'

// Register the provider in the dispatch table - doForward walks it, there is no if-branch to add:
private readonly providerForwarders: ProviderForwarder[] = [
  // ...existing entries
  {
    name: 'provider-id',
    matches: ProviderAdapter.isProviderProvider,
    forward: (request, account, provider, actualModel, startTime) =>
      this.forwardProvider(request, account, provider, actualModel, startTime),
  },
]

// Add forward method (signature must match the ProviderForwarder forward type):
private async forwardProvider(
  request: ChatCompletionRequest,
  account: Account,
  provider: Provider,
  actualModel: string,
  startTime: number
): Promise<ForwardResult> {
  // Implementation
}
```

#### Step 9: Add UI Translations

```json
// src/renderer/src/i18n/locales/zh-CN.json
{
  "provider-id": {
    "name": "供应商名称",
    "description": "供应商描述",
    "token": "Token",
    "tokenPlaceholder": "请输入 Token",
    "tokenHelp": "从网页版获取 Token",
    "models": {
      "Model-1": "模型 1 描述"
    }
  }
}
```

```json
// src/renderer/src/i18n/locales/en-US.json
{
  "provider-id": {
    "name": "Provider Name",
    "description": "Provider description",
    "token": "Token",
    "tokenPlaceholder": "Enter token",
    "tokenHelp": "Get token from web version",
    "models": {
      "Model-1": "Model 1 description"
    }
  }
}
```

#### Step 10: Add Icon Mapping

```typescript
// src/renderer/src/components/providers/ProviderCard.tsx
import providerIcon from '@/assets/providers/provider.svg'

const providerIcons: Record<string, string> = {
  // ...existing
  'provider-id': providerIcon,
}
```

### AuthType Reference

| Type | Description | Used by | Credential Field |
|------|-------------|-----------|------------------|
| `token` | generic API key | aggregate providers, custom | `apiKey` (aggregate) / `token` (custom) |
| `userToken` | single opaque token | (no shipped provider since the OpenCode runtime retirement) | `token` |
| `cookie` | cookie bundle | custom cookie-based endpoints | provider-defined |

### Web Search Mode Implementation

Three ways to enable web search:

1. **Model Mapping**: Auto-enable via model name
```typescript
const modelLower = request.model.toLowerCase()
if (modelLower.includes('search')) {
  searchEnabled = true
}
```

2. **Custom Parameter**: Via `web_search` parameter
```typescript
if (request.web_search) {
  searchEnabled = true
}
```

3. **Custom Header**: Via request header
```typescript
if (headers['X-Enable-Search']) {
  searchEnabled = true
}
```

### Thinking Mode Implementation

Three ways to enable thinking mode:

1. **Model Mapping**: Auto-enable via model name
```typescript
const modelLower = request.model.toLowerCase()
if (modelLower.includes('r1') || modelLower.includes('think')) {
  thinkingEnabled = true
}
```

2. **Custom Parameter**: Via `reasoning_effort` parameter
```typescript
if (request.reasoning_effort) {
  thinkingEnabled = true
}
```

3. **Custom Header**: Via request header
```typescript
if (headers['X-Enable-Thinking']) {
  thinkingEnabled = true
}
```

### Thinking Content Handling

In stream handler, output thinking content to `reasoning_content` field:

```typescript
if (path === 'thinking') {
  delta.reasoning_content = processedContent
} else {
  delta.content = processedContent
}
```

### Model List Synchronization

**Single source of truth**: the model list lives only in
`src/main/providers/builtin/<provider>.ts` (`supportedModels`). `src/main/store/types.ts` re-exports
it as `BUILTIN_PROVIDERS`, so there is no second array to keep in sync.

### Testing Checklist

- [ ] Provider displays correctly
- [ ] Account can be added
- [ ] Account validation works
- [ ] Streaming chat works
- [ ] Non-streaming chat works
- [ ] Web search mode works
- [ ] Thinking mode works
- [ ] Model mapping works
- [ ] Multi-turn conversation works
- [ ] Session deletion works

## Updating Provider Configuration

Update **one** place: **`src/main/providers/builtin/<provider>.ts`** (model list, description, help
text, endpoint, headers, credential fields).

`initializeDefaultProviders()` in `src/main/store/store.ts` runs on every startup and, for each
builtin provider, force-overwrites `apiEndpoint`, `chatPath`, `supportedModels`, `modelMappings`,
`headers`, `credentialFields` and `description` in the stored record with the values from code. So:

- changes shipped in code reach the UI only after a restart;
- the same fields edited through the UI are discarded on the next startup (`enabled`, `name`,
  `authType` and stored credentials survive, as do per-model on/off choices kept in
  `userModelOverrides`);
- a builtin provider whose id no longer exists in code is deleted from the store at startup.

Example: there is currently no builtin to edit - `builtinProviders` has been empty since the
OpenCode runtime retirement, and `tests/store/provider-sync.test.ts` plus
`tests/providers/provider-endpoint-policy.test.ts` pin that the runtime-backed wiring stayed removed.
Aggregate entries are data, not code: edit `src/main/providers/aggregate/registry.ts` (and the
counts asserted in `tests/aggregate/registry.test.ts`).
