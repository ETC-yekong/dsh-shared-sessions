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
 *   2. `indexHeaders` translates every stored `header.cwd` BEFORE the
 *      registry's own `realpath`/`stat` run (`indexHeaders` resolves each
 *      distinct cwd and then passes the resolved `SessionCwd` to
 *      `indexHeader(header, cwd)`), so the session-path index holds native
 *      paths. Wrapping the per-header `indexHeader` alone is not enough on
 *      DSH >= 0.2.3, where the cwd is resolved before that call.
 *   3. `requireTable` returns a lazily cached proxy table whose READS expose
 *      the native `record.path` (v2 records) and whose WRITES preserve the
 *      stored spelling — every consumer (`bootstrap`, `validateStoredState`,
 *      `status`, `rebuildEntities`, `resolveByPath`) therefore sees native
 *      paths, while data written to the shared volume keeps its original OS
 *      spelling (session identity stays global; either OS can read the
 *      other's record back in its own spelling). DSH 0.4.0-alpha.1 and later
 *      moved workspace directories out of the workspace record into the
 *      `environments` table (workspace domain v3); `requireEnvironmentTable`
 *      is wrapped the same way so every environment resource path reads in
 *      the running OS's spelling while the stored spelling is preserved.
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

/** A header with its stored cwd translated to the running OS's spelling. */
function translateHeader(header, translator) {
  if (!translator || !header || typeof header.cwd !== 'string') return header
  return { ...header, cwd: translator.toNative(header.cwd) }
}

/** One environment directory resource with its path in the running OS's spelling. */
function translateResource(resource, translator) {
  return resource && typeof resource.path === 'string'
    ? { ...resource, path: translator.toNative(resource.path) }
    : resource
}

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
    if (!translator || typeof record.path !== 'string') return record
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
        // v2 records carry `path`; v3 workspace records do not, and adding it
        // back (even as undefined) makes the registry reject the record as a
        // stale version-2 record.
        return stored && Object.prototype.hasOwnProperty.call(stored, 'path')
          ? { ...next, path: stored.path }
          : next
      }).then((result) => nativeRecord(result)),
  }
}

/**
 * Read/write view of the v3 `environments` table: resource paths are
 * presented in the running OS's spelling, and an update that keeps a stored
 * directory preserves that directory's original spelling. New directories are
 * stored as the caller spells them (normalised by the environment store).
 */
function createEnvironmentTableProxy(table, translatorFor) {
  const nativeRecord = (record) => {
    if (!record) return record
    const translator = translatorFor()
    if (!translator || !Array.isArray(record.resources)) return record
    return { ...record, resources: record.resources.map(resource => translateResource(resource, translator)) }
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
        const translator = translatorFor()
        if (!translator) return fn(stored)
        const next = fn(nativeRecord(stored))
        if (!next || !Array.isArray(next.resources)) return next
        const storedPaths = Array.isArray(stored?.resources) ? stored.resources : []
        const originalOf = new Map()
        for (const resource of storedPaths) {
          if (resource && typeof resource.path === 'string') {
            originalOf.set(translator.toNative(resource.path), resource.path)
          }
        }
        const resources = next.resources.map((resource) => {
          if (!resource || typeof resource.path !== 'string') return resource
          const original = originalOf.get(resource.path)
          return original === undefined ? resource : { ...resource, path: original }
        })
        return { ...next, resources }
      }).then((result) => nativeRecord(result)),
  }
}

