'use strict';

// サーバ合成: 映像の受信 → 重ねる（stage-compositor/src/mixer.mjs）。仕様: doc/v2/16_server_compose.md §8・§13.3
//   2026-12-06 の点検で直した所を確かめる（入力の読み取りの取り消し・取り直しの掛かり方・止め方・割込みの解除・外部 PIP の取り直し・
//   奇数の大きさの映像・記録に出す数字）。
//   映像の部品（@livekit/rtc-node）はネイティブの部品で、試験の機械には入っていない。読み込みを偽物（helpers/fake-rtc-node.mjs）へ
//   差し替えて（helpers/rtc-loader.mjs）、中継サーバで起きる出来事（映像が入る・外れる・切られる）を試験から起こす。
//   符号化（encoder.mjs）は、呼ばれ方を記録するだけの偽物。出力は小さく（320×180）して速くする。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { register } = require('node:module');
const { pathToFileURL } = require('node:url');

register('./helpers/rtc-loader.mjs', pathToFileURL(__filename));

const SRC = path.join(__dirname, '..', '..', 'stage-compositor', 'src');
const load = (name) => import(pathToFileURL(path.join(SRC, name)).href);
const loadFake = () => import(pathToFileURL(path.join(__dirname, 'helpers', 'fake-rtc-node.mjs')).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const VIDEO = { width: 320, height: 180, fps: 30 };
let logs = [];

async function until(cond, what, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(5);
  }
  assert.fail(`${what} にならない（記録: ${logs.slice(-6).join(' ／ ')}）`);
}

const programOf = (id, over = {}) => ({ id, title: id, sourceKind: 'screen', sourceDeviceId: null, overlayVisible: false, cameraPipVisible: true, ...over });
const cameraOf = (over = {}) => ({
  pipEnabled: true, cutEnabled: true, cut: false, source: { kind: 'browser', deviceId: null }, pip: { x: 5, y: 70, w: 25 }, crop: { x: 0, y: 0, w: 100, h: 100 }, ...over,
});
const sceneOf = (over = {}) => ({ trackId: 't1', program: programOf('p1'), camera: null, overlay: null, ...over });

/** 拡大・縮小の部品の偽物（その場で計算する。手放した入れ物の名前を記録する） */
async function fakeScaler() {
  const { blit, createFrame } = await load('frame.mjs');
  const sc = {
    released: [],
    createFrame,
    scale: async (purpose, src, srcRect, dst, dstRect) => { blit(dst, src, dstRect, srcRect); return true; },
    release: (purpose) => sc.released.push(purpose),
  };
  return sc;
}

async function setup(t, { scaler = null, opts = {} } = {}) {
  const { world, frame } = await loadFake();
  world.reset();
  const { createMixer } = await load('mixer.mjs');
  const { overlayFromRgba } = await load('frame.mjs');
  logs = [];
  const mine = logs;
  const out = []; // 符号化へ渡した絵の、左上の明るさ
  const encoder = {
    stopped: 0, stoppedAt: 0,
    start() {},
    capture(d) { out.push(d[0]); },
    stats: () => ({ outputs: [], mode: 'auto', dropped: 0, restarts: 0 }),
    async stop() { encoder.stopped += 1; encoder.stoppedAt = Date.now(); },
  };
  const ctl = { rooms: { program: 'lt-p1', camera: 'lt-cam' }, calls: [], failToken: 0, failImage: 0, images: [], decodes: [] };
  const source = {
    fetchViewToken: async (body) => {
      const cam = !!body && body.kind === 'camera';
      ctl.calls.push(cam ? 'camera' : 'program');
      if (!cam && ctl.failToken > 0) {
        ctl.failToken -= 1;
        const e = new Error('演目の映像の入力がありません');
        e.code = 'NOT_FOUND';
        throw e;
      }
      const room = cam ? ctl.rooms.camera : ctl.rooms.program;
      return { url: 'ws://relay.test', room, token: `tok:${room}` };
    },
    fetchImage: async (url) => {
      ctl.images.push(url);
      if (ctl.failImage > 0) { ctl.failImage -= 1; throw new Error('画像を取れません（HTTP 503）'); }
      return Buffer.from('PNG');
    },
  };
  // 画像は、置く大きさの透明な絵にする（中身は見ない）
  const decodeOverlay = async (buf, w, h) => { ctl.decodes.push(`${w}x${h}`); return overlayFromRgba(new Uint8Array(w * h * 4), w, h); };
  const mixer = createMixer({
    video: VIDEO, encoder, source, decodeOverlay, log: (m) => mine.push(m), scaler,
    inputCloseMs: 100, retryMinMs: 30, retryMaxMs: 60, ...opts,
  });
  await mixer.start();
  let stopped = false;
  const stop = async () => { if (!stopped) { stopped = true; await mixer.stop(); } };
  t.after(stop);
  /** その部屋につながるのを待って、部屋を返す */
  const roomOf = async (name) => {
    await until(() => world.connected(name).length >= 1, `部屋 ${name} につながる`);
    return world.connected(name).at(-1);
  };
  const camCalls = () => ctl.calls.filter((c) => c === 'camera').length;
  return { world, frame, mixer, encoder, out, ctl, logs: mine, stop, roomOf, camCalls };
}

