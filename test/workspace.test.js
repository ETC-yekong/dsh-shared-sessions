import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTranslator } from '../lib/translate.js'
import { wrapWorkspaceRegistry } from '../index.js'

/**
 * Tests for the workspace-registry path translation layer (lib/workspace.js).
 *
 * The real `WorkspaceRegistry` (in @deepseek-ai/dsh-workspace) canonicalizes
 * stored path spellings directly — `attachSession` does
 * `realpathNormalize(header.cwd)` and compares against the stored
 * `record.path`, bypassing the `workingDirectory` service. These tests build
 * a synthetic registry that mirrors the exact API shape used by the layer
 * (host.candidateMatches / requireTable / indexHeaders / indexHeader /
 * readSessionHeader / rebuildEntities) and assert the native-view /
 * preserve-on-write behavior of each interception point. Nothing here touches
 * the real ~/.dsh home.
 */

const MOUNTS = [{ windows: 'D:\\Share', linux: '/run/media/share' }]
const translatorFor = () => createTranslator(MOUNTS, 'linux')

/** In-memory KvTable mirroring DomainTable's read/write surface. */
function makeKvTable(records) {
  return {
    get: (key) => records.get(key),
    entries: () => [...records.entries()][Symbol.iterator](),
    keys: () => [...records.keys()][Symbol.iterator](),
    get size() {
      return records.size
    },
    put: async (key, value) => { records.set(key, value) },
    delete: async (key) => { records.delete(key) },
    deleteMany: async (keys) => { for (const key of keys) records.delete(key) },
    // Mirrors DomainTable.update: fn sees the stored record and its return
    // value is persisted as-is.
    update: async (key, fn) => {
      const next = fn(records.get(key))
      records.set(key, next)
      return next
    },
  }
}

/** Synthetic registry shaped like the real WorkspaceRegistry instance. */
function makeRegistry() {
  const records = new Map()
  const environmentRecords = new Map()
  const sessionPaths = new Map()
  const missingSessionPaths = new Set()
  const headers = new Map()
  const table = makeKvTable(records)
  const environmentTable = makeKvTable(environmentRecords)
  const registry = {
    records,
    environmentRecords,
    sessionPaths,
    missingSessionPaths,
    headers,
    host: {
      // Mirror of the real host.candidateMatches arrow.
      candidateMatches: (id, path) => sessionPaths.get(id) === path || missingSessionPaths.has(id),
      // Mirror of the real host.sessionHeader arrow (raw index read).
      sessionHeader: (id) => headers.get(id),
    },
    requireTable() {
      return table
    },
    requireEnvironmentTable() {
      return environmentTable
    },
    // Mirror of the real indexHeaders: resolve each distinct cwd, then hand
    // the resolved value to indexHeader(header, cwd). The real implementation
    // realpath/stat-normalizes; this synthetic one keeps the cwd verbatim so a
    // test can observe what the wrapper handed it.
    async indexHeaders(headerList) {
      const indexed = headerList.map(header => [header, header.cwd])
      for (const [header, cwd] of indexed) this.indexHeader(header, cwd)
      return undefined
    },
    indexHeader(header, cwd) {
      headers.set(header.id, header)
      if (cwd === undefined) {
        sessionPaths.delete(header.id)
      } else {
        sessionPaths.set(header.id, cwd)
      }
      return undefined
    },
    // Mirror of the real readSessionHeader: returns the stored header.
    async readSessionHeader(id) {
      return headers.get(id)
    },
    rebuildEntities() {
      this.entities = new Map()
      // Mirror the real implementation: reads through requireTable(), so the
      // wrapped (native) view determines the entity snapshots.
      for (const [id, record] of this.requireTable().entries()) this.entities.set(id, { id, record })
      return undefined
    },
  }
  return registry
}

function storedRecord(path, extra = {}) {
  return { path, title: 'proj', sessionIds: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...extra }
}

test('host.candidateMatches compares in the native spelling', () => {
  const registry = makeRegistry()
  registry.sessionPaths.set('s1', '/run/media/share/proj')
  // Before wrapping, a foreign record path never matches the native index.
  assert.equal(registry.host.candidateMatches('s1', 'D:\\Share\\proj'), false)

  wrapWorkspaceRegistry(registry, translatorFor)
  assert.equal(registry.host.candidateMatches('s1', 'D:\\Share\\proj'), true)
  // Already-native input stays idempotent.
  assert.equal(registry.host.candidateMatches('s1', '/run/media/share/proj'), true)
})

