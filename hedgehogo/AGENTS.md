# Hedgehogo Plan

## Hedgehog mechanics (JS reference)
- Two-step state: `tx0` moves the funding output to a revocable connector taproot tree; `tx1` (after CSV) spends the connector to new balances. Each party builds its own connector address/tweaks, so their `tx0` hex/txids differ even for the same state.
- Revocation: each state adds new hash/preimage per party; conditional revocation lets the counterparty override the immediately previous state; full revocation (preimage) invalidates the state before that.
- Safety knobs: CSVs intended to be 2016 (currently 5/10 in demo); timeout path 4032; fixed fee placeholders (500 sats) and dust connector.
- Force close: broadcast `tx0`, wait CSV, broadcast `tx1`; watch older connector txids to publish revocation/penalty txs.
- Advanced: HTLC outputs added to `tx0/tx1` (taproot leaves preimage/timeout) to pay Lightning invoices via bolt11/NWC; inbound HTLC safety via secondary revocable wrappers is described but not implemented.

### Tx lifecycle (concrete walkthrough)
- Funding: on-chain P2TR whose only leaf is a 2-of-2 tapscript `[A CHECKSIG B CHECKSIGADD 2 EQUAL]`. Both parties hold funding outpoint `(funding_txid, vout, value)`.
- State N artifacts (never broadcast until close):
  - `tx0_N`: spends the funding outpoint to a revocable connector address with value `value - fee0` (demo hardcodes `fee0 = 500`). Each side derives its own connector taproot key; Bob’s and Alice’s `tx0_N` are not identical. The connector tree has three leaves:
    1) 2-of-2 spend: `[A CHECKSIG B CHECKSIGADD 2 EQUAL]` (lets both co-sign `tx1_N`).
    2) Hash revocation: `[RIPEMD160 rev_hash_N EQUALVERIFY counterparty CHECKSIG]` (lets counterparty take funds immediately if they know the preimage).
    3) Timelocked self-spend: `[CSV timeout_self DROP self CHECKSIG]` (lets the last sender recover after timeout_self, planned 4032).
  - `tx1_N`: spends the connector output after CSV (`timeout_main`, planned 2016) via leaf 1 and pays updated balances minus `fee1` (demo uses `fee1 = 500`). Outputs typically: `to A`, `to B`, plus optional HTLCs (advanced).
  - Optional `cond_revoke_N-1`: spends prior connector (state N-1) via leaf 1 but with the new distribution; signed by the new sender and co-signed by the new receiver. Used to override if old `tx0_{N-1}` hits chain.
  - Optional `full_revoke_N-2`: spends connector from state N-2 via leaf 2 (hash preimage) to sender’s key after `fee_penalty`. Punishes broadcasts older than N-1.

- Example numbers (regtest demo, Bob funded 10_000 sats):
  1) S0 (funding confirmed): Bob pays 10_000 sats to funding P2TR. Balances: A=0, B=10_000.
  2) S1 (Bob pushes to Alice):
     - `tx0_1` in Bob’s console: input funding (10_000), output connector (9_500).
     - `tx1_1` template: input connector (9_500) with CSV=5 (placeholder), outputs Alice=~9_000, Bob=~0 (fees absorbed). Bob provides `sig_1` (for `tx0_1` via leaf 1) and `sig_3` (for `tx1_1` via leaf 1 with CSV).
     - Alice verifies, co-signs (`sig_2`, `sig_4`), stores `tx0_1`, `tx1_1`, and watchlist entry: if `tx0_1` appears, wait CSV then broadcast `tx1_1`. Balances now A=10_000, B=0 off-chain.
  3) S2 (Alice sends 2_000 back):
     - Alice prepends new revocation hash, builds connector2, and `tx0_2` (same funding spend → connector2).
     - `tx1_2` spends connector2 to Alice=~7_500, Bob=~2_000 (fees deducted).
     - Conditional revocation: Alice signs `cond_revoke_1` that spends connector1 (from S1) to the S2 distribution; Bob co-signs on receipt. Full revocation: Alice reveals preimage for S0 hash so Bob can sweep connector0 instantly if S0 ever appears.
     - Bob verifies `sig_1/3`, then co-signs (`sig_2/4`), stores `tx0_2/tx1_2`, adds watch: if connector1 txid seen, publish `cond_revoke_1`; if connector0 txid seen, publish `full_revoke_0`. Balances now A=7_500, B=2_000 off-chain.
  4) Later states repeat: the new sender overwrites their last-send state if needed, rotates revocation hashes, and issues conditional/full revocations to cover prior connectors.

