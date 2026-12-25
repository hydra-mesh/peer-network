import {equal} from 'node:assert/strict'
import {expectSize} from '../dist/protocol.js'

// Keep the input alive across rounds. Measure validation and thrown errors only.
const input = 'x'.repeat(4 * 1024 * 1024)
const rounds = []
for (let round = 0; round <= 5; round++) {
  let rejected = 0
  const start = performance.now()
  for (let n = 0; n < 40; n++) {
    try {
      expectSize(input)
    } catch (error) {
      if (error.code !== 'invalid') throw error
      rejected++
    }
  }
  const elapsed = performance.now() - start
  equal(rejected, 40)
  if (round) rounds.push(elapsed)
}
console.log({rounds, medianMs: [...rounds].sort((a, b) => a - b)[2]})
