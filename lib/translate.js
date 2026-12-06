/**
 * Working-directory path translation for the shared-sessions bundle.
 *
 * A session created on one OS of a dual-boot machine records its working
 * directory in that OS's spelling (a Windows drive path such as
 * `D:\Share\proj` or a POSIX mount path such as `/run/media/share/proj`).
 * When the same DSH data lives on a shared volume and the user boots the
 * other OS, the recorded spelling no longer resolves. This module maps between
 * the two spellings of one physical directory using the configured `mounts`
 * pairs.
 *
 * All helpers are pure and take the platform explicitly, so they are
 * unit-testable without a DSH instance. Matching a Windows spelling is
 * case-insensitive (NTFS/exFAT default); matching a POSIX spelling stays
 * case-sensitive.
 */

/**
 * True when `path` starts with `prefix` on a component boundary: the rest of
 * the path begins with a slash, a backslash, or is empty — unless `prefix`
 * itself ALREADY ends in a separator, in which case it stands at a component
 * boundary and anything following it matches. This matters for drive roots
 * (`E:\`) and mount roots (`/run/media/.../Share/`), where the recorded path
 * names the next component directly and must not be rejected.
 */
export function matchPrefix(path, prefix, ignoreCase = false) {
  const p = ignoreCase ? path.toLowerCase() : path
  const q = ignoreCase ? prefix.toLowerCase() : prefix
  if (!p.startsWith(q)) return false
  if (path.length === prefix.length) return true
  const rest = path.slice(prefix.length)
  if (prefix[prefix.length - 1] === '/' || prefix[prefix.length - 1] === '\\') return true
  return rest[0] === '/' || rest[0] === '\\'
}

/**
 * Rewrite separator characters in `rest` to the target platform's separator.
 * When translating a Windows spelling to POSIX, embedded backslashes become
 * forward slashes, and vice versa.
 */
export function normalizeSeparators(rest, toWindows) {
  if (!rest) return rest
  return toWindows ? rest.replace(/\//g, '\\') : rest.replace(/\\/g, '/')
}

/**
 * Create a translator that rewrites the *foreign* OS spelling of a shared
 * directory into the *native* (currently running) OS spelling, leaving every
 * other path untouched. Prefixes are matched longest-first so a mount like
 * `D:\Share` wins over a broader `D:\` mount. Relative paths and unrelated
 * absolute paths pass through unchanged.
 *
 * @param mounts - `[{ windows, linux }]` pairs of the two spellings of one
 *   physical shared directory.
 * @param platform - `process.platform` value; overridable for tests.
 * @returns `{ toNative }` where `toNative(path)` maps a foreign spelling to
 *   the running platform's spelling, or returns the input unchanged.
 */
export function createTranslator(mounts, platform = process.platform) {
  const active = (mounts ?? [])
    .filter((m) => typeof m?.windows === 'string' && m.windows.length > 0
      && typeof m?.linux === 'string' && m.linux.length > 0)
    .sort((a, b) => (b.windows.length + b.linux.length) - (a.windows.length + a.linux.length))
  const isWindows = platform === 'win32'

  const toNative = (path) => {
    if (typeof path !== 'string' || path.length === 0) return path
    for (const m of active) {
      const foreign = isWindows ? m.linux : m.windows
      const native = isWindows ? m.windows : m.linux
      // When running on POSIX the foreign spelling is a Windows path, which
      // matches case-insensitively; when running on Windows the foreign
      // spelling is POSIX and must match exactly.
      const ignoreCase = !isWindows
      if (matchPrefix(path, foreign, ignoreCase)) {
        return native + normalizeSeparators(path.slice(foreign.length), isWindows)
      }
    }
    return path
  }

  return { toNative }
}