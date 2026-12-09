'use strict';

// 画面: 演者映像（演者 PIP・カメラ割込み）を操作する側 — 会場コントロール・Stream Deck・一括プレビュー・カメラ入力のウィンドウ・
// 配置と切り抜きの編集・大会の管理。実物の画面の JS を jsdom で動かす（LiveKit・カメラ・Stream Deck の入出力は偽物）。
// 仕様: doc/v2/14_presenter_camera.md §4・§5.1・§8・§9

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask } = require('../helpers/socket');
const { openPage, until, click } = require('../helpers/ui');
const { verify, postWebhook, published, unpublished } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sockets = [];
let env;
let tA;
let ev;
let p2;
let kvm;
let kvmCam;
let admin;
let member;
let op;
let createController;

const one = async (text, params) => (await env.su.query(text, params)).rows[0];
const track = () => one('SELECT * FROM tracks WHERE id = $1', [ev.trackId]);
const program = (id) => one('SELECT * FROM programs WHERE id = $1', [id]);
const E = '/api/t/demo/e/lt1';
const patchTrack = (body) => admin.client.patch(`${E}/tracks/${ev.trackId}`, body);
const camRoom = () => `lt-cam-${ev.trackId}`;
const hidden = (page, sel) => page.$(sel).classList.contains('hidden');
const rows = (page) => page.$$('#c-rooms tr');
const rowOf = (page, title) => rows(page).find((tr) => tr.querySelector('td:nth-child(2) div').textContent.replace('▶ ', '') === title);
const buttonIn = (node, text) => [...node.querySelectorAll('button')].find((b) => b.textContent === text);
const change = (page, node, value) => {
  node.value = value;
  node.dispatchEvent(new page.window.Event('change', { bubbles: true }));
};
const input = (page, node, value) => {
  node.value = value;
  node.dispatchEvent(new page.window.Event('input', { bubbles: true }));
};
/** 演者映像の設定を初めの状態に戻す */
const reset = async ({ pip = true, cut = true } = {}) => {
  await patchTrack({ cameraPip: true, cameraCut: true });
  await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: false });
  await ask(op, 'track:camera-source', { trackId: ev.trackId, kind: 'browser' });
  await ask(op, 'track:deck-row2', { trackId: ev.trackId, role: 'source' });
  await ask(op, 'track:camera-pip-geometry', { trackId: ev.trackId, x: 5, y: 70, w: 25 });
  await ask(op, 'track:camera-crop', { trackId: ev.trackId, x: 0, y: 0, w: 100, h: 100 });
  for (const id of [ev.programId, p2]) await ask(op, 'program:set-camera-pip', { programId: id, visible: false });
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: null });
  if (!pip || !cut) await patchTrack({ cameraPip: pip, cameraCut: cut });
};

