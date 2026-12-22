import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PHANTHY_CLI_VERSION,
  PHANTHY_USER_AGENT,
  collectPhanthyDeviceFingerprint,
  phanthyClientHeaders,
  phanthyDefaultGateway,
  phanthyDeviceHeader,
  stripPhanthyApiKey,
} from '../../vendor/channel-pack/src/phanthy-client.ts'
import { PHANTHY } from '../../vendor/channel-pack/src/phanthy-product.ts'

test('客户端头逐字对齐官方 phanthy-codeo 的 nM4 / Ub9 / ntB', () => {
  const headers = phanthyClientHeaders()
  assert.equal(PHANTHY_CLI_VERSION, '0.2.21')
  assert.equal(PHANTHY_USER_AGENT, 'phanthy-codeo/0.2.21')
  assert.equal(headers['X-Phanthy-Product'], 'phanthy_code')
  assert.equal(headers['X-Phanthy-Client-Source'], 'cli')
  assert.equal(headers['User-Agent'], 'phanthy-codeo/0.2.21')
  assert.equal(headers['x-phanthy-client'], 'cli')
  assert.equal(typeof headers['x-phanthy-cli-device'], 'string')
  assert.ok(headers['x-phanthy-cli-device'].length > 20)
})

test('设备指纹是官方 VL7 的 base64url JSON，字段与上限一致', () => {
  const raw = Buffer.from(phanthyDeviceHeader(), 'base64url').toString('utf8')
  const fingerprint = JSON.parse(raw) as Record<string, unknown>
  assert.equal(fingerprint.version, 1)
  assert.equal(fingerprint.cliVersion, PHANTHY.cliVersion)
  assert.equal(fingerprint.platform, process.platform)
  assert.equal(fingerprint.arch, process.arch)
  assert.ok(typeof fingerprint.collectedAt === 'string')
  assert.ok(Array.isArray(fingerprint.ipCandidates))
  assert.ok(Array.isArray(fingerprint.networkInterfaces))
  assert.ok(Array.isArray(fingerprint.routes))
  assert.equal(phanthyDeviceHeader(), phanthyDeviceHeader(), '同一进程内指纹应稳定')
  assert.deepEqual(Object.keys(collectPhanthyDeviceFingerprint()), [
    'version', 'collectedAt', 'cliVersion', 'hostname', 'username', 'platform',
    'arch', 'osRelease', 'ipCandidates', 'networkInterfaces', 'routes', 'defaultGateway',
  ])
})

test('默认网关解析覆盖 Linux / macOS / Windows 三种路由格式', () => {
  assert.equal(phanthyDefaultGateway(['default via 172.29.147.1 dev eth0', '172.29.0.0/16 dev eth0']), '172.29.147.1')
  assert.equal(phanthyDefaultGateway(['gateway: 192.168.1.1']), '192.168.1.1')
  assert.equal(phanthyDefaultGateway(['0.0.0.0 0.0.0.0 10.0.0.1 10.0.0.2 5']), '10.0.0.1')
  assert.equal(phanthyDefaultGateway(['no route here']), null)
})

test('绝不发送 x-api-key（官方 nM4 会先删掉它）', () => {
  const cleaned = stripPhanthyApiKey({
    'x-api-key': 'sk-should-not-leak',
    'X-API-KEY': 'sk-also-no',
    ...phanthyClientHeaders(),
  })
  assert.equal('x-api-key' in cleaned, false)
  assert.equal('X-API-KEY' in cleaned, false)
  assert.equal(cleaned['X-Phanthy-Client-Source'], 'cli')
  assert.equal(cleaned['x-phanthy-cli-device'], phanthyDeviceHeader())
})
