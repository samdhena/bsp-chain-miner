import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  NORMAL_TARGET,
  MAX_TARGET,
  POOL_ADDR,
  SHARE_BATCH,
  SHARE_TARGET,
  blockMatchesSolution,
  buildHeader,
  canon,
  fetchTemplate,
  hashHeader,
  headerHash,
  headerParts,
  main,
  readConfig,
  resolveMinerAddr,
  runMiner,
  shouldMine,
} from './chain-miner.mjs';

const ADDR = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve(port);
    });
  });
}

function close(server) {
  return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

async function withMock(handler, fn) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    calls.push({ method: req.method, url: req.url, body });
    let out;
    try {
      out = await handler({ req, body, calls });
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, reason: String((err && err.message) || err).slice(0, 80) }));
      }
      return;
    }
    if (out && out.hangMs) await new Promise((resolve) => setTimeout(resolve, out.hangMs));
    res.writeHead(out.status || 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out.json ?? {}));
  });
  const port = await listen(server);
  try {
    return await fn({ url: `http://127.0.0.1:${port}`, calls });
  } finally {
    await close(server);
  }
}

function baseTemplate(overrides = {}) {
  return {
    id: '0123456789abcdef',
    v: 2,
    height: 1071,
    prev: 'aa'.repeat(32),
    merkle: 'bb'.repeat(32),
    tmpl: new Date().toISOString(),
    target: NORMAL_TARGET,
    min: false,
    miner: ADDR,
    difficulty: 1023.984,
    share: null,
    ...overrides,
  };
}

test('fast header hashing matches canonical headerHash', () => {
  const tmpl = baseTemplate();
  const time = '2026-01-01T00:00:01.000Z';
  const header = buildHeader(tmpl, 42, time);
  const { prefix, suffix } = headerParts(tmpl, time);
  assert.equal(prefix + 42 + suffix, canon(header));
  assert.equal(hashHeader(prefix, 42, suffix), headerHash(header));
});

test('shouldMine keeps hashing at normal difficulty', () => {
  const normal = shouldMine(baseTemplate(), { idleOnly: false });
  assert.equal(normal.ok, true);
  assert.equal(normal.reason, 'normal-diff');
  const idle = shouldMine(baseTemplate(), { idleOnly: true });
  assert.equal(idle.ok, false);
  assert.equal(idle.reason, 'idle-only');
  const min = shouldMine(baseTemplate({ target: MAX_TARGET, min: true }), { idleOnly: true });
  assert.equal(min.ok, true);
});

test('readConfig defaults to pool mode and an 8-minute bounded run', () => {
  const cfg = readConfig({ CHAIN_MINER_ADDR: ADDR });
  assert.equal(cfg.maxMs, 480000);
  assert.equal(cfg.refreshMs, 45000);
  assert.equal(cfg.mode, 'pool');
  assert.equal(cfg.shareBatch, SHARE_BATCH);
  assert.equal(SHARE_BATCH, 10);
  assert.equal(readConfig({ CHAIN_MINER_ADDR: ADDR, CHAIN_MINER_SHARE_BATCH: '7' }).shareBatch, 7);
  assert.equal(readConfig({ CHAIN_MINER_ADDR: ADDR, CHAIN_MINER_SHARE_BATCH: '99' }).shareBatch, 60);
  assert.equal(readConfig({ CHAIN_MINER_ADDR: ADDR, CHAIN_MINER_MODE: 'solo' }).mode, 'solo');
  assert.equal(readConfig({ CHAIN_MINER_ADDR: ADDR, CHAIN_MINER_MODE: 'POOL' }).mode, 'pool');
});

