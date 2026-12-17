/**
 * dsh-shared-sessions — Host plugin.
 *
 * Dual-boot plugin: the DSH data for all sessions lives on a shared volume
 * (configured through the settings page fields "Windows data root"/"Linux data
 * root", which this plugin persists to a per-OS sidecar file that
 * ../cordis.patch.yml reads on the next start; the DSH_SHARED_DATA_ROOT
 * environment variable remains a legacy override), so Windows and Linux boot
 * the same sessions. Each OS
 * spells the shared volume's workspace directories differently (a drive letter
 * vs. a mount point), so recorded working-directory paths stop resolving after
 * a reboot into the other OS. This plugin translates working-directory paths
 * between the two spellings at runtime.
 *
 * Three layers, each independently useful:
 *   1. Data layer (cordis.patch.yml): redirects session transcripts, storage
 *      blobs, and attachments into the shared volume (sidecar -> env ->
 *      default dsh home). Works without this Host plugin, so a boot without
 *      it never loses data.
 *   2. Directory layer (this file): wraps the `workingDirectory` service so a
 *      `get` of a session returns the directory spelled for the running OS,
 *      and `set`/`ensure` translate the recorded spelling into the native one
 *      before any filesystem access. `header.cwd` and the persisted log are
 *      never rewritten: the session identity stays global.
 *   3. Workspace layer (lib/workspace.js): the `workspaceRegistry` service
 *      validates session attachment directly against the stored path
 *      spellings (`realpathNormalize(header.cwd)` vs. the stored
 *      `record.path`), bypassing the `workingDirectory` service entirely —
 *      a session recorded on the other OS failed to attach with
 *      `its cwd resolves to '/home/yekong/E:\...'`. This layer presents a
 *      NATIVE view of the shared records at every registry read boundary
 *      (candidate membership, header indexing, table reads, attach-time
 *      header reads) while the durable spellings stay untouched, so a
 *      session recorded on either OS attaches correctly on both.
 *
 * Configuration comes from the exported `Config` schema (see lib/config.js):
 * a real `@deepseek-ai/schemastery` install renders a native settings-page
 * form whose fields are volatile — editing the form updates the running
 * translations WITHOUT a restart, because apply() re-reads the live values on
 * every call instead of capturing them once.
 */

import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createTranslator } from './lib/translate.js'
import { buildPlainConfig, createConfig, readLiveConfig } from './lib/config.js'
import { wrapWorkspaceRegistry } from './lib/workspace.js'

/**
 * `@deepseek-ai/cordis` symbols are registered in the global symbol registry
 * (`Symbol.for`), so we recreate the marker we need without importing the
 * package. Importing the package from the shared volume would fail anyway:
 * Node resolves node_modules relative to the directory of the importing file,
 * and /run/media/yekong/Share/... has no node_modules chain up to the DSH
 * installation tree.
 */
const ORIGINAL = Symbol.for('cordis.original')

/** Flag used to keep a method wrapper from being installed twice. */
const WRAPPED = Symbol('dsh-shared-sessions.wrapped')

const METHODS = ['directory', 'get']

/**
 * Resolve the per-OS shared-data root preference file, mirroring
 * `@deepseek-ai/dsh-home-paths` exactly so the Host plugin and the
 * cordis.patch.yml `!!js` expression always agree on the same file:
 * `$DSH_HOME` when set (non-empty), else `~/.dsh`, then a fixed relative
 * path under it. Each OS stores its own file, so the two boots never fight
 * over one path spelling.
 */
export const SIDECAR_RELPATH = 'shared-sessions/data-root.json'
/**
 * Mirror `@deepseek-ai/dsh-home-paths` resolveRoot exactly: `~`/`~/`/`~\`
 * prefixes expand against the OS home, then the result is absolutized with
 * `resolve()`. Kept in lockstep with the cordis.patch.yml `!!js` expressions,
 * which read the same file through `dshHomePath('shared-sessions', ...)`.
 */
export function sidecarPath(env = process.env) {
  const fromEnv = env.DSH_HOME
  const raw = fromEnv !== undefined && fromEnv.trim().length > 0
    ? fromEnv.trim()
    : join(homedir(), '.dsh')
  const expanded = raw === '~'
    ? homedir()
    : raw.startsWith('~/') || raw.startsWith('~\\')
      ? join(homedir(), raw.slice(2))
      : raw
  return join(resolve(expanded), SIDECAR_RELPATH)
}

