import { test } from 'node:test'
import assert from 'node:assert/strict'

const { bootstrapStore } = await import('../routes/harness.mjs')

/**
 * The console used to expose an "Enable Authentication" switch that no auth decision
 * ever read: authentication is on exactly when at least one enabled key exists. The
 * switch is retired; old data.json files still carry the key, and a renderer mirror
 * may keep writing it, so the read-side normalization must keep it out of the config.
 */
test('the retired authentication switch never lives back into the running config', async (t) => {
  const harness = await bootstrapStore({
    initialData: {
      requestLogs: [],
      config: {
        // A sibling key that is still valid: it survives, proving the assertion below
        // is about the field being stripped and not about the fixture being empty.
        retryCount: 5,
        enableApiKey: true,
        apiKeys: [],
      },
    },
  })
  t.after(() => harness.dispose())
  const sm = harness.storeManager

  const config = sm.getConfig() as unknown as Record<string, unknown>
  assert.equal(config.retryCount, 5, 'the valid sibling key must survive normalization')
  assert.equal(
    'enableApiKey' in config,
    false,
    'the retired switch must not be reported as a writable config key by the management API',
  )

  const afterWrite = sm.updateConfig({ enableApiKey: true } as never) as unknown as Record<string, unknown>
  assert.equal('enableApiKey' in afterWrite, false, 'a renderer write must not bring the dead switch back')
  const onDisk = harness.dataFile().config as Record<string, unknown>
  assert.equal('enableApiKey' in onDisk, false, 'the persisted config must not keep the dead switch either')
})
