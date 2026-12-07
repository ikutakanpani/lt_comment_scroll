'use strict';

// サーバ合成: LT に仕事を聞いて、トラックごとに合成する（stage-compositor/src/jobs.mjs）。仕様: doc/v2/16_server_compose.md §6.2・§8
//   LT の代わりの小さなサーバ（compose-jobs＝版が同じ間は応答を待たせる・compose-overlay）と、
//   合成・符号化の偽物（呼ばれ方を記録するだけ）で確かめる。映像の部品（@livekit/rtc-node）は読み込まない。
//   設定（config.mjs）の動かし方の決まり方も、ここで確かめる。

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');

const SRC = path.join(__dirname, '..', '..', 'stage-compositor', 'src');
const load = (name) => import(path.join(SRC, name));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const KEY = `compose-${'k'.repeat(40)}`;
const MEDIA = 'wss://media2.example.com'; // 合成サーバ（完成映像を送る先）
const OTHER = 'wss://media1.example.com'; // 別の中継サーバ
const LOCAL = 'ws://127.0.0.1:7880';
const VIDEO = { width: 1920, height: 1080, fps: 30 };
let logs = []; // いまの試験の記録（待ちきれなかったときに出す）

async function until(cond, what, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(10);
  }
  assert.fail(`${what} にならない（記録: ${logs.slice(-5).join(' ／ ')}）`);
}

const sceneOf = (trackId, over = {}) => ({
  trackId,
  program: { id: `p-${trackId}`, title: `演目 ${trackId}`, sourceKind: 'screen', sourceDeviceId: null, overlayVisible: false, cameraPipVisible: true },
  camera: { pipEnabled: true, cutEnabled: true, cut: false, source: { kind: 'browser', deviceId: null }, pip: { x: 5, y: 70, w: 25 }, crop: { x: 0, y: 0, w: 100, h: 100 } },
  overlay: { hasImage: true, version: 3, x: 70, y: 5, w: 25, h: 25, imageUrl: `/api/livekit/compose-overlay?trackId=${trackId}&v=3` },
  ...over,
});
// 仕事 1 件（トークンは、LT の代わりのサーバが応答のたびに付ける）
const jobOf = (trackId, over = {}) => ({
  trackId,
  label: `LT 大会 ／ ${trackId}`,
  output: { url: MEDIA, room: `lt-out-${trackId}` },
  inputs: { program: { url: MEDIA, room: `lt-p-${trackId}` }, camera: { url: MEDIA, room: `lt-cam-${trackId}` } },
  scene: sceneOf(trackId),
  ...over,
});

// ---------- LT の代わりのサーバ ----------
async function startLt() {
  const lt = {
    key: KEY, version: 1, jobs: [], pollMs: 10,
    fail: 0, // 0 以外なら、その HTTP の状態で断る
    hang: false, // true なら、応答しない
    requests: [], images: [], last: {}, seq: 0, waiters: new Set(), server: null, port: 0, url: '',
  };
  const withTokens = (j) => {
    const n = ++lt.seq;
    const conn = (c, what) => (c ? { ...c, token: `tok-${j.trackId}-${what}-${n}` } : null);
    const out = { ...j, output: conn(j.output, 'out'), inputs: { program: conn(j.inputs.program, 'program'), camera: conn(j.inputs.camera, 'camera') } };
    lt.last[j.trackId] = { out: out.output.token, program: out.inputs.program && out.inputs.program.token, camera: out.inputs.camera && out.inputs.camera.token };
    return out;
  };
  const handler = (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      const url = new URL(req.url, 'http://lt.invalid');
      const auth = req.headers.authorization || '';
      if (req.method === 'POST' && url.pathname === '/api/livekit/compose-jobs') {
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch (e) { body = {}; }
        lt.requests.push({ auth, body, fail: lt.fail });
        if (lt.hang) return;
        if (lt.fail) { send(lt.fail, { error: { code: 'TEST' } }); return; }
        if (auth !== `Bearer ${lt.key}`) { send(403, { error: { code: 'FORBIDDEN' } }); return; }
        const reply = () => send(200, { version: lt.version, pollMs: lt.pollMs, jobs: lt.jobs.map(withTokens) });
        if (body.since === lt.version && body.waitMs > 0) {
          // 版が同じ: 変化があるまで（waitMs まで）応答を待たせる
          const done = () => { clearTimeout(timer); lt.waiters.delete(done); if (!res.destroyed) reply(); };
          const timer = setTimeout(done, body.waitMs);
          lt.waiters.add(done);
          res.on('close', () => { clearTimeout(timer); lt.waiters.delete(done); });
          return;
        }
        reply();
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/livekit/compose-overlay') {
        lt.images.push({ auth, url: req.url });
        if (auth !== `Bearer ${lt.key}`) { send(403, { error: { code: 'FORBIDDEN' } }); return; }
        if (!lt.jobs.some((j) => j.trackId === url.searchParams.get('trackId'))) { send(404, { error: { code: 'NOT_FOUND' } }); return; }
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(Buffer.from(`PNG-${url.searchParams.get('trackId')}`));
        return;
      }
      send(404, { error: { code: 'NOT_FOUND' } });
    });
  };
  lt.listen = (port = 0) => new Promise((resolve) => {
    lt.server = http.createServer(handler);
    lt.server.listen(port, '127.0.0.1', () => {
      lt.port = lt.server.address().port;
      lt.url = `http://127.0.0.1:${lt.port}`;
      resolve();
    });
  });
  lt.close = () => new Promise((resolve) => {
    const s = lt.server;
    lt.server = null;
    if (!s) { resolve(); return; }
    s.close(() => resolve());
    s.closeAllConnections();
  });
  /** 仕事を入れ替える（版が進み、待たせている応答をすぐ返す） */
  lt.set = (jobs) => {
    lt.jobs = jobs;
    lt.version += 1;
    for (const done of [...lt.waiters]) done();
  };
  /** いまの版まで受け取り終えて、次の変化を待っている（＝最後に返したトークンを、合成プログラムが持っている） */
  lt.settled = () => {
    const r = lt.requests[lt.requests.length - 1];
    return !!r && r.body.since === lt.version && lt.waiters.size === 1;
  };
  await lt.listen();
  return lt;
}

