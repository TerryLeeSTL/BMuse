// kind:3090 Access Grant + NIP-59 gift wrap (NIP-44 v2), with verification on unwrap.
import { getEventHash, getPublicKey, verifyEvent, generateSecretKey, type NostrEvent } from 'nostr-tools/pure'
import * as nip44 from 'nostr-tools/nip44'
import { signEvent, now, tagValue, tag } from './util.ts'
import { KIND_GRANT, KIND_SEAL, KIND_GIFT_WRAP, type ParsedTrack } from './track.ts'
import { randomInt } from 'node:crypto'

export interface Rumor { id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string }

export interface GrantInput { coordinate: string; buyer: string; receiptIds: string[]; keyHex: string; x: string; createdAt?: number }

export function buildGrantRumor(sellerSk: Uint8Array, g: GrantInput): Rumor {
  const r = {
    kind: KIND_GRANT,
    pubkey: getPublicKey(sellerSk),
    created_at: g.createdAt ?? now(),
    content: '',
    tags: [
      ['a', g.coordinate],
      ['p', g.buyer],
      ...g.receiptIds.map((id) => ['e', id]),
      ['key', 'aes-256-gcm', g.keyHex],
      ['x', g.x],
    ],
  }
  return { ...r, id: getEventHash(r) }
}

/** Deterministic options exist only for test vectors; production MUST use random values. */
export interface WrapOpts { ephemeralSk?: Uint8Array; sealNonce?: Uint8Array; wrapNonce?: Uint8Array; sealCreatedAt?: number; wrapCreatedAt?: number; deterministic?: boolean }

const TWO_DAYS = 2 * 24 * 3600
const randomPast = () => now() - randomInt(0, TWO_DAYS)

export function giftWrap(rumor: Rumor, senderSk: Uint8Array, recipient: string, o: WrapOpts = {}): { seal: NostrEvent; wrap: NostrEvent } {
  const sealCk = nip44.v2.utils.getConversationKey(senderSk, recipient)
  const seal = signEvent({
    kind: KIND_SEAL, created_at: o.sealCreatedAt ?? randomPast(), tags: [],
    content: nip44.v2.encrypt(JSON.stringify(rumor), sealCk, o.sealNonce),
  }, senderSk, { deterministic: o.deterministic })
  const eph = o.ephemeralSk ?? generateSecretKey()
  const wrapCk = nip44.v2.utils.getConversationKey(eph, recipient)
  const wrap = signEvent({
    kind: KIND_GIFT_WRAP, created_at: o.wrapCreatedAt ?? randomPast(), tags: [['p', recipient]],
    content: nip44.v2.encrypt(JSON.stringify(seal), wrapCk, o.wrapNonce),
  }, eph, { deterministic: o.deterministic })
  return { seal, wrap }
}

/** Unwrap and authenticate: wrap sig, seal sig, and rumor.pubkey === seal.pubkey. */
export function unwrap(wrap: NostrEvent, recipientSk: Uint8Array): { seal: NostrEvent; rumor: Rumor } {
  if (wrap.kind !== KIND_GIFT_WRAP) throw new Error('not a gift wrap')
  if (!verifyEvent(wrap)) throw new Error('bad gift wrap signature')
  const seal = JSON.parse(nip44.v2.decrypt(wrap.content, nip44.v2.utils.getConversationKey(recipientSk, wrap.pubkey))) as NostrEvent
  if (seal.kind !== KIND_SEAL || !verifyEvent(seal)) throw new Error('bad seal')
  const rumor = JSON.parse(nip44.v2.decrypt(seal.content, nip44.v2.utils.getConversationKey(recipientSk, seal.pubkey))) as Rumor
  if (rumor.pubkey !== seal.pubkey) throw new Error('rumor author does not match seal signer (impersonation attempt)')
  const { id, ...rest } = rumor
  if (getEventHash(rest as any) !== id) throw new Error('rumor id mismatch')
  return { seal, rumor }
}

/** Buyer-side checks from the spec's "Key delivery" section. Returns the 32-byte key hex. */
export function validateGrant(rumor: Rumor, sealSigner: string, track: ParsedTrack, buyer: string): string {
  if (rumor.kind !== KIND_GRANT) throw new Error(`not an access grant (kind ${rumor.kind})`)
  if (sealSigner !== track.sellerPubkey && sealSigner !== track.event.pubkey)
    throw new Error(`grant signed by ${sealSigner.slice(0, 12)}…, not the track's seller or artist`)
  if (tagValue(rumor, 'a') !== track.coordinate) throw new Error('grant is for a different track')
  if (tagValue(rumor, 'p') !== buyer) throw new Error('grant is addressed to someone else')
  const k = tag(rumor, 'key')
  if (!k || k[1] !== 'aes-256-gcm' || !/^[0-9a-f]{64}$/.test(k[2] ?? '')) throw new Error('grant has no valid key tag')
  if (!track.enc || tagValue(rumor, 'x') !== track.enc.x) throw new Error('grant key is for a different file (x mismatch)')
  return k[2]
}
