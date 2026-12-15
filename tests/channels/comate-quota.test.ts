import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchComateFreeQuota } from '../../vendor/channel-pack/src/comate-quota.ts'

/**
 * 文心快码额度查询的契约。
 *
 * 主动读官方 CLI 的 `/api/v2/api/models/info/autoModelCheck`。2026-12-15
 * 核实 `@comate/comatecli@2.0.0` 的 dist 后更正：响应 `data` 里**本来就有
 * 数字额度**（`used_quota`/`month_quota_limit`/`remaining_quota`/
 * `request_count`/`is_unlimited`），官方 TUI 按人民币渲染「已用 / 月上限」。
 * 此前只读 `autoModel` 状态、把数字丢了，面板只显示「已用尽/可用」——
 * 这是漏读，不是上游没有数字。`data.autoModel` 非空仍作超限标记。
 *
 * 本测试钉住：面板必须主动查上游、读出数字、查询失败绝不编造。
 */

const credential = { license: 'probe-license-xyz' }

const endpoint = {
  apiOrigin: 'https://comate.baidu.com',
  apiPrefix: '/api',
  clientVersion: '2.0.0',
  clientName: 'zulucli',
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('autoModelCheck：data.autoModel 非空 ⇒ 额度已用尽', async () => {
  let seenUrl = ''
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: (async (url: string) => {
      seenUrl = String(url)
      return jsonResponse({
        status: 'OK',
        message: '操作成功！',
        data: { autoModel: 'ernie-free-auto', userActions: null },
      })
    }) as unknown as typeof fetch,
  })
  assert.equal(result.status, 'limited')
  assert.match(String((result as { note?: string }).note), /ernie-free-auto/)
  // 官方把 license 放在 `key` 查询参数里（不是 `license`）。
  assert.match(seenUrl, /autoModelCheck\?/)
  assert.match(seenUrl, /key=probe-license-xyz/)
})

test('autoModelCheck：data.autoModel 为空 ⇒ 额度可用', async () => {
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: (async () => jsonResponse({
      status: 'OK',
      message: '操作成功！',
      data: { autoModel: '' },
    })) as unknown as typeof fetch,
  })
  assert.equal(result.status, 'available')
})

test('autoModelCheck：官方 TUI 同款数字额度必须读出来', async () => {
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: (async () => jsonResponse({
      status: 'OK',
      data: {
        autoModel: '',
        used_quota: 229.16,
        month_quota_limit: 1500,
        remaining_quota: 1270.84,
        request_count: 128,
        is_unlimited: false,
      },
    })) as unknown as typeof fetch,
  })
  assert.equal(result.status, 'available')
  assert.ok('numbers' in result, '必须带出数字额度，不能再只给状态词')
  const numbers = (result as { numbers: Record<string, number | boolean> }).numbers
  assert.equal(numbers.usedQuota, 229.16)
  assert.equal(numbers.monthQuotaLimit, 1500)
  assert.equal(numbers.remainingQuota, 1270.84)
  assert.equal(numbers.requestCount, 128)
  assert.equal(numbers.isUnlimited, false)
})

test('autoModelCheck：无限额账号给出 is_unlimited', async () => {
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: (async () => jsonResponse({
      status: 'OK',
      data: { autoModel: '', used_quota: 12.5, is_unlimited: true },
    })) as unknown as typeof fetch,
  })
  const numbers = (result as { numbers?: { isUnlimited: boolean } }).numbers
  assert.equal(numbers?.isUnlimited, true)
})

test('autoModelCheck：data 为 null ⇒ 可用（上游说「没有记录」，不是查询失败）', async () => {
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: (async () => jsonResponse({
      status: 'OK',
      message: '操作成功！',
      data: null,
    })) as unknown as typeof fetch,
  })
  // 官方对 data=null 同样按 `exceeded:false` 处理。
  assert.equal(result.status, 'available')
  assert.equal('error' in result, false)
})

test('autoModelCheck：上游报错 ⇒ 走 error 通道，绝不报「额度未知」', async () => {
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: (async () => jsonResponse({
      status: 'INTERNAL_SERVER_ERROR',
      message: '内部错误',
      data: null,
    })) as unknown as typeof fetch,
  })
  assert.equal('error' in result, true)
  assert.match(String((result as { error: string }).error), /额度查询失败/)
})

test('autoModelCheck：网络异常 ⇒ 走 error 通道', async () => {
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: (async () => { throw new Error('ECONNRESET') }) as unknown as typeof fetch,
  })
  assert.equal('error' in result, true)
  assert.match(String((result as { error: string }).error), /ECONNRESET/)
})

test('autoModelCheck：HTTP 非 2xx ⇒ 走 error 通道', async () => {
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: (async () => jsonResponse({ status: 'OK' }, 500)) as unknown as typeof fetch,
  })
  assert.equal('error' in result, true)
  assert.match(String((result as { error: string }).error), /HTTP 500/)
})

test('autoModelCheck：额度用尽时优先取上游引导文案', async () => {
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: (async () => jsonResponse({
      status: 'OK',
      data: {
        autoModel: 'ernie-free-auto',
        userActions: { cards: [{ message: '赠送额度已用尽，请升级套餐' }], headerMessage: '头部' },
      },
    })) as unknown as typeof fetch,
  })
  assert.equal(result.status, 'limited')
  assert.equal((result as { note?: string }).note, '赠送额度已用尽，请升级套餐')
})
