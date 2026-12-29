#!/usr/bin/env node
// Scheduled ₿ Signal Chain miner for GitHub Actions (and local runs).
//
// Uses the same proof-of-work as worker/chain.js: double SHA-256 of the canonical
// (sorted-key, no-whitespace) JSON header, compared as lowercase hex against the
// template target. Solo solutions go back as POST /api/score { mine }; pool work
// goes back as { shares }. Zero npm dependencies — Node crypto + fetch only.
//
//   CHAIN_MINER_ADDR         required 40-char hex member wallet (unset → exit 0)
//   CHAIN_MINER_FALLBACK_ADDR  pool-mode fallback member wallet when ADDR is empty or the pool payout address
//   CHAIN_MINER_URL          default https://bitcoinsignalprocessing.com
//   CHAIN_MINER_MODE         pool (default) or solo
//   CHAIN_MINER_MAX_MS       runtime budget, default 480000 (8 minutes)
//   CHAIN_MINER_MAX_BLOCKS   blocks per run, default 1
//   CHAIN_MINER_IDLE_ONLY    if true, mine only while the 20-minute min-difficulty rule is active
//   CHAIN_MINER_REFRESH_MS   tip/template refresh interval, default 45000
//   CHAIN_MINER_WORKERS      hash worker threads, default = CPU count (capped at 8)
//   CHAIN_MINER_SHARE_BATCH  pool shares per POST, default 10 (server max 60)
//   CHAIN_MINER_DRY_RUN      if true, hash a synthetic normal-diff template and skip the site API

import crypto from 'node:crypto';
import os from 'node:os';
import { Worker, isMainThread } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

export const ADDR_RE = /^[0-9a-fA-F]{40}$/;
export const POOL_ADDR = '9001' + '0'.repeat(32) + '9001';
export const DEFAULT_URL = 'https://bitcoinsignalprocessing.com';
export const DEFAULT_MODE = 'pool';
export const DEFAULT_MAX_MS = 480000;
export const DEFAULT_MAX_BLOCKS = 1;
export const DEFAULT_REFRESH_MS = 45000;
export const MAX_TARGET = '0000ffff' + '0'.repeat(56);
export const NORMAL_TARGET = '0000003f' + 'f'.repeat(56);
export const SHARE_TARGET = '00001' + 'f'.repeat(59);
export const SHARE_BATCH = 10;
export const MAX_SHARE_BATCH = 60;
export const MAX_WORKERS = 8;
export const DEFAULT_REQUEST_TIMEOUT_MS = 20000;
export const DEFAULT_STALE_BACKOFF_MS = 400;
export const DEFAULT_STALE_BACKOFF_CAP_MS = 8000;

export function canon(o) {
  if (o === null || typeof o !== 'object') return JSON.stringify(o);
  if (Array.isArray(o)) return '[' + o.map(canon).join(',') + ']';
  return '{' + Object.keys(o).sort().map((k) => JSON.stringify(k) + ':' + canon(o[k])).join(',') + '}';
}

export function sha256dHex(text) {
  const first = crypto.createHash('sha256').update(text, 'utf8').digest();
  return crypto.createHash('sha256').update(first).digest('hex');
}

export function headerHash(h) {
  return sha256dHex(canon(h));
}

export function headerParts(tmpl, time) {
  const v = tmpl && tmpl.v ? tmpl.v : 1;
  return {
    prefix: '{"height":' + JSON.stringify(tmpl.height)
      + ',"merkle":' + JSON.stringify(tmpl.merkle)
      + ',"miner":' + JSON.stringify(tmpl.miner)
      + ',"nonce":',
    suffix: ',"prev":' + JSON.stringify(tmpl.prev)
      + ',"target":' + JSON.stringify(tmpl.target)
      + ',"time":' + JSON.stringify(time)
      + ',"tmpl":' + JSON.stringify(tmpl.tmpl)
      + ',"v":' + JSON.stringify(v)
      + '}',
  };
}

export function hashHeader(prefix, nonce, suffix) {
  return sha256dHex(prefix + nonce + suffix);
}

export function meetsTarget(hash, target) {
  return typeof hash === 'string' && typeof target === 'string' && hash <= target;
}

export function maskAddr(addr) {
  const a = String(addr || '');
  return a.length >= 8 ? a.slice(0, 8) + '…' : a ? '…' : '';
}

export function parseBool(value, fallback = false) {
  if (value == null || value === '') return fallback;
  const s = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

export function parsePositiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.trunc(n);
}

export function defaultWorkerCount() {
  const n = typeof os.availableParallelism === 'function' ? os.availableParallelism() : (os.cpus() || []).length;
  return Math.max(1, Math.min(MAX_WORKERS, n || 1));
}

export function expectedHashes(target) {
  const hex = String(target || '');
  if (!/^[0-9a-f]{64}$/.test(hex)) return Number.POSITIVE_INFINITY;
  const t = BigInt('0x' + hex);
  if (t <= 0n) return Number.POSITIVE_INFINITY;
  const n = (1n << 256n) / (t + 1n);
  return n > BigInt(Number.MAX_SAFE_INTEGER) ? Number.POSITIVE_INFINITY : Number(n);
}