test('host.sessionHeader presents the native cwd to grouping consumers', () => {
  const registry = makeRegistry()
  registry.host.sessionHeader = (id) => registry.headers.get(id)
  registry.headers.set('s1', { id: 's1', cwd: 'D:\\Share\\proj' })
  const before = registry.host.sessionHeader('s1')
  assert.equal(before.cwd, 'D:\\Share\\proj')

  wrapWorkspaceRegistry(registry, translatorFor)
  assert.equal(registry.host.sessionHeader('s1').cwd, '/run/media/share/proj')
  // Already-native headers stay untouched.
  registry.headers.set('s2', { id: 's2', cwd: '/run/media/share/other' })
  assert.equal(registry.host.sessionHeader('s2').cwd, '/run/media/share/other')
})

test('legacy host.sessionPath presents the native spelling', () => {
  const registry = makeRegistry()
  registry.host.sessionPath = (id) => registry.sessionPaths.get(id)
  registry.sessionPaths.set('s1', 'D:\\Share\\proj')
  wrapWorkspaceRegistry(registry, translatorFor)
  assert.equal(registry.host.sessionPath('s1'), '/run/media/share/proj')
  assert.equal(registry.host.sessionPath('missing'), undefined)
})

test('makeRegistry hosts a sessionHeader by default (raw index)', () => {
  const registry = makeRegistry()
  registry.headers.set('s1', { id: 's1', cwd: 'D:\\Share\\proj' })
  assert.equal(registry.host.sessionHeader('s1').cwd, 'D:\\Share\\proj')
})

test('wraps the DSH 0.4.1-alpha.1 registry shape (no candidateMatches/sessionPath/indexHeader)', async () => {
  const registry = makeRegistry()
  // DSH 0.4.x: the registry host exposes table/sessionIndexed/readSessionHeader/
  // sessionHeader only, and indexHeaders stores headers directly without an
  // indexHeader helper. The wrappers must install and translate without them.
  delete registry.host.candidateMatches
  delete registry.host.sessionPath
  delete registry.indexHeader
  registry.indexHeaders = function (headerList) {
    for (const header of headerList) this.headers.set(header.id, header)
    return undefined
  }
  registry.headers.set('s1', { id: 's1', cwd: 'D:\\Share\\proj' })

  const disposer = wrapWorkspaceRegistry(registry, translatorFor)
  await disposer.ready

  assert.equal(registry.headers.get('s1').cwd, '/run/media/share/proj')
  assert.equal(registry.host.sessionHeader('s1').cwd, '/run/media/share/proj')
  assert.equal((await registry.readSessionHeader('s1')).cwd, '/run/media/share/proj')
  disposer()
})

test('indexHeaders canonicalizes the translated cwd', async () => {
  const registry = makeRegistry()
  wrapWorkspaceRegistry(registry, translatorFor)

  // The stored header carries the foreign OS spelling; the layer must hand the
  // registry's own indexer the native one.
  await registry.indexHeaders([{ id: 's1', cwd: 'D:\\Share\\proj' }])
  assert.equal(registry.sessionPaths.get('s1'), '/run/media/share/proj')
  // The header object the registry indexed is the native view.
  assert.equal(registry.headers.get('s1').cwd, '/run/media/share/proj')
})

test('indexHeader keeps the resolved cwd argument from DSH 0.3.0', () => {
  const registry = makeRegistry()
  let seen
  const originalIndexHeader = registry.indexHeader
  registry.indexHeader = function (header, cwd) {
    seen = { header, cwd }
    return originalIndexHeader.call(this, header, cwd)
  }
  wrapWorkspaceRegistry(registry, translatorFor)

  registry.indexHeader({ id: 's1', cwd: 'D:\\Share\\proj' }, '/run/media/share/proj')
  assert.equal(seen.header.cwd, '/run/media/share/proj')
  assert.equal(seen.cwd, '/run/media/share/proj')
  assert.equal(registry.sessionPaths.get('s1'), '/run/media/share/proj')
})

test('installing the layer re-indexes headers already loaded at startup', async () => {
  const registry = makeRegistry()
  // State produced by Service.init before the plugin can wrap the registry:
  // the foreign cwd is in the cached header index, unresolved.
  registry.headers.set('s1', { id: 's1', cwd: 'D:\\Share\\proj' })
  assert.equal(registry.host.candidateMatches('s1', '/run/media/share/proj'), false)

  const disposer = wrapWorkspaceRegistry(registry, translatorFor)
  await disposer.ready
  assert.equal(registry.headers.get('s1').cwd, '/run/media/share/proj')
  assert.equal(registry.sessionPaths.get('s1'), '/run/media/share/proj')
  assert.equal(registry.host.candidateMatches('s1', '/run/media/share/proj'), true)
  disposer()
})

