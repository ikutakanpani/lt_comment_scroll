'use strict';

// 本人のアカウント: /api/me・パスキー・ログイン中の端末・脱退・退会（実 PostgreSQL・実 HTTP）。
// 仕様: doc/v2/03_accounts_auth.md §8・§10・§12.5・§12.6、06_api_realtime.md §2.1

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, makeInvite, login, newUser } = require('../helpers/flows');
const { insertPasskey } = require('../../src/auth/passkeys');

const SID = '__Host-ltcs_sid';
const authnFactory = () => new SoftAuthenticator();

let env;
let tenantA;
let tenantB;

test.before(async () => {
  env = await startTestApp();
  tenantA = await seedTenant(env, 'demo', 'Demo');
  tenantB = await seedTenant(env, 'other', 'Other');
});
test.after(async () => {
  await env?.stop();
});
test.beforeEach(() => env.deps.limiter.reset());

const makeTenantAdmin = (tenantId, userId) => env.su.query(
  "INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tenantId, userId],
);

test('GET /api/me: 所属（申請中も）・ロール・前回のテナント。ログインしていなければ 401', async () => {
  assert.equal((await env.client().get('/api/me')).status, 401);
  const { client, userId } = await newUser(env, authnFactory, { tenantId: tenantA, email: 'me@example.com', nickname: '自分' });
  await makeTenantAdmin(tenantA, userId);
  const inv = await makeInvite(env, tenantB, { approvalMode: 'manual' });
  await client.post(`/api/invites/${inv.token}/accept`);
  const me = await client.get('/api/me');
  assert.equal(me.status, 200);
  assert.deepEqual(me.body.user, {
    id: userId, nickname: '自分', email: 'me@example.com', emailVerified: false, emailIdpVerified: false,
    isServerAdmin: false, createdAt: me.body.user.createdAt,
  });
  assert.deepEqual(me.body.memberships.map((m) => [m.tenant.slug, m.status, m.roles.map((r) => r.role)]), [
    ['demo', 'active', ['tenant_admin']], // 前回のテナントが先頭
    ['other', 'pending', []],
  ]);
  assert.equal(me.body.lastTenant, 'demo');
});