export function isMinDiff(template) {
  if (!template) return false;
  if (template.min === true) return true;
  return String(template.target || '') === MAX_TARGET;
}

export function shouldMine(template, { idleOnly } = {}) {
  if (!template || !template.target) return { ok: false, reason: 'no-template' };
  if (isMinDiff(template)) return { ok: true, reason: 'min-diff' };
  if (idleOnly) return { ok: false, reason: 'idle-only' };
  return { ok: true, reason: 'normal-diff' };
}

export function buildHeader(tmpl, nonce, time) {
  return {
    v: tmpl.v || 1,
    height: tmpl.height,
    prev: tmpl.prev,
    merkle: tmpl.merkle,
    time,
    tmpl: tmpl.tmpl,
    target: tmpl.target,
    nonce,
    miner: tmpl.miner,
  };
}

export function isPoolAddr(addr) {
  return String(addr || '').toLowerCase() === POOL_ADDR;
}

export function isMemberAddr(addr) {
  const a = String(addr || '').trim();
  return ADDR_RE.test(a) && !isPoolAddr(a);
}

export function readConfig(env = process.env) {
  const rawAddr = env.CHAIN_MINER_ADDR == null ? '' : String(env.CHAIN_MINER_ADDR).trim();
  const rawFallback = env.CHAIN_MINER_FALLBACK_ADDR == null ? '' : String(env.CHAIN_MINER_FALLBACK_ADDR).trim();
  const modeRaw = String(env.CHAIN_MINER_MODE || DEFAULT_MODE).trim().toLowerCase();
  const mode = modeRaw === 'solo' ? 'solo' : 'pool';
  const url = String(env.CHAIN_MINER_URL || DEFAULT_URL).replace(/\/+$/, '') || DEFAULT_URL;
  return {
    addr: rawAddr,
    fallbackAddr: rawFallback,
    missingAddr: rawAddr === '',
    invalidAddr: rawAddr !== '' && !ADDR_RE.test(rawAddr),
    url,
    mode,
    maxMs: parsePositiveInt(env.CHAIN_MINER_MAX_MS, DEFAULT_MAX_MS),
    maxBlocks: parsePositiveInt(env.CHAIN_MINER_MAX_BLOCKS, DEFAULT_MAX_BLOCKS),
    idleOnly: parseBool(env.CHAIN_MINER_IDLE_ONLY, false),
    refreshMs: parsePositiveInt(env.CHAIN_MINER_REFRESH_MS, DEFAULT_REFRESH_MS),
    workers: parsePositiveInt(env.CHAIN_MINER_WORKERS, defaultWorkerCount()),
    shareBatch: Math.min(MAX_SHARE_BATCH, parsePositiveInt(env.CHAIN_MINER_SHARE_BATCH, SHARE_BATCH)),
    requestTimeoutMs: parsePositiveInt(env.CHAIN_MINER_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS),
    dryRun: parseBool(env.CHAIN_MINER_DRY_RUN, false),
  };
}

export function resolveMinerAddr(cfg) {
  const primary = String(cfg.addr || '').trim();
  const fallback = String(cfg.fallbackAddr || '').trim();
  const primaryMember = isMemberAddr(primary);
  if (primaryMember) {
    return { addr: primary.toLowerCase(), fallbackUsed: false };
  }
  const canFallback = cfg.mode === 'pool' && (primary === '' || isPoolAddr(primary));
  if (canFallback && isMemberAddr(fallback)) {
    return { addr: fallback.toLowerCase(), fallbackUsed: true };
  }
  if (primary === '' && fallback === '') {
    return { skip: true, reason: 'CHAIN_MINER_ADDR-unset' };
  }
  if (primary !== '' && !ADDR_RE.test(primary) && !(canFallback && fallback !== '')) {
    return { invalid: true, reason: 'CHAIN_MINER_ADDR-invalid' };
  }
  if (cfg.mode === 'pool' && (primary === '' || isPoolAddr(primary) || isPoolAddr(fallback) || fallback === '')) {
    return { invalid: true, reason: 'pool-worker-required' };
  }
  if (isPoolAddr(primary)) {
    return { invalid: true, reason: 'pool-worker-required' };
  }
  return { invalid: true, reason: 'CHAIN_MINER_ADDR-invalid' };
}

export function logLine(fields) {
  const parts = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => k + '=' + v);
  console.log('chain-miner ' + parts.join(' '));
}

export function safeReason(value) {
  let s = String(value == null ? '' : value);
  s = s.replace(/[0-9a-fA-F]{40}/g, (m) => m.slice(0, 8) + '…');
  s = s.replace(/[^a-zA-Z0-9._:…-]+/g, '-').replace(/^-+|-+$/g, '');
  return s.slice(0, 80) || 'unknown';
}

