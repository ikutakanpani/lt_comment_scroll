'use strict';

// サーバ合成: 符号化の子プロセスの親側（stage-compositor/src/encoder.mjs）。仕様: doc/v2/16_server_compose.md §8・§13.3
//   2026-12-06 の点検で足した見張り（絵を渡しているのに送出を始めない・送出中なのに符号化が進まない → 止めて起動し直す）と、
//   子プロセスの 'error'・起動の失敗でプロセスごと落ちないことを確かめる。
//   子プロセスは起動しない（spawn の代わりに、呼ばれ方を記録する偽物を渡す。子の本体は映像の部品が要る）。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const SRC = path.join(__dirname, '..', '..', 'stage-compositor', 'src');
const load = (name) => import(path.join(SRC, name));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const VIDEO = { width: 16, height: 16, fps: 30 };
const FRAME = new Uint8Array(16 * 16 + 2 * 8 * 8);
let logs = [];

async function until(cond, what, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(5);
  }
  assert.fail(`${what} にならない（記録: ${logs.slice(-6).join(' ／ ')}）`);
}

/** spawn の偽物。作った子（偽物）を kids に並べる */
function fakeSpawn() {
  const sp = (cmd, args, opts) => {
    sp.calls += 1;
    if (sp.throwNext > 0) { sp.throwNext -= 1; throw new Error('spawn ENOMEM'); }
    const c = new EventEmitter();
    c.opts = opts;
    c.pid = sp.noPid ? undefined : 4000 + sp.kids.length;
    c.connected = true;
    c.killed = [];
    c.sent = [];
    c.written = 0;
    // 渡された絵は、すぐ受け取ったことにする
    c.stdin = { writable: true, writableLength: 0, on() {}, write(buf, cb) { c.written += 1; setImmediate(cb); return true; } };
    c.send = (m) => { c.sent.push(m); };
    c.kill = (sig) => {
      c.killed.push(sig);
      c.stdin.writable = false;
      setImmediate(() => c.emit('exit', null, sig));
      return true;
    };
    /** 子からの「いまの状態」（1 秒ごとに届くもの） */
    c.state = (live, fps) => c.emit('message', { type: 'state', outs: [{ codec: 'h264', live, frames: 1, error: null, rtc: fps === null ? null : { fps } }] });
    sp.kids.push(c);
    return c;
  };
  sp.calls = 0;
  sp.kids = [];
  sp.throwNext = 0;
  sp.noPid = false;
  return sp;
}

async function setup(t, opts = {}) {
  const { createEncoder } = await load('encoder.mjs');
  const spawnImpl = fakeSpawn();
  logs = [];
  const mine = logs;
  const enc = createEncoder({
    video: VIDEO, mode: 'auto', log: (m) => mine.push(m), spawnImpl,
    outputs: [{ codec: 'h264', bitrate: 6000000, room: 'lt-out-A', connect: async () => ({ url: 'ws://relay.test', token: 'tok-out' }) }],
    notLiveKillMs: 150, stallKillMs: 100, stallMinFrames: 3, watchMs: 15, restartMs: 30,
    ...opts,
  });
  t.after(() => enc.stop());
  /** ms の間、10 ms ごとに絵を渡す */
  const feed = async (ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { enc.capture(FRAME); await sleep(10); }
  };
  return { enc, spawnImpl, logs: mine, feed, kid: (i) => spawnImpl.kids[i] };
}

test('見張り: 絵を渡しているのに、子が決めた時間どの出力も送り始めなければ、止めて起動し直す。絵を渡していない間は止めない', async (t) => {
  const s = await setup(t);
  s.enc.start();
  // 絵を渡していない（合成が止まっている）: 時間が過ぎても止めない
  await sleep(300);
  assert.deepEqual(s.kid(0).killed, []);
  assert.equal(s.spawnImpl.kids.length, 1);
  // 渡し始めた: 送出を始めないままなので、止めて起動し直す
  await s.feed(80);
  await until(() => s.kid(0).killed.length === 1, '子を止める');
  assert.deepEqual(s.kid(0).killed, ['SIGKILL']);
  assert.equal(s.logs.filter((m) => m.includes('送出を始めません')).length, 1);
  await until(() => s.spawnImpl.kids.length === 2, '起動し直す');
  assert.equal(s.enc.stats().restarts, 1);
  // 起動し直した子が送り始めれば、渡し続けても止めない（数え直している）
  s.kid(1).state(true, 30);
  await s.feed(300);
  assert.deepEqual(s.kid(1).killed, []);
  assert.equal(s.kid(1).written > 10, true);
});