test('PATCH /api/me: ニックネーム・メール（小文字・IdP 確認済みが外れる）・前回のテナント', async () => {
  const { client, userId } = await newUser(env, authnFactory, { tenantId: tenantA, email: 'patch@example.com', nickname: '前' });
  await env.su.query('UPDATE users SET email_idp_verified = true WHERE id = $1', [userId]);
  const r = await client.patch('/api/me', { nickname: ' 後 ', email: 'New@Example.com' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.user.nickname, '後');
  assert.equal(r.body.user.email, 'new@example.com');
  assert.equal(r.body.user.emailIdpVerified, false);
  const audit = (await env.su.query("SELECT details FROM audit_logs WHERE actor_id = $1 AND action = 'user.update'", [userId])).rows;
  assert.deepEqual(audit[0].details, { fields: ['nickname', 'email'] });
  assert.ok(!JSON.stringify(audit).includes('new@example.com'));

  const bad = await client.patch('/api/me', { nickname: '', email: 'x', lastTenant: 'BAD SLUG' });
  assert.equal(bad.status, 400);
  assert.deepEqual(Object.keys(bad.body.error.details).sort(), ['email', 'lastTenant', 'nickname']);
  // 所属していないテナントは前回のテナントにできない
  const notMember = await client.patch('/api/me', { lastTenant: 'other' });
  assert.equal(notMember.status, 400);
  const cleared = await client.patch('/api/me', { lastTenant: null });
  assert.equal(cleared.body.lastTenant, null);
  const set = await client.patch('/api/me', { lastTenant: 'demo' });
  assert.equal(set.body.lastTenant, 'demo');
});

test('パスキー: 2 つ目の追加・名前の変更・削除（最後の 1 つは消せない）', async () => {
  const { client, authn, userId } = await newUser(env, authnFactory, { tenantId: tenantA, email: 'pk@example.com', nickname: 'パスキー' });
  const second = new SoftAuthenticator({ aaguid: 'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4', backupEligible: true, backedUp: true });
  const o = await client.post('/api/me/passkeys/options', {});
  assert.equal(o.status, 200);
  // 登録済みのものは excludeCredentials で除く
  assert.equal(o.body.options.excludeCredentials.length, 1);
  assert.equal(o.body.options.user.id, Buffer.from(userId.replace(/-/g, ''), 'hex').toString('base64url'));
  const add = await client.post('/api/me/passkeys', { flowId: o.body.flowId, response: second.register(o.body.options, { origin: ORIGIN }) });
  assert.equal(add.status, 201, JSON.stringify(add.body));
  assert.equal(add.body.passkey.label, 'Google パスワードマネージャー');
  assert.equal(add.body.passkey.synced, true);
  // 別の人の flow は使えない
  const other = await newUser(env, authnFactory, { tenantId: tenantA, email: 'pk2@example.com', nickname: '他人' });
  const o2 = await other.client.post('/api/me/passkeys/options', {});
  const stolen = await client.post('/api/me/passkeys', { flowId: o2.body.flowId, response: new SoftAuthenticator().register(o2.body.options, { origin: ORIGIN }) });
  assert.equal(stolen.status, 400);

  const list = await client.get('/api/me/passkeys');
  assert.equal(list.body.passkeys.length, 2);
  assert.ok(list.body.passkeys.every((p) => !('public_key' in p) && !('credential_id' in p)));
  const me = await client.get('/api/me');
  assert.equal(me.body.suggestSecondPasskey, false);

  // どちらでもログインできる
  assert.equal((await login(client, second)).status, 200);
  assert.equal((await login(client, authn)).status, 200);

  const [first, added] = list.body.passkeys;
  assert.equal((await client.patch(`/api/me/passkeys/${first.id}`, { label: '仕事の Mac' })).status, 200);
  assert.equal((await client.patch(`/api/me/passkeys/${first.id}`, { label: '' })).status, 400);
  assert.equal((await other.client.patch(`/api/me/passkeys/${first.id}`, { label: '乗っ取り' })).status, 404);
  assert.equal((await other.client.delete(`/api/me/passkeys/${first.id}`)).status, 404);
  assert.equal((await client.delete('/api/me/passkeys/not-a-uuid')).status, 404);

  assert.equal((await client.delete(`/api/me/passkeys/${added.id}`)).status, 200);
  const last = await client.delete(`/api/me/passkeys/${first.id}`);
  assert.equal(last.status, 409);
  // 消したパスキーではログインできない
  const gone = await login(client, second);
  assert.equal(gone.status, 401);
  const actions = (await env.su.query("SELECT action FROM audit_logs WHERE actor_id = $1 AND action LIKE 'passkey.%' ORDER BY id", [userId])).rows;
  assert.deepEqual(actions.map((a) => a.action), ['passkey.add', 'passkey.rename', 'passkey.delete']);
});

test('同じ資格情報の二重登録は CONFLICT', async () => {
  const { userId } = await newUser(env, authnFactory, { tenantId: tenantA, email: 'dup@example.com', nickname: '重複' });
  const pk = (await env.su.query('SELECT credential_id, public_key FROM passkeys WHERE user_id = $1', [userId])).rows[0];
  const reg = { credentialId: pk.credential_id, publicKey: pk.public_key, counter: 0, transports: [], aaguid: null, backupEligible: false, backedUp: false };
  await assert.rejects(insertPasskey(env.sys, userId, reg), (e) => e.status === 409 && e.code === 'CONFLICT');
});

test('ログイン中の端末: 一覧（現在の端末・ブラウザ名・IP の上位）・個別に失効・全部失効', async () => {
  const { client, authn, userId } = await newUser(env, authnFactory, { tenantId: tenantA, email: 'dev@example.com', nickname: '端末' });
  const phone = env.client({
    ip: '203.0.113.45',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  });
  assert.equal((await login(phone, authn)).status, 200);
  const third = env.client();
  assert.equal((await login(third, authn)).status, 200);

  const list = await client.get('/api/me/sessions');
  assert.equal(list.body.sessions.length, 3);
  const current = list.body.sessions.filter((s) => s.current);
  assert.equal(current.length, 1);
  const p = list.body.sessions.find((s) => s.ip === '203.0.113.x');
  assert.equal(p.browser, 'Safari（iPhone）');
  assert.equal(p.method, 'passkey');
  assert.ok(list.body.sessions.every((s) => /^[A-Za-z0-9_-]{43}$/.test(s.id)));

  // 別の人の端末は消せない
  const stranger = await newUser(env, authnFactory, { tenantId: tenantA, email: 'st@example.com', nickname: '他人' });
  assert.equal((await stranger.client.delete(`/api/me/sessions/${p.id}`)).status, 404);

  const revokedEvents = [];
  const on = (e) => revokedEvents.push(e);
  env.deps.bus.on('sessions.revoked', on);
  assert.equal((await client.delete(`/api/me/sessions/${p.id}`)).status, 200);
  assert.equal((await phone.get('/api/me')).status, 401);
  assert.equal((await client.get('/api/me')).status, 200);
  // 全端末からログアウト（この端末も）
  const all = await client.delete('/api/me/sessions');
  env.deps.bus.off('sessions.revoked', on);
  assert.equal(all.body.revoked, 2);
  assert.equal(client.cookie(SID), undefined);
  assert.equal((await third.get('/api/me')).status, 401);
  assert.deepEqual(revokedEvents.map((e) => [e.userId, e.tokenHashes.length]), [[userId, 1], [userId, 2]]);
});

test('テナントからの脱退: 通常は消える・最後のテナント管理者は不可・参加禁止は不可', async () => {
  const { client, userId } = await newUser(env, authnFactory, { tenantId: tenantA, email: 'leave@example.com', nickname: '脱退' });
  const inv = await makeInvite(env, tenantB);
  await client.post(`/api/invites/${inv.token}/accept`);
  assert.equal((await client.post('/api/me/tenants/other/leave')).status, 200);
  assert.equal((await env.su.query('SELECT count(*)::int AS n FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2', [tenantB, userId])).rows[0].n, 0);
  assert.equal((await client.post('/api/me/tenants/other/leave')).status, 404);
  assert.equal((await client.post('/api/me/tenants/nope/leave')).status, 404);

  // 最後のテナント管理者
  const t = await seedTenant(env, 'solo', 'Solo');
  const invSolo = await makeInvite(env, t);
  await client.post(`/api/invites/${invSolo.token}/accept`);
  await makeTenantAdmin(t, userId);
  const r = await client.post('/api/me/tenants/solo/leave');
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'LAST_ADMIN');
  // もう 1 人テナント管理者がいれば抜けられる（ロールも消える）
  const other = await newUser(env, authnFactory, { tenantId: t, email: 'admin2@example.com', nickname: '管理者2' });
  await makeTenantAdmin(t, other.userId);
  assert.equal((await client.post('/api/me/tenants/solo/leave')).status, 200);
  assert.equal((await env.su.query('SELECT count(*)::int AS n FROM role_assignments WHERE tenant_id = $1 AND user_id = $2', [t, userId])).rows[0].n, 0);

  // 参加禁止の人は抜けられない（抜けると再申請できてしまう）
  await env.su.query("UPDATE tenant_memberships SET status = 'banned' WHERE tenant_id = $1 AND user_id = $2", [tenantA, userId]);
  assert.equal((await client.post('/api/me/tenants/demo/leave')).status, 403);
  const audit = (await env.su.query("SELECT details FROM audit_logs WHERE actor_id = $1 AND action = 'member.leave' ORDER BY id", [userId])).rows;
  assert.deepEqual(audit.map((a) => a.details.previousStatus), ['active', 'active']);
});

