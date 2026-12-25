/**
 * 瞬时模型拥挤（「模型服务当前繁忙，请稍候」）的冷却：固定 15 秒，不指数升级。
 *
 * 现网复现（2026-12-26 00:01–00:05）：loomy 对同一账号交替返回 200 与 429
 * 「模型服务当前繁忙，请稍候」（失败 0.15–0.5s 返回，GLS/DeepSeek 同时可成），
 * 属上游模型侧容量信号而非账号配额受限。修复前每次 429 都走 (账号, 模型) 档的
 * 60s→120s→…→600s 指数退避：繁忙持续两三分钟就足以把冷却翻到数分钟，此后钉住
 * 该模型的 `stable` 路由只回 `model_temporarily_unavailable`「retry in 120s」，
 * 即使上游已经恢复也继续短路 —— 用户体感即「讯飞模型长时间无法使用」。
 *
 * 两个证明面：
 * 1. 判据窄：只认上游繁忙原话，裸 429 与普通限流措辞不命中；
 * 2. 落库：固定短冷却连撞不翻倍；上游明写更晚 Retry-After 时取更晚者；成功清除。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { AccountRuntime } from '../../src/main/proxy/accountRuntime.ts'
import {
  isUpstreamModelBusyFailure,
  MODEL_BUSY_COOLDOWN_MS,
  modelBusyCooldownMs,
} from '../../src/main/proxy/failover.ts'

const NOW = 1_800_000_000_000

test('判据只认模型服务繁忙原话，不误伤普通 429 限流', () => {
  assert.equal(isUpstreamModelBusyFailure('loomy: 模型服务当前繁忙，请稍候 [request_id: chatcmpl-x]'), true)
  assert.equal(isUpstreamModelBusyFailure('模型繁忙，请稍候'), true)
  assert.equal(isUpstreamModelBusyFailure('rate limit exceeded'), false)
  assert.equal(isUpstreamModelBusyFailure('loomy: 请求过于频繁，请稍后再试'), false)
  assert.equal(isUpstreamModelBusyFailure(undefined), false)
})

test('只有 429 + 繁忙原文才走固定短冷却；普通 429 返回 undefined 交给指数退避', () => {
  assert.equal(
    modelBusyCooldownMs({ status: 429, message: 'loomy: 模型服务当前繁忙，请稍候' }),
    MODEL_BUSY_COOLDOWN_MS,
  )
  assert.equal(modelBusyCooldownMs({ status: 429, message: 'rate limit exceeded' }), undefined)
  assert.equal(modelBusyCooldownMs({ status: 500, message: '模型服务当前繁忙，请稍候' }), undefined)
  assert.equal(modelBusyCooldownMs({ status: 429 }), undefined)
  assert.equal(MODEL_BUSY_COOLDOWN_MS, 15_000)
})

test('固定短冷却：连续失败不翻倍，到期后按同档重来，成功即清', () => {
  const runtime = new AccountRuntime()

  assert.equal(runtime.recordTransientBusyCooldown('a', 'm', NOW), MODEL_BUSY_COOLDOWN_MS)
  assert.equal(runtime.isCooling('a', NOW + 1_000, 'm'), true)
  assert.equal(runtime.snapshot('a', NOW + 1_000, 'm').coolingUntil, NOW + MODEL_BUSY_COOLDOWN_MS)
  assert.equal(runtime.isCooling('a', NOW + MODEL_BUSY_COOLDOWN_MS, 'm'), false)

  const later = NOW + MODEL_BUSY_COOLDOWN_MS + 1
  assert.equal(runtime.recordTransientBusyCooldown('a', 'm', later), MODEL_BUSY_COOLDOWN_MS)
  assert.equal(runtime.snapshot('a', later + 1_000, 'm').coolingUntil, later + MODEL_BUSY_COOLDOWN_MS)

  runtime.recordSuccess('a', 'm')
  assert.equal(runtime.isCooling('a', later + 1_000, 'm'), false)
})

test('上游明写更晚的 Retry-After 时取更晚者（事实优先于估计）', () => {
  assert.equal(
    modelBusyCooldownMs({ status: 429, message: '模型服务当前繁忙，请稍候', retryAfterMs: 90_000 }),
    90_000,
  )
  const runtime = new AccountRuntime()
  assert.equal(runtime.recordTransientBusyCooldown('a', 'm', NOW, 90_000), 90_000)
})

test('繁忙冷却不污染之后真限流的 60s 起步档', () => {
  const runtime = new AccountRuntime()
  runtime.recordTransientBusyCooldown('a', 'm', NOW)
  // 冷却过期，档位在读取时摘掉
  assert.equal(runtime.isCooling('a', NOW + MODEL_BUSY_COOLDOWN_MS, 'm'), false)
  // 随后上游给真 429 限流（无模型档历史）→ 仍从 60s 起步
  assert.equal(runtime.recordFailure('a', 429, NOW + 20_000, 'm'), 60_000)
})
