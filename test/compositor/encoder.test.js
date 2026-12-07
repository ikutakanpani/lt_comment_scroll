'use strict';

// サーバ合成: 符号化の子プロセスの親側（stage-compositor/src/encoder.mjs）。仕様: doc/v2/16_server_compose.md §8・§13.3
//   2026-12-06 の点検で足した見張り（絵を渡しているのに送出を始めない・送出中なのに符号化が進まない → 止めて起動し直す）と、
//   子プロセスの 'error'・起動の失敗でプロセスごと落ちないことを確かめる。
//   子プロセスは起動しない（spawn の代わりに、呼ばれ方を記録する偽物を渡す。子の本体は映像の部品が要る）。
//   絵の渡し方（2026-12-07。16 §13.7）: 共有メモリ（実際のファイルを一時の置き場に作って、偽物の子に読ませる）と、パイプへの
//   切り替わり。終わりに、本物の子プロセス（encoder-worker.mjs。映像の部品だけ偽物）を起動して、絵が中身のまま届くことを確かめる。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');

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
    // 共有メモリで渡された絵（{type: 'frame', slot, seq}）: 引き継いだファイル（stdio の 5 番目）から、その枠を読んで、
    // 「受け取った」を返す。hold が true の間は受け取らない（held に溜める。take で 1 枚ずつ受け取れる）
    c.frames = [];
    c.hold = false;
    c.held = [];
    c.take = (m, error = null) => {
      const b = Buffer.alloc(FRAME.length);
      fs.readSync(opts.stdio[4], b, 0, b.length, m.slot * b.length);
      c.frames.push(b);
      c.emit('message', error ? { type: 'done', seq: m.seq, error } : { type: 'done', seq: m.seq });
    };
    c.send = (m) => {
      c.sent.push(m);
      if (m && m.type === 'frame') { if (c.hold) c.held.push(m); else setImmediate(() => c.take(m)); }
    };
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
    transport: 'pipe', // 前からの試験は、パイプの渡し方で確かめる（共有メモリは、下の setupShm）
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

// ---------- 絵の渡し方: 共有メモリ（2026-12-07。doc/v2/16_server_compose.md §13.7） ----------
const count = (lines, text) => lines.filter((m) => m.includes(text)).length;
/** k 枚目の絵（中身で見分けられるようにする） */
const frameOf = (k) => { const f = new Uint8Array(FRAME.length); for (let i = 0; i < f.length; i++) f[i] = (i * 7 + k * 13) & 255; return f; };
const framesSent = (c) => c.sent.filter((m) => m && m.type === 'frame');

/** node:fs の代わり（本物を呼びながら、作った・消した・開いているものを記録する。fail に名前を入れると、その操作を失敗させる） */
function fsSpy() {
  const spy = { created: [], unlinked: [], modes: [], open: new Set(), fail: new Set() };
  const boom = (op, code) => { if (spy.fail.has(op)) throw Object.assign(new Error(`${op} ${code}（試験）`), { code }); };
  spy.fs = {
    openSync: (p, flags, mode) => {
      boom('open', 'EACCES');
      const fd = fs.openSync(p, flags, mode);
      spy.created.push(p);
      spy.modes.push([flags, mode]);
      spy.open.add(fd);
      return fd;
    },
    writeSync: (...a) => { boom('write', 'ENOSPC'); return fs.writeSync(...a); },
    unlinkSync: (p) => { fs.unlinkSync(p); spy.unlinked.push(p); },
    closeSync: (fd) => { fs.closeSync(fd); spy.open.delete(fd); },
  };
  return spy;
}

/** 共有メモリで渡す設定で作る。ファイルは、試験ごとの一時の置き場（/dev/shm の代わり）に作る */
async function setupShm(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ltcs-shm-'));
  const spy = fsSpy();
  const s = await setup(t, { transport: 'shm', shmDir: dir, fsImpl: spy.fs, notLiveKillMs: 60000, ...opts });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  /** 置き場に残っているファイル */
  const left = () => fs.readdirSync(dir);
  return { ...s, dir, spy, left };
}