// ---------- 合成・符号化の偽物 ----------
function fakes() {
  // hangStart・hangStop: その部屋の合成の start()・stop() を、release() を呼ぶまで返さない（映像の部品が応答しないとき）
  const fx = { mixers: [], encoders: [], failStart: new Set(), hangStart: new Set(), hangStop: new Set(), hung: [] };
  const hang = () => new Promise((resolve) => { fx.hung.push(resolve); });
  fx.release = () => { for (const go of fx.hung.splice(0)) go(); };
  fx.createEncoder = (opts) => {
    const e = {
      opts, room: opts.outputs[0].room, stopped: 0,
      start() {}, capture() {},
      stats: () => ({ outputs: [], dropped: 2, restarts: 1, mode: opts.mode }),
      async stop() { e.stopped += 1; },
    };
    fx.encoders.push(e);
    return e;
  };
  fx.createMixer = (opts) => {
    const m = {
      opts, room: opts.encoder.room, started: 0, stopped: 0, scenes: [],
      async start() {
        if (fx.failStart.has(m.room)) throw new Error('符号化を始められません（試験）');
        if (fx.hangStart.has(m.room)) await hang();
        m.started += 1;
      },
      setScene(scene, hint) { m.scenes.push({ scene, hint }); },
      async stop() {
        m.stopped += 1;
        if (fx.hangStop.has(m.room)) await hang();
        await opts.encoder.stop();
      },
      stats: () => ({
        upSec: 7, output: { width: 1920, height: 1080, fps: 30, frames: 210 }, main: { label: '演目', size: '1920x1080' },
        lastError: null, encoder: { mode: 'auto', dropped: 2, restarts: 1 },
      }),
    };
    fx.mixers.push(m);
    return m;
  };
  /** そのトラックのために作られた合成（作られた順） */
  fx.of = (trackId) => fx.mixers.filter((m) => m.room === `lt-out-${trackId}`);
  /** そのトラックの、いま動いている合成 */
  fx.live = (trackId) => fx.of(trackId).find((m) => m.started && !m.stopped) || null;
  return fx;
}

async function setup(t, { jobs = [], opts = {}, ltKey = KEY } = {}) {
  const { createJobRunner } = await load('jobs.mjs');
  const lt = await startLt();
  lt.jobs = jobs;
  lt.key = ltKey;
  const fx = fakes();
  logs = [];
  const mine = logs;
  const runner = createJobRunner({
    ltUrl: lt.url, composeKey: KEY, video: VIDEO, bitrate: 6000000, encoderMode: 'auto', cameraStandby: true,
    decodeOverlay: async () => ({}), log: (m) => mine.push(m),
    createMixer: fx.createMixer, createEncoder: fx.createEncoder,
    waitMs: 150, timeoutExtraMs: 300, retryMinMs: 20, retryMaxMs: 60, authRetryMs: 30, unavailableRetryMs: 30, minIntervalMs: 5,
    ...opts,
  });
  t.after(async () => {
    await runner.stop();
    await lt.close();
  });
  return { lt, fx, runner, logs: mine };
}
const secretFree = (lines) => !lines.some((m) => m.includes(KEY) || m.includes('tok-'));

test('合成キーを Authorization: Bearer で送る。新しい仕事のトラックは、符号化と合成を作って始め、画面の状態を渡す', async (t) => {
  const { lt, fx, runner, logs: out } = await setup(t, { jobs: [jobOf('A')] });
  assert.deepEqual(runner.stats(), { status: '起動前', version: null, tracks: [] });
  runner.start();
  await until(() => fx.live('A') && fx.live('A').scenes.length === 1, '合成が始まる');
  // はじめの問い合わせ: 合成キー・待つ時間。版は付けない（すぐ返してもらう）
  const first = lt.requests[0];
  assert.equal(first.auth, `Bearer ${KEY}`);
  assert.equal(first.body.waitMs, 150);
  assert.ok(first.body.since === undefined || first.body.since === null, '版を付けない');
  assert.deepEqual(first.body.stats, []);
  // 符号化: H.264 を 1 本・LT が指定した部屋へ。合成: その符号化を使い、画面の状態は応答のまま
  const m = fx.live('A');
  const e = m.opts.encoder;
  assert.equal(fx.mixers.length, 1);
  assert.equal(fx.encoders.length, 1);
  assert.deepEqual(e.opts.video, VIDEO);
  assert.equal(e.opts.mode, 'auto');
  assert.equal(e.opts.outputs.length, 1);
  assert.deepEqual({ ...e.opts.outputs[0], connect: null }, { codec: 'h264', bitrate: 6000000, room: 'lt-out-A', connect: null });
  assert.deepEqual(m.opts.video, VIDEO);
  assert.equal(m.opts.cameraStandby, true);
  assert.equal(typeof m.opts.decodeOverlay, 'function');
  assert.deepEqual(m.scenes[0].scene, sceneOf('A'));
  // 次からは、受け取った版を付けて聞く（変化が無ければ LT が待たせる）。トラックごとの状態も載せる
  await until(() => lt.requests.some((r) => r.body.since === 1 && r.body.stats.length === 1), '版を付けて聞く');
  const next = lt.requests.find((r) => r.body.since === 1 && r.body.stats.length === 1);
  assert.equal(next.auth, `Bearer ${KEY}`);
  assert.deepEqual(next.body.stats, [{ trackId: 'A', fps: 30, main: '1920x1080', lastError: null, dropped: 2, restarts: 1, upSec: 7 }]);
  const s = runner.stats();
  assert.equal(s.status, '合成中（1 トラック）');
  assert.equal(s.version, 1);
  assert.equal(s.tracks.length, 1);
  assert.deepEqual([s.tracks[0].trackId, s.tracks[0].label, s.tracks[0].mixer.output.fps], ['A', 'LT 大会 ／ A', 30]);
  // 変化が無い間（待たされて返るだけ）は、作り直さない・渡し直さない
  await sleep(400);
  assert.ok(lt.requests.length >= 3, '聞き続けている');
  assert.equal(fx.mixers.length, 1);
  assert.equal(m.scenes.length, 1);
  assert.equal(m.stopped, 0);
  assert.ok(secretFree(out), '記録に、合成キー・トークンを出さない');
});

