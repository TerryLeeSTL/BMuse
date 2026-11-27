// End-to-end: local relay + Blossom + mock LNURL/zap server + seller service + buyer client.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { SimplePool } from 'nostr-tools/pool'
import { startRelay, type RelayHandle } from '../src/dev/relay.ts'
import { startBlossom, type BlossomHandle } from '../src/dev/blossom-server.ts'
import { startLnurlMock, type LnurlHandle } from '../src/dev/lnurl-mock.ts'
import { SellerService } from '../src/seller/service.ts'
import { publishTrack, type PublishResult } from '../src/publisher/publish.ts'
import { buyTrack, fetchTrack, payForTrack, waitForGrant, downloadAndDecrypt } from '../src/buyer/buy.ts'
import { MockWallet } from '../src/lightning.ts'
import { buildZapRequest } from '../src/zap.ts'
import { buildGrantRumor, giftWrap, unwrap, validateGrant } from '../src/grant.ts'
import { fetchVerified } from '../src/blossom.ts'
import { signEvent, now, sha256Hex } from '../src/util.ts'
import { makeReceipt, nextOutcome, sleep } from './helpers.ts'

process.env.BMUSE_QUIET ??= '1'
const k = () => { const sk = generateSecretKey(); return { sk, pk: getPublicKey(sk) } }
const artist = k(), producer = k(), seller = k(), attacker = k()
const artistLn = generateSecretKey(), producerLn = generateSecretKey()
let relay: RelayHandle, blossom: BlossomHandle, ln: LnurlHandle, svc: SellerService, pub: PublishResult
let dir: string, audioPath: string, original: Uint8Array, dbPath: string
const pool = new SimplePool()
const PRICE = 1000

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bmuse-e2e-'))
  dbPath = join(dir, 'seller.sqlite')
  audioPath = join(dir, 'song.flac')
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=40', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=40', '-filter_complex', 'amix=inputs=2', audioPath])
  original = new Uint8Array(readFileSync(audioPath))
  relay = await startRelay()
  blossom = await startBlossom(join(dir, 'blobs'))
  ln = await startLnurlMock([{ name: 'artist', pubkey: artist.pk, serverSk: artistLn }, { name: 'producer', pubkey: producer.pk, serverSk: producerLn }])
  for (const [who, name] of [[artist, 'artist'], [producer, 'producer']] as const)
    await Promise.any(pool.publish([relay.url], signEvent({ kind: 0, created_at: now(), tags: [], content: JSON.stringify({ name, lud16: `${name}@${ln.domain}` }) }, who.sk)))
  svc = new SellerService({ sk: seller.sk, relays: [relay.url], dbPath, artists: [artist.pk] })
  await svc.start()
  pub = await publishTrack({
    artistSk: artist.sk, audioPath, d: 'summer-nights', title: 'Summer Nights', artist: 'The Waves', priceSats: PRICE,
    blossom: blossom.url, relays: [relay.url], sellerPubkey: seller.pk, sellerDbPath: dbPath, previewSeconds: 15,
    zap: [{ pubkey: artist.pk, relay: relay.url, weight: 9 }, { pubkey: producer.pk, relay: relay.url, weight: 1 }],
  })
  for (let i = 0; i < 50 && !svc.tracks.has(pub.coordinate); i++) await sleep(50)
  assert.ok(svc.tracks.has(pub.coordinate), 'seller saw the track')
})

after(async () => { await svc?.stop(); pool.destroy(); await ln?.close(); await blossom?.close(); await relay?.close(); rmSync(dir, { recursive: true, force: true }) })

