// Buyer client: fetch track, preview, pay via NIP-57 zaps (split-aware), receive & verify grant, decrypt.
import { SimplePool } from 'nostr-tools/pool'
import { getPublicKey, type NostrEvent } from 'nostr-tools/pure'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { parseTrack, splitPrice, KIND_TRACK, KIND_GIFT_WRAP, type ParsedTrack } from '../track.ts'
import { buildZapRequest } from '../zap.ts'
import { unwrap, validateGrant, type Rumor } from '../grant.ts'
import { fetchPayParams, lud16FromProfile, requestZapInvoice, decodeInvoice, type Wallet } from '../lightning.ts'
import { fetchVerified } from '../blossom.ts'
import { aesGcmDecrypt, hexToBytes, sha256Hex, log } from '../util.ts'

export const uniq = (xs: (string | undefined)[]) => [...new Set(xs.filter((x): x is string => !!x))]

export async function fetchTrack(pool: SimplePool, relays: string[], coordinate: string): Promise<ParsedTrack> {
  const [k, pk, ...rest] = coordinate.split(':')
  if (Number(k) !== KIND_TRACK) throw new Error('coordinate must be 36787:<pubkey>:<d>')
  const evs = await pool.querySync(relays, { kinds: [KIND_TRACK], authors: [pk], '#d': [rest.join(':')] })
  if (!evs.length) throw new Error(`track ${coordinate} not found on ${relays.join(',')}`)
  evs.sort((a, b) => b.created_at - a.created_at)
  return parseTrack(evs[0])
}

export async function fetchPreview(track: ParsedTrack): Promise<Uint8Array> {
  if (!track.previewUrl) throw new Error('track has no preview url')
  return (await fetchVerified([track.previewUrl])).data
}

export interface PaidZap { recipient: string; msat: number; pr: string; zapRequest: NostrEvent; preimage: string }

/**
 * Pay `amountSats` (default: price) split across the track's zap tags by weight.
 * `onlyRecipients` lets tests pay just part of a split.
 */
export async function payForTrack(pool: SimplePool, buyerSk: Uint8Array, track: ParsedTrack, o: { relays: string[]; wallet: Wallet; amountSats?: number; onlyRecipients?: string[] }): Promise<PaidZap[]> {
  if (track.priceSats == null) throw new Error('track is not for sale')
  const amount = o.amountSats ?? track.priceSats
  // receipts must reach the seller: include the seller relay and split relay hints
  const receiptRelays = uniq([...o.relays, track.sellerRelay, ...track.zap.map((z) => z.relay)])
  const out: PaidZap[] = []
  for (const share of splitPrice(amount, track.zap)) {
    if (o.onlyRecipients && !o.onlyRecipients.includes(share.pubkey)) continue
    const prof = await pool.get(uniq([...o.relays, share.relay]), { kinds: [0], authors: [share.pubkey] })
    const lud16 = lud16FromProfile(prof)
    if (!lud16) throw new Error(`zap recipient ${share.pubkey.slice(0, 12)}… has no lud16`)
    const pp = await fetchPayParams(lud16)
    if (!pp.allowsNostr || !pp.nostrPubkey) throw new Error(`${lud16} does not support zaps`)
    const msat = share.sats * 1000
    const zr = buildZapRequest(buyerSk, { recipient: share.pubkey, coordinate: track.coordinate, trackEventId: track.event.id, msat, relays: receiptRelays, lnurl: pp.lnurl })
    const pr = await requestZapInvoice(pp, msat, zr)
    const inv = decodeInvoice(pr)
    if (inv.msat !== BigInt(msat)) throw new Error('invoice amount differs from requested amount')
    if (inv.descriptionHash !== sha256Hex(JSON.stringify(zr))) throw new Error('invoice does not commit to our zap request')
    const { preimage } = await o.wallet.payInvoice(pr)
    if (inv.paymentHash && sha256Hex(hexToBytes(preimage)) !== inv.paymentHash) throw new Error('preimage does not match payment hash')
    log('buyer', `zapped ${share.sats} sats to ${share.pubkey.slice(0, 8)}… (${lud16})`)
    out.push({ recipient: share.pubkey, msat, pr, zapRequest: zr, preimage })
  }
  return out
}

