'use strict';

// メトリクス画面の GPU の負荷。仕様: doc/v2/07_media_servers.md §18.5
//   サーバ合成の合成プログラム（stage-compositor）が、仕事を聞く要求（compose-jobs）にその機械の GPU の状態を載せる。
//   LT はそれを覚えて、サーバ管理 →「メトリクス」の、その中継サーバのカードに出す（報告のあるサーバだけ）。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { parseGpuReport } = require('../../src/services/metrics');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { openPage, until } = require('../helpers/ui');

const authnFactory = () => new SoftAuthenticator();
const GIB = 2 ** 30;
const KEY = 'compose-key-0123456789abcdef-0123456789';
const COMPOSITOR = path.join(__dirname, '..', '..', 'stage-compositor', 'src');
let env;
let sa;
const jobs = (key, body) => env.client().post('/api/livekit/compose-jobs', body, { csrf: false, headers: { authorization: `Bearer ${key}` } });
const GPU = { name: 'Tesla T4', util: 12, enc: 34.5, dec: 0, memUsed: 465 * 2 ** 20, memTotal: 15 * GIB, temp: 44, sessions: 2 };

test.before(async () => {
  env = await startTestApp({ mediaOpts: { countRooms: async () => ({ rooms: 1, participants: 3 }) } });
  const tA = await seedTenant(env, 'demo', 'Demo');
  await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  sa = await newUser(env, authnFactory, { tenantId: tA, email: 'sa@example.com', nickname: 'サーバ管理者' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [sa.userId]);
  await env.su.query('UPDATE media_servers SET compose_key_hash = $2 WHERE id = $1', [env.mediaServerId, crypto.createHash('sha256').update(KEY).digest()]);
  await env.media.reload();
});
test.after(async () => {
  await env?.stop();
});

test('報告の確かめ: 形・範囲の違うものは報告ごと捨てる。使用率だけの報告でもよい', () => {
  assert.deepEqual(parseGpuReport(GPU), { name: 'Tesla T4', util: 12, enc: 34.5, dec: 0, memUsed: 465 * 2 ** 20, memTotal: 15 * GIB, temp: 44, sessions: 2 });
  assert.deepEqual(parseGpuReport({ util: 5 }), { name: null, util: 5, enc: null, dec: null, memUsed: null, memTotal: null, temp: null, sessions: null });
  for (const bad of [null, [], 'x', {}, { util: 101 }, { util: -1 }, { util: '50' }, { util: 5, enc: 200 }, { util: 5, memUsed: 10, memTotal: 5 },
    { util: 5, temp: 999 }, { util: 5, sessions: 1.5 }, { util: 5, name: 'a\nb' }, { util: 5, name: 'x'.repeat(65) }]) {
    assert.equal(parseGpuReport(bad), null, JSON.stringify(bad));
  }
});

test('合成プログラム: nvidia-smi の 1 行を報告の形にする。nvidia-smi が無い機械では何も載せない', async () => {
  const { parseSmiLine, createGpuStats } = await import(pathToFileURL(path.join(COMPOSITOR, 'gpustats.mjs')).href);
  assert.deepEqual(parseSmiLine('Tesla T4, 12, 34, 0, 465, 15360, 44, 2'), {
    name: 'Tesla T4', util: 12, enc: 34, dec: 0, memUsed: 465 * 2 ** 20, memTotal: 15360 * 2 ** 20, temp: 44, sessions: 2,
  });
  assert.deepEqual(parseSmiLine('Tesla T4, 7, [N/A], [N/A], 465, 15360, 43.5, 0'), { name: 'Tesla T4', util: 7, memUsed: 465 * 2 ** 20, memTotal: 15360 * 2 ** 20, temp: 44, sessions: 0 });
  assert.equal(parseSmiLine(''), null);
  assert.equal(parseSmiLine('No devices were found'), null);
  // 取れた値は、LT の確かめを通る形
  assert.ok(parseGpuReport(parseSmiLine('Tesla T4, 12, 34, 0, 465, 15360, 44, 2')));
  // 採取: 取れている間は最新の値。nvidia-smi が無ければ、以後は試さない
  let calls = 0;
  const ok = createGpuStats({ intervalMs: 10000, run: (cb) => { calls += 1; cb(null, 'Tesla T4, 50, 60, 1, 100, 15360, 40, 1\n'); } });
  ok.start();
  assert.equal(ok.sample().util, 50);
  ok.stop();
  const none = createGpuStats({ intervalMs: 5, run: (cb) => { calls += 1; cb(Object.assign(new Error('spawn nvidia-smi ENOENT'), { code: 'ENOENT' })); } });
  const before = calls;
  none.start();
  await new Promise((r) => setTimeout(r, 40));
  none.stop();
  assert.equal(none.sample(), null);
  assert.equal(calls, before + 1, '無いと分かったら、繰り返し試さない');
});

test('報告と表示の中身: 合成プログラムが仕事を聞く要求に載せた GPU の状態が、その中継サーバの値として出る（報告の無いサーバは gpu: null）', async () => {
  await env.metrics.sample();
  let ms = (await sa.client.get('/api/sys/metrics')).body.mediaServers[0];
  assert.equal(ms.gpu, null, '報告が無い間は出さない');
  assert.equal(ms.current.gpu, null);
  const r = await jobs(KEY, { gpu: GPU });
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body.jobs), '仕事の応答はそのまま');
  await env.metrics.sample();
  ms = (await sa.client.get('/api/sys/metrics')).body.mediaServers[0];
  assert.deepEqual([ms.gpu.reporting, ms.gpu.name], [true, 'Tesla T4']);
  assert.deepEqual([ms.current.gpu, ms.current.gpuEnc, ms.current.gpuDec, ms.current.gpuTemp, ms.current.gpuSessions], [12, 34.5, 0, 44, 2]);
  assert.deepEqual([ms.current.gpuMemUsed, ms.current.gpuMemTotal], [465 * 2 ** 20, 15 * GIB]);
  assert.deepEqual([ms.series.gpu.at(-1), ms.series.gpuEnc.at(-1)], [12, 34.5]);
  assert.equal(ms.series.gpu.length, ms.series.t.length);
  // 形の違う報告は捨てる（仕事の応答はそのまま。前の値は残る）
  assert.equal((await jobs(KEY, { gpu: { util: 'たくさん' } })).status, 200);
  await env.metrics.sample();
  assert.equal((await sa.client.get('/api/sys/metrics')).body.mediaServers[0].current.gpu, 12);
  // 合成キーが違えば、報告も受け取らない
  assert.equal((await jobs('x'.repeat(40), { gpu: { util: 99 } })).status, 403);
  await env.metrics.sample();
  assert.equal((await sa.client.get('/api/sys/metrics')).body.mediaServers[0].current.gpu, 12);
});