test('bounded solo run hashes through normal difficulty and stops at the time limit', async () => {
  await withMock(async ({ req, body }) => {
    if (req.method === 'GET') {
      return { json: { memoryChain: { height: 1070, head: 'aa'.repeat(32), target: NORMAL_TARGET, difficulty: 1023.984 } } };
    }
    if (body && body.template) return { json: { ok: true, template: baseTemplate() } };
    return { status: 400, json: { ok: false, reason: 'unexpected' } };
  }, async ({ url, calls }) => {
    const started = Date.now();
    const result = await runMiner({
      addr: ADDR,
      url,
      mode: 'solo',
      maxMs: 1800,
      maxBlocks: 1,
      idleOnly: false,
      refreshMs: 700,
      workers: 2,
      dryRun: false,
    }, { logEveryMs: 0 });
    const elapsed = Date.now() - started;
    assert.equal(result.stop, 'time-limit');
    assert.ok(result.hashes > 1000, `expected hashing, got ${result.hashes}`);
    assert.ok(result.elapsedMs >= 1500, `elapsed ${result.elapsedMs}`);
    assert.ok(elapsed < 6000, `run took too long: ${elapsed}`);
    const posts = calls.filter((c) => c.method === 'POST');
    const gets = calls.filter((c) => c.method === 'GET');
    assert.equal(posts.filter((c) => c.body && c.body.template).length, 1);
    assert.ok(gets.length >= 1 && gets.length <= 4, `tip refreshes ${gets.length}`);
    assert.equal(posts.filter((c) => c.body && c.body.mine).length, 0);
  });
});

test('solo miner submits a valid block when the target is easy', async () => {
  await withMock(async ({ req, body }) => {
    if (req.method === 'GET') {
      return { json: { memoryChain: { height: 1070, head: 'aa'.repeat(32) } } };
    }
    if (body && body.template) {
      return { json: { ok: true, template: baseTemplate({ target: MAX_TARGET, min: true, difficulty: 1 }) } };
    }
    if (body && body.mine) {
      return { json: { ok: true, block: { hash: '00', header: { height: 1071 } } } };
    }
    return { status: 400, json: { ok: false } };
  }, async ({ url, calls }) => {
    const result = await runMiner({
      addr: ADDR,
      url,
      mode: 'solo',
      maxMs: 4000,
      maxBlocks: 1,
      idleOnly: false,
      refreshMs: 2000,
      workers: 2,
      dryRun: false,
    }, { logEveryMs: 0 });
    assert.equal(result.stop, 'block-found');
    assert.equal(result.blocks, 1);
    assert.ok(calls.some((c) => c.body && c.body.mine && Number.isInteger(c.body.mine.nonce)));
  });
});

test('tip change fetches a fresh template instead of mining stale work', async () => {
  let tipHead = 'aa'.repeat(32);
  let templates = 0;
  await withMock(async ({ req, body }) => {
    if (req.method === 'GET') {
      return { json: { memoryChain: { height: tipHead === 'aa'.repeat(32) ? 1070 : 1071, head: tipHead } } };
    }
    if (body && body.template) {
      templates++;
      if (templates === 1) return { json: { ok: true, template: baseTemplate() } };
      return {
        json: {
          ok: true,
          template: baseTemplate({
            id: 'fedcba9876543210',
            height: 1072,
            prev: 'cc'.repeat(32),
          }),
        },
      };
    }
    return { status: 400, json: { ok: false } };
  }, async ({ url }) => {
    setTimeout(() => { tipHead = 'cc'.repeat(32); }, 400);
    const result = await runMiner({
      addr: ADDR,
      url,
      mode: 'solo',
      maxMs: 1800,
      maxBlocks: 1,
      idleOnly: false,
      refreshMs: 600,
      workers: 1,
      dryRun: false,
    }, { logEveryMs: 0 });
    assert.equal(result.stop, 'time-limit');
    assert.ok(templates >= 2, `templates fetched: ${templates}`);
    assert.equal(result.height, 1072);
  });
});

