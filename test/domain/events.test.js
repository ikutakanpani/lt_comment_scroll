'use strict';

// ポータル（/api/t/{tenant}）と大会の閲覧・管理（/api/t/{tenant}/e/{event}）の API（実 PostgreSQL・実 HTTP）。
// 仕様: doc/v2/06_api_realtime.md §2.3・§2.5、01 §4.8・§4.12、07 §3・§4

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, newUser } = require('../helpers/flows');
const { createGuestLink } = require('../../src/auth/guests');
const { DEFAULT_POSTER_NOTICE } = require('../../src/domain/tenants');

const authnFactory = () => new SoftAuthenticator();
const liveIds = new Set();

let env;
let tA;
let ta;
let mem;
let server; // テナント A の既定の中継サーバ

test.before(async () => {
  env = await startTestApp({ live: { isProgramLive: (id) => liveIds.has(id) } });
  tA = await seedTenant(env, 'demo', 'Demo');
  server = (await env.su.query(
    "INSERT INTO media_servers (name, ws_url, api_url, api_key, api_secret_enc) VALUES ('VM1', 'wss://a.example.test', 'https://a.example.test', 'k1', '\\x01') RETURNING id",
  )).rows[0].id;
  await env.su.query('INSERT INTO tenant_media_servers (tenant_id, media_server_id, is_default) VALUES ($1, $2, true)', [tA, server]);
  ta = await newUser(env, authnFactory, { tenantId: tA, email: 'ta@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, ta.userId]);
  mem = await newUser(env, authnFactory, { tenantId: tA, email: 'mem@example.com', nickname: '聴講者' });
});
test.after(async () => {
  await env?.stop();
});
test.beforeEach(() => env.deps.limiter.reset());

const E = (slug, path = '') => `/api/t/demo/e/${slug}${path}`;
async function newEvent(slug, { status = 'published', ...extra } = {}) {
  const r = await ta.client.post('/api/t/demo/admin/events', { slug, title: `大会 ${slug}`, ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (status !== 'draft') await ta.client.patch(`/api/t/demo/admin/events/${r.body.event.id}`, { status });
  return { id: r.body.event.id, trackId: r.body.track.id };
}

test('大会の中身: トラック・演目の作成（中継サーバはトラック → 大会 → テナントの既定）・閲覧と管理の違い', async () => {
  const ev = await newEvent('ev1');
  const t2 = await ta.client.post(E('ev1', '/tracks'), { name: 'サブ' });
  assert.equal(t2.status, 201);
  assert.equal(t2.body.track.slug, 't2');
  assert.equal(t2.body.track.defaultMediaServerId, server); // 自動の振り分け（1 台なのでそれ）
  const p1 = await ta.client.post(E('ev1', '/programs'), { trackId: ev.trackId, title: '一つ目', speakerLabel: '発表者 A', durationMin: 5 });
  assert.equal(p1.status, 201, JSON.stringify(p1.body));
  assert.equal(p1.body.program.mediaServerId, server);
  const p2 = await ta.client.post(E('ev1', '/programs'), { trackId: ev.trackId, title: '二つ目' });
  assert.equal(p2.body.program.sortOrder, 2);
  assert.equal((await ta.client.post(E('ev1', '/programs'), { trackId: ev.trackId, title: '' })).status, 400);
  assert.equal((await ta.client.post(E('ev1', '/programs'), { trackId: ev.trackId, title: 'x', durationMin: 0 })).status, 400);
  await env.su.query("UPDATE programs SET control_memo = '照明を落とす' WHERE id = $1", [p1.body.program.id]);

  // 閲覧（聴講者）: 運用メモ・中継サーバは出さない
  const view = await mem.client.get(E('ev1'));
  assert.equal(view.status, 200);
  assert.deepEqual(view.body.tracks.map((t) => t.slug), ['main', 't2']);
  assert.deepEqual(view.body.programs.map((p) => p.title), ['一つ目', '二つ目']);
  assert.ok(!('controlMemo' in view.body.programs[0]));
  assert.ok(!('mediaServerId' in view.body.programs[0]));
  assert.deepEqual(view.body.viewer, { kind: 'user', nickname: '聴講者' });
  assert.deepEqual(view.body.can, { 'event.participate': true, 'event.manage': false, 'event.operate': false, 'event.moderate': false });
  assert.equal((await mem.client.get(E('ev1', '/manage'))).status, 403);
  // 管理
  const man = await ta.client.get(E('ev1', '/manage'));
  assert.equal(man.body.programs[0].controlMemo, '照明を落とす');
  assert.equal(man.body.programs[0].mediaServerId, server);
  // テナントに中継サーバが無ければ演目を作れない
  const t = await seedTenant(env, 'nosrv', 'NoSrv');
  const a2 = await newUser(env, authnFactory, { tenantId: t, email: 'ns@example.com', nickname: 'サーバなし' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [t, a2.userId]);
  const e2 = await a2.client.post('/api/t/nosrv/admin/events', { slug: 'x1', title: 'x' });
  const none = await a2.client.post('/api/t/nosrv/e/x1/programs', { trackId: e2.body.track.id, title: '演目' });
  assert.equal(none.status, 503);
  assert.equal(none.body.error.code, 'MEDIA_SERVER_UNAVAILABLE');
});

test('大会の情報の変更・トラックの上限と削除の条件・並べ替え', async () => {
  const ev = await newEvent('ev2');
  const u = await ta.client.patch(E('ev2', '/manage'), {
    title: '新しい題名', startsAt: '2026-12-20T10:00:00+09:00', endsAt: '2026-12-20T18:00:00+09:00', timezone: 'Asia/Tokyo',
    settings: { posterNotice: '大会の注意書き', ngWordMode: 'block' },
  });
  assert.equal(u.status, 200, JSON.stringify(u.body));
  assert.equal(u.body.event.title, '新しい題名');
  assert.deepEqual(u.body.event.settings, { posterNotice: '大会の注意書き', ngWordMode: 'block' });
  assert.equal((await mem.client.get(E('ev2'))).body.notice, '大会の注意書き');
  assert.equal((await ta.client.patch(E('ev2', '/manage'), { endsAt: '2026-12-19T00:00:00Z' })).status, 400);
  assert.equal((await ta.client.patch(E('ev2', '/manage'), { timezone: 'Mars/Base' })).status, 400);

  assert.equal((await ta.client.post(E('ev2', '/tracks'), { name: 'x', slug: 'BAD' })).status, 400);
  const ids = [ev.trackId];
  for (let i = 2; i <= 8; i += 1) ids.push((await ta.client.post(E('ev2', '/tracks'), { name: `T${i}` })).body.track.id);
  assert.equal((await ta.client.post(E('ev2', '/tracks'), { name: 'T9' })).status, 409);
  // 演目があるトラックは消せない・空なら消せる
  await ta.client.post(E('ev2', '/programs'), { trackId: ids[1], title: '演目' });
  assert.equal((await ta.client.delete(E('ev2', `/tracks/${ids[1]}`))).status, 409);
  assert.equal((await ta.client.delete(E('ev2', `/tracks/${ids[2]}`))).status, 200);
  const rest = ids.filter((x) => x !== ids[2]);
  assert.equal((await ta.client.put(E('ev2', '/tracks/order'), { ids: [...rest].reverse() })).status, 200);
  assert.equal((await mem.client.get(E('ev2'))).body.tracks[0].id, rest.at(-1));
  assert.equal((await ta.client.put(E('ev2', '/tracks/order'), { ids: rest.slice(1) })).status, 400);
  assert.equal((await ta.client.patch(E('ev2', `/tracks/${ev.trackId}`), { name: '会場 A', slug: 'a' })).body.track.slug, 'a');
  // 最後の 1 つは消せない
  const solo = await newEvent('ev2b');
  assert.equal((await ta.client.delete(E('ev2b', `/tracks/${solo.trackId}`))).status, 409);
});

test('演目の移動（オンエア中は不可）・中継サーバはトラックに付いていく（演目ごとには選べない。07 §4）・削除', async () => {
  const ev = await newEvent('ev3');
  const tr2 = (await ta.client.post(E('ev3', '/tracks'), { name: 'B' })).body.track.id;
  const p = (await ta.client.post(E('ev3', '/programs'), { trackId: ev.trackId, title: '動く演目' })).body.program;
  const moved = await ta.client.patch(E('ev3', `/programs/${p.id}`), { trackId: tr2 });
  assert.equal(moved.body.program.trackId, tr2);
  assert.equal(moved.body.program.sortOrder, 1);
  // オンエア中は別のトラックへ移せない
  await env.su.query('UPDATE tracks SET on_air_program_id = $1 WHERE id = $2', [p.id, tr2]);
  const blocked = await ta.client.patch(E('ev3', `/programs/${p.id}`), { trackId: ev.trackId });
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error.message, /オンエア中/);
  // 中継サーバ: 演目ごとには選べない（作るときも・変えるときも 400）。トラックの中継サーバを変えると、演目も一緒に移る
  const other = (await env.su.query(
    "INSERT INTO media_servers (name, ws_url, api_url, api_key, api_secret_enc) VALUES ('VM2', 'wss://b.example.test', 'https://b.example.test', 'k2', '\\x01') RETURNING id",
  )).rows[0].id;
  const serverOf = async (id) => (await ta.client.get(E('ev3', '/manage'))).body.programs.find((x) => x.id === id).mediaServerId;
  const no = await ta.client.patch(E('ev3', `/programs/${p.id}`), { mediaServerId: other });
  assert.deepEqual([no.status, no.body.error.code, Object.keys(no.body.error.details)], [400, 'VALIDATION_ERROR', ['mediaServerId']]);
  assert.equal((await ta.client.post(E('ev3', '/programs'), { trackId: tr2, title: '指定つき', mediaServerId: server })).status, 400);
  // 許可されていないサーバは、トラックにも選べない
  assert.equal((await ta.client.patch(E('ev3', `/tracks/${tr2}`), { defaultMediaServerId: other })).status, 409);
  assert.equal(await serverOf(p.id), server);
  await env.su.query('INSERT INTO tenant_media_servers (tenant_id, media_server_id) VALUES ($1, $2)', [tA, other]);
  // 配信中でも移る（断らない。前のサーバから発表者を外すところは test/media/live.test.js）
  liveIds.add(p.id);
  const sw = await ta.client.patch(E('ev3', `/tracks/${tr2}`), { defaultMediaServerId: other });
  liveIds.delete(p.id);
  assert.deepEqual([sw.status, sw.body.moved, sw.body.warnings], [200, 1, []]);
  assert.equal(await serverOf(p.id), other);
  // ほかのトラックへ移した演目は、移した先のトラックの中継サーバへ移る。作った演目は、トラックの中継サーバに載る
  const q2 = (await ta.client.post(E('ev3', '/programs'), { trackId: tr2, title: 'もう 1 つ' })).body.program;
  assert.equal(q2.mediaServerId, other);
  const first = (await ta.client.get(E('ev3', '/manage'))).body.tracks.find((t) => t.id === ev.trackId);
  const firstServer = first.defaultMediaServerId || server;
  assert.equal((await ta.client.patch(E('ev3', `/programs/${q2.id}`), { trackId: ev.trackId })).body.program.mediaServerId, firstServer);
  assert.equal((await ta.client.patch(E('ev3', `/programs/${q2.id}`), { trackId: tr2 })).body.program.mediaServerId, other);
  assert.equal((await ta.client.delete(E('ev3', `/programs/${q2.id}`))).status, 200);
  assert.equal((await ta.client.patch(E('ev3', `/programs/${p.id}`), { status: 'closed', title: '受付終了' })).body.program.status, 'closed');
  // 別の大会のトラックへは移せない
  const ev4 = await newEvent('ev3b');
  assert.equal((await ta.client.patch(E('ev3', `/programs/${p.id}`), { trackId: ev4.trackId })).status, 409);
  assert.equal((await ta.client.delete(E('ev3', `/programs/${p.id}`))).status, 200);
  assert.equal((await env.su.query('SELECT on_air_program_id FROM tracks WHERE id = $1', [tr2])).rows[0].on_air_program_id, null);
  assert.equal((await ta.client.delete(E('ev3', `/programs/${p.id}`))).status, 404);
});

test('発表者: メンバー検索（メールは一部を伏せる）→ 指名 → 自分の発表 → 解除', async () => {
  const ev = await newEvent('ev5', { status: 'draft' });
  const p = (await ta.client.post(E('ev5', '/programs'), { trackId: ev.trackId, title: '発表' })).body.program;
  const pr = await newUser(env, authnFactory, { tenantId: tA, email: 'speaker@example.com', nickname: 'スピーカー' });
  const found = await ta.client.get(E('ev5', '/member-search?q=スピ'));
  assert.deepEqual(found.body.members, [{ userId: pr.userId, nickname: 'スピーカー', email: 's***@example.com' }]);
  // メールは完全一致だけ（前方一致で探せると、伏せたメールを 1 文字ずつ復元できる。01 V2-NFR-05）
  assert.deepEqual((await ta.client.get(E('ev5', '/member-search?q=speaker'))).body.members, []);
  assert.deepEqual((await ta.client.get(E('ev5', `/member-search?q=${encodeURIComponent('Speaker@Example.com')}`))).body.members.map((m) => m.userId), [pr.userId]);
  assert.equal((await mem.client.get(E('ev5', '/member-search?q=a'))).status, 404); // 下書きは見えない
  // 語が空なら、有効なメンバーの全員（一覧から選ぶ画面のため。2026-12-02）。メールは伏せたまま・ニックネームの順・続きなし
  const all = await ta.client.get(E('ev5', '/member-search'));
  assert.equal(all.body.more, false);
  const names = all.body.members.map((m) => m.nickname);
  assert.ok(['スピーカー', '管理者', '聴講者'].every((n) => names.includes(n)), names.join());
  assert.deepEqual(names, [...names].sort(), 'ニックネームの順');
  assert.ok(all.body.members.every((m) => /^.\*\*\*@/.test(m.email)), 'メールは一部を伏せる');
  assert.deepEqual((await ta.client.get(E('ev5', '/member-search?q='))).body, all.body);
  // 取り切れないときは more（画面は、打った文字でサーバに探させる）
  const { searchMembers } = require('../../src/domain/members');
  const few = await searchMembers((t, p) => env.su.query(t, p), '', { limit: 2 });
  assert.deepEqual([few.members.length, few.more], [2, true]);

  assert.equal((await pr.client.get(E('ev5'))).status, 404);
  assert.equal((await ta.client.post(E('ev5', `/programs/${p.id}/presenters`), { userId: pr.userId })).status, 201);
  assert.equal((await ta.client.post(E('ev5', `/programs/${p.id}/presenters`), { userId: pr.userId })).body.added, false);
  // 発表者は、下書きでも自分の演目がある大会を見られる
  assert.equal((await pr.client.get(E('ev5'))).status, 200);
  const mine = await pr.client.get('/api/t/demo/my-programs');
  assert.deepEqual(mine.body.programs.map((x) => [x.title, x.presentUrl]), [['発表', `/t/demo/ev5/p/${p.id}/present`]]);
  assert.equal((await env.client().get(E('ev5', '/manage'))).status, 401);
  // 有効なメンバーでない人は指名できない
  const pend = await newUser(env, authnFactory, { tenantId: tA, email: 'pend5@example.com', nickname: '申請中', approvalMode: 'manual' });
  assert.equal((await ta.client.post(E('ev5', `/programs/${p.id}/presenters`), { userId: pend.userId })).status, 409);
  // 一覧にも出ない（有効なメンバーだけ）
  assert.ok(!(await ta.client.get(E('ev5', '/member-search'))).body.members.some((m) => m.userId === pend.userId));
  assert.equal((await ta.client.delete(E('ev5', `/programs/${p.id}/presenters/${pr.userId}`))).body.removed, true);
  assert.equal((await pr.client.get(E('ev5'))).status, 404);
});

test('メンバーの一覧を取れるのは管理者だけ（実際の API に、それぞれの立場で送る）: 一般のメンバー・発表者・別の大会の大会管理者・承認待ち・ゲスト・別のテナント・未ログインには返さない', async () => {
  // 公開中の大会（下書きだと「大会が見えない」の 404 になり、一覧の権限を確かめたことにならない）
  const ev = await newEvent('ev-lookup');
  const other = await newEvent('ev-lookup-other');
  const p = (await ta.client.post(E('ev-lookup', '/programs'), { trackId: ev.trackId, title: '発表' })).body.program;
  const add = async (email, nickname, opts = {}) => newUser(env, authnFactory, { tenantId: tA, email, nickname, ...opts });
  const ea = await add('ea-lookup@example.com', '大会管理者L');
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role, event_id) VALUES ($1, $2, 'event_admin', $3)", [tA, ea.userId, ev.id]);
  const eaOther = await add('ea-other@example.com', '別大会の管理者L');
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role, event_id) VALUES ($1, $2, 'event_admin', $3)", [tA, eaOther.userId, other.id]);
  const pr = await add('pr-lookup@example.com', '発表者L');
  assert.equal((await ta.client.post(E('ev-lookup', `/programs/${p.id}/presenters`), { userId: pr.userId })).status, 201);
  const pend = await add('pend-lookup@example.com', '承認待ちL', { approvalMode: 'manual' });
  const tB = await seedTenant(env, 'lookup-b', 'B');
  const outsider = await newUser(env, authnFactory, { tenantId: tB, email: 'out-lookup@example.com', nickname: '別テナントの管理者L' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tB, outsider.userId]);
  const { token } = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.id });
  const guest = env.client();
  assert.equal((await guest.post(`/api/guest-links/${token}/join`, { nickname: 'ゲストL', acceptTerms: true })).status, 201);
  assert.equal((await guest.get(E('ev-lookup'))).status, 200, 'ゲストは大会そのものは見える');
  assert.equal((await mem.client.get(E('ev-lookup'))).status, 200, '一般のメンバーも大会そのものは見える');

  // 1) 発表者を選ぶ一覧（GET …/e/{event}/member-search）。語なし（全員）・語ありの両方
  const lookup = async (client, q = '') => client.get(E('ev-lookup', `/member-search${q}`));
  for (const q of ['', '?q=', `?q=${encodeURIComponent('管理')}`, '?q=ta%40example.com']) {
    for (const [who, client, status] of [
      ['一般のメンバー', mem.client, 403], ['発表者', pr.client, 403], ['別の大会の大会管理者', eaOther.client, 403],
      ['承認待ち', pend.client, 403], ['ゲスト', guest, 404], ['別のテナントの管理者', outsider.client, 404], ['未ログイン', env.client(), 401],
    ]) {
      const r = await lookup(client, q);
      assert.equal(r.status, status, `${who} ${q}`);
      assert.ok(!('members' in r.body) && !JSON.stringify(r.body).includes('@'), `${who} には一覧もメールも返さない`);
    }
  }
  // 取れる人: テナント管理者と、その大会の大会管理者（メールは伏せたまま）
  for (const client of [ta.client, ea.client]) {
    const r = await lookup(client);
    assert.equal(r.status, 200);
    assert.ok(r.body.members.length >= 4 && r.body.members.every((m) => /^.\*\*\*@/.test(m.email)));
  }
  // 指名そのものも、一般のメンバーにはできない（一覧を見ずに ID を直に送っても）
  assert.equal((await mem.client.post(E('ev-lookup', `/programs/${p.id}/presenters`), { userId: mem.userId })).status, 403);

  // 2) 大会管理者を選ぶ一覧（テナント管理の GET …/admin/members。メールは伏せない）: テナント管理者だけ
  for (const [who, client, status] of [
    ['一般のメンバー', mem.client, 403], ['発表者', pr.client, 403], ['大会管理者', ea.client, 403],
    ['承認待ち', pend.client, 403], ['ゲスト', guest, 404], ['別のテナントの管理者', outsider.client, 404], ['未ログイン', env.client(), 401],
  ]) {
    const r = await client.get('/api/t/demo/admin/members');
    assert.equal(r.status, status, who);
    assert.ok(!('members' in r.body) && !JSON.stringify(r.body).includes('@'), `${who} には一覧を返さない`);
  }
  assert.equal((await ta.client.get('/api/t/demo/admin/members')).status, 200);

  // 3) テナント管理者を選ぶ一覧（サーバ管理の GET /api/sys/users。全テナントのアカウント）: サーバ管理者だけ（テナント管理者にも返さない）
  for (const [who, client, status] of [
    ['テナント管理者', ta.client, 403], ['大会管理者', ea.client, 403], ['一般のメンバー', mem.client, 403],
    ['ゲスト', guest, 403], ['未ログイン', env.client(), 401],
  ]) {
    const r = await client.get('/api/sys/users');
    assert.equal(r.status, status, who);
    assert.ok(!('users' in r.body) && !JSON.stringify(r.body).includes('@'), `${who} には一覧を返さない`);
  }
});

