#!/usr/bin/env node
// Scheduled ₿ Signal Chain miner for GitHub Actions (and local runs).
//
// Uses the same proof-of-work as worker/chain.js: double SHA-256 of the canonical
// (sorted-key, no-whitespace) JSON header, compared as lowercase hex against the
// template target. Solo solutions go back as POST /api/score { mine }; pool work
// goes back as { shares }. Zero npm dependencies — Node crypto + fetch only.
//
//   CHAIN_MINER_ADDR         required 40-char hex wallet (unset → exit 0)
//   CHAIN_MINER_URL          default https://bitcoinsignalprocessing.com
//   CHAIN_MINER_MODE         solo (default) or pool
//   CHAIN_MINER_MAX_MS       runtime budget, default 35000
//   CHAIN_MINER_MAX_BLOCKS   blocks per run, default 1
//   CHAIN_MINER_IDLE_ONLY    if true, mine only while the 20-minute min-difficulty rule is active

import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const ADDR_RE = /^[0-9a-fA-F]{40}$/;
export const DEFAULT_URL = 'https://bitcoinsignalprocessing.com';
export const DEFAULT_MAX_MS = 35000;
export const DEFAULT_MAX_BLOCKS = 1;
export const MAX_TARGET = '0000ffff' + '0'.repeat(56);
export const SHARE_BATCH = 60;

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

export function shouldMine(template, { idleOnly, maxMs, hashRate }) {
  if (!template || !template.target) return { ok: false, reason: 'no-template' };
  if (isMinDiff(template)) return { ok: true, reason: 'min-diff' };
  if (idleOnly) return { ok: false, reason: 'idle-only' };
  const rate = hashRate > 0 ? hashRate : 100000;
  const need = expectedHashes(template.target);
  const budget = Math.max(1, Number(maxMs) || DEFAULT_MAX_MS);
  if (need / rate * 1000 <= budget) return { ok: true, reason: 'solvable' };
  return { ok: false, reason: 'too-hard' };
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

export function readConfig(env = process.env) {
  const rawAddr = env.CHAIN_MINER_ADDR == null ? '' : String(env.CHAIN_MINER_ADDR).trim();
  const modeRaw = String(env.CHAIN_MINER_MODE || 'solo').trim().toLowerCase();
  const mode = modeRaw === 'pool' ? 'pool' : 'solo';
  const url = String(env.CHAIN_MINER_URL || DEFAULT_URL).replace(/\/+$/, '') || DEFAULT_URL;
  return {
    addr: rawAddr,
    missingAddr: rawAddr === '',
    invalidAddr: rawAddr !== '' && !ADDR_RE.test(rawAddr),
    url,
    mode,
    maxMs: parsePositiveInt(env.CHAIN_MINER_MAX_MS, DEFAULT_MAX_MS),
    maxBlocks: parsePositiveInt(env.CHAIN_MINER_MAX_BLOCKS, DEFAULT_MAX_BLOCKS),
    idleOnly: parseBool(env.CHAIN_MINER_IDLE_ONLY, false),
  };
}

export function logLine(fields) {
  const parts = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => k + '=' + v);
  console.log('chain-miner ' + parts.join(' '));
}

function nowMs() {
  return Date.now();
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
  const t0 = nowMs();
  let hashes = 0;
  while (nowMs() - t0 < sampleMs) {
    headerHash(buildHeader(tmpl, hashes, time));
    hashes++;
  }
  const elapsed = Math.max(1, nowMs() - t0);
  return Math.max(1, Math.round(hashes / (elapsed / 1000)));
}