test('pool mode requests a pool template and submits shares without polling on every hash slice', async () => {
  await withMock(async ({ req, body }) => {
    if (req.method === 'GET') {
      return { json: { memoryChain: { height: 1070, head: 'aa'.repeat(32) } } };
    }
    if (body && body.template) {
      assert.equal(body.template.solo, false);
      assert.equal(body.template.addr, ADDR);
      return { json: { ok: true, template: baseTemplate({ share: '0000f' + 'f'.repeat(59), pool: true, miner: POOL_ADDR }) } };
    }
    if (body && body.shares) {
      return { json: { ok: true, accepted: body.shares.length } };
    }
    if (body && body.mine) {
      return { status: 400, json: { ok: false, reason: 'pool-work-must-submit-shares' } };
    }
    return { status: 400, json: { ok: false } };
  }, async ({ url, calls }) => {
    const result = await runMiner({
      addr: ADDR,
      url,
      mode: 'pool',
      maxMs: 2500,
      maxBlocks: 1,
      idleOnly: false,
      refreshMs: 800,
      workers: 2,
      dryRun: false,
    }, { logEveryMs: 0 });
    assert.equal(result.stop, 'time-limit');
    assert.ok(result.hashes > 1000);
    const templatePosts = calls.filter((c) => c.body && c.body.template);
    assert.ok(templatePosts.length >= 1);
    assert.equal(templatePosts[0].body.template.solo, false);
    const sharePosts = calls.filter((c) => c.body && c.body.shares);
    assert.ok(sharePosts.length >= 1, 'expected at least one share batch');
    assert.ok(sharePosts.every((c) => c.body.shares.length <= SHARE_BATCH), 'share batches must stay within the configured size');
    assert.equal(calls.filter((c) => c.body && c.body.mine).length, 0);
    assert.ok(result.shares >= 1);
  });
});

test('pool miner submits a found block as shares, not a solo mine', async () => {
  await withMock(async ({ req, body }) => {
    if (req.method === 'GET') {
      return { json: { memoryChain: { height: 1070, head: 'aa'.repeat(32) } } };
    }
    if (body && body.template) {
      return { json: { ok: true, template: baseTemplate({ target: MAX_TARGET, share: MAX_TARGET, min: true, difficulty: 1, pool: true, miner: POOL_ADDR }) } };
    }
    if (body && body.shares) {
      return { json: { ok: true, accepted: body.shares.length, block: { hash: '00', header: { height: 1071 } } } };
    }
    return { status: 400, json: { ok: false } };
  }, async ({ url, calls }) => {
    const result = await runMiner({
      addr: ADDR,
      url,
      mode: 'pool',
      maxMs: 4000,
      maxBlocks: 1,
      idleOnly: false,
      refreshMs: 2000,
      workers: 2,
      dryRun: false,
    }, { logEveryMs: 0 });
    assert.equal(result.stop, 'block-found');
    assert.equal(result.blocks, 1);
    const sharePosts = calls.filter((c) => c.body && Array.isArray(c.body.shares));
    assert.ok(sharePosts.length >= 1);
    assert.equal(sharePosts[0].body.shares.length, 1, 'block solution must be submitted alone and first');
    assert.equal(calls.filter((c) => c.body && c.body.mine).length, 0);
  });
});

test('pool mode rejects a solo template instead of submitting mine work', async () => {
  await withMock(async ({ req, body }) => {
    if (req.method === 'GET') {
      return { json: { memoryChain: { height: 1070, head: 'aa'.repeat(32) } } };
    }
    if (body && body.template) return { json: { ok: true, template: baseTemplate({ pool: false, share: null }) } };
    return { status: 400, json: { ok: false } };
  }, async ({ url, calls }) => {
    const result = await runMiner({
      addr: ADDR,
      url,
      mode: 'pool',
      maxMs: 1500,
      maxBlocks: 1,
      idleOnly: false,
      refreshMs: 1000,
      workers: 1,
      dryRun: false,
    }, { logEveryMs: 0 });
    assert.equal(result.stop, 'not-pool-template');
    assert.equal(result.exitCode, 1);
    assert.equal(result.hashes, 0);
    assert.equal(calls.filter((c) => c.body && (c.body.mine || c.body.shares)).length, 0);
  });
});

test('fetchTemplate asks for a pool template by default', async () => {
  await withMock(async ({ body }) => {
    assert.equal(body.template.solo, false);
    return { json: { ok: true, template: baseTemplate({ pool: true, share: SHARE_TARGET, miner: POOL_ADDR }) } };
  }, async ({ url }) => {
    const cfg = readConfig({ CHAIN_MINER_ADDR: ADDR, CHAIN_MINER_URL: url });
    const got = await fetchTemplate(cfg);
    assert.equal(got.json.template.pool, true);
  });
});

