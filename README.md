# ₿Muse

₿Muse is paid music on Nostr. An artist publishes a `kind:36787` track whose full audio is stored as an AES-256-GCM ciphertext on Blossom; a buyer pays with NIP-57 zaps (including zap splits); and a seller, after verifying those receipts, delivers a `kind:3090` Access Grant inside a NIP-59 gift wrap so the buyer can decrypt the file. The protocol draft is [nostr-protocol/nips#2149](https://github.com/nostr-protocol/nips/pull/2149).

New here? Read the [₿Muse operation and flow explainer (PDF)](docs/BMuse-Operation-and-Flow.pdf), a plain-language walkthrough with diagrams.

**Status: reference implementation, uses a mock Lightning server, not production.**

License: MIT. Copyright 2026 TerryLeeSTL. See [LICENSE](LICENSE).

---

# ₿Muse (NIP-BM) reference implementation

Working reference code for the revised NIP-BM draft (`../nip-BM.revised.md`): paid music on Nostr using
a `kind:36787` track, an AES-256-GCM encrypted full file on Blossom, NIP-57 zaps as payment, and a
`kind:3090` Access Grant delivered through a NIP-59 gift wrap (NIP-44).

**Status:** everything runs locally against a dev relay, a dev Blossom server and a **mock** Lightning/LNURL
server. No real money moves and nothing is published to public relays.

## Quick start

```bash
cd /workspace/bmuse/impl
npm install
npm test          # 12 tests: e2e happy path + negatives + test-vector checks
npm run demo      # same flow driven through the CLI (scripts/demo.sh)
npm run vectors   # regenerate deterministic test vectors into test-vectors/
npm run typecheck
```

Requirements: Node ≥ 22.5 (uses built-in `node:sqlite` and global `WebSocket`), `ffmpeg`/`ffprobe`.

## Components

| Path | What it is |
| --- | --- |
| `src/publisher/publish.ts` | Publisher: ffmpeg preview clip → random 32-byte key → AES-256-GCM (`nonce‖ct‖tag`) → Blossom upload (BUD-02 auth) → key sealed to the seller (NIP-44) into the seller DB → signed `kind:36787` with `price`, encrypted `imeta`, `seller`, `zap`, `alt`. |
| `src/seller/service.ts`, `src/seller/db.ts` | Seller service: subscribes to `kind:9735` by `#p` of every split recipient, verifies each receipt, applies the zap-split rule, SQLite replay table, sends gift-wrapped `kind:3090`. |
| `src/zap.ts` | Zap request builder (buyer) and receipt verifier (seller). |
| `src/buyer/buy.ts` | Buyer: fetch track, fetch preview, split-aware zaps, wait for/unwrap/verify grant, download, check `x`, decrypt, local key store. |
| `src/grant.ts` | Grant rumor, NIP-59 seal + wrap, authenticated unwrap, buyer-side grant validation. |
| `src/track.ts` | Track tag builder/parser, `splitPrice()`. |
| `src/lightning.ts` | bolt11 decode, LUD-16 resolution, zap invoice request, `Wallet` interface + `MockWallet`. |
| `src/dev/relay.ts` | In-memory NIP-01 relay (replaceable/addressable semantics, live subs, optional JSONL persistence). |
| `src/dev/blossom-server.ts` | Minimal Blossom server (BUD-01 GET/HEAD, BUD-02 PUT /upload with kind 24242 auth). |
| `src/dev/lnurl-mock.ts` | Mock LNURL-pay + NIP-57 server: validates zap requests (Appendix D), issues **regtest** (`lnbcrt`) invoices with `description_hash = sha256(zap request)`, and on `POST /mock/pay` publishes a receipt signed by that user's server `nostrPubkey`. |
| `src/cli.ts`, `bin/bmuse` | CLI: `keygen`, `devnet`, `profile`, `publish`, `seller`, `buy`. |
| `test/e2e.test.ts` | End-to-end and negative tests. |
| `test/vectors.test.ts`, `scripts/gen-vectors.ts`, `test-vectors/` | Deterministic vectors and their checks. |
| `SPEC-NOTES.md` | Spec changes the implementation showed are needed (proposed text). |

### CLI walk-through

```bash
B=./bin/bmuse
$B keygen                                   # artist, producer, seller, buyer
$B devnet --user artist:<pk> --user producer:<pk>   # relay :7777, blossom :7778, mock LNURL :7779
$B profile --sk <artist-sk> --relay ws://127.0.0.1:7777 --lud16 artist@127.0.0.1:7779
$B seller  --sk <seller-sk> --relay ws://127.0.0.1:7777 --db seller.sqlite --artist <artist-pk> [--policy per-share]
$B publish --sk <artist-sk> --audio song.flac --d summer-nights --title "Summer Nights" --artist "The Waves" \
           --price 2100 --blossom http://127.0.0.1:7778 --relay ws://127.0.0.1:7777 \
           --seller <seller-pk> --seller-db seller.sqlite --zap <artist-pk>:9 --zap <producer-pk>:1
$B buy     --sk <buyer-sk> --track <naddr|36787:pk:d> --relay ws://127.0.0.1:7777 \
           --mock-wallet http://127.0.0.1:7779 --out bought.flac --preview-out preview.mp3
```

## Seller verification (what is checked, in order)

1. Receipt id not already processed (SQLite `receipts` table, `PRIMARY KEY id`) → else `replay`.
2. `a` tag names a `kind:36787` track by an artist this seller serves, whose `seller` tag is this service.
3. Receipt signature valid; `description` is a `kind:9734` zap request with a valid buyer signature.
4. Zap request has exactly one `a` tag and it equals the track coordinate (`a-tag`); exactly one `p`; receipt `p`
   equals it; receipt `P` (if present) equals the zap request author.
5. The `p` recipient is in the track's `zap` split with weight > 0 (or is the artist when there is no split).
6. Receipt `pubkey` == the `nostrPubkey` of **that recipient's** LNURL server (resolved kind 0 → `lud16` → LNURL, cached; can be pinned) (`signer`).
7. `bolt11` decodes, its `description_hash` == sha256(`description`), and its amount equals the zap request `amount` tag.
8. The payment (`payment_hash`) and the zap request id have not already been credited under another receipt id (`replay-payment`).
9. Zap-split rule (below). If satisfied: decrypt the track key from the key store, build the grant
   (one `e` tag per receipt consumed), gift-wrap it to the buyer, publish to the buyer's `kind:10050` relays →
   zap request `relays` → seller relays, and mark the receipts `consumed` in one transaction.

## Zap splits — the rule implemented

**Default (`sum`):** *A purchase is complete when the verified, not-yet-spent zap receipts from one buyer pubkey
for one track coordinate, summed across all recipients in the track's `zap` split, total at least `price`.*
Each receipt must be signed by the LNURL server of the recipient it pays, and only recipients listed in the
split (weight > 0) count. Partial payments are kept as credit and combined with later ones (pay 999, then 1 → grant).
The grant cites every receipt it consumed with `e` tags, and those receipts can never be counted again.

Clients compute shares with `splitPrice()`: `floor(price × wᵢ / Σw)` whole sats each, remainder handed out one
sat at a time in tag order, so shares always sum to exactly `price`.

Why sum and not "only my own share": a single seller can verify it with nothing but public receipts; it is
robust to rounding and to clients that do not split (they pay the artist the full price and it still works);
and buyers are never short-changed by split arithmetic. The cost: a non-split-aware client can pay one recipient
everything. Sellers that must guarantee each collaborator's cut can run **`per-share`**, which additionally requires
each recipient's own `splitPrice()` share to be covered. Both are implemented and tested.

## Test output (latest run)

```
✔ track event is well-formed (kind 36787, encrypted imeta, price, seller, zap split, alt)
✔ happy path: publish -> zap split (900+100) -> grant -> decrypt == original
✔ replayed receipt is rejected (same id, seller restart, and re-signed receipt for same payment)
✔ underpayment is rejected; topping up completes the purchase (sum rule)
✔ wrong a tag is rejected
✔ receipt from the wrong signer is rejected
✔ other forgeries: bad zap-request sig, description_hash mismatch, recipient outside split
✔ per-share policy: full price paid only to the artist is not enough
✔ buyer rejects forged grants and corrupted downloads
✔ vectors on disk match a fresh deterministic regeneration
✔ vectors verify end to end
✔ seller processes vector receipts: pending, grant, then negatives rejected
ℹ tests 12  pass 12  fail 0
```

`npm run demo` ends with `DEMO OK: decrypted file is byte-identical to the original` (45 s FLAC, 20 s MP3 preview,
2100 sats split 1890/210).

Mutation check: disabling the signer check or the amount check makes the corresponding tests fail.

## What still needs real-world work

- **Real Lightning.** `MockWallet` and `lnurl-mock` stand in for a wallet and an LNURL server. For production:
  - Buyer: implement `Wallet` with NWC (NIP-47 `pay_invoice`, e.g. `nostr-tools/nip47`), WebLN, or a node API.
  - Artist: use a real zap-capable LNURL provider (Alby, LNbits, Wallet of Satoshi, own LND/CLN + LNURL server).
    The seller only needs that provider's `nostrPubkey`; nothing in the seller changes.
  - Nutzaps (NIP-61) are not implemented.
- **Deployment.** Run the seller as a long-lived service with its own nsec (not the artist's), its SQLite DB on durable
  storage with backups, against several public relays. Pin LNURL `nostrPubkey`s or alert when they change.
- **Key at rest.** Track keys are NIP-44 sealed to the seller pubkey in SQLite; protect the seller nsec (HSM/remote signer/NIP-46) since it unlocks every key.
- **Relay behaviour.** Real relays may require NIP-42 AUTH to read `kind:1059`; the buyer needs to AUTH. Inbox discovery uses `kind:10050` only (NIP-65 fallback not implemented).
- **Albums/releases** (`price` on a release with `a`-tagged tracks), multi-currency prices, IPFS/Arweave fallbacks
  (only http(s) fallbacks are fetched), refunds of partial credit, and a GUI/player are not implemented.
- The dev relay/Blossom/LNURL servers are for testing only (no rate limits, no auth on reads, no persistence guarantees).

## Support this project

Donations to support ₿Muse development are welcome in bitcoin.

`bc1qd0078kuvf0dtd5p6qzhtnn6rvqrqhrmpw8eqsr`