test.before(async () => {
  ({ createController } = await import(pathToFileURL(path.join(__dirname, '..', '..', 'public', 'js', 'deck-controller.js')).href));
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  await env.su.query("UPDATE programs SET title = '一番目', sort_order = 1 WHERE id = $1", [ev.programId]);
  p2 = (await one(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, '二番目', $4, 2) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  )).id;
  const dev = async (code, name) => {
    const id = (await one(
      "INSERT INTO devices (tenant_id, code, kind, io_class, name, media_server_id) VALUES ($1, $2, 'nanokvm', 'input', $3, $4) RETURNING id",
      [tA, code, name, env.mediaServerId],
    )).id;
    await env.su.query('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1, $2, $3)', [id, ev.eventId, tA]);
    return id;
  };
  kvmCam = await dev('kvm-cam', 'A カメラ'); // 名前の順で先に並ぶ（Stream Deck の「最初の NanoKVM」の確かめ）
  kvm = await dev('kvm-src', 'KVM 一号');
  await env.su.query('UPDATE media_servers SET preview_key_hash = $2 WHERE id = $1',
    [env.mediaServerId, crypto.createHash('sha256').update('preview-key-of-vm1-0123456789').digest()]);
  await env.media.reload();
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  op = await socketOf(env, admin.client, sockets);
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

test('会場コントロール: 使わないトラックでは何も出ない。使うトラックでは、表の下の「演者映像」・演目の「演者PIP」・「演者 PIP オーバーレイ」・カメラ割込み', async () => {
  const opened = [];
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main/control', {
    html: 'control.html',
    script: 'control.js',
    setup: (w) => { w.open = (url, name, features) => { opened.push({ url, name, features }); return null; }; },
  });
  try {
    await until(() => rows(page).length === 2, { msg: '演目の一覧' });
    // 使わない（既定）: 今までどおり
    await sleep(200);
    assert.ok(hidden(page, '#c-camera') && hidden(page, '#c-campip') && hidden(page, '#c-cut-now'), '演者映像の行・枠は出ない');
    assert.equal(buttonIn(rowOf(page, '一番目'), '演者PIP 非表示'), undefined);
    assert.equal(rowOf(page, '一番目').querySelectorAll('select option').length, 3, '入力ソースは 画面共有 と NanoKVM 2 台');
    // トラックで「使う」にすると、その場で出る（演目の表の外・下）
    await reset();
    await until(() => !hidden(page, '#c-camera') && !hidden(page, '#c-campip'), { msg: '演者映像の行と演者 PIP の枠' });
    assert.equal(page.$('#c-camera').closest('table'), null, '表の外');
    assert.ok(page.$('.ctl-table').compareDocumentPosition(page.$('#c-camera')) & page.window.Node.DOCUMENT_POSITION_FOLLOWING, '表の下');
    assert.equal(page.text('#cm-live'), '未配信');
    assert.deepEqual([...page.$('#cm-source').options].map((o) => o.textContent), ['ブラウザのカメラ', 'NanoKVM: A カメラ', 'NanoKVM: KVM 一号']);
    // 演目の行に「演者PIP」。押すと、その演目の表示が切り替わる
    await until(() => buttonIn(rowOf(page, '一番目'), '演者PIP 非表示'), { msg: '演目の行の演者PIP' });
    click(page, buttonIn(rowOf(page, '一番目'), '演者PIP 非表示'));
    await until(async () => (await program(ev.programId)).camera_pip_visible === true, { msg: '演者 PIP の表示' });
    await until(() => buttonIn(rowOf(page, '一番目'), '演者PIP 表示中'), { msg: 'ボタンの表示' });
    assert.ok(buttonIn(rowOf(page, '二番目'), '演者PIP 非表示'), 'ほかの演目はそのまま');
    // カメラ入力のウィンドウ・プレビュー・配置の編集（小さいウィンドウ・トラックごとの名前）
    click(page, page.$('#cm-open'));
    click(page, page.$('#cm-preview'));
    click(page, page.$('#cp-popout'));
    assert.deepEqual(opened[0], { url: '', name: 'ltcs_cam_t_demo_lt1_tr_main_camera', features: 'width=420,height=520' });
    assert.equal(page.navigations.at(-1), '/t/demo/lt1/tr/main/camera', 'ポップアップが止められたら今の画面で開く');
    assert.match(opened[1].url, /\/t\/demo\/lt1\/tr\/main\/preview\?camera=1&label=/);
    assert.match(opened[2].url, /\/t\/demo\/lt1\/tr\/main\/camera-edit$/);
    // 配信の状態
    assert.equal(await postWebhook(env, published(camRoom(), camRoom(), 'TR_c')), 200);
    await until(() => page.text('#cm-live') === '● LIVE', { msg: '演者映像の配信中' });
    assert.equal(await postWebhook(env, unpublished(camRoom(), camRoom(), 'TR_c')), 200);
    await until(() => page.text('#cm-live') === '未配信', { msg: '演者映像の停止' });
    assert.equal(await postWebhook(env, published(camRoom(), camRoom(), 'TR_c2')), 200);
    await until(() => page.text('#cm-live') === '● LIVE', { msg: 'もう一度配信中' });
    // カメラ割込み（押すと色が変わり、「いま表示中」にも出る）
    assert.equal(page.text('#cm-cut'), 'カメラ割込み');
    click(page, page.$('#cm-cut'));
    await until(async () => (await track()).camera_cut === true, { msg: '割込み' });
    await until(() => page.text('#cm-cut') === 'カメラ割込み中' && page.$('#cm-cut').classList.contains('cut-on') && !hidden(page, '#c-cut-now'), { msg: '割込み中の表示' });
    click(page, page.$('#cm-cut'));
    await until(async () => (await track()).camera_cut === false, { msg: '解除' });
    await until(() => hidden(page, '#c-cut-now'), { msg: '解除の表示' });
    // 入力を NanoKVM へ: 「カメラ入力を開く」は消え、演目の入力ソースの選択肢・配信デバイスの一覧からその NanoKVM が外れる
    change(page, page.$('#cm-source'), `dev:${kvmCam}`);
    await until(async () => (await track()).camera_device_id === kvmCam, { msg: '入力の切替' });
    await until(() => hidden(page, '#cm-open') && rowOf(page, '一番目').querySelectorAll('select option').length === 2, { msg: '用途を分ける' });
    assert.deepEqual([...rowOf(page, '一番目').querySelectorAll('select option')].map((o) => o.textContent.replace(/ [○●].*$/, '')), ['画面共有', 'KVM 一号']);
    assert.deepEqual(page.$$('#c-devices .ctl-dev-name strong').map((n) => n.textContent), ['KVM 一号']);
    // 演目の入力ソースに使われている NanoKVM は選べない（断られて、選択は元に戻る）
    await ask(op, 'program:set-source', { programId: p2, kind: 'device', deviceId: kvm });
    change(page, page.$('#cm-source'), `dev:${kvm}`);
    await until(() => /演目の入力ソースに使われています/.test(page.text('#c-msg')), { msg: '断られた理由' });
    await until(() => page.$('#cm-source').value === `dev:${kvmCam}`, { msg: '選択は元のまま' });
    await ask(op, 'program:set-source', { programId: p2, kind: 'screen' });
    // Stream Deck の 3 段目の役割。「既定に戻す」は会場コントロールには置かない（配置の編集の画面にある。2026-12-06 利用者の指示）
    assert.deepEqual(page.$$('#c-campip button').map((b) => b.textContent), ['実映像で配置・切り抜きを編集']);
    change(page, page.$('#cp-row2'), 'camera_pip');
    await until(async () => (await track()).deck_row2 === 'camera_pip', { msg: '3 段目の役割' });
    // 割込みだけ使うトラック: 演者映像の行は出るが、演者 PIP の枠・演目のボタンは出ない
    await patchTrack({ cameraPip: false });
    await until(() => hidden(page, '#c-campip') && !hidden(page, '#c-camera') && !buttonIn(rowOf(page, '一番目'), '演者PIP 表示中'), { msg: '割込みだけ' });
    assert.ok(!hidden(page, '#cm-cut'));
    // 演者 PIP だけ使うトラック: 割込みのボタンは出ない
    await patchTrack({ cameraPip: true, cameraCut: false });
    await until(() => hidden(page, '#cm-cut') && !hidden(page, '#c-campip'), { msg: '演者 PIP だけ' });
    // どちらも使わない: 全部消える
    await patchTrack({ cameraPip: false });
    await until(() => hidden(page, '#c-camera') && hidden(page, '#c-campip'), { msg: '使わないに戻す' });
    await until(() => rowOf(page, '一番目').querySelectorAll('select option').length === 3, { msg: 'NanoKVM が入力ソースに戻る' });
  } finally {
    page.close();
    await postWebhook(env, unpublished(camRoom(), camRoom(), 'TR_c2')); // 後の試験のために、演者映像を未配信に戻す
  }
});

