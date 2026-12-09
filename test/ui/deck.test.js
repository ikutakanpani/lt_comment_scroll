'use strict';

// Stream Deck の制御部（public/js/deck-controller.js）。デッキの入出力だけ偽物にし、本物のサーバ・Socket で確かめる。
// 盤面は v1 と同じ（行0=演目・行1=PIP・行2=入力ソース・行3=コメント系とページ送り。ダイヤル D0-D2=PIP の位置）。
// 仕様: v1 の doc/02_design/deck_controller_spec.md、doc/v2/06_api_realtime.md §4.3

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask } = require('../helpers/socket');
const { until } = require('../helpers/ui'); // 画面の JS を ES モジュールとして読む設定も入る
const { postWebhook, published, unpublished } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
let env;
let tA;
let ev;
let p2;
let kvm;
let admin;
let member;
let createController;

const one = async (text, params) => (await env.su.query(text, params)).rows[0];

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
  kvm = (await one(
    "INSERT INTO devices (tenant_id, code, kind, io_class, name, media_server_id) VALUES ($1, 'kvm-1', 'nanokvm', 'input', 'KVM 一号', $2) RETURNING id",
    [tA, env.mediaServerId],
  )).id;
  await env.su.query('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1, $2, $3)', [kvm, ev.eventId, tA]);
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

/** 偽のデッキ（描いたキー・細長液晶を覚える）。 */
function fakeSurface() {
  return {
    keys: [],
    strip: null,
    brightness: null,
    input: null,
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
  async post(p, body) {
    const r = await client.post(p, body);
    if (r.status >= 400) throw Object.assign(new Error('api'), { status: r.status });
    return r.body;
  },
});

const ctx = { apiBase: '/api/t/demo/e/lt1' };
const track = async () => one('SELECT * FROM tracks WHERE id = $1', [ev.trackId]);
const program = async (id) => one('SELECT * FROM programs WHERE id = $1', [id]);
const projection = async () => (await program(ev.programId)).projection;

test('Stream Deck: 盤面・演目の切替・PIP・入力ソース・参加 QR・投影・ダイヤル', async () => {
  const socket = await socketOf(env, admin.client, sockets);
  const surface = fakeSurface();
  const c = createController({ surface, socket, api: apiOf(admin.client), ctx, eventId: ev.eventId, trackId: ev.trackId });
  await c.start();
  try {
    // 盤面（行0=演目の題名、空きの列は空白）
    assert.equal(surface.keys[0].label, '一番目');
    assert.equal(surface.keys[1].label, '二番目');
    assert.equal(surface.keys[2].label, '');
    assert.equal(surface.keys[9].sub, 'OFF'); // PIP
    assert.equal(surface.keys[18].label, '画面共有'); // 入力ソース
    assert.equal(surface.strip.title, '待機中');

    // 行0: 演目の切替
    surface.input({ type: 'keyDown', index: 0 });
    await until(async () => (await track()).on_air_program_id === ev.programId, { msg: 'オンエア' });
    await until(() => surface.keys[0].border === '#ff2d2d' && surface.strip.title === '一番目', { msg: '赤枠・細長液晶' });

    // 行1: PIP の表示
    surface.input({ type: 'keyDown', index: 9 });
    await until(async () => (await program(ev.programId)).overlay_visible === true, { msg: 'PIP' });
    await until(() => surface.keys[9].sub === 'ON', { msg: 'PIP のキー' });

    // 行2: 入力ソース（画面共有 → 括り付けた最初の NanoKVM）
    surface.input({ type: 'keyDown', index: 18 });
    await until(async () => (await program(ev.programId)).source_device_id === kvm, { msg: '入力ソース' });
    assert.equal(surface.keys[18].label, 'KVM');
    assert.equal(surface.keys[18].sub, 'KVM 一号');
    // 「投影中」は実効ソース（NanoKVM ならその機器）の配信で決まる（08 §15。2026-12-08 まで、演目の画面共有だけを見ていた）
    assert.equal(surface.strip.state, '□ 投影停止');
    await postWebhook(env, published('lt-dev-kvm-1', 'lt-dev-kvm-1', 'TR_kvm1'));
    await c.refreshDevices(); // 会場コントロールが 5 秒ごとに取り直した機器の一覧を渡す（setDevices）のと同じ
    await until(() => surface.strip.state === '● 投影中' && surface.keys[0].sub === '● LIVE', { msg: 'NanoKVM が配信中なら投影中' });
    await postWebhook(env, unpublished('lt-dev-kvm-1', 'lt-dev-kvm-1', 'TR_kvm1'));
    await c.refreshDevices();
    await until(() => surface.strip.state === '□ 投影停止', { msg: 'NanoKVM が止まったら投影停止' });

    // 行3: 参加 QR
    surface.input({ type: 'keyDown', index: 33 });
    await until(async () => (await track()).qr_visible === true, { msg: '参加 QR' });

    // 行3: 投影（リアクションの多いコメント）
    const viewer = await socketOf(env, member.client, sockets);
    const a = (await ask(viewer, 'comment:create', { programId: ev.programId, body: 'A' })).comment;
    const b = (await ask(viewer, 'comment:create', { programId: ev.programId, body: 'B' })).comment;
    await ask(socket, 'reaction:toggle', { commentId: b.id, type: 'like' });
    await ask(viewer, 'reaction:toggle', { commentId: b.id, type: 'praise' });
    await ask(viewer, 'reaction:toggle', { commentId: a.id, type: 'like' });
    surface.input({ type: 'keyDown', index: 28 }); // 今の一番を固定
    await until(async () => { const p = await projection(); return p && p.kind === 'pin' && p.id === b.id; }, { msg: '固定表示' });
    surface.input({ type: 'keyDown', index: 27 }); // 一覧投影
    await until(async () => { const p = await projection(); return p && p.kind === 'list' && p.ids.join() === [b.id, a.id].join(); }, { msg: '一覧投影' });
    await until(() => surface.keys[27].sub === 'ON', { msg: '一覧投影のキー' });
    surface.input({ type: 'keyDown', index: 30 }); // 投影解除
    await until(async () => (await projection()) === null, { msg: '投影解除' });

    // ダイヤル: D0 で PIP の X を動かし、押すと既定へ戻す
    surface.input({ type: 'rotate', index: 0, value: 3 });
    await until(async () => (await track()).overlay_x === 73, { msg: 'PIP の X' });
    surface.input({ type: 'encoderDown', index: 0 });
    await until(async () => (await track()).overlay_x === 70, { msg: 'PIP の位置のリセット' });
    surface.input({ type: 'rotate', index: 5, value: -2 });
    assert.equal(surface.brightness, 70);

    // ほかの端末の操作にも追従する（オンエアを二番目へ）
    await ask(socket, 'track:set-on-air', { trackId: ev.trackId, programId: p2 });
    await until(() => surface.keys[1].border === '#ff2d2d' && surface.keys[0].border === null, { msg: 'ほかの端末の切替' });
  } finally {
    c.stop();
  }
});

