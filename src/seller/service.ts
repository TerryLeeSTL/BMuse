// ₿Muse seller service: watches zap receipts, verifies them, applies the zap-split rule,
// and delivers kind:3090 Access Grants via NIP-59 gift wrap.
import { SimplePool } from 'nostr-tools/pool'
import { getPublicKey, type NostrEvent } from 'nostr-tools/pure'
import type { SubCloser } from 'nostr-tools/abstract-pool'
import { SellerDB } from './db.ts'
import { parseTrack, splitPrice, KIND_TRACK, KIND_ZAP_RECEIPT, type ParsedTrack } from '../track.ts'
import { verifyZapReceipt, ReceiptRejected, type VerifiedReceipt } from '../zap.ts'
import { buildGrantRumor, giftWrap } from '../grant.ts'
import { fetchPayParams, lud16FromProfile } from '../lightning.ts'
import { log, tagValue } from '../util.ts'

/**
 * Zap-split rule (see README "Zap splits"):
 *  - 'sum'       (default) grant when the verified, unspent receipts from one buyer for one track,
 *                across ALL recipients in the track's zap split, add up to >= price.
 *  - 'per-share' stricter: each recipient's own weighted share (splitPrice) must be covered.
 * In both, each receipt is verified against ITS OWN recipient's LNURL nostrPubkey.
 */
export type SplitPolicy = 'sum' | 'per-share'

export interface SellerOptions {
  sk: Uint8Array
  relays: string[]
  dbPath: string
  artists: string[]                       // artist pubkeys this service sells for
  splitPolicy?: SplitPolicy
  lnurlPubkeys?: Record<string, string>   // optional pinned recipient -> LNURL nostrPubkey
}

export type Outcome =
  | { status: 'granted'; grantId: string; wrapId: string; buyer: string; coordinate: string; receipts: string[]; relays: string[] }
  | { status: 'pending'; buyer: string; coordinate: string; paidMsat: number; needMsat: number }
  | { status: 'replay'; reason: string }
  | { status: 'rejected'; code: string; reason: string }

export class SellerService {
  pool = new SimplePool()
  db: SellerDB
  pubkey: string
  tracks = new Map<string, ParsedTrack>()
  outcomes: Outcome[] = []
  private lnurlCache = new Map<string, Promise<string | undefined>>()
  private queue: Promise<unknown> = Promise.resolve()
  private subs: SubCloser[] = []
  private listeners: ((o: Outcome) => void)[] = []

  constructor(public o: SellerOptions) {
    this.db = new SellerDB(o.dbPath)
    this.pubkey = getPublicKey(o.sk)
  }

  onOutcome(fn: (o: Outcome) => void) { this.listeners.push(fn) }

  async start() {
    const tracks = await this.pool.querySync(this.o.relays, { kinds: [KIND_TRACK], authors: this.o.artists })
    for (const t of tracks) this.addTrack(t)
    this.subs.push(this.pool.subscribeMany(this.o.relays, { kinds: [KIND_TRACK], authors: this.o.artists, since: Math.floor(Date.now() / 1000) }, { onevent: (e) => this.addTrack(e) }))
    // Receipts p-tag the zap recipient. Subscribing by #p of every split recipient (not #a) means
    // forged/mis-tagged receipts are still seen and explicitly rejected (and logged).
    // No `since`: on restart the full history is re-read and the replay table makes that idempotent.
    this.started = true
    this.watchRecipients()
    log('seller', `started as ${this.pubkey.slice(0, 12)}… tracks=${this.tracks.size} policy=${this.o.splitPolicy ?? 'sum'} relays=${this.o.relays.join(',')}`)
  }

  private started = false
  private watched = new Set<string>()
  /** (Re)subscribe to receipts for any split recipient not yet watched. */
  private watchRecipients() {
    if (!this.started) return
    const want = new Set<string>(this.o.artists)
    for (const t of this.tracks.values()) for (const z of t.zap) want.add(z.pubkey)
    const fresh = [...want].filter((p) => !this.watched.has(p))
    if (!fresh.length) return
    fresh.forEach((p) => this.watched.add(p))
    this.subs.push(this.pool.subscribeMany(this.o.relays, { kinds: [KIND_ZAP_RECEIPT], '#p': fresh }, { onevent: (e) => { this.enqueue(e) } }))
  }