/** Read the current OS's data root from the sidecar file, or null. */
export function readSidecarRoot(sidecar = sidecarPath()) {
  if (!existsSync(sidecar)) return null
  try {
    const parsed = JSON.parse(readFileSync(sidecar, 'utf8'))
    const root = parsed?.root
    return typeof root === 'string' && root.trim().length > 0 ? root.trim() : null
  } catch {
    return null
  }
}

/**
 * Persist this OS's configured data root into the sidecar file, atomically.
 * `null`/empty clears the file so the next boot falls back to the env
 * variable / default dsh home. Written both at apply() time and on every
 * `loader/volatile-update`, so a settings-page save is reflected immediately
 * (the data backends pick it up on their next start).
 */
export function persistDataRoot(sidecarDir, value) {
  if (value === null || value === undefined || String(value).trim().length === 0) {
    rmSync(sidecarDir, { recursive: true, force: true })
    return
  }
  mkdirSync(sidecarDir, { recursive: true })
  const file = join(sidecarDir, 'data-root.json')
  const body = JSON.stringify({ root: String(value).trim() }, null, 2) + '\n'
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, body, { mode: 0o600 })
  // rename is atomic on the same filesystem
  renameSync(tmp, file)
}

/** Reflect the CURRENT live data-root into the sidecar, skipping when unchanged. */
export function syncSidecar(snapshot, sidecarPathFn = sidecarPath) {
  const live = snapshot()
  const sidecar = sidecarPathFn()
  const current = readSidecarRoot(sidecar)
  if (live.dataRoot === (current ?? '')) return
  persistDataRoot(dirname(sidecar), live.dataRoot)
}

/**
 * Resolve the schemastery builder from the plugin's own module graph, with a
 * fallback to the running DSH host process.
 *
 *   1. A published install declares `@deepseek-ai/schemastery` as a dependency,
 *      so it sits in the plugin's node_modules (resolved from import.meta.url).
 *   2. A local link install on the shared volume has no such chain; the DSH
 *      host process entry (argv[1]) depends on schemastery itself, so its real
 *      path resolves the package. No environment variable is required — the
 *      profile layer sets none of DSH_HOME/DSH_PROFILE in the host process.
 *
 * createConfig switches to the zero-dependency fallback schema when neither
 * base resolves (an extreme environment without either).
 */
function resolveSchemastery() {
  const bases = [import.meta.url]
  // Local link installs live on a shared volume with no node_modules chain up
  // to the DSH installation tree. The DSH host process entry (argv[1]) does
  // resolve `@deepseek-ai/schemastery`, so anchor the require on its real
  // path. This covers both the published install (base 1 wins) and the
  // development symlink (base 2 wins) without relying on any environment
  // variable.
  const entry = typeof process.argv?.[1] === 'string' ? process.argv[1] : null
  if (entry) {
    try {
      bases.push(realpathSync(entry))
    } catch {
      bases.push(entry)
    }
  }
  const profile = process.env.DSH_PROFILE_DIR
  if (profile) bases.push(`${profile}/package.json`)
  for (const base of bases) {
    try {
      const mod = createRequire(base)('@deepseek-ai/schemastery')
      const z = mod?.default ?? mod
      if (z && typeof z.object === 'function' && typeof z.string === 'function') return z
    } catch {
      // try the next resolution base
    }
  }
  return null
}

export const Config = createConfig(resolveSchemastery)

export { wrapWorkspaceRegistry } from './lib/workspace.js'

/**
 * Wrap one method of the WorkingDirectoryService instance. The value reachable
 * as `ctx.workingDirectory` is a traceable proxy; the real instance comes via
 * `symbols.original`. The proxy turns functions into shadow methods whose
 * `this` is replaced by the proxy, so a wrapper must be a plain function that
 * closes over the real instance and calls the original with Reflect.apply.
 *
 * `transform` describes where translation happens:
 *   - `args(i)`   translate the call arguments before invoking.
 *   - `result(v)` translate the (synchronous) return value.
 *
 * The wrapper carries the pre-wrap implementation under `WRAPPED` so
 * restoration is exact (and idempotent) whether the method lives on the
 * instance or its prototype.
 */
