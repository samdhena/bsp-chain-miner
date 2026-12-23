# bsp-chain-miner

Standalone GitHub Actions scheduled miners for the ₿ Signal Chain (`https://bitcoinsignalprocessing.com`).

Runs 4 staggered 45-second miners every 10 minutes (checking in roughly every 2–3 minutes) and supports manual runs via **Actions → Run workflow**:

| Workflow | Schedule (minute marks) | Repository Secret |
| --- | --- | --- |
| `chain-miner` | `:00, :10, :20, :30, :40, :50` | `CHAIN_MINER_ADDR` |
| `chain-miner-2` | `:02, :12, :22, :32, :42, :52` | `CHAIN_MINER_ADDR_2` |
| `chain-miner-3` | `:05, :15, :25, :35, :45, :55` | `CHAIN_MINER_ADDR_3` |
| `chain-miner-4` | `:07, :17, :27, :37, :47, :57` | `CHAIN_MINER_ADDR_4` |

## Setup
Add each 40-character hex Signal Chain wallet address under **Settings → Secrets and variables → Actions**. Any miner whose secret is unset logs a skip and exits `0`.