test('共有メモリで渡す: 絵は中身のまま届く。枠は使い回し、子が受け取るまで書き換えない。空きが無ければ捨てる。ファイルは作ってすぐ名前を消し、止めたら閉じる', async (t) => {
  const s = await setupShm(t);
  assert.equal(s.enc.direct(), false, '始める前は、まだ使っていない');
  s.enc.start();
  const c = s.kid(0);
  // ファイル: 1 つ作って、すぐ名前を消す（番号だけを、子へ引き継ぐ）
  assert.equal(s.spy.created.length, 1);
  assert.match(path.basename(s.spy.created[0]), new RegExp(`^lt-stage-compositor-${process.pid}-[0-9a-f]{16}\\.i420$`));
  assert.deepEqual(s.spy.modes[0], ['wx+', 0o600], '新しく作る・読み書きは自分だけ');
  assert.deepEqual(s.spy.unlinked, s.spy.created);
  assert.deepEqual(s.left(), []);
  assert.equal(c.opts.stdio.length, 5);
  assert.equal(s.spy.open.has(c.opts.stdio[4]), true, '開いたままの番号を引き継ぐ');
  assert.deepEqual(JSON.parse(c.opts.env.ENCODER_CONFIG).shm, { fd: 4, slots: 4 });
  assert.equal(fs.fstatSync(c.opts.stdio[4]).size, 4 * FRAME.length, '絵 4 枚分を、先に確保する');
  assert.equal(s.enc.stats().transport, 'shm');
  assert.equal(s.enc.direct(), true);
  assert.equal(count(s.logs, '絵の受け渡し: 共有メモリ'), 1);

  // 中身のまま届く。capture() から戻ったら、渡した入れ物は書き換えてよい（子が読む前でも）
  const a = frameOf(1);
  s.enc.capture(a);
  a.fill(0);
  await until(() => c.frames.length === 1, '1 枚目が届く');
  assert.deepEqual(c.frames[0], Buffer.from(frameOf(1)));
  assert.deepEqual(framesSent(c), [{ type: 'frame', slot: 0, seq: 1 }]);
  assert.equal(c.written, 0, 'パイプへは書かない');
  // 受け取りが返れば、枠は空く（続けて渡しても、同じ枠を使い回す）
  for (let k = 2; k <= 6; k++) {
    s.enc.capture(frameOf(k));
    await until(() => c.frames.length === k, `${k} 枚目が届く`);
    assert.deepEqual(c.frames[k - 1], Buffer.from(frameOf(k)));
  }
  assert.deepEqual([...new Set(framesSent(c).map((m) => m.slot))], [0]);
  assert.equal(s.enc.stats().dropped, 0);

  // 子が受け取らない間: 4 枚まで置き（別々の枠）、その先は捨てる（置いた絵は書き換えない）
  c.hold = true;
  for (let k = 7; k <= 12; k++) s.enc.capture(frameOf(k));
  assert.deepEqual(framesSent(c).slice(6).map((m) => [m.slot, m.seq]), [[0, 7], [1, 8], [2, 9], [3, 10]]);
  assert.equal(s.enc.stats().dropped, 2);
  // 1 枚受け取った（枠 1）→ その枠だけが空く
  c.take(c.held.splice(1, 1)[0]);
  assert.deepEqual(c.frames.at(-1), Buffer.from(frameOf(8)));
  s.enc.capture(frameOf(13));
  s.enc.capture(frameOf(14));
  assert.deepEqual([framesSent(c).at(-1).slot, framesSent(c).at(-1).seq], [1, 11]);
  assert.equal(s.enc.stats().dropped, 3);
  for (const m of c.held.splice(0)) c.take(m);
  assert.deepEqual(c.frames.slice(-4).map((b) => b[0]), [7, 9, 10, 13].map((k) => frameOf(k)[0]), '待たせた絵も、中身のまま');
  assert.deepEqual(c.frames.at(-1), Buffer.from(frameOf(13)));
  c.hold = false;

  // 子が止まった → 起動し直し: 同じファイルを引き継ぐ（作り直さない）。受け取りを待っていた枠は空く
  c.hold = true;
  for (let k = 20; k <= 23; k++) s.enc.capture(frameOf(k));
  c.emit('exit', 1, null);
  await until(() => s.spawnImpl.kids.length === 2, '起動し直す');
  const c2 = s.kid(1);
  assert.equal(c2.opts.stdio[4], c.opts.stdio[4]);
  assert.equal(s.spy.created.length, 1);
  const before = s.enc.stats().dropped;
  for (let k = 30; k <= 33; k++) s.enc.capture(frameOf(k));
  await until(() => c2.frames.length === 4, '新しい子に届く');
  assert.deepEqual(c2.frames.map((b) => b[0]), [30, 31, 32, 33].map((k) => frameOf(k)[0]));
  assert.equal(s.enc.stats().dropped, before);
  // 前の子の「受け取った」が遅れて届いても、いまの枠は空けない
  c2.hold = true;
  s.enc.capture(frameOf(40));
  c.emit('message', { type: 'done', seq: framesSent(c2).at(-1).seq });
  for (let k = 41; k <= 44; k++) s.enc.capture(frameOf(k));
  assert.equal(s.enc.stats().dropped, before + 1, '4 枚置いたら、5 枚目は捨てる');

  // 止める: ファイルを閉じる。残さない
  await s.enc.stop();
  assert.equal(s.spy.open.size, 0);
  assert.deepEqual(s.left(), []);
  assert.equal(s.enc.direct(), false);
  s.enc.capture(frameOf(50)); // 止めた後は、何もしない（投げない）
});

