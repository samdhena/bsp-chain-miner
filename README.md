# bsp-chain-miner

Standalone GitHub Actions scheduled miners for the ₿ Signal Chain (`https://bitcoinsignalprocessing.com`).

Runs 4 staggered miners every 10 minutes (checking in roughly every 2–3 minutes) and supports manual runs via **Actions → Run workflow**. Each run hashes for up to 8 minutes, including at normal difficulty (~1,024), then stops with a clear reason such as `time-limit` or `block-found`.

The miners default to **pool** mode so they stay compatible with the Signal Chain worker after [btc-merge PR #281](https://github.com/samdhena/btc-merge/pull/281): each run requests a pool template (`solo: false`), hashes against the share target, and submits `{ shares }`. A share that also meets the block target is accepted as the pool block. `CHAIN_MINER_MODE=solo` remains available for a member wallet that should keep the whole coinbase.

| Workflow | Schedule (minute marks) | Repository Secret |
| --- | --- | --- |
| `chain-miner` | `:00, :10, :20, :30, :40, :50` | `CHAIN_MINER_ADDR` |
| `chain-miner-2` | `:02, :12, :22, :32, :42, :52` | `CHAIN_MINER_ADDR_2` |
| `chain-miner-3` | `:05, :15, :25, :35, :45, :55` | `CHAIN_MINER_ADDR_3` |
| `chain-miner-4` | `:07, :17, :27, :37, :47, :57` | `CHAIN_MINER_ADDR_4` |

The miner fetches a template at startup and refreshes the chain tip about every 45 seconds so stale work is dropped without polling the site API in a tight loop. Hashing uses worker threads when the runner has more than one core.

Pool shares are submitted in batches of 10 (`CHAIN_MINER_SHARE_BATCH`, max 60). A hash that also meets the block target is submitted alone first. If that submit times out or returns a non-success response, the miner checks `GET /api/score` (and the chain page for that height) and counts the block when the tip hash or coinbase wallet matches. Stale share responses drop the old shares, load a fresh template, and back off instead of retrying the same work. Each share batch logs accepted, rejected, and failed counts; every non-success API response logs status and reason without wallet secrets.

## Setup
Add each 40-character hex Signal Chain **member** wallet address under **Settings → Secrets and variables → Actions**. Pool templates credit shares to that member wallet; the pool payout address (`9001…9001`) is not a valid miner secret. Miners 2–4 pass `CHAIN_MINER_ADDR` as `CHAIN_MINER_FALLBACK_ADDR`, so a staggered miner whose own secret is empty or set to the pool payout address mines as the primary member wallet and logs `fallback_addr_used=1`. If both the primary and fallback addresses are missing or equal to the pool payout address, the run exits with `pool-worker-required`. Any miner whose secret is unset and has no fallback logs a skip and exits `0`.

## Local dry-run
```bash
CHAIN_MINER_ADDR=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
CHAIN_MINER_DRY_RUN=1 \
CHAIN_MINER_MAX_MS=3000 \
node scripts/chain-miner.mjs
```

This hashes a synthetic normal-difficulty pool template and does not call the production API. Set `CHAIN_MINER_MODE=solo` only when you want a local solo dry-run.
