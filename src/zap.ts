// NIP-57 zap request construction (buyer) and zap receipt verification (seller), per NIP-BM.
import { verifyEvent, type NostrEvent } from 'nostr-tools/pure'
import { decodeInvoice } from './lightning.ts'
import { sha256Hex, signEvent, now, tagValue, tagsNamed } from './util.ts'
import { KIND_ZAP_RECEIPT, KIND_ZAP_REQUEST, type ParsedTrack } from './track.ts'

export function buildZapRequest(buyerSk: Uint8Array, o: {
  recipient: string; coordinate: string; trackEventId?: string; msat: number; relays: string[]; lnurl?: string; content?: string; createdAt?: number; deterministic?: boolean
}): NostrEvent {
  const tags: string[][] = [['relays', ...o.relays], ['amount', String(o.msat)]]
  if (o.lnurl) tags.push(['lnurl', o.lnurl])
  tags.push(['p', o.recipient], ['a', o.coordinate])
  if (o.trackEventId) tags.push(['e', o.trackEventId])
  tags.push(['k', '36787'])
  return signEvent({ kind: KIND_ZAP_REQUEST, created_at: o.createdAt ?? now(), content: o.content ?? '', tags }, buyerSk, { deterministic: o.deterministic })
}

export class ReceiptRejected extends Error { constructor(public code: string, msg: string) { super(msg) } }

export interface VerifiedReceipt { receiptId: string; zapRequestId: string; paymentHash?: string; relays: string[]; buyer: string; recipient: string; msat: bigint; coordinate: string }

/**
 * Seller-side checks (NIP-BM "Key delivery" 1-3; replay check 4 is done by the caller's DB).
 * `lnurlPubkeyOf(recipient)` must return the nostrPubkey advertised by that recipient's LNURL server.
 */
export async function verifyZapReceipt(receipt: NostrEvent, track: ParsedTrack, lnurlPubkeyOf: (pubkey: string) => Promise<string | undefined>): Promise<VerifiedReceipt> {
  const rej = (code: string, msg: string) => { throw new ReceiptRejected(code, msg) }
  if (receipt.kind !== KIND_ZAP_RECEIPT) rej('kind', 'not a zap receipt')
  if (!verifyEvent(receipt)) rej('sig', 'zap receipt signature invalid')

  // 3. description = zap request signed by the buyer, tagging this track
  const desc = tagValue(receipt, 'description')
  if (!desc) rej('description', 'receipt has no description')
  let zr: NostrEvent
  try { zr = JSON.parse(desc!) } catch { return rej('description', 'description is not JSON') }
  if (zr!.kind !== KIND_ZAP_REQUEST) rej('zap-request', 'description is not a kind 9734 zap request')
  if (!verifyEvent(zr!)) rej('zap-request', 'zap request signature invalid')
  const zrA = tagsNamed(zr!, 'a').map((t) => t[1])
  if (zrA.length !== 1 || zrA[0] !== track.coordinate) rej('a-tag', `zap request does not tag ${track.coordinate} (has ${zrA.join(',') || 'none'})`)
  const zrP = tagsNamed(zr!, 'p'); if (zrP.length !== 1) rej('zap-request', 'zap request must have exactly one p tag')
  const recipient = zrP[0][1]
  if (tagValue(receipt, 'p') !== recipient) rej('p-tag', 'receipt p tag does not match zap request')
  const P = tagValue(receipt, 'P'); if (P != null && P !== zr!.pubkey) rej('P-tag', 'receipt P tag does not match zap request author')
  if (!track.zap.some((z) => z.pubkey === recipient && z.weight > 0)) rej('recipient', 'zap recipient is not in the track zap split')

  // 1. receipt is signed by the recipient's own LNURL server
  const expected = await lnurlPubkeyOf(recipient)
  if (!expected) rej('lnurl', `cannot resolve LNURL nostrPubkey for recipient ${recipient.slice(0, 12)}…`)
  if (receipt.pubkey !== expected) rej('signer', `receipt signed by ${receipt.pubkey.slice(0, 12)}…, expected LNURL server ${expected!.slice(0, 12)}…`)

  // 2. amount from bolt11, bound to this zap request by description_hash
  const pr = tagValue(receipt, 'bolt11'); if (!pr) rej('bolt11', 'receipt has no bolt11')
  let inv
  try { inv = decodeInvoice(pr!) } catch (e: any) { return rej('bolt11', `bad bolt11: ${e.message}`) }
  if (inv.descriptionHash !== sha256Hex(desc!)) rej('bolt11', 'bolt11 description_hash does not commit to this zap request')
  const amt = tagValue(zr!, 'amount'); if (amt != null && BigInt(amt) !== inv.msat) rej('amount', 'zap request amount differs from invoice amount')

  return { receiptId: receipt.id, zapRequestId: zr!.id, paymentHash: inv.paymentHash, relays: tagsNamed(zr!, 'relays')[0]?.slice(1) ?? [], buyer: zr!.pubkey, recipient, msat: inv.msat, coordinate: track.coordinate }
}