test('画面の状態が変わったら、作り直さずにすぐ渡す。変わっていなければ渡さない', async (t) => {
  const { lt, fx, runner } = await setup(t, { jobs: [jobOf('A')], opts: { waitMs: 5000 } });
  runner.start();
  await until(() => fx.live('A') && lt.settled(), '合成が始まり、次の変化を待つ');
  const m = fx.live('A');
  // カメラ割込み: 待たせている応答がすぐ返り、合成へ渡る（待つ時間 5 秒を待たない）
  const cut = sceneOf('A');
  cut.camera.cut = true;
  const at = Date.now();
  lt.set([jobOf('A', { scene: cut })]);
  await until(() => m.scenes.length === 2, '画面の状態が渡る');
  assert.ok(Date.now() - at < 1000, `すぐ反映する（${Date.now() - at} ms）`);
  assert.deepEqual(m.scenes[1].scene, cut);
  assert.ok(!m.scenes[1].hint || m.scenes[1].hint.refresh !== true, '取り直しは求めない');
  // 版だけが進んだ（中身は同じ。名前だけ変わった）: 渡さない。名前は新しくなる
  lt.set([jobOf('A', { scene: cut, label: 'LT 大会 ／ 改名' })]);
  await until(() => lt.settled(), '次の版まで受け取る');
  assert.equal(runner.stats().version, lt.version);
  assert.equal(runner.stats().tracks[0].label, 'LT 大会 ／ 改名');
  assert.equal(m.scenes.length, 2);
  // 演目が替わった: 同じ合成へ渡す（完成映像の部屋は変わらない）
  const nextProgram = sceneOf('A');
  nextProgram.program = { ...nextProgram.program, id: 'p-next', title: '次の演目' };
  lt.set([jobOf('A', { scene: nextProgram })]);
  await until(() => m.scenes.length === 3, '演目の切替が渡る');
  assert.equal(m.scenes[2].scene.program.id, 'p-next');
  assert.equal(fx.mixers.length, 1, '作り直さない');
  assert.equal(fx.encoders.length, 1);
  assert.equal(m.stopped, 0);
});

test('トークンは、いちばん新しい応答のものを使う（演目の映像・演者映像・完成映像）。入力が無ければ NOT_FOUND', async (t) => {
  const { lt, fx, runner } = await setup(t, { jobs: [jobOf('A')], opts: { waitMs: 300 } });
  runner.start();
  await until(() => fx.live('A') && lt.settled(), '合成が始まり、次の変化を待つ');
  const m = fx.live('A');
  const src = m.opts.source;
  const output = m.opts.encoder.opts.outputs[0];
  const before = { ...lt.last.A };
  const asked = lt.requests.length;
  // 合成が求めるもの: 演目の映像は {programId}、演者映像は {trackId, kind: 'camera'}。符号化は connect()
  assert.deepEqual(await src.fetchViewToken({ programId: 'p-A' }), { url: MEDIA, room: 'lt-p-A', token: before.program });
  assert.deepEqual(await src.fetchViewToken({ trackId: 'A', kind: 'camera' }), { url: MEDIA, room: 'lt-cam-A', token: before.camera });
  assert.deepEqual(await output.connect(), { url: MEDIA, token: before.out });
  // トークンを求められた後は、次は版を付けずに聞く（待たされずに、新しいトークンをもらう）
  await until(() => lt.requests.length > asked, '次の問い合わせ');
  assert.ok(lt.requests[asked].body.since === undefined || lt.requests[asked].body.since === null, '版を付けない');
  await until(() => lt.settled(), '次の変化を待つ');
  assert.notEqual(lt.last.A.program, before.program, 'LT は応答のたびにトークンを作り直す');
  assert.equal((await src.fetchViewToken({ programId: 'p-A' })).token, lt.last.A.program);
  assert.equal((await src.fetchViewToken({ trackId: 'A', kind: 'camera' })).token, lt.last.A.camera);
  assert.equal((await output.connect()).token, lt.last.A.out);
  assert.equal(m.scenes.length, 1, 'トークンだけの違いでは、画面の状態を渡し直さない');
  // 演者映像の入力が無い仕事: 演者映像は NOT_FOUND・演目の映像は取れる
  lt.set([jobOf('A', { inputs: { program: { url: MEDIA, room: 'lt-p-A' }, camera: null } })]);
  await until(() => lt.settled(), '入力の無い仕事を受け取る');
  await assert.rejects(src.fetchViewToken({ trackId: 'A', kind: 'camera' }), (e) => e.code === 'NOT_FOUND');
  assert.equal((await src.fetchViewToken({ programId: 'p-A' })).room, 'lt-p-A');
  // 演目の映像の入力が無い仕事（カメラ割込みだけ）
  lt.set([jobOf('A', { inputs: { program: null, camera: { url: MEDIA, room: 'lt-cam-A' } } })]);
  await until(() => lt.settled(), '入力の無い仕事を受け取る');
  await assert.rejects(src.fetchViewToken({ programId: 'p-A' }), (e) => e.code === 'NOT_FOUND');
  assert.equal((await src.fetchViewToken({ trackId: 'A', kind: 'camera' })).token, lt.last.A.camera);
  // 入力が現れた（画面の状態は同じ）: 合成に取り直してもらう
  const n = m.scenes.length;
  lt.set([jobOf('A')]);
  await until(() => m.scenes.length === n + 1, '取り直しを求める');
  assert.deepEqual(m.scenes[n], { scene: sceneOf('A'), hint: { refresh: true } });
  assert.equal(fx.mixers.length, 1);
});

