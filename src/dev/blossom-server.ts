// Minimal Blossom-compatible blob server for local testing: BUD-01 (GET/HEAD /<sha256>[.ext])
// and BUD-02 (PUT /upload with kind:24242 Nostr authorization). Blobs live in a directory.
import { createServer } from 'node:http'
import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { verifyEvent, type NostrEvent } from 'nostr-tools/pure'
import { sha256Hex, now, log } from '../util.ts'

export interface BlossomHandle { url: string; port: number; close(): Promise<void> }

const EXT: Record<string, string> = { 'audio/mpeg': 'mp3', 'audio/flac': 'flac', 'audio/ogg': 'ogg', 'application/octet-stream': 'bin' }

export async function startBlossom(dir: string, port = 0): Promise<BlossomHandle> {
  mkdirSync(dir, { recursive: true })
  let base = ''
  const server = createServer(async (req, res) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type,x-sha-256', 'access-control-allow-methods': 'GET,HEAD,PUT' }
    const fail = (code: number, reason: string) => { res.writeHead(code, { ...cors, 'x-reason': reason }); res.end(reason) }
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end() }
      const m = req.url!.match(/^\/([0-9a-f]{64})(\.[a-z0-9]+)?$/)
      if ((req.method === 'GET' || req.method === 'HEAD') && m) {
        const f = join(dir, m[1])
        if (!existsSync(f)) return fail(404, 'blob not found')
        const meta = existsSync(f + '.type') ? readFileSync(f + '.type', 'utf8') : 'application/octet-stream'
        res.writeHead(200, { ...cors, 'content-type': meta, 'content-length': statSync(f).size })
        return res.end(req.method === 'HEAD' ? undefined : readFileSync(f))
      }
      if (req.method === 'PUT' && req.url === '/upload') {
        const chunks: Buffer[] = []
        for await (const c of req) chunks.push(c as Buffer)
        const body = Buffer.concat(chunks)
        const hash = sha256Hex(body)
        // BUD-02 auth
        const auth = req.headers.authorization ?? ''
        if (!auth.startsWith('Nostr ')) return fail(401, 'missing Nostr authorization')
        let ev: NostrEvent
        try { ev = JSON.parse(Buffer.from(auth.slice(6), 'base64').toString('utf8')) } catch { return fail(401, 'bad authorization encoding') }
        const tv = (n: string) => ev.tags.filter((t) => t[0] === n).map((t) => t[1])
        if (ev.kind !== 24242 || !verifyEvent(ev)) return fail(401, 'invalid auth event')
        if (!tv('t').includes('upload')) return fail(401, 'auth event is not for upload')
        if (ev.created_at > now() + 60) return fail(401, 'auth event created in the future')
        const exp = Number(tv('expiration')[0]); if (!exp || exp < now()) return fail(401, 'auth event expired')
        if (tv('x').length && !tv('x').includes(hash)) return fail(409, 'auth x tag does not match blob hash')
        const type = (req.headers['content-type'] as string) || 'application/octet-stream'
        writeFileSync(join(dir, hash), body)
        writeFileSync(join(dir, hash + '.type'), type)
        const ext = EXT[type] ? '.' + EXT[type] : ''
        res.writeHead(200, { ...cors, 'content-type': 'application/json' })
        return res.end(JSON.stringify({ url: `${base}/${hash}${ext}`, sha256: hash, size: body.length, type, uploaded: now() }))
      }
      fail(404, 'not found')
    } catch (e: any) { fail(500, String(e?.message ?? e)) }
  })
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()))
  const p = (server.address() as any).port as number
  base = `http://127.0.0.1:${p}`
  log('blossom', `listening on ${base} (dir ${dir})`)
  return { url: base, port: p, close: () => new Promise((r) => server.close(() => r())) }
}