/** 偽のデッキ（描いたキー・細長液晶を覚える） */
function fakeSurface() {
  return {
    keys: [], strip: null, brightness: null, input: null,
    paintKey(i, spec) { this.keys[i] = spec; },
    fillStrip(s) { this.strip = s; },
    setBrightness(v) { this.brightness = v; },
    onInput(fn) { this.input = fn; },
  };
}
const apiOf = (client) => ({
  async get(p) {
    const r = await client.get(p);
    if (r.status >= 400) throw Object.assign(new Error('api'), { status: r.status });
    return r.body;
  },
});

test('Stream Deck: 使わないトラックは今までどおり。使うトラックは、3 段目の役割・カメラ割込みのキー・D3 で動かす PIP の選択（背景の色）', async () => {
  await patchTrack({ cameraPip: false, cameraCut: false });
  const socket = await socketOf(env, admin.client, sockets);
  const surface = fakeSurface();
  const c = createController({ surface, socket, api: apiOf(admin.client), ctx: { apiBase: E }, eventId: ev.eventId, trackId: ev.trackId });
  await c.start();
  try {
    // 使わない: キー 32 は空き、D3 は未使用、ダイヤルの文字も背景も今までどおり
    assert.deepEqual(surface.keys[32], { label: '', bg: '#0c1016' });
    assert.deepEqual(surface.strip.dials, ['PIP X', 'PIP Y', 'PIP 大きさ', '—', 'ページ', '明るさ']);
    assert.equal(surface.strip.dialBg, null);
    surface.input({ type: 'rotate', index: 3, value: 1 });
    surface.input({ type: 'encoderDown', index: 3 });
    assert.deepEqual(surface.strip.dials[3], '—');
    assert.equal(surface.keys[18].label, '画面共有');

    // 使う: カメラ割込みのキー（参加QR＝33 の左）と、D3 の選択が出る
    await reset();
    await until(() => surface.keys[32].label === 'カメラ割込み' && surface.strip.dialBg, { msg: 'カメラ割込みのキー' });
    assert.deepEqual([surface.keys[32].sub, surface.keys[32].bg, surface.keys[33].label], ['OFF', '#1b222b', '参加QR']);
    assert.deepEqual(surface.strip.dials.slice(0, 4), ['外部 X', '外部 Y', '外部 大きさ', 'PIP: 外部']);
    assert.deepEqual(surface.strip.dialBg, ['#14432a', '#14432a', '#14432a', '#14432a', null, null], '外部 PIP は緑');

    // カメラ割込み: 押すと ON（赤紫）。細長液晶の左上にも出る。もう一度押すと解除
    surface.input({ type: 'keyDown', index: 32 });
    await until(async () => (await track()).camera_cut === true, { msg: '割込み' });
    await until(() => surface.keys[32].sub === 'ON' && surface.keys[32].bg === '#8a1f5c' && surface.strip.cut === true, { msg: '割込み中のキー' });
    assert.equal(surface.strip.state, '◆ カメラ割込み');
    surface.input({ type: 'keyDown', index: 32 });
    await until(async () => (await track()).camera_cut === false, { msg: '解除' });
    await until(() => surface.keys[32].sub === 'OFF' && surface.strip.cut === false, { msg: '解除のキー' });

    // D3: 動かす PIP を演者 PIP へ（文字と背景が琥珀色に替わる）。D0〜D2 は演者 PIP の X・Y・大きさ（幅）
    surface.input({ type: 'rotate', index: 3, value: 1 });
    assert.deepEqual(surface.strip.dials.slice(0, 4), ['演者 X', '演者 Y', '演者 大きさ', 'PIP: 演者']);
    assert.deepEqual(surface.strip.dialBg, ['#5a3a08', '#5a3a08', '#5a3a08', '#5a3a08', null, null], '演者 PIP は琥珀色');
    surface.input({ type: 'rotate', index: 0, value: 3 });
    surface.input({ type: 'rotate', index: 2, value: -5 });
    await until(async () => { const t = await track(); return t.camera_pip_x === 8 && t.camera_pip_w === 20; }, { msg: '演者 PIP の X と幅' });
    assert.equal((await track()).overlay_x, 70, '外部 PIP は動かない');
    surface.input({ type: 'encoderDown', index: 1 });
    await until(async () => { const t = await track(); return t.camera_pip_x === 5 && t.camera_pip_w === 25; }, { msg: '演者 PIP を既定へ' });
    // 押しても切り替わる（外部 PIP へ戻す）。外部 PIP の操作は今までどおり
    surface.input({ type: 'encoderDown', index: 3 });
    assert.equal(surface.strip.dials[3], 'PIP: 外部');
    surface.input({ type: 'rotate', index: 0, value: 2 });
    await until(async () => (await track()).overlay_x === 72, { msg: '外部 PIP の X' });
    assert.equal((await track()).camera_pip_x, 5);

    // 3 段目: 入力ソースの役割では、演者映像に選んだ NanoKVM を飛ばして切り替える（A カメラが名前の順で先）
    await ask(op, 'track:camera-source', { trackId: ev.trackId, kind: 'device', deviceId: kvmCam });
    await until(() => c.state.devices.some((d) => d.cameraTrackId === ev.trackId), { msg: 'デバイスの取り直し' });
    surface.input({ type: 'keyDown', index: 18 });
    await until(async () => (await program(ev.programId)).source_device_id === kvm, { msg: '入力ソースは演目用の NanoKVM' });
    surface.input({ type: 'keyDown', index: 18 });
    await until(async () => (await program(ev.programId)).source_kind === 'screen', { msg: '画面共有へ戻す' });

    // 3 段目を演者 PIP の役割に（会場コントロールで選ぶ。トラックに保存）: 列の演目の演者 PIP の ON/OFF（ON は琥珀色）
    await ask(op, 'track:deck-row2', { trackId: ev.trackId, role: 'camera_pip' });
    await until(() => surface.keys[18].label === '演者PIP' && surface.keys[19].label === '演者PIP', { msg: '3 段目の役割' });
    assert.deepEqual([surface.keys[18].sub, surface.keys[18].bg, surface.keys[20].label], ['OFF', '#1b222b', '']);
    surface.input({ type: 'keyDown', index: 19 });
    await until(async () => (await program(p2)).camera_pip_visible === true, { msg: '二番目の演者 PIP' });
    await until(() => surface.keys[19].sub === 'ON' && surface.keys[19].bg === '#8a5a12', { msg: 'ON のキー' });
    assert.equal((await program(p2)).source_kind, 'screen', '入力ソースは変わらない');
    assert.equal(surface.keys[9].label, 'PIP', '2 段目（外部 PIP）はそのまま');

    // 演者 PIP を「使わない」にすると、3 段目は入力ソースに戻り、ダイヤルも今までどおり
    surface.input({ type: 'rotate', index: 3, value: 1 }); // 演者 PIP を選んだまま
    await patchTrack({ cameraPip: false });
    await until(() => surface.keys[18].label === '画面共有' && surface.strip.dialBg === null, { msg: '使わないに戻す' });
    assert.deepEqual(surface.strip.dials.slice(0, 4), ['PIP X', 'PIP Y', 'PIP 大きさ', '—']);
    surface.input({ type: 'rotate', index: 0, value: 1 });
    await until(async () => (await track()).overlay_x === 73, { msg: '外部 PIP を動かす' });
    assert.equal(surface.keys[32].label, 'カメラ割込み', '割込みは使うまま');
  } finally {
    c.stop();
    await ask(op, 'track:overlay-geometry', { trackId: ev.trackId, x: 70, y: 70, w: 25, h: 25 });
  }
});

