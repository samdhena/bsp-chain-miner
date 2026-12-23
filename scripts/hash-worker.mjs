// Worker-thread hasher for scripts/chain-miner.mjs.
// Splits nonce space by stride so GitHub Linux runners can use every core.

import { parentPort, workerData } from 'node:worker_threads';
import { hashHeader, headerParts, meetsTarget } from './chain-miner.mjs';

const stopFlag = workerData && workerData.stopFlag ? new Int32Array(workerData.stopFlag) : null;

function stopped() {
  return stopFlag ? Atomics.load(stopFlag, 0) !== 0 : false;
}

parentPort.on('message', (msg) => {
  if (!msg || msg.type !== 'job') return;
  const { prefix, suffix } = headerParts(msg.tmpl, msg.time);
  const shareTarget = msg.shareTarget || msg.blockTarget;
  const blockTarget = msg.blockTarget;
  const stride = Math.max(1, msg.stride || 1);
  const deadline = Number(msg.deadline) || (Date.now() + 1000);
  const checkEvery = 2048;
  let nonce = (msg.startNonce >>> 0);
  let hashes = 0;
  let lastNonce = nonce;

  while (Date.now() < deadline && !stopped()) {
    const hash = hashHeader(prefix, nonce, suffix);
    hashes++;
    lastNonce = nonce;
    if (meetsTarget(hash, shareTarget)) {
      const block = meetsTarget(hash, blockTarget);
      parentPort.postMessage({
        type: 'hit',
        jobId: msg.jobId,
        nonce,
        hash,
        time: msg.time,
        hashes,
        block,
      });
      hashes = 0;
      if (block) break;
    }
    nonce = (nonce + stride) >>> 0;
    if (hashes % checkEvery === 0 && (Date.now() >= deadline || stopped())) break;
  }

  parentPort.postMessage({
    type: 'done',
    jobId: msg.jobId,
    hashes,
    nonce: lastNonce,
  });
});
