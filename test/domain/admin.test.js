'use strict';

// テナント管理（/api/t/{tenant}/admin）とサーバ管理（/api/sys）の API（実 PostgreSQL・実 HTTP）。
// 仕様: doc/v2/06_api_realtime.md §2.4・§2.8、03 §5・§12.2、04 §5

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, makeInvite, newUser } = require('../helpers/flows');
const { DEFAULT_POSTER_NOTICE } = require('../../src/domain/tenants');

const authnFactory = () => new SoftAuthenticator();

let env;
let tA;
let tB;
let ta; // テナント A のテナント管理者
let sa; // サーバ管理者（テナントには入っていない）
const events = [];

test.before(async () => {
  env = await startTestApp();
  for (const name of ['membership.changed', 'roles.changed', 'guests.revoked', 'event.changed', 'event.deleted', 'tenant.suspended', 'user.disabled']) {
    env.deps.bus.on(name, (e) => events.push([name, e]));
  }
  tA = await seedTenant(env, 'demo', 'Demo');
  tB = await seedTenant(env, 'other', 'Other');
  ta = await newUser(env, authnFactory, { tenantId: tA, email: 'ta@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, ta.userId]);
  sa = await newUser(env, authnFactory, { tenantId: tB, email: 'sa@example.com', nickname: 'サーバ管理者' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [sa.userId]);
});
test.after(async () => {
  await env?.stop();
});
test.beforeEach(() => {
  env.deps.limiter.reset();
  events.length = 0;
});

const A = (path) => `/api/t/demo/admin${path}`;
const audit = async (action) => (await env.su.query('SELECT tenant_id, actor_id, target_id, details FROM audit_logs WHERE action = $1 ORDER BY id', [action])).rows;

test('メンバー: 承認待ちの一覧 → 承認・却下・参加禁止・解除・除名（自分には使えない・最後のテナント管理者は不可）', async () => {
  const p1 = await newUser(env, authnFactory, { tenantId: tA, email: 'p1@example.com', nickname: '申請1', approvalMode: 'manual' });
  const p2 = await newUser(env, authnFactory, { tenantId: tA, email: 'p2@example.com', nickname: '申請2', approvalMode: 'manual' });
  const pending = await ta.client.get(A('/members?status=pending'));
  assert.equal(pending.status, 200);
  assert.deepEqual(pending.body.members.map((m) => m.nickname).sort(), ['申請1', '申請2']);
  assert.equal(pending.body.members[0].emailVerified, false);
  assert.equal((await ta.client.get('/api/t/demo')).body.pendingCount, 2);
  assert.equal((await ta.client.get(A('/members?status=bogus'))).status, 400);

  assert.deepEqual((await ta.client.patch(A(`/members/${p1.userId}`), { action: 'approve' })).body, { status: 'active' });
  assert.deepEqual(events.at(-1), ['membership.changed', { tenantId: tA, userId: p1.userId }]);
  assert.equal((await p1.client.get('/api/t/demo')).status, 200); // 承認されたら入れる
  assert.deepEqual((await ta.client.patch(A(`/members/${p2.userId}`), { action: 'reject' })).body, { status: 'rejected' });
  assert.equal((await ta.client.patch(A(`/members/${p2.userId}`), { action: 'reject' })).status, 409);
  assert.deepEqual((await ta.client.patch(A(`/members/${p1.userId}`), { action: 'ban' })).body, { status: 'banned' });
  assert.equal((await p1.client.get('/api/t/demo')).status, 404);
  assert.deepEqual((await ta.client.patch(A(`/members/${p1.userId}`), { action: 'unban' })).body, { status: null });
  assert.equal((await env.su.query('SELECT count(*)::int AS n FROM tenant_memberships WHERE user_id = $1', [p1.userId])).rows[0].n, 0);
  assert.equal((await ta.client.patch(A(`/members/${ta.userId}`), { action: 'ban' })).status, 403);
  assert.equal((await ta.client.patch(A(`/members/${p2.userId}`), { action: 'nope' })).status, 400);

  const m3 = await newUser(env, authnFactory, { tenantId: tA, email: 'm3@example.com', nickname: '除名' });
  assert.equal((await ta.client.delete(A(`/members/${m3.userId}`))).status, 200);
  assert.equal((await m3.client.get('/api/t/demo')).status, 404);
  assert.equal((await ta.client.delete(A(`/members/${ta.userId}`))).status, 403);
  // 別テナントの人・知らない人は 404（RLS で見えない）
  assert.equal((await ta.client.patch(A(`/members/${sa.userId}`), { action: 'ban' })).status, 404);
  // 一般のメンバーには見えるが許されない
  const plain = await newUser(env, authnFactory, { tenantId: tA, email: 'plain@example.com', nickname: '一般' });
  assert.equal((await plain.client.get(A('/members'))).status, 403);
  const acts = (await env.su.query("SELECT action FROM audit_logs WHERE action IN ('member.approve', 'member.reject', 'member.ban', 'member.unban', 'member.remove') AND actor_id = $1 ORDER BY id", [ta.userId])).rows.map((x) => x.action);
  assert.deepEqual(acts, ['member.approve', 'member.reject', 'member.ban', 'member.unban', 'member.remove']);
});

test('ロール: 大会管理者・テナント管理者の指名と解除（有効なメンバーだけ・最後の 1 人は不可）', async () => {
  const ev = await seedEvent(env, tA, { slug: 'role-ev' });
  const m = await newUser(env, authnFactory, { tenantId: tA, email: 'role@example.com', nickname: 'ロール' });
  const g = await ta.client.post(A('/roles'), { userId: m.userId, role: 'event_admin', eventId: ev.eventId });
  assert.equal(g.status, 201);
  assert.deepEqual(events.at(-1), ['roles.changed', { tenantId: tA, userId: m.userId }]);
  assert.equal((await m.client.get('/api/t/demo/e/role-ev/manage')).status, 200);
  assert.equal((await ta.client.post(A('/roles'), { userId: m.userId, role: 'event_admin', eventId: ev.eventId })).body.granted, false);
  // 別テナントの大会は指定できない
  const evB = await seedEvent(env, tB);
  assert.equal((await ta.client.post(A('/roles'), { userId: m.userId, role: 'event_admin', eventId: evB.eventId })).status, 409);
  // 有効なメンバーでない人には付けられない
  const p = await newUser(env, authnFactory, { tenantId: tA, email: 'rp@example.com', nickname: '申請中', approvalMode: 'manual' });
  assert.equal((await ta.client.post(A('/roles'), { userId: p.userId, role: 'tenant_admin' })).status, 409);
  assert.equal((await ta.client.post(A('/roles'), { userId: m.userId, role: 'presenter' })).status, 400);
  assert.equal((await ta.client.delete(A('/roles'), { userId: m.userId, role: 'event_admin', eventId: ev.eventId })).body.revoked, true);
  assert.equal((await m.client.get('/api/t/demo/e/role-ev/manage')).status, 403);
  // 最後のテナント管理者は外せない。2 人いれば外せる
  const last = await ta.client.delete(A('/roles'), { userId: ta.userId, role: 'tenant_admin' });
  assert.equal(last.status, 409);
  assert.equal(last.body.error.code, 'LAST_ADMIN');
  assert.equal((await ta.client.post(A('/roles'), { userId: m.userId, role: 'tenant_admin' })).status, 201);
  assert.equal((await m.client.delete(A('/roles'), { userId: m.userId, role: 'tenant_admin' })).body.revoked, true);
});

test('招待リンク・ゲストリンク: 作成（URL の再表示）・一覧・失効（ゲストは締め出し）', async () => {
  const c = await ta.client.post(A('/invites'), { approvalMode: 'manual', expiresInDays: 7, maxUses: 10, label: '12 月' });
  assert.equal(c.status, 201);
  assert.match(c.body.invite.url, /^https:\/\/lt\.example\.test\/invite\/[A-Za-z0-9_-]{43}$/);
  const list = await ta.client.get(A('/invites'));
  const mine = list.body.invites.find((i) => i.id === c.body.invite.id);
  assert.equal(mine.url, c.body.invite.url);
  assert.equal(mine.status, 'active');
  assert.equal((await ta.client.post(A('/invites'), { approvalMode: 'manual', expiresInDays: 181 })).status, 400);
  assert.equal((await ta.client.delete(A(`/invites/${c.body.invite.id}`))).status, 200);
  assert.equal((await env.client().get(`/api/invites/${c.body.invite.url.split('/').pop()}`)).status, 404);
  assert.equal((await ta.client.get(A('/invites'))).body.invites.find((i) => i.id === c.body.invite.id).status, 'revoked');

  const ev = await seedEvent(env, tA, { slug: 'gl-ev' });
  const gl = await ta.client.post(A('/guest-links'), { eventId: ev.eventId, label: '会場', maxUses: 100 });
  assert.equal(gl.status, 201);
  const token = gl.body.guestLink.url.split('/').pop();
  const g = env.client();
  assert.equal((await g.post(`/api/guest-links/${token}/join`, { nickname: 'ゲスト', acceptTerms: true })).status, 201);
  assert.equal((await ta.client.get(A(`/guest-links?eventId=${ev.eventId}`))).body.guestLinks.length, 1);
  const r = await ta.client.delete(A(`/guest-links/${gl.body.guestLink.id}`));
  assert.equal(r.body.guestsRevoked, 1);
  assert.equal(events.find((e) => e[0] === 'guests.revoked')[1].guestIds.length, 1);
  assert.equal((await g.patch('/api/guest/me', { nickname: 'x' })).status, 401);
  // 別テナントの大会には作れない
  const evB = await seedEvent(env, tB);
  assert.equal((await ta.client.post(A('/guest-links'), { eventId: evB.eventId })).status, 404);
});

test('回復リンク: テナント管理者は自テナントだけに所属する一般のメンバーにだけ', async () => {
  const only = await newUser(env, authnFactory, { tenantId: tA, email: 'only@example.com', nickname: '一般' });
  const r = await ta.client.post(A(`/members/${only.userId}/recovery-link`));
  assert.equal(r.status, 201);
  assert.match(r.body.url, /\/recover\/[A-Za-z0-9_-]{43}$/);
  const both = await newUser(env, authnFactory, { tenantId: tA, email: 'both@example.com', nickname: '掛け持ち' });
  await both.client.post(`/api/invites/${(await makeInvite(env, tB)).token}/accept`);
  const no = await ta.client.post(A(`/members/${both.userId}/recovery-link`));
  assert.equal(no.status, 403);
  assert.equal(no.body.error.code, 'RECOVERY_NOT_ALLOWED');
  assert.equal((await ta.client.post(A(`/members/${sa.userId}/recovery-link`))).status, 404);
  const a = await audit('recovery.issue');
  assert.equal(a.at(-1).tenant_id, tA);
  assert.equal(a.at(-1).actor_id, ta.userId);
});

test('大会の作成（メイン・トラックと中継サーバの自動の割当）→ 公開 → 終了 → 削除', async () => {
  await env.su.query(
    "INSERT INTO media_servers (name, ws_url, api_url, api_key, api_secret_enc) VALUES ('VM-A', 'wss://a.example.test', 'https://a.example.test', 'key-a', '\\x01'), ('VM-B', 'wss://b.example.test', 'https://b.example.test', 'key-b', '\\x01')",
  );
  const ids = Object.fromEntries((await env.su.query("SELECT name, id FROM media_servers WHERE name LIKE 'VM-%'")).rows.map((x) => [x.name, x.id]));
  const t = await seedTenant(env, 'dist', 'Dist');
  const admin = await newUser(env, authnFactory, { tenantId: t, email: 'dist@example.com', nickname: '振り分け' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [t, admin.userId]);
  await env.su.query('INSERT INTO tenant_media_servers (tenant_id, media_server_id, is_default) VALUES ($1, $2, true), ($1, $3, false)', [t, ids['VM-A'], ids['VM-B']]);
  const D = (p) => `/api/t/dist/admin${p}`;
  const e1 = await admin.client.post(D('/events'), { title: '第 1 回', startsAt: '2026-12-20T10:00:00+09:00' });
  assert.equal(e1.status, 201, JSON.stringify(e1.body));
  assert.match(e1.body.event.slug, /^[A-Za-z0-9][A-Za-z0-9_-]{11}$/);
  assert.equal(e1.body.event.status, 'draft');
  assert.deepEqual([e1.body.track.slug, e1.body.track.name], ['main', 'メイン']);
  const e2 = await admin.client.post(D('/events'), { title: '第 2 回', slug: 'second' });
  // トラック単位で受け持ちの少ないサーバへ（同数なら名前順）
  const servers = (await env.su.query('SELECT e.slug, ms.name FROM tracks tr JOIN events e ON e.id = tr.event_id JOIN media_servers ms ON ms.id = tr.default_media_server_id WHERE e.tenant_id = $1 ORDER BY e.created_at', [t])).rows;
  assert.deepEqual(servers.map((x) => x.name), ['VM-A', 'VM-B']);
  assert.equal((await admin.client.post(D('/events'), { title: 'x', slug: 'admin' })).status, 400);
  assert.equal((await admin.client.post(D('/events'), { title: 'x', slug: 'SECOND' })).status, 409);
  assert.equal((await admin.client.post(D('/events'), { title: '' })).status, 400);
  // 手動の振り分けなら付けない（演目はテナントの既定へ）
  await admin.client.patch(D('/settings'), { mediaDistribution: 'manual' });
  const e3 = await admin.client.post(D('/events'), { title: '手動' });
  assert.equal((await env.su.query('SELECT default_media_server_id FROM tracks WHERE id = $1', [e3.body.track.id])).rows[0].default_media_server_id, null);
  // 一覧の各大会に演目の数（v1 の大会の一覧の「部屋数」。2026-12-01）
  const prog = await admin.client.post(`/api/t/dist/e/${e1.body.event.slug}/programs`, { trackId: e1.body.track.id, title: '演目' });
  assert.equal(prog.status, 201, JSON.stringify(prog.body));
  const listed = (await admin.client.get(D('/events'))).body.events;
  assert.deepEqual(Object.fromEntries(listed.map((e) => [e.slug, e.programCount])), { [e1.body.event.slug]: 1, second: 0, [e3.body.event.slug]: 0 });

  const member = await newUser(env, authnFactory, { tenantId: t, email: 'dm@example.com', nickname: '聴講者' });
  assert.equal((await member.client.get(`/api/t/dist/e/${e1.body.event.slug}`)).status, 404); // 下書き
  assert.equal((await admin.client.patch(D(`/events/${e1.body.event.id}`), { status: 'published' })).body.event.status, 'published');
  assert.equal((await member.client.get(`/api/t/dist/e/${e1.body.event.slug}`)).status, 200);
  assert.equal((await admin.client.patch(D(`/events/${e1.body.event.id}`), { status: 'bogus' })).status, 400);
  assert.equal((await admin.client.patch(D(`/events/${e2.body.event.id}`), { status: 'archived' })).status, 200);
  assert.ok(events.some((e) => e[0] === 'event.changed' && e[1].eventId === e2.body.event.id));
  assert.equal((await admin.client.delete(D(`/events/${e2.body.event.id}`))).status, 200);
  assert.equal((await admin.client.delete(D(`/events/${e2.body.event.id}`))).status, 404);
  assert.equal((await ta.client.delete(A(`/events/${e1.body.event.id}`))).status, 404); // 別テナントの大会
  assert.deepEqual((await audit('event.create')).filter((x) => x.tenant_id === t).length, 3);
});

test('テナント設定（注意書き・NG 語の方式・既定の中継サーバ）とテナント共通の NG 語', async () => {
  await seedEvent(env, tA); // 中継サーバ VM1 をテナント A に許可する
  const ms = (await env.su.query("SELECT id FROM media_servers WHERE name = 'VM1'")).rows[0].id;
  const s0 = await ta.client.get(A('/settings'));
  assert.equal(s0.status, 200);
  assert.deepEqual(s0.body.settings, {
    posterNotice: null, ngWordMode: 'mask', streamQuality: 'standard', mediaDistribution: 'auto', viewerVideo: true, presenterEdit: false,
    commentBadges: { presenter: false, staff: false, guest: false }, // コメントの印（既定はどれも付けない。09 §7.13）
    commentAuthorId: false, // 投稿者の ID を視聴の一覧に出すか（既定は出さない。09 §7.14）
  });
  // 使える IoT 番号（発表者モニターの選択肢）。自テナントの分だけ
  await env.su.query('INSERT INTO tenant_iot_numbers (tenant_id, iot_number) VALUES ($1, 901), ($1, 900)', [tA]);
  const other = await seedTenant(env, 'iot-x', 'IoT X');
  await env.su.query('INSERT INTO tenant_iot_numbers (tenant_id, iot_number) VALUES ($1, 902)', [other]);
  assert.deepEqual((await ta.client.get(A('/settings'))).body.iotNumbers, [900, 901]);
  const s1 = await ta.client.patch(A('/settings'), { posterNotice: '投稿の注意\r\n2 行目', ngWordMode: 'block', defaultMediaServerId: ms });
  assert.equal(s1.status, 200, JSON.stringify(s1.body));
  assert.equal(s1.body.settings.posterNotice, '投稿の注意\n2 行目');
  assert.equal(s1.body.settings.ngWordMode, 'block');
  assert.ok(s1.body.mediaServers.find((x) => x.id === ms).isDefault);
  assert.equal((await ta.client.patch(A('/settings'), { ngWordMode: 'nope' })).status, 400);
  assert.equal((await ta.client.patch(A('/settings'), { defaultMediaServerId: '00000000-0000-0000-0000-000000000000' })).status, 400);

  const w = await ta.client.post(A('/ng-words'), { word: 'ばか' });
  assert.equal(w.status, 201);
  assert.equal((await ta.client.post(A('/ng-words'), { word: 'ばか' })).status, 200);
  assert.deepEqual((await ta.client.get(A('/ng-words'))).body.ngWords.map((x) => x.word), ['ばか']);
  assert.equal((await ta.client.delete(A(`/ng-words/${w.body.ngWord.id}`))).status, 200);
  assert.equal((await ta.client.post(A('/ng-words'), { word: '' })).status, 400);
});

// ===================== サーバ管理 =====================

test('サーバ管理: サーバ管理者以外は 403。テナントの作成・名前・停止（開いている画面へ知らせる）', async () => {
  assert.equal((await ta.client.get('/api/sys/tenants')).status, 403);
  const list = await sa.client.get('/api/sys/tenants');
  assert.equal(list.status, 200);
  assert.ok(list.body.tenants.some((t) => t.slug === 'demo' && t.admins.some((a) => a.userId === ta.userId)));
  const c = await sa.client.post('/api/sys/tenants', { slug: 'new-tenant', name: '新しい' });
  assert.equal(c.status, 201);
  assert.equal((await sa.client.post('/api/sys/tenants', { slug: 'new-tenant', name: 'dup' })).status, 409);
  assert.equal((await sa.client.post('/api/sys/tenants', { slug: 'X', name: 'bad' })).status, 400);
  const id = c.body.tenant.id;
  assert.equal((await sa.client.patch(`/api/sys/tenants/${id}`, { name: '改名' })).body.tenant.name, '改名');
  assert.equal((await sa.client.patch(`/api/sys/tenants/${id}`, { status: 'suspended' })).body.tenant.status, 'suspended');
  assert.deepEqual(events.find((e) => e[0] === 'tenant.suspended'), ['tenant.suspended', { tenantId: id }]);
  assert.equal((await sa.client.patch(`/api/sys/tenants/${id}`, { status: 'active' })).body.tenant.status, 'active');
  assert.equal((await sa.client.patch('/api/sys/tenants/00000000-0000-0000-0000-000000000000', { name: 'x' })).status, 404);
});

test('サーバ管理: テナント管理者の指名（自分を加える＝立ち入り）・解除', async () => {
  // サーバ管理者はテナント A の中身を見られない（D-15）
  assert.equal((await sa.client.get(A('/members'))).status, 404);
  const add = await sa.client.post(`/api/sys/tenants/${tA}/admins`, { userId: sa.userId });
  assert.equal(add.status, 201);
  assert.deepEqual(add.body, { granted: true, memberAdded: true });
  assert.equal((await sa.client.get(A('/members'))).status, 200);
  const g = (await audit('role.grant')).at(-1);
  assert.equal(g.details.self, true);
  assert.equal((await sa.client.delete(`/api/sys/tenants/${tA}/admins/${sa.userId}`)).body.removed, true);
  assert.equal((await sa.client.get(A('/members'))).status, 403); // メンバーのまま・管理者ではない
  // 最後の 1 人は外せない
  const t = (await sa.client.post('/api/sys/tenants', { slug: 'solo-adm', name: 'Solo' })).body.tenant.id;
  await sa.client.post(`/api/sys/tenants/${t}/admins`, { userId: ta.userId });
  const r = await sa.client.delete(`/api/sys/tenants/${t}/admins/${ta.userId}`);
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'LAST_ADMIN');
});

test('サーバ管理: 中継サーバ（秘密は返さない）・テナントへの割当・IoT 番号', async () => {
  const secret = 'abcdefghijklmnop-secret-123';
  const c = await sa.client.post('/api/sys/media-servers', { name: 'SYS1', wsUrl: 'wss://sys1.example.test', apiKey: 'key-sys1', apiSecret: secret });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  assert.equal(c.body.mediaServer.api_url, 'https://sys1.example.test');
  const all = await sa.client.get('/api/sys/media-servers');
  assert.ok(!JSON.stringify(all.body).includes(secret));
  assert.ok(!JSON.stringify(all.body).includes('api_secret'));
  const id = c.body.mediaServer.id;
  const u = await sa.client.patch(`/api/sys/media-servers/${id}`, { status: 'draining', apiSecret: 'another-secret-value-1234' });
  assert.equal(u.body.mediaServer.status, 'draining');
  assert.equal((await sa.client.patch(`/api/sys/media-servers/${id}`, { status: 'bogus' })).status, 400);
  assert.equal((await sa.client.post(`/api/sys/media-servers/${id}/test`)).body.ok, false); // 実在しないホスト

  const t = (await sa.client.post('/api/sys/tenants', { slug: 'ms-tenant', name: 'MS' })).body.tenant.id;
  assert.equal((await sa.client.put(`/api/sys/tenants/${t}/media-servers`, { servers: [{ id, isDefault: true }] })).status, 200);
  assert.equal((await env.su.query('SELECT is_default FROM tenant_media_servers WHERE tenant_id = $1 AND media_server_id = $2', [t, id])).rows[0].is_default, true);
  // 一覧（画面用）: 許可したサーバ（既定つき）と IoT 番号
  const listed = (await sa.client.get('/api/sys/tenants')).body.tenants.find((x) => x.id === t);
  assert.deepEqual(listed.mediaServers, [{ id, name: 'SYS1', isDefault: true }]);
  assert.deepEqual(listed.iotNumbers, []);
  assert.ok(listed.createdAt && !('created_at' in listed));
  assert.equal((await sa.client.put(`/api/sys/tenants/${t}/media-servers`, { servers: [{ id, isDefault: true }, { id, isDefault: true }] })).status, 400);
  // 許可しているサーバは消せない
  assert.equal((await sa.client.delete(`/api/sys/media-servers/${id}`)).status, 409);
  assert.equal((await sa.client.put(`/api/sys/tenants/${t}/media-servers`, { servers: [] })).status, 200);
  assert.equal((await sa.client.delete(`/api/sys/media-servers/${id}`)).status, 200);

  assert.equal((await sa.client.put(`/api/sys/tenants/${t}/iot-numbers`, { numbers: [101, 102] })).status, 200);
  const other = (await sa.client.post('/api/sys/tenants', { slug: 'iot-other', name: 'IoT' })).body.tenant.id;
  assert.equal((await sa.client.put(`/api/sys/tenants/${other}/iot-numbers`, { numbers: [102] })).status, 409);
  assert.equal((await sa.client.put(`/api/sys/tenants/${t}/iot-numbers`, { numbers: [0] })).status, 400);
  assert.deepEqual((await env.su.query('SELECT iot_number FROM tenant_iot_numbers WHERE tenant_id = $1 ORDER BY 1', [t])).rows.map((x) => x.iot_number), [101, 102]);
  assert.deepEqual((await sa.client.get('/api/sys/tenants')).body.tenants.find((x) => x.id === t).iotNumbers, [101, 102]);
});

test('サーバ管理: アカウントの一覧・停止・再開・回復リンク（サーバ管理者は対象外）・サーバの設定', async () => {
  const u = await newUser(env, authnFactory, { tenantId: tA, email: 'target@example.com', nickname: '対象' });
  const list = await sa.client.get('/api/sys/users?q=target');
  assert.deepEqual(list.body.users.map((x) => x.id), [u.userId]);
  assert.deepEqual(list.body.users[0].memberships, [{ slug: 'demo', status: 'active' }]);
  assert.equal((await sa.client.patch(`/api/sys/users/${u.userId}`, { status: 'disabled' })).status, 200);
  assert.equal((await u.client.get('/api/me')).status, 401);
  assert.deepEqual(events.find((e) => e[0] === 'user.disabled'), ['user.disabled', { userId: u.userId }]);
  assert.equal((await sa.client.patch(`/api/sys/users/${u.userId}`, { status: 'active' })).status, 200);
  assert.equal((await sa.client.patch(`/api/sys/users/${sa.userId}`, { status: 'disabled' })).status, 403);
  const link = await sa.client.post(`/api/sys/users/${u.userId}/recovery-link`);
  assert.equal(link.status, 201);
  const own = await sa.client.post(`/api/sys/users/${sa.userId}/recovery-link`);
  assert.equal(own.body.error.code, 'RECOVERY_NOT_ALLOWED');

  const s = await sa.client.patch('/api/sys/settings', { siteTitle: 'LT 大会', defaultPosterNotice: '既定の注意書き', terms: '利用規約\n第 1 条' });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.deepEqual(s.body, { siteTitle: 'LT 大会', terms: '利用規約\n第 1 条', privacyPolicy: null, defaultPosterNotice: '既定の注意書き' });
  assert.equal((await sa.client.patch('/api/sys/settings', { siteTitle: '' })).status, 400);
  // 上限いっぱいの日本語の規約とポリシー（各 20,000 文字。1 文字 3 バイトで合わせて約 120 KB）を 1 回で保存できる
  const longJa = '条'.repeat(20000);
  const big = await sa.client.patch('/api/sys/settings', { terms: longJa, privacyPolicy: longJa });
  assert.equal(big.status, 200, JSON.stringify(big.body).slice(0, 200));
  assert.equal(big.body.terms.length, 20000);
  assert.equal(big.body.privacyPolicy.length, 20000);
  assert.equal((await sa.client.patch('/api/sys/settings', { terms: `${longJa}あ` })).status, 400, '20,000 文字を超えたら断る');
  assert.equal((await sa.client.patch('/api/sys/settings', { privacyPolicy: null })).body.privacyPolicy, null);
  assert.equal((await sa.client.patch('/api/sys/settings', { terms: null })).body.terms, null);
  assert.equal((await ta.client.get('/api/sys/settings')).status, 403);
  // 既定の注意書きは大会ページに出る（大会・テナントに無いとき）
  await env.su.query("UPDATE tenants SET settings = '{}' WHERE id = $1", [tA]);
  const ev = await seedEvent(env, tA, { slug: 'notice-ev' });
  const page = (await ta.client.get('/api/t/demo/e/notice-ev')).body;
  assert.equal(page.notice, '既定の注意書き');
  assert.equal(page.siteTitle, 'LT 大会', 'サイト名（参加者の画面の題名）');
  assert.ok(ev);
  // サーバの既定も消すと、組み込みの既定（v1 の文言。2026-12-01）。サイト名を消すと null
  assert.equal((await sa.client.patch('/api/sys/settings', { defaultPosterNotice: null, siteTitle: null })).status, 200);
  const after = (await ta.client.get('/api/t/demo/e/notice-ev')).body;
  assert.deepEqual([after.notice, after.siteTitle], [DEFAULT_POSTER_NOTICE, null]);
});
