// Minimal in-memory NIP-01 relay for local testing (EVENT/REQ/CLOSE/EOSE/OK, replaceable +
// addressable semantics, live subscriptions). Optional JSONL persistence. NOT for production.
import { WebSocketServer, type WebSocket } from 'ws'
import { createServer, type Server } from 'node:http'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { verifyEvent, type NostrEvent } from 'nostr-tools/pure'
import { matchFilter, type Filter } from 'nostr-tools/filter'
import { log } from '../util.ts'

export interface RelayHandle { url: string; port: number; close(): Promise<void>; events(): NostrEvent[] }

export async function startRelay(port = 0, persistFile?: string): Promise<RelayHandle> {
  let store: NostrEvent[] = []
  const subs = new Map<WebSocket, Map<string, Filter[]>>()

  const isReplaceable = (k: number) => k === 0 || k === 3 || (k >= 10000 && k < 20000)
  const isAddressable = (k: number) => k >= 30000 && k < 40000
  const isEphemeral = (k: number) => k >= 20000 && k < 30000
  const dOf = (e: NostrEvent) => e.tags.find((t) => t[0] === 'd')?.[1] ?? ''

  function ingest(ev: NostrEvent): [boolean, string] {
    if (store.some((e) => e.id === ev.id)) return [true, 'duplicate: already have this event']
    if (isEphemeral(ev.kind)) return [true, '']
    if (isReplaceable(ev.kind) || isAddressable(ev.kind)) {
      const same = (e: NostrEvent) => e.kind === ev.kind && e.pubkey === ev.pubkey && (!isAddressable(ev.kind) || dOf(e) === dOf(ev))
      const old = store.find(same)
      if (old && (old.created_at > ev.created_at || (old.created_at === ev.created_at && old.id < ev.id)))
        return [false, 'invalid: newer version already stored']
      store = store.filter((e) => !same(e))
    }
    store.push(ev)
    return [true, '']
  }

  if (persistFile && existsSync(persistFile)) {
    for (const line of readFileSync(persistFile, 'utf8').split('\n')) if (line.trim()) ingest(JSON.parse(line))
  }

  const http: Server = createServer((req, res) => {
    if (req.headers.accept === 'application/nostr+json') {
      res.writeHead(200, { 'content-type': 'application/nostr+json', 'access-control-allow-origin': '*' })
      res.end(JSON.stringify({ name: 'bmuse-dev-relay', supported_nips: [1, 11], software: 'bmuse-impl' }))
    } else { res.writeHead(426); res.end('websocket relay') }
  })
  const wss = new WebSocketServer({ server: http })
  wss.on('connection', (ws) => {
    subs.set(ws, new Map())
    ws.on('close', () => subs.delete(ws))
    ws.on('message', (raw) => {
      let msg: any
      try { msg = JSON.parse(raw.toString()) } catch { return ws.send(JSON.stringify(['NOTICE', 'invalid json'])) }
      const [type, ...rest] = msg
      if (type === 'EVENT') {
        const ev = rest[0] as NostrEvent
        if (!ev || !verifyEvent(ev)) return ws.send(JSON.stringify(['OK', ev?.id ?? '', false, 'invalid: bad signature or id']))
        const [ok, why] = ingest(ev)
        ws.send(JSON.stringify(['OK', ev.id, ok, why]))
        if (ok && !why) {
          if (persistFile && !isEphemeral(ev.kind)) appendFileSync(persistFile, JSON.stringify(ev) + '\n')
          for (const [client, m] of subs) for (const [sid, fs] of m)
            if (fs.some((f) => matchFilter(f, ev))) client.send(JSON.stringify(['EVENT', sid, ev]))
        }
      } else if (type === 'REQ') {
        const [sid, ...filters] = rest as [string, ...Filter[]]
        subs.get(ws)!.set(sid, filters)
        const sent = new Set<string>()
        for (const f of filters) {
          let matched = store.filter((e) => matchFilter(f, e)).sort((a, b) => b.created_at - a.created_at)
          if (f.limit != null) matched = matched.slice(0, f.limit)
          for (const e of matched) if (!sent.has(e.id)) { sent.add(e.id); ws.send(JSON.stringify(['EVENT', sid, e])) }
        }
        ws.send(JSON.stringify(['EOSE', sid]))
      } else if (type === 'CLOSE') {
        subs.get(ws)?.delete(rest[0])
      }
    })
  })
  await new Promise<void>((r) => http.listen(port, '127.0.0.1', () => r()))
  const p = (http.address() as any).port as number
  log('relay', `listening on ws://127.0.0.1:${p}`)
  return {
    url: `ws://127.0.0.1:${p}`,
    port: p,
    events: () => [...store],
    close: () => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(); http.close(() => r()) }),
  }
}
