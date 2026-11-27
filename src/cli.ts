#!/usr/bin/env -S npx tsx
// bmuse CLI: keygen | devnet | profile | publish | seller | buy
import { Command } from 'commander'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import * as nip19 from 'nostr-tools/nip19'
import { SimplePool } from 'nostr-tools/pool'
import { bytesToHex, hexToBytes, signEvent, now } from './util.ts'
import { startRelay } from './dev/relay.ts'
import { startBlossom } from './dev/blossom-server.ts'
import { startLnurlMock } from './dev/lnurl-mock.ts'
import { publishTrack } from './publisher/publish.ts'
import { SellerService, type SplitPolicy } from './seller/service.ts'
import { buyTrack } from './buyer/buy.ts'
import { MockWallet } from './lightning.ts'

const collect = (v: string, prev: string[] = []) => [...prev, v]
function sk(v?: string): Uint8Array {
  const s = v ?? process.env.BMUSE_SK
  if (!s) throw new Error('secret key required (--sk or BMUSE_SK)')
  if (s.startsWith('nsec1')) return nip19.decode(s as `nsec1${string}`).data as Uint8Array
  return hexToBytes(s)
}
function pk(v: string): string {
  return v.startsWith('npub1') ? (nip19.decode(v as `npub1${string}`).data as string) : v
}
function coord(v: string): string {
  if (v.startsWith('naddr1')) { const d = nip19.decode(v as `naddr1${string}`).data as any; return `${d.kind}:${d.pubkey}:${d.identifier}` }
  return v
}

const program = new Command().name('bmuse').description('₿Muse (NIP-BM) reference tools — paid music on Nostr')

program.command('keygen').description('generate a Nostr keypair').action(() => {
  const s = generateSecretKey(), p = getPublicKey(s)
  console.log(JSON.stringify({ sk: bytesToHex(s), pk: p, nsec: nip19.nsecEncode(s), npub: nip19.npubEncode(p) }, null, 2))
})

program.command('devnet').description('run local relay + Blossom server + mock LNURL/zap server (no real money)')
  .option('--dir <dir>', 'data dir', '.data/devnet')
  .option('--relay-port <n>', 'relay port', '7777').option('--blossom-port <n>', 'blossom port', '7778').option('--lnurl-port <n>', 'mock LNURL port', '7779')
  .option('--user <name:pubkey>', 'LNURL user (repeatable); each gets its own server nostrPubkey', collect, [])
  .action(async (o) => {
    mkdirSync(o.dir, { recursive: true })
    const relay = await startRelay(Number(o.relayPort), join(o.dir, 'relay.jsonl'))
    const blossom = await startBlossom(join(o.dir, 'blobs'), Number(o.blossomPort))
    const users = (o.user as string[]).map((u) => { const [name, p] = u.split(':'); return { name, pubkey: pk(p), serverSk: generateSecretKey() } })
    const ln = await startLnurlMock(users, Number(o.lnurlPort))
    const info = { relay: relay.url, blossom: blossom.url, lnurl: ln.url, lud16: Object.fromEntries(users.map((u) => [u.name, `${u.name}@${ln.domain}`])), lnurlNostrPubkeys: Object.fromEntries(users.map((u) => [u.name, ln.nostrPubkeyOf(u.name)])) }
    writeFileSync(join(o.dir, 'devnet.json'), JSON.stringify(info, null, 2))
    console.log(JSON.stringify(info, null, 2))
    const stop = async () => { await ln.close(); await blossom.close(); await relay.close(); process.exit(0) }
    process.on('SIGINT', stop); process.on('SIGTERM', stop)
  })

program.command('profile').description('publish kind:0 (with lud16) and optional kind:10050 inbox relays')
  .requiredOption('--relay <url>', 'relay (repeatable)', collect).option('--sk <hex|nsec>')
  .option('--name <name>').option('--lud16 <addr>').option('--inbox <url>', 'NIP-17 inbox relay (repeatable)', collect)
  .action(async (o) => {
    const s = sk(o.sk), pool = new SimplePool()
    await Promise.any(pool.publish(o.relay, signEvent({ kind: 0, created_at: now(), tags: [], content: JSON.stringify({ name: o.name, lud16: o.lud16 }) }, s)))
    if (o.inbox?.length) await Promise.any(pool.publish(o.relay, signEvent({ kind: 10050, created_at: now(), content: '', tags: o.inbox.map((r: string) => ['relay', r]) }, s)))
    console.log(`profile published for ${getPublicKey(s)}`); pool.destroy()
  })

