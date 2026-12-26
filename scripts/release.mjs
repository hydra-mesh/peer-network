import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'

export function releaseNotes(tag, manifest, lock, changelog) {
  const {version} = manifest
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag) ||
      tag !== 'v' + version || version !== lock.version || version !== lock.packages[''].version) {
    throw Error('Expected vX.Y.Z matching both manifests')
  }
  const sections = changelog.split(/^## /m).slice(1).filter(s => !s.startsWith('Unreleased\n'))
  const [heading, ...lines] = (sections[0] ?? '').split('\n')
  if (heading !== version || !lines.join('\n').trim()) throw Error('Missing latest changelog entry')
  return lines.join('\n').trim()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const json = file => JSON.parse(readFileSync(file, 'utf8'))
  console.log(releaseNotes(process.argv[2], json('package.json'), json('package-lock.json'),
    readFileSync('CHANGELOG.md', 'utf8')))
}