test('入力を切り替える・映像が外れる・切られる・止めるたびに、映像の読み取りを取り消す（残さない）。切られた部屋の受け口も外す', async (t) => {
  const s = await setup(t);
  let room = null;
  let track = null;
  for (let i = 1; i <= 3; i++) {
    s.ctl.rooms.program = `lt-p${i}`;
    s.mixer.setScene(sceneOf({ program: programOf(`p${i}`) }));
    room = await s.roomOf(`lt-p${i}`);
    track = room.publish(`TR${i}`);
    track.push(s.frame(320, 180, 50 + i));
    await until(() => { const m = s.mixer.stats().main; return m && m.label.includes(`p${i}`) && m.video; }, `演目 p${i} の映像が主になる`);
  }
  await until(() => s.world.streams.size === 1, '前の入力の読み取りが取り消される');
  assert.equal(s.world.connected().length, 1, 'つながっているのは、いまの演目の部屋だけ');
  // 映像が外れた（発表者が画面共有を止めた）→ 読み取りを取り消す。入り直したら、また 1 本
  room.unpublish(track);
  assert.equal(s.world.streams.size, 0);
  assert.equal(s.mixer.stats().main.video, false);
  track = room.publish('TR3b');
  track.push(s.frame(320, 180, 60));
  await until(() => s.mixer.stats().main.video, '入り直した映像が出る');
  assert.equal(s.world.streams.size, 1);
  // サーバの側から切られた: 読み取りを取り消し、部屋の受け口を外す（部品の disconnect() は、切られた後は何もしない）。取り直す
  room.serverDisconnect();
  await until(() => s.world.connected('lt-p3').length === 1 && s.world.connected('lt-p3')[0] !== room, '取り直して、つなぎ直す');
  assert.equal(s.world.streams.size, 0);
  assert.equal(room.listenerCount('disconnected') + room.listenerCount('trackSubscribed') + room.listenerCount('trackUnsubscribed'), 0);
  // 止める
  s.world.connected('lt-p3')[0].publish('TR3c');
  assert.equal(s.world.streams.size, 1);
  await s.stop();
  assert.equal(s.world.streams.size, 0, '止めた後に、読み取りが残らない');
  assert.equal(s.world.connected().length, 0);
});

test('新しい映像が先に入り、古い映像が後から外れても、新しい映像を止めない（映像の ID で見分ける）', async (t) => {
  const s = await setup(t);
  s.mixer.setScene(sceneOf());
  const room = await s.roomOf('lt-p1');
  const t1 = room.publish('TR-old');
  t1.push(s.frame(320, 180, 10));
  await until(() => s.mixer.stats().main && s.mixer.stats().main.video, '映像が出る');
  const t2 = room.publish('TR-new');
  t2.push(s.frame(320, 180, 20));
  await sleep(40);
  room.unpublish(t1);
  assert.equal(s.mixer.stats().main.video, true, '外れたのは古い方: 映像ありのまま');
  const before = s.mixer.stats().main.frames;
  t2.push(s.frame(320, 180, 20));
  await until(() => s.mixer.stats().main.frames > before, '新しい映像を読み続ける');
  assert.equal(s.world.streams.size, 1);
  // いま読んでいる映像が外れたら、映像なしになる
  room.unpublish(t2);
  assert.equal(s.mixer.stats().main.video, false);
  assert.equal(s.world.streams.size, 0);
});

test('幅・高さが奇数の映像（853×480 の類い）は、偶数に切り詰めてから使う', async (t) => {
  const s = await setup(t);
  s.mixer.setScene(sceneOf());
  const room = await s.roomOf('lt-p1');
  const track = room.publish('TR1');
  track.push(s.frame(213, 121, 77));
  await until(() => s.mixer.stats().main && s.mixer.stats().main.video, '映像が出る');
  assert.equal(s.mixer.stats().main.size, '212x120');
  await until(() => s.out.length >= 1, '出力が出る');
});

