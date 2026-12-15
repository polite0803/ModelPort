import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchComateFreeQuota } from '../../vendor/channel-pack/src/comate-quota.ts'

/**
 * 文心快码额度查询的契约（2026-12-15 逐行核对官方 dist 后更正）。
 *
 * 官方 `@comate/comatecli@2.0.0` / `@comate/zulu@1.8.4` 把两件事拆成两个端点：
 * - `autoModelCheck` 只给状态：`data.autoModel` 非空 ⇒ 已降级到 Auto 免费模式；
 * - `daily_cost` 才给数字：`used_quota`/`month_quota_limit`/`remaining_quota`/
 *   `request_count`/`is_unlimited`，TUI 按人民币渲染「已用 / 月上限」。
 *
 * 上一版把数字字段错误地绑到 `autoModelCheck`，面板因此只能显示
 * 「已用尽/可用」——这是取数端点归因错误，不是上游没有数字。
 *
 * 本测试钉住：状态与数字分别从两个官方端点读取；任一失败都不编造数字。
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

/** 默认两个端点都成功；用例可覆盖任一路径。 */
function routingFetcher(overrides: {
  statusData?: unknown
  status?: string
  numbersData?: unknown
  numbersStatus?: string
  seen?: string[]
} = {}): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input)
    overrides.seen?.push(url)
    if (url.includes('autoModelCheck')) {
      return jsonResponse({
        status: overrides.status ?? 'OK',
        message: '操作成功！',
        data: overrides.statusData ?? { autoModel: '' },
      })
    }
    if (url.includes('daily_cost')) {
      return jsonResponse({
        status: overrides.numbersStatus ?? 'OK',
        message: '操作成功！',
        data: overrides.numbersData ?? null,
      })
    }
    return jsonResponse({ status: 'NOT_FOUND' }, 404)
  }) as unknown as typeof fetch
}

test('autoModelCheck：data.autoModel 非空 ⇒ 额度已用尽，并带上游引导文案', async () => {
  const seen: string[] = []
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: routingFetcher({
      seen,
      statusData: {
        autoModel: 'ernie-free-auto',
        userActions: { cards: [{ message: '赠送额度已用尽，请升级套餐' }], headerMessage: '头部' },
      },
    }),
  })
  assert.equal(result.status, 'limited')
  assert.equal((result as { note?: string }).note, '赠送额度已用尽，请升级套餐')
  assert.ok(seen.some(url => url.includes('autoModelCheck?')))
  // 官方把 license 放在 `key` 查询参数里（不是 `license`）。
  assert.ok(seen.some(url => url.includes('key=probe-license-xyz')))
})

test('daily_cost：官方 TUI 同款数字额度必须单独读出来', async () => {
  const seen: string[] = []
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: routingFetcher({
      seen,
      numbersData: {
        used_quota: 229.16,
        month_quota_limit: 1500,
        remaining_quota: 1270.84,
        request_count: 128,
        is_unlimited: false,
      },
    }),
  })
  assert.equal(result.status, 'available')
  assert.ok('numbers' in result, '必须带出数字额度，不能再只给状态词')
  const numbers = (result as { numbers: Record<string, number | boolean> }).numbers
  assert.equal(numbers.usedQuota, 229.16)
  assert.equal(numbers.monthQuotaLimit, 1500)
  assert.equal(numbers.remainingQuota, 1270.84)
  assert.equal(numbers.requestCount, 128)
  assert.equal(numbers.isUnlimited, false)
  // 数字来自 daily_cost，不是 autoModelCheck。
  assert.ok(seen.some(url => /daily_cost\?username=probe-license-xyz/.test(url)))
})

test('daily_cost：无限额账号给出 is_unlimited 与月上限', async () => {
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: routingFetcher({
      numbersData: { used_quota: 12.5, month_quota_limit: 1500, is_unlimited: true },
    }),
  })
  const numbers = (result as { numbers?: { isUnlimited: boolean; remainingQuota: number } }).numbers
  assert.equal(numbers?.isUnlimited, true)
  assert.equal(numbers?.remainingQuota, 1500)
})

test('daily_cost 返回 null ⇒ 数字缺席，绝不编造 0', async () => {
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: routingFetcher({ numbersData: null }),
  })
  assert.equal(result.status, 'available')
  assert.equal('numbers' in result, false)
})

test('daily_cost 失败 ⇒ 数字缺席但状态照常返回', async () => {
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('daily_cost')) return jsonResponse({ status: 'OK' }, 500)
      return jsonResponse({ status: 'OK', data: { autoModel: '' } })
    }) as unknown as typeof fetch,
  })
  assert.equal(result.status, 'available')
  assert.equal('numbers' in result, false)
})

test('autoModelCheck：data 为 null ⇒ 可用（上游说「没有记录」，不是查询失败）', async () => {
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: routingFetcher({ statusData: null }),
  })
  assert.equal(result.status, 'available')
  assert.equal('error' in result, false)
})

test('autoModelCheck：上游报错 ⇒ 走 error 通道，绝不报「额度未知」', async () => {
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: routingFetcher({ status: 'INTERNAL_SERVER_ERROR' }),
  })
  assert.equal('error' in result, true)
  assert.match(String((result as { error: string }).error), /额度状态查询失败/)
})

test('autoModelCheck：网络异常 ⇒ 走 error 通道', async () => {
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: (async (input: string | URL | Request) => {
      if (String(input).includes('autoModelCheck')) throw new Error('ECONNRESET')
      return jsonResponse({ status: 'OK', data: null })
    }) as unknown as typeof fetch,
  })
  assert.equal('error' in result, true)
  assert.match(String((result as { error: string }).error), /ECONNRESET/)
})

test('autoModelCheck：HTTP 非 2xx ⇒ 走 error 通道', async () => {
  const result = await fetchComateFreeQuota(credential, endpoint, {
    fetcher: (async (input: string | URL | Request) => {
      if (String(input).includes('autoModelCheck')) return jsonResponse({ status: 'OK' }, 500)
      return jsonResponse({ status: 'OK', data: null })
    }) as unknown as typeof fetch,
  })
  assert.equal('error' in result, true)
  assert.match(String((result as { error: string }).error), /HTTP 500/)
})