export function logApiFailure({ op, status, reason }) {
  logLine({
    apiFail: 1,
    op: op || 'request',
    status: status == null ? 0 : status,
    reason: safeReason(reason),
  });
}

function sleepMs(ms, sleepImpl) {
  const wait = Math.max(0, Number(ms) || 0);
  if (typeof sleepImpl === 'function') return Promise.resolve(sleepImpl(wait));
  return new Promise((resolve) => setTimeout(resolve, wait));
}

function requestSignal(timeoutMs) {
  const ms = Math.max(1, Number(timeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  const ac = new AbortController();
  setTimeout(() => ac.abort(), ms).unref?.();
  return ac.signal;
}

function failureReason(err, fallback) {
  if (!err) return fallback || 'request-failed';
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'timeout';
  return safeReason(err.message || fallback || 'network-error');
}

function nowMs() {
  return Date.now();
}

export function formatRate(hashes, elapsedMs) {
  const secs = Math.max(0.001, (Number(elapsedMs) || 0) / 1000);
  return Math.max(0, Math.round((Number(hashes) || 0) / secs));
}

export function measureHashRate(sampleMs = 80) {
  const tmpl = {
    v: 2,
    height: 1,
    prev: 'a'.repeat(64),
    merkle: 'b'.repeat(64),
    tmpl: '2026-01-01T00:00:00.000Z',
    target: MAX_TARGET,
    miner: 'c'.repeat(40),
  };
  const time = '2026-01-01T00:00:01.000Z';
  const { prefix, suffix } = headerParts(tmpl, time);
  const t0 = nowMs();
  let hashes = 0;
  while (nowMs() - t0 < sampleMs) {
    hashHeader(prefix, hashes, suffix);
    hashes++;
  }
  const elapsed = Math.max(1, nowMs() - t0);
  return Math.max(1, Math.round(hashes / (elapsed / 1000)));
}

export function mineNonce(tmpl, target, { deadline, startNonce = 0, stride = 1, time, checkEvery = 2048 } = {}) {
  const stamp = time || new Date().toISOString();
  const { prefix, suffix } = headerParts(tmpl, stamp);
  let nonce = startNonce >>> 0;
  const step = Math.max(1, stride || 1);
  let hashes = 0;
  const until = Number.isFinite(deadline) ? deadline : nowMs() + DEFAULT_MAX_MS;
  while (nowMs() < until) {
    const hash = hashHeader(prefix, nonce, suffix);
    hashes++;
    if (meetsTarget(hash, target)) return { found: true, nonce, hash, time: stamp, hashes };
    nonce = (nonce + step) >>> 0;
    if (hashes % checkEvery === 0 && nowMs() >= until) break;
  }
  return { found: false, nonce, time: stamp, hashes };
}

async function readJson(res) {
  try { return await res.json(); } catch (_) { return null; }
}

function classifyResponse(status, json, errorReason) {
  const rateLimited = status === 429;
  const httpOk = status >= 200 && status < 300;
  const bodyOk = json && typeof json === 'object' ? json.ok !== false : false;
  const success = !errorReason && httpOk && !rateLimited && (json == null ? false : bodyOk || json.ok === undefined);
  let reason = errorReason || '';
  if (!reason && rateLimited) reason = (json && json.reason) || 'rate-limited';
  if (!reason && json && json.reason) reason = json.reason;
  if (!reason && !httpOk) reason = 'http-' + status;
  if (!reason && json == null) reason = 'invalid-json';
  if (!reason && json && json.ok === false) reason = 'rejected';
  return {
    status: status || 0,
    json,
    rateLimited,
    success: !!success && !rateLimited,
    reason: reason ? safeReason(reason) : '',
    error: !!errorReason,
  };
}

async function postScore(url, body, fetchImpl, timeoutMs) {
  try {
    const res = await fetchImpl(url.replace(/\/+$/, '') + '/api/score', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: requestSignal(timeoutMs),
    });
    const json = await readJson(res);
    return classifyResponse(res.status, json, '');
  } catch (e) {
    return classifyResponse(0, null, failureReason(e, 'network-error'));
  }
}

async function getScore(url, fetchImpl, timeoutMs) {
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: requestSignal(timeoutMs),
    });
    const json = await readJson(res);
    return { res, json, classified: classifyResponse(res.status, json, '') };
  } catch (e) {
    return { res: null, json: null, classified: classifyResponse(0, null, failureReason(e, 'network-error')) };
  }
}

export async function fetchTemplate(cfg, fetchImpl = fetch) {
  const body = { template: { addr: cfg.addr.toLowerCase(), solo: cfg.mode === 'solo' } };
  return postScore(cfg.url, body, fetchImpl, cfg.requestTimeoutMs);
}

