'use strict';

// 運用: 死活（GET /healthz）。仕様: doc/v2/06_api_realtime.md §2.7、11 D-5

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { healthz } = require('../../src/http/healthz');

let env;
test.before(async () => {
  env = await startTestApp();
});
test.after(async () => {
  await env?.stop();
});

/** 偽の res（status・set・json を記録） */
function fakeRes() {
  const res = { statusCode: 200, headers: {}, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

test('DB に接続できれば 200・ログイン不要・キャッシュさせない。HEAD も返す', async () => {
  const r = await fetch(`${env.base}/healthz`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await r.json(), { status: 'ok', db: 'ok' });
  assert.equal((await fetch(`${env.base}/healthz`, { method: 'HEAD' })).status, 200);
});

test('DB に接続できない・応答が無いときは 503（理由は出さず、ログにだけ書く）', async () => {
  const logged = [];
  const log = { error: (m) => logged.push(m) };
  const down = healthz({ pools: { app: { query: () => Promise.reject(new Error('connect ECONNREFUSED')) } }, log });
  let res = fakeRes();
  await down({}, res);
  assert.deepEqual([res.statusCode, res.body], [503, { status: 'error', db: 'error' }]);
  assert.match(logged[0], /ECONNREFUSED/);
  const hang = healthz({ pools: { app: { query: () => new Promise(() => {}) } }, timeoutMs: 50, log });
  res = fakeRes();
  await hang({}, res);
  assert.equal(res.statusCode, 503);
  assert.match(logged[1], /50 ms で応答なし/);
});