/** Watch the buyer's inbox for a valid grant for this track. Gift wraps are back-dated up to 2 days. */
export function waitForGrant(pool: SimplePool, buyerSk: Uint8Array, track: ParsedTrack, relays: string[], timeoutMs = 15000): { promise: Promise<{ keyHex: string; rumor: Rumor; sealSigner: string }>; rejected: string[] } {
  const buyer = getPublicKey(buyerSk)
  const rejected: string[] = []
  const promise = new Promise<{ keyHex: string; rumor: Rumor; sealSigner: string }>((resolve, reject) => {
    const seen = new Set<string>()
    const timer = setTimeout(() => { sub.close(); reject(new Error(`no valid grant within ${timeoutMs} ms` + (rejected.length ? ` (rejected: ${rejected.join('; ')})` : ''))) }, timeoutMs)
    const sub = pool.subscribeMany(relays, { kinds: [KIND_GIFT_WRAP], '#p': [buyer], since: Math.floor(Date.now() / 1000) - 3 * 86400 }, {
      onevent: (w) => {
        if (seen.has(w.id)) return; seen.add(w.id)
        try {
          const { seal, rumor } = unwrap(w, buyerSk)
          if (rumor.kind !== 3090) return
          if (rumor.tags.find((t) => t[0] === 'a')?.[1] !== track.coordinate) return
          const keyHex = validateGrant(rumor, seal.pubkey, track, buyer)
          clearTimeout(timer); sub.close()
          resolve({ keyHex, rumor, sealSigner: seal.pubkey })
        } catch (e: any) { rejected.push(e.message); log('buyer', `ignored gift wrap ${w.id.slice(0, 12)}…: ${e.message}`) }
      },
    })
  })
  return { promise, rejected }
}

export async function downloadAndDecrypt(track: ParsedTrack, keyHex: string): Promise<Uint8Array> {
  if (!track.enc) throw new Error('track has no encrypted file')
  const { data, url } = await fetchVerified([track.enc.url, ...track.enc.fallbacks], track.enc.x) // checks x
  log('buyer', `downloaded ${data.length} B from ${url}, sha256 ok`)
  return aesGcmDecrypt(hexToBytes(keyHex), data)
}

/** Local key store so purchased tracks keep playing offline. */
export class KeyStore {
  constructor(public path: string) {}
  private load(): Record<string, { x: string; key: string; grant: string }> { return existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) : {} }
  get(coord: string, x: string) { const r = this.load()[coord]; return r && r.x === x ? r.key : undefined }
  put(coord: string, x: string, key: string, grant: string) {
    const all = this.load(); all[coord] = { x, key, grant }
    mkdirSync(dirname(this.path), { recursive: true }); writeFileSync(this.path, JSON.stringify(all, null, 2), { mode: 0o600 })
  }
}

export interface BuyOptions { buyerSk: Uint8Array; coordinate: string; relays: string[]; wallet: Wallet; keyStorePath?: string; timeoutMs?: number; amountSats?: number }

export async function buyTrack(o: BuyOptions): Promise<{ track: ParsedTrack; audio: Uint8Array; preview: Uint8Array; keyHex: string; zaps: PaidZap[]; grant: Rumor }> {
  const pool = new SimplePool()
  try {
    const track = await fetchTrack(pool, o.relays, o.coordinate)
    log('buyer', `track "${track.title}" by ${track.artist}: ${track.priceSats} sats, seller ${track.sellerPubkey.slice(0, 12)}…`)
    const preview = await fetchPreview(track)
    log('buyer', `preview ${preview.length} B from ${track.previewUrl}`)
    const store = o.keyStorePath ? new KeyStore(o.keyStorePath) : undefined
    const cached = store?.get(track.coordinate, track.enc!.x)
    if (cached) { log('buyer', 'key already in local store; not paying again'); return { track, preview, keyHex: cached, audio: await downloadAndDecrypt(track, cached), zaps: [], grant: null as any } }
    // inbox: our relays + seller relay (a real client would publish/read kind:10050)
    const inbox = uniq([...o.relays, track.sellerRelay])
    const w = waitForGrant(pool, o.buyerSk, track, inbox, o.timeoutMs)
    const zaps = await payForTrack(pool, o.buyerSk, track, { relays: o.relays, wallet: o.wallet, amountSats: o.amountSats })
    const g = await w.promise
    log('buyer', `grant ${g.rumor.id.slice(0, 12)}… from seller ${g.sealSigner.slice(0, 12)}… verified`)
    store?.put(track.coordinate, track.enc!.x, g.keyHex, g.rumor.id)
    const audio = await downloadAndDecrypt(track, g.keyHex)
    return { track, audio, preview, keyHex: g.keyHex, zaps, grant: g.rumor }
  } finally { pool.destroy() }
}