test('track event is well-formed (kind 36787, encrypted imeta, price, seller, zap split, alt)', async () => {
  const t = await fetchTrack(pool, [relay.url], pub.coordinate)
  assert.equal(t.event.kind, 36787)
  assert.equal(t.priceSats, PRICE)
  assert.equal(t.enc!.encryption, 'aes-256-gcm')
  assert.equal(t.enc!.x, pub.encSha256)
  assert.equal(t.sellerPubkey, seller.pk)
  assert.deepEqual(t.zap.map((z) => z.weight), [9, 1])
  assert.ok(t.event.tags.some((x) => x[0] === 'alt'))
  // the public url is the preview, not the full file
  const prev = (await fetchVerified([t.previewUrl!])).data
  assert.notEqual(sha256Hex(prev), sha256Hex(original))
  // the encrypted blob is not the plaintext
  const enc = (await fetchVerified([t.enc!.url], t.enc!.x)).data
  assert.ok(!Buffer.from(enc).includes(Buffer.from(original.subarray(100, 164))))
})

test('happy path: publish -> zap split (900+100) -> grant -> decrypt == original', async () => {
  const buyer = k()
  const r = await buyTrack({ buyerSk: buyer.sk, coordinate: pub.coordinate, relays: [relay.url], wallet: new MockWallet(ln.url), timeoutMs: 8000, keyStorePath: join(dir, 'buyer-keys.json') })
  assert.deepEqual(r.zaps.map((z) => z.msat), [900_000, 100_000])
  assert.equal(Buffer.compare(Buffer.from(r.audio), Buffer.from(original)), 0, 'decrypted file equals original')
  assert.equal(r.grant.tags.filter((t) => t[0] === 'e').length, 2, 'grant cites both split receipts')
  assert.equal(r.keyHex, pub.keyHex)
  // gift wrap on the relay leaks neither key nor track
  const wraps = relay.events().filter((e) => e.kind === 1059)
  assert.ok(wraps.length >= 1)
  for (const w of wraps) { assert.ok(!JSON.stringify(w).includes(pub.keyHex)); assert.ok(!JSON.stringify(w).includes('summer-nights')) }
  assert.ok(!relay.events().some((e) => e.kind === 3090), 'no unwrapped grant on relay')
  // second run uses local key store, no payment
  const again = await buyTrack({ buyerSk: buyer.sk, coordinate: pub.coordinate, relays: [relay.url], wallet: new MockWallet(ln.url), keyStorePath: join(dir, 'buyer-keys.json') })
  assert.equal(again.zaps.length, 0)
  assert.equal(Buffer.compare(Buffer.from(again.audio), Buffer.from(original)), 0)
})

test('replayed receipt is rejected (same id, seller restart, and re-signed receipt for same payment)', async () => {
  const receipt = ln.receipts[0]
  const o = await svc.enqueue(receipt)
  assert.equal(o.status, 'replay')
  // restart: new service on same DB re-reads all history from the relay, must not grant again
  const grantsBefore = (svc.db.db.prepare('SELECT COUNT(*) n FROM grants').get() as any).n
  const wrapsBefore = relay.events().filter((e) => e.kind === 1059).length
  const svc2 = new SellerService({ sk: seller.sk, relays: [relay.url], dbPath, artists: [artist.pk] })
  await svc2.start(); await sleep(500)
  assert.ok(svc2.outcomes.length >= 2 && svc2.outcomes.every((x) => x.status === 'replay'), 'all historical receipts seen as replays')
  assert.equal((svc2.db.db.prepare('SELECT COUNT(*) n FROM grants').get() as any).n, grantsBefore)
  assert.equal(relay.events().filter((e) => e.kind === 1059).length, wrapsBefore)
  await svc2.stop()
  // the LNURL server re-publishes a receipt for the same payment (new created_at => new id)
  const desc = JSON.parse(receipt.tags.find((t) => t[0] === 'description')![1])
  const pre = Buffer.from(receipt.tags.find((t) => t[0] === 'preimage')![1], 'hex')
  const resigned = makeReceipt(artistLn, desc, Number(desc.tags.find((t: string[]) => t[0] === 'amount')[1]), { createdAt: receipt.created_at + 5, preimage: pre })
  const o2 = await svc.enqueue(resigned)
  assert.equal(o2.status, 'rejected'); assert.equal((o2 as any).code, 'replay-payment')
})

