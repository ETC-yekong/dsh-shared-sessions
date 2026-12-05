/**
 * Workspace-registry path translation layer.
 *
 * Why this layer exists: the `workspaceRegistry` service validates and
 * indexes session attachment DIRECTLY against the stored path spellings —
 * `attachSession` runs `realpathNormalize(header.cwd)` and compares the
 * result against the stored workspace `record.path`, `indexHeader`
 * canonicalizes the stored `header.cwd`, and `bootstrap` groups stored
 * sessions by that canonical path. None of these go through the
 * `workingDirectory` service, so the directory layer alone cannot fix a
 * session that was created on the other OS: its `E:\...` cwd fails the
 * POSIX `isAbsolute` check and gets glued onto the host prefix, producing
 * the reported
 * `cannot attach session '...' to workspace '...': its cwd resolves to
 * '/home/yekong/E:\...'` error.
 *
 * This layer presents a NATIVE view of the shared records at every READ
 * boundary of the registry while leaving the durable spellings untouched:
 *
 *   1. `host.candidateMatches` compares a candidate path in the NATIVE
 *      spelling, so membership pruning matches the (native) session index.
 *   1b. `host.sessionHeader` presents a native `cwd` to the grouping/GUI
 *      consumers that read the header index directly (the live cache can
 *      hold a RAW header written by `readSessionHeader`).
 *   2. `indexHeader` translates a stored `header.cwd` before the registry's
 *      own `realpath`/`stat` run, so the session-path index holds native
 *      paths (this also covers `readSessionHeader`'s reindex-on-miss path
 *      and startup `listStoredHeaders` indexing).
 *   3. `requireTable` returns a lazily cached proxy table whose READS expose
 *      the native `record.path` and whose WRITES preserve the stored
 *      spelling — every consumer (`bootstrap`, `validateStoredState`,
 *      `status`, `rebuildEntities`, `resolveByPath`) therefore sees native
 *      paths, while data written to the shared volume keeps its original OS
 *      spelling (session identity stays global; either OS can read the
 *      other's record back in its own spelling).
 *   4. `readSessionHeader` returns a translated header, so `attachSession`
 *      resolves the cwd on this OS and matches the (native) record path.
 *
 * All translations are idempotent (`toNative` leaves already-native
 * spellings alone), so records created on this OS pass through unchanged on
 * both sides.
 *
 * The registry's `host` arrows close over the instance and are shared by
 * every entity, and `requireTable` is re-evaluated on each call, so the
 * wrappers are installed on the registry instance IN PLACE — the entities do
 * not need re-linking. After installation the entity snapshots are rebuilt
 * from the native table view so `attachSession`'s `cwd !== this.record.path`
 * comparison sees matching spellings immediately.
 *
 * The wrappers are idempotent (a `WRAPPED` marker prevents double
 * installation) and are restored exactly by the returned disposer.
 */

/** Flag marking a wrapper installed by this module (module-local, unlike the
 * global `cordis.original` marker used by the directory layer). */
const WRAPPED = Symbol('dsh-shared-sessions.workspace.wrapped')

/** Install `invoke(original, argsArray)` as `instance[name]`; returns a
 * restore function (no-op when the method is absent or already wrapped). */
function installMethod(instance, name, invoke) {
  const original = instance[name]
  if (typeof original !== 'function' || original[WRAPPED]) return () => {}
  const wrapped = function (...input) {
    return invoke(original, input)
  }
  Object.defineProperty(wrapped, WRAPPED, { value: original })
  Object.defineProperty(instance, name, {
    value: wrapped,
    configurable: true,
    writable: true,
  })
  return () => {
    Object.defineProperty(instance, name, {
      value: original,
      configurable: true,
      writable: true,
    })
  }
}

/**
 * Build a read-translating / write-preserving view of a domain table:
 *  - `get` / `entries` expose the record with a NATIVE `path`;
 *  - `put` / `delete` / `deleteMany` / `keys` / `size` pass through;
 *  - `update` feeds the updater a native record, persists the changed record
 *    with the STORED path spelling (so the durable `record.path` is never
 *    rewritten), and resolves with the native view.
 * The result of `update` is what `WorkspaceEntity.mutate` stores back into
 * the entity snapshot, so the entity always holds the native view too.
 */
function createTableProxy(table, translatorFor) {
  const nativeRecord = (record) => {
    if (!record) return record
    const translator = translatorFor()
    if (!translator) return record
    return { ...record, path: translator.toNative(record.path) }
  }
  return {
    get: (key) => nativeRecord(table.get(key)),
    entries: () =>
      [...table.entries()].map(([key, record]) => [key, nativeRecord(record)])[Symbol.iterator](),
    keys: () => table.keys(),
    get size() {
      return table.size
    },
    put: (key, value) => table.put(key, value),
    delete: (key) => table.delete(key),
    deleteMany: (keys) => table.deleteMany(keys),
    update: (key, fn) =>
      table.update(key, (stored) => {
        const native = nativeRecord(stored)
        const next = fn(native)
        return { ...next, path: stored.path }
      }).then((result) => nativeRecord(result)),
  }
}

