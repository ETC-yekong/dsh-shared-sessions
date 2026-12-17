import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readLiveConfig } from '../lib/config.js'
import { persistDataRoot, readSidecarRoot, sidecarPath, syncSidecar } from '../index.js'

const ORIGINAL = Symbol.for('cordis.original')

async function loadPlugin() {
  const mod = await import('../index.js')
  return mod.default
}

function makeService() {
  const calls = { directory: [], get: [] }
  const service = {
    async directory(path, cwd, signal, missing) {
      calls.directory.push({ path, cwd, signal, missing })
      return `/resolved/${path}`
    },
    get(session) {
      calls.get.push(session)
      // Recorded (foreign) spelling comes back from storage untouched.
      return 'D:\\Share\\proj'
    },
  }
  return { service, calls }
}

function makeCtx(scopeWorkingDirectory, scopeWorkspaceRegistry, scopeWorkspace, scopeSettings) {
  // Deliberately lacks `ctx.on`: apply() gates its sidecar persistence behind
  // `typeof ctx.on`, so unit tests never touch the real ~/.dsh home. The
  // sidecar helpers are exercised directly with an injected temp directory.
  const effects = []
  const ctx = {
    logger: { warn() {} },
    effect(fn, label) { effects.push({ fn, label }) },
    inject(deps, callback) {
      if (deps.length === 1 && deps[0] === 'workingDirectory') {
        callback({ workingDirectory: scopeWorkingDirectory })
      } else if (deps.length === 1 && deps[0] === 'workspaceRegistry') {
        callback({ workspaceRegistry: scopeWorkspaceRegistry })
      } else if (deps.length === 1 && deps[0] === 'workspace') {
        callback({ workspace: scopeWorkspace })
      } else if (deps.length === 1 && deps[0] === 'settings') {
        callback({ settings: scopeSettings })
      } else {
        assert.fail(`unexpected inject deps: ${JSON.stringify(deps)}`)
      }
    },
  }
  return { ctx, effects }
}

/**
 * Minimal stand-in for a cosmokit volatile holder: `get()` returns the current
 * value, and writing through `set()` simulates what the loader's volatile-only
 * config update does after a settings-page edit.
 */
function holder(initial) {
  let current = initial
  return { get: () => current, set(value) { current = value } }
}

const MOUNTS = [{ windows: 'D:\\Share', linux: '/run/media/share' }]

test('plugins default export exposes apply and Config', async () => {
  const plugin = await loadPlugin()
  assert.equal(typeof plugin.apply, 'function')
  assert.ok(plugin.Config && plugin.Config['~standard'])
})

test('Config validation accepts valid input and defaults', async () => {
  const plugin = await loadPlugin()
  const ok = plugin.Config['~standard'].validate({})
  assert.ok(!ok.issues)
  // The volatile path yields holders, the fallback path plain values;
  // readLiveConfig normalizes both so the assertions hold either way.
  const defaults = readLiveConfig(ok.value)
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.fsType, 'auto')
  assert.deepEqual(defaults.mounts, [])
  const ok2 = plugin.Config['~standard'].validate({ mounts: MOUNTS, fsType: 'ntfs', enabled: false })
  assert.ok(!ok2.issues)
  assert.equal(readLiveConfig(ok2.value).fsType, 'ntfs')
})

test('Config validation rejects bad mounts and fsType', async () => {
  const plugin = await loadPlugin()
  assert.ok(plugin.Config['~standard'].validate({ mounts: [{ windows: 1 }] }).issues)
  assert.ok(plugin.Config['~standard'].validate({ fsType: 'btrfs' }).issues)
})

test('directory() translates foreign inputs to native before fs access', async () => {
  const plugin = await loadPlugin()
  const { service, calls } = makeService()
  const { ctx, effects } = makeCtx(service)
  const config = { mounts: MOUNTS, fsType: 'auto', enabled: true }

  plugin.apply(ctx, config)
  assert.equal(effects.length, 1, 'registers itself as an effect')

  await service.directory('D:\\Share\\proj', 'D:\\Share\\proj', null, null)
  assert.equal(calls.directory[0].path, '/run/media/share/proj')
  assert.equal(calls.directory[0].cwd, '/run/media/share/proj')
})

test('directory() passes native (already translated) inputs through unchanged', async () => {
  const plugin = await loadPlugin()
  const { service, calls } = makeService()
  const { ctx } = makeCtx(service)
  plugin.apply(ctx, { mounts: MOUNTS })

  await service.directory('/run/media/share/proj', '/run/media/share', null, null)
  assert.equal(calls.directory[0].path, '/run/media/share/proj')
  assert.equal(calls.directory[0].cwd, '/run/media/share')
})

