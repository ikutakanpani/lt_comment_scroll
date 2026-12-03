'use strict';

// 画面: テナントのホーム（home.html・js/home.js）と大会ページ（event.html・js/event.js）。
// 仕様: doc/v2/09_portal_pwa.md §2.6・§2.7

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask } = require('../helpers/socket');
const { openPage, until, click } = require('../helpers/ui');
const { createGuestLink } = require('../../src/auth/guests');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
let env;
let tA;
let ev;
let admin;
let presenter;
let member;

const one = async (text, params) => (await env.su.query(text, params)).rows[0];

test.before(async () => {
  env = await startTestApp({ socket: true, pages: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  await env.su.query("UPDATE programs SET title = '一番目', speaker_label = '山田' WHERE id = $1", [ev.programId]);
  await one("INSERT INTO tracks (tenant_id, event_id, slug, name, sort_order) VALUES ($1, $2, 'sub', 'サブ', 2) RETURNING id", [tA, ev.eventId]);
  await seedEvent(env, tA, { slug: 'old', title: '去年の大会', status: 'archived' });
  await seedEvent(env, tA, { slug: 'next', title: '準備中の大会', status: 'draft' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  presenter = await newUser(env, authnFactory, { tenantId: tA, email: 'p@example.com', nickname: '発表者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role, event_id, program_id) VALUES ($1, $2, 'presenter', $3, $4)",
    [tA, presenter.userId, ev.eventId, ev.programId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

test('テナントのホーム: 開催中・過去の大会（下書きは管理者だけ）、あなたの発表、テナント管理の入口', async () => {
  let page = await openPage(env, presenter.client, '/t/demo', { html: 'home.html', script: 'home.js' });
  try {
    await until(() => page.text('#h-name') === 'Demo', { msg: 'テナント名' });
    await until(() => page.$$('#h-current .room-card').length === 1, { msg: '開催中' });
    assert.equal(page.$('#h-current .room-card').getAttribute('href'), '/t/demo/lt1');
    assert.match(page.text('#h-past'), /去年の大会/);
    assert.doesNotMatch(page.text('#h-upcoming'), /準備中の大会/, '下書きはメンバーに見えない');
    await until(() => !page.$('#h-mine-box').classList.contains('hidden'), { msg: 'あなたの発表' });
    assert.match(page.text('#h-mine'), /LT 大会「一番目」/);
    assert.equal(page.$('#h-mine a').getAttribute('href'), `/t/demo/lt1/p/${ev.programId}/present`);
    assert.equal(page.$('#h-mine .mine-edit'), null, '発表者が編集できない設定（既定）では添えない');
  } finally {
    page.close();
  }
  // 発表者が題名・説明を編集できる設定（04 §4.6）: 「あなたの発表」に添える
  assert.equal((await admin.client.patch('/api/t/demo/admin/settings', { presenterEdit: true })).status, 200);
  page = await openPage(env, presenter.client, '/t/demo', { html: 'home.html', script: 'home.js' });
  try {
    await until(() => page.$('#h-mine .mine-edit'), { msg: '編集できることの一言' });
    assert.equal(page.text('#h-mine .mine-edit'), '題名・説明は発表ページから編集できます');
    assert.equal((await presenter.client.get('/api/t/demo/my-programs')).body.programs[0].editable, true);
    await admin.client.patch('/api/t/demo/admin/settings', { presenterEdit: false });
    // テナント管理の入口は共通の枠へ移した（test/ui/shell.test.js）
  } finally {
    page.close();
  }
  page = await openPage(env, admin.client, '/t/demo', { html: 'home.html', script: 'home.js' });
  try {
    await until(() => /準備中の大会/.test(page.text('#h-upcoming')), { msg: '下書きは管理者に見える' });
  } finally {
    page.close();
  }
  // 演目が 2 つの発表者: 発表のタブ（・発表ページの「←」）は #h-mine-box へ。読み込んだ後に「あなたの発表」へ動かす
  const p2 = (await one(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, '二番目', $4, 2) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  )).id;
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role, event_id, program_id) VALUES ($1, $2, 'presenter', $3, $4)",
    [tA, presenter.userId, ev.eventId, p2]);
  const nav = await presenter.client.get('/api/me/nav?tenant=demo');
  assert.deepEqual(nav.body.presenting, { count: 2, url: '/t/demo#h-mine-box' });
  const scrolled = [];
  page = await openPage(env, presenter.client, '/t/demo#h-mine-box', {
    html: 'home.html', script: 'home.js',
    setup: (w) => { w.Element.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this.id); }; },
  });
  try {
    await until(() => page.$$('#h-mine a').length === 2, { msg: 'あなたの発表（2 つ）' });
    assert.deepEqual(page.$$('#h-mine a').map((a) => a.getAttribute('href')).sort(),
      [`/t/demo/lt1/p/${ev.programId}/present`, `/t/demo/lt1/p/${p2}/present`].sort());
    await until(() => scrolled.includes('h-mine-box'), { msg: '「あなたの発表」へ動かす' });
  } finally {
    page.close();
  }
  await env.su.query('DELETE FROM programs WHERE id = $1', [p2]);
  assert.equal((await one('SELECT t.slug FROM users u JOIN tenants t ON t.id = u.last_tenant_id WHERE u.id = $1', [admin.userId])).slug, 'demo');
  // ページの保護: ゲストはテナントのホームを見られない
  assert.equal((await member.client.get('/t/demo')).status, 200);
  assert.equal((await env.client().get('/t/demo')).status, 302);
});

test('大会ページ: トラックのカード（オンエア中・視聴する）と演目、管理の入口、オンエアの追従。ゲストは退出できる', async () => {
  const page = await openPage(env, member.client, '/t/demo/lt1', { html: 'event.html', script: 'event.js' });
  try {
    await until(() => page.$$('#e-tracks .room-card').length === 2, { msg: 'トラック' });
    assert.equal(page.text('#e-title'), 'LT 大会');
    const main = page.$('[data-track="main"]');
    assert.match(main.textContent, /メイン待機中視聴する一番目山田/);
    assert.equal(main.querySelector('a.btn').getAttribute('href'), '/t/demo/lt1/tr/main');
    assert.equal(main.querySelector('li a.list-row').getAttribute('href'), `/t/demo/lt1/p/${ev.programId}`);
    // 管理の入口は共通の枠（左のメニュー・運営のタブ）へ移した（test/ui/shell.test.js）
    const op = await socketOf(env, admin.client, sockets);
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
    const onAir = () => page.$('[data-track="main"] .tc-onair');
    await until(() => onAir() && onAir().textContent === '一番目', { msg: 'オンエアの追従' });
    assert.match(page.text('[data-track="main"] .rc-head'), /オンエア中/);
    // 映像を公開しない設定のトラック（07 §17）: 一般の参加者には「視聴する」を出さない。演目の一覧（コメント）は出す
    assert.equal((await admin.client.patch(`/api/t/demo/e/lt1/tracks/${ev.trackId}`, { viewerVideo: false })).status, 200);
    await until(() => !page.$('[data-track="main"] a.btn'), { msg: '「視聴する」を消す（設定の変更をその場で反映）' });
    assert.ok(page.$('[data-track="main"] li a.list-row'), '演目の一覧は残す');
    assert.ok(page.$('[data-track="sub"] a.btn'), 'ほかのトラックは公開のまま');
  } finally {
    page.close();
  }
  // 運営（会場コントロールができる人）には、映像を公開しないトラックでも「視聴する」を出す
  const ap = await openPage(env, admin.client, '/t/demo/lt1', { html: 'event.html', script: 'event.js' });
  try {
    await until(() => ap.$$('#e-tracks .room-card').length === 2, { msg: 'トラック（運営）' });
    assert.equal(ap.$('[data-track="main"] a.btn').textContent, '視聴する');
  } finally {
    ap.close();
  }
  assert.equal((await admin.client.patch(`/api/t/demo/e/lt1/tracks/${ev.trackId}`, { viewerVideo: null })).status, 200);
  // ゲスト
  const link = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId });
  const g = env.client();
  assert.equal((await g.post(`/api/guest-links/${link.url.split('/').pop()}/join`, { nickname: 'ゲスト', acceptTerms: true })).status, 201);
  const gp = await openPage(env, g, '/t/demo/lt1', { html: 'event.html', script: 'event.js' });
  try {
    await until(() => !gp.$('#e-guest').classList.contains('hidden'), { msg: 'ゲストの帯' });
    assert.match(gp.text('#e-guest'), /ゲストとして参加中（この大会だけ）: ゲスト/);
    // 退出は確認の後、パスキーのログイン画面へは送らず、参加し直す方法を出す
    const leave = [...gp.$('#e-guest').querySelectorAll('button')].find((b) => b.textContent === '退出');
    click(gp, leave);
    await until(() => /退出しました/.test(gp.text('main')), { msg: '退出' });
    assert.match(gp.text('main'), /会場の QR コード/);
    assert.deepEqual(gp.navigations, [], 'ログイン画面へは移らない');
  } finally {
    gp.close();
  }
  assert.equal((await g.get('/api/t/demo/e/lt1')).status, 401, '退出した');
});
