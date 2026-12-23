# bsp-chain-miner

Standalone GitHub Actions scheduled miner for the ₿ Signal Chain (`https://bitcoinsignalprocessing.com`).

Runs every 10 minutes (`*/10 * * * *`) and supports manual runs via **Actions → chain-miner → Run workflow**.

## Setup
Add the repository secret `CHAIN_MINER_ADDR` (40-character hex Signal Chain wallet address) under **Settings → Secrets and variables → Actions**. Until set, runs log a skip and exit `0`.