test('get() translates recorded foreign spelling into native output', async () => {
  const plugin = await loadPlugin()
  const { service } = makeService()
  const { ctx } = makeCtx(service)
  plugin.apply(ctx, { mounts: MOUNTS })

  const result = service.get({ id: 's1' })
  assert.equal(result, '/run/media/share/proj')
})

test('get() result is idempotent for already-native spellings', async () => {
  const plugin = await loadPlugin()
  const service = {
    get() { return '/run/media/share/proj' },
  }
  const { ctx } = makeCtx(service)
  plugin.apply(ctx, { mounts: MOUNTS })
  assert.equal(service.get({ id: 's1' }), '/run/media/share/proj')
})

test('enabled:false wraps but passes through unchanged', async () => {
  const plugin = await loadPlugin()
  const { service } = makeService()
  const { ctx } = makeCtx(service)
  const original = service.get
  plugin.apply(ctx, { enabled: false, mounts: MOUNTS })
  // The wrapper is installed (so flipping the setting later applies live)…
  assert.notEqual(service.get, original)
  // …but disabled means identity translation.
  assert.equal(service.get({ id: 'x' }), 'D:\\Share\\proj')
})

test('empty mounts wraps but passes through unchanged', async () => {
  const plugin = await loadPlugin()
  const { service } = makeService()
  const { ctx } = makeCtx(service)
  const original = service.get
  plugin.apply(ctx, { enabled: true, mounts: [] })
  assert.notEqual(service.get, original)
  assert.equal(service.get({ id: 'x' }), 'D:\\Share\\proj')
})

test('volatile holdings are re-read on every call (live settings edits)', async () => {
  const plugin = await loadPlugin()
  const { service } = makeService()
  const { ctx } = makeCtx(service)
  const mounts = holder(MOUNTS)
  const config = {
    enabled: holder(true),
    fsType: holder('auto'),
    mounts,
  }

  plugin.apply(ctx, config)

  // Active: translation happens.
  assert.equal(service.get({ id: 's1' }), '/run/media/share/proj')

  // Simulate a settings-page edit clearing mounts: next call passes through.
  mounts.set([])
  assert.equal(service.get({ id: 's1' }), 'D:\\Share\\proj')

  // Re-enable mounts, then disable via the enabled holder.
  mounts.set(MOUNTS)
  assert.equal(service.get({ id: 's1' }), '/run/media/share/proj')
  config.enabled.set(false)
  assert.equal(service.get({ id: 's1' }), 'D:\\Share\\proj')
})

test('volatile directory() arguments follow the live mounts', async () => {
  const plugin = await loadPlugin()
  const { service, calls } = makeService()
  const { ctx } = makeCtx(service)
  const mounts = holder(MOUNTS)
  plugin.apply(ctx, { enabled: holder(true), mounts })

  await service.directory('D:\\Share\\proj', 'D:\\Share\\proj', null, null)
  assert.equal(calls.directory[0].path, '/run/media/share/proj')

  mounts.set([])
  await service.directory('D:\\Share\\proj', 'D:\\Share\\proj', null, null)
  assert.equal(calls.directory[1].path, 'D:\\Share\\proj')
})

test('unwraps via symbols.original when a traceable proxy is provided', async () => {
  const plugin = await loadPlugin()
  const { service, calls } = makeService()
  // Simulate the traceable proxy: ctx.workingDirectory proxies the instance,
  // and [ORIGINAL] resolves to the real one.
  const proxy = new Proxy(Object.create(service), {
    get(target, prop) {
      if (prop === ORIGINAL) return service
      return Reflect.get(target, prop)
    },
  })
  const { ctx } = makeCtx(proxy)
  plugin.apply(ctx, { mounts: MOUNTS })

  const result = proxy.get({ id: 's1' })
  assert.equal(result, '/run/media/share/proj')
})

test('disposer restores original methods', async () => {
  const plugin = await loadPlugin()
  const { service } = makeService()
  const { ctx, effects } = makeCtx(service)
  plugin.apply(ctx, { mounts: MOUNTS })

  const disposer = effects[0].fn()
  assert.notEqual(service.get, makeService().service.get)
  disposer()
  // Restored to original implementation
  assert.equal(service.get({ id: 'x' }), 'D:\\Share\\proj')
})