test('仕事から消えたトラックは止める（ほかのトラックは続ける）。また現れたら作り直す', async (t) => {
  const { lt, fx, runner, logs: out } = await setup(t, { jobs: [jobOf('A'), jobOf('B')] });
  runner.start();
  await until(() => fx.live('A') && fx.live('B'), '2 つのトラックの合成が始まる');
  const a = fx.live('A');
  const b = fx.live('B');
  assert.deepEqual(b.scenes[0].scene, sceneOf('B'));
  assert.equal(runner.stats().status, '合成中（2 トラック）');
  lt.set([jobOf('B')]);
  await until(() => a.stopped === 1, 'A を止める');
  assert.equal(a.opts.encoder.stopped, 1, '符号化も止まる');
  await assert.rejects(a.opts.source.fetchViewToken({ programId: 'p-A' }), (e) => e.code === 'NOT_FOUND', '止めたトラックへはトークンを渡さない');
  await assert.rejects(a.opts.encoder.opts.outputs[0].connect());
  assert.equal(b.stopped, 0);
  assert.deepEqual(runner.stats().tracks.map((x) => x.trackId), ['B']);
  lt.set([jobOf('A'), jobOf('B')]);
  await until(() => fx.of('A').length === 2 && fx.live('A'), 'A を作り直す');
  assert.notEqual(fx.live('A'), a);
  assert.equal(fx.live('A').scenes.length, 1);
  assert.equal(fx.of('B').length, 1);
  // 仕事なし: すべて止める
  lt.set([]);
  await until(() => fx.mixers.every((m) => m.stopped === 1), 'すべて止める');
  await until(() => runner.stats().status === '待機中（合成するトラックなし）', '待機中');
  assert.deepEqual(runner.stats().tracks, []);
  assert.ok(fx.encoders.every((e) => e.stopped >= 1));
  assert.ok(secretFree(out));
});

test('LT に届かない間（500・応答なし・サーバ停止）は合成を続け、戻ったら追従する。止めるのは「仕事なし」の応答だけ', async (t) => {
  const { lt, fx, runner, logs: out } = await setup(t, { jobs: [jobOf('A')], opts: { waitMs: 100, timeoutExtraMs: 100 } });
  runner.start();
  await until(() => fx.live('A'), '合成が始まる');
  const a = fx.live('A');
  // ① LT が 500 を返す
  lt.fail = 500;
  await until(() => runner.stats().status === 'LT に届きません', '届かない状態');
  const failedAt = lt.requests.length;
  await until(() => lt.requests.length >= failedAt + 3, '聞き直しを続ける');
  assert.equal(a.stopped, 0, '合成は止めない');
  assert.equal(a.scenes.length, 1);
  assert.deepEqual(runner.stats().tracks.map((x) => x.trackId), ['A']);
  assert.equal(out.filter((m) => m.includes('HTTP 500')).length, 1, '同じ理由は 1 度だけ記録する');
  // 戻った: 版を付けずに聞き直し、その間の変化に追従する
  const cut = sceneOf('A');
  cut.camera.cut = true;
  lt.jobs = [jobOf('A', { scene: cut })];
  lt.version += 1;
  lt.fail = 0;
  await until(() => a.scenes.length === 2, '戻った後の変化が渡る');
  const back = lt.requests.find((r, i) => i > 0 && !r.fail && lt.requests[i - 1].fail === 500);
  assert.ok(back.body.since === undefined || back.body.since === null, '失敗の後は、版を付けない');
  assert.ok(out.some((m) => m.includes('LT と通信できています')));
  assert.equal(fx.mixers.length, 1, '作り直さない');
  // ② LT が応答しない（待つ時間を過ぎても返らない）: あきらめて聞き直す
  await until(() => lt.settled(), '次の変化を待つ');
  lt.hang = true;
  for (const done of [...lt.waiters]) done();
  await until(() => runner.stats().status === 'LT に届きません', '応答なし');
  assert.equal(a.stopped, 0);
  lt.hang = false;
  await until(() => /^合成中/.test(runner.stats().status), '戻る');
  // ③ LT のサーバが止まっている。その間に、LT の側では A が終わり B が始まった
  await lt.close();
  await until(() => runner.stats().status === 'LT に届きません', 'つなげない');
  lt.jobs = [jobOf('B')];
  lt.version += 1;
  await sleep(150);
  assert.equal(a.stopped, 0, '届かない間は、最後に受け取った仕事のまま');
  assert.equal(fx.of('B').length, 0);
  await lt.listen(lt.port);
  await until(() => a.stopped === 1 && fx.live('B'), '戻ったら、応答のとおりにする');
  assert.deepEqual(runner.stats().tracks.map((x) => x.trackId), ['B']);
  assert.ok(secretFree(out));
});