  private addTrack(e: NostrEvent) {
    try {
      const t = parseTrack(e)
      const cur = this.tracks.get(t.coordinate)
      if (cur && cur.event.created_at >= e.created_at) return
      if (t.sellerPubkey !== this.pubkey && t.sellerPubkey !== e.pubkey) return log('seller', `ignoring ${t.coordinate}: seller tag is someone else`)
      this.tracks.set(t.coordinate, t)
      this.watchRecipients()
      log('seller', `tracking ${t.coordinate} price=${t.priceSats} sats split=${t.zap.map((z) => z.pubkey.slice(0, 8) + ':' + z.weight).join(',')}`)
    } catch (err: any) { log('seller', `bad track ${e.id.slice(0, 12)}: ${err.message}`) }
  }

  enqueue(e: NostrEvent): Promise<Outcome> {
    const p = this.queue.then(() => this.handleReceipt(e))
    this.queue = p.catch(() => {})
    return p
  }

  private async lnurlPubkeyOf(pk: string): Promise<string | undefined> {
    if (this.o.lnurlPubkeys?.[pk]) return this.o.lnurlPubkeys[pk]
    if (!this.lnurlCache.has(pk)) {
      this.lnurlCache.set(pk, (async () => {
        const prof = await this.pool.get(this.o.relays, { kinds: [0], authors: [pk] })
        const lud16 = lud16FromProfile(prof); if (!lud16) return undefined
        const p = await fetchPayParams(lud16)
        return p.allowsNostr ? p.nostrPubkey : undefined
      })().catch((e) => { this.lnurlCache.delete(pk); log('seller', `lnurl resolve failed: ${e.message}`); return undefined }))
    }
    return this.lnurlCache.get(pk)!
  }

  private emit(o: Outcome): Outcome { this.outcomes.push(o); for (const l of this.listeners) l(o); return o }

