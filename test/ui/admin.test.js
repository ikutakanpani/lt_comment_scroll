'use strict';

// 画面: 管理画面（サーバ管理 /sys・テナント管理 /t/{tenant}/admin・大会の管理 …/{event}/manage）。実物の画面の JS を jsdom で動かす。
// 仕様: doc/v2/09_portal_pwa.md §2.12・§7.2、07 §16（同時配信の目安の警告）

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser, login, MEDIA_SECRET } = require('../helpers/flows');
const { fakeLiveKit } = require('../helpers/media');
const { openPage, until, click } = require('../helpers/ui');

const authnFactory = () => new SoftAuthenticator();
let env;
let tA;
let ev;
let sa;
let admin;
let member;
let lk;

test.before(async () => {
  env = await startTestApp({ socket: true, pages: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'member@example.com', nickname: 'メンバー' });
  const other = await seedTenant(env, 'sys-home', 'Sys');
  sa = await newUser(env, authnFactory, { tenantId: other, email: 'sa@example.com', nickname: 'サーバ管理者' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [sa.userId]);
  lk = await fakeLiveKit({ apiKey: 'key-ui' }); // VM1（key-vm1）と重ならない Key
});
test.after(async () => {
  await lk?.close();
  await env?.stop();
});
test.beforeEach(() => env.deps.limiter.reset());

const one = async (text, params) => (await env.su.query(text, params)).rows[0];
const btnIn = (node, text) => node && [...node.querySelectorAll('button')].find((b) => b.textContent === text);
const set = (page, node, value) => {
  node.value = value;
  node.dispatchEvent(new page.window.Event('input', { bubbles: true }));
  node.dispatchEvent(new page.window.Event('change', { bubbles: true }));
};
const tab = (page, id) => click(page, page.$(`[data-tab="${id}"]`));
// 行の「…」を開いて項目を押す（09 §3.2: 主な操作のほかは「…」の中）。押した項目を返す
const menu = (page, row, label) => {
  click(page, row.querySelector('.more-btn'));
  const items = page.$$('.popmenu button');
  const item = items.find((b) => b.textContent === label);
  if (!item) throw new Error(`「…」に「${label}」がありません（${items.map((b) => b.textContent).join('・')}）`);
  click(page, item);
  return item;
};
// 行を開く（詳しい設定は行を開いて出す。開いていれば何もしない）
const openRow = (page, row, label) => {
  if (!row.classList.contains('open')) click(page, btnIn(row, label));
  return row;
};
/** 一覧から人を選ぶダイアログ（admin-kit の pickPerson）の行 */
const pickRows = (page) => page.$$('.picker .picker-row');
const barShown = (page, form) => !page.$(`${form} .save-bar`).classList.contains('hidden');

test('サーバ管理: テナントの作成・中継サーバの登録と疎通確認・変換キー（1 回だけ）・テナントへの許可と既定・IoT 番号・立ち入り・回復リンク・設定', async () => {
  const page = await openPage(env, sa.client, '/sys', { html: 'sys.html', script: 'sys.js', prompt: 'Demo 改' });
  try {
    await until(() => page.$('[data-tenant="demo"]'), { msg: 'テナントの一覧' });
    // テナントを作る（「＋ テナントを作る」の欄）。作ったテナントは、次の手順のために設定を開いておく
    set(page, page.$('#s-t-slug'), 'ui-tenant');
    set(page, page.$('#s-t-name'), 'UI テナント');
    click(page, page.$('#s-t-create'));
    await until(() => page.$('[data-tenant="ui-tenant"]'), { msg: 'テナントの作成' });
    assert.match(page.text('#s-msg'), /作りました/);
    assert.ok(page.$('[data-tenant="ui-tenant"]').classList.contains('open'));
    assert.equal(page.$('#s-t-new').open, false, '作ったら作る欄を畳む');

    // 中継サーバを登録（偽の LiveKit）→ 疎通確認
    tab(page, 'servers');
    assert.ok(page.$('#tab-tenants').classList.contains('hidden'));
    const port = new URL(lk.url).port;
    set(page, page.$('#s-m-name'), 'UI-VM');
    set(page, page.$('#s-m-ws'), `ws://127.0.0.1:${port}`);
    set(page, page.$('#s-m-api'), lk.url);
    set(page, page.$('#s-m-key'), 'key-ui');
    set(page, page.$('#s-m-secret'), MEDIA_SECRET);
    set(page, page.$('#s-m-max'), '2');
    click(page, page.$('#s-m-create'));
    const serverId = await until(async () => (await env.su.query("SELECT id FROM media_servers WHERE name = 'UI-VM'")).rows[0]?.id, { msg: `中継サーバの登録（${page.text('#s-msg')}）` });
    const card = await until(() => page.$(`[data-media-server="${serverId}"]`), { msg: '中継サーバのカード' });
    // 入力欄を空にするのは、読み直し（テナント・中継サーバを並行で取る）が全部終わってから。カードが先に出るので待つ
    // （待たずに確かめると、lt の上で落ちることがあった。2026-12-02）
    await until(() => page.$('#s-m-secret').value === '', { msg: '登録したら入力欄を空にする' });
    assert.ok(!page.document.body.textContent.includes(MEDIA_SECRET), 'Secret は画面に出さない');
    click(page, btnIn(card, '疎通確認'));
    await until(() => /つながりました（部屋 0/.test(card.querySelector('[data-test-result]').textContent), { msg: `疎通確認（${card.querySelector('[data-test-result]').textContent}／${page.text('#s-msg')}）` });

    // 変換キー（「…」から。表示は 1 回。閉じたら消える）
    assert.ok(!btnIn(page.$(`[data-media-server="${serverId}"]`), '削除'), '削除は行に出さない（「…」の中）');
    menu(page, page.$(`[data-media-server="${serverId}"]`), '変換キーを発行');
    const keyInput = await until(() => page.$('#s-secret .secret input'), { msg: '変換キーの表示' });
    const hash = (await one('SELECT preview_key_hash FROM media_servers WHERE id = $1', [serverId])).preview_key_hash;
    assert.ok(Buffer.from(hash).equals(crypto.createHash('sha256').update(keyInput.value).digest()));
    click(page, btnIn(page.$('#s-secret'), '閉じる'));
    assert.equal(page.$('#s-secret').children.length, 0);

    // テナントへの許可（既定）・IoT 番号（行を開いた中。保存して読み直しても開いたまま）
    tab(page, 'tenants');
    let t = openRow(page, page.$('[data-tenant="ui-tenant"]'), '設定');
    t.querySelector(`input[type="checkbox"][data-server="${serverId}"]`).checked = true;
    t.querySelector(`input[type="radio"][value="${serverId}"]`).checked = true;
    click(page, btnIn(t, '中継サーバを保存'));
    const uiTenant = (await one("SELECT id FROM tenants WHERE slug = 'ui-tenant'")).id;
    await until(async () => (await env.su.query('SELECT is_default FROM tenant_media_servers WHERE tenant_id = $1 AND media_server_id = $2', [uiTenant, serverId])).rows[0]?.is_default, { msg: '許可と既定' });
    t = await until(() => page.$('[data-tenant="ui-tenant"].open'), { msg: '読み直し（開いたまま）' });
    set(page, t.querySelector('input[aria-label="UI テナント の IoT 番号"]'), '302, 301');
    click(page, btnIn(t, 'IoT 番号を保存'));
    await until(async () => (await env.su.query('SELECT count(*)::int AS n FROM tenant_iot_numbers WHERE tenant_id = $1', [uiTenant])).rows[0].n === 2, { msg: 'IoT 番号' });

    // 名前を変える（「…」・prompt）・立ち入り（自分をテナント管理者に）→ テナント管理への入口
    menu(page, page.$('[data-tenant="demo"]'), '名前を変える');
    await until(() => page.$('[data-tenant="demo"] .arow-title').textContent.includes('Demo 改'), { msg: '名前の変更' });
    assert.equal([...page.$('[data-tenant="demo"]').querySelectorAll('a')].length, 0);
    menu(page, page.$('[data-tenant="demo"]'), '自分をテナント管理者に加える（立ち入り）');
    await until(() => page.$('[data-tenant="demo"] a[href="/t/demo/admin"]'), { msg: '立ち入り' });
    assert.ok(await one("SELECT 1 AS x FROM role_assignments WHERE tenant_id = $1 AND user_id = $2 AND role = 'tenant_admin'", [tA, sa.userId]));

    // テナント管理者の指名: アカウントの一覧のダイアログから選ぶ（打たなくても並ぶ。打つとその場で絞り込む。09 §7.10）
    // （指名する相手は、この試験だけの利用者。ほかの試験の「メンバー」の権限を変えない）
    const cand = await newUser(env, authnFactory, { tenantId: uiTenant, email: 'cand@example.com', nickname: '候補者' });
    t = openRow(page, page.$('[data-tenant="ui-tenant"]'), '設定');
    click(page, btnIn(t, '＋ テナント管理者を選ぶ'));
    await until(() => pickRows(page).length >= 4, { msg: 'アカウントの一覧' });
    assert.equal(page.text('.picker h2'), 'テナント管理者を選ぶ — UI テナント');
    set(page, page.$('.picker-q'), 'cand@');
    assert.deepEqual(pickRows(page).map((r) => r.textContent), ['候補者cand@example.com指名']);
    click(page, pickRows(page)[0]); // 確かめてから指名する
    await until(async () => (await env.su.query("SELECT 1 FROM role_assignments WHERE tenant_id = $1 AND user_id = $2 AND role = 'tenant_admin'", [uiTenant, cand.userId])).rowCount === 1, { msg: 'テナント管理者の指名' });
    await until(() => pickRows(page)[0]?.disabled, { msg: '指名済みの印' });
    click(page, page.$('.picker-back')); // 外側を押して閉じる
    assert.equal(page.$('.picker'), null);
    await until(() => page.$('[data-tenant="ui-tenant"] .tag')?.textContent.includes('候補者'), { msg: 'テナント管理者のタグ' });

    // アカウント: 探す → 回復リンク（「…」。1 回だけ）・停止と再開（「…」）
    tab(page, 'users');
    set(page, page.$('#s-u-q'), 'member@');
    click(page, page.$('#s-u-search'));
    // 最初の一覧（全員）から、探した結果（1 人）に変わるのを待つ
    const row = await until(() => page.$$('#s-users .arow').length === 1 && page.$(`#s-users [data-user="${member.userId}"]`), { msg: 'アカウントの検索' });
    menu(page, row, '回復リンクを発行');
    const link = await until(() => page.$('#s-secret .secret input'), { msg: '回復リンク' });
    assert.match(link.value, /\/recover\/[A-Za-z0-9_-]+$/);
    menu(page, page.$(`#s-users [data-user="${member.userId}"]`), '停止');
    await until(async () => (await one('SELECT status FROM users WHERE id = $1', [member.userId])).status === 'disabled', { msg: '停止' });
    await until(() => /停止中/.test(page.text(`#s-users [data-user="${member.userId}"] .arow-title`) || ''), { msg: '停止中の札' });
    menu(page, page.$(`#s-users [data-user="${member.userId}"]`), '再開');
    await until(async () => (await one('SELECT status FROM users WHERE id = $1', [member.userId])).status === 'active', { msg: '再開' });

    // サーバの設定（変えると下に「変更があります［保存］」の帯）
    tab(page, 'settings');
    assert.ok(!barShown(page, '#s-settings-form'), '変えるまでは帯を出さない');
    set(page, page.$('#s-site'), 'LT テスト');
    assert.ok(barShown(page, '#s-settings-form'), '変えたら帯を出す');
    set(page, page.$('#s-notice'), '投稿は節度をもって');
    click(page, page.$('#s-settings-save'));
    await until(async () => (await env.su.query("SELECT value FROM server_settings WHERE key = 'site_title'")).rows[0]?.value === 'LT テスト', { msg: 'サーバの設定' });
    await until(() => /保存しました/.test(page.text('#s-msg')), { msg: '保存の知らせ' });
    await until(() => !barShown(page, '#s-settings-form'), { msg: '保存したら帯を消す' });
  } finally {
    page.close();
  }
  // 立ち入りを戻す（ほかの試験に響かないように）
  await env.su.query("DELETE FROM role_assignments WHERE tenant_id = $1 AND user_id = $2 AND role = 'tenant_admin'", [tA, sa.userId]);
});

test('テナント管理: 大会の作成・公開・大会管理者・削除、メンバーの承認と回復リンク、招待とゲストのリンク、デバイスの登録・キー（1 回だけ）・割当・括り付け、設定', async () => {
  const pending = await newUser(env, authnFactory, { tenantId: tA, email: 'p@example.com', nickname: '申請中', approvalMode: 'manual' });
  const page = await openPage(env, admin.client, '/t/demo/admin', { html: 'tenant-admin.html', script: 'tenant-admin.js', prompt: 'lt2' });
  try {
    await until(() => page.$('[data-event="lt1"]'), { msg: '大会の一覧' });
    // 大会を作る（下書き）→ 公開（「…」）→ 大会管理者（行を開いて指名）
    set(page, page.$('#ta-ev-title'), 'UI 大会');
    set(page, page.$('#ta-ev-slug'), 'lt2');
    click(page, page.$('#ta-ev-create'));
    let card = await until(() => page.$('[data-event="lt2"]'), { msg: '大会の作成' });
    assert.match(card.querySelector('.arow-title').textContent, /下書き/);
    assert.equal(card.querySelector('a').getAttribute('href'), '/t/demo/lt2/manage');
    assert.ok(!btnIn(card, '公開') && !btnIn(card, '削除'), '公開・削除は行に出さない（「…」の中）');
    menu(page, card, '公開');
    card = await until(() => (/公開中/.test(page.$('[data-event="lt2"] .arow-title').textContent) ? page.$('[data-event="lt2"]') : null), { msg: '公開' });
    openRow(page, card, '大会管理者');
    // 大会管理者は、メンバーの一覧のダイアログから選ぶ（打たなくても全員が並ぶ。打つとその場で絞り込む。09 §7.10）
    click(page, btnIn(card, '＋ 大会管理者を選ぶ'));
    const dlg = await until(() => page.$('.picker [role="dialog"]'), { msg: '一覧のダイアログ' });
    assert.equal(dlg.querySelector('h2').textContent, '大会管理者を選ぶ — UI 大会');
    assert.equal(page.window.document.activeElement, dlg.querySelector('.picker-q'), '絞り込みの欄へ');
    assert.ok(pickRows(page).length >= 2, '打たなくても全員が並ぶ');
    set(page, dlg.querySelector('.picker-q'), 'メンバ');
    assert.deepEqual(pickRows(page).map((r) => r.querySelector('strong').textContent), ['メンバー']);
    set(page, dlg.querySelector('.picker-q'), 'いない人');
    assert.equal(dlg.querySelector('.picker-list').textContent, '見つかりません。');
    set(page, dlg.querySelector('.picker-q'), 'MEMBER@example'); // メールの一部でも（大文字・小文字は区別しない）
    click(page, pickRows(page)[0]);
    await until(async () => (await env.su.query("SELECT 1 FROM role_assignments WHERE user_id = $1 AND role = 'event_admin'", [member.userId])).rowCount === 1, { msg: '大会管理者' });
    // 選んでも閉じない（続けて選べる）。選んだ人は「指名済み」で、もう押せない
    await until(() => pickRows(page)[0]?.querySelector('.picker-act').textContent === '✓ 指名済み', { msg: '指名済みの印' });
    assert.ok(pickRows(page)[0].disabled);
    // Esc で閉じて、開いたボタンへ戻る（行は読み直しで作り直されている）
    dlg.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(page.$('.picker'), null);
    assert.equal(page.window.document.activeElement, btnIn(page.$('[data-event="lt2"]'), '＋ 大会管理者を選ぶ'));
    await until(() => page.$('[data-event="lt2"] .tag'), { msg: '大会管理者のタグ（読み直しても開いたまま）' });
    assert.match(page.text('[data-event="lt2"] .arow-meta'), /大会管理者: メンバー/);

    // メンバー: 承認待ち → 承認（行に出す）。回復リンク（「…」。表示は 1 回）
    tab(page, 'members');
    const p = await until(() => page.$(`#ta-pending [data-member="${pending.userId}"]`), { msg: '承認待ち' });
    // メール: 「未確認」は付けない。外部 SSO で確かめられたものだけ「✓ 確認済み」（03 §2。2026-11-30）
    await env.su.query('UPDATE users SET email_idp_verified = true WHERE id = $1', [admin.userId]);
    click(page, btnIn(p, '承認'));
    await until(async () => (await one('SELECT status FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2', [tA, pending.userId])).status === 'active', { msg: '承認' });
    const m = await until(() => page.$(`#ta-members [data-member="${member.userId}"]`), { msg: 'メンバーの一覧' });
    assert.ok(page.$(`#ta-members [data-member="${admin.userId}"]`), '自分の行も一覧に出す');
    await until(() => /✓ 確認済み/.test(page.text(`#ta-members [data-member="${admin.userId}"]`)), { msg: '確認済みの印' });
    assert.ok(!/確認済み/.test(m.textContent), '確かめていないメールには何も付けない');
    assert.ok(!/未確認/.test(page.text('#tab-members')), '「未確認」は出さない');
    assert.match(page.text('#ta-email-note'), /本人の申告/);
    assert.equal(page.$(`#ta-members [data-member="${admin.userId}"] .more-btn`), null, '自分の行には操作を出さない');
    menu(page, m, '回復リンクを発行');
    const rec = await until(() => page.$('#ta-secret .secret input'), { msg: '回復リンク' });
    assert.match(rec.value, /\/recover\//);

    // 招待リンク（あとからも写せる）・ゲスト参加リンク
    tab(page, 'invites');
    set(page, page.$('#ta-inv-label'), '12 月の告知');
    click(page, page.$('#ta-inv-create'));
    const inv = await until(() => page.$$('#ta-invites .arow').find((r) => r.textContent.includes('12 月の告知')), { msg: '招待リンク' });
    assert.match(inv.querySelector('input').value, /\/invite\//);
    tab(page, 'guests');
    set(page, page.$('#ta-gl-event'), ev.eventId);
    set(page, page.$('#ta-gl-label'), '会場 QR');
    click(page, page.$('#ta-gl-create'));
    const gl = await until(() => page.$('#ta-guests [data-event="lt1"] .arow'), { msg: 'ゲスト参加リンク' });
    assert.match(gl.querySelector('input').value, /\/g\//);
    // 入口の組み合わせ（リンクごと。03 §7.1）: 既定はゲスト参加だけ。行の欄で、後からでも変えられる
    assert.deepEqual([...page.$('#ta-gl-entrance').options].map((o) => o.textContent), [
      'ゲスト参加だけ', 'ゲスト参加＋アカウント（管理者が承認）', 'ゲスト参加＋アカウント（自動で承認）',
      'アカウントだけ（管理者が承認）', 'アカウントだけ（自動で承認）',
    ]);
    assert.equal(gl.querySelector('select.link-entrance').value, 'guest');
    set(page, gl.querySelector('select.link-entrance'), 'guest+auto');
    await until(async () => (await one("SELECT account_mode FROM guest_links WHERE label = '会場 QR'")).account_mode === 'auto', { msg: '入口の変更' });
    // 画面の操作が終わる（読み直して知らせを出す）のを待つ。DB の値だけを見て先へ進むと、読み直しの最中に次の「作成」を押すことになり、
    // 二重押しの止め（admin-kit.js の runner。直前に押したボタンを、操作の間は効かなくする）に当たって、押下が無視される
    // （2026-12-06。lt の上の試験で 4 回に 1 回ほど落ちた。人の操作では起きない速さ）
    await until(() => /入口を変えました/.test(page.text('#ta-msg')), { msg: '入口の変更の完了' });
    await until(() => page.$('#ta-guests [data-event="lt1"] .arow select.link-entrance')?.value === 'guest+auto', { msg: '読み直した行' });
    assert.equal((await one("SELECT guest_enabled FROM guest_links WHERE label = '会場 QR'")).guest_enabled, true);
    // 作るときに選ぶ（アカウントだけ・管理者が承認）
    set(page, page.$('#ta-gl-event'), ev.eventId);
    set(page, page.$('#ta-gl-label'), '登録の受付');
    set(page, page.$('#ta-gl-entrance'), 'manual');
    click(page, page.$('#ta-gl-create'));
    await until(async () => (await env.su.query("SELECT 1 FROM guest_links WHERE label = '登録の受付' AND NOT guest_enabled AND account_mode = 'manual'")).rowCount === 1, { msg: 'アカウントだけのリンク' });
    await until(() => page.$('#ta-gl-entrance').value === 'guest', { msg: '作成の欄は既定に戻る' });

    // デバイス: キオスク（キーは行の「キーを発行」。表示は 1 回だけ・起動 URL）→ 割当（行を開いた中）
    tab(page, 'devices');
    set(page, page.$('#ta-dv-kind'), 'kiosk');
    set(page, page.$('#ta-dv-name'), '右モニター');
    click(page, page.$('#ta-dv-create'));
    const kioskCode = await until(async () => (await env.su.query("SELECT code FROM devices WHERE name = '右モニター'")).rows[0]?.code, { msg: 'キオスクの登録' });
    let dv = await until(() => page.$(`[data-device="${kioskCode}"]`), { msg: 'キオスクの行' });
    click(page, btnIn(dv, 'キーを発行'));
    await until(() => page.$$('#ta-secret .secret input').length === 2, { msg: 'キーの表示' });
    const [keyBox, urlBox] = page.$$('#ta-secret .secret input');
    assert.equal(urlBox.value, `${new URL(urlBox.value).origin}/kiosk#k=${keyBox.value}`);
    // 読み直し（キーを出してから読み直す）を待つ。キーを発行した後は、行に「キーを発行」を出さない（発行し直しは「…」）
    dv = await until(() => (btnIn(page.$(`[data-device="${kioskCode}"]`), 'キーを発行') ? null : page.$(`[data-device="${kioskCode}"]`)), { msg: '読み直し' });
    openRow(page, dv, '設定');
    set(page, dv.querySelector(`select[aria-label="右モニター を割り当てる大会"]`), ev.eventId);
    await until(() => dv.querySelector('select[aria-label="右モニター を割り当てるトラック"]').options.length === 1, { msg: 'トラックの選択肢' });
    set(page, dv.querySelector('select[aria-label="右モニター の表示モード"]'), 'display');
    click(page, btnIn(dv, '割り当てる'));
    await until(() => /大会「LT 大会」・トラック「メイン」・オンエアに追従・コメント表示/.test(page.$(`[data-device="${kioskCode}"] [data-assignment]`)?.textContent || ''), { msg: '割当' });

    // NanoKVM（ホームの中継サーバは既定）→ 大会に括り付け
    set(page, page.$('#ta-dv-kind'), 'nanokvm');
    assert.ok(!page.$('#ta-dv-server-box').classList.contains('hidden'));
    set(page, page.$('#ta-dv-name'), 'KVM-1');
    click(page, page.$('#ta-dv-create'));
    const kvm = await until(async () => (await env.su.query("SELECT code, media_server_id FROM devices WHERE name = 'KVM-1'")).rows[0], { msg: 'NanoKVM の登録' });
    assert.equal(kvm.media_server_id, env.mediaServerId);
    dv = await until(() => page.$(`[data-device="${kvm.code}"]`), { msg: 'NanoKVM の行' });
    openRow(page, dv, '設定');
    set(page, dv.querySelector('select[aria-label="KVM-1 を括り付ける大会"]'), ev.eventId);
    click(page, btnIn(dv, '括り付け'));
    await until(() => page.$(`[data-device="${kvm.code}"] .tag`)?.textContent.includes('LT 大会'), { msg: '括り付け' });
    assert.match(page.text(`[data-device="${kvm.code}"] .arow-meta`), /括り付け: LT 大会/);

    // 設定（NG 語の方式。変えると下の帯から保存）・テナント共通の NG 語
    tab(page, 'settings');
    assert.ok(!barShown(page, '#ta-set-form'), '変えるまでは帯を出さない');
    set(page, page.$('#ta-set-ng'), 'block');
    assert.ok(barShown(page, '#ta-set-form'), '変えたら帯を出す');
    click(page, page.$('#ta-set-save'));
    await until(async () => (await one('SELECT settings FROM tenants WHERE id = $1', [tA])).settings.ngWordMode === 'block', { msg: '設定' });
    await until(() => !barShown(page, '#ta-set-form'), { msg: '保存したら帯を消す' });
    set(page, page.$('#ta-ng-word'), 'だめな言葉');
    click(page, page.$('#ta-ng-add'));
    await until(() => page.$('#ta-ng .tag')?.textContent.includes('だめな言葉'), { msg: 'NG 語' });

    // 大会の削除（「…」の赤い文字。URL の名前を入れて確かめる。prompt は lt2 を返す）
    tab(page, 'events');
    const del = menu(page, page.$('[data-event="lt2"]'), '削除');
    assert.ok(del.classList.contains('danger'));
    await until(() => !page.$('[data-event="lt2"]'), { msg: '大会の削除' });
    assert.equal((await env.su.query("SELECT 1 FROM events WHERE slug = 'lt2'")).rowCount, 0);
  } finally {
    page.close();
  }
});

test('テナント管理: NanoKVM のキーの再発行・停止・削除で中継サーバに届かなかったら、「配信中の接続を切れませんでした」と出す（届いたら出さない）', async () => {
  // 2026-12-01 の確かめの指摘: 届かなくても何も言わずに成功していたので、再発行で締め出せたと思い込めた
  const vm1 = await fakeLiveKit(); // VM1（key-vm1）の RoomService
  const before = (await one('SELECT api_url FROM media_servers WHERE id = $1', [env.mediaServerId])).api_url;
  await env.su.query('UPDATE media_servers SET api_url = $2 WHERE id = $1', [env.mediaServerId, vm1.url]);
  await env.media.reload();
  const made = await admin.client.post('/api/t/demo/admin/devices', { kind: 'nanokvm', name: 'KVM 切れない' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const kvm = made.body.device;
  assert.equal((await admin.client.post(`/api/t/demo/admin/devices/${kvm.id}/key`)).status, 200);
  const page = await openPage(env, admin.client, '/t/demo/admin', { html: 'tenant-admin.html', script: 'tenant-admin.js' });
  const sel = `[data-device="${kvm.code}"]`;
  const failed = /中継サーバに届かず、配信中の接続を切れませんでした/;
  /** 行の「…」から操作し、行が描き直される（読み直しが終わる）まで待つ */
  const act = async (label, done) => {
    const row = await until(() => page.$(sel), { msg: 'NanoKVM の行' });
    menu(page, row, label);
    await until(() => done(page.$(sel), row), { msg: `${label}の後の読み直し` });
  };
  const redrawn = (now, was) => now && now !== was;
  try {
    tab(page, 'devices');
    // 届いたとき: キーを出すだけで、何も足さない
    const n0 = vm1.state.removed.length;
    await act('キーを発行し直す', redrawn);
    assert.equal(vm1.state.removed.length, n0 + 1, '中継サーバの部屋から外した');
    assert.match(page.text('#ta-secret'), /この表示は 1 回だけ/);
    assert.ok(!failed.test(page.text('#ta-secret')) && !failed.test(page.text('#ta-msg')), '届いたときは出さない');
    // 届かないとき: キーは出す。切れなかったことを、キーの表示（消えない）と下の知らせ（誤りの色）の両方に出す
    vm1.state.fail = true;
    await act('キーを発行し直す', redrawn);
    assert.match(page.$('#ta-secret .secret input').value, /^[A-Za-z0-9_-]{32}$/, 'キーは発行されている');
    assert.match(page.text('#ta-secret'), failed);
    assert.match(page.text('#ta-msg'), /キーは発行し直しました。ただし、中継サーバに届かず、配信中の接続を切れませんでした/);
    assert.ok(page.$('#ta-msg').classList.contains('bad') && !page.$('#ta-msg').classList.contains('hidden'));
    // 停止: 止まったことと、切れなかったことを出す
    await act('停止', (now) => now && /停止中/.test(now.textContent));
    await until(() => /停止しました。ただし、中継サーバに届かず、配信中の接続を切れませんでした/.test(page.text('#ta-msg')), { msg: '停止の知らせ' });
    assert.ok(page.$('#ta-msg').classList.contains('bad'));
    // 届くようになった後の停止は、いつもの知らせだけ
    vm1.state.fail = false;
    await act('再開', (now) => now && !/停止中/.test(now.textContent));
    await act('停止', (now) => now && /停止中/.test(now.textContent));
    await until(() => page.text('#ta-msg') === '停止しました。', { msg: '届いたときの停止の知らせ' });
    assert.ok(!page.$('#ta-msg').classList.contains('bad'));
    // 削除: 届かなかったら同じく出す
    vm1.state.fail = true;
    const row = page.$(sel);
    menu(page, row, '削除');
    await until(() => !page.$(sel), { msg: '削除' });
    await until(() => /削除しました。ただし、中継サーバに届かず、配信中の接続を切れませんでした/.test(page.text('#ta-msg')), { msg: '削除の知らせ' });
  } finally {
    page.close();
    await env.su.query('UPDATE media_servers SET api_url = $2 WHERE id = $1', [env.mediaServerId, before]);
    await env.media.reload();
    await vm1.close();
  }
});

test('大会の管理: 大会の情報・トラックと演目（足す・並び・編集・入力ソース・同時配信の目安の警告）・発表者・出力デバイス・会場 QR・NG 語', async () => {
  // 前の試験で作ったキオスク（lt1 に割当）と NanoKVM（lt1 に括り付け）を使う
  const kiosk = await one("SELECT id, code FROM devices WHERE name = '右モニター'");
  const kvm = await one("SELECT id FROM devices WHERE name = 'KVM-1'");
  const gl = await one("SELECT id FROM guest_links WHERE label = '会場 QR'");
  const page = await openPage(env, admin.client, '/t/demo/lt1/manage', { html: 'event-manage.html', script: 'event-manage.js', prompt: 'メイン会場' });
  try {
    await until(() => page.text('#em-title') === '大会の管理 — LT 大会', { msg: '大会の管理' });
    // 大会の情報（NG 語の方式の上書き。変えると下の帯から保存）・会場 QR（同じ帯で保存）
    await until(() => !page.$('#em-ev-save').disabled, { msg: '読み込み' });
    assert.ok(!barShown(page, '#em-info-form'), '変えるまでは帯を出さない');
    set(page, page.$('#em-ev-title'), 'LT 大会 改');
    set(page, page.$('#em-ev-ng'), 'mask');
    assert.ok(barShown(page, '#em-info-form'), '変えたら帯を出す');
    click(page, page.$('#em-ev-save'));
    await until(async () => (await one('SELECT title, settings FROM events WHERE id = $1', [ev.eventId])).settings.ngWordMode === 'mask', { msg: '大会の情報' });
    assert.equal((await one('SELECT title FROM events WHERE id = $1', [ev.eventId])).title, 'LT 大会 改');
    await until(() => !barShown(page, '#em-info-form'), { msg: '保存したら帯を消す' });
    set(page, page.$('#em-qr'), gl.id);
    click(page, page.$('#em-ev-save'));
    await until(async () => (await one('SELECT qr_guest_link_id FROM events WHERE id = $1', [ev.eventId])).qr_guest_link_id === gl.id, { msg: '会場 QR' });
    await until(() => /会場の参加 QR のリンクを保存しました/.test(page.text('#em-msg')), { msg: '会場 QR の知らせ' });

    // トラックを足す・名前を変える（トラックの頭の行の「…」・prompt）
    tab(page, 'programs');
    set(page, page.$('#em-tr-name'), 'B 会場');
    click(page, page.$('#em-tr-add'));
    await until(() => page.$('[data-track="t2"]'), { msg: 'トラックの追加' });
    menu(page, page.$('[data-track="main"] .tr-head'), '名前を変える');
    await until(() => page.$('[data-track="main"] h3').textContent.includes('メイン会場'), { msg: 'トラックの名前' });

    // 演目を足す（メイン。「＋ 演目を足す」の欄）→ 並べ替え（▼）
    let main = page.$('[data-track="main"]');
    set(page, main.querySelector('input[aria-label="メイン会場 に足す演目の題名"]'), '二番手');
    click(page, btnIn(main, '足す'));
    await until(() => page.$$('[data-track="main"] [data-program]').length === 2, { msg: '演目の追加' });
    assert.match(page.text('#em-msg'), /足しました/);
    click(page, page.$(`[data-program="${ev.programId}"] button[aria-label="演目 を下へ"]`));
    await until(() => page.$$('[data-track="main"] [data-program] .arow-title strong').map((n) => n.textContent).join('/') === '二番手/演目', { msg: '並べ替え' });

    // 同時配信の目安: VM1 の目安を 1 にして、B 会場にも VM1 の演目を足す → 作成はでき、警告が出る
    await env.su.query('UPDATE media_servers SET max_live_programs = 1 WHERE id = $1', [env.mediaServerId]);
    await env.media.reload();
    const b = page.$('[data-track="t2"]');
    set(page, b.querySelector('input[aria-label="B 会場 に足す演目の題名"]'), 'B の演目');
    click(page, btnIn(b, '足す'));
    await until(() => /⚠ 中継サーバ「VM1」は、この大会で同時に 2 件/.test(page.text('#em-msg')), { msg: '目安の警告' });
    assert.ok(page.$('#em-msg').classList.contains('bad'));
    tab(page, 'info');
    assert.match(page.text('#em-servers'), /目安を超えています/);
    await env.su.query('UPDATE media_servers SET max_live_programs = NULL WHERE id = $1', [env.mediaServerId]);
    await env.media.reload();

    // 演目の編集（行を開いた中）: 題名・受付終了・入力ソースを NanoKVM へ
    tab(page, 'programs');
    click(page, btnIn(page.$(`[data-program="${ev.programId}"]`), '編集'));
    const form = page.$(`[data-program="${ev.programId}"] .arow-body:not(.hidden)`);
    const fieldOf = (label) => [...form.querySelectorAll('label.field')].find((l) => l.firstChild.textContent === label).querySelector('input, select, textarea');
    set(page, fieldOf('題名'), '一番手');
    set(page, fieldOf('コメントの受付'), 'closed');
    set(page, fieldOf('入力ソース'), `device:${kvm.id}`);
    click(page, btnIn(form, '保存'));
    await until(async () => (await one('SELECT source_kind FROM programs WHERE id = $1', [ev.programId])).source_kind === 'device', { msg: '入力ソース' });
    const row = await one('SELECT title, status, source_device_id FROM programs WHERE id = $1', [ev.programId]);
    assert.deepEqual([row.title, row.status, row.source_device_id], ['一番手', 'closed', kvm.id]);
    await until(() => page.$(`[data-program="${ev.programId}"]`)?.textContent.includes('入力: KVM-1'), { msg: '入力ソースの表示' });

    // 発表者の指名（行を開いた中の「＋ 発表者を選ぶ」→ メンバーの一覧のダイアログ。09 §7.10）
    click(page, btnIn(page.$(`[data-program="${ev.programId}"]`), '発表者'));
    const people = page.$(`[data-program="${ev.programId}"] .arow-body:not(.hidden)`);
    assert.equal(people.querySelector('input[type="search"]'), null, '検索の欄は無い');
    click(page, btnIn(people, '＋ 発表者を選ぶ'));
    // 打たなくても、有効なメンバーの全員が並ぶ（メールは伏せたまま）
    await until(() => pickRows(page).length >= 2, { msg: 'メンバーの一覧' });
    assert.ok(pickRows(page).every((r) => /^.\*\*\*@/.test(r.querySelector('.muted').textContent)), 'メールは一部を伏せる');
    assert.match(page.text('.picker-count'), /^\d+ 人中 \d+ 人$/);
    // 打つとその場で絞り込む（手元で。サーバには尋ねない）
    const pq = page.$('.picker-q');
    set(page, pq, 'メンバ');
    assert.deepEqual(pickRows(page).map((r) => r.querySelector('strong').textContent), ['メンバー']);
    // メールアドレスは伏せてあるので、全体を入れたらサーバで照合する（完全一致）
    set(page, pq, 'member@example.com');
    await until(() => pickRows(page).length === 1 && pickRows(page)[0].querySelector('strong').textContent === 'メンバー', { msg: 'メールアドレスの完全一致' });
    click(page, pickRows(page)[0]);
    await until(async () => (await env.su.query("SELECT 1 FROM role_assignments WHERE user_id = $1 AND role = 'presenter' AND program_id = $2", [member.userId, ev.programId])).rowCount === 1, { msg: '発表者' });
    await until(() => pickRows(page)[0]?.disabled, { msg: '指名済みの印' });
    // 「閉じる」で閉じる。行は開いたままで、発表者のタグが出ている
    click(page, btnIn(page.$('.picker-foot'), '閉じる'));
    assert.equal(page.$('.picker'), null);
    await until(() => page.$(`[data-program="${ev.programId}"] .arow-body:not(.hidden) .tag`)?.textContent.includes('メンバー'), { msg: '発表者のタグ' });

    // 出力デバイスの割当先: 演目に固定（行を開いた中）
    tab(page, 'devices');
    const out = await until(() => page.$(`#em-outputs [data-device="${kiosk.code}"]`), { msg: '出力デバイス' });
    openRow(page, out, '割当先を変える');
    set(page, out.querySelector('select[aria-label="右モニター の演目の固定"]'), ev.programId);
    click(page, btnIn(out, '保存'));
    await until(async () => (await one('SELECT mode, program_id FROM device_output_assignments WHERE device_id = $1', [kiosk.id])).mode === 'fixed_program', { msg: '演目の固定' });
    // 保存したら閉じて、いまの割当先を行に出す
    await until(() => /演目「一番手」に固定/.test(page.text(`#em-outputs [data-device="${kiosk.code}"] [data-assignment]`) || '')
      && !page.$(`#em-outputs [data-device="${kiosk.code}"]`).classList.contains('open'), { msg: '割当先の表示' });
    assert.match(page.text('#em-inputs'), /KVM-1/);

    // 大会の NG 語
    tab(page, 'ng');
    set(page, page.$('#em-ng-word'), '大会のNG');
    click(page, page.$('#em-ng-add'));
    await until(() => page.$('#em-ng .tag')?.textContent.includes('大会のNG'), { msg: '大会の NG 語' });
  } finally {
    page.close();
  }
});

test('管理画面のルート: サーバ管理はサーバ管理者だけ・テナント管理はテナント管理者だけ・大会の管理は大会管理者も（ほかは 404、未ログインはログインへ）', async () => {
  // メンバーは、サーバ管理の試験の「停止」でログインが解除されている → ログインし直す
  assert.equal((await login(member.client, member.authn)).status, 200);
  assert.equal((await sa.client.get('/sys')).status, 200);
  assert.equal((await admin.client.get('/sys')).status, 404);
  assert.equal((await admin.client.get('/t/demo/admin')).status, 200);
  assert.equal((await member.client.get('/t/demo/admin')).status, 404);
  assert.equal((await admin.client.get('/t/demo/lt1/manage')).status, 200);
  assert.equal((await member.client.get('/t/demo/lt1/manage')).status, 404, '発表者は大会の管理を開けない');
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role, event_id) VALUES ($1, $2, 'event_admin', $3)", [tA, member.userId, ev.eventId]);
  assert.equal((await member.client.get('/t/demo/lt1/manage')).status, 200, '大会管理者は開ける');
  const anon = env.client();
  for (const p of ['/sys', '/t/demo/admin', '/t/demo/lt1/manage']) {
    const r = await anon.get(p);
    assert.deepEqual([r.status, r.headers.get('location')], [302, `/login?returnTo=${encodeURIComponent(p)}`], p);
  }
});