test('the pool payout address cannot be used as a miner wallet', async () => {
  let hits = 0;
  const result = await main({ CHAIN_MINER_ADDR: POOL_ADDR, CHAIN_MINER_MODE: 'pool' }, {
    fetch: async () => { hits++; throw new Error('fetch'); },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.reason, 'pool-worker-required');
  assert.equal(hits, 0);
});

test('pool mode uses a valid fallback addr when the primary addr is the pool payout address', async () => {
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };
  try {
    await withMock(async ({ req, body }) => {
      if (req.method === 'GET') {
        return { json: { memoryChain: { height: 1070, head: 'aa'.repeat(32) } } };
      }
      if (body && body.template) {
        assert.equal(body.template.addr, ADDR);
        assert.equal(body.template.solo, false);
        return { json: { ok: true, template: baseTemplate({ share: SHARE_TARGET, pool: true, miner: POOL_ADDR }) } };
      }
      if (body && body.shares) return { json: { ok: true, accepted: body.shares.length } };
      return { status: 400, json: { ok: false } };
    }, async ({ url, calls }) => {
      const result = await main({
        CHAIN_MINER_ADDR: POOL_ADDR,
        CHAIN_MINER_FALLBACK_ADDR: ADDR,
        CHAIN_MINER_MODE: 'pool',
        CHAIN_MINER_URL: url,
        CHAIN_MINER_MAX_MS: '1600',
        CHAIN_MINER_MAX_BLOCKS: '1',
        CHAIN_MINER_REFRESH_MS: '700',
        CHAIN_MINER_WORKERS: '1',
      }, { logEveryMs: 0 });
      assert.notEqual(result.reason, 'pool-worker-required');
      assert.equal(result.exitCode || 0, 0);
      assert.ok(result.hashes > 0, `expected hashing after fallback, got ${result.hashes}`);
      const templatePosts = calls.filter((c) => c.body && c.body.template);
      assert.ok(templatePosts.length >= 1);
      assert.equal(templatePosts[0].body.template.addr, ADDR);
    });
  } finally {
    console.log = origLog;
  }
  const joined = logs.join('\n');
  assert.match(joined, /fallback_addr_used=1/);
  assert.equal(joined.includes(POOL_ADDR), false);
  assert.equal(joined.includes(ADDR), false);
  const resolved = resolveMinerAddr(readConfig({
    CHAIN_MINER_ADDR: POOL_ADDR,
    CHAIN_MINER_FALLBACK_ADDR: ADDR,
    CHAIN_MINER_MODE: 'pool',
  }));
  assert.equal(resolved.addr, ADDR);
  assert.equal(resolved.fallbackUsed, true);
});