test('ポータル: テナントのホーム・大会の一覧（下書きは見られる人だけ）・ゲスト', async () => {
  await newEvent('past1', { status: 'archived' });
  await newEvent('draft1', { status: 'draft' });
  await newEvent('soon1', { startsAt: new Date(Date.now() + 86400_000).toISOString() });
  const home = await mem.client.get('/api/t/demo');
  assert.deepEqual(home.body.tenant, { slug: 'demo', name: 'Demo' });
  assert.deepEqual(home.body.permissions, ['tenant.view']);
  assert.ok(!('pendingCount' in home.body));
  assert.equal(typeof (await ta.client.get('/api/t/demo')).body.pendingCount, 'number');
  const list = await mem.client.get('/api/t/demo/events');
  const slugs = (k) => list.body[k].map((e) => e.slug);
  assert.ok(slugs('past').includes('past1'));
  assert.ok(slugs('upcoming').includes('soon1'));
  assert.ok(slugs('current').includes('ev1'));
  assert.ok(![...slugs('current'), ...slugs('upcoming'), ...slugs('past')].includes('draft1'));
  const adminList = await ta.client.get('/api/t/demo/events');
  assert.ok(adminList.body.upcoming.some((e) => e.slug === 'draft1' && e.status === 'draft'));
  assert.equal(list.body.current.find((e) => e.slug === 'ev1').url, '/t/demo/ev1');

  // ゲスト: 自分の大会だけ。テナントのホームは見えない
  const ev = (await env.su.query("SELECT id FROM events WHERE slug = 'ev1'")).rows[0].id;
  const { token } = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev });
  const g = env.client();
  await g.post(`/api/guest-links/${token}/join`, { nickname: 'ゲスト', acceptTerms: true });
  const gv = await g.get(E('ev1'));
  assert.equal(gv.status, 200);
  assert.deepEqual(gv.body.viewer, { kind: 'guest', nickname: 'ゲスト' });
  assert.equal(gv.body.can['event.participate'], true);
  assert.equal((await g.get('/api/t/demo')).status, 404); // ゲストにテナントのホームは見えない（04 §9）
  assert.equal((await g.get(E('ev2'))).status, 404);
});

