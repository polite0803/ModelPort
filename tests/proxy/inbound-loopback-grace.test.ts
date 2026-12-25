/**
 * 回环头的宽限透传：入口（`/v1/responses`）说要等 180s，chat 侧才可能放宽 ——
 * 断在这条 header 上，回环链路的宽限就整条失效，且现象与「入口没传」长得一样。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { loopbackRequestHeaders } from '../../src/main/proxy/utils/inboundLoopback.ts'

test('给了宽限才带 X-ModelPort-Upstream-Grace-Ms', () => {
  const withGrace = loopbackRequestHeaders({ upstreamGraceMs: 180_000 })
  assert.equal(withGrace['X-ModelPort-Upstream-Grace-Ms'], '180000')

  const withoutGrace = loopbackRequestHeaders({})
  assert.equal(withoutGrace['X-ModelPort-Upstream-Grace-Ms'], undefined)
})

test('非法宽限不进头，客户端凭据照旧透传', () => {
  const headers = loopbackRequestHeaders({
    authorization: "Bearer sk-test",
    upstreamGraceMs: Number.NaN,
  })
  assert.equal(headers['X-ModelPort-Upstream-Grace-Ms'], undefined)
  assert.equal(headers.Authorization, 'Bearer sk-test')
  // 小数毫秒没有意义
  const truncated = loopbackRequestHeaders({ upstreamGraceMs: 180_000.7 })
  assert.equal(truncated['X-ModelPort-Upstream-Grace-Ms'], '180000')
})
