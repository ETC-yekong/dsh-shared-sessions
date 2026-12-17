import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildVolatileConfig,
  buildPlainConfig,
  buildFallbackConfig,
  createConfig,
  readLiveConfig,
  FS_TYPES,
} from '../lib/config.js'
import { createRequire } from 'node:module'

/**
 * Resolve a real @deepseek-ai/schemastery when this checkout sits inside a DSH
 * profile (tests run from the shared volume, where the plugin itself cannot
 * resolve it — the whole point of the adaptive schema). The volatile builder
 * is exercised directly with that instance; when it is unavailable the
 * volatile tests are skipped rather than failing.
 */
function zFromProfile() {
  const base = process.env.DSH_PROFILE_DIR
  if (!base) return null
  try {
    const req = createRequire(`${base}/package.json`)
    const mod = req('@deepseek-ai/schemastery')
    return mod?.default ?? mod
  } catch {
    return null
  }
}

const MOUNTS = [{ windows: 'D:\\Share', linux: '/run/media/share' }]

test('FS_TYPES shape', () => {
  assert.deepEqual(FS_TYPES, ['auto', 'ntfs', 'exfat', 'ext4'])
})

test('readLiveConfig normalizes plain values and fills defaults', () => {
  const empty = { dataRootWindows: '', dataRootLinux: '', dataRoot: '' }
  assert.deepEqual(readLiveConfig(undefined), { enabled: true, fsType: 'auto', mounts: [], ...empty })
  assert.deepEqual(readLiveConfig({ enabled: false }), { enabled: false, fsType: 'auto', mounts: [], ...empty })
  assert.deepEqual(readLiveConfig({ mounts: MOUNTS }), { enabled: true, fsType: 'auto', mounts: MOUNTS, ...empty })
  // non-array mounts degrade to the empty list
  assert.deepEqual(readLiveConfig({ mounts: 'nope' }), { enabled: true, fsType: 'auto', mounts: [], ...empty })
})

test('readLiveConfig unwraps volatile holders when present', () => {
  let current = MOUNTS
  const holder = { get: () => current }
  const empty = { dataRootWindows: '', dataRootLinux: '', dataRoot: '' }
  const config = {
    enabled: { get: () => false },
    mounts: holder,
    dataRootWindows: { get: () => 'D:\\Share\\dsh-data' },
    dataRootLinux: { get: () => '' },
  }
  assert.deepEqual(readLiveConfig(config), {
    enabled: false, fsType: 'auto', mounts: MOUNTS,
    dataRootWindows: 'D:\\Share\\dsh-data', dataRootLinux: '', dataRoot: '',
  })
  current = []
  assert.deepEqual(readLiveConfig(config), {
    enabled: false, fsType: 'auto', mounts: [],
    dataRootWindows: 'D:\\Share\\dsh-data', dataRootLinux: '', dataRoot: '',
  })
  // a Windows platform selects dataRootWindows (this CI runs on linux)
  assert.equal(readLiveConfig(config, 'win32').dataRoot, 'D:\\Share\\dsh-data')
})

test('fallback schema enforces shape and defaults', () => {
  const Config = buildFallbackConfig()
  const ok = Config['~standard'].validate({})
  assert.ok(!ok.issues)
  assert.deepEqual(ok.value, {
    enabled: true, fsType: 'auto', mounts: [],
    dataRootWindows: '', dataRootLinux: '',
  })
  assert.ok(Config['~standard'].validate({ mounts: [{ windows: 1 }] }).issues)
  assert.ok(Config['~standard'].validate({ fsType: 'btrfs' }).issues)
  assert.ok(Config['~standard'].validate({ enabled: 'yes' }).issues)
  assert.ok(Config['~standard'].validate({ dataRootWindows: 42 }).issues)
  assert.ok(Config['~standard'].validate({ dataRootLinux: {} }).issues)
})

test('createConfig falls back when schemastery is unresolvable', () => {
  const Config = createConfig(() => {
    throw new Error('MODULE_NOT_FOUND')
  })
  assert.ok(Config['~standard'])
  assert.deepEqual(Config['~standard'].validate({}).value, {
    enabled: true, fsType: 'auto', mounts: [],
    dataRootWindows: '', dataRootLinux: '',
  })
})

const z = zFromProfile()
const volatileTS = z ? test : test.skip

volatileTS('volatile schema validates to holders with live values', () => {
  const Config = buildVolatileConfig(z)
  const ok = Config['~standard'].validate({})
  assert.ok(!ok.issues)
  const live = readLiveConfig(ok.value)
  assert.equal(live.enabled, true)
  assert.equal(live.fsType, 'auto')
  assert.deepEqual(live.mounts, [])
  assert.equal(live.dataRootWindows, '')
  assert.equal(live.dataRootLinux, '')
  // rejects bad values just like the fallback
  assert.ok(Config['~standard'].validate({ mounts: [{ windows: 1 }] }).issues)
  assert.ok(Config['~standard'].validate({ fsType: 'btrfs' }).issues)
})

volatileTS('volatile holders update after validation re-runs', () => {
  const Config = buildVolatileConfig(z)
  const first = readLiveConfig(Config['~standard'].validate({ mounts: MOUNTS }).value)
  assert.deepEqual(first.mounts, MOUNTS)
  // a "form edit" re-validates the new raw config; the new holder carries the edit
  const second = readLiveConfig(Config['~standard'].validate({ mounts: [], enabled: false }).value)
  assert.equal(second.enabled, false)
  assert.deepEqual(second.mounts, [])
  // the first holder is untouched (per-validation snapshots), matching cosmokit
  // createVolatile semantics where the loader rewrites refs on update
  assert.deepEqual(
    readLiveConfig(Config['~standard'].validate({ mounts: MOUNTS }).value).mounts,
    MOUNTS,
  )
})

volatileTS('volatile schema is a native config schema (settings page)', () => {
  const Config = buildVolatileConfig(z)
  const native = Symbol.for('schemastery')
  assert.equal(Reflect.get(Config, native), true, 'carries Symbol.for("schemastery")')
  assert.equal(typeof Reflect.get(Config, 'type'), 'string')
  assert.ok(Reflect.get(Config, 'meta') !== null && typeof Reflect.get(Config, 'meta') === 'object')
})

volatileTS('plain schema validates to plain values for the old settings API', () => {
  const Config = buildPlainConfig(z)
  const ok = Config['~standard'].validate({})
  assert.ok(!ok.issues)
  assert.equal(typeof ok.value.enabled, 'boolean')
  assert.equal(ok.value.enabled, true)
  assert.deepEqual(ok.value.mounts, [])
})