test('会場 QR のリンク（自大会のゲストリンクだけ）・大会の NG 語（モデレーション）・大会の削除', async () => {
  const ev = await newEvent('ev6');
  const evOther = await newEvent('ev6b');
  const mine = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.id });
  const theirs = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: evOther.id });
  assert.equal((await ta.client.put(E('ev6', '/qr-link'), { guestLinkId: mine.link.id })).status, 200);
  assert.equal((await ta.client.get(E('ev6', '/manage'))).body.event.qrGuestLinkId, mine.link.id);
  assert.equal((await ta.client.put(E('ev6', '/qr-link'), { guestLinkId: theirs.link.id })).status, 409);
  assert.equal((await ta.client.put(E('ev6', '/qr-link'), { guestLinkId: null })).status, 200);
  assert.equal((await mem.client.put(E('ev6', '/qr-link'), { guestLinkId: null })).status, 403);

  const w = await ta.client.post(E('ev6', '/ng-words'), { word: 'NG' });
  assert.equal(w.status, 201);
  assert.deepEqual((await ta.client.get(E('ev6', '/ng-words'))).body.ngWords.map((x) => x.word), ['NG']);
  assert.deepEqual((await ta.client.get(E('ev6b', '/ng-words'))).body.ngWords, []);
  assert.equal((await mem.client.get(E('ev6', '/ng-words'))).status, 403);
  assert.equal((await ta.client.delete(E('ev6b', `/ng-words/${w.body.ngWord.id}`))).status, 404); // 別の大会の語
  assert.equal((await ta.client.delete(E('ev6', `/ng-words/${w.body.ngWord.id}`))).status, 200);

  assert.equal((await ta.client.delete(`/api/t/demo/admin/events/${ev.id}`)).status, 200);
  assert.equal((await mem.client.get(E('ev6'))).status, 404);
  const actions = (await env.su.query("SELECT action FROM audit_logs WHERE actor_id = $1 AND action IN ('ng_word.add', 'ng_word.remove', 'event.delete') ORDER BY id", [ta.userId])).rows;
  assert.deepEqual(actions.map((x) => x.action).slice(-3), ['ng_word.add', 'ng_word.remove', 'event.delete']);
});

