import bolt11 from 'bolt11'
import { randomBytes } from 'node:crypto'
import type { NostrEvent } from 'nostr-tools/pure'
import { REGTEST } from '../src/lightning.ts'
import { signEvent, sha256Hex, bytesToHex, now } from '../src/util.ts'
import type { SellerService, Outcome } from '../src/seller/service.ts'

/** Build a bolt11 + kind:9735 receipt for `zapRequest`, signed by `signerSk` (any key: lets us forge). */
export function makeReceipt(signerSk: Uint8Array, zapRequest: NostrEvent, msat: number, o: { aOverride?: string; descOverride?: string; createdAt?: number; preimage?: Uint8Array } = {}): NostrEvent {
  const desc = JSON.stringify(zapRequest)
  const preimage = o.preimage ?? randomBytes(32)
  const pr = bolt11.sign(bolt11.encode({
    network: REGTEST, millisatoshis: String(msat), timestamp: now(),
    tags: [{ tagName: 'payment_hash', data: sha256Hex(preimage) }, { tagName: 'purpose_commit_hash', data: sha256Hex(desc) }],
  } as any), bytesToHex(randomBytes(32))).paymentRequest!
  const p = zapRequest.tags.find((t) => t[0] === 'p')!
  const a = o.aOverride ?? zapRequest.tags.find((t) => t[0] === 'a')?.[1]
  const tags = [p, ...(a ? [['a', a]] : []), ['P', zapRequest.pubkey], ['bolt11', pr], ['description', o.descOverride ?? desc], ['preimage', bytesToHex(preimage)]]
  return signEvent({ kind: 9735, created_at: o.createdAt ?? now(), content: '', tags }, signerSk)
}

export function nextOutcome(s: SellerService, pred: (o: Outcome) => boolean, ms = 5000): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timed out waiting for seller outcome')), ms)
    s.onOutcome((o) => { if (pred(o)) { clearTimeout(t); resolve(o) } })
  })
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
