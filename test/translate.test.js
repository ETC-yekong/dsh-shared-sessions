import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTranslator, matchPrefix, normalizeSeparators } from '../lib/translate.js'

const MOUNTS = [
  { windows: 'D:\\Share', linux: '/run/media/share' },
  { windows: 'E:\\Other', linux: '/mnt/other' },
]

test('matchPrefix requires a component boundary', () => {
  assert.equal(matchPrefix('D:\\Share2\\a', 'D:\\Share'), false)
  assert.equal(matchPrefix('D:\\Share\\a', 'D:\\Share'), true)
  assert.equal(matchPrefix('D:\\Share', 'D:\\Share'), true)
  assert.equal(matchPrefix('/run/media/share2/a', '/run/media/share'), false)
  assert.equal(matchPrefix('/run/media/share/a', '/run/media/share'), true)
})

test('matchPrefix: root spellings ending in a separator match any tail', () => {
  // Drive/mount roots (`E:\`, `/mnt/share/`) stand at a component boundary
  // themselves, so the next path component matches directly.
  assert.equal(matchPrefix('E:\\Projects\\a', 'E:\\'), true)
  assert.equal(matchPrefix('E:\\', 'E:\\'), true)
  assert.equal(matchPrefix('/run/media/share/proj', '/run/media/share/'), true)
  // A path shorter than the (separator-suffixed) root is NOT a match: the
  // root is longer than the path, so it cannot be a prefix of it.
  assert.equal(matchPrefix('/run/media/share', '/run/media/share/'), false)
  // A separator-suffixed root must NOT match an unrelated drive letter etc.
  assert.equal(matchPrefix('EX:\\a', 'E:\\'), false)
  assert.equal(matchPrefix('/run/media/sharex/proj', '/run/media/share/'), false)
})

test('matchPrefix ignores case when asked', () => {
  assert.equal(matchPrefix('d:\\share\\a', 'D:\\Share', true), true)
  assert.equal(matchPrefix('d:\\share\\a', 'D:\\Share', false), false)
})

test('normalizeSeparators rewrites one direction only', () => {
  assert.equal(normalizeSeparators('\\a\\b', false), '/a/b')
  assert.equal(normalizeSeparators('/a/b', true), '\\a\\b')
  assert.equal(normalizeSeparators('', true), '')
})

test('POSIX platform: Windows spelling -> mount point', () => {
  const t = createTranslator(MOUNTS, 'linux')
  assert.equal(t.toNative('D:\\Share\\proj'), '/run/media/share/proj')
  assert.equal(t.toNative('D:\\Share'), '/run/media/share')
  assert.equal(t.toNative('d:\\share\\Proj'), '/run/media/share/Proj') // case-insensitive windows match
})

test('Windows platform: mount point -> drive spelling', () => {
  const t = createTranslator(MOUNTS, 'win32')
  assert.equal(t.toNative('/run/media/share/proj'), 'D:\\Share\\proj')
  assert.equal(t.toNative('/run/media/share'), 'D:\\Share')
  // POSIX spellings match case-sensitively
  assert.equal(t.toNative('/RUN/MEDIA/SHARE/proj'), '/RUN/MEDIA/SHARE/proj')
})

test('longest prefix wins', () => {
  const t = createTranslator([
    { windows: 'D:\\', linux: '/' },
    { windows: 'D:\\Share', linux: '/run/media/share' },
  ], 'linux')
  assert.equal(t.toNative('D:\\Share\\proj'), '/run/media/share/proj')
})

test('root mounts translate the real user shape (drive root + trailing slash)', () => {
  // The shape the settings page ships: `E:\` against `E:\Projects\...`,
  // and the Linux mount spelled with a trailing slash.
  const t = createTranslator([
    { windows: 'E:\\', linux: '/run/media/yekong/Share/' },
  ], 'linux')
  assert.equal(t.toNative('E:\\Projects\\Plugin-Create\\x'), '/run/media/yekong/Share/Projects/Plugin-Create/x')
  assert.equal(t.toNative('E:\\'), '/run/media/yekong/Share/')
  // Windows side, same pair: mount root -> drive root, separator attaches.
  const w = createTranslator([
    { windows: 'E:\\', linux: '/run/media/yekong/Share/' },
  ], 'win32')
  assert.equal(w.toNative('/run/media/yekong/Share/Projects/x'), 'E:\\Projects\\x')
  assert.equal(w.toNative('/run/media/yekong/Share/'), 'E:\\')
})

test('foreign output is idempotent when already native', () => {
  const t = createTranslator(MOUNTS, 'linux')
  // Native input passes through unchanged
  assert.equal(t.toNative('/run/media/share/proj'), '/run/media/share/proj')
  // And a full round trip is stable
  const foreign = 'D:\\Share\\proj'
  assert.equal(t.toNative(t.toNative(foreign)), t.toNative(foreign))
})

test('unmatched and non-string inputs pass through', () => {
  const t = createTranslator(MOUNTS, 'linux')
  assert.equal(t.toNative('/home/user/x'), '/home/user/x')
  assert.equal(t.toNative('relative/path'), 'relative/path')
  assert.equal(t.toNative(''), '')
  assert.equal(t.toNative(undefined), undefined)
  assert.equal(t.toNative(42), 42)
})

test('blank mounts are filtered', () => {
  const t = createTranslator([
    { windows: '', linux: '/x' },
    { windows: 'C:\\', linux: '' },
    null,
    undefined,
  ], 'linux')
  assert.equal(t.toNative('C:\\foo'), 'C:\\foo')
})