test('共有メモリが使えなければ、1 行記録してパイプで渡す（置き場が無い・作れない・足りない）。FRAME_TRANSPORT=pipe のときは、共有メモリに触れない', async (t) => {
  // 置き場が無い
  const none = await setup(t, { transport: 'shm', shmDir: path.join(os.tmpdir(), `ltcs-no-such-dir-${process.pid}`) });
  none.enc.start();
  assert.equal(count(none.logs, '絵の受け渡し: 共有メモリ（'), 1);
  assert.equal(count(none.logs, '使えません（ENOENT）。パイプで渡します'), 1);
  assert.deepEqual([none.enc.stats().transport, none.enc.direct()], ['pipe', false]);
  assert.equal(none.kid(0).opts.stdio.length, 4);
  assert.equal(JSON.parse(none.kid(0).opts.env.ENCODER_CONFIG).shm, null);
  none.enc.capture(frameOf(1));
  assert.equal(none.kid(0).written, 1, 'パイプへ書く');
  assert.deepEqual(framesSent(none.kid(0)), []);

  // 作れない（権限が無い）
  const noOpen = await setupShm(t);
  noOpen.spy.fail.add('open');
  noOpen.enc.start();
  assert.equal(count(noOpen.logs, '使えません（EACCES）。パイプで渡します'), 1);
  assert.equal(noOpen.enc.stats().transport, 'pipe');
  assert.deepEqual(noOpen.left(), []);

  // 足りない（先に全部の枠へ書いて確かめる）: 作ったファイルは閉じて、残さない
  const full = await setupShm(t);
  full.spy.fail.add('write');
  full.enc.start();
  assert.equal(count(full.logs, '使えません（ENOSPC）。パイプで渡します'), 1);
  assert.equal(full.enc.stats().transport, 'pipe');
  assert.equal(full.spy.created.length, 1);
  assert.equal(full.spy.open.size, 0);
  assert.deepEqual(full.left(), []);
  full.enc.capture(frameOf(1));
  assert.equal(full.kid(0).written, 1);
  // 子を起動し直しても、もう試さない（記録も 1 度だけ）
  full.spy.fail.clear();
  full.kid(0).emit('exit', 1, null);
  await until(() => full.spawnImpl.kids.length === 2, '起動し直す');
  assert.equal(full.spy.created.length, 1);
  assert.equal(full.kid(1).opts.stdio.length, 4);
  assert.equal(count(full.logs, 'パイプで渡します'), 1);

  // はじめからパイプ
  const pipe = await setupShm(t, { transport: 'pipe' });
  pipe.enc.start();
  assert.equal(pipe.spy.created.length, 0);
  assert.equal(count(pipe.logs, '絵の受け渡し: パイプ'), 1);
  assert.deepEqual([pipe.enc.stats().transport, pipe.enc.direct()], ['pipe', false]);
  pipe.enc.capture(frameOf(1));
  assert.equal(pipe.kid(0).written, 1);
});