export async function fetchTip(cfg, fetchImpl = fetch) {
  const got = await getScore(cfg.url.replace(/\/+$/, '') + '/api/score', fetchImpl, cfg.requestTimeoutMs);
  const chain = got.json && got.json.memoryChain;
  if (!chain) {
    return {
      status: got.classified.status,
      tip: null,
      rateLimited: got.classified.rateLimited,
      success: false,
      reason: got.classified.reason || 'no-tip',
      error: got.classified.error,
    };
  }
  return {
    status: got.classified.status,
    rateLimited: got.classified.rateLimited,
    success: got.classified.status >= 200 && got.classified.status < 300 && !got.classified.rateLimited,
    reason: got.classified.reason,
    error: got.classified.error,
    tip: {
      height: chain.height,
      head: chain.head,
      target: chain.target,
      difficulty: chain.difficulty,
    },
  };
}

export async function fetchBlockAt(cfg, height, fetchImpl = fetch) {
  const from = Math.max(0, Number(height) || 0);
  const got = await getScore(
    cfg.url.replace(/\/+$/, '') + '/api/score?chain=1&from=' + encodeURIComponent(from),
    fetchImpl,
    cfg.requestTimeoutMs,
  );
  const blocks = got.json && Array.isArray(got.json.blocks) ? got.json.blocks : [];
  const block = blocks.find((b) => b && b.header && Number(b.header.height) === Number(height)) || null;
  return {
    status: got.classified.status,
    rateLimited: got.classified.rateLimited,
    success: !!block && got.classified.status >= 200 && got.classified.status < 300,
    reason: block ? '' : (got.classified.reason || 'no-block'),
    error: got.classified.error,
    block,
  };
}

export function blockMatchesSolution(block, { hash, addr, height } = {}) {
  if (!block) return false;
  if (height != null && block.header && Number(block.header.height) !== Number(height)) return false;
  if (hash && block.hash && String(block.hash).toLowerCase() === String(hash).toLowerCase()) return true;
  const wallet = String(addr || '').toLowerCase();
  if (!wallet) return false;
  const miner = block.header && String(block.header.miner || '').toLowerCase();
  const worker = block.txs && block.txs[0] && String(block.txs[0].worker || '').toLowerCase();
  return miner === wallet || worker === wallet;
}

export async function confirmBlockOnChain(cfg, sol, fetchImpl = fetch) {
  const tipGot = await fetchTip(cfg, fetchImpl);
  if (tipGot.tip && sol && sol.hash && Number(tipGot.tip.height) === Number(sol.height)
    && String(tipGot.tip.head || '').toLowerCase() === String(sol.hash).toLowerCase()) {
    return { won: true, via: 'tip', tip: tipGot.tip };
  }
  if (sol && sol.height != null) {
    const blockGot = await fetchBlockAt(cfg, sol.height, fetchImpl);
    if (blockMatchesSolution(blockGot.block, { hash: sol.hash, addr: cfg.addr, height: sol.height })) {
      return { won: true, via: 'block', tip: tipGot.tip, block: blockGot.block };
    }
    if (tipGot.tip && Number(tipGot.tip.height) > Number(sol.height) && sol.hash
      && String(tipGot.tip.head || '').toLowerCase() === String(sol.hash).toLowerCase()) {
      return { won: true, via: 'tip', tip: tipGot.tip };
    }
  }
  return { won: false, tip: tipGot.tip, tipGot };
}

export async function submitMine(cfg, sol, fetchImpl = fetch) {
  return postScore(cfg.url, { mine: { id: sol.id, nonce: sol.nonce, time: sol.time } }, fetchImpl, cfg.requestTimeoutMs);
}

export async function submitShares(cfg, shares, fetchImpl = fetch) {
  return postScore(cfg.url, { shares }, fetchImpl, cfg.requestTimeoutMs);
}

function summary(state) {
  logLine({
    done: 1,
    mode: state.mode,
    height: state.height,
    min: state.minDiff ? 1 : 0,
    difficulty: state.difficulty,
    hashes: state.hashes,
    hps: formatRate(state.hashes, state.elapsedMs),
    elapsedMs: state.elapsedMs,
    blocks: state.blocks,
    shares: state.shares,
    api: state.apiCalls,
    workers: state.workers,
    stop: state.stop,
  });
}

function dryTemplate(cfg) {
  const stamp = new Date().toISOString();
  return {
    id: 'dryrun0000000001',
    v: 2,
    height: 1,
    prev: '0'.repeat(64),
    merkle: '1'.repeat(64),
    tmpl: stamp,
    target: NORMAL_TARGET,
    min: false,
    miner: cfg.addr,
    difficulty: 1023.984,
    share: cfg.mode === 'pool' ? SHARE_TARGET : null,
    pool: cfg.mode === 'pool',
  };
}

function tipChanged(tmpl, tip) {
  if (!tmpl || !tip) return false;
  if (tip.head && tmpl.prev && tip.head !== tmpl.prev) return true;
  if (tip.height != null && tmpl.height != null && Number(tip.height) + 1 !== Number(tmpl.height)) return true;
  return false;
}