test('見張り: 送出中なのに、渡した絵が決めた時間 1 枚も符号化されなければ、止めて起動し直す。符号化が進んでいる・絵を渡していない・数字が無い間は止めない', async (t) => {
  const s = await setup(t, { stallKillMs: 200 });
  s.enc.start();
  const c = s.kid(0);
  // 符号化が進んでいる
  c.state(true, 30);
  await s.feed(300);
  assert.deepEqual(c.killed, []);
  // 符号化の枚数が 0 でも、絵を渡していなければ止めない（合成が止まっている）
  c.state(true, 0);
  await sleep(350);
  assert.deepEqual(c.killed, []);
  // 数字が取れていない（rtc が無い）なら、渡していても止めない
  c.state(true, null);
  await s.feed(300);
  assert.deepEqual(c.killed, []);
  // ときどき 0 になるだけ（続いていない）なら止めない
  for (let i = 0; i < 6; i++) { c.state(true, i % 2 ? 0 : 2); await s.feed(40); }
  c.state(true, 2);
  await s.feed(40);
  assert.deepEqual(c.killed, []);
  // 渡しているのに、0 が続く: 止めて起動し直す
  c.state(true, 0);
  await s.feed(60);
  assert.deepEqual(c.killed, [], 'まだ決めた時間に届いていない');
  await s.feed(300);
  await until(() => c.killed.length === 1, '子を止める');
  assert.equal(s.logs.filter((m) => m.includes('符号化していません')).length, 1);
  await until(() => s.spawnImpl.kids.length === 2, '起動し直す');
  assert.equal(s.enc.stats().outputs[0].live, false, '止まった子の状態は残さない');
});

test('子プロセスを作れない・起動できない（error）・途中の error でも、合成のプロセスを落とさない。起動し直す', async (t) => {
  const s = await setup(t, { notLiveKillMs: 60000 });
  // 作るところで投げる（メモリ不足など）: start() は投げずに、間をあけてやり直す
  s.spawnImpl.throwNext = 1;
  s.enc.start();
  assert.equal(s.spawnImpl.kids.length, 0);
  s.enc.capture(FRAME); // 子が居ない間は捨てる
  assert.equal(s.enc.stats().dropped, 1);
  // 起動できなかった（pid が無く、error だけが来る。exit は来ない）: 起動し直す
  s.spawnImpl.noPid = true;
  await until(() => s.spawnImpl.kids.length === 1, 'やり直す');
  s.spawnImpl.noPid = false;
  s.kid(0).emit('error', Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' }));
  await until(() => s.spawnImpl.kids.length === 2, 'もう一度やり直す');
  assert.equal(s.enc.stats().restarts, 2);
  // 動いている子の error（合図を送り損ねた、など）: 記録するだけ（起動し直さない）
  s.kid(1).emit('error', new Error('channel closed'));
  await sleep(80);
  assert.equal(s.spawnImpl.kids.length, 2);
  assert.equal(s.logs.filter((m) => m.includes('符号化のプロセスでエラー')).length, 2);
  // 止まったら（exit）起動し直す。1 つの子について、起動し直しは 1 度だけ
  s.kid(1).emit('exit', 1, null);
  s.kid(1).emit('exit', 1, null);
  await until(() => s.spawnImpl.kids.length === 3, '起動し直す');
  await sleep(80);
  assert.equal(s.spawnImpl.kids.length, 3);
  assert.equal(s.enc.stats().restarts, 3);
  // 止めた後は、起動し直さない
  await s.enc.stop();
  assert.deepEqual(s.kid(2).killed, ['SIGTERM']);
  await sleep(80);
  assert.equal(s.spawnImpl.kids.length, 3);
});