test('共有メモリで渡している途中の失敗（書けない・子が読めない）: その 1 枚は捨てて、以後はパイプで渡す', async (t) => {
  // 書けない
  const w = await setupShm(t);
  w.enc.start();
  w.enc.capture(frameOf(1));
  await until(() => w.kid(0).frames.length === 1, '共有メモリで届く');
  w.spy.fail.add('write');
  w.enc.capture(frameOf(2));
  assert.equal(count(w.logs, '共有メモリへ書けません（ENOSPC）。パイプで渡します'), 1);
  assert.deepEqual([w.enc.stats().transport, w.enc.direct(), w.enc.stats().dropped], ['pipe', false, 1]);
  assert.equal(w.spy.open.size, 0, '閉じる');
  w.enc.capture(frameOf(3));
  assert.equal(w.kid(0).written, 1, '動いている子へ、パイプで渡す');
  assert.equal(framesSent(w.kid(0)).length, 1);

  // 子が読めない（「受け取った」に、理由が付いて返る）
  const r = await setupShm(t);
  r.enc.start();
  r.kid(0).hold = true;
  r.enc.capture(frameOf(1));
  r.kid(0).take(r.kid(0).held.shift(), 'EBADF');
  assert.equal(count(r.logs, '符号化のプロセスが共有メモリを読めません（EBADF）。パイプで渡します'), 1);
  assert.equal(r.enc.stats().transport, 'pipe');
  r.enc.capture(frameOf(2));
  assert.equal(r.kid(0).written, 1);
  assert.equal(r.spy.open.size, 0);
});

test('見張り（共有メモリ）: 子が「受け取った」を返さないまま決めた時間たったら、止めて起動し直す。送出を始めない見張りも、渡した枚数で動く', async (t) => {
  const s = await setupShm(t, { stuckKillMs: 120, notLiveKillMs: 150 });
  s.enc.start();
  const c = s.kid(0);
  c.state(true, 30);
  // 受け取っている間は、止めない
  await s.feed(250);
  assert.deepEqual(c.killed, []);
  assert.ok(c.frames.length > 10);
  assert.equal(s.enc.stats().dropped, 0);
  // 受け取らなくなった: 4 枚置いたあとは捨て続け、決めた時間で止める
  c.hold = true;
  await s.feed(60);
  assert.deepEqual(c.killed, [], 'まだ決めた時間に届いていない');
  await s.feed(200);
  await until(() => c.killed.length === 1, '子を止める');
  assert.deepEqual(c.killed, ['SIGKILL']);
  assert.equal(count(s.logs, '符号化のプロセスが絵を受け取りません。止めて起動し直します'), 1);
  assert.equal(framesSent(c).length - c.frames.length, 4, '置いたままなのは 4 枚');
  await until(() => s.spawnImpl.kids.length === 2, '起動し直す');
  // 起動し直した子は受け取るが、送出を始めない（live にならない）: 渡した枚数を数えて、止める
  const c2 = s.kid(1);
  await s.feed(100);
  assert.ok(c2.frames.length >= 3, '新しい子へ渡っている');
  await s.feed(150);
  await until(() => c2.killed.length === 1, '送出を始めない子を止める');
  assert.equal(count(s.logs, '送出を始めません'), 1);
  assert.deepEqual(s.left(), []);
});