  async handleReceipt(e: NostrEvent): Promise<Outcome> {
    // 4. replay: this receipt id was already processed (accepted or rejected)
    if (this.db.hasReceipt(e.id)) {
      log('seller', `REPLAY receipt ${e.id.slice(0, 12)}… ignored`)
      return this.emit({ status: 'replay', reason: 'receipt id already processed' })
    }
    const coordHint = tagValue(e, 'a')
    const track = coordHint ? this.tracks.get(coordHint) ?? (await this.lookupTrack(coordHint)) : undefined
    const reject = (code: string, reason: string, v?: Partial<VerifiedReceipt>) => {
      this.db.insertReceipt({ id: e.id, status: 'rejected', reason: `${code}: ${reason}`, coordinate: coordHint, buyer: v?.buyer, recipient: v?.recipient })
      log('seller', `REJECT receipt ${e.id.slice(0, 12)}… ${code}: ${reason}`)
      return this.emit({ status: 'rejected', code, reason })
    }
    if (!track) return reject('unknown-track', `no track for a=${coordHint ?? '(none)'} sold by this service`)
    if (track.priceSats == null || !track.enc) return reject('not-paid', 'track has no price/encrypted file')

    let v: VerifiedReceipt
    try { v = await verifyZapReceipt(e, track, (pk) => this.lnurlPubkeyOf(pk)) }
    catch (err) {
      if (err instanceof ReceiptRejected) return reject(err.code, err.message)
      throw err
    }
    const dup = this.db.alreadyCredited(v.paymentHash, v.zapRequestId)
    if (dup) return reject('replay-payment', `payment/zap request already credited by receipt ${dup.slice(0, 12)}…`, v)
    if (!this.db.insertReceipt({ id: v.receiptId, coordinate: v.coordinate, buyer: v.buyer, recipient: v.recipient, zapRequestId: v.zapRequestId, paymentHash: v.paymentHash, msat: v.msat, status: 'pending' }))
      return this.emit({ status: 'replay', reason: 'receipt id already processed (race)' })
    log('seller', `receipt ${e.id.slice(0, 12)}… ok: ${v.msat / 1000n} sats from ${v.buyer.slice(0, 8)}… to ${v.recipient.slice(0, 8)}…`)

    // Zap-split rule
    const open = this.db.pending(v.buyer, track.coordinate).filter((r) => track.zap.some((z) => z.pubkey === r.recipient && z.weight > 0))
    const needMsat = track.priceSats * 1000
    const paidMsat = open.reduce((s, r) => s + r.msat, 0)
    let satisfied: boolean
    if ((this.o.splitPolicy ?? 'sum') === 'sum') satisfied = paidMsat >= needMsat
    else satisfied = splitPrice(track.priceSats, track.zap).every((sh) =>
      open.filter((r) => r.recipient === sh.pubkey).reduce((s, r) => s + r.msat, 0) >= sh.sats * 1000)
    if (!satisfied) {
      log('seller', `pending: ${paidMsat / 1000}/${track.priceSats} sats for ${track.coordinate} from ${v.buyer.slice(0, 8)}…`)
      return this.emit({ status: 'pending', buyer: v.buyer, coordinate: track.coordinate, paidMsat, needMsat })
    }

    const keyHex = this.db.getKey(track.coordinate, track.enc.x, this.o.sk)
    if (!keyHex) return this.emit({ status: 'rejected', code: 'no-key', reason: `no key stored for ${track.coordinate} x=${track.enc.x.slice(0, 12)}…` })
    const ids = open.map((r) => r.id)
    const rumor = buildGrantRumor(this.o.sk, { coordinate: track.coordinate, buyer: v.buyer, receiptIds: ids, keyHex, x: track.enc.x })
    const { wrap } = giftWrap(rumor, this.o.sk, v.buyer)
    const relays = await this.deliveryRelays(v.buyer, v.relays)
    const results = await Promise.allSettled(this.pool.publish(relays, wrap))
    if (!results.some((r) => r.status === 'fulfilled')) {
      log('seller', `grant publish failed on all relays; receipts stay pending for retry`)
      return this.emit({ status: 'pending', buyer: v.buyer, coordinate: track.coordinate, paidMsat, needMsat })
    }
    this.db.consume(ids, rumor.id, wrap.id, track.coordinate, v.buyer, relays)
    log('seller', `GRANT ${rumor.id.slice(0, 12)}… (wrap ${wrap.id.slice(0, 12)}…) -> ${v.buyer.slice(0, 8)}… via ${relays.join(',')}`)
    return this.emit({ status: 'granted', grantId: rumor.id, wrapId: wrap.id, buyer: v.buyer, coordinate: track.coordinate, receipts: ids, relays })
  }

  private async lookupTrack(coord: string): Promise<ParsedTrack | undefined> {
    const [k, pk, ...d] = coord.split(':')
    if (Number(k) !== KIND_TRACK || !this.o.artists.includes(pk)) return undefined
    const e = await this.pool.get(this.o.relays, { kinds: [KIND_TRACK], authors: [pk], '#d': [d.join(':')] })
    if (e) this.addTrack(e)
    return this.tracks.get(coord)
  }

  /** NIP-17 inbox relays (kind 10050) -> zap request relays -> our own relays. */
  private async deliveryRelays(buyer: string, zapRelays: string[]): Promise<string[]> {
    const inbox = await this.pool.get(this.o.relays, { kinds: [10050], authors: [buyer] })
    const r = inbox?.tags.filter((t) => t[0] === 'relay').map((t) => t[1]) ?? []
    if (r.length) return r
    if (zapRelays.length) return zapRelays
    return this.o.relays
  }

  async stop() {
    await this.queue.catch(() => {})
    for (const s of this.subs) s.close()
    this.pool.destroy()
    this.db.close()
  }
}
