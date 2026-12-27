// Deterministic synthetic camera transformations. No real camera access.
import QR from 'qrcode'
import assert from 'node:assert/strict'
import {decodeQR} from '@hydra-mesh/peer-network/qr'

let seed = 9246
function packet() {
  const bytes = Buffer.from(Array.from({length: 102}, () =>
    (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) >>> 24))
  return '#hm3=' + bytes.toString('base64url')
}

function image(fragment, {scale = 4, blur = 0, tilt = 0, warp = 0, glare = false, occlusion = 0, multiple = false}) {
  const grids = [QR.create(fragment, {errorCorrectionLevel: 'M'}).modules]
  if (multiple) grids.push(QR.create(packet(), {errorCorrectionLevel: 'M'}).modules)
  const side = (grids[0].size + 16) * scale
  const width = side * grids.length, height = side
  const data = new Uint8ClampedArray(width * height * 4).fill(255)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const grid = grids[Math.floor(x / side)]
      // Projective distortion divides both coordinates by the same denominator.
      // Warp is a separate, deliberately non-projective stress case.
      const distortion = 1 + tilt * (y / height - .5)
      const row = Math.floor(((y - height / 2) / distortion + height / 2) / scale) - 8
      const dx = (x % side - side / 2) / (distortion + warp * (y / height - .5))
      const col = Math.floor((dx + side / 2) / scale) - 8
      if (row < 0 || col < 0 || row >= grid.size || col >= grid.size || !grid.get(row, col)) continue
      if (Math.max(Math.abs(x - side / 2), Math.abs(y - side / 2)) < side * occlusion / 2) continue
      const value = glare ? 215 * Math.exp(-((x - y - side / 4) ** 2) / (side * 2)) : 0
      const i = 4 * (y * width + x)
      data.fill(value, i, i + 3)
    }
  }
  if (blur) {
    const source = data.slice()
    for (let i = blur * 4; i < data.length - blur * 4; i += 4) {
      let sum = 0
      for (let j = -blur; j <= blur; j++) sum += source[i + 4 * j]
      data.fill(sum / (2 * blur + 1), i, i + 3)
    }
  }
  return {data, width, height}
}

const result = {}
for (const [name, options] of Object.entries({
  clean: {}, small: {scale: 2}, blurred: {blur: 2}, tilted: {tilt: .25}, warped: {warp: .25},
  glare: {glare: true}, covered: {occlusion: .09}, twoCodes: {multiple: true}
})) {
  const row = result[name] = {right: 0, rejected: 0, wrong: 0}
  for (let i = 0; i < 12; i++) {
    const expected = packet()
    const frame = image(expected, options)
    try { row[decodeQR(frame) === expected ? 'right' : 'wrong']++ }
    catch (e) { assert.equal(e.code, 'invalid'); row.rejected++ }
  }
}
console.table(result)
assert.equal(result.clean.right, 12)
assert.equal(result.twoCodes.rejected, 12)
assert.ok(Object.values(result).every(row => !row.wrong))
