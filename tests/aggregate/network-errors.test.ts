/**
 * 聚合上游网络失败归层（`classifyNetworkError`）与瞬时失败自动重试
 * （`withTransientNetworkRetry`）的行为台。
 *
 * 背景：加速/TUN 客户端没起来时，域名解析到 fake-IP（如 198.18.0.215），
 * 连接被拒（ECONNREFUSED）。这类失败「立刻发生、成因在本地」，
 * 给 1.5 s 收尾窗口自动重试一次；慢失败（超时/TLS）重试只是双倍等待，不重。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  classifyNetworkError,
  withTransientNetworkRetry,
} from '../../src/main/providers/aggregate/networkErrors.ts'

function errWithCode(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

test('ECONNREFUSED → connection_refused，detail 上补请求想去的域名:端口', () => {
  const { kind, detail } = classifyNetworkError(
    errWithCode('ECONNREFUSED', 'connect ECONNREFUSED 198.18.0.215:443'),
    'https://ai.ctaigw.cn/v1/models',
  )
  assert.equal(kind, 'connection_refused')
  // 报文里保留真实连到的 IP，追加请求目标的域名:端口（fake-IP 与域名不一致时一眼看出）
  assert.match(detail, /198\.18\.0\.215:443/)
  assert.match(detail, /ai\.ctaigw\.cn:443/)
})

test('ENOTFOUND / EAI_AGAIN → dns_failed', () => {
  assert.equal(
    classifyNetworkError(errWithCode('ENOTFOUND', 'getaddrinfo ENOTFOUND a.cn'), 'https://a.cn/x').kind,
    'dns_failed',
  )
  assert.equal(
    classifyNetworkError(errWithCode('EAI_AGAIN', 'queryA EAI_AGAIN a.cn'), 'https://a.cn/x').kind,
    'dns_failed',
  )
})

test('ETIMEDOUT → timeout；axios 请求超时（ECONNABORTED + timeout 报文）也是 timeout', () => {
  assert.equal(
    classifyNetworkError(errWithCode('ETIMEDOUT', 'connect ETIMEDOUT 1.2.3.4:443'), 'https://a.cn').kind,
    'timeout',
  )
  assert.equal(
    classifyNetworkError(errWithCode('ECONNABORTED', 'timeout of 20000ms exceeded'), 'https://a.cn').kind,
    'timeout',
  )
})

test('ECONNRESET / EPIPE / 非超时的 ECONNABORTED → connection_reset', () => {
  assert.equal(
    classifyNetworkError(errWithCode('ECONNRESET', 'read ECONNRESET'), 'https://a.cn').kind,
    'connection_reset',
  )
  assert.equal(
    classifyNetworkError(errWithCode('EPIPE', 'write EPIPE'), 'https://a.cn').kind,
    'connection_reset',
  )
  assert.equal(
    classifyNetworkError(errWithCode('ECONNABORTED', 'socket hang up'), 'https://a.cn').kind,
    'connection_reset',
  )
})

test('TLS 类（ERR_SSL_* / CERT* / EPROTO）→ tls_failed；未归类 → unknown，detail 原样保留目标标注', () => {
  assert.equal(
    classifyNetworkError(errWithCode('ERR_SSL_WRONG_VERSION_NUMBER', 'wrong version number'), 'https://a.cn').kind,
    'tls_failed',
  )
  assert.equal(
    classifyNetworkError(errWithCode('EPROTO', 'wrong version number'), 'https://a.cn').kind,
    'tls_failed',
  )
  const { kind, detail } = classifyNetworkError(new Error('Network Error'), 'https://a.cn:8443/x')
  assert.equal(kind, 'unknown')
  assert.equal(detail, 'Network Error（实际目标 a.cn:8443）')
})

test('瞬时失败自动重试一次；非瞬时失败不重试', async () => {
  let calls = 0
  const result = await withTransientNetworkRetry(async () => {
    calls += 1
    if (calls === 1) throw errWithCode('ECONNREFUSED', 'connect ECONNREFUSED 198.18.0.215:443')
    return 'ok'
  }, 'https://ai.ctaigw.cn/v1/models')
  assert.equal(result, 'ok')
  assert.equal(calls, 2)

  calls = 0
  await assert.rejects(
    withTransientNetworkRetry(async () => {
      calls += 1
      throw errWithCode('ERR_SSL_WRONG_VERSION_NUMBER', 'wrong version number')
    }, 'https://a.cn'),
  )
  assert.equal(calls, 1)
})