// ---------- 本物の子プロセス（encoder-worker.mjs）で確かめる ----------
// 映像の部品（@livekit/rtc-node）だけを偽物にして（node --import helpers/rtc-register.mjs）、子プロセスを実際に起動する。
// ファイルの番号の引き継ぎ・プロセス間の合図・子の読み込みが、つながって動くこと。偽物の符号化（captureFrame）が、受け取った絵の
// 要約を知らせてくる（helpers/fake-rtc-node.mjs）
const REGISTER = pathToFileURL(path.join(__dirname, 'helpers', 'rtc-register.mjs')).href;
const BIG = { width: 64, height: 36, fps: 30 };
const BIG_LEN = 64 * 36 + 2 * 32 * 18;
const bigFrame = (k) => { const f = new Uint8Array(BIG_LEN); for (let i = 0; i < f.length; i++) f[i] = (i * 31 + k * 17 + (i >> 7)) & 255; return f; };
const summary = (f) => { let sum = 0; for (let i = 0; i < f.length; i++) sum = (sum + f[i]) >>> 0; return { len: f.length, first: f[0], last: f[f.length - 1], sum }; };

async function realChild(t, opts = {}) {
  const { createEncoder } = await load('encoder.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ltcs-shm-'));
  const spy = fsSpy();
  const got = [];
  const kids = [];
  logs = [];
  const mine = logs;
  const spawnImpl = (cmd, args, o) => {
    const c = spawn(cmd, ['--import', REGISTER, ...args], o);
    c.on('message', (m) => { if (m && m.type === 'test:frame') got.push(m); });
    kids.push(c);
    return c;
  };
  const enc = createEncoder({
    video: BIG, mode: 'auto', log: (m) => mine.push(m), spawnImpl, shmDir: dir, fsImpl: spy.fs,
    outputs: [{ codec: 'h264', bitrate: 6000000, room: 'lt-out-A', connect: async () => ({ url: 'ws://relay.test', token: 'tok:lt-out-A' }) }],
    ...opts,
  });
  t.after(async () => {
    await enc.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  enc.start();
  await until(() => mine.some((m) => m.includes('送り始めました')), '子が送り始める', 8000);
  return { enc, dir, spy, got, kids, logs: mine };
}

for (const transport of ['shm', 'pipe']) {
  test(`本物の子プロセスへ渡す（${transport === 'shm' ? '共有メモリ' : 'パイプ'}）: 絵が、中身のまま・順番どおりに符号化へ届く。止めたら子は終わり、ファイルは残らない`, async (t) => {
    const s = await realChild(t, { transport });
    assert.equal(s.enc.stats().transport, transport);
    assert.equal(s.enc.direct(), transport === 'shm');
    assert.deepEqual(fs.readdirSync(s.dir), []);
    const N = 12; // 共有メモリの枠（4）より多い: 枠を使い回す
    for (let k = 1; k <= N; k++) {
      const f = bigFrame(k);
      s.enc.capture(f);
      f.fill(0); // 渡した入れ物は、戻ったら書き換えてよい
      await sleep(20);
    }
    await until(() => s.got.length === N, `${N} 枚とも届く（届いたのは ${s.got.length} 枚）`, 5000);
    for (let k = 1; k <= N; k++) {
      assert.deepEqual({ len: s.got[k - 1].len, first: s.got[k - 1].first, last: s.got[k - 1].last, sum: s.got[k - 1].sum }, summary(bigFrame(k)), `${k} 枚目`);
      assert.deepEqual([s.got[k - 1].width, s.got[k - 1].height], [64, 36]);
    }
    assert.equal(s.enc.stats().dropped, 0);
    assert.equal(count(s.logs, 'パイプで渡します'), 0);
    await s.enc.stop();
    assert.notEqual(s.kids[0].exitCode ?? s.kids[0].signalCode, null, '子は終わっている');
    assert.equal(s.spy.open.size, 0);
    assert.deepEqual(fs.readdirSync(s.dir), []);
    assert.equal(s.spy.created.length, transport === 'shm' ? 1 : 0);
  });
}
