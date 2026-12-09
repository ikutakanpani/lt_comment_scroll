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
const PIP_AT = 140 * 320 + 40; // 演者 PIP（cameraOf() の位置＝左 16・上 126・幅 80・高さ 46）の中の 1 点（明るさの面）
const BLACK = 16; // 黒の明るさ（frame.mjs の fillBlack）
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
    frames: [], // 作った入れ物（合わせた絵の置き場）
    createFrame: (w, h) => { const f = createFrame(w, h); sc.frames.push(f); return f; },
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
  const pip = []; // 同、演者 PIP の置き場所（cameraOf() の位置。重ねていなければ、主の絵の明るさ）の中の 1 点
  const bufs = []; // 符号化へ渡した絵の入れ物そのもの（写したか・そのまま渡したかを見分ける）
  const composed = []; // onCompose（出す直前の絵）に渡った絵の入れ物
  const encoder = {
    stopped: 0, stoppedAt: 0,
    start() {},
    capture(d) { out.push(d[0]); pip.push(d[PIP_AT]); bufs.push(d); },
    // 写さずに渡してよいか（encoder.mjs の direct()＝共有メモリで渡しているとき）。試験では ctl.direct で切り替える（既定はパイプ）
    direct: () => ctl.direct,
    stats: () => ({ outputs: [], mode: 'auto', dropped: 0, restarts: 0 }),
    async stop() { encoder.stopped += 1; encoder.stoppedAt = Date.now(); },
  };
  const ctl = { rooms: { program: 'lt-p1', camera: 'lt-cam' }, calls: [], failToken: 0, failImage: 0, images: [], decodes: [], direct: false };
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
    onCompose: (f) => composed.push(f.data),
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
  /** 切れた部屋（prev）の代わりに、取り直してつながった部屋 */
  const nextRoom = async (name, prev) => {
    await until(() => world.connected(name).some((r) => r !== prev), `部屋 ${name} を取り直す`);
    return world.connected(name).filter((r) => r !== prev).at(-1);
  };
  /** 同じ画面の状態をもう一度渡して、すぐ 1 枚出させる（絵が届かない間の出力は 0.5 秒おきなので、試験では待たない） */
  const again = async (scene) => { mixer.setScene(scene); await sleep(50); };
  return { world, frame, mixer, encoder, out, pip, bufs, composed, ctl, logs: mine, stop, roomOf, nextRoom, again, camCalls };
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

// ---------- 映像が途切れたとき（異常）は、最後の絵を残す（2026-12-07。doc/v2/09_portal_pwa.md §7.17） ----------
const count = (lines, text) => lines.filter((m) => m.includes(text)).length;

