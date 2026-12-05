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