test('underpayment is rejected; topping up completes the purchase (sum rule)', async () => {
  const buyer = k()
  const track = await fetchTrack(pool, [relay.url], pub.coordinate)
  const w = waitForGrant(pool, buyer.sk, track, [relay.url], 1500)
  const pend = nextOutcome(svc, (o) => o.status === 'pending' && o.buyer === buyer.pk && o.paidMsat === 999_000)
  await payForTrack(pool, buyer.sk, track, { relays: [relay.url], wallet: new MockWallet(ln.url), amountSats: PRICE - 1 })
  await pend
  await assert.rejects(w.promise, /no valid grant/)
  // pay the missing sat
  const w2 = waitForGrant(pool, buyer.sk, track, [relay.url], 5000)
  await payForTrack(pool, buyer.sk, track, { relays: [relay.url], wallet: new MockWallet(ln.url), amountSats: 1 })
  const g = await w2.promise
  assert.equal(g.rumor.tags.filter((t) => t[0] === 'e').length, 3)
  const audio = await downloadAndDecrypt(track, g.keyHex)
  assert.equal(Buffer.compare(Buffer.from(audio), Buffer.from(original)), 0)
})

test('wrong a tag is rejected', async () => {
  const buyer = k()
  // (1) real zap, but the zap request tags another track coordinate
  const wrongCoord = `36787:${artist.pk}:some-other-track`
  const zr = buildZapRequest(buyer.sk, { recipient: artist.pk, coordinate: wrongCoord, msat: PRICE * 1000, relays: [relay.url] })
  const o1 = await svc.enqueue(makeReceipt(artistLn, zr, PRICE * 1000))
  assert.equal(o1.status, 'rejected'); assert.equal((o1 as any).code, 'unknown-track')
  // (2) receipt claims a=our track but the buyer-signed zap request says otherwise
  const o2 = await svc.enqueue(makeReceipt(artistLn, zr, PRICE * 1000, { aOverride: pub.coordinate }))
  assert.equal(o2.status, 'rejected'); assert.equal((o2 as any).code, 'a-tag')
  // (3) a tag for a track by an artist this seller does not serve
  const zr3 = buildZapRequest(buyer.sk, { recipient: artist.pk, coordinate: `36787:${attacker.pk}:summer-nights`, msat: PRICE * 1000, relays: [relay.url] })
  const o3 = await svc.enqueue(makeReceipt(artistLn, zr3, PRICE * 1000))
  assert.equal(o3.status, 'rejected')
})

test('receipt from the wrong signer is rejected', async () => {
  const buyer = k()
  const zr = buildZapRequest(buyer.sk, { recipient: artist.pk, coordinate: pub.coordinate, msat: PRICE * 1000, relays: [relay.url] })
  const o = await svc.enqueue(makeReceipt(attacker.sk, zr, PRICE * 1000))
  assert.equal(o.status, 'rejected'); assert.equal((o as any).code, 'signer')
  // producer's LNURL key may not vouch for a zap to the artist
  const o2 = await svc.enqueue(makeReceipt(producerLn, zr, PRICE * 1000))
  assert.equal((o2 as any).code, 'signer')
  // published to the relay too: still rejected, no grant
  const forged = makeReceipt(attacker.sk, buildZapRequest(buyer.sk, { recipient: artist.pk, coordinate: pub.coordinate, msat: PRICE * 1000, relays: [relay.url] }), PRICE * 1000)
  const seen = nextOutcome(svc, (x) => x.status === 'rejected' && (x as any).code === 'signer')
  await Promise.any(pool.publish([relay.url], forged)); await seen
})

