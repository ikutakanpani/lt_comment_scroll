'use strict';

// 発表者による自分の演目の題名・説明の編集。仕様: doc/v2/04_roles_permissions.md §4.6、05 §4.6、06 §2.5、09 §2.10
//   設定はテナント・大会・演目。演目 → 大会 → テナントの順に上書きし、どれも決めていなければできない。
//   できるのはその演目の発表者（program.edit_own）だけで、題名と説明だけ。大会が終了したらできない。
//   変えたら program:update（会場の表示などへ）。監査ログは program.update（by: presenter）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask, waitFor } = require('../helpers/socket');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
let env;
let tA;
let ev;
let p2;
let admin;
let member;
let presenter;
let other; // 別の演目の発表者
const err = (r) => r.body && r.body.error && r.body.error.code;
const E = '/api/t/demo/e/lt1';
const one = async (text, params) => (await env.su.query(text, params)).rows[0];

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  await env.su.query("UPDATE programs SET title = '最初の題名', description = '最初の説明' WHERE id = $1", [ev.programId]);
  p2 = (await one(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, '二番目', $4, 2) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  )).id;
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  presenter = await newUser(env, authnFactory, { tenantId: tA, email: 'p@example.com', nickname: '発表者' });
  other = await newUser(env, authnFactory, { tenantId: tA, email: 'q@example.com', nickname: '別の発表者' });
  for (const [u, p] of [[presenter, ev.programId], [other, p2]]) {
    await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role, event_id, program_id) VALUES ($1, $2, 'presenter', $3, $4)",
      [tA, u.userId, ev.eventId, p]);
  }
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

const own = (u, id = ev.programId) => u.client.get(`${E}/programs/${id}/own`);
const editOwn = (u, body, id = ev.programId) => u.client.patch(`${E}/programs/${id}/own`, body);
const tenantSet = (v) => admin.client.patch('/api/t/demo/admin/settings', { presenterEdit: v });
const eventSet = (v) => admin.client.patch(`${E}/manage`, { settings: { presenterEdit: v } });
const programSet = (v, id = ev.programId) => admin.client.patch(`${E}/programs/${id}`, { presenterEdit: v });

test('既定はできない: GET は editable=false、PATCH は 403 PRESENTER_EDIT_OFF（題名は変わらない）', async () => {
  let r = await own(presenter);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { program: { id: ev.programId, title: '最初の題名', description: '最初の説明' }, editable: false });
  r = await editOwn(presenter, { title: '変えたい' });
  assert.equal(r.status, 403);
  assert.equal(err(r), 'PRESENTER_EDIT_OFF');
  assert.equal((await one('SELECT title FROM programs WHERE id = $1', [ev.programId])).title, '最初の題名');
  // テナントの設定の既定（取得）も「できない」
  assert.equal((await admin.client.get('/api/t/demo/admin/settings')).body.settings.presenterEdit, false);
});

test('継承: テナント → 大会 → 演目の順に上書き（null で上位に従う）', async () => {
  assert.equal((await tenantSet(true)).status, 200);
  assert.equal((await own(presenter)).body.editable, true, 'テナントが「できる」');
  assert.equal((await eventSet(false)).status, 200);
  assert.equal((await own(presenter)).body.editable, false, '大会の「できない」がテナントに勝つ');
  assert.equal((await programSet(true)).status, 200);
  assert.equal((await own(presenter)).body.editable, true, '演目の「できる」が大会に勝つ');
  assert.equal((await own(other, p2)).body.editable, false, 'ほかの演目は大会の設定のまま');
  // 管理の取得: 演目の上書きとテナントの値（画面の「上位に従う（いまは〜）」に使う）
  const m = (await admin.client.get(`${E}/manage`)).body;
  assert.equal(m.programs.find((p) => p.id === ev.programId).presenterEditSetting, true);
  assert.equal(m.programs.find((p) => p.id === p2).presenterEditSetting, null);
  assert.equal(m.tenantPresenterEdit, true);
  assert.equal(m.event.settings.presenterEdit, false);
  // 形の誤り
  assert.equal((await programSet('yes')).status, 400);
  assert.equal((await eventSet('yes')).status, 400);
  assert.equal((await tenantSet(null)).status, 400, 'テナントは true か false');
  // 戻す: 演目・大会は上位に従う
  assert.equal((await programSet(null)).status, 200);
  assert.equal((await eventSet(null)).status, 200);
  assert.equal((await own(presenter)).body.editable, true, 'テナントの「できる」に戻る');
});