test('table reads present native paths, writes preserve the stored spelling', async () => {
  const registry = makeRegistry()
  registry.records.set('w1', storedRecord('D:\\Share\\proj'))
  const disposer = wrapWorkspaceRegistry(registry, translatorFor)

  const table = registry.requireTable()
  // wait: requireTable is a lazy proxy — `table` is the shared proxy view.
  assert.equal(table.get('w1').path, '/run/media/share/proj')
  const entries = [...table.entries()]
  assert.equal(entries[0][1].path, '/run/media/share/proj')
  assert.equal(table.size, 1)

  // update feeds the updater the native record… and persists back the ORIGINAL
  // stored path spelling (string identity of the durable path is untouched).
  const updated = await table.update('w1', (native) => {
    assert.equal(native.path, '/run/media/share/proj')
    return { ...native, title: 'renamed' }
  })
  assert.equal(updated.path, '/run/media/share/proj')
  assert.equal(registry.records.get('w1').path, 'D:\\Share\\proj')
  assert.equal(registry.records.get('w1').title, 'renamed')

  // put passes a stored spelling through verbatim.
  await table.put('w2', storedRecord('D:\\Share\\other'))
  assert.equal(registry.records.get('w2').path, 'D:\\Share\\other')

  disposer()
  // After restore the raw table is exposed again.
  assert.equal(registry.requireTable(), registry.requireTable())
})