/**
 * Wrap one `workspaceRegistry` instance (or the early `workspace` service
 * that carries the same class before 0.0.1-rc.5) with the native-path view
 * described at the top of this module.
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
      if (!translator) return original(id, path)
      const nativePath = translator.toNative(path)
      if (original(id, nativePath)) return true
      // The registry indexes stored/live headers during Service.init, before
      // this wrapper can be installed. Until the reindex below settles (or
      // when it is unavailable), the header index still holds the foreign
      // spelling; compare a translated indexed header as a fallback.
      let header
      try {
        header = registry.headers?.get?.(id)
      } catch { /* private field unavailable */ }
      return header !== undefined
        && typeof header.cwd === 'string'
        && translator.toNative(header.cwd) === nativePath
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

  // 1b. host.sessionPath: DSH before 0.2.1-rc.5 exposes membership through
  // this method instead of candidateMatches. Present the native spelling so
  // the entity's `sessionPath(id) === record.path` check matches the native
  // record view exposed by the table proxy (and keeps working before the
  // eager reindex below settles).
  if (host && typeof host.sessionPath === 'function' && !host.sessionPath[WRAPPED]) {
    const original = host.sessionPath
    const sessionPath = (id) => {
      const value = original(id)
      const translator = translatorFor()
      return translator && typeof value === 'string' ? translator.toNative(value) : value
    }
    Object.defineProperty(sessionPath, WRAPPED, { value: original })
    Object.defineProperty(host, 'sessionPath', {
      value: sessionPath,
      configurable: true,
      writable: true,
    })
    restorers.push(() => {
      Object.defineProperty(host, 'sessionPath', {
        value: original,
        configurable: true,
        writable: true,
      })
    })
  }

  // 1c. host.sessionHeader: GUI/grouping consumers read the header index
  // directly. The real `readSessionHeader` stores a live session's RAW header
  // in `headers` before returning, so without this the cached spelling would
  // leak through. Present a native cwd here too.
  if (host && typeof host.sessionHeader === 'function' && !host.sessionHeader[WRAPPED]) {
    const original = host.sessionHeader
    const header = (id) => {
      const value = original(id)
      const translator = translatorFor()
      return translateHeader(value, translator)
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

  // 2b. requireEnvironmentTable (DSH >= 0.4.0-alpha.1): the workspace domain
  // v3 stores each workspace's directories in the environments table.
  let proxyEnvironmentTable = null
  restorers.push(
    installMethod(registry, 'requireEnvironmentTable', (original, _input) => {
      const table = Reflect.apply(original, registry, [])
      if (proxyEnvironmentTable === null) {
        proxyEnvironmentTable = createEnvironmentTableProxy(table, translatorFor)
      }
      return proxyEnvironmentTable
    }),
  )

  // 2c. v3 path-taking lookups accept a native path; translate a foreign
  // spelling before the registry canonicalizes it with fs.realpath.
  for (const name of ['create', 'resolveByPath', 'findByMainDirectory']) {
    restorers.push(
      installMethod(registry, name, (original, input) => {
        const [path, ...rest] = input
        const translator = translatorFor()
        const translated = translator && typeof path === 'string' ? translator.toNative(path) : path
        return Reflect.apply(original, registry, [translated, ...rest])
      }),
    )
  }

  // 2d. The public environment store takes resource paths from callers; make
  // its write/check inputs native as well (its reads already come through
  // the environment table proxy).
  const environments = registry.environments
  if (environments && typeof environments === 'object') {
    const translateResources = (resources) => {
      const translator = translatorFor()
      if (!translator || !Array.isArray(resources)) return resources
      return resources.map(resource => translateResource(resource, translator))
    }
    restorers.push(
      installMethod(environments, 'setResources', (original, input) => {
        const [id, resources, ...rest] = input
        return Reflect.apply(original, environments, [id, translateResources(resources), ...rest])
      }),
    )
    restorers.push(
      installMethod(environments, 'unavailable', (original, input) => {
        const [resources, ...rest] = input
        return Reflect.apply(original, environments, [translateResources(resources), ...rest])
      }),
    )
  }

  // 3. indexHeaders: translate every header's stored cwd BEFORE the registry
  // resolves it through realpath/stat. DSH >= 0.2.3 resolves each distinct
  // cwd in indexHeaders and passes that resolved value to indexHeader, so
  // translating only in indexHeader would be too late.
  restorers.push(
    installMethod(registry, 'indexHeaders', (original, input) => {
      const [headers, ...rest] = input
      const translator = translatorFor()
      const translated = translator && Array.isArray(headers)
        ? headers.map(header => translateHeader(header, translator))
        : headers
      return Reflect.apply(original, registry, [translated, ...rest])
    }),
  )

  // 3b. indexHeader: keep direct/other callers on the translated header, and
  // preserve every argument after it (0.3.0 passes the resolved SessionCwd as
  // the second argument).
  restorers.push(
    installMethod(registry, 'indexHeader', (original, input) => {
      const [header, ...rest] = input
      const translator = translatorFor()
      return Reflect.apply(original, registry, [translateHeader(header, translator), ...rest])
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

  // The registry already indexed stored and live headers during Service.init,
  // before the wrappers above existed. Re-index the headers it knows through
  // the now-wrapped indexHeaders so sessions recorded on the other OS get a
  // resolved native path instead of staying in the foreign-spelling invalid
  // state (which would filter them out of membership).
  let ready = Promise.resolve()
  try {
    const cached = registry.headers
    const headers = cached && typeof cached.values === 'function'
      ? [...cached.values()]
      : []
    if (headers.length > 0 && typeof registry.indexHeaders === 'function') {
      ready = Promise.resolve(registry.indexHeaders(headers)).then(() => {}, () => {})
    }
  } catch { /* a missing private index only disables the eager reindex */ }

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
  const disposer = () => {
    for (const restore of restorers) restore()
    if (Object.prototype.hasOwnProperty.call(registry, WRAPPED)) delete registry[WRAPPED]
  }
  // Let callers/tests await the eager reindex; the plugin itself does not need
  // to (candidateMatches has a synchronous fallback while it settles).
  disposer.ready = ready
  return disposer
}