test('合成キーが違う（403）・LT が仕事を出していない（503）: 1 度だけ記録して聞き直し、動いている合成は止めない', async (t) => {
  const { lt, fx, runner, logs: out } = await setup(t, { jobs: [jobOf('A')], ltKey: 'another-key' });
  runner.start();
  await until(() => lt.requests.length >= 4, '聞き直しを続ける');
  assert.equal(lt.requests[0].auth, `Bearer ${KEY}`);
  assert.equal(runner.stats().status, '合成キーが使えません');
  assert.equal(fx.mixers.length, 0, '何も始めない');
  assert.equal(out.filter((m) => m.includes('合成キーが使えません')).length, 1, '1 度だけ記録する');
  // キーが合った: 始める
  lt.key = KEY;
  await until(() => fx.live('A'), '合成が始まる');
  assert.ok(out.some((m) => m.includes('LT と通信できています')));
  const a = fx.live('A');
  // 動いている間にキーが断られた（発行し直された）: 合成は続ける
  lt.key = 'reissued-key';
  for (const done of [...lt.waiters]) done();
  await until(() => runner.stats().status === '合成キーが使えません', 'キーが断られる');
  assert.equal(a.stopped, 0);
  assert.equal(out.filter((m) => m.includes('合成キーが使えません')).length, 2);
  // 503
  lt.fail = 503;
  await until(() => /503/.test(runner.stats().status), '503');
  const n = lt.requests.length;
  await until(() => lt.requests.length >= n + 2, '聞き直しを続ける');
  assert.equal(a.stopped, 0);
  assert.equal(out.filter((m) => m.includes('HTTP 503')).length, 1);
  lt.fail = 0;
  lt.key = KEY;
  await until(() => runner.stats().status === '合成中（1 トラック）', '戻る');
  assert.equal(fx.mixers.length, 1);
  assert.ok(secretFree(out));
  assert.ok(!out.some((m) => m.includes('another-key')));
});

test('LIVEKIT_LOCAL_URL: 完成映像と同じ中継サーバの URL だけを、同じ機械の URL に置き換える', async (t) => {
  const jobs = [
    jobOf('A', { inputs: { program: { url: MEDIA, room: 'lt-p-A' }, camera: { url: OTHER, room: 'lt-cam-A' } } }),
    jobOf('B', { inputs: { program: { url: OTHER, room: 'lt-p-B' }, camera: { url: `${MEDIA}/`, room: 'lt-cam-B' } } }),
  ];
  const { lt, fx, runner } = await setup(t, { jobs, opts: { localLivekitUrl: LOCAL, waitMs: 2000 } });
  runner.start();
  await until(() => fx.live('A') && fx.live('B') && lt.settled(), '合成が始まる');
  const a = fx.live('A');
  assert.deepEqual(await a.opts.encoder.opts.outputs[0].connect(), { url: LOCAL, token: lt.last.A.out });
  assert.deepEqual(await a.opts.source.fetchViewToken({ programId: 'p-A' }), { url: LOCAL, room: 'lt-p-A', token: lt.last.A.program });
  assert.deepEqual(await a.opts.source.fetchViewToken({ trackId: 'A', kind: 'camera' }), { url: OTHER, room: 'lt-cam-A', token: lt.last.A.camera }, '別の中継サーバはそのまま');
  const b = fx.live('B');
  assert.equal((await b.opts.source.fetchViewToken({ programId: 'p-B' })).url, OTHER);
  assert.equal((await b.opts.source.fetchViewToken({ trackId: 'B', kind: 'camera' })).url, LOCAL, '末尾の / の違いは同じサーバとみなす');
  assert.equal((await b.opts.encoder.opts.outputs[0].connect()).url, LOCAL);
});

test('外部 PIP の画像は、合成キーを付けて LT から取る（LT の外へは取りに行かない）', async (t) => {
  const { lt, fx, runner } = await setup(t, { jobs: [jobOf('A')] });
  runner.start();
  await until(() => fx.live('A'), '合成が始まる');
  const src = fx.live('A').opts.source;
  const buf = await src.fetchImage(sceneOf('A').overlay.imageUrl);
  assert.ok(Buffer.isBuffer(buf));
  assert.equal(buf.toString(), 'PNG-A');
  assert.deepEqual(lt.images, [{ auth: `Bearer ${KEY}`, url: '/api/livekit/compose-overlay?trackId=A&v=3' }]);
  await assert.rejects(src.fetchImage('/api/livekit/compose-overlay?trackId=Z'), /HTTP 404/);
  assert.equal(lt.images.length, 2);
  await assert.rejects(src.fetchImage('https://other.example.com/x.png'));
  await assert.rejects(src.fetchImage('@other.example.com/x.png'));
  assert.equal(lt.images.length, 2, 'パスでない URL には、合成キーを送らない');
});

