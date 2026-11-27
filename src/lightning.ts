// Lightning helpers: bolt11 decode, LNURL-pay resolution (LUD-06/16) and NIP-57 zap invoices.
import bolt11 from 'bolt11'
import { bech32 } from '@scure/base'
import type { NostrEvent } from 'nostr-tools/pure'

const NETWORKS: Record<string, any> = {
  bc: { bech32: 'bc', pubKeyHash: 0x00, scriptHash: 0x05, validWitnessVersions: [0, 1] },
  tb: { bech32: 'tb', pubKeyHash: 0x6f, scriptHash: 0xc4, validWitnessVersions: [0, 1] },
  bcrt: { bech32: 'bcrt', pubKeyHash: 0x6f, scriptHash: 0xc4, validWitnessVersions: [0, 1] },
}
export const REGTEST = NETWORKS.bcrt

export interface DecodedInvoice { msat: bigint; descriptionHash?: string; paymentHash?: string; payee?: string; network: string }

export function decodeInvoice(pr: string): DecodedInvoice {
  const m = pr.toLowerCase().match(/^ln(bcrt|bc|tb)/)
  if (!m) throw new Error('unknown invoice network')
  const d = bolt11.decode(pr, NETWORKS[m[1]])
  if (d.millisatoshis == null) throw new Error('invoice has no amount')
  return {
    msat: BigInt(d.millisatoshis),
    descriptionHash: d.tagsObject.purpose_commit_hash as string | undefined,
    paymentHash: d.tagsObject.payment_hash as string | undefined,
    payee: d.payeeNodeKey ?? undefined,
    network: m[1],
  }
}

/** lud16 "name@domain" -> LNURL-pay URL. Plain http only for localhost/127.0.0.1 (dev). */
export function lud16ToUrl(lud16: string): string {
  const [name, domain] = lud16.split('@')
  if (!name || !domain) throw new Error(`bad lud16 ${lud16}`)
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(domain)
  return `${local ? 'http' : 'https'}://${domain}/.well-known/lnurlp/${name}`
}

export const encodeLnurl = (url: string) => bech32.encode('lnurl', bech32.toWords(new TextEncoder().encode(url)), 2000)

export interface PayParams { callback: string; minSendable: number; maxSendable: number; allowsNostr?: boolean; nostrPubkey?: string; metadata: string }

export async function fetchPayParams(lud16: string): Promise<PayParams & { lnurl: string }> {
  const url = lud16ToUrl(lud16)
  const res = await fetch(url)
  if (!res.ok) throw new Error(`LNURL fetch ${url} failed: ${res.status}`)
  const j = (await res.json()) as any
  if (j.tag !== 'payRequest') throw new Error('not an LNURL-pay endpoint')
  return { ...j, lnurl: encodeLnurl(url) }
}

export function lud16FromProfile(profile: NostrEvent | null | undefined): string | undefined {
  if (!profile) return undefined
  try { return JSON.parse(profile.content).lud16 } catch { return undefined }
}

/** Ask an LNURL server for a zap invoice (NIP-57 step 4). */
export async function requestZapInvoice(p: PayParams & { lnurl: string }, msat: number, zapRequest: NostrEvent): Promise<string> {
  if (msat < p.minSendable || msat > p.maxSendable) throw new Error(`amount ${msat} msat outside LNURL limits`)
  const u = new URL(p.callback)
  u.searchParams.set('amount', String(msat))
  u.searchParams.set('nostr', JSON.stringify(zapRequest))
  u.searchParams.set('lnurl', p.lnurl)
  const res = await fetch(u)
  const j = (await res.json()) as any
  if (!res.ok || j.status === 'ERROR') throw new Error(`zap invoice request failed: ${j.reason ?? res.status}`)
  return j.pr
}

/** A wallet that can pay bolt11 invoices. Real implementations: NWC (NIP-47), LND, CLN, etc. */
export interface Wallet { payInvoice(pr: string): Promise<{ preimage: string }> }

/** Mock wallet: tells the mock LNURL server the invoice was "paid". No real money moves. */
export class MockWallet implements Wallet {
  constructor(private mockLnUrl: string) {}
  async payInvoice(pr: string) {
    const inv = decodeInvoice(pr)
    if (inv.network !== 'bcrt') throw new Error('MockWallet refuses non-regtest invoices (safety)')
    const res = await fetch(this.mockLnUrl.replace(/\/$/, '') + '/mock/pay', { method: 'POST', body: JSON.stringify({ pr }), headers: { 'content-type': 'application/json' } })
    const j = (await res.json()) as any
    if (!res.ok) throw new Error(`mock payment failed: ${j.reason ?? res.status}`)
    return { preimage: j.preimage as string }
  }
}
