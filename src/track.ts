// Build and parse ₿Muse paid-track events (kind 36787 + NIP-BM tags).
import type { NostrEvent } from 'nostr-tools/pure'
import { tag, tagValue, tagsNamed } from './util.ts'

export const KIND_TRACK = 36787
export const KIND_GRANT = 3090
export const KIND_ZAP_REQUEST = 9734
export const KIND_ZAP_RECEIPT = 9735
export const KIND_SEAL = 13
export const KIND_GIFT_WRAP = 1059

export interface ZapSplit { pubkey: string; relay?: string; weight: number }

export interface TrackMeta {
  d: string
  title: string
  artist: string
  previewUrl: string
  imageUrl?: string
  duration?: number
  released?: string
  license?: string
  isrc?: string
  content?: string
  priceSats: number
  encUrl: string
  encMime: string
  encSha256: string
  fallbacks?: string[]
  seller?: { pubkey: string; relay?: string }
  zap?: ZapSplit[]
}

export function buildTrackTags(m: TrackMeta): string[][] {
  const tags: string[][] = [
    ['d', m.d],
    ['title', m.title],
    ['artist', m.artist],
    ['url', m.previewUrl],
  ]
  if (m.imageUrl) tags.push(['image', m.imageUrl])
  if (m.duration != null) tags.push(['duration', String(Math.round(m.duration))])
  if (m.released) tags.push(['released', m.released])
  tags.push(['t', 'music'])
  if (m.license) tags.push(['license', m.license])
  if (m.isrc) tags.push(['i', `isrc:${m.isrc}`])
  tags.push(['price', String(m.priceSats), 'SAT'])
  const imeta = ['imeta', `url ${m.encUrl}`, `m ${m.encMime}`, `x ${m.encSha256}`, 'encryption aes-256-gcm']
  for (const f of m.fallbacks ?? []) imeta.push(`fallback ${f}`)
  tags.push(imeta)
  if (m.seller) tags.push(['seller', m.seller.pubkey, ...(m.seller.relay ? [m.seller.relay] : [])])
  for (const z of m.zap ?? []) tags.push(['zap', z.pubkey, z.relay ?? '', String(z.weight)])
  tags.push(['alt', `Music track: ${m.title} by ${m.artist} (paid, preview available)`])
  return tags
}

export interface ParsedTrack {
  event: NostrEvent
  coordinate: string
  d: string
  title?: string
  artist?: string
  previewUrl?: string
  priceSats: number | null
  enc: { url: string; mime?: string; x: string; encryption: string; fallbacks: string[] } | null
  sellerPubkey: string
  sellerRelay?: string
  zap: ZapSplit[] // normalized: if no zap tags, [{artist, weight 1}]
}

export function parseImeta(t: string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const part of t.slice(1)) {
    const i = part.indexOf(' ')
    if (i < 0) continue
    const k = part.slice(0, i), v = part.slice(i + 1)
    ;(out[k] ??= []).push(v)
  }
  return out
}

export function parseTrack(ev: NostrEvent): ParsedTrack {
  if (ev.kind !== KIND_TRACK) throw new Error(`not a track event (kind ${ev.kind})`)
  const d = tagValue(ev, 'd')
  if (d == null) throw new Error('track missing d tag')
  const priceTag = tag(ev, 'price')
  let priceSats: number | null = null
  if (priceTag) {
    const cur = (priceTag[2] ?? 'SAT').toUpperCase()
    if (cur !== 'SAT') throw new Error(`unsupported price currency ${cur}`)
    priceSats = Number(priceTag[1])
    if (!Number.isSafeInteger(priceSats) || priceSats <= 0) throw new Error('invalid price')
  }
  let enc: ParsedTrack['enc'] = null
  for (const t of tagsNamed(ev, 'imeta')) {
    const m = parseImeta(t)
    if (m.encryption?.[0]) {
      if (m.encryption[0] !== 'aes-256-gcm') throw new Error(`unsupported encryption ${m.encryption[0]}`)
      if (!m.url?.[0] || !/^[0-9a-f]{64}$/.test(m.x?.[0] ?? '')) throw new Error('encrypted imeta needs url and x')
      enc = { url: m.url[0], mime: m.m?.[0], x: m.x[0], encryption: m.encryption[0], fallbacks: m.fallback ?? [] }
      break
    }
  }
  const sellerTag = tag(ev, 'seller')
  const zapTags = tagsNamed(ev, 'zap')
  const zap: ZapSplit[] = zapTags.length
    ? zapTags.map((t) => ({ pubkey: t[1], relay: t[2] || undefined, weight: t[3] != null ? Number(t[3]) : 1 }))
        .filter((z) => /^[0-9a-f]{64}$/.test(z.pubkey) && Number.isFinite(z.weight) && z.weight >= 0)
    : [{ pubkey: ev.pubkey, weight: 1 }]
  return {
    event: ev,
    coordinate: `${KIND_TRACK}:${ev.pubkey}:${d}`,
    d,
    title: tagValue(ev, 'title'),
    artist: tagValue(ev, 'artist'),
    previewUrl: tagValue(ev, 'url'),
    priceSats,
    enc,
    sellerPubkey: sellerTag?.[1] ?? ev.pubkey,
    sellerRelay: sellerTag?.[2] || undefined,
    zap,
  }
}

/**
 * Split `priceSats` across zap recipients by weight (NIP-57 Appendix G).
 * Whole sats per recipient; floor each share, then hand the remainder out one sat at a time
 * in tag order. Recipients with weight 0 get nothing. Shares always sum to exactly priceSats.
 */
export function splitPrice(priceSats: number, zap: ZapSplit[]): { pubkey: string; relay?: string; sats: number }[] {
  const total = zap.reduce((s, z) => s + z.weight, 0)
  if (total <= 0) throw new Error('zap split has zero total weight')
  const shares = zap.map((z) => ({ pubkey: z.pubkey, relay: z.relay, sats: Math.floor((priceSats * z.weight) / total), w: z.weight }))
  let rem = priceSats - shares.reduce((s, x) => s + x.sats, 0)
  for (let i = 0; rem > 0; i = (i + 1) % shares.length) {
    if (shares[i].w > 0) { shares[i].sats++; rem-- }
  }
  return shares.filter((s) => s.sats > 0).map(({ w, ...s }) => s)
}