test('pool mode exits pool-worker-required when primary is the pool addr and fallback is missing or pool', async () => {
  for (const fallback of ['', POOL_ADDR]) {
    let hits = 0;
    const result = await main({
      CHAIN_MINER_ADDR: POOL_ADDR,
      CHAIN_MINER_FALLBACK_ADDR: fallback,
      CHAIN_MINER_MODE: 'pool',
    }, {
      fetch: async () => { hits++; throw new Error('fetch'); },
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.reason, 'pool-worker-required');
    assert.equal(hits, 0);
  }
});

test('idle-only skips normal difficulty without hashing', async () => {
  await withMock(async ({ req, body }) => {
    if (req.method === 'GET') {
      return { json: { memoryChain: { height: 1070, head: 'aa'.repeat(32) } } };
    }
    if (body && body.template) return { json: { ok: true, template: baseTemplate() } };
    return { status: 400, json: { ok: false } };
  }, async ({ url }) => {
    const result = await runMiner({
      addr: ADDR,
      url,
      mode: 'solo',
      maxMs: 1500,
      maxBlocks: 1,
      idleOnly: true,
      refreshMs: 1000,
      workers: 1,
      dryRun: false,
    }, { logEveryMs: 0 });
    assert.equal(result.stop, 'idle-only');
    assert.equal(result.hashes, 0);
  });
});

test('dry-run hashes locally and never needs the site API', async () => {
  const result = await runMiner({
    addr: ADDR,
    url: 'http://127.0.0.1:1',
    mode: 'pool',
    maxMs: 1200,
    maxBlocks: 1,
    idleOnly: false,
    refreshMs: 500,
    workers: 2,
    dryRun: true,
  }, { logEveryMs: 0 });
  assert.equal(result.stop, 'time-limit');
  assert.ok(result.hashes > 1000);
  assert.equal(result.apiCalls, 0);
});

test('blockMatchesSolution accepts our hash or wallet at that height', () => {
  const block = {
    hash: '000000abc',
    header: { height: 1071, miner: POOL_ADDR },
    txs: [{ worker: ADDR }],
  };
  assert.equal(blockMatchesSolution(block, { hash: '000000abc', addr: ADDR, height: 1071 }), true);
  assert.equal(blockMatchesSolution(block, { hash: 'ffff', addr: ADDR, height: 1071 }), true);
  assert.equal(blockMatchesSolution(block, { hash: 'ffff', addr: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', height: 1071 }), false);
  assert.equal(blockMatchesSolution(block, { hash: '000000abc', addr: ADDR, height: 1072 }), false);
});

test('pool miner counts a block when submit fails but the chain already has our wallet', async () => {
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };
  try {
    await withMock(async ({ req, body }) => {
      if (req.method === 'GET' && String(req.url || '').includes('chain=1')) {
        return {
          json: {
            ok: true,
            blocks: [{
              hash: '000000deadbeef',
              header: { height: 1071, miner: POOL_ADDR },
              txs: [{ type: 'coinbase', to: POOL_ADDR, worker: ADDR }],
            }],
          },
        };
      }
      if (req.method === 'GET') {
        return { json: { memoryChain: { height: 1070, head: 'aa'.repeat(32) } } };
      }
      if (body && body.template) {
        return { json: { ok: true, template: baseTemplate({ target: MAX_TARGET, share: MAX_TARGET, min: true, difficulty: 1, pool: true, miner: POOL_ADDR }) } };
      }
      if (body && body.shares) {
        return { status: 500, json: { ok: false, reason: 'chain error' } };
      }
      return { status: 400, json: { ok: false } };
    }, async ({ url, calls }) => {
      const result = await runMiner({
        addr: ADDR,
        url,
        mode: 'pool',
        maxMs: 4000,
        maxBlocks: 1,
        idleOnly: false,
        refreshMs: 2000,
        workers: 1,
        shareBatch: 10,
        dryRun: false,
      }, { logEveryMs: 0, staleBackoffMs: 0 });
      assert.equal(result.stop, 'block-found');
      assert.equal(result.blocks, 1);
      const sharePosts = calls.filter((c) => c.body && Array.isArray(c.body.shares));
      assert.equal(sharePosts[0].body.shares.length, 1);
    });
  } finally {
    console.log = origLog;
  }
  const joined = logs.join('\n');
  assert.match(joined, /apiFail=1/);
  assert.match(joined, /status=500/);
  assert.match(joined, /reason=chain-error/);
  assert.equal(joined.includes(ADDR), false);
});

test('solo miner counts a block when the submit request times out but the tip hash matches', async () => {
  let solvedHash = '';
  let issued = null;
  await withMock(async ({ req, body }) => {
    if (req.method === 'GET' && String(req.url || '').includes('chain=1')) {
      return {
        json: {
          ok: true,
          blocks: [{ hash: solvedHash, header: { height: 1071, miner: ADDR }, txs: [{ worker: ADDR }] }],
        },
      };
    }
    if (req.method === 'GET') {
      return { json: { memoryChain: { height: solvedHash ? 1071 : 1070, head: solvedHash || 'aa'.repeat(32) } } };
    }
    if (body && body.template) {
      issued = baseTemplate({ target: MAX_TARGET, min: true, difficulty: 1 });
      return { json: { ok: true, template: issued } };
    }
    if (body && body.mine) {
      solvedHash = headerHash(buildHeader(issued, body.mine.nonce, body.mine.time));
      return { hangMs: 250, json: { ok: true, block: { hash: solvedHash, header: { height: 1071 } } } };
    }
    return { status: 400, json: { ok: false } };
  }, async ({ url }) => {
    const result = await runMiner({
      addr: ADDR,
      url,
      mode: 'solo',
      maxMs: 4000,
      maxBlocks: 1,
      idleOnly: false,
      refreshMs: 2000,
      requestTimeoutMs: 60,
      workers: 1,
      dryRun: false,
    }, { logEveryMs: 0 });
    assert.equal(result.stop, 'block-found');
    assert.equal(result.blocks, 1);
    assert.ok(solvedHash);
  });
});

test('stale shares are dropped and retried only after backoff with a fresh template', async () => {
  let templates = 0;
  const sleeps = [];
  await withMock(async ({ req, body }) => {
    if (req.method === 'GET') {
      return { json: { memoryChain: { height: 1070, head: 'aa'.repeat(32) } } };
    }
    if (body && body.template) {
      templates++;
      return {
        json: {
          ok: true,
          template: baseTemplate({
            id: templates === 1 ? '0123456789abcdef' : 'fedcba9876543210',
            share: '0000f' + 'f'.repeat(59),
            pool: true,
            miner: POOL_ADDR,
          }),
        },
      };
    }
    if (body && body.shares) {
      return {
        json: {
          ok: true,
          accepted: 0,
          rejected: 0,
          stale: body.shares.length,
          template: baseTemplate({
            id: 'fedcba9876543210',
            share: '0000f' + 'f'.repeat(59),
            pool: true,
            miner: POOL_ADDR,
          }),
        },
      };
    }
    return { status: 400, json: { ok: false } };
  }, async ({ url, calls }) => {
    const result = await runMiner({
      addr: ADDR,
      url,
      mode: 'pool',
      maxMs: 3200,
      maxBlocks: 1,
      idleOnly: false,
      refreshMs: 1000,
      workers: 1,
      shareBatch: 4,
      dryRun: false,
    }, {
      logEveryMs: 0,
      staleBackoffMs: 40,
      staleBackoffCapMs: 80,
      sleep: async (ms) => {
        sleeps.push(ms);
        await new Promise((resolve) => setTimeout(resolve, ms));
      },
    });
    const sharePosts = calls.filter((c) => c.body && Array.isArray(c.body.shares));
    assert.ok(sharePosts.length >= 1);
    assert.ok(sharePosts.length <= 8, `stale retries burst: ${sharePosts.length}`);
    assert.ok(sharePosts.every((c) => c.body.shares.every((s) => s.id === '0123456789abcdef' || s.id === 'fedcba9876543210')));
    const staleIds = sharePosts.map((c) => c.body.shares[0] && c.body.shares[0].id);
    assert.ok(staleIds.includes('fedcba9876543210'), 'expected a fresh template after stale shares');
    assert.ok(sleeps.length >= 1, 'expected stale backoff');
    assert.ok(sleeps.every((ms) => ms <= 80));
    assert.equal(result.blocks, 0);
  });
});

test('share batch logs accepted rejected and failed counts', async () => {
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };
  try {
    await withMock(async ({ req, body }) => {
      if (req.method === 'GET') {
        return { json: { memoryChain: { height: 1070, head: 'aa'.repeat(32) } } };
      }
      if (body && body.template) {
        return { json: { ok: true, template: baseTemplate({ share: '0000f' + 'f'.repeat(59), pool: true, miner: POOL_ADDR }) } };
      }
      if (body && body.shares) {
        assert.ok(body.shares.length <= 4);
        return { json: { ok: true, accepted: Math.max(0, body.shares.length - 1), rejected: 1, stale: 0, late: 0 } };
      }
      return { status: 400, json: { ok: false } };
    }, async ({ url }) => {
      await runMiner({
        addr: ADDR,
        url,
        mode: 'pool',
        maxMs: 1200,
        maxBlocks: 1,
        idleOnly: false,
        refreshMs: 400,
        workers: 1,
        shareBatch: 4,
        dryRun: false,
      }, { logEveryMs: 0 });
    });
  } finally {
    console.log = origLog;
  }
  const batchLogs = logs.filter((line) => line.includes('shareBatch=1') && !line.includes('blockShare=1'));
  assert.ok(batchLogs.length >= 1, 'expected per-batch share logs');
  assert.match(batchLogs[0], /accepted=/);
  assert.match(batchLogs[0], /rejected=/);
  assert.match(batchLogs[0], /failed=/);
});