class HashPool {
  constructor(size) {
    this.size = Math.max(1, size || 1);
    this.workers = [];
    this.stopFlag = new SharedArrayBuffer(4);
    this.stopView = new Int32Array(this.stopFlag);
    this.jobId = 0;
    this.mode = this.size > 1 ? 'threads' : 'inline';
  }

  async start() {
    if (this.mode !== 'threads') return;
    try {
      for (let i = 0; i < this.size; i++) {
        const worker = new Worker(new URL('./hash-worker.mjs', import.meta.url), {
          workerData: { stopFlag: this.stopFlag },
        });
        this.workers.push(worker);
      }
    } catch (e) {
      await this.close();
      this.mode = 'inline';
      this.size = 1;
      logLine({ workers: 1, fallback: 'inline', reason: String((e && e.message) || e).slice(0, 80) });
    }
  }

  halt() {
    Atomics.store(this.stopView, 0, 1);
  }

  async mine(tmpl, { shareTarget, blockTarget, deadline, time, onHit }) {
    Atomics.store(this.stopView, 0, 0);
    const startNonce = crypto.randomBytes(4).readUInt32BE(0);
    if (this.mode !== 'threads') {
      return this.mineInline(tmpl, { shareTarget, blockTarget, deadline, time, startNonce, onHit });
    }
    const jobId = ++this.jobId;
    let hashes = 0;
    let pending = this.workers.length;
    const hits = [];
    return await new Promise((resolve, reject) => {
      const finish = () => resolve({ hashes, hits, startNonce });
      this.workers.forEach((worker, i) => {
        const onMessage = (msg) => {
          if (!msg || msg.jobId !== jobId) return;
          if (msg.type === 'hit') {
            hashes += msg.hashes || 0;
            hits.push(msg);
            if (onHit) onHit(msg);
            if (msg.block) this.halt();
          } else if (msg.type === 'done') {
            hashes += msg.hashes || 0;
            pending--;
            worker.off('message', onMessage);
            worker.off('error', onError);
            if (pending <= 0) finish();
          }
        };
        const onError = (err) => {
          worker.off('message', onMessage);
          reject(err);
        };
        worker.on('message', onMessage);
        worker.on('error', onError);
        worker.postMessage({
          type: 'job',
          jobId,
          tmpl,
          shareTarget,
          blockTarget,
          startNonce: (startNonce + i) >>> 0,
          stride: this.workers.length,
          time,
          deadline,
        });
      });
    });
  }

  mineInline(tmpl, { shareTarget, blockTarget, deadline, time, startNonce, onHit }) {
    const stamp = time;
    const { prefix, suffix } = headerParts(tmpl, stamp);
    let nonce = startNonce >>> 0;
    let hashes = 0;
    let total = 0;
    const hits = [];
    while (nowMs() < deadline && Atomics.load(this.stopView, 0) === 0) {
      const hash = hashHeader(prefix, nonce, suffix);
      hashes++;
      if (meetsTarget(hash, shareTarget)) {
        const block = meetsTarget(hash, blockTarget);
        const hit = { type: 'hit', nonce, hash, time: stamp, hashes, block };
        hits.push(hit);
        if (onHit) onHit(hit);
        total += hashes;
        hashes = 0;
        if (block) break;
      }
      nonce = (nonce + 1) >>> 0;
    }
    return { hashes: total + hashes, hits, startNonce };
  }

  async close() {
    this.halt();
    const workers = this.workers.splice(0);
    await Promise.all(workers.map((w) => w.terminate().catch(() => {})));
  }
}