test('1 つのトラックが始められなくても、ほかのトラックは始める。失敗したトラックは次の応答でやり直す', async (t) => {
  const { lt, fx, runner, logs: out } = await setup(t, { jobs: [jobOf('A'), jobOf('B')] });
  fx.failStart.add('lt-out-A');
  runner.start();
  await until(() => fx.live('B') && fx.live('B').scenes.length === 1, 'B の合成が始まる');
  await until(() => fx.of('A').length >= 3, 'A をやり直し続ける');
  const b = fx.live('B');
  assert.equal(fx.live('A'), null);
  assert.equal(fx.of('B').length, 1, 'B は作り直さない');
  assert.equal(b.scenes.length, 1);
  assert.equal(b.stopped, 0);
  assert.deepEqual(runner.stats().tracks.map((x) => x.trackId), ['B']);
  assert.equal(out.filter((m) => m.includes('合成を始められません')).length, 1, '同じ理由は 1 度だけ記録する');
  // 失敗したトラックのことも、LT へ知らせる
  const told = lt.requests.map((r) => r.body.stats.find((s) => s.trackId === 'A')).find(Boolean);
  assert.deepEqual({ ...told, lastError: null }, { trackId: 'A', fps: 0, main: null, lastError: null, dropped: 0, restarts: 0, upSec: 0 });
  assert.match(told.lastError, /合成を始められません/);
  // 始められるようになった: 次の応答で始まる。失敗した分の符号化は残さない
  fx.failStart.clear();
  await until(() => fx.live('A') && fx.live('A').scenes.length === 1, 'A の合成が始まる');
  const live = fx.live('A');
  assert.ok(fx.of('A').filter((m) => m !== live).every((m) => m.stopped === 1 && m.opts.encoder.stopped >= 1));
  await until(() => runner.stats().status === '合成中（2 トラック）', '2 つとも合成中');
  assert.equal(fx.of('B').length, 1);
  assert.equal(b.stopped, 0);
});

test('stop(): 途中の問い合わせを打ち切り、すべての合成を止める。その後は聞かない', async (t) => {
  const { lt, fx, runner } = await setup(t, { jobs: [jobOf('A'), jobOf('B')], opts: { waitMs: 5000 } });
  runner.start();
  runner.start(); // 2 度呼んでも、聞くのは 1 本
  await until(() => fx.live('A') && fx.live('B') && lt.settled(), '合成が始まり、次の変化を待つ');
  const n = lt.requests.length;
  const at = Date.now();
  await runner.stop();
  assert.ok(Date.now() - at < 1000, `待っている問い合わせを待たずに止まる（${Date.now() - at} ms）`);
  assert.ok(fx.mixers.every((m) => m.stopped === 1));
  assert.ok(fx.encoders.every((e) => e.stopped === 1));
  assert.deepEqual(runner.stats().tracks, []);
  assert.equal(runner.stats().status, '停止');
  await until(() => lt.waiters.size === 0, 'LT への問い合わせが切れる');
  runner.start();
  await runner.stop();
  await sleep(100);
  assert.equal(lt.requests.length, n, '止めた後は聞かない');
  assert.equal(fx.mixers.length, 2);
});

