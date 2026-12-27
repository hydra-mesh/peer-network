// One deliberate defect per fresh test process. Only mutate disposable build copies.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {cp, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const mutations = [
  ['protocol', 'if (size > max)', 'if (size >= max)', 'protocol',
    'validates topic, JSON limits and binary view bounds'],
  ['protocol', "timedOut ? 'timeout' : 'aborted'", "'timeout'", 'protocol',
    'bounded work can be cancelled even if application I/O never returns'],
  ['transfer', 'current.sink = undefined;', 'current.sink = sink;', 'lifecycle',
    'disconnect cannot abort a verified sink while its close is publishing'],
  ['transfer', 'if (this.accept === registration)', 'if (this.accept)', 'churn',
    'stale unsubscribe leaves replacement transfer handler active'],
  ['index', 'if (this.listeners.get(listener) !== token)', 'if (!this.listeners.has(listener))', 'churn',
    'unsubscribe and re-add during delivery defers the replacement listener'],
  ['rtc-audio', '10000);', '10001);', 'audio-turn',
    'stalled audio turn terminates once and ignores late work, coordinator=true'],
]
const root = fileURLToPath(new URL('../', import.meta.url))
const temp = await mkdtemp(join(root, '.mutants-'))
try {
  await cp(join(root, 'dist'), join(temp, 'dist'), {recursive:true})
  await cp(join(root, 'tests/unit'), join(temp, 'tests/unit'), {recursive:true})
  for (const [module, before, after, suite, title] of mutations) {
    const file = join(temp, 'dist', module + '.js')
    const source = await readFile(file, 'utf8')
    assert.equal(source.split(before).length, 2, 'Review mutation site in ' + module)
    const run = () => {
      const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap',
        '--test-name-pattern=^' + title + '$', 'tests/unit/' + suite + '.test.mjs'],
      {cwd:temp, encoding:'utf8', timeout:20000})
      if (result.error) throw result.error
      assert.equal(result.signal, null)
      const cases = result.stdout.split('\n').filter(line => /^(?:not )?ok \d+ /.test(line))
      assert.equal(cases.length, 1, result.stdout + result.stderr)
      assert.ok(cases[0].endsWith(' ' + title), result.stdout)
      return {...result, outcome:cases[0]}
    }
    const clean = run()
    assert.equal(clean.status, 0, clean.stdout)
    assert.match(clean.outcome, /^ok /)
    await writeFile(file, source.replace(before, after))
    const mutant = run()
    assert.equal(mutant.status, 1, 'Expected a failing assertion in ' + title)
    assert.match(mutant.outcome, /^not ok /)
    assert.match(mutant.stdout, /ERR_ASSERTION|Payload exceeds the size limit/)
    await writeFile(file, source)
    console.log('Detected', module, before, '→', after, 'by', title)
  }
} finally {
  await rm(temp, {recursive:true, force:true})
}