function wrapMethod(instance, name, transform) {
  const original = instance[name]
  if (typeof original !== 'function') return false
  if (original[WRAPPED]) return true
  const wrapped = function (...input) {
    const callArgs = transform.args ? transform.args(input) : input
    const value = Reflect.apply(original, instance, callArgs)
    if (transform.result) return transform.result(value)
    return value
  }
  Object.defineProperty(wrapped, WRAPPED, { value: original })
  Object.defineProperty(instance, name, {
    value: wrapped,
    configurable: true,
    writable: true,
  })
  return true
}

/** Restore a wrapped method after disposal: re-install the captured original. */
function unwrapMethod(instance, name) {
  const current = instance[name]
  if (typeof current !== 'function' || !current[WRAPPED]) return
  const original = current[WRAPPED]
  Object.defineProperty(instance, name, {
    value: original,
    configurable: true,
    writable: true,
  })
}

export function apply(ctx, config = {}) {
  const log = (message, ...rest) => {
    try {
      if (typeof ctx?.logger?.info === 'function') ctx.logger.info(message, ...rest)
      else console.log(`[dsh-shared-sessions] ${message}`, ...rest)
    } catch { /* never let logging break the plugin */ }
  }
  const warn = (message, ...rest) => {
    try {
      if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(message, ...rest)
      else console.warn(`[dsh-shared-sessions] ${message}`, ...rest)
    } catch { /* never let logging break the plugin */ }
  }
  log('apply running (plugin instance entered apply)')
  /**
   * Read the live values on EVERY use instead of once at apply time: on the
   * volatile path a settings-page edit only rewrites the running references
   * (no plugin restart), so enabled/mounts must not be captured here.
   */
  /**
   * On DSH before 0.1.7, a registered `ctx.settings` namespace is the live
   * source for plugin configuration; newer DSH keeps the loader's volatile
   * config references and never sets these. Reading the scope on every call
   * keeps settings-page edits live without a restart.
   */
  let legacySettingsScope = null
  const snapshot = () => readLiveConfig(legacySettingsScope ? legacySettingsScope.get() : config)

  /**
   * Persist the current OS's data root into the sidecar immediately, and
   * again whenever a settings-page save lands (the loader emits
   * `loader/volatile-update` on this fiber after committing volatile-only
   * edits). The cordis.patch.yml `!!js` expressions read this file on the
   * next start of each data backend, so the GUI-configured shared data root
   * takes effect without any environment variable. A blank field clears the
   * file, falling back to $DSH_SHARED_DATA_ROOT / the default dsh home.
   */
  if (typeof ctx.on === 'function') {
    syncSidecar(snapshot)
    const onUpdate = () => ctx.on('loader/volatile-update', () => syncSidecar(snapshot))
    if (typeof ctx.effect === 'function') {
      ctx.effect(onUpdate, 'dsh-shared-sessions: sidecar sync')
    } else {
      onUpdate()
    }
  }

  /**
   * Build the translator for the CURRENT configuration, or null when
   * translation is disabled (enabled === false, or no mounts configured) —
   * this keeps the old "do nothing" semantics while still installing the
   * method wrappers, so flipping the settings page applies live.
   */
  const translatorFor = () => {
    const live = snapshot()
    if (live.enabled === false || live.mounts.length === 0) return null
    return createTranslator(live.mounts, process.platform)
  }

  /**
   * DSH 0.1.0-0.1.6 exposed live plugin configuration through `ctx.settings`
   * namespaces (`register`); 0.1.7+ replaced it with config-editor/configForms.
   * Registering our namespace there makes the old settings page writable and
   * makes `scope.get()` the authoritative live value for every snapshot.
   */
  ctx.inject(['settings'], (scope) => {
    const service = scope.settings
    if (!service || typeof service.register !== 'function') return
    const z = resolveSchemastery()
    if (!z || typeof z.object !== 'function') return
    let registered
    try {
      const current = snapshot()
      registered = service.register('dsh-shared-sessions', buildPlainConfig(z), {
        base: {
          enabled: current.enabled,
          fsType: current.fsType,
          mounts: current.mounts,
          dataRootWindows: current.dataRootWindows,
          dataRootLinux: current.dataRootLinux,
        },
      })
    } catch (error) {
      warn(`legacy settings namespace registration failed: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (!registered || typeof registered.get !== 'function') return
    legacySettingsScope = registered
    syncSidecar(snapshot)
    const off = typeof registered.watch === 'function'
      ? registered.watch(() => syncSidecar(snapshot))
      : undefined
    const cleanup = () => {
      if (typeof off === 'function') off()
      if (legacySettingsScope === registered) legacySettingsScope = null
    }
    if (typeof scope.effect === 'function') scope.effect(() => cleanup, 'dsh-shared-sessions: legacy settings')
    else if (typeof ctx.effect === 'function') ctx.effect(() => cleanup, 'dsh-shared-sessions: legacy settings')
  })

  /**
   * Wait for the service instead of reading it blindly: bundle rows mount
   * after the base layer, but the entry order is not guaranteed, and the
   * service must be ACTIVE before its methods are wrapped (the traceable
   * proxy only unwraps an active implementation).
   */
  ctx.inject(['workingDirectory'], (scope) => {
    const service = scope.workingDirectory?.[ORIGINAL] ?? scope.workingDirectory
    log('workingDirectory inject callback fired; service is', typeof service === 'object' && service !== null ? 'present' : 'missing')
    if (!service) {
      warn('workingDirectory service unavailable; directory translation disabled')
      return
    }

    /**
     * - get(session) -> string: the stored directory spelling (foreign OS)
     *   must come out spelled for the running OS. Every caller sees this
     *   value: the workspace-write sandbox root, the system prompt, tools,
     *   and the GUI.
     * - directory(path, cwd, signal, missing?) -> Promise<string>: translate
     *   both inputs with toNative before fs.resolve. toNative is idempotent
     *   and only rewrites the foreign spelling, so:
     *     * `set` passes the caller's native spelling (untranslated) and the
     *       get() output (already native) — both pass through unchanged;
     *     * `ensure`'s recovery passes `header.cwd`, which may be recorded in
     *       the other OS's spelling — that one is rewritten to the native
     *       spelling so the original project resolves instead of crashing.
     */
    const wrappedAny = wrapMethod(service, 'directory', {
      args: (args) => {
        const translator = translatorFor()
        if (!translator) return args
        const [path, cwd, ...rest] = args
        return [translator.toNative(path), translator.toNative(cwd), ...rest]
      },
    })
    wrapMethod(service, 'get', {
      result: (value) => {
        const translator = translatorFor()
        if (!translator) return value
        return translator.toNative(value)
      },
    })

    if (!wrappedAny && !service.get[WRAPPED]) {
      warn('workingDirectory methods not wrapped; directory translation disabled')
      return
    }

    // Restore the original methods on disposal (HMR/config reload).
    const disposer = () => {
      for (const name of METHODS) unwrapMethod(service, name)
      log('workingDirectory wrappers restored')
    }
    if (typeof ctx.effect === 'function') ctx.effect(() => disposer, 'dsh-shared-sessions: translation')
    else log('ctx.effect unavailable; workingDirectory wrappers remain installed for this plugin lifetime')
    log('workingDirectory wrappers installed (directory + get)')
  })

  /**
   * Workspace layer: the registry validates session attachment against the
   * stored path spellings directly. Same live-config, same in-place wrapper
   * pattern as the directory layer; the returned disposer restores on
   * HMR/config reload. The registry must be ACTIVE (its table indexed and
   * entities built) before we wrap it and rebuild the entity snapshots, so
   * this runs behind `ctx.inject` like the directory service.
   *
   * DSH 0.0.1-rc.1 and -rc.2 expose the same registry class as
   * `ctx.workspace`; 0.0.1-rc.5 onward renamed the service to
   * `ctx.workspaceRegistry`. Inject both (whichever exists fires), and keep
   * the wrappers for the plugin lifetime when `ctx.effect` is unavailable.
   */
  const wrapWorkspaceService = (serviceName) => {
    ctx.inject([serviceName], (scope) => {
      const registry = scope[serviceName]?.[ORIGINAL] ?? scope[serviceName]
      log(`${serviceName} inject callback fired; registry is`, typeof registry === 'object' && registry !== null ? 'present' : 'missing')
      if (!registry) {
        warn(`${serviceName} service unavailable; workspace attach validation translation disabled`)
        return
      }
      const disposer = wrapWorkspaceRegistry(registry, translatorFor)
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => {
          disposer()
          log(`${serviceName} wrappers restored`)
        }, `dsh-shared-sessions: ${serviceName} attach translation`)
      } else {
        log('ctx.effect unavailable; workspace wrappers remain installed for this plugin lifetime')
      }
      log(`${serviceName} wrappers installed`)
    })
  }
  wrapWorkspaceService('workspaceRegistry')
  wrapWorkspaceService('workspace')
}

export default {
  apply,
  Config,
}