- Force close paths:
  - Honest latest close: party broadcasts `tx0_N`, waits `timeout_main` CSV, then broadcasts `tx1_N`.
  - Counterparty broadcasts stale `tx0_{N-1}`: receiver broadcasts `cond_revoke_{N-1}` (uses leaf 1 with both sigs) to enforce latest distribution without waiting.
  - Counterparty broadcasts older `tx0_{N-2}`: receiver uses `full_revoke_{N-2}` via leaf 2 (hash preimage) to take funds immediately.
  - If no revocation available and sender disappears, timelocked self-spend leaf lets the original sender recover after `timeout_self`.

## Go package blueprint (btcd/lnd ecosystem)
- Packages: `hedgehogo` root with subpackages `channel` (state machine), `scripts` (taproot leaves/builders), `htlc` (optional Lightning add-ons), `rpc/harness` (regtest utilities). Go module `hedgehogo`.
- Data types: `ChannelState` struct holding funding UTXO, participant keys, balances, revocation secrets/hashes, connector history, latest force-close txs, watchlist. Use `lntypes.Preimage`/`Hash`, `secp256k1` + `schnorr` (btcd) keys/sigs.
- Script helpers: builders for revocation leaves, connector taptrees, HTLC leaves; wrappers around `txscript` taproot functions (`TapLeaf`, control blocks, address derivation).
- Tx factory: functions to create/sign `tx0`, `tx1`, timeout/penalty (conditional + full revocation), HTLC spends. Use `wire.MsgTx`, `txscript.CalcTaprootSignatureHash`, `schnorr.Sign`.
- State transitions:
  - `OpenChannel` (unilateral/cooperative) → channel id + shareable blob for counterparty.
  - `SendUpdate` (optionally with HTLCs) → main sigs + revocation artifacts (+ optional HTLC preimage).
  - `AcceptUpdate` validates sigs, produces cosigs, records watch txs, updates balances/flags.
  - `ForceClose` emits publishable `tx0/tx1`; `HandleSeenTxid` reacts to old-state broadcasts with revocation/penalty txs.
- Parameters: configurable CSVs (default 2016/4032), fee-rate aware change handling, dust checks, network selection (regtest default).
- API surface: typed structs for exchange blobs (JSON), explicit error returns; no interactive prompts.
- Tests/harness: unit tests for scripts/sighashes; golden vectors from JS demo; regtest integration via `btcd/rpctest` or bitcoind RPC to broadcast `tx0/tx1`, exercise CSV/revocation paths; sample Alice/Bob flow.
- Lightning add-on: use lnd `zpay32` to parse invoices, optional NWC/lightning-gateway hooks; inbound HTLC revocation wrappers as later milestone.

## Regtest hands-on plan
- Spin up `bitcoind` or `btcd` in regtest; fund two keys; derive taproot addrs via Go helpers.
- Replay JS flow locally (two browser tabs) to capture sample update blobs/tx hex for test fixtures.
- With Go harness: broadcast `tx0`, wait CSV, broadcast `tx1`; simulate old-state broadcast to verify conditional/full revocation spends.
- Extend harness with HTLC payment against dummy invoice (advanced flow) once core state machine is stable.