export function mineNonce(tmpl, target, { deadline, startNonce = 0, time, checkEvery = 2048 } = {}) {
  const stamp = time || new Date().toISOString();
  let nonce = startNonce >>> 0;
  let hashes = 0;
  const until = Number.isFinite(deadline) ? deadline : nowMs() + DEFAULT_MAX_MS;
  while (nowMs() < until) {
    const hash = headerHash(buildHeader(tmpl, nonce, stamp));
    hashes++;
    if (meetsTarget(hash, target)) return { found: true, nonce, hash, time: stamp, hashes };
    nonce = (nonce + 1) >>> 0;
    if (hashes % checkEvery === 0 && nowMs() >= until) break;
  }
  return { found: false, nonce, time: stamp, hashes };
}

async function postScore(url, body, fetchImpl) {
  const res = await fetchImpl(url.replace(/\/+$/, '') + '/api/score', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (_) { json = null; }
  return { status: res.status, json, rateLimited: res.status === 429 };
}

export async function fetchTemplate(cfg, fetchImpl = fetch) {
  const body = { template: { addr: cfg.addr.toLowerCase(), solo: cfg.mode === 'solo' } };
  return postScore(cfg.url, body, fetchImpl);
}

export async function submitMine(cfg, sol, fetchImpl = fetch) {
  return postScore(cfg.url, { mine: { id: sol.id, nonce: sol.nonce, time: sol.time } }, fetchImpl);
}

export async function submitShares(cfg, shares, fetchImpl = fetch) {
  return postScore(cfg.url, { shares }, fetchImpl);
}

function summary(state) {
  logLine({
    done: 1,
    mode: state.mode,
    height: state.height,
    min: state.minDiff ? 1 : 0,
    difficulty: state.difficulty,
    hashes: state.hashes,
    elapsedMs: state.elapsedMs,
    blocks: state.blocks,
    shares: state.shares,
    stop: state.stop,
  });
}

export async function runMiner(cfg, opts = {}) {
  const fetchImpl = opts.fetch || fetch;
  const started = nowMs();
  const deadline = started + cfg.maxMs;
  const state = {
    mode: cfg.mode,
    height: '',
    minDiff: false,
    difficulty: '',
    hashes: 0,
    elapsedMs: 0,
    blocks: 0,
    shares: 0,
    stop: 'ok',
    exitCode: 0,
  };

  logLine({
    start: 1,
    mode: cfg.mode,
    addr: maskAddr(cfg.addr),
    url: cfg.url,
    maxMs: cfg.maxMs,
    maxBlocks: cfg.maxBlocks,
    idleOnly: cfg.idleOnly ? 1 : 0,
  });

  const hashRate = opts.hashRate || measureHashRate(opts.sampleMs == null ? 80 : opts.sampleMs);

  while (state.blocks < cfg.maxBlocks && nowMs() < deadline) {
    const got = await fetchTemplate(cfg, fetchImpl);
    if (got.rateLimited) {
      state.stop = 'rate-limited';
      break;
    }
    const tmpl = got.json && got.json.template;
    if (!tmpl || !tmpl.id) {
      state.stop = got.json && got.json.reason ? String(got.json.reason) : 'no-template';
      state.exitCode = got.status >= 500 ? 1 : 0;
      break;
    }

    state.height = tmpl.height;
    state.minDiff = isMinDiff(tmpl);
    state.difficulty = tmpl.difficulty != null ? tmpl.difficulty : '';
    logLine({
      template: 1,
      height: tmpl.height,
      min: state.minDiff ? 1 : 0,
      difficulty: state.difficulty,
      target: String(tmpl.target || '').slice(0, 12),
    });

    const remaining = deadline - nowMs();
    const decision = shouldMine(tmpl, { idleOnly: cfg.idleOnly, maxMs: remaining, hashRate });
    if (!decision.ok) {
      state.stop = decision.reason;
      break;
    }

    if (cfg.mode === 'pool') {
      const shareTarget = tmpl.share || tmpl.target;
      const pending = [];
      let nonce = crypto.randomBytes(4).readUInt32BE(0);
      let foundBlock = false;
      const stamp = new Date().toISOString();

      const flush = async () => {
        if (!pending.length) return { ok: true };
        const batch = pending.splice(0, SHARE_BATCH);
        const sent = await submitShares(cfg, batch, fetchImpl);
        if (sent.rateLimited) return { rateLimited: true };
        if (sent.json && sent.json.accepted) state.shares += Number(sent.json.accepted) || 0;
        if (sent.json && sent.json.block) {
          foundBlock = true;
          state.blocks++;
        }
        if (sent.json && sent.json.template) return { stale: true, template: sent.json.template };
        return { ok: true };
      };

      while (nowMs() < deadline && state.blocks < cfg.maxBlocks && !foundBlock) {
        const left = deadline - nowMs();
        const slice = Math.min(left, 1500);
        const hit = mineNonce(tmpl, shareTarget, {
          deadline: nowMs() + slice,
          startNonce: nonce,
          time: stamp,
        });
        state.hashes += hit.hashes;
        nonce = (hit.nonce + 1) >>> 0;
        if (hit.found) {
          pending.push({ id: tmpl.id, nonce: hit.nonce, time: hit.time });
          if (meetsTarget(hit.hash, tmpl.target) || pending.length >= SHARE_BATCH) {
            const flushed = await flush();
            if (flushed.rateLimited) { state.stop = 'rate-limited'; break; }
            if (flushed.stale) break;
          }
        } else if (pending.length) {
          const flushed = await flush();
          if (flushed.rateLimited) { state.stop = 'rate-limited'; break; }
          if (flushed.stale) break;
        }
      }
      if (pending.length && state.stop !== 'rate-limited') {
        const flushed = await flush();
        if (flushed.rateLimited) state.stop = 'rate-limited';
      }
      if (state.stop === 'rate-limited') break;
      if (!foundBlock && nowMs() >= deadline) { state.stop = 'time-budget'; break; }
      continue;
    }

    const stamp = new Date().toISOString();
    const startNonce = crypto.randomBytes(4).readUInt32BE(0);
    const hit = mineNonce(tmpl, tmpl.target, { deadline, startNonce, time: stamp });
    state.hashes += hit.hashes;
    if (!hit.found) {
      state.stop = 'time-budget';
      break;
    }
    const submitted = await submitMine(cfg, { id: tmpl.id, nonce: hit.nonce, time: hit.time }, fetchImpl);
    if (submitted.rateLimited) {
      state.stop = 'rate-limited';
      break;
    }
    if (submitted.json && submitted.json.ok && submitted.json.block) {
      state.blocks++;
      continue;
    }
    if (submitted.json && submitted.json.reason === 'stale') continue;
    state.stop = (submitted.json && submitted.json.reason) || 'submit-failed';
    break;
  }

  if (state.blocks >= cfg.maxBlocks && state.stop === 'ok') state.stop = 'max-blocks';
  else if (nowMs() >= deadline && state.stop === 'ok') state.stop = 'time-budget';

  state.elapsedMs = nowMs() - started;
  summary(state);
  return state;
}

export async function main(env = process.env, opts = {}) {
  const cfg = readConfig(env);
  if (cfg.missingAddr) {
    logLine({ skip: 1, reason: 'CHAIN_MINER_ADDR-unset', hint: 'set-the-GitHub-Actions-secret-CHAIN_MINER_ADDR' });
    return { exitCode: 0, skipped: true };
  }
  if (cfg.invalidAddr) {
    logLine({ error: 1, reason: 'CHAIN_MINER_ADDR-invalid', expect: '40-hex-chars' });
    return { exitCode: 1, invalid: true };
  }
  cfg.addr = cfg.addr.toLowerCase();
  try {
    const result = await runMiner(cfg, opts);
    return result;
  } catch (e) {
    logLine({ error: 1, reason: 'exception', message: String((e && e.message) || e).slice(0, 160) });
    return { exitCode: 1, error: true };
  }
}

const isDirect = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirect) {
  const result = await main();
  process.exit(result.exitCode || 0);
}
