import {test} from 'node:test'
import {equal, throws} from 'node:assert/strict'
import {releaseNotes} from '../scripts/release.mjs'

const pkg = {version: '0.2.0'}
const lock = {...pkg, packages: {'': pkg}}
const notes = '# Changes\n## Unreleased\n\n## 0.2.0\n\nFix\n## 0.1.0\nOld'
test('extract only the current version', () => {
  equal(releaseNotes('v0.2.0', pkg, lock, notes), 'Fix')
})
test('reject invalid tags, inconsistent versions and stale or empty release notes', () => {
  for (const tag of ['0.2.0', 'v0.1.0', 'v0.2.0-beta', '../tag', 'v0.2.0\n']) {
    throws(() => releaseNotes(tag, pkg, lock, notes))
  }
  throws(() => releaseNotes('v0.2.0', pkg, {...lock, version: '0.1.0'}, notes))
  throws(() => releaseNotes('v0.2.0', pkg, lock, notes.replace('Fix', '')))
  throws(() => releaseNotes('v0.2.0', pkg, lock, notes.replace('0.2.0', '0.3.0')))
})