test('early DSH `workspace` service name is wrapped too', async () => {
  const plugin = await loadPlugin()
  const registry = {
    headers: new Map(),
    host: { sessionPath: () => 'D:\\Share\\proj' },
  }
  const { ctx } = makeCtx(undefined, undefined, registry)
  plugin.apply(ctx, { mounts: MOUNTS })
  assert.equal(registry.host.sessionPath('s1'), '/run/media/share/proj')
})

test('pre-0.1.7 settings namespace drives live configuration', async (t) => {
  const tempHome = tempSidecarDir()
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = tempHome
  try {
    const plugin = await loadPlugin()
    const live = {
      enabled: true,
      fsType: 'auto',
      mounts: MOUNTS,
      dataRootWindows: '',
      dataRootLinux: '',
    }
    let registeredName
    const legacyScope = {
      get: () => live,
      watch() { return () => {}; },
    }
    const settings = {
      register(namespace, schema, options) {
        registeredName = namespace
        assert.ok(schema && schema['~standard'])
        assert.equal(options.base.mounts.length, 1)
        return legacyScope
      },
    }
    const { service } = makeService()
    const { ctx } = makeCtx(service, undefined, undefined, settings)
    plugin.apply(ctx, { mounts: MOUNTS })
    if (registeredName === undefined) {
      t.skip('schemastery unavailable; legacy settings registration skipped')
      return
    }
    assert.equal(registeredName, 'dsh-shared-sessions')
    assert.equal(service.get({ id: 's1' }), '/run/media/share/proj')

    live.mounts = []
    assert.equal(service.get({ id: 's1' }), 'D:\\Share\\proj')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})

/* ── data-root sidecar ─────────────────────────────────────────────────── */

function tempSidecarDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-shared-sessions-test-'))
}

test('sidecarPath honours DSH_HOME and falls back to ~/.dsh', () => {
  const rel = 'shared-sessions' + '/data-root.json'
  const envHome = '/tmp/somewhere/dsh-home'
  assert.equal(
    sidecarPath({ DSH_HOME: envHome }),
    join(envHome, rel),
  )
  // unset/blank DSH_HOME falls back to the OS home default
  assert.equal(
    sidecarPath({ DSH_HOME: '' }),
    join(process.env.HOME || '', '.dsh', rel),
  )
  assert.equal(
    sidecarPath({}),
    join(process.env.HOME || '', '.dsh', rel),
  )
  // tilde prefixes expand like dsh-home-paths resolveRoot
  assert.equal(
    sidecarPath({ DSH_HOME: '~' }),
    join(process.env.HOME || '', rel),
  )
  assert.equal(
    sidecarPath({ DSH_HOME: '~/dsh-home' }),
    join(process.env.HOME || '', 'dsh-home', rel),
  )
  assert.equal(
    sidecarPath({ DSH_HOME: '~\\dsh-home' }),
    join(process.env.HOME || '', 'dsh-home', rel),
  )
})

test('persistDataRoot writes and clears the sidecar atomically', () => {
  const dir = tempSidecarDir()
  try {
    const file = join(dir, 'data-root.json')
    assert.equal(existsSync(file), false)
    persistDataRoot(dir, '  /run/media/share/dsh-data  ')
    assert.equal(existsSync(file), true)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { root: '/run/media/share/dsh-data' })
    assert.equal(readSidecarRoot(join(dir, 'data-root.json')), '/run/media/share/dsh-data')

    // clearing removes the whole directory
    persistDataRoot(dir, '')
    assert.equal(existsSync(dir), false)
    assert.equal(readSidecarRoot(join(dir, 'data-root.json')), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('syncSidecar persists only when the live value changed', () => {
  const dir = tempSidecarDir()
  const sidecar = join(dir, 'data-root.json')
  const current = {
    dataRootWindows: 'D:\\Share\\dsh-data',
    dataRootLinux: '/run/media/share/dsh-data',
    dataRoot: '/run/media/share/dsh-data',
  }
  try {
    syncSidecar(() => current, () => sidecar)
    assert.equal(readSidecarRoot(sidecar), '/run/media/share/dsh-data')

    // same value: no rewrite
    const mtime = statSync(sidecar).mtimeMs
    syncSidecar(() => current, () => sidecar)
    assert.equal(statSync(sidecar).mtimeMs, mtime)

    // edited value: rewrite
    syncSidecar(() => ({ ...current, dataRoot: '/run/media/share/other' }), () => sidecar)
    assert.equal(readSidecarRoot(sidecar), '/run/media/share/other')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
