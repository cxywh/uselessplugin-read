import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { HttpFetcher } from '../lib/net.js';
import { listenSafe } from './safe-listen.mjs';

function listen(server) {
  return listenSafe(server).then(() => server.address().port);
}

function close(server) {
  return new Promise((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } });
}

test('HttpFetcher retries an idempotent GET after a transient socket failure', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    if (hits === 1) { req.socket.destroy(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, hits }));
  });
  const fetcher = new HttpFetcher({ allowPrivateHosts: true, requestTimeoutMs: 5000, requestRetries: 2 });
  try {
    const port = await listen(server);
    const result = await fetcher.request(`http://127.0.0.1:${port}/source.json`);
    assert.equal(result.status, 200);
    assert.equal(hits, 2);
    assert.equal(JSON.parse(result.body).hits, 2);
  } finally {
    await fetcher.close();
    await close(server);
  }
});

test('HttpFetcher keeps POST non-retryable by default', async () => {
  let hits = 0;
  const server = http.createServer((req) => {
    hits += 1;
    req.socket.destroy();
  });
  const fetcher = new HttpFetcher({ allowPrivateHosts: true, requestTimeoutMs: 5000, requestRetries: 2 });
  try {
    const port = await listen(server);
    await assert.rejects(fetcher.request(`http://127.0.0.1:${port}/submit`, { method: 'POST', body: 'x=1' }), (error) => error.code === 'NETWORK');
    assert.equal(hits, 1);
  } finally {
    await fetcher.close();
    await close(server);
  }
});

test('HttpFetcher rotates resolved addresses between connection attempts', async () => {
  const fetcher = new HttpFetcher({ allowPrivateHosts: true });
  try {
    const a = { address: '203.0.113.1', family: 4 };
    const b = { address: '203.0.113.2', family: 4 };
    const c = { address: '2001:db8::3', family: 6 };
    assert.deepEqual(fetcher._rotateAddresses('example.com', [a, b, c]).map((x) => x.address), [a.address, b.address, c.address]);
    assert.deepEqual(fetcher._rotateAddresses('example.com', [a, b, c]).map((x) => x.address), [b.address, c.address, a.address]);
    assert.deepEqual(fetcher._rotateAddresses('example.com', [a, b, c]).map((x) => x.address), [c.address, a.address, b.address]);
  } finally {
    await fetcher.close();
  }
});