test('other forgeries: bad zap-request sig, description_hash mismatch, recipient outside split', async () => {
  const buyer = k()
  const zr = buildZapRequest(buyer.sk, { recipient: artist.pk, coordinate: pub.coordinate, msat: PRICE * 1000, relays: [relay.url] })
  const tampered = { ...zr, tags: zr.tags.map((t) => (t[0] === 'amount' ? ['amount', '1'] : t)) }
  assert.equal(((await svc.enqueue(makeReceipt(artistLn, tampered as any, 1))) as any).code, 'zap-request')
  const other = buildZapRequest(buyer.sk, { recipient: artist.pk, coordinate: pub.coordinate, msat: PRICE * 1000, relays: [relay.url], content: 'x' })
  assert.equal(((await svc.enqueue(makeReceipt(artistLn, zr, PRICE * 1000, { descOverride: JSON.stringify(other) }))) as any).code, 'bolt11')
  const zrOut = buildZapRequest(buyer.sk, { recipient: attacker.pk, coordinate: pub.coordinate, msat: PRICE * 1000, relays: [relay.url] })
  assert.equal(((await svc.enqueue(makeReceipt(artistLn, zrOut, PRICE * 1000))) as any).code, 'recipient')
})

test('per-share policy: full price paid only to the artist is not enough', async () => {
  const s = new SellerService({ sk: seller.sk, relays: [relay.url], dbPath: ':memory:', artists: [artist.pk], splitPolicy: 'per-share', lnurlPubkeys: { [artist.pk]: getPublicKey(artistLn), [producer.pk]: getPublicKey(producerLn) } })
  s.tracks.set(pub.coordinate, await fetchTrack(pool, [relay.url], pub.coordinate))
  s.db.putKey(pub.coordinate, pub.encSha256, pub.keyHex, artist.sk, seller.pk)
  const buyer = k()
  const zr = buildZapRequest(buyer.sk, { recipient: artist.pk, coordinate: pub.coordinate, msat: PRICE * 1000, relays: [relay.url] })
  assert.equal((await s.handleReceipt(makeReceipt(artistLn, zr, PRICE * 1000))).status, 'pending')
  const zr2 = buildZapRequest(buyer.sk, { recipient: producer.pk, coordinate: pub.coordinate, msat: 100_000, relays: [relay.url] })
  assert.equal((await s.handleReceipt(makeReceipt(producerLn, zr2, 100_000))).status, 'granted')
  await s.stop()
})

test('buyer rejects forged grants and corrupted downloads', async () => {
  const buyer = k()
  const track = await fetchTrack(pool, [relay.url], pub.coordinate)
  // attacker-signed grant
  const fake = buildGrantRumor(attacker.sk, { coordinate: pub.coordinate, buyer: buyer.pk, receiptIds: [], keyHex: '00'.repeat(32), x: pub.encSha256 })
  const { wrap } = giftWrap(fake, attacker.sk, buyer.pk)
  const u = unwrap(wrap, buyer.sk)
  assert.throws(() => validateGrant(u.rumor, u.seal.pubkey, track, buyer.pk), /not the track's seller/)
  // impersonation: rumor claims seller pubkey but the seal is signed by the attacker
  const imp = { ...fake, pubkey: seller.pk }
  const { wrap: w2 } = giftWrap(imp as any, attacker.sk, buyer.pk)
  assert.throws(() => unwrap(w2, buyer.sk), /does not match seal signer/)
  // a real grant for a different file version (x mismatch)
  const wrongX = buildGrantRumor(seller.sk, { coordinate: pub.coordinate, buyer: buyer.pk, receiptIds: [], keyHex: pub.keyHex, x: 'ab'.repeat(32) })
  const u3 = unwrap(giftWrap(wrongX, seller.sk, buyer.pk).wrap, buyer.sk)
  assert.throws(() => validateGrant(u3.rumor, u3.seal.pubkey, track, buyer.pk), /x mismatch/)
  // corrupted blob is refused by the x check
  await assert.rejects(fetchVerified([track.enc!.url], 'ab'.repeat(32)), /sha256 mismatch/)
  // wrong key fails GCM auth
  await assert.rejects(downloadAndDecrypt(track, '11'.repeat(32)))
})
