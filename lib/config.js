/**
 * The plugin configuration schema, built adaptively.
 *
 * Two shapes deliver the same values (enabled default `true`, fsType default
 * `'auto'`, mounts default `[]`):
 *
 * - A resolvable `@deepseek-ai/schemastery` (a published pnpm install puts it
 *   in the plugin's own node_modules) yields a NATIVE config schema whose
 *   fields are `volatile()`. DSH's settings page renders a form for it, and an
 *   edit is committed into the running volatile references without a plugin
 *   restart (the loader's volatile-only update path).
 * - Where the package cannot be resolved (a local link install with no
 *   node_modules chain on the shared volume) the same shape is enforced with a
 *   zero-dependency Standard Schema implementation, so validation and defaults
 *   behave identically either way.
 *
 * `readLiveConfig` reads both shapes: a volatile field is a holder with
 * `get()`, a plain value (fallback path, or any hand-written patch) is read
 * directly, so apply() never needs to know which schema produced the config.
 */

/** Allowed values of the documented shared-volume filesystem hint. */
export const FS_TYPES = ['auto', 'ntfs', 'exfat', 'ext4']

/**
 * Build the schemastery configuration schema. Volatile fields are used by
 * DSH 0.1.7+ (configForms/HMR); the pre-0.1.7 settings service needs plain
 * values, so pass `{ volatile: false }` there.
 * @param z - a `@deepseek-ai/schemastery` default export (a `z`-like object).
 * @returns the plugin's `Config` schema for the DSH settings page.
 */
export function buildVolatileConfig(z, { volatile = true } = {}) {
  // volatile() arrived in schemastery 3.18.4; feature-detect keeps the module
  // safe to evaluate against a slightly older instance too.
  const asVolatile = (schema) =>
    volatile && typeof schema.volatile === 'function' ? schema.volatile.call(schema) : schema

  const mountSchema = z.object({
    windows: z.string().required().description({
      en: 'Windows spelling, e.g. D:\\Share',
      zh: 'Windows 写法，如 D:\\Share',
    }),
    linux: z.string().required().description({
      en: 'Linux spelling, e.g. /run/media/user/Share',
      zh: 'Linux 写法，如 /run/media/user/Share',
    }),
  })

  return z.object({
    enabled: asVolatile(z.boolean().default(true).description({
      en: 'Translate recorded working-directory paths between the two OSes',
      zh: '在两个系统的记录工作目录路径之间互译',
    })),
    fsType: asVolatile(z.union(FS_TYPES).default('auto').description({
      en: 'Shared-volume filesystem (documented hint; auto lets the OS decide)',
      zh: '共享卷文件系统（文档提示；auto 由系统决定）',
    })),
    mounts: asVolatile(z.array(mountSchema).default([]).description({
      en: 'Windows ↔ Linux mount pairs of the shared workspace',
      zh: '共享工作区的 Windows ↔ Linux 挂载对',
    })),
    dataRootWindows: asVolatile(z.string().default('').description({
      en: 'Shared data root, as Windows spells the shared volume (e.g. D:\\Share\\dsh-data). Applied on the next start of each data backend.',
      zh: '共享数据根目录的 Windows 写法（如 D:\\Share\\dsh-data）。数据层下次启动时生效。',
    })),
    dataRootLinux: asVolatile(z.string().default('').description({
      en: 'Shared data root, as Linux spells the shared volume (e.g. /run/media/user/dsh-data). Applied on the next start of each data backend.',
      zh: '共享数据根目录的 Linux 写法（如 /run/media/user/dsh-data）。数据层下次启动时生效。',
    })),
  })
}

/** Plain schemastery schema for the old `ctx.settings.register` API. */
export function buildPlainConfig(z) {
  return buildVolatileConfig(z, { volatile: false })
}

/**
 * The zero-dependency Standard Schema fallback. Validates the same shape the
 * schemastery form enforces and fills the same defaults.
 */