test('主の映像が途切れても（映像が外れた・中継サーバと切れた）、内容が変わっていない間は最後の絵を出し続け、演者 PIP も重ね続ける。戻ったら生の絵に戻す', async (t) => {
  const s = await setup(t, { opts: { swapGraceMs: 60 } });
  const scene = sceneOf({ camera: cameraOf() });
  s.mixer.setScene(scene);
  let program = await s.roomOf('lt-p1');
  const cam = await s.roomOf('lt-cam');
  let pt = program.publish('TR1');
  const ct = cam.publish('TC1');
  pt.push(s.frame(320, 180, 60));
  await until(() => s.out.includes(60), '演目の映像が出る');
  ct.push(s.frame(320, 180, 150));
  await until(() => s.pip.at(-1) === 150, '演者 PIP が重なる');
  assert.equal(s.mixer.stats().held, false);
  // 演者 PIP の 1 枚が届くたびに出力が進む（主の映像が止まっている間）
  const camFrames = async (n) => { for (let i = 0; i < n; i++) { ct.push(s.frame(320, 180, 150)); await sleep(45); } };

  // ① 映像が外れた（発表者の回線が切れた・ブラウザが落ちた）: 黒にしないで、最後の絵のまま
  program.unpublish(pt);
  s.out.length = 0;
  s.pip.length = 0;
  await camFrames(4);
  assert.ok(s.out.length >= 3, `出力は進み続ける（${s.out.length} 枚）`);
  assert.deepEqual([...new Set(s.out)], [60], `最後の絵のまま（出た明るさ: ${s.out.join(',')}）`);
  assert.deepEqual([...new Set(s.pip)], [150], '演者 PIP は重ね続ける');
  let st = s.mixer.stats();
  assert.deepEqual([st.held, st.heldKind, st.heldSize, st.heldCopies], [true, 'main', '320x180', 0], '出力と同じ大きさの絵は、写さない（指すだけ）');
  assert.equal(count(s.logs, '主の映像が途切れました。最後の絵を出し続けます'), 1, '記録は 1 度だけ');
  // 映像が入り直した: 生の絵に戻り、止めた絵を手放す
  pt = program.publish('TR1b');
  pt.push(s.frame(320, 180, 90));
  await until(() => s.out.at(-1) === 90, '入り直した映像が出る');
  st = s.mixer.stats();
  assert.deepEqual([st.held, st.heldKind, st.heldSize], [false, null, null]);
  assert.equal(count(s.logs, '主の映像が戻りました'), 1);

  // ② 中継サーバと切れた: 取り直しを続けながら（つなぎ直せても、まだ映像が無い間も）、最後の絵のまま
  const calls = s.ctl.calls.filter((c) => c === 'program').length;
  program.serverDisconnect();
  s.out.length = 0;
  s.pip.length = 0;
  const again = await s.nextRoom('lt-p1', program);
  assert.ok(s.ctl.calls.filter((c) => c === 'program').length > calls, '止めた絵を出している間も、取り直す');
  await sleep(150); // 次の映像を待つ上限（60 ms）を過ぎて、映像の無い入力に入れ替わった後
  await camFrames(3);
  assert.deepEqual([...new Set(s.out)], [90], `黒をはさまない（出た明るさ: ${s.out.join(',')}）`);
  assert.deepEqual([...new Set(s.pip)], [150]);
  assert.equal(s.mixer.stats().held, true);
  assert.equal(count(s.logs, '最後の絵を出し続けます'), 2);
  program = again;
  program.publish('TR1c').push(s.frame(320, 180, 120));
  await until(() => s.out.at(-1) === 120, '取り直した映像が出る');
  assert.equal(s.mixer.stats().held, false);
  assert.equal(s.out.includes(BLACK), false);
  assert.equal(s.mixer.stats().heldCopies, 0);
});

test('演目・入力ソースを替えたら残さない: 次の映像と入れ替わる時に、今までどおり黒（新しい部屋に映像が無いとき）。前の演目へ戻しても、前の絵は出さない', async (t) => {
  const s = await setup(t, { opts: { swapGraceMs: 200 } });
  const p1 = sceneOf();
  const p2 = sceneOf({ program: programOf('p2') });
  s.mixer.setScene(p1);
  const a = await s.roomOf('lt-p1');
  a.publish('TR1').push(s.frame(320, 180, 60));
  await until(() => s.out.includes(60), '演目 p1 の映像が出る');
  // 生の絵が出ている間に替えた: 次の映像を待つ間は前の映像、入れ替わったら黒（今までどおり）
  s.ctl.rooms.program = 'lt-p2';
  s.mixer.setScene(p2);
  await sleep(50);
  assert.equal(s.out.at(-1), 60, '入れ替わるまでは、前の映像');
  await until(() => s.out.at(-1) === BLACK, '入れ替わったら黒', 2000);
  assert.equal(s.mixer.stats().held, false);
  assert.equal(count(s.logs, '最後の絵を出し続けます'), 0);
  // 前の演目へ戻した（映像は無い）: 前に出していた絵は、もう出さない
  s.ctl.rooms.program = 'lt-p1';
  s.mixer.setScene(p1);
  const a2 = await s.nextRoom('lt-p1', a);
  await sleep(300);
  s.out.length = 0;
  await s.again(p1);
  assert.deepEqual([...new Set(s.out)], [BLACK]);
  assert.equal(s.mixer.stats().held, false);
  // 止めた絵を出している間に替えた: 生の絵と同じ扱い（入れ替わるまでは止めた絵・入れ替わったら黒）
  const ta = a2.publish('TR2');
  ta.push(s.frame(320, 180, 70));
  await until(() => s.out.at(-1) === 70, '演目 p1 の映像が出る');
  a2.unpublish(ta);
  await s.again(p1);
  assert.deepEqual([s.out.at(-1), s.mixer.stats().held], [70, true]);
  s.ctl.rooms.program = 'lt-p2';
  s.mixer.setScene(p2);
  await sleep(50);
  assert.deepEqual([s.out.at(-1), s.mixer.stats().held], [70, true], '入れ替わるまでは、止めた絵');
  await until(() => s.out.at(-1) === BLACK && !s.mixer.stats().held, '入れ替わったら黒', 2000);
  assert.equal(count(s.logs, '止めた絵を消しました'), 1);
  // 待機に戻した（演目なし）: 残さない
  s.mixer.setScene(sceneOf({ program: null }));
  await sleep(50);
  assert.deepEqual([s.out.at(-1), s.mixer.stats().held], [BLACK, false]);
});