test('一括プレビュー: 使うトラックには「演者映像」のタイル（未配信でも枠・割込み中は赤枠）。使わないトラックには出さない', async () => {
  await reset();
  await patchTrack({ cameraPip: false, cameraCut: false });
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main/multiview', { html: 'multiview.html', script: 'multiview.js' });
  try {
    await until(() => page.$$('.mv-tile[data-program-id]').length === 2, { msg: '演目のタイル' });
    assert.equal(page.$('.mv-tile[data-camera]'), null, '使わないトラックには出さない');
    assert.equal(page.$$('.mv-tile[data-device-source]').length, 2);
    await reset();
    await until(() => page.$('.mv-tile[data-camera]'), { msg: '演者映像のタイル' });
    const tile = () => page.$('.mv-tile[data-camera]');
    assert.deepEqual([tile().querySelector('.mv-title').textContent, tile().querySelector('.mv-source').textContent], ['演者映像', 'ブラウザのカメラ']);
    assert.equal(tile().querySelector('.mv-wait').textContent, '未配信');
    // 並び: 演目 → NanoKVM → 演者映像 → オーバーレイ
    const kinds = page.$$('.mv-tile').map((n) => (n.dataset.programId ? 'program' : n.dataset.deviceSource ? 'device' : n.hasAttribute('data-camera') ? 'camera' : 'overlay'));
    assert.deepEqual(kinds, ['program', 'program', 'device', 'device', 'camera', 'overlay']);
    // 配信が始まる → 変換の映像を取り付ける（トラック名＝cam-<トラックID>）
    assert.equal(await postWebhook(env, published(camRoom(), camRoom(), 'TR_mv')), 200);
    await until(() => tile().querySelector('.mv-badge').classList.contains('on'), { msg: '配信中' });
    const conn = globalThis.__livekit.connects.find((x) => verify(x.token).video.room === `lt-pv-${ev.trackId}`);
    conn.room.emit('trackSubscribed', { kind: 'video', attach() {}, detach() {} }, { trackName: `cam-${ev.trackId}` });
    await until(() => tile().classList.contains('has-video'), { msg: '映像の取り付け' });
    // 割込み中は赤枠と「割込み中」
    await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: true });
    await until(() => tile().classList.contains('active') && tile().querySelector('.mv-onair').textContent === '割込み中', { msg: '割込み中' });
    await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: false });
    await until(() => !tile().classList.contains('active'), { msg: '解除' });
    // NanoKVM を演者映像に: 演者映像のタイルにだけ出る
    await ask(op, 'track:camera-source', { trackId: ev.trackId, kind: 'device', deviceId: kvmCam });
    await until(() => tile().querySelector('.mv-source').textContent === 'NanoKVM: A カメラ' && page.$$('.mv-tile[data-device-source]').length === 1, { msg: 'NanoKVM の演者映像' });
  } finally {
    page.close();
    await postWebhook(env, unpublished(camRoom(), camRoom(), 'TR_mv')); // 後の試験のために、演者映像を未配信に戻す
  }
});