test('設定: COMPOSE_KEY があれば「仕事を聞く」（KIOSK_KEY より優先）。要るのは LT_URL と COMPOSE_KEY だけ', async () => {
  const { loadConfig } = await load('config.mjs');
  const jobs = loadConfig({ LT_URL: 'https://lt.example.com/sys/media', COMPOSE_KEY: ` ${KEY} `, KIOSK_KEY: 'kiosk-key', LIVEKIT_LOCAL_URL: LOCAL, BITRATE_H264: '8000000' });
  assert.deepEqual(jobs.missing, [], '中継サーバの API キー・合言葉・証明書は要らない');
  assert.equal(jobs.cfg.mode, 'jobs');
  assert.equal(jobs.cfg.demo, false);
  assert.equal(jobs.cfg.ltUrl, 'https://lt.example.com', 'LT_URL はホストの部分だけ');
  assert.equal(jobs.cfg.composeKey, KEY);
  assert.equal(jobs.cfg.localLivekitUrl, LOCAL);
  assert.deepEqual(jobs.cfg.jobs, { codec: 'h264', bitrate: 8000000 });
  assert.deepEqual(jobs.cfg.video, VIDEO);
  const plain = loadConfig({ LT_URL: 'https://lt.example.com', COMPOSE_KEY: KEY });
  assert.deepEqual(plain.missing, []);
  assert.equal(plain.cfg.localLivekitUrl, '');
  assert.deepEqual(plain.cfg.jobs, { codec: 'h264', bitrate: 6000000 }, '既定は 6 Mbps');
  assert.deepEqual(loadConfig({ COMPOSE_KEY: KEY }).missing, ['LT_URL']);
  assert.equal(loadConfig({ LT_URL: 'https://lt.example.com', COMPOSE_KEY: KEY, LIVEKIT_LOCAL_URL: '127.0.0.1:7880' }).missing.length, 1);
  // ほかの動かし方は今までどおり
  const kiosk = loadConfig({ LT_URL: 'https://lt.example.com/kiosk', KIOSK_KEY: 'kiosk-key', LIVEKIT_API_KEY: 'APItest', LIVEKIT_API_SECRET: 's'.repeat(32), PAGE_KEY: 'page' });
  assert.deepEqual(kiosk.missing, []);
  assert.deepEqual([kiosk.cfg.mode, kiosk.cfg.demo, kiosk.cfg.ltUrl, kiosk.cfg.composeKey], ['kiosk', false, 'https://lt.example.com', '']);
  assert.ok(loadConfig({ KIOSK_KEY: 'kiosk-key', LIVEKIT_API_KEY: 'APItest', LIVEKIT_API_SECRET: 's'.repeat(32), PAGE_KEY: 'page' }).missing.includes('LT_URL'));
  const demo = loadConfig({});
  assert.deepEqual([demo.cfg.mode, demo.cfg.demo], ['demo', true]);
  assert.deepEqual(demo.missing, ['LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'PAGE_KEY']);
  assert.deepEqual(loadConfig({ LIVEKIT_API_KEY: 'APItest', LIVEKIT_API_SECRET: 's'.repeat(32), PAGE_KEY: 'page' }).missing, []);
});

test('合成キーが断られ続けたら（キーを消された・発行し直された）、決めた時間のあとで合成を止める。キーが合えば、また始める', async (t) => {
  const { lt, fx, runner, logs: out } = await setup(t, { jobs: [jobOf('A')], opts: { authStopMs: 150 } });
  runner.start();
  await until(() => fx.live('A'), '合成が始まる');
  const a = fx.live('A');
  lt.key = 'removed-key';
  for (const done of [...lt.waiters]) done();
  await until(() => runner.stats().status === '合成キーが使えません', 'キーが断られる');
  assert.equal(a.stopped, 0, 'すぐには止めない');
  await until(() => a.stopped === 1, '断られ続けたら止める');
  assert.ok(out.some((m) => m.includes('断られ続けたので、合成を止めます')));
  assert.equal(runner.stats().tracks.length, 0);
  lt.key = KEY;
  await until(() => fx.live('A') && fx.live('A') !== a, 'キーが合えば、また始める');
  assert.ok(secretFree(out));
});

// ---------- 2026-12-06 の点検で直した所 ----------
test('前の合成を止め終わらなくても（切断が返らない）、仕事を聞くのを止めない。決めた時間だけ待って、同じトラックを始め直す', async (t) => {
  const { lt, fx, runner, logs: out } = await setup(t, { jobs: [jobOf('A'), jobOf('B')], opts: { closeWaitMs: 80 } });
  try {
    runner.start();
    await until(() => fx.live('A') && fx.live('B') && lt.settled(), '2 つとも始まる');
    const a = fx.live('A');
    const b = fx.live('B');
    fx.hangStop.add('lt-out-A');
    lt.set([jobOf('B')]);
    await until(() => a.stopped === 1, 'A を止め始める（止め終わらない）');
    // 止め終わらないまま、A がまた現れた: 決めた時間だけ待って、始め直す
    const at = Date.now();
    lt.set([jobOf('A'), jobOf('B')]);
    await until(() => fx.of('A').length === 2 && fx.of('A')[1].scenes.length === 1, 'A を始め直す');
    assert.ok(Date.now() - at >= 70, `前の合成を止め終わるのを、決めた時間は待つ（${Date.now() - at} ms）`);
    assert.equal(out.filter((m) => m.includes('前の合成を止め終わりません')).length, 1);
    assert.equal(a.opts.encoder.stopped, 0, '止め終わっていない（試験の前提）');
    // その後も、聞き続けて追従する。ほかのトラックは作り直さない
    lt.set([jobOf('A'), jobOf('B', { scene: sceneOf('B', { camera: null }) })]);
    await until(() => b.scenes.length === 2, 'B の画面の状態が変わる');
    assert.equal(fx.of('B').length, 1);
    assert.equal(b.stopped, 0);
    assert.ok(secretFree(out));
  } finally {
    fx.hangStop.clear();
    fx.release(); // 止め終わらせる（試験の後始末が待たされないように）
  }
});

test('自分の見張り: 1 回の「聞いて反映する」が決めた時間終わらなければ、1 行記録して終わらせる。ふつうに動いている間は何もしない', async (t) => {
  let stalls = 0;
  const { lt, fx, runner, logs: out } = await setup(t, {
    jobs: [jobOf('A')],
    opts: { waitMs: 30, timeoutExtraMs: 30, stallMs: 200, onStall: () => { stalls += 1; } },
  });
  try {
    runner.start();
    await until(() => fx.live('A'), 'A の合成が始まる');
    const n = lt.requests.length;
    await sleep(500); // 変化が無い間は、30 ms 待たされては聞き直す
    assert.ok(lt.requests.length > n + 3, '聞き続けている');
    assert.equal(stalls, 0, '聞き直しの合間（待ち時間）は、止まっているとみなさない');
    // B の合成の始め方が返らない（映像の部品が応答しない）: 仕事を聞く処理が、そこで止まる
    fx.hangStart.add('lt-out-B');
    lt.set([jobOf('A'), jobOf('B')]);
    await until(() => stalls === 1, '見張りが気づく');
    assert.equal(out.filter((m) => m.includes('仕事を聞く処理が') && m.includes('進んでいません')).length, 1);
    await sleep(300);
    assert.equal(stalls, 1, '知らせるのは 1 度だけ');
    assert.ok(secretFree(out));
  } finally {
    fx.hangStart.clear();
    fx.release();
  }
});

test('止めた後は、見張りも止まる', async (t) => {
  let stalls = 0;
  const { fx, runner } = await setup(t, { jobs: [jobOf('A')], opts: { waitMs: 30, timeoutExtraMs: 30, stallMs: 100, onStall: () => { stalls += 1; } } });
  runner.start();
  await until(() => fx.live('A'), 'A の合成が始まる');
  await runner.stop();
  await sleep(300);
  assert.equal(stalls, 0);
});

test('聞き直しの間隔の既定の値は、LT が「応答なし」とみなす 10 秒より十分短い。続けて聞く間隔は 50 ms', async () => {
  const { DEFAULTS } = await load('jobs.mjs');
  assert.ok(DEFAULTS.retryMinMs <= DEFAULTS.retryMaxMs && DEFAULTS.retryMaxMs <= 5000, '届かないとき・トラックを始められないとき');
  assert.ok(DEFAULTS.unavailableRetryMs <= 3000, '503 のとき');
  assert.ok(DEFAULTS.closeWaitMs < 10000, '前の合成を止め終わるのを待つ上限');
  assert.equal(DEFAULTS.minIntervalMs, 50);
  assert.equal(DEFAULTS.stallMs, 60000);
});

test('stats({interval: true}): トラックごとに、前に聞いてからの分の数字（1 分ごとの記録用）を付ける', async (t) => {
  const { fx, runner } = await setup(t, { jobs: [jobOf('A')] });
  runner.start();
  await until(() => fx.live('A'), 'A の合成が始まる');
  assert.equal('interval' in runner.stats().tracks[0], false, '頼まれなければ付けない（数え直してしまうので）');
  assert.equal(runner.stats({ interval: true }).tracks[0].interval, null, '合成が出せなければ null');
  let asked = 0;
  fx.live('A').intervalStats = () => { asked += 1; return { frames: 1800, composeMs: { avg: 2.9, max: 7.5 } }; };
  runner.stats();
  assert.equal(asked, 0);
  assert.deepEqual(runner.stats({ interval: true }).tracks[0].interval, { frames: 1800, composeMs: { avg: 2.9, max: 7.5 } });
  assert.equal(asked, 1);
});

test('設定: 出力の幅・高さは偶数の整数に丸める。本番で LT_URL が http://（同じ機械を除く）なら、起動はするが知らせる', async () => {
  const { loadConfig } = await load('config.mjs');
  const base = { LT_URL: 'https://lt.example.com', COMPOSE_KEY: KEY };
  assert.deepEqual(loadConfig(base).cfg.video, { width: 1920, height: 1080, fps: 30 });
  assert.deepEqual(loadConfig({ ...base, OUTPUT_WIDTH: '1281', OUTPUT_HEIGHT: '721' }).cfg.video, { width: 1280, height: 720, fps: 30 });
  assert.deepEqual(loadConfig({ ...base, OUTPUT_WIDTH: '1280.9', OUTPUT_HEIGHT: '1', OUTPUT_FPS: '25' }).cfg.video, { width: 1280, height: 1080, fps: 25 }, '小さすぎる値は既定に戻す');
  assert.deepEqual(loadConfig(base).warnings, []);
  const plain = loadConfig({ ...base, LT_URL: 'http://lt.example.com/sys' });
  assert.deepEqual(plain.missing, [], '起動はする');
  assert.equal(plain.warnings.length, 1);
  assert.match(plain.warnings[0], /LT_URL が http:\/\//);
  assert.ok(!plain.warnings[0].includes(KEY));
  for (const url of ['http://127.0.0.1:3000', 'http://localhost:3000', 'http://[::1]:3000']) {
    assert.deepEqual(loadConfig({ ...base, LT_URL: url }).warnings, [], url);
  }
  assert.deepEqual(loadConfig({}).warnings, [], '検証の動かし方では見ない');
});

test('絵の渡し方（FRAME_TRANSPORT。2026-12-07。16 §13.7）: 既定は共有メモリ（shm）。pipe と書けばパイプ。符号化を作るときに渡す', async (t) => {
  const { loadConfig } = await load('config.mjs');
  const base = { LT_URL: 'https://lt.example.com', COMPOSE_KEY: KEY };
  assert.equal(loadConfig(base).cfg.frameTransport, 'shm');
  assert.equal(loadConfig({ ...base, FRAME_TRANSPORT: ' PIPE ' }).cfg.frameTransport, 'pipe');
  assert.equal(loadConfig({ ...base, FRAME_TRANSPORT: 'その他' }).cfg.frameTransport, 'shm');
  const a = await setup(t, { jobs: [jobOf('A')] });
  a.runner.start();
  await until(() => a.fx.live('A'), '合成が始まる');
  assert.equal(a.fx.encoders[0].opts.transport, 'shm');
  const b = await setup(t, { jobs: [jobOf('A')], opts: { frameTransport: 'pipe' } });
  b.runner.start();
  await until(() => b.fx.live('A'), '合成が始まる');
  assert.equal(b.fx.encoders[0].opts.transport, 'pipe');
});

test('映像が途切れて最後の絵を出している間（2026-12-07。09 §7.17）は、LT へ知らせる状態の main に印を付ける（32 文字まで）', async (t) => {
  const { lt, fx, runner } = await setup(t, { jobs: [jobOf('A')] });
  runner.start();
  await until(() => fx.live('A') && lt.settled(), '合成が始まる');
  const a = fx.live('A');
  const base = a.stats();
  a.stats = () => ({ ...base, main: null, held: true, heldSize: '1920x1080' });
  for (const done of [...lt.waiters]) done(); // 待たせている応答を返す → 次の問い合わせに、いまの状態が載る
  await until(() => lt.requests.at(-1).body.stats[0].main === '1920x1080（止めた絵）', '印の付いた状態が届く');
  assert.ok([...lt.requests.at(-1).body.stats[0].main].length <= 32);
  a.stats = () => base;
  for (const done of [...lt.waiters]) done();
  await until(() => lt.requests.at(-1).body.stats[0].main === '1920x1080', '戻ったら、印を外す');
});
