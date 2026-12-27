import test from 'node:test'
import assert from 'node:assert/strict'
import {deflateSync} from 'node:zlib'
import {fragment, pack, payload, readFragment, unpack} from '../../dist/codec.js'
import {validate} from '../../dist/mesh.js'

function wrap(bytes) {
  let crc = 65535
  for (const byte of bytes) {
    crc ^= byte << 8
    for (let i = 0; i < 8; i++) crc = ((crc << 1) ^ (crc & 32768 ? 0x1021 : 0)) & 65535
  }
  return Uint8Array.of(...bytes, crc >> 8, crc & 255)
}

test('all compact browser profiles round trip, including extensions and mDNS', async () => {
  let seed = 375
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 24
  for (let flags = 208; flags < 224; flags++) {
    for (let i = 0; i < 64; i++) {
      const bytes = Uint8Array.from({length: 88 + (flags & 4 ? 5 : 0) + (flags & 2 ? 12 : 0)}, next)
      bytes[0] = flags
      bytes[25] |= 1
      const packet = wrap(bytes)
      const tuple = await unpack(packet)
      const [id, type, sdp] = tuple
      validate(sdp)
      assert.deepEqual(await pack(...tuple), packet)
      assert.deepEqual(await readFragment('https://example.test/' + fragment(packet)), tuple)
      const mutation = packet.slice()
      mutation[next() % packet.length] ^= 1 << (next() % 8)
      await assert.rejects(unpack(mutation), {code: 'invalid'})
      await assert.rejects(unpack(packet.slice(0, next() % packet.length)), {code: 'invalid'})
      if (i === 0) {
        const extra = sdp + 'a=extension:something-new\r\n'
        const variant = await pack(id, type, extra)
        assert.equal(variant[0], 225)
        assert.deepEqual(await unpack(variant), [id, type, extra])
        const more =
          sdp +
          'a=candidate:3 1 udp 100 fe80::42 9076 typ host\r\n' +
          'a=extension:' +
          'x'.repeat(780) +
          '\r\n'
        validate(more)
        const compressed = await pack(id, type, more)
        assert.equal(compressed[0], 120)
        assert.deepEqual(await unpack(compressed), [id, type, more])
      }
    }
  }
})

test('compressed data has an independent decompression limit', async () => {
  const zip = wrap(deflateSync(new Uint8Array(32768)))
  await assert.rejects(unpack(zip), {code: 'invalid'})
  await assert.rejects(unpack(new Uint8Array(4097)), {code: 'invalid'})
  await assert.rejects(unpack(wrap([0xe1, 0, 1, 2])), {code: 'invalid'})
})

test('reject invalid fragments, noncanonical base64url and malformed values', async () => {
  const canonical = fragment(new Uint8Array(20))
  for (const value of [
    null,
    8,
    {},
    [],
    NaN,
    false,
    '#hm3=',
    '#hm3=B',
    canonical + '=',
    canonical + canonical,
    canonical.slice(0, -1) + 'B',
    '#hm3=' + 'A'.repeat(5463),
    encodeURIComponent(canonical),
  ]) {
    assert.throws(() => payload(value), {code: 'invalid'})
    await assert.rejects(readFragment(value), {code: 'invalid'})
  }
})

test('only data-only SDP with host candidates may bootstrap a connection', () => {
  const base = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n'
  const host = base + 'a=candidate:1 1 udp 200 192.0.2.1 5555 typ host\r\n'
  validate(host)
  assert.throws(() => validate(base), {code: 'unsupported'})
  for (const sdp of [
    host + 'm=audio 1 RTP\r\n',
    host.replace('host', 'relay'),
    host.replace('host', 'srflx typ host'),
    host + '\0',
  ]) {
    assert.throws(() => validate(sdp), {code: 'invalid'})
  }
})

test('multi-interface SDP and unknown attributes survive a complete URL exchange', async () => {
  const layouts = [
    ['192.168.10.24', '10.77.0.4', '172.20.1.9'],
    ['2001:db8:23::cc', 'fd12:3456:789a::22', 'fe80::a'],
    ['10.0.0.4', 'fd12:3456:789a::5', '100.64.0.42', '172.16.0.3'],
    ['11111111-2222-4333-8444-555555555555.local', 'laptop-eth0.local', '192.168.0.32'],
  ]
  for (const flags of [208, 209, 214, 215]) {
    const core = new Uint8Array(flags & 4 ? 105 : 88).fill(17)
    core[0] = flags
    const [id, type, original] = await unpack(wrap(core))
    for (const [first, ...others] of layouts) {
      const current = original.match(/^a=candidate:\S+ 1 udp \d+ (\S+) /im)[1]
      const extra = others.map((ip, i) =>
        'a=candidate:' + (i + 2) + ' 1 UDP ' + (2122252542 - i) + ' ' + ip + ' ' +
        (43680 + i) + ' typ host generation 0 network-id ' + (i + 2) + '\r\n',
      ).join('')
      const description = original.replaceAll(current, first)
        .replace('c=IN IP4 ' + first, 'c=IN ' + (first.includes(':') ? 'IP6 ' : 'IP4 ') + first)
        .replace('a=candidate:', extra + 'a=candidate:')
        .replace('a=sctp-port:', 'a=future-option:one two three\r\na=sctp-port:')
      validate(description)
      const encoded = await pack(id, type, description)
      const url = new URL('https://example.test/lan?locale=en')
      url.hash = fragment(encoded)
      assert.deepEqual(await readFragment('  ' + url.href + '\n'), [id, type, description])
      assert.deepEqual(payload(url.hash), encoded)
    }
  }
})

test('all strict prefixes and transport encoding changes of a valid URL fail explicitly', async () => {
  const core = new Uint8Array(88).fill(255)
  core[0] = 208
  const hash = fragment(wrap(core))
  const url = 'https://example.test/lan/' + hash
  assert.ok(hash.includes('_'))
  await readFragment(url)
  for (let i = 0; i < hash.length; i++) {
    await assert.rejects(readFragment(url.slice(0, url.length - hash.length + i)), {code: 'invalid'})
  }
  for (const altered of [
    url.replace('_', '/'), url.replace('_', '%5F'), url.replace('_', '%255F'),
    url.replace('hm3=', 'hm2='), url.replace('#', '%23'), url.replace('#', '%2523'),
    url + '#other', url + '?copied', url + '=', url.replace('_', ' '), 'x'.repeat(16384) + hash,
  ]) {
    await assert.rejects(readFragment(altered), {code: 'invalid'})
  }
})

test('envelope validation rejects malformed compressed tuples even with a valid checksum', async () => {
  const id = '12345678-1111-2222-3333-444444444444'
  const value = 'v=0\r\n'
  for (const tuple of [
    {}, [], [id, 'offer'], [id, 'answer', value, 'extra'], [id.slice(1), 'offer', value],
    [id, 'rollback', value], [id, 'offer', {}], [id, 'answer', 'v=9\r\n'],
    [id, 'offer', value + '\0'], [id, 'offer', value + 'x'.repeat(14000)],
  ]) {
    const bytes = wrap(deflateSync(JSON.stringify(tuple)))
    await assert.rejects(unpack(bytes), {code: 'invalid'})
  }
  await assert.rejects(unpack(wrap(deflateSync(Uint8Array.of(0xff, 0x80)))), {code: 'invalid'})
})