test('発表者が題名・説明を変える: 会場などへ program:update、監査ログ（by: presenter）。ほかのキー・形の誤りは 400', async () => {
  const watcher = await socketOf(env, member.client, sockets);
  assert.equal((await ask(watcher, 'event:join', { eventId: ev.eventId })).error, undefined);
  const updated = waitFor(watcher, 'program:update', { filter: (p) => p.id === ev.programId && p.title === '新しい題名' });
  const r = await editOwn(presenter, { title: ' 新しい題名 ', description: '新しい説明\n2 行目' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.program, { id: ev.programId, title: '新しい題名', description: '新しい説明\n2 行目' });
  const pushed = await updated;
  assert.ok(pushed, '大会を見ている画面へ知らせる');
  assert.equal(pushed.description, '新しい説明\n2 行目');
  const row = await one('SELECT title, description, speaker_label FROM programs WHERE id = $1', [ev.programId]);
  assert.deepEqual([row.title, row.description], ['新しい題名', '新しい説明\n2 行目']);
  const a = await one("SELECT actor_kind, actor_id, details FROM audit_logs WHERE action = 'program.update' ORDER BY id DESC LIMIT 1");
  assert.deepEqual([a.actor_kind, a.actor_id], ['user', presenter.userId]);
  assert.deepEqual(a.details, { keys: ['title', 'description'], by: 'presenter' });
  // 説明だけ・題名だけも変えられる
  assert.equal((await editOwn(presenter, { description: '' })).status, 200);
  assert.equal((await one('SELECT description FROM programs WHERE id = $1', [ev.programId])).description, '');
  // ほかのキー（表示名・時刻・トラックなど）は変えられない
  let bad = await editOwn(presenter, { title: 'x', speakerLabel: '偽名' });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.error.details.speakerLabel);
  bad = await editOwn(presenter, { title: '' });
  assert.equal(bad.status, 400, '題名は 1〜100 文字');
  bad = await editOwn(presenter, { title: 'x'.repeat(101) });
  assert.equal(bad.status, 400);
  bad = await editOwn(presenter, {});
  assert.equal(bad.status, 400);
  assert.equal((await one('SELECT title FROM programs WHERE id = $1', [ev.programId])).title, '新しい題名');
});

test('できる人: その演目の発表者だけ（ほかの演目の発表者・メンバー・管理者の own は 403）。大会が終了したらできない', async () => {
  assert.equal((await editOwn(other, { title: '乗っ取り' })).status, 403, 'ほかの演目の発表者');
  assert.equal((await editOwn(member, { title: '乗っ取り' })).status, 403, 'メンバー');
  assert.equal((await own(member)).status, 403, 'メンバーは発表ページの API も見られない');
  const r = await editOwn(admin, { title: '管理者' });
  assert.equal(r.status, 403, '管理者は大会の管理で変える（own は発表者だけ）');
  assert.equal((await own(admin)).body.editable, false);
  assert.equal((await own(other)).status, 403, 'ほかの演目の発表ページの API');
  // 大会が終了: 閲覧はできるが、編集はできない
  await env.su.query("UPDATE events SET status = 'archived' WHERE id = $1", [ev.eventId]);
  try {
    assert.equal((await own(presenter)).body.editable, false);
    assert.equal((await editOwn(presenter, { title: '終わった後' })).status, 403);
  } finally {
    await env.su.query("UPDATE events SET status = 'published' WHERE id = $1", [ev.eventId]);
  }
  // 設定を「できない」に戻すと、すぐ断る
  assert.equal((await tenantSet(false)).status, 200);
  assert.equal(err(await editOwn(presenter, { title: 'もう一度' })), 'PRESENTER_EDIT_OFF');
});