test('発表者が自分で止めた（program.stopped）ときは残さない: 止めた絵を出している間に届いたら黒にする。途切れる前に届いていたら、はじめから残さない', async (t) => {
  const s = await setup(t);
  const scene = sceneOf();
  const stoppedScene = sceneOf({ program: programOf('p1', { stopped: true }) });
  s.mixer.setScene(scene);
  const room = await s.roomOf('lt-p1');
  let track = room.publish('TR1');
  track.push(s.frame(320, 180, 60));
  await until(() => s.out.includes(60), '映像が出る');
  // 異常で途切れた後で、「止めた」が届いた
  room.unpublish(track);
  await s.again(scene);
  assert.deepEqual([s.out.at(-1), s.mixer.stats().held], [60, true]);
  await s.again(stoppedScene);
  assert.deepEqual([s.out.at(-1), s.mixer.stats().held], [BLACK, false]);
  assert.equal(count(s.logs, '止めた絵を消しました'), 1);
  // 印が消えても（次の配信が始まる前）、前の絵は戻さない
  await s.again(scene);
  assert.deepEqual([s.out.at(-1), s.mixer.stats().held], [BLACK, false]);
  // 配信が始まり直した → 「止めた」が先に届いて（映像はまだ届いている）、そのあと映像が外れた: 残さない
  track = room.publish('TR2');
  track.push(s.frame(320, 180, 80));
  await until(() => s.out.at(-1) === 80, '映像が出る');
  s.mixer.setScene(stoppedScene);
  await sleep(40);
  track.push(s.frame(320, 180, 85));
  await until(() => s.out.at(-1) === 85, '外れるまでは、届いた映像を出す');
  room.unpublish(track);
  await s.again(stoppedScene);
  assert.deepEqual([s.out.at(-1), s.mixer.stats().held], [BLACK, false]);
  assert.equal(count(s.logs, '最後の絵を出し続けます'), 1, '2 度目は、止めた絵にしていない');
});

