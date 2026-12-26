import {deepEqual, equal} from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const fresh = mkdtempSync(join(tmpdir(), 'peer-dist-'))
try {
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '--outDir', fresh], {stdio: 'inherit'})
  const files = readdirSync(fresh).sort()
  deepEqual(readdirSync('dist').sort(), files)
  for (const file of files) {
    equal(readFileSync(join('dist', file), 'utf8'), readFileSync(join(fresh, file), 'utf8'),
      'Rebuild and review dist/' + file)
  }
  const [pack] = JSON.parse(execFileSync(process.execPath, [
    process.env.npm_execpath, 'pack', '--json', '--ignore-scripts', '--dry-run'
  ]))
  deepEqual(pack.files.map(f => f.path).sort(), [
    'LICENSE', 'README.md', 'THIRD-PARTY-NOTICES.md', 'package.json',
    ...files.map(file => 'dist/' + file)
  ].sort())
} finally {
  rmSync(fresh, {recursive: true, force: true})
}
