# Hedgehog JS revocation bug repro

This repo now includes a headless integration test that drives the actual `index.html` in Chromium and shows the third-state update failure (`invalid full-rev data`), stemming from the receiver-hash/sender-key revocation leaf construction.

## Prereqs
- Nix with flakes enabled.

## Run
```
nix develop -c sh -c 'npm install && node repro.js'
```

What it does:
- Spins up `bitcoind` in regtest, mines funds.
- Serves `index.html` via `python -m http.server`.
- Uses `puppeteer-core` + Chromium to open Alice/Bob tabs, go through the real UI flow (fund, open channel, Bob sends, Alice sends back).
- The third update is rejected with the alert `invalid full-rev data (wrg pmg)`, demonstrating the revocation-preimage mismatch in the current JS.

Expected result: the command exits non-zero if the alert is not seen; otherwise prints the alert text and exits 0, confirming the bug.