test('カメラ割込み: 出していた演者映像が途切れたら、最後の絵を出し続ける（演目の映像・黒に落とさない）。解除したとき演目の映像が途切れていれば、最後に受けた演目の絵', async (t) => {
  const s = await setup(t, { opts: { swapGraceMs: 60 } });
  const scene = (cut, over = {}) => sceneOf({ camera: cameraOf({ pipEnabled: false, cut }), ...over });
  s.mixer.setScene(scene(true));
  const program = await s.roomOf('lt-p1');
  let cam = await s.roomOf('lt-cam');
  const pt = program.publish('TR1');
  pt.push(s.frame(320, 180, 60));
  cam.publish('TC1').push(s.frame(320, 180, 200));
  await until(() => s.out.at(-1) === 200, '割込みで演者映像が出る');
  // 演者映像の部屋が切れた: 最後の絵のまま（演目の映像が届いていても、そちらへは落とさない）。取り直しは続く
  let calls = s.camCalls();
  cam.serverDisconnect();
  s.out.length = 0;
  pt.push(s.frame(320, 180, 65));
  await s.again(scene(true));
  await s.again(scene(true));
  assert.deepEqual([...new Set(s.out)], [200], `割込みの絵のまま（出た明るさ: ${s.out.join(',')}）`);
  let st = s.mixer.stats();
  assert.deepEqual([st.held, st.heldKind, st.cut], [true, 'cut', true]);
  assert.equal(count(s.logs, 'カメラ割込み: 演者映像が途切れました。最後の絵を出し続けます'), 1);
  cam = await s.nextRoom('lt-cam', cam);
  assert.ok(s.camCalls() > calls, '止めた絵を出している間も、取り直す');
  // 演者映像が戻った
  cam.publish('TC2').push(s.frame(320, 180, 210));
  await until(() => s.out.at(-1) === 210, '戻った演者映像が出る');
  assert.equal(s.mixer.stats().held, false);
  assert.equal(count(s.logs, 'カメラ割込み: 演者映像が戻りました'), 1);
  assert.equal(count(s.logs, 'カメラ割込み: 演目の映像へ戻しました'), 0, '途切れている間も、割込みのまま');
  // 割込みの間に演目の映像が進んで（70）、そのあと外れた。演者映像も切れた → 解除: 最後に受けた演目の絵（黒にしない）
  pt.push(s.frame(320, 180, 70));
  await sleep(40);
  program.unpublish(pt);
  cam.serverDisconnect();
  await s.again(scene(true));
  assert.deepEqual([s.out.at(-1), s.mixer.stats().heldKind], [210, 'cut']);
  await s.again(scene(false));
  assert.deepEqual([s.out.at(-1), s.mixer.stats().heldKind], [70, 'main']);
  // 解除したら、割込みの絵は残さない: 入れ直しても（演者映像はまだ無い）、演目の絵のまま
  await s.again(scene(true));
  assert.deepEqual([s.out.at(-1), s.mixer.stats().heldKind], [70, 'main']);
  // 割込みの止めた絵は、演目を替えても（割込みは入ったまま）そのまま: 生の演者映像と同じ扱い
  cam = await s.nextRoom('lt-cam', cam);
  const ct = cam.publish('TC3');
  ct.push(s.frame(320, 180, 220));
  await until(() => s.out.at(-1) === 220, '演者映像が出る');
  cam.unpublish(ct);
  s.ctl.rooms.program = 'lt-p2';
  const p2 = scene(true, { program: programOf('p2') });
  s.mixer.setScene(p2);
  await sleep(250); // 演目の入力が入れ替わった後
  await s.again(p2);
  st = s.mixer.stats();
  assert.deepEqual([s.out.at(-1), st.held, st.heldKind], [220, true, 'cut']);
  // 解除: 新しい演目に映像が無いので黒（前の演目の絵は残さない）
  await s.again(scene(false, { program: programOf('p2') }));
  assert.deepEqual([s.out.at(-1), s.mixer.stats().held], [BLACK, false]);
});

test('カメラ割込み: カメラ入力で「停止」を押した（camera.stopped）ときは残さない。演者映像が外れたら演目の映像へ戻す（印が先でも、外れるのが先でも）', async (t) => {
  const s = await setup(t, { opts: { swapGraceMs: 60 } });
  const scene = (stopped) => sceneOf({ camera: { ...cameraOf({ pipEnabled: false, cut: true }), stopped } });
  s.mixer.setScene(scene(false));
  const program = await s.roomOf('lt-p1');
  let cam = await s.roomOf('lt-cam');
  const pt = program.publish('TR1');
  pt.push(s.frame(320, 180, 60));
  let ct = cam.publish('TC1');
  ct.push(s.frame(320, 180, 200));
  await until(() => s.out.at(-1) === 200, '割込みで演者映像が出る');
  // 印が先（ウィンドウが切る前に知らせる）: 演者映像が流れている間は、そのまま割込みの絵
  await s.again(scene(true));
  assert.equal(s.out.at(-1), 200, '映像が流れている間は割込みのまま');
  // 演者映像が外れた: 最後の絵を残さず、演目の映像へ
  cam.unpublish(ct);
  pt.push(s.frame(320, 180, 61));
  await until(() => s.out.at(-1) === 61, '演目の映像に戻る');
  let st = s.mixer.stats();
  assert.deepEqual([st.held, st.cut], [false, true], '割込みは入ったまま（演者映像が届くまで演目の映像）');
  assert.equal(count(s.logs, 'カメラ割込み: 演者映像が途切れました。最後の絵を出し続けます'), 0);
  assert.equal(count(s.logs, 'カメラ割込み: 演目の映像へ戻しました'), 1);
  // また送り始めた（印は消える）: 演者映像へ
  s.mixer.setScene(scene(false));
  ct = cam.publish('TC2');
  ct.push(s.frame(320, 180, 210));
  await until(() => s.out.at(-1) === 210, '演者映像が戻る');
  // 外れるのが先（異常の扱いで最後の絵を残している）→ 後から印が届いた: 止めた絵を捨てて演目の映像へ
  cam.unpublish(ct);
  pt.push(s.frame(320, 180, 62));
  await s.again(scene(false));
  st = s.mixer.stats();
  assert.deepEqual([s.out.at(-1), st.held, st.heldKind], [210, true, 'cut']);
  await s.again(scene(true));
  pt.push(s.frame(320, 180, 63));
  await until(() => s.out.at(-1) === 63, '印が届いたら演目の映像へ');
  assert.equal(s.mixer.stats().held, false);
});

