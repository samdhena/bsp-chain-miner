# bsp-chain-miner

Standalone GitHub Actions scheduled miners for the ₿ Signal Chain (`https://bitcoinsignalprocessing.com`).

Runs 4 staggered miners every 10 minutes (checking in roughly every 2–3 minutes) and supports manual runs via **Actions → Run workflow**. Each run hashes for up to 8 minutes, including at normal difficulty (~1,024), then stops with a clear reason such as `time-limit` or `block-found`.

| Workflow | Schedule (minute marks) | Repository Secret |
| --- | --- | --- |
| `chain-miner` | `:00, :10, :20, :30, :40, :50` | `CHAIN_MINER_ADDR` |
| `chain-miner-2` | `:02, :12, :22, :32, :42, :52` | `CHAIN_MINER_ADDR_2` |
| `chain-miner-3` | `:05, :15, :25, :35, :45, :55` | `CHAIN_MINER_ADDR_3` |
| `chain-miner-4` | `:07, :17, :27, :37, :47, :57` | `CHAIN_MINER_ADDR_4` |

The miner fetches a template at startup and refreshes the chain tip about every 45 seconds so stale work is dropped without polling the site API in a tight loop. Hashing uses worker threads when the runner has more than one core.

## Setup
Add each 40-character hex Signal Chain wallet address under **Settings → Secrets and variables → Actions**. Any miner whose secret is unset logs a skip and exits `0`.

## Local dry-run
```bash
CHAIN_MINER_ADDR=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
CHAIN_MINER_DRY_RUN=1 \
CHAIN_MINER_MAX_MS=3000 \
node scripts/chain-miner.mjs
```

This hashes a synthetic normal-difficulty template and does not call the production API.