test('演者映像: 映像なしで待機している間に取り直しを頼まれた後で切れても、取り直す', async (t) => {
  const s = await setup(t);
  const scene = sceneOf({ camera: cameraOf() });
  s.mixer.setScene(scene);
  const program = await s.roomOf('lt-p1');
  program.publish('TR1').push(s.frame(320, 180, 50));
  const cam = await s.roomOf('lt-cam'); // 演者映像はつないで待つ（まだ誰も送っていない）
  await until(() => s.mixer.stats().main && s.mixer.stats().main.video, '演目の映像が出る');
  // 入力の部屋が変わった、などで「取り直して」と言われる（jobs.mjs の refresh）。同じ部屋なので、入力はそのまま
  s.mixer.setScene({ ...scene }, { refresh: true });
  await sleep(40);
  assert.equal(s.world.connected('lt-cam').length, 1);
  assert.equal(s.world.connected('lt-cam')[0], cam, '同じ入力を使い続ける');
  const before = s.camCalls();
  cam.serverDisconnect();
  await until(() => s.camCalls() > before && s.world.connected('lt-cam').length === 1, '切れた演者映像を取り直す');
  assert.notEqual(s.world.connected('lt-cam')[0], cam);
});

test('止める: 入力の切断が返らなくても、符号化をすぐ止め、止める処理も終わる。拡大・縮小の入れ物を手放す', async (t) => {
  const scaler = await fakeScaler();
  const s = await setup(t, { scaler });
  s.mixer.setScene(sceneOf({ camera: cameraOf() }));
  const program = await s.roomOf('lt-p1');
  const cam = await s.roomOf('lt-cam');
  program.publish('TR1').push(s.frame(160, 90, 50)); // 出力と違う大きさ（合わせる＝拡大・縮小の部品を使う）
  cam.publish('TC1').push(s.frame(320, 180, 150));
  await until(() => s.out.length >= 1, '出力が出る');
  s.world.hangDisconnect = true;
  const at = Date.now();
  await s.stop();
  const took = Date.now() - at;
  assert.ok(took < 1000, `入力を閉じる待ちには上限がある（${took} ms）`);
  assert.equal(s.encoder.stopped, 1);
  assert.ok(s.encoder.stoppedAt - at < 60, `符号化は、入力を閉じ終わるのを待たずに止める（${s.encoder.stoppedAt - at} ms）`);
  assert.equal(s.world.streams.size, 0);
  assert.equal(scaler.released.length, 2);
  assert.match(scaler.released[0], /^main-\d+$/);
  assert.match(scaler.released[1], /^pip-\d+$/);
  const n = s.out.length;
  await sleep(150);
  assert.equal(s.out.length, n, '止めた後は出さない');
});

test('カメラ割込みの解除: 割込みの間に進んだ演目の映像（出力と違う大きさ）を、最新の絵で合わせ直してから出す', async (t) => {
  const s = await setup(t, { scaler: await fakeScaler() });
  const scene = (cut) => sceneOf({ camera: cameraOf({ pipEnabled: false, cut }) });
  s.mixer.setScene(scene(false));
  const program = await s.roomOf('lt-p1');
  const cam = await s.roomOf('lt-cam');
  const pt = program.publish('TR1');
  const ct = cam.publish('TC1');
  pt.push(s.frame(160, 90, 60)); // 割込み前のスライド（明るさ 60）
  await until(() => s.out.includes(60), '演目の映像が出る');
  ct.push(s.frame(320, 180, 200));
  await sleep(50);
  s.mixer.setScene(scene(true));
  await sleep(50);
  ct.push(s.frame(320, 180, 200));
  await until(() => s.out.includes(200), '割込みで演者映像が出る');
  await sleep(40);
  pt.push(s.frame(160, 90, 90)); // 割込みの間にスライドが進んだ（明るさ 90）
  await sleep(50);
  ct.push(s.frame(320, 180, 200));
  await sleep(60);
  s.out.length = 0;
  s.mixer.setScene(scene(false));
  await until(() => s.out.length >= 1, '解除の後の出力が出る');
  await sleep(150);
  assert.deepEqual([...new Set(s.out)], [90], `解除の後は、新しいスライドだけが出る（出た明るさ: ${s.out.join(',')}）`);
});

test('形の違う画面の状態（演者映像の source が無い）でも、プロセスを落とさない（記録して続ける）', async (t) => {
  const s = await setup(t);
  // 捕まえていない失敗（unhandledRejection）になれば、この試験は失敗する
  s.mixer.setScene({ trackId: 't1', program: null, camera: { pipEnabled: true, cutEnabled: true, cut: false, pip: { x: 5, y: 70, w: 25 } }, overlay: null });
  await sleep(30);
  assert.match(String(s.mixer.stats().lastError), /^演者映像: /);
  assert.equal(s.logs.filter((m) => m.includes('演者映像を合わせられません')).length, 1);
  // 正しい形に戻れば、そのまま動く
  s.mixer.setScene(sceneOf({ camera: cameraOf() }));
  await s.roomOf('lt-cam');
  await until(() => s.mixer.stats().lastError === null, 'エラーが消える');
});

