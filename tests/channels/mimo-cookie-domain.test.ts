/**
 * 小米旧账号「凭据未配置或缺少 passToken」回归（2026-12-15 用户报障）。
 *
 * 根因：账号是本次部署前用网页扫码添加的，凭据里没有 `cookieDomain`。
 * 上一版 `mimoSeedCookies()` 只把 passToken 种到单一域：
 * - 旧账号缺域 → 回退到 API 域 `mimo-server-cn.xiaomimimo.com`；
 * - 新账号有域 → 只种 studio 域 `mimo.mi.com`；
 * 而会话建立走 API 域、积分端点走 studio 域，无论哪种「只种一边」，
 * 另一边都拿不到 host-only 的 passToken → 上游 401 → 被误报成缺凭据。
 *
 * 修复：两个域都种；旧凭据无需重新登录即可自愈。
 * 本测试直接 import 零依赖的 `mimo.ts`，绕开 vendor 内部 `.js` import 陷阱。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mimoSeedCookies,
  normalizeCookieDomain,
  parseMimoCredential,
  MIMO_SERVER,
} from '../../vendor/channel-pack/src/mimo.ts'

const API_DOMAIN = new URL(MIMO_SERVER).hostname
const STUDIO_DOMAIN = 'mimo.mi.com'

test('旧凭据（无 cookieDomain）也种到两个域，会话与积分端点都能带上 passToken', () => {
  const seeded = mimoSeedCookies({
    passToken: 'legacy-token',
    cUserId: '123',
    userId: '456',
  })
  assert.ok(seeded[API_DOMAIN], `必须种到 API 域 ${API_DOMAIN}`)
  assert.ok(seeded[STUDIO_DOMAIN], `必须种到 studio 域 ${STUDIO_DOMAIN}`)
  assert.equal(seeded[API_DOMAIN]!.passToken, 'legacy-token')
  assert.equal(seeded[STUDIO_DOMAIN]!.passToken, 'legacy-token')
  assert.equal(seeded[API_DOMAIN]!.cUserId, '123')
  assert.equal(seeded[API_DOMAIN]!.userId, '456')
})

test('新凭据（有 cookieDomain）同样两个域都种，不丢 API 域', () => {
  const seeded = mimoSeedCookies({
    passToken: 'new-token',
    cookieDomain: STUDIO_DOMAIN,
  })
  assert.equal(seeded[STUDIO_DOMAIN]!.passToken, 'new-token')
  assert.equal(seeded[API_DOMAIN]!.passToken, 'new-token')
})

test('cookieDomain 归一：去前导点、小写、空值忽略', () => {
  assert.equal(normalizeCookieDomain('.MIMO.MI.com'), 'mimo.mi.com')
  assert.equal(normalizeCookieDomain('  '), undefined)
  assert.equal(normalizeCookieDomain(undefined), undefined)
})

test('EXPIRED 占位不算有效 passToken（与登录采集一致）', () => {
  assert.equal(parseMimoCredential('{"passToken":"EXPIRED"}'), undefined)
  assert.ok(parseMimoCredential('{"passToken":"valid-token"}'))
})

test('studioCookies 整批种回 studio 域，API 域只留核心三件（2026-12-16 积分修复）', () => {
  const seeded = mimoSeedCookies({
    passToken: 'tok',
    cUserId: '1',
    userId: '2',
    cookieDomain: STUDIO_DOMAIN,
    studioCookies: {
      'st-token': 'sess-value',
      'x-auth': 'zzz',
      'sess': 'EXPIRED',
      'empty': '',
    },
  })
  // studio 域：核心三件 + 登录窗口自然持有的其余会话 cookie。
  assert.equal(seeded[STUDIO_DOMAIN]!['st-token'], 'sess-value')
  assert.equal(seeded[STUDIO_DOMAIN]!.passToken, 'tok')
  assert.equal(seeded[STUDIO_DOMAIN]!.sess, undefined)
  assert.equal(seeded[STUDIO_DOMAIN]!.empty, undefined)
  // API 域：不带 studio 域的会话 cookie。
  assert.equal(seeded[API_DOMAIN]!['st-token'], undefined)
  assert.equal(seeded[API_DOMAIN]!.passToken, 'tok')
})

test('parseMimoCredential  round-trip studioCookies（畸形条目丢弃）', () => {
  const parsed = parseMimoCredential(JSON.stringify({
    passToken: 'tok',
    studioCookies: { ok: '1', bad: '', expired: 'EXPIRED', num: 5 },
  }))
  assert.deepEqual(parsed?.studioCookies, { ok: '1' })
  assert.equal(parseMimoCredential(JSON.stringify({ passToken: 'tok', studioCookies: 'nope' }))?.studioCookies, undefined)
})
