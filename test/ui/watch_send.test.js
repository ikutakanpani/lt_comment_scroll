'use strict';

// 視聴・ゲスト参加の見張り（2026-11-30 の点検で見つかった不具合の再発の見張り）:
//   - 切れている間に「送信」を押すと送信待ちにたまり、つながり直したときに後から送られた（会場の流れとずれる。09 §4.7）
//   - 応答を待つ間にもう一度押すと同じコメントが 2 件になった
//   - 会場 QR を同じ IP から 1 分に 60 人を超えて開くと「このリンクは使えません」と出た（回数制限を緩め、混雑と分けて出す）

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask } = require('../helpers/socket');
const { openPage, until, click } = require('../helpers/ui');
const { createGuestLink } = require('../../src/auth/guests');

const sockets = [];
let env;
let tA;
let ev;
let admin;
let member;

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, () => new SoftAuthenticator(), { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, () => new SoftAuthenticator(), { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

const count = async (body) => Number((await env.su.query('SELECT count(*) FROM comments WHERE body = $1', [body])).rows[0].count);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('視聴: 切れている間は送らない（書いたコメントは残す）。つながり直しても後から送られない', async () => {
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js' });
  try {
    await until(() => page.text('#w-title') === '演目' && !page.$('#w-send').disabled, { msg: '演目' });
    const s = page.sockets[0];
    s.disconnect(); // 電波が切れた（connected=false）
    page.$('#w-input').value = 'オフラインの声';
    click(page, page.$('#w-send'));
    assert.match(page.text('#w-msg'), /接続が切れています/);
    assert.equal(page.$('#w-input').value, 'オフラインの声', '書いたコメントは残す');
    s.connect();
    await until(() => s.connected, { msg: '再接続' });
    await sleep(500);
    assert.equal(await count('オフラインの声'), 0, 'つながり直しても後から送られない');
    // つながったら送れる
    click(page, page.$('#w-send'));
    await until(async () => (await count('オフラインの声')) === 1, { msg: '送れる' });
    assert.equal(page.$('#w-input').value, '');
  } finally {
    page.close();
  }
});

test('視聴: 応答を待つ間にもう一度押しても 1 件だけ', async () => {
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js' });
  try {
    await until(() => page.text('#w-title') === '演目' && !page.$('#w-send').disabled, { msg: '演目' });
    page.$('#w-input').value = '連打';
    click(page, page.$('#w-send'));
    click(page, page.$('#w-send'));
    await until(async () => (await count('連打')) >= 1, { msg: '1 件' });
    await sleep(500);
    assert.equal(await count('連打'), 1);
    await until(() => !page.$('#w-send').disabled, { msg: '終わったら押せる' });
  } finally {
    page.close();
  }
});

test('ゲスト参加: 同じ IP から 1 分に 61 人目が開いても参加の画面が出る（会場の Wi-Fi）', async () => {
  const { token } = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId });
  const c = env.client();
  for (let i = 0; i < 60; i += 1) assert.equal((await c.get(`/api/guest-links/${token}`)).status, 200);
  const page = await openPage(env, env.client(), `/g/${token}`, { html: 'auth.html', script: 'auth.js' });
  try {
    await until(() => page.text('#a-title') !== '読み込み中…', { msg: '表示' });
    assert.equal(page.text('#a-title'), 'LT 大会');
    assert.ok([...page.$('#a-body').querySelectorAll('button')].some((b) => b.textContent === '参加する'));
  } finally {
    page.close();
  }
});