test('管理用の取得: 使える中継サーバ（同時配信の見込みと目安）・この大会のゲストリンク。目安を超える割当は警告だけ（拒否しない）', async () => {
  const ev = await newEvent('ev7');
  await env.su.query('UPDATE media_servers SET max_live_programs = 1 WHERE id = $1', [server]);
  await env.media.reload();
  try {
    // 自動の振り分けは別のサーバを選びうるので、どちらのトラックにも同じサーバを決めておく（演目はトラックの中継サーバに載る）
    assert.equal((await ta.client.patch(E('ev7', `/tracks/${ev.trackId}`), { defaultMediaServerId: server })).status, 200);
    const p1 = await ta.client.post(E('ev7', '/programs'), { trackId: ev.trackId, title: 'A' });
    assert.deepEqual(p1.body.warnings, []);
    const t2 = (await ta.client.post(E('ev7', '/tracks'), { name: 'B' })).body.track.id;
    assert.equal((await ta.client.patch(E('ev7', `/tracks/${t2}`), { defaultMediaServerId: server })).status, 200);
    // 2 つ目のトラックにも同じサーバ → 同時に 2 件の見込み（目安 1）。作成はでき、警告が付く
    const p2 = await ta.client.post(E('ev7', '/programs'), { trackId: t2, title: 'B' });
    assert.equal(p2.status, 201);
    assert.deepEqual(p2.body.warnings.map((w) => [w.code, w.mediaServerId, w.planned, w.max]), [['MEDIA_SERVER_BUSY', server, 2, 1]]);
    assert.match(p2.body.warnings[0].message, /同時に 2 件/);
    const man = await ta.client.get(E('ev7', '/manage'));
    const s = man.body.mediaServers.find((x) => x.id === server);
    assert.deepEqual([s.name, s.isDefault, s.planned, s.maxLivePrograms, s.over], ['VM1', true, 2, 1, true]);
    // 題名だけの変更は確かめない。同じトラックへ移すと見込みが減る
    assert.deepEqual((await ta.client.patch(E('ev7', `/programs/${p2.body.program.id}`), { title: 'B2' })).body.warnings, []);
    assert.deepEqual((await ta.client.patch(E('ev7', `/programs/${p2.body.program.id}`), { trackId: ev.trackId })).body.warnings, []);
    assert.equal((await ta.client.get(E('ev7', '/manage'))).body.mediaServers.find((x) => x.id === server).over, false);
    // ゲストリンク（会場 QR の選択用。URL・トークンは出さない）
    const gl = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.id, label: '会場' });
    const links = (await ta.client.get(E('ev7', '/manage'))).body.guestLinks;
    assert.deepEqual(links.map((l) => [l.id, l.label, l.usable]), [[gl.link.id, '会場', true]]);
    assert.ok(!JSON.stringify(links).includes('/g/'));
    // 大会の情報の変更の応答も同じ形
    const patched = await ta.client.patch(E('ev7', '/manage'), { title: '大会 ev7 改' });
    assert.equal(patched.body.event.title, '大会 ev7 改');
    assert.ok(Array.isArray(patched.body.mediaServers) && Array.isArray(patched.body.guestLinks));
  } finally {
    await env.su.query('UPDATE media_servers SET max_live_programs = NULL WHERE id = $1', [server]);
    await env.media.reload();
  }
});

