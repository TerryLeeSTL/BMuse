// Seller state in SQLite (node:sqlite): track keys (sealed with NIP-44), receipt replay table, grants.
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import * as nip44 from 'nostr-tools/nip44'
import { getPublicKey } from 'nostr-tools/pure'
import { now } from '../util.ts'

export type ReceiptStatus = 'pending' | 'consumed' | 'rejected'

export class SellerDB {
  db: DatabaseSync
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS track_keys (
        coordinate TEXT NOT NULL, x TEXT NOT NULL,
        sealed_key TEXT NOT NULL,          -- NIP-44 v2 ciphertext of the 64-hex AES key
        sealed_by TEXT NOT NULL,           -- pubkey that sealed it (publisher), counterpart for decryption
        created_at INTEGER NOT NULL,
        PRIMARY KEY (coordinate, x));
      CREATE TABLE IF NOT EXISTS receipts (
        id TEXT PRIMARY KEY,               -- zap receipt (kind 9735) event id: the replay key
        coordinate TEXT, buyer TEXT, recipient TEXT, zap_request_id TEXT, payment_hash TEXT,
        msat INTEGER, status TEXT NOT NULL, reason TEXT, grant_id TEXT,
        seen_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS receipts_open ON receipts (buyer, coordinate, status);
      -- one payment = one credit, even if an LNURL server publishes several receipts for it
      CREATE UNIQUE INDEX IF NOT EXISTS receipts_ph ON receipts (payment_hash) WHERE payment_hash IS NOT NULL AND status != 'rejected';
      CREATE UNIQUE INDEX IF NOT EXISTS receipts_zr ON receipts (zap_request_id) WHERE zap_request_id IS NOT NULL AND status != 'rejected';
      CREATE TABLE IF NOT EXISTS grants (
        id TEXT PRIMARY KEY, coordinate TEXT, buyer TEXT, wrap_id TEXT, relays TEXT, created_at INTEGER);
    `)
  }

  /** Publisher side: seal the key to the seller's pubkey so the DB never holds it in the clear. */
  putKey(coordinate: string, x: string, keyHex: string, publisherSk: Uint8Array, sellerPubkey: string) {
    const sealed = nip44.v2.encrypt(keyHex, nip44.v2.utils.getConversationKey(publisherSk, sellerPubkey))
    this.db.prepare('INSERT OR REPLACE INTO track_keys VALUES (?,?,?,?,?)').run(coordinate, x, sealed, getPublicKey(publisherSk), now())
  }

  getKey(coordinate: string, x: string, sellerSk: Uint8Array): string | undefined {
    const r = this.db.prepare('SELECT sealed_key, sealed_by FROM track_keys WHERE coordinate=? AND x=?').get(coordinate, x) as any
    if (!r) return undefined
    return nip44.v2.decrypt(r.sealed_key, nip44.v2.utils.getConversationKey(sellerSk, r.sealed_by))
  }

  hasReceipt(id: string) { return !!this.db.prepare('SELECT 1 FROM receipts WHERE id=?').get(id) }
  /** Already credited this payment (payment_hash) or this zap request under another receipt id? */
  alreadyCredited(paymentHash: string | undefined, zrId: string): string | undefined {
    const r = this.db.prepare("SELECT id FROM receipts WHERE status!='rejected' AND (zap_request_id=? OR (payment_hash IS NOT NULL AND payment_hash=?))").get(zrId, paymentHash ?? null) as any
    return r?.id
  }

  insertReceipt(r: { id: string; coordinate?: string; buyer?: string; recipient?: string; zapRequestId?: string; paymentHash?: string; msat?: bigint; status: ReceiptStatus; reason?: string }): boolean {
    const res = this.db.prepare('INSERT OR IGNORE INTO receipts (id,coordinate,buyer,recipient,zap_request_id,payment_hash,msat,status,reason,seen_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(r.id, r.coordinate ?? null, r.buyer ?? null, r.recipient ?? null, r.zapRequestId ?? null, r.paymentHash ?? null, r.msat != null ? Number(r.msat) : null, r.status, r.reason ?? null, now())
    return res.changes === 1
  }

  pending(buyer: string, coordinate: string): { id: string; recipient: string; msat: number }[] {
    return this.db.prepare("SELECT id, recipient, msat FROM receipts WHERE buyer=? AND coordinate=? AND status='pending' ORDER BY seen_at").all(buyer, coordinate) as any
  }

  consume(ids: string[], grantId: string, wrapId: string, coordinate: string, buyer: string, relays: string[]) {
    this.db.exec('BEGIN')
    try {
      const st = this.db.prepare("UPDATE receipts SET status='consumed', grant_id=? WHERE id=? AND status='pending'")
      for (const id of ids) if (st.run(grantId, id).changes !== 1) throw new Error(`receipt ${id} no longer pending`)
      this.db.prepare('INSERT INTO grants VALUES (?,?,?,?,?,?)').run(grantId, coordinate, buyer, wrapId, JSON.stringify(relays), now())
      this.db.exec('COMMIT')
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
  }

  stats() {
    return this.db.prepare('SELECT status, COUNT(*) n FROM receipts GROUP BY status').all() as { status: string; n: number }[]
  }
  close() { this.db.close() }
}