/** 偽のカメラ（getUserMedia・enumerateDevices）。求められた条件を覚える */
function fakeCameras(w, log) {
  const makeTrack = (constraints) => {
    const listeners = {};
    return {
      kind: 'video',
      stopped: false,
      stop() { this.stopped = true; },
      getSettings: () => ({ deviceId: (constraints.deviceId && constraints.deviceId.exact) || 'cam-a', width: constraints.width.ideal, height: constraints.height.ideal }),
      addEventListener(name, fn) { listeners[name] = fn; },
      fire(name) { if (listeners[name]) listeners[name](); },
    };
  };
  Object.defineProperty(w.navigator, 'mediaDevices', {
    configurable: true,
    value: {
      async getUserMedia(c) {
        log.push(c);
        const t = makeTrack(c.video);
        log.tracks.push(t);
        return { getVideoTracks: () => [t], getTracks: () => [t] };
      },
      async enumerateDevices() {
        return [{ kind: 'videoinput', deviceId: 'cam-a', label: 'USB カメラ A' }, { kind: 'videoinput', deviceId: 'cam-b', label: 'HDMI キャプチャ' },
          { kind: 'audioinput', deviceId: 'mic', label: 'マイク' }];
      },
      addEventListener() {},
    },
  });
}

test('カメラ入力のウィンドウ: カメラと画質（1080p＋480p・1080p だけ・480p だけ）を選んで送る。音声は取らない。止めるまで送り続ける', async () => {
  await reset();
  const log = Object.assign([], { tracks: [] });
  const published2 = [];
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main/camera', {
    html: 'camera.html', script: 'camera.js', setup: (w) => fakeCameras(w, log),
  });
  const lastRoom = () => globalThis.__livekit.connects.at(-1).room;
  // 送出の統計（WebRTC）の偽物: 2 層（1080p・480p）と、映像を出していない層・音声・受信の行。呼ぶたびに送った量が増える
  let statCalls = 0;
  const fakeSender = {
    async getStats() {
      statCalls += 1;
      const at = 1000 + statCalls * 2000;
      return new Map([
        ['a', { type: 'outbound-rtp', kind: 'video', ssrc: 1, rid: 'q', frameWidth: 854, frameHeight: 480, bytesSent: statCalls * 175000, timestamp: at }],
        ['b', { type: 'outbound-rtp', kind: 'video', ssrc: 2, rid: 'h', frameWidth: 1920, frameHeight: 1080, bytesSent: statCalls * 750000, timestamp: at }],
        ['c', { type: 'outbound-rtp', kind: 'video', ssrc: 3, bytesSent: 0, timestamp: at }],
        ['d', { type: 'outbound-rtp', kind: 'audio', ssrc: 4, bytesSent: 10, timestamp: at }],
        ['e', { type: 'remote-inbound-rtp', kind: 'video', ssrc: 2, timestamp: at }],
      ]);
    },
  };
  const hook = (room) => {
    room.localParticipant.publishTrack = async (t, opts) => { published2.push({ t, opts }); return { track: { sender: fakeSender } }; };
  };
  // 送出の状態の記録（14 §5.1.1）: ウィンドウの報告が、サーバのログ（[camdiag]）まで届くこと
  const logs = [];
  const realInfo = env.deps.log.info;
  env.deps.log.info = (m) => { logs.push(String(m)); };
  try {
    await until(() => page.text('#cam-title') === 'カメラ入力 — メイン' && page.$('#cam-device').options.length === 2, { msg: 'カメラの一覧' });
    assert.deepEqual([...page.$('#cam-device').options].map((o) => o.textContent), ['USB カメラ A', 'HDMI キャプチャ']);
    assert.deepEqual([...page.$('#cam-quality').options].map((o) => o.textContent), ['1080p＋480p', '1080p だけ', '480p だけ']);
    assert.equal(page.$('#cam-quality').value, 'dual', '既定は 2 層');
    // 開いたら確認の映像（カメラだけ・音声なし・1080p）。送るのは「開始」から
    assert.equal(log[0].audio, false);
    assert.deepEqual([log[0].video.width.ideal, log[0].video.height.ideal], [1920, 1080]);
    await until(() => !page.$('#cam-start').disabled, { msg: '開始できる' });
    assert.equal(globalThis.__livekit.connects.length, 0);
    assert.equal(page.text('#cam-live'), '停止中');
    // 「480p だけ」を選ぶと、カメラを 480p で開き直す（選んだ画質は覚える）
    change(page, page.$('#cam-quality'), '480');
    await until(() => log.length === 2, { msg: 'カメラを開き直す' });
    assert.deepEqual([log[1].video.width.ideal, log[1].video.height.ideal], [854, 480]);
    assert.equal(log.tracks[0].stopped, true, '前の映像は止める');
    assert.equal(page.window.localStorage.getItem('ltcs.camera.quality'), '480');
    // カメラを替える
    change(page, page.$('#cam-device'), 'cam-b');
    await until(() => log.length === 3 && log[2].video.deviceId.exact === 'cam-b', { msg: 'カメラの切替' });
    // 開始: トラックの演者映像の部屋へ、H.264・1 層（480p だけ）で送る
    const origConnect = globalThis.__livekit;
    click(page, page.$('#cam-start'));
    await until(() => origConnect.connects.length === 1, { msg: '接続' });
    const cl = verify(origConnect.connects[0].token);
    assert.deepEqual([cl.video.room, cl.video.canPublish, cl.video.canSubscribe], [camRoom(), true, false]);
    await until(() => page.text('#cam-live') === '● 送出中', { msg: '送出中' });
    assert.match(page.text('#cam-stat'), /480p だけ/);
    assert.ok(page.$('#cam-device').disabled && page.$('#cam-quality').disabled, '送っている間は変えられない');
    // 止める → 画質を 2 層にして送り直す（1080p を本線に、480p の層を一緒に）
    click(page, page.$('#cam-stop'));
    await until(() => page.text('#cam-live') === '停止中' && !page.$('#cam-quality').disabled, { msg: '停止' });
    // 「停止」は、切る前に LT へ知らせる（14 §7.1。割込み中でも最後の絵を残さない）。次に送り始めたら消える
    assert.equal(env.media.live.cameraStatus(ev.trackId).stopped, true, '自分で止めた印');
    await postWebhook(env, published(camRoom(), camRoom(), 'TR_stop1'));
    assert.equal(env.media.live.cameraStatus(ev.trackId).stopped, false);
    await postWebhook(env, unpublished(camRoom(), camRoom(), 'TR_stop1'));
    change(page, page.$('#cam-quality'), 'dual');
    await until(() => log.length === 4, { msg: '1080p で開き直す' });
    // 送出の中身を見るため、次の接続の publishTrack を差し替える
    const { Room } = await import(pathToFileURL(path.join(__dirname, '..', 'helpers', 'fake-livekit.mjs')).href);
    const realConnect = Room.prototype.connect;
    Room.prototype.connect = async function connect(...a) { hook(this); return realConnect.apply(this, a); };
    try {
      click(page, page.$('#cam-start'));
      await until(() => published2.length === 1, { msg: '送出（2 層）' });
      const o = published2[0].opts;
      assert.deepEqual([o.videoCodec, o.simulcast, o.videoEncoding.maxBitrate, o.source], ['h264', true, 3000000, 'camera']);
      assert.deepEqual(o.videoSimulcastLayers.map((l) => [l.width, l.height, l.encoding.maxBitrate]), [[854, 480, 700000]]);
      // 実際に出ている層（解像度。2 回目からはビットレートも）を、大きい層から出す。映像を出していない層・音声は数えない
      await until(() => page.text('#cam-stat') === '送出中 [1080p＋480p] 1920×1080 ／ 854×480', { msg: '出ている層' });
      await until(() => logs.some((l) => /^\[camdiag\] \[LT 大会 ／ メイン\] 送出を始めました: H\.264・1920×1080・取り込み —/.test(l)), { msg: '送出の状態の記録（始め）' });
      await until(() => page.text('#cam-stat') === '送出中 [1080p＋480p] 1920×1080 3.0Mbps ／ 854×480 0.7Mbps', { ms: 4000, msg: '層ごとのビットレート' });
      // 中継サーバから切れたら、止めるまで自動でつなぎ直す
      const n = globalThis.__livekit.connects.length;
      lastRoom().emit('disconnected', 0);
      await until(() => /つなぎ直します/.test(page.text('#cam-stat')), { msg: 'つなぎ直しの案内' });
      assert.ok(!page.$('#cam-stop').classList.contains('hidden'), '止めるまで送る状態のまま');
      await until(() => globalThis.__livekit.connects.length === n + 1 && page.text('#cam-live') === '● 送出中', { ms: 6000, msg: 'つなぎ直し' });
      // ほかのウィンドウが同じトラックで送り始めた（同じ identity）: 止めて、つなぎ直さない
      lastRoom().emit('disconnected', 2);
      await until(() => /ほかのウィンドウ/.test(page.text('#cam-stat')) && page.text('#cam-live') === '停止中', { msg: '2 つ目に追い出された' });
      await until(() => logs.includes('[camdiag] [LT 大会 ／ メイン] 送出を止めました'), { msg: '送出の状態の記録（止めた）' });
      // 入力が NanoKVM に変わったら、送れない（開始できない）
      await ask(op, 'track:camera-source', { trackId: ev.trackId, kind: 'device', deviceId: kvmCam });
      await until(() => page.$('#cam-start').disabled && /NanoKVM/.test(page.text('#cam-wait')), { msg: 'NanoKVM の入力では送れない' });
    } finally {
      Room.prototype.connect = realConnect;
    }
  } finally {
    env.deps.log.info = realInfo;
    page.close();
  }
});

