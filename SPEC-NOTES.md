# Spec changes suggested by the implementation

Against `../nip-BM.revised.md`. Each item is something the code had to decide that the draft leaves open.

## 1. Zap-split rule (fills the open item in "Key delivery" step 2)

Proposed text:

> When the track has `zap` tags, the buyer's client SHOULD send one zap per recipient, splitting `price` by
> weight in whole sats (`floor(price·wᵢ/Σw)`, remainder one sat at a time in tag order). Each zap request MUST carry the
> track's `a` tag. The seller verifies every receipt against the `nostrPubkey` of the LNURL server of the
> recipient it pays, counts only recipients listed in `zap` with weight > 0, and grants access once the verified,
> unspent receipts from the same buyer pubkey for the same track add up to at least `price`. Receipts that do not
> yet reach `price` remain credit. A seller MAY additionally require each recipient's own share to be met.

## 2. Replay protection must key on the payment, not only the receipt id

An LNURL server can publish more than one receipt for one payment (retries, re-publication with a new `created_at`),
each with a different event id. Proposed step 4: *"it has not already credited this receipt id, this zap request id,
or this payment (the `payment_hash` in `bolt11`)."* Tested: re-signed receipt for the same payment is rejected.

## 3. Receipts must reach the seller

- Zap requests MUST list the seller's relay (from the `seller` tag) in their `relays` tag. Otherwise the receipt may
  never reach the seller. Make the `seller` relay hint REQUIRED.
- Sellers SHOULD subscribe by `#p` of every split recipient (not only `#a`) and SHOULD re-read history after restarts.
  Replay protection makes that safe.

## 4. Tighten zap request / receipt requirements

- Zap request: exactly one `a` tag, exactly one `p`; the `amount` tag SHOULD be REQUIRED. The seller checks it against the bolt11 amount.
- Seller MUST check `bolt11` `description_hash == sha256(description)`. Without it, a receipt's amount isn't tied to the zap request.
- Receipt `p` MUST equal the zap request `p`, and `P` (if present) MUST equal the zap request author.

## 5. Grant format

- Allow **multiple `e` tags** (one per receipt consumed). Split payments always need this. Update the example.
- Buyers MUST check: seal signature, `rumor.pubkey == seal.pubkey`, seal signer ∈ {`seller`, artist}, `p` == self,
  `a` == the track, `x` == the current `imeta` `x`.
- NIP-59 wraps are back-dated up to 2 days, so clients MUST query `kind:1059` with `since` ≥ 2 days back, not "now".

## 6. Price at which time?

Addressable events keep only the latest version on relays. The implementation uses the price in the latest track event
the seller has when it processes the receipt. Proposed: *"the seller uses the price in effect when the zap request was
created, if it has that version, otherwise the current price. Sellers MAY accept lower."*

## 7. Artist → seller key handoff (spec is silent)

The seller must hold every track key. The implementation stores each key NIP-44-sealed from the artist to the seller pubkey.
Suggest the spec either declares this out of scope or defines a handoff: a gift-wrapped `kind:3090` from the artist to the seller pubkey works.

## 8. Small clarifications

- `imeta` `m` is the MIME type of the **decrypted** content. `x` and Blossom's served type refer to the ciphertext
  (`application/octet-stream`).
- If the audio is replaced (new key, new `x`), sellers SHOULD keep old keys so earlier buyers can still request them.
  Grants always name the `x` they unlock.
- `zap` tag relay may be empty. Weight-0 entries receive nothing and are not counted.
- Price unit: `SAT` whole satoshis. Receipts are summed in msat.