export function buildFallbackConfig() {
  const mountSchema = (value, path) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return [{ message: 'must be an object', path: [path] }]
    }
    const issues = []
    if (typeof value.windows !== 'string') {
      issues.push({ message: 'must be a string', path: [...path, 'windows'] })
    }
    if (typeof value.linux !== 'string') {
      issues.push({ message: 'must be a string', path: [...path, 'linux'] })
    }
    return issues
  }

  return {
    '~standard': {
      version: 1,
      vendor: 'dsh-shared-sessions',
      validate(value) {
        const issues = []
        const base = value ?? {}
        if (base.enabled !== undefined && typeof base.enabled !== 'boolean') {
          issues.push({ message: 'must be a boolean', path: ['enabled'] })
        }
        if (base.fsType !== undefined && !FS_TYPES.includes(base.fsType)) {
          issues.push({ message: `must be one of ${FS_TYPES.join(', ')}`, path: ['fsType'] })
        }
        if (base.mounts !== undefined) {
          if (!Array.isArray(base.mounts)) {
            issues.push({ message: 'must be an array', path: ['mounts'] })
          } else {
            base.mounts.forEach((mount, index) => issues.push(...mountSchema(mount, ['mounts', index])))
          }
        }
        for (const key of ['dataRootWindows', 'dataRootLinux']) {
          if (base[key] !== undefined && typeof base[key] !== 'string') {
            issues.push({ message: 'must be a string', path: [key] })
          }
        }
        if (issues.length) return { issues }
        return { value: {
          enabled: base.enabled === undefined ? true : base.enabled,
          fsType: base.fsType === undefined ? 'auto' : base.fsType,
          mounts: Array.isArray(base.mounts) ? base.mounts : [],
          dataRootWindows: typeof base.dataRootWindows === 'string' ? base.dataRootWindows : '',
          dataRootLinux: typeof base.dataRootLinux === 'string' ? base.dataRootLinux : '',
        } }
      },
    },
  }
}

/**
 * Pick the schema for this installation.
 * @param resolveSchemastery - resolves `@deepseek-ai/schemastery` from the
 *   plugin's own module graph, or returns null when unavailable.
 * @returns the volatile schemastery schema when resolvable, else the fallback.
 */
export function createConfig(resolveSchemastery) {
  try {
    const z = resolveSchemastery()
    if (z && typeof z.object === 'function') return buildVolatileConfig(z)
  } catch {
    // Unresolvable schemastery: fall through to the zero-dependency schema.
  }
  return buildFallbackConfig()
}

/**
 * Read the live configuration. On the volatile path every field is a holder
 * with `get()`; on the fallback path (and for hand-written patch configs) the
 * values are plain. Returns the CURRENT values, so calling this per use makes
 * a settings-page edit apply without a restart.
 * @param config - the config the loader handed to apply().
 * @param platform - `process.platform` on the running OS; selects which data
 *   root field is "current" (`dataRoot`).
 * @returns `{ enabled, fsType, mounts, dataRootWindows, dataRootLinux,
 *   dataRoot }` with the documented defaults.
 */
export function readLiveConfig(config, platform = typeof process !== 'undefined'
  ? process.platform
  : 'linux') {
  const source = config ?? {}
  const read = (key, fallback) => {
    const field = source[key]
    if (field === undefined) return fallback
    return typeof field?.get === 'function' ? field.get.call(field) : field
  }
  let mounts = read('mounts', [])
  if (!Array.isArray(mounts)) mounts = []
  const dataRootWindows = read('dataRootWindows', '')
  const dataRootLinux = read('dataRootLinux', '')
  const dataRoot = platform === 'win32' ? dataRootWindows : dataRootLinux
  return {
    enabled: read('enabled', true),
    fsType: read('fsType', 'auto'),
    mounts,
    dataRootWindows,
    dataRootLinux,
    dataRoot,
  }
}