/**
 * Wrap one `workspaceRegistry` instance with the native-path view described
 * at the top of this module.
 *
 * @param registry - The real `WorkspaceRegistry` instance (unwrap
 * `ctx.workspaceRegistry` through the `cordis.original` symbol first).
 * @param translatorFor - `() => ({ toNative(path) }) | null`, re-read on
 * every call so live settings edits apply without a restart.
 * @returns a disposer that restores every overwritten method/property.
 */
export function wrapWorkspaceRegistry(registry, translatorFor) {
  if (!registry || typeof registry !== 'object' || registry[WRAPPED]) return () => {}
  const restorers = []
  let proxyTable = null

  // 1. host.candidateMatches: translate the candidate (entity/record) path
  // to native before comparing against the native session-path index.
  const host = registry.host
  if (host && typeof host.candidateMatches === 'function' && !host.candidateMatches[WRAPPED]) {
    const original = host.candidateMatches
    const candidate = (id, path) => {
      const translator = translatorFor()
      return original(id, translator ? translator.toNative(path) : path)
    }
    Object.defineProperty(candidate, WRAPPED, { value: original })
    Object.defineProperty(host, 'candidateMatches', {
      value: candidate,
      configurable: true,
      writable: true,
    })
    restorers.push(() => {
      Object.defineProperty(host, 'candidateMatches', {
        value: original,
        configurable: true,
        writable: true,
      })
    })
  }

  // 1b. host.sessionHeader: GUI/grouping consumers read the header index
  // directly. The real `readSessionHeader` stores a live session's RAW header
  // in `headers` before returning, so without this the cached spelling would
  // leak through. Present a native cwd here too.
  if (host && typeof host.sessionHeader === 'function' && !host.sessionHeader[WRAPPED]) {
    const original = host.sessionHeader
    const header = (id) => {
      const value = original(id)
      const translator = translatorFor()
      if (!translator || !value || typeof value.cwd !== 'string') return value
      return { ...value, cwd: translator.toNative(value.cwd) }
    }
    Object.defineProperty(header, WRAPPED, { value: original })
    Object.defineProperty(host, 'sessionHeader', {
      value: header,
      configurable: true,
      writable: true,
    })
    restorers.push(() => {
      Object.defineProperty(host, 'sessionHeader', {
        value: original,
        configurable: true,
        writable: true,
      })
    })
  }

  // 2. requireTable: one lazily built proxy per instance so every caller and
  // every `mutate` sees the same table view (the unchanged-record sentinel
  // compares record references within a single call and stays intact).
  restorers.push(
    installMethod(registry, 'requireTable', (original, _input) => {
      const table = Reflect.apply(original, registry, [])
      if (proxyTable === null) proxyTable = createTableProxy(table, translatorFor)
      return proxyTable
    }),
  )

  // 3. indexHeader: translate a stored foreign cwd before the registry's
  // own realpath/stat indexing.
  restorers.push(
    installMethod(registry, 'indexHeader', (original, input) => {
      const [header] = input
      const translator = translatorFor()
      const translated =
        translator && header && typeof header.cwd === 'string'
          ? { ...header, cwd: translator.toNative(header.cwd) }
          : header
      return Reflect.apply(original, registry, [translated])
    }),
  )

  // 4. readSessionHeader: present a native cwd to attachSession validation.
  restorers.push(
    installMethod(registry, 'readSessionHeader', async (original, input) => {
      const header = await Reflect.apply(original, registry, input)
      const translator = translatorFor()
      if (!translator || !header || typeof header.cwd !== 'string') return header
      return { ...header, cwd: translator.toNative(header.cwd) }
    }),
  )

  // Rebuild the entity snapshots from the (now native) table view so
  // attachSession's `cwd !== this.record.path` check sees matching spellings
  // for already-loaded records. The inject callback runs after the registry
  // is active, so this normally succeeds; a failure only means the native
  // view applies from the next rebuild, so it is deliberately non-fatal.
  if (typeof registry.rebuildEntities === 'function') {
    try {
      registry.rebuildEntities()
    } catch {
      // registry not started yet; the wrappers still apply on start
    }
  }

  Object.defineProperty(registry, WRAPPED, { value: true, configurable: true })
  return () => {
    for (const restore of restorers) restore()
    if (Object.prototype.hasOwnProperty.call(registry, WRAPPED)) delete registry[WRAPPED]
  }
}