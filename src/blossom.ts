// Blossom client (BUD-01/02): upload with kind:24242 auth, download with sha256 check + fallbacks.
import { signEvent, sha256Hex, now } from './util.ts'

export interface BlobDescriptor { url: string; sha256: string; size: number; type?: string }

export async function blossomUpload(server: string, data: Uint8Array, mime: string, sk: Uint8Array): Promise<BlobDescriptor> {
  const hash = sha256Hex(data)
  const auth = signEvent({
    kind: 24242, created_at: now(), content: `Upload ${hash}`,
    tags: [['t', 'upload'], ['x', hash], ['expiration', String(now() + 600)]],
  }, sk)
  const res = await fetch(server.replace(/\/$/, '') + '/upload', {
    method: 'PUT', body: Buffer.from(data),
    headers: { 'content-type': mime, authorization: 'Nostr ' + Buffer.from(JSON.stringify(auth)).toString('base64') },
  })
  if (!res.ok) throw new Error(`blossom upload failed: ${res.status} ${res.headers.get('x-reason') ?? (await res.text())}`)
  const desc = (await res.json()) as BlobDescriptor
  if (desc.sha256 !== hash) throw new Error('blossom server returned wrong hash')
  return desc
}

/** Fetch from url, then fallbacks; return the first blob whose SHA-256 matches `x`. */
export async function fetchVerified(urls: string[], x?: string): Promise<{ data: Uint8Array; url: string }> {
  const errors: string[] = []
  for (const url of urls) {
    if (!/^https?:/.test(url)) { errors.push(`${url}: unsupported scheme (needs a gateway)`); continue }
    try {
      const res = await fetch(url)
      if (!res.ok) { errors.push(`${url}: HTTP ${res.status}`); continue }
      const data = new Uint8Array(await res.arrayBuffer())
      if (x && sha256Hex(data) !== x) { errors.push(`${url}: sha256 mismatch`); continue }
      return { data, url }
    } catch (e: any) { errors.push(`${url}: ${e.message}`) }
  }
  throw new Error('could not fetch a verified copy: ' + errors.join('; '))
}
