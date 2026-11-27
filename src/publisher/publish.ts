// Publisher: preview clip (ffmpeg) + AES-256-GCM encryption + Blossom upload + kind:36787 track event.
import { execFileSync } from 'node:child_process'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join, extname } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { SimplePool } from 'nostr-tools/pool'
import { getPublicKey, type NostrEvent } from 'nostr-tools/pure'
import { blossomUpload } from '../blossom.ts'
import { buildTrackTags, KIND_TRACK, type ZapSplit } from '../track.ts'
import { SellerDB } from '../seller/db.ts'
import { aesGcmEncrypt, bytesToHex, sha256Hex, signEvent, now, log } from '../util.ts'

const MIME: Record<string, string> = { '.flac': 'audio/flac', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4' }

export function probeDuration(path: string): number {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path]).toString().trim()
  return Number(out)
}

/** First `seconds` (from `start`) as a 128k-ish MP3 with a short fade-out. */
export function makePreview(input: string, seconds = 30, start = 0): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), 'bmuse-'))
  try {
    const out = join(dir, 'preview.mp3')
    const fade = Math.max(0, seconds - 2)
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(start), '-t', String(seconds), '-i', input,
      '-af', `afade=t=out:st=${fade}:d=2`, '-codec:a', 'libmp3lame', '-q:a', '4', '-map_metadata', '-1', out])
    return new Uint8Array(readFileSync(out))
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

export interface PublishOptions {
  artistSk: Uint8Array
  audioPath: string
  d: string
  title: string
  artist: string
  priceSats: number
  blossom: string
  relays: string[]
  sellerPubkey?: string        // defaults to the artist
  sellerRelay?: string
  sellerDbPath: string         // seller key store; key is NIP-44 sealed to sellerPubkey
  zap?: ZapSplit[]
  previewSeconds?: number
  previewStart?: number
  coverPath?: string
  license?: string
  released?: string
  isrc?: string
  content?: string
}

export interface PublishResult { event: NostrEvent; coordinate: string; keyHex: string; encSha256: string; previewUrl: string; encUrl: string; okRelays: string[] }

export async function publishTrack(o: PublishOptions): Promise<PublishResult> {
  const artistPk = getPublicKey(o.artistSk)
  const sellerPk = o.sellerPubkey ?? artistPk
  const full = new Uint8Array(readFileSync(o.audioPath))
  const mime = MIME[extname(o.audioPath).toLowerCase()] ?? 'application/octet-stream'
  const duration = probeDuration(o.audioPath)
  const preview = makePreview(o.audioPath, Math.min(o.previewSeconds ?? 30, duration), o.previewStart ?? 0)

  const key = randomBytes(32)
  const enc = aesGcmEncrypt(key, full)
  const encHash = sha256Hex(enc)

  const prevDesc = await blossomUpload(o.blossom, preview, 'audio/mpeg', o.artistSk)
  const encDesc = await blossomUpload(o.blossom, enc, 'application/octet-stream', o.artistSk)
  let imageUrl: string | undefined
  if (o.coverPath) {
    const ext = extname(o.coverPath).toLowerCase()
    imageUrl = (await blossomUpload(o.blossom, new Uint8Array(readFileSync(o.coverPath)), ext === '.png' ? 'image/png' : 'image/jpeg', o.artistSk)).url
  }
  log('publish', `preview ${prevDesc.url} (${preview.length} B), encrypted ${encDesc.url} (${enc.length} B)`)

  const coordinate = `${KIND_TRACK}:${artistPk}:${o.d}`
  // Store the key BEFORE publishing so the seller can serve the first buyer immediately.
  const db = new SellerDB(o.sellerDbPath)
  db.putKey(coordinate, encHash, bytesToHex(key), o.artistSk, sellerPk)
  db.close()

  const tags = buildTrackTags({
    d: o.d, title: o.title, artist: o.artist, previewUrl: prevDesc.url, imageUrl, duration, released: o.released,
    license: o.license ?? 'All Rights Reserved', isrc: o.isrc, priceSats: o.priceSats,
    encUrl: encDesc.url, encMime: mime, encSha256: encHash,
    seller: { pubkey: sellerPk, relay: o.sellerRelay ?? o.relays[0] }, zap: o.zap,
  })
  const event = signEvent({ kind: KIND_TRACK, created_at: now(), content: o.content ?? `${o.title} by ${o.artist}. Preview free, ${o.priceSats} sats for the full track.`, tags }, o.artistSk)
  const pool = new SimplePool()
  const res = await Promise.allSettled(pool.publish(o.relays, event))
  pool.destroy()
  const okRelays = o.relays.filter((_, i) => res[i].status === 'fulfilled')
  if (!okRelays.length) throw new Error('track event rejected by all relays: ' + res.map((r: any) => r.reason).join('; '))
  log('publish', `track ${coordinate} event ${event.id.slice(0, 12)}… on ${okRelays.join(',')}`)
  return { event, coordinate, keyHex: bytesToHex(key), encSha256: encHash, previewUrl: prevDesc.url, encUrl: encDesc.url, okRelays }
}