test('画面: GPU の報告がある中継サーバのカードに、GPU の札（全体・符号化の図、復号・メモリ・温度・符号化の本数）と、表の列が出る', async () => {
  await jobs(KEY, { gpu: GPU });
  await env.metrics.sample();
  const page = await openPage(env, sa.client, '/sys#metrics', { html: 'sys.html', script: 'sys.js' });
  try {
    await until(() => page.$$('.mt-card').length === 2, { msg: 'カード' });
    const sfu = page.$$('.mt-card')[1];
    const tile = await until(() => [...sfu.querySelectorAll('.mt-tile')].find((t) => t.querySelector('.mt-label').textContent === 'GPU'), { msg: 'GPU の札' });
    const text = tile.textContent;
    for (const part of ['全体', '12', '符号化', '34.5', 'Tesla T4', '復号', 'メモリ', '44℃', '符号化 2 本']) assert.ok(text.includes(part), `「${part}」が無い: ${text}`);
    assert.equal(tile.querySelectorAll('path.mt-line').length, 2, '図の線は 2 本（全体・符号化）');
    assert.ok(sfu.textContent.includes('GPU 符号化'), '表の列');
    // LT サーバのカードには出さない
    const lt = page.$$('.mt-card')[0];
    assert.ok(![...lt.querySelectorAll('.mt-label')].some((l) => l.textContent === 'GPU'));
  } finally {
    page.close();
  }
});