test('外部 PIP: 画像を取れなければ間をあけて取り直す。大きさだけの変更では取り直さない（復号だけやり直す）', async (t) => {
  const s = await setup(t);
  const overlay = (over = {}) => ({ hasImage: true, version: 1, x: 70, y: 5, w: 25, h: 25, imageUrl: '/api/livekit/compose-overlay?trackId=t1&v=1', ...over });
  const scene = (o) => sceneOf({ program: programOf('p1', { overlayVisible: true }), overlay: o });
  s.ctl.failImage = 2;
  s.mixer.setScene(scene(overlay()));
  await sleep(5);
  assert.match(String(s.mixer.stats().lastError), /^外部 PIP: /);
  await until(() => s.mixer.stats().overlay !== null, '取り直して、外部 PIP が出る');
  assert.equal(s.ctl.images.length, 3, '2 回失敗して、3 回目で取れた');
  assert.equal(s.logs.filter((m) => m.includes('外部 PIP の画像を取れません')).length, 2);
  assert.equal(s.mixer.stats().lastError, null, '取れたら、エラーを消す');
  assert.deepEqual(s.ctl.decodes, ['80x46']);
  // 位置だけ: 何もしない。大きさ: 復号だけ。画像が替わった（URL の版が進む）: 取り直す
  s.mixer.setScene(scene(overlay({ x: 10 })));
  await sleep(20);
  assert.deepEqual([s.ctl.images.length, s.ctl.decodes.length], [3, 1]);
  s.mixer.setScene(scene(overlay({ w: 50, h: 50 })));
  await until(() => s.ctl.decodes.length === 2, '大きさが変わったら復号し直す');
  assert.equal(s.ctl.decodes[1], '160x90');
  assert.equal(s.ctl.images.length, 3, 'LT からは取り直さない');
  s.mixer.setScene(scene(overlay({ w: 50, h: 50, version: 2, imageUrl: '/api/livekit/compose-overlay?trackId=t1&v=2' })));
  await until(() => s.ctl.images.length === 4 && s.ctl.decodes.length === 3, '画像が替わったら取り直す');
  // 表示を消したら、取り直しも止まる
  s.ctl.failImage = 99;
  s.mixer.setScene(scene(overlay({ version: 3, imageUrl: '/api/livekit/compose-overlay?trackId=t1&v=3' })));
  await until(() => s.ctl.images.length >= 5, '取りに行く');
  s.mixer.setScene(sceneOf());
  await sleep(20);
  const n = s.ctl.images.length;
  await sleep(150);
  assert.equal(s.ctl.images.length, n);
  assert.equal(s.mixer.stats().lastError, null);
});

test('主の映像: つないでいる途中に同じ部屋へ 2 回目の入れ替えが来て、その接続が失敗しても、取り直す', async (t) => {
  const s = await setup(t);
  s.world.connectDelayMs = 60;
  s.world.failNext = 1;
  const scene = sceneOf();
  s.mixer.setScene(scene); // 1 回目: つなぎ始める（60 ms 後に失敗する）
  await sleep(15);
  s.mixer.setScene({ ...scene }, { refresh: true }); // 2 回目: 同じ部屋へ入れ替え中なので、任せて戻る
  await until(() => s.world.connected('lt-p1').length === 1, '失敗した後で取り直して、つながる');
  assert.equal(s.logs.filter((m) => m.includes('中継サーバにつなげません')).length, 1);
  assert.ok(s.world.rooms.length >= 2);
});

test('記録に出す数字: 取れるようになったら最後のエラーを消す。重ねる時間は、前に聞いてからの分を返す', async (t) => {
  const s = await setup(t);
  s.ctl.failToken = 1;
  s.mixer.setScene(sceneOf());
  await sleep(5);
  assert.equal(s.mixer.stats().lastError, '主の映像: NOT_FOUND');
  const room = await s.roomOf('lt-p1'); // 取り直して、つながる
  const track = room.publish('TR1');
  track.push(s.frame(320, 180, 50));
  await until(() => s.mixer.stats().lastError === null, '映像が取れたら、エラーを消す');
  await until(() => s.out.length >= 1, '出力が出る');
  const total = s.mixer.stats().output.frames;
  const a = s.mixer.intervalStats();
  assert.ok(a.frames >= 1 && a.frames <= total);
  assert.ok(a.composeMs.max >= a.composeMs.avg && a.composeMs.avg >= 0);
  const b = s.mixer.intervalStats();
  assert.ok(b.frames < a.frames || b.frames === 0, '呼ぶと数え直す');
  assert.ok(s.mixer.stats().output.frames >= total, '起動からの通算（stats）は、そのまま');
});
