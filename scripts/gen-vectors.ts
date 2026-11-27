// Deterministic NIP-BM test vectors. Re-running produces byte-identical output.
// Keys are derived as sha256("bmuse-test-vector:<role>") — NEVER use them for anything real.
import { writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import bolt11 from 'bolt11'
import { getPublicKey } from 'nostr-tools/pure'
import { sha256Hex, hexToBytes, bytesToHex, signEvent, aesGcmEncrypt } from '../src/util.ts'
import { buildTrackTags, KIND_TRACK } from '../src/track.ts'
import { buildZapRequest } from '../src/zap.ts'
import { buildGrantRumor, giftWrap } from '../src/grant.ts'
import { REGTEST, encodeLnurl } from '../src/lightning.ts'

export function generateVectors() {
  const key = (role: string) => hexToBytes(sha256Hex(`bmuse-test-vector:${role}`))
  const roles = ['artist', 'producer', 'seller', 'buyer', 'artist-lnurl', 'producer-lnurl', 'attacker', 'ephemeral', 'ln-node'] as const
  const sk = Object.fromEntries(roles.map((r) => [r, key(r)])) as Record<(typeof roles)[number], Uint8Array>
  const pk = Object.fromEntries(roles.map((r) => [r, getPublicKey(sk[r])])) as Record<(typeof roles)[number], string>
  const T0 = 1739318400, RELAY = 'wss://relay.example.com', BLOSSOM = 'https://blossom.example.com'

  // Fake "audio": 1024 deterministic bytes. Key + nonce fixed for the vector only.
  const plaintext = new Uint8Array(1024).map((_, i) => (i * 31 + 7) & 0xff)
  const aesKey = hexToBytes(sha256Hex('bmuse-test-vector:aes-key'))
  const aesNonce = hexToBytes(sha256Hex('bmuse-test-vector:aes-nonce')).subarray(0, 12)
  const encrypted = aesGcmEncrypt(aesKey, plaintext, aesNonce)
  const x = sha256Hex(encrypted)

  const track = signEvent({
    kind: KIND_TRACK, created_at: T0,
    content: 'My new single is out. Preview free, 21000 sats for the full track.',
    tags: buildTrackTags({
      d: 'summer-nights', title: 'Summer Nights', artist: 'The Waves', previewUrl: `${BLOSSOM}/${'1f'.repeat(32)}.mp3`,
      duration: 214, released: '2025-02-12', license: 'All Rights Reserved', priceSats: 21000,
      encUrl: `${BLOSSOM}/${x}.bin`, encMime: 'audio/flac', encSha256: x,
      seller: { pubkey: pk.seller, relay: RELAY },
      zap: [{ pubkey: pk.artist, relay: RELAY, weight: 9 }, { pubkey: pk.producer, relay: RELAY, weight: 1 }],
    }),
  }, sk.artist, { deterministic: true })
  const coordinate = `${KIND_TRACK}:${pk.artist}:summer-nights`

  const shares = [{ who: 'artist', pubkey: pk.artist, sats: 18900, ln: sk['artist-lnurl'] }, { who: 'producer', pubkey: pk.producer, sats: 2100, ln: sk['producer-lnurl'] }]
  const zaps = shares.map((s, i) => {
    const lnurl = encodeLnurl(`https://pay.example.com/.well-known/lnurlp/${s.who}`)
    const zapRequest = buildZapRequest(sk.buyer, { recipient: s.pubkey, coordinate, trackEventId: track.id, msat: s.sats * 1000, relays: [RELAY], lnurl, createdAt: T0 + 100 + i, deterministic: true })
    const desc = JSON.stringify(zapRequest)
    const preimage = sha256Hex(`bmuse-test-vector:preimage:${s.who}`)
    const pr = bolt11.sign(bolt11.encode({
      network: REGTEST, millisatoshis: String(s.sats * 1000), timestamp: T0 + 101 + i,
      tags: [{ tagName: 'payment_hash', data: sha256Hex(hexToBytes(preimage)) }, { tagName: 'purpose_commit_hash', data: sha256Hex(desc) }, { tagName: 'expire_time', data: 3600 }],
    } as any), bytesToHex(sk['ln-node'])).paymentRequest!
    const receipt = signEvent({
      kind: 9735, created_at: T0 + 110 + i, content: '',
      tags: [['p', s.pubkey], ['e', track.id], ['a', coordinate], ['k', '36787'], ['P', pk.buyer], ['bolt11', pr], ['description', desc], ['preimage', preimage]],
    }, s.ln, { deterministic: true })
    return { recipient: s.who, sats: s.sats, lnurlServerPubkey: getPublicKey(s.ln), zapRequest, bolt11: pr, receipt }
  })

  const rumor = buildGrantRumor(sk.seller, { coordinate, buyer: pk.buyer, receiptIds: zaps.map((z) => z.receipt.id), keyHex: bytesToHex(aesKey), x, createdAt: T0 + 120 })
  const { seal, wrap } = giftWrap(rumor, sk.seller, pk.buyer, {
    ephemeralSk: sk.ephemeral, sealNonce: hexToBytes(sha256Hex('bmuse-test-vector:seal-nonce')), wrapNonce: hexToBytes(sha256Hex('bmuse-test-vector:wrap-nonce')),
    sealCreatedAt: T0 + 120 - 3600, wrapCreatedAt: T0 + 120 - 7200, deterministic: true,
  })

  // Negative cases: each MUST be rejected by a seller.
  const under = buildZapRequest(sk.buyer, { recipient: pk.artist, coordinate, msat: 1000_000, relays: [RELAY], createdAt: T0 + 200, deterministic: true })
  const wrongA = buildZapRequest(sk.buyer, { recipient: pk.artist, coordinate: `${KIND_TRACK}:${pk.artist}:other-track`, msat: 21000_000, relays: [RELAY], createdAt: T0 + 201, deterministic: true })
  const mkReceipt = (signer: Uint8Array, zr: any, msat: number, tag: string) => {
    const desc = JSON.stringify(zr), pre = sha256Hex(`bmuse-test-vector:preimage:${tag}`)
    const pr = bolt11.sign(bolt11.encode({ network: REGTEST, millisatoshis: String(msat), timestamp: T0 + 300, tags: [{ tagName: 'payment_hash', data: sha256Hex(hexToBytes(pre)) }, { tagName: 'purpose_commit_hash', data: sha256Hex(desc) }] } as any), bytesToHex(sk['ln-node'])).paymentRequest!
    const p = zr.tags.find((t: string[]) => t[0] === 'p'), a = zr.tags.find((t: string[]) => t[0] === 'a')
    return signEvent({ kind: 9735, created_at: T0 + 301, content: '', tags: [p, a, ['P', zr.pubkey], ['bolt11', pr], ['description', desc], ['preimage', pre]] }, signer, { deterministic: true })
  }
  const negative = [
    { name: 'underpayment', expect: 'pending (1000 of 21000 sats) — no grant', receipt: mkReceipt(sk['artist-lnurl'], under, 1000_000, 'under') },
    { name: 'wrong-a-tag', expect: 'rejected: unknown-track / a-tag', receipt: mkReceipt(sk['artist-lnurl'], wrongA, 21000_000, 'wronga') },
    { name: 'wrong-signer', expect: 'rejected: signer (not the artist LNURL nostrPubkey)', receipt: mkReceipt(sk.attacker, buildZapRequest(sk.buyer, { recipient: pk.artist, coordinate, msat: 21000_000, relays: [RELAY], createdAt: T0 + 202, deterministic: true }), 21000_000, 'wrongsigner') },
    { name: 'replay', expect: 'replay: receipt id already processed', receipt: zaps[0].receipt },
  ]

  return {
    'README.md': `# NIP-BM test vectors\n\nGenerated by \`npm run vectors\` (scripts/gen-vectors.ts). Deterministic: BIP-340 signatures use all-zero aux randomness,\nNIP-44 and AES nonces and gift-wrap timestamps are fixed. Real implementations MUST use random values.\n\nAll keys are \`sha256("bmuse-test-vector:<role>")\` and are public. Do not use them for anything real.\n\nFiles:\n- keys.json — roles, secret keys, pubkeys\n- encryption.json — AES-256-GCM key, nonce, plaintext, ciphertext (nonce||ct||tag) and x\n- track.json — kind 36787 paid track (price 21000 SAT, split 9:1)\n- zaps.json — per recipient: kind 9734 zap request, bolt11 (regtest), kind 9735 receipt\n- grant.json — kind 3090 rumor, kind 13 seal, kind 1059 gift wrap (decrypt with buyer key)\n- negative.json — receipts a seller MUST NOT grant on\n\nExpected seller outcome for zaps.json under the sum rule: receipt #1 → pending (18900/21000), receipt #2 → grant.\n`,
    'keys.json': Object.fromEntries(roles.map((r) => [r, { sk: bytesToHex(sk[r]), pk: pk[r] }])),
    'encryption.json': { algorithm: 'aes-256-gcm', layout: '12-byte nonce || ciphertext || 16-byte tag', key: bytesToHex(aesKey), nonce: bytesToHex(aesNonce), plaintext_hex: bytesToHex(plaintext), encrypted_hex: bytesToHex(encrypted), x: x },
    'track.json': { coordinate, event: track },
    'zaps.json': zaps,
    'grant.json': { rumor, seal, wrap, recipient: pk.buyer, sender: pk.seller },
    'negative.json': negative,
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'test-vectors')
  mkdirSync(out, { recursive: true })
  for (const [f, v] of Object.entries(generateVectors())) writeFileSync(join(out, f), typeof v === 'string' ? v : JSON.stringify(v, null, 2) + '\n')
  console.log(`wrote test vectors to ${out}`)
}