export async function runMiner(cfg, opts = {}) {
  const fetchImpl = opts.fetch || fetch;
  const started = nowMs();
  const deadline = started + cfg.maxMs;
  const refreshMs = Math.max(1000, cfg.refreshMs || DEFAULT_REFRESH_MS);
  const logEveryMs = opts.logEveryMs == null ? 15000 : opts.logEveryMs;
  const shareBatch = Math.max(1, Math.min(MAX_SHARE_BATCH, cfg.shareBatch || SHARE_BATCH));
  const staleBackoffMs = opts.staleBackoffMs == null ? DEFAULT_STALE_BACKOFF_MS : Math.max(0, Number(opts.staleBackoffMs) || 0);
  const staleBackoffCapMs = opts.staleBackoffCapMs == null ? DEFAULT_STALE_BACKOFF_CAP_MS : Math.max(0, Number(opts.staleBackoffCapMs) || 0);
  const state = {
    mode: cfg.mode,
    height: '',
    minDiff: false,
    difficulty: '',
    hashes: 0,
    elapsedMs: 0,
    blocks: 0,
    shares: 0,
    apiCalls: 0,
    workers: 1,
    stop: 'ok',
    exitCode: 0,
  };

  const pool = new HashPool(opts.workers || cfg.workers || 1);
  await pool.start();
  state.workers = pool.size;

  logLine({
    start: 1,
    mode: cfg.mode,
    addr: maskAddr(cfg.addr),
    url: cfg.dryRun ? 'dry-run' : cfg.url,
    maxMs: cfg.maxMs,
    maxBlocks: cfg.maxBlocks,
    idleOnly: cfg.idleOnly ? 1 : 0,
    refreshMs,
    shareBatch,
    workers: state.workers,
    dryRun: cfg.dryRun ? 1 : 0,
  });

  const pendingShares = [];
  let lastProgress = started;
  let tmpl = null;
  let lastRefresh = 0;
  let staleAttempt = 0;

  const noteHashes = (n) => {
    state.hashes += n || 0;
    const now = nowMs();
    if (logEveryMs > 0 && now - lastProgress >= logEveryMs) {
      lastProgress = now;
      logLine({
        progress: 1,
        hashes: state.hashes,
        hps: formatRate(state.hashes, now - started),
        elapsedMs: now - started,
        height: state.height,
        shares: state.shares,
        blocks: state.blocks,
      });
    }
  };

  const applyTemplate = (next) => {
    tmpl = next;
    state.height = tmpl.height;
    state.minDiff = isMinDiff(tmpl);
    state.difficulty = tmpl.difficulty != null ? tmpl.difficulty : '';
    lastRefresh = nowMs();
    logLine({
      template: 1,
      height: tmpl.height,
      min: state.minDiff ? 1 : 0,
      difficulty: state.difficulty,
      target: String(tmpl.target || '').slice(0, 12),
      share: tmpl.share ? String(tmpl.share).slice(0, 12) : '',
    });
  };

  const dropStaleShares = () => {
    const dropped = pendingShares.length;
    pendingShares.length = 0;
    return dropped;
  };

  const backoffAfterStale = async () => {
    const wait = Math.min(staleBackoffCapMs, staleBackoffMs * (2 ** staleAttempt));
    staleAttempt++;
    if (wait > 0 && nowMs() < deadline) {
      logLine({ backoffMs: wait, reason: 'stale', attempt: staleAttempt });
      await sleepMs(Math.min(wait, Math.max(0, deadline - nowMs())), opts.sleep);
    }
  };

  const noteSuccess = () => {
    staleAttempt = 0;
  };

  const loadTemplate = async () => {
    if (cfg.dryRun) {
      applyTemplate(dryTemplate(cfg));
      return true;
    }
    state.apiCalls++;
    const got = await fetchTemplate(cfg, fetchImpl);
    if (!got.success || got.rateLimited) {
      logApiFailure({ op: 'template', status: got.status, reason: got.reason || (got.rateLimited ? 'rate-limited' : 'no-template') });
    }
    if (got.rateLimited) {
      state.stop = 'rate-limited';
      return false;
    }
    const next = got.json && got.json.template;
    if (!next || !next.id) {
      state.stop = got.json && got.json.reason ? safeReason(got.json.reason) : (got.reason || 'no-template');
      state.exitCode = got.status >= 500 || got.error ? 1 : 0;
      return false;
    }
    if (cfg.mode === 'pool' && next.pool !== true) {
      state.stop = 'not-pool-template';
      state.exitCode = 1;
      return false;
    }
    applyTemplate(next);
    return true;
  };

  const refreshWork = async ({ forceTemplate = false } = {}) => {
    if (cfg.dryRun) {
      lastRefresh = nowMs();
      logLine({ refresh: 1, tip: 'dry-run' });
      return true;
    }
    if (!forceTemplate && tmpl) {
      state.apiCalls++;
      const tipGot = await fetchTip(cfg, fetchImpl);
      if (!tipGot.success || tipGot.rateLimited || !tipGot.tip) {
        logApiFailure({ op: 'tip', status: tipGot.status, reason: tipGot.reason || (tipGot.rateLimited ? 'rate-limited' : 'no-tip') });
      }
      if (tipGot.rateLimited) {
        state.stop = 'rate-limited';
        return false;
      }
      if (tipGot.tip && !tipChanged(tmpl, tipGot.tip)) {
        lastRefresh = nowMs();
        logLine({ refresh: 1, tip: 'same', height: tipGot.tip.height, head: String(tipGot.tip.head || '').slice(0, 12) });
        return true;
      }
      if (tipGot.tip && tipChanged(tmpl, tipGot.tip)) {
        logLine({ tip: 'changed', height: tipGot.tip.height, head: String(tipGot.tip.head || '').slice(0, 12) });
      }
    }
    return loadTemplate();
  };

  const countWonBlock = (hit, via) => {
    state.blocks++;
    logLine({
      block: 1,
      height: (hit && hit.height) || state.height,
      nonce: hit && hit.nonce,
      hashes: state.hashes,
      via: via || 'submit',
    });
  };

  const confirmWonBlock = async (hit) => {
    if (cfg.dryRun || !hit) return false;
    state.apiCalls++;
    const confirmed = await confirmBlockOnChain(cfg, {
      height: hit.height != null ? hit.height : (tmpl && tmpl.height),
      hash: hit.hash,
    }, fetchImpl);
    if (confirmed.won) {
      countWonBlock(hit, confirmed.via || 'chain');
      return true;
    }
    return false;
  };

  const submitFoundBlock = async (hit) => {
    const height = tmpl && tmpl.height;
    const sol = { id: tmpl.id, nonce: hit.nonce, time: hit.time, hash: hit.hash, height };
    if (cfg.dryRun) {
      countWonBlock(sol, 'dry-run');
      return { won: true };
    }
    state.apiCalls++;
    const submitted = cfg.mode === 'solo'
      ? await submitMine(cfg, sol, fetchImpl)
      : await submitShares(cfg, [{ id: sol.id, nonce: sol.nonce, time: sol.time }], fetchImpl);
    const json = submitted.json || {};
    const accepted = Number(json.accepted) || 0;
    if (cfg.mode === 'pool') {
      logLine({
        shareBatch: 1,
        blockShare: 1,
        submitted: 1,
        accepted,
        rejected: Number(json.rejected) || 0,
        failed: submitted.success ? 0 : 1,
        stale: Number(json.stale) || 0,
        reason: submitted.success ? '' : (submitted.reason || 'submit-failed'),
      });
      if (accepted) state.shares += accepted;
    }
    if (submitted.success && json.block) {
      noteSuccess();
      countWonBlock(sol, 'submit');
      return { won: true };
    }
    if (!submitted.success || submitted.rateLimited || submitted.error || !json.block) {
      if (!submitted.success || submitted.rateLimited || submitted.error) {
        logApiFailure({
          op: cfg.mode === 'solo' ? 'mine' : 'block-share',
          status: submitted.status,
          reason: submitted.reason || (submitted.rateLimited ? 'rate-limited' : 'submit-failed'),
        });
      }
      if (await confirmWonBlock(sol)) {
        noteSuccess();
        return { won: true, confirmed: true };
      }
    }
    if (submitted.rateLimited) return { rateLimited: true };
    if (json.reason === 'stale' || json.template || Number(json.stale) > 0) {
      return { stale: true, template: json.template || null };
    }
    return { failed: true, reason: submitted.reason || json.reason || 'submit-failed' };
  };

  const flushOneBatch = async () => {
    if (!pendingShares.length) return { ok: true };
    if (cfg.dryRun) {
      state.shares += pendingShares.length;
      pendingShares.length = 0;
      return { ok: true };
    }
    const batch = pendingShares.splice(0, shareBatch);
    state.apiCalls++;
    const sent = await submitShares(cfg, batch, fetchImpl);
    const json = sent.json || {};
    const accepted = Number(json.accepted) || 0;
    const rejected = Number(json.rejected) || 0;
    const stale = Number(json.stale) || 0;
    const late = Number(json.late) || 0;
    const failed = sent.success ? Math.max(0, batch.length - accepted - rejected - Math.max(0, stale - late)) : batch.length;
    logLine({
      shareBatch: 1,
      submitted: batch.length,
      accepted,
      rejected,
      failed,
      stale,
      late,
      reason: sent.success ? (rejected || stale ? safeReason(json.reason || (stale ? 'stale' : 'rejected')) : '') : (sent.reason || 'submit-failed'),
    });
    if (sent.success && accepted) state.shares += accepted;
    if (sent.success && json.block && state.blocks < cfg.maxBlocks) countWonBlock({ height: state.height }, 'share-batch');
    if (!sent.success || sent.rateLimited || sent.error) {
      logApiFailure({ op: 'shares', status: sent.status, reason: sent.reason || (sent.rateLimited ? 'rate-limited' : 'submit-failed') });
    }
    if (sent.rateLimited) return { rateLimited: true };
    if (!sent.success) return { failed: true, reason: sent.reason || 'submit-failed' };
    if (stale > 0 || json.template) return { stale: true, template: json.template || null };
    noteSuccess();
    return { ok: true };
  };

  const flushShares = async () => {
    while (pendingShares.length) {
      const flushed = await flushOneBatch();
      if (!flushed.ok) return flushed;
    }
    return { ok: true };
  };

  const recoverStale = async (template) => {
    const dropped = dropStaleShares();
    logLine({ tip: 'changed', reason: 'stale-share', dropped });
    if (template && template.id) applyTemplate(template);
    else if (!(await loadTemplate())) return false;
    await backoffAfterStale();
    return true;
  };

  try {
    if (!(await loadTemplate())) {
      state.elapsedMs = nowMs() - started;
      summary(state);
      return state;
    }

    while (state.blocks < cfg.maxBlocks && nowMs() < deadline) {
      const decision = shouldMine(tmpl, { idleOnly: cfg.idleOnly });
      if (!decision.ok) {
        state.stop = decision.reason;
        break;
      }

      const stamp = new Date().toISOString();
      const shareTarget = cfg.mode === 'pool' ? (tmpl.share || tmpl.target) : tmpl.target;
      const sliceDeadline = Math.min(deadline, lastRefresh + refreshMs);
      let blockHit = null;

      const mined = await pool.mine(tmpl, {
        shareTarget,
        blockTarget: tmpl.target,
        deadline: sliceDeadline,
        time: stamp,
        onHit: (hit) => {
          if (hit.block) blockHit = hit;
        },
      });
      noteHashes(mined.hashes);
      for (const hit of mined.hits) {
        if (cfg.mode === 'pool') pendingShares.push({ id: tmpl.id, nonce: hit.nonce, time: hit.time, hash: hit.hash, block: !!hit.block });
        if (hit.block) blockHit = hit;
      }

      if (blockHit) {
        if (cfg.mode === 'pool') {
          const idx = pendingShares.findIndex((s) => s.block && s.nonce === blockHit.nonce && s.time === blockHit.time);
          if (idx >= 0) pendingShares.splice(idx, 1);
        }
        const submitted = await submitFoundBlock(blockHit);
        if (submitted.won) {
          if (cfg.mode === 'pool' && pendingShares.length && state.stop !== 'rate-limited') {
            const flushed = await flushShares();
            if (flushed.rateLimited) state.stop = 'rate-limited';
            else if (flushed.stale) dropStaleShares();
          }
          if (state.blocks >= cfg.maxBlocks) {
            state.stop = 'block-found';
            break;
          }
          if (!(await refreshWork({ forceTemplate: true }))) break;
          continue;
        }
        if (submitted.rateLimited) {
          state.stop = 'rate-limited';
          break;
        }
        if (submitted.stale) {
          if (!(await recoverStale(submitted.template))) break;
          continue;
        }
        if (submitted.failed) {
          logLine({ submit: 'failed', reason: safeReason(submitted.reason || 'submit-failed'), height: state.height });
          if (!(await refreshWork({ forceTemplate: true }))) break;
          continue;
        }
      }

      if (cfg.mode === 'pool' && (pendingShares.length >= shareBatch || nowMs() >= deadline || nowMs() >= lastRefresh + refreshMs)) {
        const flushed = await flushShares();
        if (flushed.rateLimited) {
          state.stop = 'rate-limited';
          break;
        }
        if (flushed.stale) {
          if (!(await recoverStale(flushed.template))) break;
          continue;
        }
        if (flushed.failed) {
          dropStaleShares();
        }
        if (state.blocks >= cfg.maxBlocks) {
          state.stop = 'block-found';
          break;
        }
      }

      if (state.blocks >= cfg.maxBlocks) {
        state.stop = 'block-found';
        break;
      }

      if (nowMs() >= deadline) break;

      if (nowMs() >= lastRefresh + refreshMs) {
        if (!(await refreshWork())) break;
      }
    }

    if (cfg.mode === 'pool' && pendingShares.length && state.stop !== 'rate-limited' && state.blocks < cfg.maxBlocks) {
      const flushed = await flushShares();
      if (flushed.rateLimited) state.stop = 'rate-limited';
      else if (flushed.stale && state.stop === 'ok') {
        dropStaleShares();
        state.stop = 'tip-changed';
      }
    }

    if (state.blocks >= cfg.maxBlocks && (state.stop === 'ok' || state.stop === 'block-found')) state.stop = 'block-found';
    else if (nowMs() >= deadline && state.stop === 'ok') state.stop = 'time-limit';
    else if (state.stop === 'ok') state.stop = 'time-limit';
  } finally {
    await pool.close();
  }

  state.elapsedMs = nowMs() - started;
  summary(state);
  return state;
}