test('カメラ入力のウィンドウ（サーバ合成のトラック）: 送出コーデックを選べる。VP9・AV1 は時間方向だけの階層（L1T3）で、選んだ画質どおりに送り、予備は付けない', async () => {
  await reset();
  // このトラックの中継サーバに合成キーを置く（＝サーバ合成のトラック。16 §4）
  await env.su.query('UPDATE media_servers SET compose_key_hash = $1 WHERE id = $2', [crypto.randomBytes(32), env.mediaServerId]);
  await env.media.reload();
  const log = Object.assign([], { tracks: [] });
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main/camera', {
    html: 'camera.html', script: 'camera.js', setup: (w) => fakeCameras(w, log),
  });
  const pubs = () => (globalThis.__livekit.publishes || []).map((x) => x.opts);
  try {
    await until(() => !hidden(page, '#cam-codec-wrap') && page.$('#cam-codec-sel').options.length === 7, { msg: 'コーデックのプルダウン' });
    assert.equal(page.$('#cam-codec-sel').value, 'auto');
    assert.equal(page.$('#cam-quality').value, '1080', '合成のトラックの既定は 1080p だけ');
    // 配信の前の 1 行（jsdom はブラウザに符号化を聞けない＝ハード/ソフトは不明。自動の先頭の VP9）
    await until(() => page.text('#cam-codec') === '送出コーデック: VP9（自動・不明）', { msg: '配信の前の見込み' });
    await until(() => !page.$('#cam-start').disabled, { msg: '開始できる' });
    click(page, page.$('#cam-start'));
    await until(() => pubs().length === 1, { msg: '送出（VP9・1 層）' });
    let o = pubs()[0];
    // 空間 3 層の SVC（livekit-client の既定の L3T3_KEY）にしない。合成なので予備は付けない（既定の VP8 も）
    assert.deepEqual([o.videoCodec, o.scalabilityMode, o.simulcast, o.backupCodec], ['vp9', 'L1T3', false, false]);
    assert.ok(page.$('#cam-codec-sel').disabled, '送っている間は変えられない');
    click(page, page.$('#cam-stop'));
    await until(() => page.text('#cam-live') === '停止中' && !page.$('#cam-codec-sel').disabled, { msg: '停止' });
    await until(() => page.text('#cam-codec') === '送出コーデック: VP9（自動・不明）', { msg: '止めたら配信の前の表示に戻る' });
    // AV1（ソフト）に固定・画質は 1080p＋480p: 2 本の同時送出（480p の層は選んだとおり）
    change(page, page.$('#cam-codec-sel'), 'av1:sw');
    change(page, page.$('#cam-quality'), 'dual');
    assert.equal(page.window.localStorage.getItem('ltcs.camera.codec'), 'av1:sw', 'カメラ入力の PC に覚える');
    assert.equal(page.window.localStorage.getItem('ltcs_publish_codec'), null, '発表ページの選択とは別');
    await until(() => page.text('#cam-codec') === '送出コーデック: AV1（固定・不明）' && !page.$('#cam-start').disabled, { msg: '固定の見込み' });
    click(page, page.$('#cam-start'));
    await until(() => pubs().length === 2, { msg: '送出（AV1・2 層）' });
    o = pubs()[1];
    assert.deepEqual([o.videoCodec, o.scalabilityMode, o.simulcast, o.backupCodec], ['av1', 'L1T3', true, false]);
    assert.deepEqual(o.videoSimulcastLayers.map((l) => [l.width, l.height]), [[854, 480]]);
    click(page, page.$('#cam-stop'));
    await until(() => page.text('#cam-live') === '停止中', { msg: '停止' });
  } finally {
    page.close();
    await env.su.query('UPDATE media_servers SET compose_key_hash = NULL WHERE id = $1', [env.mediaServerId]);
    await env.media.reload();
    await postWebhook(env, unpublished(camRoom(), camRoom(), 'TR_codec')); // 後の試験のために、演者映像を未配信に戻す
  }
});