test('出力と違う大きさの映像: ふだんは 1 枚ごとに余分に写さない。止めた絵は、途切れたときに 1 度だけ作る。止めたら手放す', async (t) => {
  const s = await setup(t, { scaler: await fakeScaler() });
  const scene = sceneOf();
  s.mixer.setScene(scene);
  const room = await s.roomOf('lt-p1');
  const track = room.publish('TR1');
  for (let i = 0; i < 6; i++) { track.push(s.frame(160, 90, 60)); await sleep(40); }
  await until(() => s.out.filter((v) => v === 60).length >= 3, '映像が出続ける');
  assert.equal(s.mixer.stats().heldCopies, 0, '映像が届いている間は、止めた絵のための複写をしない');
  room.unpublish(track);
  s.out.length = 0;
  for (let i = 0; i < 4; i++) await s.again(scene);
  assert.ok(s.out.length >= 3);
  assert.deepEqual([...new Set(s.out)], [60]);
  let st = s.mixer.stats();
  assert.deepEqual([st.held, st.heldSize, st.heldCopies], [true, '160x90', 1], '作るのは 1 度だけ（出すたびに作り直さない）');
  await s.stop();
  st = s.mixer.stats();
  assert.deepEqual([st.held, st.heldKind, st.heldSize], [false, null, null]);
});

// ---------- 符号化へ渡す前の複写を減らす（2026-12-07。doc/v2/16_server_compose.md §13.7） ----------
test('何も重ねない 1 枚は、写さずに主の絵の入れ物をそのまま符号化へ渡す（共有メモリで渡すときだけ）。演者 PIP・外部 PIP を重ねる 1 枚と、パイプのときは写す。主の絵には書き込まない', async (t) => {
  const s = await setup(t);
  const plain = sceneOf();
  s.mixer.setScene(plain);
  const room = await s.roomOf('lt-p1');
  const track = room.publish('TR1');
  // パイプで渡すとき（encoder.direct() が false）: 前のとおり写す
  const f1 = s.frame(320, 180, 60);
  track.push(f1);
  await until(() => s.out.at(-1) === 60, '映像が出る');
  assert.notEqual(s.bufs.at(-1), f1.data);
  assert.equal(s.mixer.stats().directFrames, 0);
  // 共有メモリで渡すとき: 受けた絵の入れ物そのもの。出す直前の絵（onCompose）にも、同じものが渡る
  s.ctl.direct = true;
  const f2 = s.frame(320, 180, 70);
  track.push(f2);
  await until(() => s.out.at(-1) === 70, '次の絵が出る');
  assert.equal(s.bufs.at(-1), f2.data);
  assert.equal(s.composed.at(-1), f2.data);
  assert.ok(s.mixer.stats().directFrames >= 1);
  // 演者 PIP を重ねる 1 枚: 写してから重ねる（受けた絵には書き込まない）
  const overlay = { hasImage: true, version: 1, x: 70, y: 5, w: 25, h: 25, imageUrl: '/api/livekit/compose-overlay?trackId=t1&v=1' };
  s.mixer.setScene(sceneOf({ camera: cameraOf() }));
  const cam = await s.roomOf('lt-cam');
  const ct = cam.publish('TC1');
  ct.push(s.frame(320, 180, 150));
  await until(() => s.pip.at(-1) === 150, '演者 PIP が重なる');
  assert.notEqual(s.bufs.at(-1), f2.data);
  assert.equal(s.composed.at(-1), s.bufs.at(-1));
  assert.equal(f2.data[PIP_AT], 70, '受けた絵は、そのまま');
  // 演者 PIP の表示を消した: また、そのまま渡す
  const pipOff = sceneOf({ camera: cameraOf(), program: programOf('p1', { cameraPipVisible: false }) });
  await s.again(pipOff);
  assert.equal(s.bufs.at(-1), f2.data);
  // 外部 PIP を重ねる 1 枚: 写す
  const withOverlay = sceneOf({ camera: cameraOf(), program: programOf('p1', { cameraPipVisible: false, overlayVisible: true }), overlay });
  s.mixer.setScene(withOverlay);
  await until(() => s.mixer.stats().overlay !== null, '外部 PIP の画像が用意できる');
  await s.again(withOverlay);
  assert.notEqual(s.bufs.at(-1), f2.data);
  assert.equal(s.out.at(-1), 70);
  // カメラ割込み（出力と同じ大きさの演者映像）: 演者映像の入れ物そのもの
  s.mixer.setScene(sceneOf({ camera: cameraOf({ cut: true }) }));
  await sleep(40);
  const fc = s.frame(320, 180, 200);
  ct.push(fc);
  await until(() => s.out.at(-1) === 200, '割込みで演者映像が出る');
  assert.equal(s.bufs.at(-1), fc.data);
  // 止めた絵（09 §7.17。出力と同じ大きさ）: 覚えている絵の入れ物そのもの。黒は、今までどおり塗って渡す
  await s.again(plain);
  assert.equal(s.bufs.at(-1), f2.data);
  room.unpublish(track);
  await s.again(plain);
  assert.equal(s.mixer.stats().held, true);
  assert.equal(s.bufs.at(-1), f2.data);
  await s.again(sceneOf({ program: programOf('p1', { stopped: true }) }));
  assert.equal(s.out.at(-1), BLACK);
  assert.notEqual(s.bufs.at(-1), f2.data);
  // 渡し方が途中でパイプに替わったら（共有メモリの失敗）、次の 1 枚から写す
  const t2 = room.publish('TR2');
  const f3 = s.frame(320, 180, 90);
  t2.push(f3);
  await until(() => s.out.at(-1) === 90, '映像が戻る');
  assert.equal(s.bufs.at(-1), f3.data);
  s.ctl.direct = false;
  const n = s.mixer.stats().directFrames;
  await s.again(plain);
  assert.notEqual(s.bufs.at(-1), f3.data);
  assert.equal(s.out.at(-1), 90);
  assert.equal(s.mixer.stats().directFrames, n);
  assert.deepEqual([f1.data[0], f2.data[0], f3.data[0], fc.data[0]], [60, 70, 90, 200], '受けた絵は、どれも書き換えられていない');
});

