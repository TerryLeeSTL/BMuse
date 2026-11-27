// Test vectors: deterministic regeneration + independent verification of every vector.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyEvent } from 'nostr-tools/pure'
import { generateVectors } from '../scripts/gen-vectors.ts'
import { parseTrack } from '../src/track.ts'
import { unwrap, validateGrant } from '../src/grant.ts'
import { verifyZapReceipt } from '../src/zap.ts'
import { aesGcmDecrypt, hexToBytes, sha256Hex } from '../src/util.ts'
import { SellerService } from '../src/seller/service.ts'

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'test-vectors')
const load = (f: string) => JSON.parse(readFileSync(join(dir, f), 'utf8'))

test('vectors on disk match a fresh deterministic regeneration', () => {
  const v = generateVectors()
  for (const [f, val] of Object.entries(v)) {
    const disk = readFileSync(join(dir, f), 'utf8')
    assert.equal(disk, typeof val === 'string' ? val : JSON.stringify(val, null, 2) + '\n', `${f} differs — run npm run vectors`)
  }
})

test('vectors verify end to end', async () => {
  const keys = load('keys.json'), enc = load('encryption.json'), { event } = load('track.json'), zaps = load('zaps.json'), g = load('grant.json')
  const track = parseTrack(event)
  assert.ok(verifyEvent(event))
  assert.equal(sha256Hex(hexToBytes(enc.encrypted_hex)), track.enc!.x)
  const lnOf = async (p: string) => zaps.find((z: any) => z.zapRequest.tags.find((t: string[]) => t[0] === 'p')[1] === p)?.lnurlServerPubkey
  let total = 0n
  for (const z of zaps) { const v = await verifyZapReceipt(z.receipt, track, lnOf); assert.equal(v.buyer, keys.buyer.pk); total += v.msat }
  assert.equal(total, BigInt(track.priceSats! * 1000))
  const { seal, rumor } = unwrap(g.wrap, hexToBytes(keys.buyer.sk))
  assert.deepEqual(JSON.parse(JSON.stringify(rumor)), g.rumor); assert.deepEqual(JSON.parse(JSON.stringify(seal)), g.seal)
  const keyHex = validateGrant(rumor, seal.pubkey, track, keys.buyer.pk)
  assert.equal(Buffer.from(aesGcmDecrypt(hexToBytes(keyHex), hexToBytes(enc.encrypted_hex))).toString('hex'), enc.plaintext_hex)
})

test('seller processes vector receipts: pending, grant, then negatives rejected', async () => {
  process.env.BMUSE_QUIET = '1'
  const keys = load('keys.json'), { event } = load('track.json'), zaps = load('zaps.json'), neg = load('negative.json'), enc = load('encryption.json')
  const track = parseTrack(event)
  const s = new SellerService({ sk: hexToBytes(keys.seller.sk), relays: [], dbPath: ':memory:', artists: [keys.artist.pk], lnurlPubkeys: { [keys.artist.pk]: keys['artist-lnurl'].pk, [keys.producer.pk]: keys['producer-lnurl'].pk } })
  s.tracks.set(track.coordinate, track)
  s.db.putKey(track.coordinate, track.enc!.x, enc.key, hexToBytes(keys.artist.sk), keys.seller.pk)
  ;(s as any).deliveryRelays = async () => []
  ;(s as any).pool.publish = () => [Promise.resolve('ok')]
  ;(s as any).pool.get = async () => null
  assert.equal((await s.handleReceipt(zaps[0].receipt)).status, 'pending')
  assert.equal((await s.handleReceipt(zaps[1].receipt)).status, 'granted')
  const got = []
  for (const n of neg) got.push([n.name, (await s.handleReceipt(n.receipt)).status])
  assert.deepEqual(got, [['underpayment', 'pending'], ['wrong-a-tag', 'rejected'], ['wrong-signer', 'rejected'], ['replay', 'replay']])
  await s.stop()
})
