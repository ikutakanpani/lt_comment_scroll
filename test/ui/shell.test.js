'use strict';

// 共通の枠（スマホは下のタブ・PC は左のメニュー。js/shell.js）と、その中身の API（GET /api/me/nav）。
// 仕様: doc/v2/09_portal_pwa.md §3.1・§3.2、06 §2.1
//   出すのはその人が開ける画面の入口だけ（守りは各画面・API）。ゲスト・未ログインには枠を出さない。

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { openPage, until, click } = require('../helpers/ui');
const { createGuestLink } = require('../../src/auth/guests');

const authnFactory = () => new SoftAuthenticator();
let env;
let tA;
let ev;
let admin;
let member;
let presenter;
let sa;

const one = async (text, params) => (await env.su.query(text, params)).rows[0];

test.before(async () => {
  env = await startTestApp({ pages: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  const tB = await seedTenant(env, 'other', 'ほかのテナント');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  await one("INSERT INTO tracks (tenant_id, event_id, slug, name, sort_order) VALUES ($1, $2, 'sub', 'サブ', 2) RETURNING id", [tA, ev.eventId]);
  await seedEvent(env, tA, { slug: 'next', title: '準備中の大会', status: 'draft' });
  await seedEvent(env, tA, { slug: 'old', title: '去年の大会', status: 'archived' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  await env.su.query("INSERT INTO tenant_memberships (tenant_id, user_id, status) VALUES ($1, $2, 'active')", [tB, member.userId]);
  presenter = await newUser(env, authnFactory, { tenantId: tA, email: 'p@example.com', nickname: '発表者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role, event_id, program_id) VALUES ($1, $2, 'presenter', $3, $4)",
    [tA, presenter.userId, ev.eventId, ev.programId]);
  sa = await newUser(env, authnFactory, { tenantId: tA, email: 'sa@example.com', nickname: 'サーバ管理者' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [sa.userId]);
  await newUser(env, authnFactory, { tenantId: tA, email: 'w@example.com', nickname: '申請中', approvalMode: 'manual' });
});
test.after(async () => {
  await env?.stop();
});

const nav = async (client, q = '') => {
  const r = await client.get(`/api/me/nav${q}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};

test('API: 一般のメンバーには大会と視聴だけ。運営・テナント管理の入口は出さない', async () => {
  // テナントを指定しなければ前回のテナント。所属が 2 つで前回のテナントが無ければ決めない（ポータルへ）
  let n = await nav(member.client);
  assert.equal(n.tenantCount, 2);
  assert.equal(n.tenant.slug, 'demo');
  await env.su.query('UPDATE users SET last_tenant_id = NULL WHERE id = $1', [member.userId]);
  assert.equal((await nav(member.client)).tenant, null);
  n = await nav(member.client, '?tenant=demo&event=lt1');
  assert.deepEqual(n.tenant, { slug: 'demo', name: 'Demo', url: '/t/demo' });
  assert.equal(n.tenantAdmin, false);
  assert.equal(n.pendingCount, undefined);
  assert.deepEqual(n.events.map((e) => e.slug), ['lt1'], '開催中だけ（下書き・終了は出さない）');
  assert.deepEqual(n.staffEvents, []);
  assert.equal(n.event.manage, false);
  assert.equal(n.event.moderate, false);
  assert.deepEqual(n.event.tracks.map((t) => [t.slug, t.url, t.operate]), [
    ['main', '/t/demo/lt1/tr/main', false], ['sub', '/t/demo/lt1/tr/sub', false],
  ]);
  assert.equal(n.presenting, undefined);
  // 下書きの大会はメンバーには無いもの（event: 無し）
  assert.equal((await nav(member.client, '?tenant=demo&event=next')).event, undefined);
  // 所属していないテナント・おかしな値は、テナント無し
  assert.equal((await nav(member.client, '?tenant=nosuch')).tenant, null);
  assert.equal((await nav(member.client, '?tenant=../x')).tenant, null);
});

test('API: テナント管理者には運営（大会の管理・モデレーション・会場コントロール）とテナント管理（承認待ちの数）', async () => {
  const n = await nav(admin.client, '?tenant=demo&event=lt1');
  assert.equal(n.tenantAdmin, true);
  assert.equal(n.pendingCount, 1);
  assert.equal(n.event.manage, true);
  assert.equal(n.event.moderate, true);
  assert.deepEqual(n.event.tracks.map((t) => t.operate), [true, true]);
  assert.deepEqual(n.staffEvents.map((e) => e.slug).sort(), ['lt1', 'next'], '終了した大会は運営の一覧に出さない');
  assert.equal(n.user.serverAdmin, false);
  // 終了した大会は進行できない（会場コントロールを出さない）
  const old = await nav(admin.client, '?tenant=demo&event=old');
  assert.deepEqual(old.event.tracks.map((t) => t.operate), [false]);
  // 前回のテナント（所属が 1 つならそれ）
  assert.equal((await nav(admin.client)).tenant.slug, 'demo');
});

test('API: 発表者には発表の入口（1 つならその発表ページ）。サーバ管理者にはサーバ管理。ゲスト・未ログインは 401', async () => {
  const p = await nav(presenter.client, '?tenant=demo');
  assert.deepEqual(p.presenting, { count: 1, url: `/t/demo/lt1/p/${ev.programId}/present` });
  assert.equal((await nav(sa.client, '?tenant=demo')).user.serverAdmin, true);
  assert.equal((await env.client().get('/api/me/nav')).status, 401);
  const link = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId });
  const g = env.client();
  assert.equal((await g.post(`/api/guest-links/${link.url.split('/').pop()}/join`, { nickname: 'ゲスト', acceptTerms: true })).status, 201);
  assert.equal((await g.get('/api/me/nav')).status, 401);
});

const labels = (page, sel) => page.$$(sel).map((n) => n.textContent.trim());

test('画面: メンバーのホーム。タブはホーム・大会・アカウント、左のメニューはテナント（切り替え）・開催中の大会', async () => {
  const page = await openPage(env, member.client, '/t/demo', { html: 'home.html', script: 'shell.js' });
  try {
    await until(() => page.$('.sh-tabs'), { msg: '枠' });
    assert.ok(page.$('body').classList.contains('sh-on'));
    assert.deepEqual(labels(page, '.sh-tabs .sh-tab'), ['ホーム', '大会', 'アカウント']);
    assert.equal(page.$('.sh-tab.on').getAttribute('href'), '/t/demo');
    assert.equal(page.$$('.sh-tabs .sh-tab')[1].getAttribute('href'), '/t/demo/lt1', '開催中が 1 つならその大会');
    assert.match(page.text('.sh-side .sh-group-label'), /Demo切り替え/);
    assert.equal(page.$('.sh-side .sh-switch').getAttribute('href'), '/portal');
    const side = page.$$('.sh-side a.sh-item').map((a) => [a.textContent, a.getAttribute('href')]);
    assert.deepEqual(side, [['ホーム', '/t/demo'], ['LT 大会', '/t/demo/lt1'], ['アカウント', '/account']]);
    // アカウントは、左のメニューでは下（テーマの切り替えの上）に置く。移動の一覧（nav）には入れない（2026-12-02）
    assert.deepEqual(page.$$('.sh-side .sh-nav a.sh-item').map((a) => a.textContent), ['ホーム', 'LT 大会']);
    assert.deepEqual([...page.$('.sh-side .sh-side-foot').children].map((n) => n.className), ['sh-item', 'sh-theme']);
    assert.equal(page.$('.sh-side .sh-side-foot a.sh-item').getAttribute('href'), '/account');
    assert.equal(page.$('.sh-side a.sh-item.on').getAttribute('aria-current'), 'page');
  } finally {
    page.close();
  }
});

test('画面: 管理者の大会の管理。左のメニューに大会の画面と運営、運営のタブ（承認待ちの数）と下から出る一覧', async () => {
  const page = await openPage(env, admin.client, '/t/demo/lt1/manage', { html: 'event-manage.html', script: 'shell.js' });
  try {
    await until(() => page.$('.sh-side'), { msg: '枠' });
    const side = page.$$('.sh-side a.sh-item').map((a) => [a.textContent, a.getAttribute('href')]);
    assert.deepEqual(side, [
      ['ホーム', '/t/demo'],
      ['大会ページ', '/t/demo/lt1'],
      ['視聴: メイン', '/t/demo/lt1/tr/main'],
      ['視聴: サブ', '/t/demo/lt1/tr/sub'],
      ['大会の管理', '/t/demo/lt1/manage'],
      ['モデレーション', '/t/demo/lt1/moderation'],
      ['会場コントロール: メイン', '/t/demo/lt1/tr/main/control'],
      ['会場コントロール: サブ', '/t/demo/lt1/tr/sub/control'],
      ['テナント管理1', '/t/demo/admin'],
      ['アカウント', '/account'],
    ]);
    assert.equal(page.text('.sh-side a.sh-item.on'), '大会の管理');
    // 左のメニューの項目は、全部にアイコンを付ける（区分は除く。2026-12-02）
    for (const a of page.$$('.sh-side a.sh-item:not(.sub)')) {
      assert.ok(a.querySelector('svg.sh-icon path')?.getAttribute('d'), `${a.textContent} のアイコン`);
    }
    assert.deepEqual(labels(page, '.sh-tabs .sh-tab'), ['ホーム', '大会', '運営1', 'アカウント']);
    const opsTab = page.$$('.sh-tabs .sh-tab')[2];
    assert.ok(opsTab.classList.contains('on'), '運営の画面にいる');
    assert.ok(page.$('.sh-sheet').classList.contains('hidden'));
    click(page, opsTab);
    assert.ok(!page.$('.sh-sheet').classList.contains('hidden'), '運営の一覧が出る');
    assert.deepEqual(page.$$('.sh-sheet a').map((a) => a.getAttribute('href')), [
      '/t/demo/lt1/manage', '/t/demo/lt1/moderation', '/t/demo/lt1/tr/main/control', '/t/demo/lt1/tr/sub/control', '/t/demo/admin',
    ]);
    click(page, [...page.$$('.sh-sheet button')].find((b) => b.textContent === '閉じる'));
    assert.ok(page.$('.sh-sheet').classList.contains('hidden'));
    // PC: メニューを畳む → 端末に覚える
    click(page, page.$('.sh-fold'));
    assert.ok(page.$('body').classList.contains('sh-collapsed'));
    assert.equal(page.window.localStorage.getItem('ltcs_side_collapsed'), '1');
    click(page, page.$('.sh-open'));
    assert.ok(!page.$('body').classList.contains('sh-collapsed'));
  } finally {
    page.close();
  }
});

test('画面: テナント管理の区分を左のメニューに並べる（admin-kit の tabs の知らせ）', async () => {
  const page = await openPage(env, admin.client, '/t/demo/admin', { html: 'tenant-admin.html', script: 'shell.js' });
  try {
    await until(() => page.$('.sh-side'), { msg: '枠' });
    page.document.dispatchEvent(new page.window.CustomEvent('ltcs:tabs', {
      detail: { items: [{ id: 'events', label: '大会' }, { id: 'members', label: 'メンバー' }], current: 'members' },
    }));
    assert.deepEqual(page.$$('.sh-subs a').map((a) => [a.textContent, a.getAttribute('href')]), [['大会', '#events'], ['メンバー', '#members']]);
    assert.equal(page.text('.sh-subs a.on'), 'メンバー');
    assert.ok(page.$('body').classList.contains('sh-has-subs'));
  } finally {
    page.close();
  }
});

test('画面: 発表者には発表のタブ。作業の画面（視聴）は data-shell-task。ゲストには枠を出さない', async () => {
  let page = await openPage(env, presenter.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'shell.js' });
  try {
    await until(() => page.$('.sh-tabs'), { msg: '枠' });
    assert.ok(page.$('body').hasAttribute('data-shell-task'));
    assert.deepEqual(labels(page, '.sh-tabs .sh-tab'), ['ホーム', '大会', '発表', 'アカウント']);
    assert.equal(page.text('.sh-side a.sh-item.on'), '視聴: メイン');
  } finally {
    page.close();
  }
  const link = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId });
  const g = env.client();
  assert.equal((await g.post(`/api/guest-links/${link.url.split('/').pop()}/join`, { nickname: 'ゲスト2', acceptTerms: true })).status, 201);
  page = await openPage(env, g, '/t/demo/lt1', { html: 'event.html', script: 'shell.js' });
  try {
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(page.$('.sh-tabs'), null);
    assert.ok(!page.$('body').classList.contains('sh-on'));
  } finally {
    page.close();
  }
});

/**
 * window.open の偽物（名前ごとに 1 つのウィンドウ）。location.href を何回書いたか（＝読み込み直したか）を数える。
 * @returns {{ calls: object[], wins: Map<string, object>, install: (w: Window) => void }}
 */
function fakeWindows() {
  const calls = [];
  const wins = new Map();
  const install = (w) => {
    w.open = (url, name, features) => {
      calls.push({ url, name, features });
      if (!wins.has(name)) {
        const loc = { value: 'about:blank', sets: 0 };
        wins.set(name, {
          focused: 0,
          loc,
          location: { get href() { return loc.value; }, set href(v) { loc.value = v; loc.sets += 1; } },
          focus() { this.focused += 1; },
        });
      }
      return wins.get(name);
    };
  };
  return { calls, wins, install };
}

/** 押す（取り消せるクリック）。戻り値は、画面の JS がふつうの動き（リンクの移動）を止めたか */
function press(page, node, init = {}) {
  let prevented = null;
  const seen = (e) => { prevented = e.defaultPrevented; e.preventDefault(); }; // jsdom にリンクの移動をさせない
  page.document.addEventListener('click', seen);
  node.dispatchEvent(new page.window.MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
  page.document.removeEventListener('click', seen);
  return prevented;
}

test('映像を公開しない設定のトラック（07 §17）: 見られない一般の参加者には左のメニューの「視聴」を出さない（運営には出す）', async () => {
  await env.su.query("UPDATE tracks SET viewer_video = false WHERE event_id = $1 AND slug = 'main'", [ev.eventId]);
  try {
    let n = await nav(member.client, '?tenant=demo&event=lt1');
    assert.deepEqual(n.event.tracks.map((t) => [t.slug, t.watch]), [['main', false], ['sub', true]]);
    n = await nav(admin.client, '?tenant=demo&event=lt1');
    assert.deepEqual(n.event.tracks.map((t) => [t.slug, t.watch]), [['main', true], ['sub', true]], '運営は見られる');
    const page = await openPage(env, member.client, '/t/demo/lt1', { html: 'event.html', script: 'shell.js' });
    try {
      await until(() => page.$('.sh-side'), { msg: '枠' });
      const labelsOf = page.$$('.sh-side a.sh-item').map((a) => a.textContent);
      assert.ok(!labelsOf.includes('視聴: メイン'), labelsOf.join('・'));
      assert.ok(labelsOf.includes('視聴: サブ'));
    } finally {
      page.close();
    }
  } finally {
    await env.su.query("UPDATE tracks SET viewer_video = NULL WHERE event_id = $1 AND slug = 'main'", [ev.eventId]);
  }
});

test('会場コントロール（PC）: 左のメニューからトラックごとの別のウィンドウで開く。開いていれば前に出すだけ。Ctrl＋クリックは任せる', async () => {
  const fw = fakeWindows();
  const page = await openPage(env, admin.client, '/t/demo/lt1/manage', { html: 'event-manage.html', script: 'shell.js', setup: fw.install });
  try {
    await until(() => page.$('.sh-side'), { msg: '枠' });
    const link = (label) => page.$$('.sh-side a.sh-item').find((a) => a.textContent === label);
    assert.equal(press(page, link('会場コントロール: メイン')), true, 'この画面は移らない');
    assert.deepEqual(fw.calls, [{ url: '', name: 'ltcs_ctl_t_demo_lt1_tr_main_control', features: 'width=1280,height=860' }]);
    const main = fw.wins.get('ltcs_ctl_t_demo_lt1_tr_main_control');
    assert.equal(main.location.href, '/t/demo/lt1/tr/main/control');
    assert.equal(main.focused, 1);
    // もう一度: 同じウィンドウを前に出すだけ（読み込み直さない＝Stream Deck の接続を切らない）
    press(page, link('会場コントロール: メイン'));
    assert.equal(fw.calls.length, 2);
    assert.equal(main.loc.sets, 1, '読み込み直さない');
    assert.equal(main.focused, 2);
    // ほかのトラックは別のウィンドウ
    press(page, link('会場コントロール: サブ'));
    assert.equal(fw.wins.get('ltcs_ctl_t_demo_lt1_tr_sub_control').location.href, '/t/demo/lt1/tr/sub/control');
    // そのウィンドウで別の画面を開いていたら、会場コントロールへ移す
    main.loc.value = `${ORIGIN}/t/demo/lt1/moderation`;
    press(page, link('会場コントロール: メイン'));
    assert.equal(main.location.href, '/t/demo/lt1/tr/main/control');
    // Ctrl・⌘ を押しながら: ブラウザのふつうの動き（新しいタブ）に任せる
    const before = fw.calls.length;
    assert.equal(press(page, link('会場コントロール: メイン'), { ctrlKey: true }), false);
    assert.equal(press(page, link('会場コントロール: メイン'), { metaKey: true }), false);
    assert.equal(fw.calls.length, before);
    // ほかの項目（モデレーションのほか）はふつうのリンク
    assert.equal(press(page, link('大会ページ')), false);
    assert.equal(press(page, link('テナント管理1')), false);
    assert.equal(fw.calls.length, before);
    assert.equal(page.navigations.length, 0);
  } finally {
    page.close();
  }
});

/** タッチが主の端末（スマホ・タブレット）にする */
const touchDevice = (w) => {
  w.matchMedia = (q) => ({ matches: q === '(hover: none) and (pointer: coarse)', media: q, addEventListener() {}, removeEventListener() {} });
};

test('会場コントロール（タッチの端末）: 運営の一覧から今の画面で開く。PC でポップアップが止められたときも今の画面', async () => {
  const fw = fakeWindows();
  let page = await openPage(env, admin.client, '/t/demo/lt1/manage', {
    html: 'event-manage.html', script: 'shell.js',
    setup: (w) => { fw.install(w); touchDevice(w); },
  });
  try {
    await until(() => page.$('.sh-sheet'), { msg: '枠' });
    const item = page.$$('.sh-sheet a').find((a) => a.textContent === '会場コントロール: メイン');
    assert.equal(press(page, item), true);
    assert.deepEqual(page.navigations, ['/t/demo/lt1/tr/main/control']);
    assert.equal(fw.calls.length, 0, 'スマホではウィンドウを開かない');
  } finally {
    page.close();
  }
  // PC でもポップアップが止められたら（window.open が null）、今の画面で開く
  page = await openPage(env, admin.client, '/t/demo/lt1/manage', { html: 'event-manage.html', script: 'shell.js' });
  try {
    await until(() => page.$('.sh-side'), { msg: '枠' });
    press(page, page.$$('.sh-side a.sh-item').find((a) => a.textContent === '会場コントロール: サブ'));
    assert.deepEqual(page.navigations, ['/t/demo/lt1/tr/sub/control']);
  } finally {
    page.close();
  }
});

test('会場コントロールの画面（data-shell-window）: PC では枠（左のメニュー・下のタブ）を出さない。タッチの端末では出す。モデレーションは PC でも枠を出す', async () => {
  const url = '/t/demo/lt1/tr/main/control';
  let page = await openPage(env, admin.client, url, { html: 'control.html', script: 'shell.js' });
  try {
    assert.ok(page.$('body').hasAttribute('data-shell-window'));
    await until(() => page.$('body').dataset.shellMounted === '1', { msg: '枠の判定' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(page.$('.sh-side'), null, '左のメニューは無い');
    assert.equal(page.$('.sh-tabs'), null, '狭く並べたウィンドウでも、移るためのタブは無い');
    assert.ok(!page.$('body').classList.contains('sh-on'));
  } finally {
    page.close();
  }
  page = await openPage(env, admin.client, url, { html: 'control.html', script: 'shell.js', setup: touchDevice });
  try {
    await until(() => page.$('.sh-tabs'), { msg: '枠（タッチの端末）' });
    assert.ok(page.$('.sh-tabs .sh-tab.on'), '運営のタブ');
    assert.ok(page.$('.sh-side'));
  } finally {
    page.close();
  }
  // モデレーション: 今の画面で開く（2026-12-01 利用者の判断）ので、PC でも左のメニューを出す（ほかの画面へ移れる）
  page = await openPage(env, admin.client, '/t/demo/lt1/moderation', { html: 'moderation.html', script: 'shell.js' });
  try {
    assert.ok(!page.$('body').hasAttribute('data-shell-window'));
    await until(() => page.$('.sh-side'), { msg: 'モデレーションの枠' });
    assert.equal(page.$('.sh-side a.sh-item[aria-current="page"]').textContent, 'モデレーション');
  } finally {
    page.close();
  }
});

test('モデレーション: 左のメニュー・運営の一覧から、今の画面で開く（別のウィンドウにしない。2026-12-01 利用者の判断）。会場コントロールは別のウィンドウのまま', async () => {
  const fw = fakeWindows();
  const page = await openPage(env, admin.client, '/t/demo/lt1/manage', { html: 'event-manage.html', script: 'shell.js', setup: fw.install });
  try {
    await until(() => page.$('.sh-side'), { msg: '枠' });
    const link = page.$$('.sh-side a.sh-item').find((a) => a.textContent === 'モデレーション');
    assert.equal(link.getAttribute('href'), '/t/demo/lt1/moderation');
    assert.equal(press(page, link), false, 'ふつうのリンク（今の画面で移る）');
    assert.equal(press(page, page.$$('.sh-sheet a').find((a) => a.textContent === 'モデレーション')), false, '運営の一覧からも');
    assert.equal(fw.calls.length, 0, 'ウィンドウは開かない');
    // 会場コントロールは今までどおり、トラックごとの別のウィンドウ（Stream Deck をつないだまま、ほかの画面へ移れる）
    assert.equal(press(page, page.$$('.sh-side a.sh-item').find((a) => a.textContent === '会場コントロール: メイン')), true);
    assert.deepEqual(fw.calls, [{ url: '', name: 'ltcs_ctl_t_demo_lt1_tr_main_control', features: 'width=1280,height=860' }]);
  } finally {
    page.close();
  }
});