program.command('publish').description('encrypt + upload a track and publish its kind:36787 event')
  .requiredOption('--audio <file>').requiredOption('--d <id>', 'track identifier (d tag)').requiredOption('--title <t>').requiredOption('--artist <name>')
  .requiredOption('--price <sats>').requiredOption('--blossom <url>').requiredOption('--relay <url>', 'relay (repeatable)', collect)
  .requiredOption('--seller-db <path>', 'seller key store (SQLite)').option('--sk <hex|nsec>', 'artist key')
  .option('--seller <pubkey>', 'seller service pubkey (default: artist)').option('--seller-relay <url>')
  .option('--zap <pubkey:weight[:relay]>', 'zap split entry (repeatable)', collect, [])
  .option('--preview-seconds <n>', 'preview length', '30').option('--preview-start <n>', 'preview offset', '0')
  .option('--cover <file>').option('--license <l>').option('--released <yyyy-mm-dd>').option('--isrc <code>')
  .action(async (o) => {
    const zap = (o.zap as string[]).map((z) => { const [p, w, ...r] = z.split(':'); return { pubkey: pk(p), weight: Number(w), relay: r.join(':') || undefined } })
    const r = await publishTrack({
      artistSk: sk(o.sk), audioPath: o.audio, d: o.d, title: o.title, artist: o.artist, priceSats: Number(o.price), blossom: o.blossom, relays: o.relay,
      sellerPubkey: o.seller ? pk(o.seller) : undefined, sellerRelay: o.sellerRelay, sellerDbPath: resolve(o.sellerDb), zap: zap.length ? zap : undefined,
      previewSeconds: Number(o.previewSeconds), previewStart: Number(o.previewStart), coverPath: o.cover, license: o.license, released: o.released, isrc: o.isrc,
    })
    const [, p, d] = r.coordinate.split(':')
    console.log(JSON.stringify({ coordinate: r.coordinate, naddr: nip19.naddrEncode({ kind: 36787, pubkey: p, identifier: d, relays: r.okRelays }), eventId: r.event.id, preview: r.previewUrl, encrypted: r.encUrl, x: r.encSha256 }, null, 2))
  })

program.command('seller').description('run the seller service (verify zaps, deliver gift-wrapped grants)')
  .requiredOption('--relay <url>', 'relay (repeatable)', collect).requiredOption('--db <path>').requiredOption('--artist <pubkey>', 'artist served (repeatable)', collect)
  .option('--sk <hex|nsec>', 'seller key').option('--policy <sum|per-share>', 'zap-split rule', 'sum')
  .action(async (o) => {
    const s = new SellerService({ sk: sk(o.sk), relays: o.relay, dbPath: resolve(o.db), artists: o.artist.map(pk), splitPolicy: o.policy as SplitPolicy })
    await s.start()
    const stop = async () => { console.log('stats', JSON.stringify(s.db.stats())); await s.stop(); process.exit(0) }
    process.on('SIGINT', stop); process.on('SIGTERM', stop)
  })

program.command('buy').description('preview, pay (mock wallet), receive grant, download + decrypt')
  .requiredOption('--track <coordinate|naddr>').requiredOption('--relay <url>', 'relay (repeatable)', collect)
  .requiredOption('--mock-wallet <url>', 'mock LNURL server URL (real wallets: see README / NWC)')
  .option('--sk <hex|nsec>', 'buyer key').option('--out <file>', 'decrypted output', 'track.out').option('--preview-out <file>')
  .option('--keystore <path>', 'local key store', '.data/buyer-keys.json').option('--timeout <ms>', 'grant wait', '20000')
  .action(async (o) => {
    const r = await buyTrack({ buyerSk: sk(o.sk), coordinate: coord(o.track), relays: o.relay, wallet: new MockWallet(o.mockWallet), keyStorePath: o.keystore, timeoutMs: Number(o.timeout) })
    if (o.previewOut) writeFileSync(o.previewOut, r.preview)
    writeFileSync(o.out, r.audio)
    console.log(JSON.stringify({ title: r.track.title, paid: r.zaps.map((z) => ({ to: z.recipient, sats: z.msat / 1000 })), out: o.out, bytes: r.audio.length }, null, 2))
    process.exit(0)
  })

program.parseAsync().catch((e) => { console.error('error:', e.message); process.exit(1) })