export async function main(env = process.env, opts = {}) {
  const cfg = readConfig(env);
  const resolved = resolveMinerAddr(cfg);
  if (resolved.skip) {
    logLine({ skip: 1, reason: 'CHAIN_MINER_ADDR-unset', hint: 'set-the-GitHub-Actions-secret-CHAIN_MINER_ADDR' });
    return { exitCode: 0, skipped: true };
  }
  if (resolved.reason === 'CHAIN_MINER_ADDR-invalid') {
    logLine({ error: 1, reason: 'CHAIN_MINER_ADDR-invalid', expect: '40-hex-chars' });
    return { exitCode: 1, invalid: true };
  }
  if (resolved.reason === 'pool-worker-required') {
    logLine({
      error: 1,
      reason: 'pool-worker-required',
      hint: 'set-CHAIN_MINER_ADDR-to-a-member-wallet',
    });
    return { exitCode: 1, invalid: true, reason: 'pool-worker-required' };
  }
  cfg.addr = resolved.addr;
  cfg.fallbackUsed = resolved.fallbackUsed;
  if (resolved.fallbackUsed) {
    logLine({ fallback_addr_used: 1, addr: maskAddr(cfg.addr) });
  }
  try {
    const result = await runMiner(cfg, opts);
    return result;
  } catch (e) {
    logLine({ error: 1, reason: 'exception', message: String((e && e.message) || e).slice(0, 160) });
    return { exitCode: 1, error: true };
  }
}

const isDirect = isMainThread && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirect) {
  const result = await main();
  process.exit(result.exitCode || 0);
}