test('Stream Deck: ダイヤルを続けて回すと、外部 PIP も応答を待たずに次の値から進む。回数の制限で断られた分があっても、最後の位置は少し後に送り直されて残る', async () => {
  // 2026-12-06 の点検: 同じ瞬間に 9 通以上届くと、後ろは RATE_LIMITED（同時に処理するのは 8 つまで）で、最後の位置が失われたままになった。
  // 外部 PIP は、応答の前に回した分が数えられなかった（演者 PIP は数えていた）
  const socket = await socketOf(env, admin.client, sockets); // この試験だけの接続（接続ごとの回数の制限を、ほかの試験と分ける）
  const surface = fakeSurface();
  const c = createController({ surface, socket, api: apiOf(admin.client), ctx, eventId: ev.eventId, trackId: ev.trackId });
  await c.start();
  try {
    const x0 = (await track()).overlay_x;
    for (let i = 0; i < 12; i += 1) surface.input({ type: 'rotate', index: 0, value: 1 });
    assert.equal(c.state.overlay.x, x0 + 12, '手元の値は、応答を待たずに進める');
    await until(async () => (await track()).overlay_x === x0 + 12, { msg: '最後の位置（断られた分は、最新の値だけ送り直す）' });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal((await track()).overlay_x, x0 + 12);
    assert.equal(c.state.overlay.x, x0 + 12);
  } finally {
    c.stop();
  }
});

test('Stream Deck: 進行の権限が無い人の操作は通らず、細長液晶に理由を出す', async () => {
  const socket = await socketOf(env, member.client, sockets);
  const surface = fakeSurface();
  const c = createController({ surface, socket, api: apiOf(member.client), ctx, eventId: ev.eventId, trackId: ev.trackId });
  await c.start();
  try {
    const before = (await track()).on_air_program_id;
    surface.input({ type: 'keyDown', index: 0 });
    await until(() => surface.strip && surface.strip.title === '操作の権限がありません', { msg: '理由の表示' });
    assert.equal((await track()).on_air_program_id, before);
  } finally {
    c.stop();
  }
});
