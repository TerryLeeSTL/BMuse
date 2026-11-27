// Shared helpers: hashing, AES-256-GCM file encryption, deterministic signing.
import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto'
import { schnorr } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { getEventHash, getPublicKey, type EventTemplate, type NostrEvent } from 'nostr-tools/pure'

export { bytesToHex, hexToBytes }

export const sha256Hex = (data: Uint8Array | string): string =>
  createHash('sha256').update(data).digest('hex')

/** AES-256-GCM. File layout (spec): 12-byte nonce || ciphertext || 16-byte tag. */
export function aesGcmEncrypt(key: Uint8Array, plaintext: Uint8Array, nonce?: Uint8Array): Uint8Array {
  if (key.length !== 32) throw new Error('key must be 32 bytes')
  const iv = nonce ?? randomBytes(12)
  if (iv.length !== 12) throw new Error('nonce must be 12 bytes')
  const c = createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([c.update(plaintext), c.final()])
  return new Uint8Array(Buffer.concat([iv, ct, c.getAuthTag()]))
}

export function aesGcmDecrypt(key: Uint8Array, blob: Uint8Array): Uint8Array {
  if (key.length !== 32) throw new Error('key must be 32 bytes')
  if (blob.length < 28) throw new Error('ciphertext too short')
  const iv = blob.subarray(0, 12)
  const tag = blob.subarray(blob.length - 16)
  const ct = blob.subarray(12, blob.length - 16)
  const d = createDecipheriv('aes-256-gcm', key, iv)
  d.setAuthTag(tag)
  return new Uint8Array(Buffer.concat([d.update(ct), d.final()]))
}

/**
 * Sign a Nostr event. By default uses random BIP-340 aux data (like nostr-tools);
 * `deterministic: true` uses all-zero aux data so test vectors are reproducible.
 */
export function signEvent(t: EventTemplate, sk: Uint8Array, opts: { deterministic?: boolean } = {}): NostrEvent {
  const unsigned = { ...t, pubkey: getPublicKey(sk) }
  const id = getEventHash(unsigned)
  const aux = opts.deterministic ? new Uint8Array(32) : randomBytes(32)
  const sig = bytesToHex(schnorr.sign(hexToBytes(id), sk, aux))
  return { ...unsigned, id, sig } as NostrEvent
}

export const now = () => Math.floor(Date.now() / 1000)
export const tag = (ev: { tags: string[][] }, name: string) => ev.tags.find((t) => t[0] === name)
export const tagValue = (ev: { tags: string[][] }, name: string) => tag(ev, name)?.[1]
export const tagsNamed = (ev: { tags: string[][] }, name: string) => ev.tags.filter((t) => t[0] === name)

export function log(component: string, ...args: unknown[]) {
  if (process.env.BMUSE_QUIET) return
  console.error(`[${component}]`, ...args)
}

export function skFromHex(h: string): Uint8Array {
  const b = hexToBytes(h.trim())
  if (b.length !== 32) throw new Error('secret key must be 32-byte hex')
  return b
}