test('カメラ入力の画面だけ、カメラの使用を許す（ほかの画面は今までどおり使えない）。開けるのは会場コントロールを開ける人', async () => {
  const pagesEnv = await startTestApp({ pages: true });
  try {
    const t = await seedTenant(pagesEnv, 'demo', 'Demo');
    await seedEvent(pagesEnv, t, { slug: 'lt1', title: 'LT 大会' });
    const a = await newUser(pagesEnv, authnFactory, { tenantId: t, email: 'admin@example.com', nickname: '管理者' });
    await pagesEnv.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [t, a.userId]);
    const m = await newUser(pagesEnv, authnFactory, { tenantId: t, email: 'm@example.com', nickname: 'メンバー' });
    const cam = await a.client.get('/t/demo/lt1/tr/main/camera');
    assert.equal(cam.status, 200);
    assert.equal(cam.headers.get('permissions-policy'), 'geolocation=(), microphone=(), camera=(self)');
    for (const p of ['/t/demo/lt1/tr/main/control', '/t/demo/lt1/tr/main/camera-edit', '/t/demo/lt1/tr/main/live', '/t/demo/lt1']) {
      const r = await a.client.get(p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers.get('permissions-policy'), 'geolocation=(), microphone=(), camera=()', p);
    }
    // メンバー（進行の権限なし）は、カメラ入力・配置の編集の画面を開けない
    assert.notEqual((await m.client.get('/t/demo/lt1/tr/main/camera')).status, 200);
    assert.notEqual((await m.client.get('/t/demo/lt1/tr/main/camera-edit')).status, 200);
  } finally {
    await pagesEnv.stop();
  }
});