test('出力と違う大きさの映像（合わせた絵）も、何も重ねなければ、合わせた絵の入れ物をそのまま渡す。止めた絵も同じ', async (t) => {
  const sc = await fakeScaler();
  const s = await setup(t, { scaler: sc });
  s.ctl.direct = true;
  const scene = sceneOf();
  s.mixer.setScene(scene);
  const room = await s.roomOf('lt-p1');
  const track = room.publish('TR1');
  const fitted = (b) => sc.frames.some((f) => f.data === b);
  track.push(s.frame(160, 90, 60));
  await until(() => s.out.at(-1) === 60, '映像が出る');
  const b1 = s.bufs.at(-1);
  assert.equal(fitted(b1), true, '合わせた絵（表）の入れ物そのもの');
  // 次の 1 枚は、裏で合わせてから入れ替える（渡した入れ物へは、書き込まない）
  await sleep(40);
  track.push(s.frame(160, 90, 80));
  await until(() => s.out.at(-1) === 80, '次の絵が出る');
  const b2 = s.bufs.at(-1);
  assert.equal(fitted(b2), true);
  assert.notEqual(b2, b1);
  assert.equal(b1[0], 60, '前に渡した絵は、次の絵を合わせている間も書き換わらない');
  assert.equal(sc.frames.length, 2, '入れ物は表と裏の 2 つだけ');
  // 止めた絵（途切れたときに 1 度だけ作る）も、そのまま渡す
  room.unpublish(track);
  await s.again(scene);
  await s.again(scene);
  const b3 = s.bufs.at(-1);
  assert.equal(s.mixer.stats().held, true);
  assert.deepEqual([fitted(b3), b3[0], s.bufs.at(-2) === b3], [false, 80, true]);
  // パイプに替わったら写す
  s.ctl.direct = false;
  await s.again(scene);
  assert.notEqual(s.bufs.at(-1), b3);
  assert.equal(s.out.at(-1), 80);
});
