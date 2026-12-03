'use strict';

// コメントの印（発表者・運営・ゲスト）。仕様: doc/v2/09_portal_pwa.md §7.13
//   印は保存せず、コメントを画面へ送るたびに、その時点の役割と設定（大会 → テナント → 付けない）から決める。
//   発表者はその演目の発表者だけ。当てはまるものが複数なら 発表者 → 運営 の順で、有効な最初のもの。

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask, GID } = require('../helpers/socket');
const { openPage, until, click } = require('../helpers/ui');
const { createGuestLink } = require('../../src/auth/guests');
const { publicComment } = require('../../src/domain/comments');
const { mergeSettings, settingsOf, effectiveCommentBadges } = require('../../src/domain/tenants');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
let env;
let tA;
let ev; //   大会 lt1。演目 P1 = ev.programId
let p2; //   同じ大会の別の演目
let evB; //  同じテナントの別の大会
let ta; //   テナント管理者
let ea; //   大会 lt1 の大会管理者
let pres; // P1 の発表者
let both; // P2 の発表者で、大会 lt1 の大会管理者でもある
let eaB; //  別の大会 lt-b の大会管理者（lt1 では、ただのメンバー）
let mem; //  メンバー
let guest; // ゲスト
const sock = new Map();

const ALL_ON = { presenter: true, staff: true, guest: true };
const ALL_OFF = { presenter: false, staff: false, guest: false };
const setTenant = async (commentBadges) => {
  const r = await ta.client.patch('/api/t/demo/admin/settings', { commentBadges });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
const setEvent = async (commentBadges) => {
  const r = await ta.client.patch('/api/t/demo/e/lt1/manage', { settings: { commentBadges } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
/** 投稿して、応答のコメントの印を返す */
const post = async (who, programId, body) => {
  env.realtime.ctx.postBuckets.reset();
  const r = await ask(sock.get(who), 'comment:create', { programId, body });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.comment.badge;
};
/** 演目に入り直して、本文 → 印 の対応を返す */
const badgesIn = async (programId, who = mem) => {
  env.realtime.ctx.joinBuckets.reset();
  const r = await ask(sock.get(who), 'program:join', { programId });
  assert.equal(r.ok, true, JSON.stringify(r));
  return Object.fromEntries(r.comments.map((c) => [c.body, c.badge]));
};

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  await env.su.query("UPDATE programs SET title = '一番目' WHERE id = $1", [ev.programId]);
  p2 = (await env.su.query(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, '二番目', $4, 2) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  )).rows[0].id;
  evB = await seedEvent(env, tA, { slug: 'lt-b', title: '別の大会' });
  const user = (email, nickname) => newUser(env, authnFactory, { tenantId: tA, email, nickname });
  const role = (u, r, extra = {}) => env.su.query(
    'INSERT INTO role_assignments (tenant_id, user_id, role, event_id, program_id) VALUES ($1, $2, $3, $4, $5)',
    [tA, u.userId, r, extra.eventId || null, extra.programId || null],
  );
  ta = await user('ta@example.com', 'テナント管理者');
  await role(ta, 'tenant_admin');
  ea = await user('ea@example.com', '大会管理者');
  await role(ea, 'event_admin', { eventId: ev.eventId });
  pres = await user('pres@example.com', '発表する人');
  await role(pres, 'presenter', { eventId: ev.eventId, programId: ev.programId });
  both = await user('both@example.com', '運営で発表もする人');
  await role(both, 'event_admin', { eventId: ev.eventId });
  await role(both, 'presenter', { eventId: ev.eventId, programId: p2 });
  eaB = await user('eab@example.com', '別の大会の管理者');
  await role(eaB, 'event_admin', { eventId: evB.eventId });
  mem = await user('mem@example.com', 'メンバー');
  const { token } = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId });
  guest = { client: env.client() };
  // ゲストは、発表者と同じ名前を名乗れる（ニックネームは重複できる）
  assert.equal((await guest.client.post(`/api/guest-links/${token}/join`, { nickname: '発表する人', acceptTerms: true })).status, 201);
  assert.ok(guest.client.cookie(GID));
  for (const u of [ta, ea, pres, both, eaB, mem, guest]) sock.set(u, await socketOf(env, u.client, sockets));
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

test('設定の読み方: 決めていない種類は「付けない」。大会は種類ごとに、決めていればその値・無ければテナントの値', () => {
  assert.deepEqual(settingsOf({}).commentBadges, ALL_OFF);
  assert.deepEqual(settingsOf({ commentBadges: { presenter: true, staff: 'yes', other: true } }).commentBadges, { presenter: true, staff: false, guest: false });
  assert.deepEqual(settingsOf({ commentBadges: ['presenter'] }).commentBadges, ALL_OFF);
  assert.deepEqual(effectiveCommentBadges(null, null), ALL_OFF);
  assert.deepEqual(effectiveCommentBadges({}, { commentBadges: { presenter: true, guest: true } }), { presenter: true, staff: false, guest: true });
  assert.deepEqual(effectiveCommentBadges({ commentBadges: { presenter: false, staff: true } }, { commentBadges: { presenter: true, guest: true } }),
    { presenter: false, staff: true, guest: true });
});

test('設定の確かめ: 種類ごとに true/false（大会は null で「テナントに従う」）。形の違うもの・知らない種類は断る', () => {
  const bad = (raw, patch, opts) => assert.throws(() => mergeSettings(raw, patch, opts), (e) => e.status === 400 || e.code === 'VALIDATION');
  // テナント: 送った種類だけ変える
  assert.deepEqual(mergeSettings({}, { commentBadges: { presenter: true } }).commentBadges, { presenter: true });
  assert.deepEqual(mergeSettings({ commentBadges: { presenter: true } }, { commentBadges: { staff: true, presenter: false } }).commentBadges,
    { presenter: false, staff: true });
  bad({}, { commentBadges: { presenter: 'on' } });
  bad({}, { commentBadges: { presenter: null } }); // テナントに「従う先」は無い
  bad({}, { commentBadges: null });
  bad({}, { commentBadges: [true] });
  bad({}, { commentBadges: { owner: true } });
  // 大会: null でその種類を「テナントに従う」に戻す。全部戻れば、キーごと消える
  const ev1 = mergeSettings({}, { commentBadges: { presenter: true, guest: false } }, { scope: 'event' });
  assert.deepEqual(ev1.commentBadges, { presenter: true, guest: false });
  assert.deepEqual(mergeSettings(ev1, { commentBadges: { presenter: null } }, { scope: 'event' }).commentBadges, { guest: false });
  assert.equal('commentBadges' in mergeSettings(ev1, { commentBadges: { presenter: null, guest: null } }, { scope: 'event' }), false);
  assert.equal('commentBadges' in mergeSettings(ev1, { commentBadges: null }, { scope: 'event' }), false);
  bad({}, { commentBadges: { staff: 1 } }, { scope: 'event' });
  // ほかの設定を変えても、印の設定は残る。保存してあった形の違う値は、書き直すときに落とす
  assert.deepEqual(mergeSettings({ commentBadges: { presenter: true } }, { viewerVideo: false }).commentBadges, { presenter: true });
  assert.deepEqual(mergeSettings({ commentBadges: { presenter: true, junk: 1, staff: 'x' } }, { commentBadges: { guest: true } }).commentBadges,
    { presenter: true, guest: true });
});

test('画面へ送る形: badge は 3 種類か null だけ（行に付いていなければ null）。役割の中身は送らない', () => {
  const row = { id: 'c1', program_id: 'p', event_id: 'e', display_name: '名前', body: '本文', status: 'visible', edited: false, author_user_id: 'u1' };
  assert.equal(publicComment(row).badge, null);
  assert.equal(publicComment({ ...row, badge: 'presenter' }).badge, 'presenter');
  assert.equal(publicComment({ ...row, badge: 'tenant_admin' }).badge, null);
  assert.deepEqual(Object.keys(publicComment({ ...row, badge: 'staff' })).sort(),
    ['author', 'badge', 'body', 'createdAt', 'displayName', 'edited', 'id', 'programId', 'reactions', 'status', 'updatedAt']);
});

test('既定（どれも付けない）: 誰のコメントにも印は付かない', async () => {
  assert.equal(await post(pres, ev.programId, '発表者の声（既定）'), null);
  assert.equal(await post(ta, ev.programId, 'テナント管理者の声（既定）'), null);
  assert.equal(await post(guest, ev.programId, 'ゲストの声（既定）'), null);
  assert.deepEqual(Object.values(await badgesIn(ev.programId)), [null, null, null]);
  assert.deepEqual((await ta.client.get('/api/t/demo/admin/settings')).body.settings.commentBadges, ALL_OFF);
});

test('テナントで 3 種類とも付ける: 発表者は自分の演目でだけ・運営は大会管理者とテナント管理者・ゲスト。過去のコメントにも付く', async () => {
  await setTenant(ALL_ON);
  // 設定を変える前のコメントにも付く（印は保存せず、送るたびに決める）
  assert.deepEqual(await badgesIn(ev.programId), { '発表者の声（既定）': 'presenter', 'テナント管理者の声（既定）': 'staff', 'ゲストの声（既定）': 'guest' });
  // 発表者: 自分の演目（P1）では「発表者」、ほかの人の演目（P2）では印なし
  assert.equal(await post(pres, ev.programId, '自分の演目で'), 'presenter');
  assert.equal(await post(pres, p2, 'ほかの人の演目で'), null);
  // 運営
  assert.equal(await post(ea, ev.programId, '大会管理者の声'), 'staff');
  assert.equal(await post(ta, p2, 'テナント管理者の声'), 'staff');
  // 運営でもある発表者: 自分の演目では「発表者」、ほかの演目では「運営」
  assert.equal(await post(both, p2, '運営だが、自分の演目'), 'presenter');
  assert.equal(await post(both, ev.programId, '運営として'), 'staff');
  // 別の大会の管理者は、この大会ではただのメンバー
  assert.equal(await post(eaB, ev.programId, '別の大会の管理者の声'), null);
  assert.equal(await post(mem, ev.programId, 'メンバーの声'), null);
  // ゲストは、発表者と同じ名前を名乗っていても「ゲスト」
  assert.equal(await post(guest, ev.programId, '発表者になりすます'), 'guest');
  const list = await badgesIn(p2, guest);
  assert.deepEqual(list, { 'ほかの人の演目で': null, 'テナント管理者の声': 'staff', '運営だが、自分の演目': 'presenter' });
});

test('大会の上書き: 種類ごとに付ける・付けない・テナントに従う。発表者の印が無効なら、運営でもある発表者は「運営」', async () => {
  await setEvent({ presenter: false });
  assert.equal(await post(pres, ev.programId, '発表者の印は無効'), null);
  assert.equal(await post(both, p2, '発表者の印は無効・運営は有効'), 'staff');
  assert.equal(await post(guest, ev.programId, 'ゲストはテナントに従う'), 'guest');
  await setEvent({ staff: false, guest: false });
  assert.deepEqual([await post(ta, ev.programId, '全部無効 1'), await post(guest, ev.programId, '全部無効 2'), await post(both, p2, '全部無効 3')], [null, null, null]);
  assert.ok(Object.values(await badgesIn(ev.programId)).every((b) => b === null), '過去のコメントの印も消える');
  // テナントは付けない・大会だけ付ける
  await setTenant(ALL_OFF);
  await setEvent({ presenter: true, staff: null, guest: null });
  assert.equal(await post(pres, ev.programId, '大会だけ有効'), 'presenter');
  assert.equal(await post(ta, ev.programId, 'テナントに従って無効'), null);
  const manage = (await ta.client.get('/api/t/demo/e/lt1/manage')).body;
  assert.deepEqual(manage.event.settings.commentBadges, { presenter: true });
  assert.deepEqual(manage.tenantCommentBadges, ALL_OFF);
  // 断る形
  assert.equal((await ta.client.patch('/api/t/demo/e/lt1/manage', { settings: { commentBadges: { presenter: 'yes' } } })).status, 400);
  assert.equal((await ta.client.patch('/api/t/demo/admin/settings', { commentBadges: { guest: null } })).status, 400);
  // 元に戻す（以後の試験はテナントで 3 種類とも付ける）
  await setEvent(null);
  await setTenant(ALL_ON);
});

test('指名を外すと、過去のコメントの印も外れる。退会した人のコメントには付かない', async () => {
  const tmp = await newUser(env, authnFactory, { tenantId: tA, email: 'tmp@example.com', nickname: '一時の発表者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role, event_id, program_id) VALUES ($1, $2, 'presenter', $3, $4)",
    [tA, tmp.userId, ev.eventId, p2]);
  sock.set(tmp, await socketOf(env, tmp.client, sockets));
  assert.equal(await post(tmp, p2, '指名されている間'), 'presenter');
  await env.su.query("DELETE FROM role_assignments WHERE user_id = $1 AND role = 'presenter'", [tmp.userId]);
  assert.equal((await badgesIn(p2))['指名されている間'], null);
  // 退会（投稿者の ID が空になる）
  assert.equal((await badgesIn(p2))['テナント管理者の声'], 'staff');
  await env.su.query("UPDATE comments SET author_user_id = NULL WHERE body = 'テナント管理者の声'");
  assert.equal((await badgesIn(p2))['テナント管理者の声'], null);
});

test('ほかの経路でも同じ印: 編集の応答・モデレーションの一覧・非表示と再表示・投影', async () => {
  const made = await ask(sock.get(pres), 'comment:create', { programId: ev.programId, body: '投影するコメント' });
  const id = made.comment.id;
  env.realtime.ctx.editBuckets.reset();
  const edited = await ask(sock.get(pres), 'comment:edit', { commentId: id, body: '投影するコメント（直した）' });
  assert.deepEqual([edited.ok, edited.comment.badge], [true, 'presenter']);
  const mod = await ea.client.get(`/api/t/demo/e/lt1/programs/${ev.programId}/comments?all=1`);
  assert.equal(mod.status, 200);
  assert.equal(mod.body.comments.find((c) => c.id === id).badge, 'presenter');
  assert.equal(mod.body.comments.find((c) => c.body === '発表者になりすます').badge, 'guest');
  const hidden = await ea.client.post(`/api/t/demo/e/lt1/comments/${id}/hide`);
  assert.deepEqual([hidden.status, hidden.body.comment.badge], [200, 'presenter']);
  assert.equal((await ea.client.post(`/api/t/demo/e/lt1/comments/${id}/unhide`)).body.comment.badge, 'presenter');
  const pin = await ea.client.post(`/api/t/demo/e/lt1/programs/${ev.programId}/projection`, { kind: 'pin', commentId: id });
  assert.equal(pin.status, 200, JSON.stringify(pin.body));
  assert.equal(pin.body.projection.comment.badge, 'presenter');
  assert.equal((await ask(sock.get(mem), 'program:join', { programId: ev.programId })).projection.comment.badge, 'presenter');
  await ea.client.post(`/api/t/demo/e/lt1/programs/${ev.programId}/projection`, { kind: 'none' });
});

// ---------- 画面 ----------
test('画面（視聴）: 名前の横に「発表者」「運営」「ゲスト」の札が出る。印の無いコメントには出ない', async () => {
  const op = sock.get(ta);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const page = await openPage(env, mem.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js' });
  try {
    const itemOf = (body) => page.$$('#w-feed .msg').find((n) => n.querySelector('.bubble').textContent === body);
    await until(() => itemOf('メンバーの声'), { msg: 'コメント' });
    const badge = (body) => {
      const b = itemOf(body).querySelector('.meta .c-badge');
      return b ? [b.textContent, b.className] : null;
    };
    assert.deepEqual(badge('自分の演目で'), ['発表者', 'c-badge c-badge-presenter']);
    assert.deepEqual(badge('大会管理者の声'), ['運営', 'c-badge c-badge-staff']);
    assert.deepEqual(badge('発表者になりすます'), ['ゲスト', 'c-badge c-badge-guest']);
    assert.equal(badge('メンバーの声'), null);
    // 名前はそのまま（札は名前の要素の外）
    assert.equal(itemOf('発表者になりすます').querySelector('.meta .name').textContent, '発表する人');
    // 新しく届いたコメントにも付く
    await ask(sock.get(pres), 'comment:create', { programId: ev.programId, body: 'いま届いた発表者の声' });
    await until(() => itemOf('いま届いた発表者の声'), { msg: '届いたコメント' });
    assert.deepEqual(badge('いま届いた発表者の声'), ['発表者', 'c-badge c-badge-presenter']);
  } finally {
    page.close();
  }
});

test('画面（テナント管理・大会の管理）: 種類ごとの欄で設定する。大会は「テナントに従う（いまは…）」を選べる', async () => {
  await setTenant({ presenter: true, staff: false, guest: true });
  let page = await openPage(env, ta.client, '/t/demo/admin#settings', { html: 'tenant-admin.html', script: 'tenant-admin.js' });
  try {
    await until(() => page.$('#ta-set-badge-presenter').value === 'on', { msg: 'テナントの設定' });
    assert.deepEqual(['presenter', 'staff', 'guest'].map((k) => page.$(`#ta-set-badge-${k}`).value), ['on', 'off', 'on']);
    const staff = page.$('#ta-set-badge-staff');
    staff.value = 'on';
    staff.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    staff.dispatchEvent(new page.window.Event('input', { bubbles: true }));
    const save = await until(() => page.$$('.save-bar button').find((b) => b.textContent === '保存' && !b.disabled), { msg: '保存の帯' });
    click(page, save);
    await until(async () => (await ta.client.get('/api/t/demo/admin/settings')).body.settings.commentBadges.staff === true, { msg: '保存' });
  } finally {
    page.close();
  }
  await setEvent({ guest: false });
  page = await openPage(env, ta.client, '/t/demo/lt1/manage', { html: 'event-manage.html', script: 'event-manage.js' });
  try {
    await until(() => page.$$('#em-ev-badge-guest option').length === 3, { msg: '大会の設定' });
    const texts = (k) => [...page.$$(`#em-ev-badge-${k} option`)].map((o) => o.textContent);
    assert.deepEqual(texts('presenter'), ['テナントに従う（いまは付ける）', '付ける', '付けない']);
    assert.deepEqual(['presenter', 'staff', 'guest'].map((k) => page.$(`#em-ev-badge-${k}`).value), ['', '', 'off']);
    const g = page.$('#em-ev-badge-guest');
    g.value = '';
    g.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    g.dispatchEvent(new page.window.Event('input', { bubbles: true }));
    const p = page.$('#em-ev-badge-presenter');
    p.value = 'off';
    p.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    p.dispatchEvent(new page.window.Event('input', { bubbles: true }));
    const save = await until(() => page.$$('.save-bar button').find((b) => b.textContent === '保存' && !b.disabled), { msg: '保存の帯' });
    click(page, save);
    await until(async () => {
      const s = (await ta.client.get('/api/t/demo/e/lt1/manage')).body.event.settings.commentBadges;
      return s && s.presenter === false && !('guest' in s);
    }, { msg: '保存' });
  } finally {
    page.close();
  }
});