test('演者 PIP の配置と切り抜きの編集: 数字で位置・幅・切り抜きを適用し、既定に戻せる。使わないトラックでは操作できない', async () => {
  await reset();
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main/camera-edit', { html: 'camera-edit.html', script: 'camera-edit.js' });
  try {
    await until(() => page.text('#ce-title') === 'LT 大会 — 演者 PIP の配置' && page.$('#ce-x').value === '5', { msg: 'いまの位置' });
    assert.deepEqual(['ce-x', 'ce-y', 'ce-w'].map((id) => page.$(`#${id}`).value), ['5', '70', '25']);
    assert.ok(hidden(page, '#ce-h-wrap'), '配置では高さは決められない（縦横比に従う）');
    assert.match(page.text('#ce-status'), /未配信/);
    assert.ok(!hidden(page, '#ce-box'), '未配信でも枠は出る');
    // 演目の映像（背景）と演者映像（プレビューのトークン）へつなぐ
    await until(() => globalThis.__livekit.connects.length === 2, { msg: '2 つの接続' });
    assert.deepEqual(globalThis.__livekit.connects.map((c) => verify(c.token).video.room).sort(), [`lt-${ev.programId}`, camRoom()].sort());
    // 配置: 数字を入れて適用
    input(page, page.$('#ce-x'), '50');
    input(page, page.$('#ce-w'), '40');
    click(page, page.$('#ce-apply'));
    await until(async () => { const t = await track(); return t.camera_pip_x === 50 && t.camera_pip_w === 40 && t.camera_pip_y === 70; }, { msg: '位置の適用' });
    await until(() => page.text('#ce-msg') === '位置を適用しました。', { msg: '適用の知らせ' });
    // 切り抜き: 高さの欄が出て、切り抜きの値になる
    click(page, page.$('#ce-mode-crop'));
    assert.ok(!hidden(page, '#ce-h-wrap'));
    assert.deepEqual(['ce-x', 'ce-y', 'ce-w', 'ce-h'].map((id) => page.$(`#${id}`).value), ['0', '0', '100', '100']);
    input(page, page.$('#ce-x'), '20');
    input(page, page.$('#ce-y'), '10');
    input(page, page.$('#ce-w'), '60');
    input(page, page.$('#ce-h'), '80');
    click(page, page.$('#ce-apply'));
    await until(async () => { const t = await track(); return t.camera_crop_x === 20 && t.camera_crop_y === 10 && t.camera_crop_w === 60 && t.camera_crop_h === 80; }, { msg: '切り抜きの適用' });
    // ほかの画面（Stream Deck など）の変更にも追従する
    click(page, page.$('#ce-mode-pos'));
    await ask(op, 'track:camera-pip-geometry', { trackId: ev.trackId, x: 12, y: 34, w: 20 });
    await until(() => page.$('#ce-x').value === '12' && page.$('#ce-y').value === '34' && page.$('#ce-w').value === '20', { msg: 'ほかの画面の変更' });
    // 既定に戻す（開いている方だけ）
    click(page, page.$('#ce-reset'));
    await until(async () => { const t = await track(); return t.camera_pip_x === 5 && t.camera_pip_w === 25 && t.camera_crop_w === 60; }, { msg: '位置だけ既定に' });
    click(page, page.$('#ce-mode-crop'));
    click(page, page.$('#ce-reset'));
    await until(async () => (await track()).camera_crop_w === 100, { msg: '切り抜きを既定に' });
    // 使わないにすると、操作できない
    await patchTrack({ cameraPip: false });
    await until(() => page.$('#ce-apply').disabled && /使いません/.test(page.text('#ce-status')) && hidden(page, '#ce-box'), { msg: '使わないトラック' });
  } finally {
    page.close();
  }
});

test('大会の管理: トラックの設定で演者 PIP・カメラ割込みを別々に選ぶ。演者映像に選んだ NanoKVM は演目の入力ソースに出ない', async () => {
  await reset();
  await patchTrack({ cameraPip: false, cameraCut: false });
  const page = await openPage(env, admin.client, '/t/demo/lt1/manage', { html: 'event-manage.html', script: 'event-manage.js' });
  const tab = (id) => click(page, page.$(`[data-tab="${id}"]`));
  try {
    await until(() => page.$('[data-track="main"]'), { msg: 'トラック' });
    tab('programs');
    const head = () => page.$('[data-track="main"] .tr-head');
    assert.ok(!/演者映像/.test(head().textContent), '使わないトラックには出さない');
    click(page, buttonIn(head(), '設定'));
    const sel = (label) => page.$(`[data-track="main"] select[aria-label="メイン の${label}"]`);
    await until(() => sel('演者 PIP') && sel('カメラ割込み'), { msg: '設定の欄' });
    assert.deepEqual([sel('演者 PIP').value, sel('カメラ割込み').value], ['off', 'off'], '既定は使わない');
    change(page, sel('カメラ割込み'), 'on');
    click(page, buttonIn(page.$('[data-track="main"] .tr-head'), '保存'));
    await until(async () => { const t = await track(); return t.camera_cut_enabled === true && t.camera_pip_enabled === false; }, { msg: '割込みだけ使う' });
    await until(() => /演者映像: カメラ割込み/.test(head().textContent), { msg: 'トラックの見出し' });
    // 演者映像に NanoKVM を選ぶと（会場コントロールの操作）、開いたままの大会の管理でも、演目の編集の入力ソースから外れる
    const sourceOptions = () => {
      const form = page.$(`[data-program="${ev.programId}"] .arow-body:not(.hidden)`);
      const field = form && [...form.querySelectorAll('label.field')].find((l) => l.firstChild.textContent === '入力ソース');
      return field ? [...field.querySelectorAll('option')].map((o) => o.textContent) : null;
    };
    const programRow = () => page.$(`[data-program="${ev.programId}"]`);
    click(page, buttonIn(programRow(), '編集'));
    await until(() => sourceOptions() && sourceOptions().length === 3, { msg: '入力ソースの選択肢（NanoKVM 2 台）' });
    click(page, buttonIn(programRow(), '閉じる')); // 開いている間は読み直さないので、閉じておく
    await ask(op, 'track:camera-source', { trackId: ev.trackId, kind: 'device', deviceId: kvmCam });
    await until(async () => (await admin.client.get(`${E}/devices`)).body.devices.find((d) => d.id === kvmCam).cameraTrackName === 'メイン', { msg: 'API の用途' });
    await until(() => {
      // 読み直しで行は作り直される。閉じていれば開き、古い選択肢なら閉じて次に開き直す
      const edit = buttonIn(programRow(), '編集');
      if (edit) click(page, edit);
      const o = sourceOptions();
      const ok = !!o && o.length === 2 && !o.some((x) => x.includes('A カメラ'));
      if (!ok && buttonIn(programRow(), '閉じる')) click(page, buttonIn(programRow(), '閉じる'));
      return ok;
    }, { msg: '演者映像の NanoKVM は入力ソースに出ない' });
    tab('devices');
    await until(() => page.$$('#em-inputs .arow').some((r) => /A カメラ/.test(r.textContent) && /演者映像: メイン/.test(r.textContent)), { msg: 'デバイスの一覧の用途' });
  } finally {
    page.close();
  }
});