test('v1 から戻したもの（2026-12-01）: 管理用の取得の演目ごとのコメントの数（表示中だけ）・閲覧のサイト名・組み込みの注意書き', async () => {
  const ev = await newEvent('ev8');
  const a = (await ta.client.post(E('ev8', '/programs'), { trackId: ev.trackId, title: 'A' })).body.program.id;
  await ta.client.post(E('ev8', '/programs'), { trackId: ev.trackId, title: 'B' });
  for (const status of ['visible', 'visible', 'hidden']) {
    await env.su.query(
      "INSERT INTO comments (tenant_id, event_id, program_id, display_name, body, status) VALUES ($1, $2, $3, '名前', '本文', $4)",
      [tA, ev.id, a, status],
    );
  }
  // 演目ごとの表示中のコメントの数（v1 の部屋の一覧の「コメント数」と同じ。非表示は数えない・無ければ 0）
  const man = await ta.client.get(E('ev8', '/manage'));
  assert.deepEqual(man.body.programs.map((p) => [p.title, p.commentCount]), [['A', 2], ['B', 0]]);
  const view = await mem.client.get(E('ev8'));
  assert.ok(!('commentCount' in view.body.programs[0]), '閲覧には出さない');
  // 注意書き: 大会・テナント・サーバのどれも決めていなければ組み込みの既定（v1 の文言）
  assert.equal(view.body.notice, DEFAULT_POSTER_NOTICE);
  assert.match(view.body.notice, /^投稿の前にお読みください。\n・誹謗中傷/);
  // 空にしてあれば空のまま（出さない）
  await ta.client.patch(E('ev8', '/manage'), { settings: { posterNotice: '' } });
  assert.equal((await mem.client.get(E('ev8'))).body.notice, '');
  // サイト名（サーバの設定。参加者の画面の題名に使う）。決めていなければ null
  assert.equal(view.body.siteTitle, null);
  await env.su.query(`INSERT INTO server_settings (key, value) VALUES ('site_title', '"LT の集い"')`);
  try {
    assert.equal((await mem.client.get(E('ev8'))).body.siteTitle, 'LT の集い');
    // ゲストにも
    const { token } = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.id });
    const g = env.client();
    await g.post(`/api/guest-links/${token}/join`, { nickname: 'ゲスト', acceptTerms: true });
    assert.equal((await g.get(E('ev8'))).body.siteTitle, 'LT の集い');
  } finally {
    await env.su.query("DELETE FROM server_settings WHERE key = 'site_title'");
  }
});
