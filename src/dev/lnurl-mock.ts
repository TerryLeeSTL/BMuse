// Mock LNURL-pay + NIP-57 zap server. Issues regtest (lnbcrt) invoices signed by a throwaway node key,
// and on POST /mock/pay publishes a kind:9735 zap receipt signed by the server's nostrPubkey.
// No real Lightning payment happens. Each user can have its own server key (like separate providers).
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import bolt11 from 'bolt11'
import { getPublicKey, verifyEvent, type NostrEvent } from 'nostr-tools/pure'
import { SimplePool } from 'nostr-tools/pool'
import { REGTEST, decodeInvoice } from '../lightning.ts'
import { signEvent, sha256Hex, bytesToHex, now, log } from '../util.ts'

export interface MockUser { name: string; pubkey: string; serverSk: Uint8Array }
export interface LnurlHandle { url: string; port: number; domain: string; close(): Promise<void>; receipts: NostrEvent[]; nostrPubkeyOf(name: string): string }

/** NIP-57 Appendix D validation of a zap request received by the LNURL server. */
export function validateZapRequestForServer(zr: NostrEvent, amountMsat: number): string | null {
  if (zr.kind !== 9734) return 'zap request must be kind 9734'
  if (!verifyEvent(zr)) return 'zap request has invalid signature'
  if (!zr.tags.length) return 'zap request has no tags'
  const ps = zr.tags.filter((t) => t[0] === 'p'); if (ps.length !== 1) return 'zap request must have exactly one p tag'
  if (zr.tags.filter((t) => t[0] === 'e').length > 1) return 'zap request has multiple e tags'
  if (zr.tags.filter((t) => t[0] === 'P').length > 1) return 'zap request has multiple P tags'
  if (!zr.tags.some((t) => t[0] === 'relays')) return 'zap request has no relays tag'
  const amt = zr.tags.find((t) => t[0] === 'amount')?.[1]
  if (amt != null && Number(amt) !== amountMsat) return 'amount tag does not match amount'
  return null
}

export async function startLnurlMock(users: MockUser[], port = 0): Promise<LnurlHandle> {
  const nodeKey = bytesToHex(randomBytes(32))
  const invoices = new Map<string, { user: MockUser; zapRequest?: string; preimage: string; paid: boolean }>()
  const receipts: NostrEvent[] = []
  const pool = new SimplePool()
  let base = ''
  const byName = new Map(users.map((u) => [u.name, u]))
  const metadataFor = (u: MockUser) => JSON.stringify([['text/plain', `Pay ${u.name} (bmuse mock)`], ['text/identifier', `${u.name}@${base.replace(/^https?:\/\//, '')}`]])

  const server = createServer(async (req, res) => {
    const send = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(body)) }
    try {
      const u = new URL(req.url!, base)
      let m = u.pathname.match(/^\/\.well-known\/lnurlp\/([^/]+)$/)
      if (m && req.method === 'GET') {
        const user = byName.get(m[1]); if (!user) return send(404, { status: 'ERROR', reason: 'unknown user' })
        return send(200, {
          tag: 'payRequest', callback: `${base}/lnurlp/${user.name}/callback`, minSendable: 1000, maxSendable: 10_000_000_000,
          metadata: metadataFor(user), allowsNostr: true, nostrPubkey: getPublicKey(user.serverSk),
        })
      }
      m = u.pathname.match(/^\/lnurlp\/([^/]+)\/callback$/)
      if (m && req.method === 'GET') {
        const user = byName.get(m[1]); if (!user) return send(404, { status: 'ERROR', reason: 'unknown user' })
        const amount = Number(u.searchParams.get('amount'))
        if (!Number.isSafeInteger(amount) || amount < 1000) return send(400, { status: 'ERROR', reason: 'bad amount' })
        const nostr = u.searchParams.get('nostr')
        let descHash: string
        if (nostr) {
          let zr: NostrEvent
          try { zr = JSON.parse(nostr) } catch { return send(400, { status: 'ERROR', reason: 'bad nostr param' }) }
          const err = validateZapRequestForServer(zr, amount); if (err) return send(400, { status: 'ERROR', reason: err })
          if (zr.tags.find((t) => t[0] === 'p')![1] !== user.pubkey) return send(400, { status: 'ERROR', reason: 'p tag is not this user' })
          descHash = sha256Hex(nostr)
        } else descHash = sha256Hex(metadataFor(user))
        const preimage = randomBytes(32)
        const enc = bolt11.encode({
          network: REGTEST, millisatoshis: String(amount), timestamp: now(),
          tags: [
            { tagName: 'payment_hash', data: sha256Hex(preimage) },
            { tagName: 'purpose_commit_hash', data: descHash },
            { tagName: 'expire_time', data: 3600 },
          ],
        } as any)
        const pr = bolt11.sign(enc, nodeKey).paymentRequest!
        invoices.set(pr, { user, zapRequest: nostr ?? undefined, preimage: bytesToHex(preimage), paid: false })
        return send(200, { pr, routes: [] })
      }
      if (u.pathname === '/mock/pay' && req.method === 'POST') {
        const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer)
        const { pr } = JSON.parse(Buffer.concat(chunks).toString())
        const inv = invoices.get(pr); if (!inv) return send(404, { reason: 'unknown invoice' })
        if (inv.paid) return send(409, { reason: 'invoice already paid' })
        inv.paid = true
        if (inv.zapRequest) {
          const zr = JSON.parse(inv.zapRequest) as NostrEvent
          const pick = (n: string) => zr.tags.filter((t) => t[0] === n)
          const tags: string[][] = [...pick('p'), ...pick('e'), ...pick('a'), ...pick('k')]
          tags.push(['P', zr.pubkey], ['bolt11', pr], ['description', inv.zapRequest], ['preimage', inv.preimage])
          const receipt = signEvent({ kind: 9735, created_at: now(), content: '', tags }, inv.user.serverSk)
          receipts.push(receipt)
          const relays = pick('relays')[0]?.slice(1) ?? []
          await Promise.allSettled(pool.publish(relays, receipt))
          log('lnurl-mock', `paid ${decodeInvoice(pr).msat / 1000n} sats to ${inv.user.name}; receipt ${receipt.id.slice(0, 12)}… -> ${relays.join(',')}`)
        }
        return send(200, { preimage: inv.preimage })
      }
      send(404, { status: 'ERROR', reason: 'not found' })
    } catch (e: any) { send(500, { status: 'ERROR', reason: String(e?.message ?? e) }) }
  })
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()))
  const p = (server.address() as any).port as number
  base = `http://127.0.0.1:${p}`
  log('lnurl-mock', `listening on ${base} users=${users.map((u) => u.name).join(',')}`)
  return {
    url: base, port: p, domain: `127.0.0.1:${p}`, receipts,
    nostrPubkeyOf: (n) => getPublicKey(byName.get(n)!.serverSk),
    close: () => new Promise((r) => { pool.destroy(); server.close(() => r()) }),
  }
}