test('退会: 確認・サーバ管理者と最後のテナント管理者は不可・コメントとリアクションの匿名化・アカウントの削除', async () => {
  const { client, userId } = await newUser(env, authnFactory, { tenantId: tenantA, email: 'bye@example.com', nickname: 'さようなら' });
  const ev = await seedEvent(env, tenantA);
  const c1 = (await env.su.query(
    `INSERT INTO comments (tenant_id, event_id, program_id, author_user_id, display_name, body)
     VALUES ($1, $2, $3, $4, 'さようなら', 'こんにちは') RETURNING id`, [tenantA, ev.eventId, ev.programId, userId],
  )).rows[0].id;
  const c2 = (await env.su.query(
    `INSERT INTO comments (tenant_id, event_id, program_id, display_name, body, legacy_author)
     VALUES ($1, $2, $3, '誰か', '別の人', 'v1-author') RETURNING id`, [tenantA, ev.eventId, ev.programId],
  )).rows[0].id;
  for (const [cid, type] of [[c1, 'like'], [c2, 'like'], [c2, 'smile']]) {
    await env.su.query("INSERT INTO reactions (comment_id, tenant_id, actor_key, type) VALUES ($1, $2, 'u:' || $3::text, $4)", [cid, tenantA, userId, type]);
  }

  assert.equal((await client.delete('/api/me', { confirm: '違う名前' })).status, 400);
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [userId]);
  assert.equal((await client.delete('/api/me', { confirm: 'さようなら' })).status, 403);
  await env.su.query('UPDATE users SET is_server_admin = false WHERE id = $1', [userId]);
  const t = await seedTenant(env, 'last', 'Last');
  await client.post(`/api/invites/${(await makeInvite(env, t)).token}/accept`);
  await makeTenantAdmin(t, userId);
  const la = await client.delete('/api/me', { confirm: 'さようなら' });
  assert.equal(la.status, 409);
  assert.equal(la.body.error.code, 'LAST_ADMIN');
  await env.su.query("DELETE FROM role_assignments WHERE tenant_id = $1 AND user_id = $2 AND role = 'tenant_admin'", [t, userId]);

  const deleted = [];
  const on = (e) => deleted.push(e.userId);
  env.deps.bus.on('user.deleted', on);
  const r = await client.delete('/api/me', { confirm: ' さようなら ' });
  env.deps.bus.off('user.deleted', on);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(deleted, [userId]);
  assert.equal(client.cookie(SID), undefined);

  const cm = (await env.su.query('SELECT id, display_name, author_user_id FROM comments WHERE id = ANY($1) ORDER BY body', [[c1, c2]])).rows;
  assert.deepEqual(cm.find((x) => x.id === c1), { id: c1, display_name: '退会したユーザ', author_user_id: null });
  assert.equal(cm.find((x) => x.id === c2).display_name, '誰か');
  const rx = (await env.su.query('SELECT actor_key FROM reactions WHERE comment_id = ANY($1)', [[c1, c2]])).rows.map((x) => x.actor_key);
  assert.equal(rx.length, 3); // 件数は残る
  assert.ok(rx.every((k) => /^x:[0-9a-f]{32}$/.test(k)));
  assert.equal(new Set(rx).size, 3); // 1 件ずつ別の値
  for (const table of ['users', 'passkeys', 'sessions', 'tenant_memberships', 'role_assignments']) {
    const col = table === 'users' ? 'id' : 'user_id';
    assert.equal((await env.su.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${col} = $1`, [userId])).rows[0].n, 0, table);
  }
  const audit = (await env.su.query("SELECT actor_label FROM audit_logs WHERE actor_id = $1 AND action = 'user.delete'", [userId])).rows;
  assert.deepEqual(audit, [{ actor_label: 'さようなら' }]);
  assert.equal((await client.get('/api/me')).status, 401);
});