test('v3 workspace records stay path-less through the proxy', async () => {
  const registry = makeRegistry()
  registry.records.set('w1', {
    title: 'proj',
    defaultEnvironmentId: 'e1',
    sessionIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  wrapWorkspaceRegistry(registry, translatorFor)

  const table = registry.requireTable()
  assert.equal('path' in table.get('w1'), false)
  const updated = await table.update('w1', (native) => {
    assert.equal('path' in native, false)
    return { ...native, title: 'renamed' }
  })
  assert.equal('path' in updated, false)
  assert.equal('path' in registry.records.get('w1'), false)
  assert.equal(registry.records.get('w1').title, 'renamed')
})

test('v3 environment resources read native and preserve stored spellings', async () => {
  const registry = makeRegistry()
  registry.environmentRecords.set('e1', {
    resources: [{ kind: 'dir', path: 'D:\\Share\\proj' }],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  wrapWorkspaceRegistry(registry, translatorFor)

  const table = registry.requireEnvironmentTable()
  assert.equal(table.get('e1').resources[0].path, '/run/media/share/proj')
  const updated = await table.update('e1', (native) => {
    assert.equal(native.resources[0].path, '/run/media/share/proj')
    return {
      ...native,
      resources: [
        { kind: 'dir', path: '/run/media/share/proj' },
        { kind: 'dir', path: '/run/media/share/other' },
      ],
    }
  })
  assert.equal(updated.resources[0].path, '/run/media/share/proj')
  assert.equal(updated.resources[1].path, '/run/media/share/other')
  // A directory the caller left unchanged keeps its durable spelling; a new
  // directory is stored in the caller's (current OS) spelling.
  assert.equal(registry.environmentRecords.get('e1').resources[0].path, 'D:\\Share\\proj')
  assert.equal(registry.environmentRecords.get('e1').resources[1].path, '/run/media/share/other')
})

test('v3 path-taking registry methods translate their input', async () => {
  const registry = makeRegistry()
  const seen = {}
  registry.create = async (path) => { seen.create = path; return null }
  registry.resolveByPath = async (path) => { seen.resolve = path; return undefined }
  registry.findByMainDirectory = async (path) => { seen.find = path; return [] }
  wrapWorkspaceRegistry(registry, translatorFor)

  await registry.create('D:\\Share\\proj')
  await registry.resolveByPath('D:\\Share\\proj')
  await registry.findByMainDirectory('D:\\Share\\proj')
  assert.equal(seen.create, '/run/media/share/proj')
  assert.equal(seen.resolve, '/run/media/share/proj')
  assert.equal(seen.find, '/run/media/share/proj')
})

test('v3 environment store inputs are translated', async () => {
  const registry = makeRegistry()
  const seen = []
  registry.environments = {
    async setResources(id, resources) {
      seen.push(['setResources', id, resources])
      return { id, resources, createdAt: '', updatedAt: '' }
    },
    async unavailable(resources) {
      seen.push(['unavailable', resources])
      return []
    },
  }
  wrapWorkspaceRegistry(registry, translatorFor)

  await registry.environments.setResources('e1', [{ kind: 'dir', path: 'D:\\Share\\proj' }])
  await registry.environments.unavailable([{ kind: 'dir', path: 'D:\\Share\\other' }])
  assert.equal(seen[0][2][0].path, '/run/media/share/proj')
  assert.equal(seen[1][1][0].path, '/run/media/share/other')
})

test('readSessionHeader returns the native cwd for attach validation', async () => {
  const registry = makeRegistry()
  registry.headers.set('s1', { id: 's1', cwd: 'D:\\Share\\proj' })
  wrapWorkspaceRegistry(registry, translatorFor)

  const header = await registry.readSessionHeader('s1')
  assert.equal(header.cwd, '/run/media/share/proj')
})

test('attach validation succeeds end-to-end across the wrapped view', async () => {
  const registry = makeRegistry()
  registry.records.set('w1', storedRecord('D:\\Share\\proj'))
  registry.sessionPaths.set('s1', '/run/media/share/proj')
  registry.headers.set('s1', { id: 's1', cwd: 'D:\\Share\\proj' })

  wrapWorkspaceRegistry(registry, translatorFor)

  // rebuildEntities rebuilt the entity snapshots from the native table view,
  // so entity.record.path is the native spelling.
  const entity = registry.entities.get('w1')
  assert.equal(entity.record.path, '/run/media/share/proj')

  // emulate attachSession's validation: canonical cwd (native, after the
  // header read) must equal the native record path, and membership pruning
  // (host.candidateMatches against the native record path) must keep the id.
  const header = await registry.readSessionHeader('s1')
  assert.equal(header.cwd, entity.record.path)
  assert.equal(registry.host.candidateMatches('s1', entity.record.path), true)

  // emulate mutate's pruning on a queued write: the fn sees the native record.
  const pruned = await registry.requireTable().update('w1', (native) => ({
    ...native,
    sessionIds: native.sessionIds.includes('s1') ? native.sessionIds : ['s1', ...native.sessionIds],
  })).then((native) => native.sessionIds.filter((id) => registry.host.candidateMatches(id, native.path)))
  assert.deepEqual(pruned, ['s1'])
  // and the durable record still carries the foreign path with the new member.
  assert.equal(registry.records.get('w1').path, 'D:\\Share\\proj')
  assert.deepEqual(registry.records.get('w1').sessionIds, ['s1'])
})

test('wrapping is idempotent and the disposer restores exactly', () => {
  const registry = makeRegistry()
  const originalCandidate = registry.host.candidateMatches
  const originalRequireTable = registry.requireTable
  const originalTable = registry.requireTable()

  const first = wrapWorkspaceRegistry(registry, translatorFor)
  const second = wrapWorkspaceRegistry(registry, translatorFor)
  assert.notEqual(registry.requireTable(), originalTable)
  assert.notEqual(registry.host.candidateMatches, originalCandidate)

  first()
  second()

  // Disposer runs in reverse-restore order; both dispose calls together must
  // bring back the exact original methods.
  assert.equal(registry.host.candidateMatches, originalCandidate)
  assert.equal(registry.requireTable, originalRequireTable)
  assert.equal(registry.requireTable(), originalTable)
  // A further wrap re-installs (the marker was cleared).
  const third = wrapWorkspaceRegistry(registry, translatorFor)
  assert.notEqual(registry.requireTable(), originalTable)
  third()
  assert.equal(registry.requireTable, originalRequireTable)
  assert.equal(registry.requireTable(), originalTable)
})

test('no translator (disabled/empty mounts) behaves as identity', async () => {
  const registry = makeRegistry()
  registry.sessionPaths.set('s1', 'D:\\Share\\proj')
  registry.records.set('w1', storedRecord('D:\\Share\\proj'))

  wrapWorkspaceRegistry(registry, () => null)
  assert.equal(registry.host.candidateMatches('s1', 'D:\\Share\\proj'), true)
  assert.equal(registry.requireTable().get('w1').path, 'D:\\Share\\proj')

  const header = await registry.readSessionHeader('s1')
  assert.equal(header ? header.cwd : undefined, undefined) // header not set in this fixture
})
