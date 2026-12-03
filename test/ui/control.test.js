'use strict';

// 画面: 会場コントロール（public/control.html・js/control.js）。実物の画面の JS を jsdom で動かし、ボタンを押して確かめる。
// 仕様: doc/v2/06_api_realtime.md §4.3・§4.5、01 §4.9、v1 の room_order_memo_spec.md（並び替え・運用メモ）

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask, waitFor } = require('../helpers/socket');
const { openPage, until, click } = require('../helpers/ui');
const { postWebhook, published } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
let env;
let tA;
let ev;
let p2;
let kvm;
let ov;
let admin;
let member;

const one = async (text, params) => (await env.su.query(text, params)).rows[0];

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  await env.su.query("UPDATE programs SET title = '一番目', sort_order = 1 WHERE id = $1", [ev.programId]);
  p2 = (await one(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, '二番目', $4, 2) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  )).id;
  await env.su.query("INSERT INTO tracks (tenant_id, event_id, slug, name, sort_order) VALUES ($1, $2, 'sub', 'サブ', 2)", [tA, ev.eventId]);
  kvm = (await one(
    "INSERT INTO devices (tenant_id, code, kind, io_class, name, media_server_id) VALUES ($1, 'kvm-1', 'nanokvm', 'input', 'KVM 一号', $2) RETURNING id",
    [tA, env.mediaServerId],
  )).id;
  ov = (await one("INSERT INTO devices (tenant_id, code, kind, io_class, name) VALUES ($1, 'ov-1', 'overlay', 'input', 'PIP 送出') RETURNING id", [tA])).id;
  for (const d of [kvm, ov]) await env.su.query('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1, $2, $3)', [d, ev.eventId, tA]);
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

const track = async () => one('SELECT * FROM tracks WHERE id = $1', [ev.trackId]);
const program = async (id) => one('SELECT * FROM programs WHERE id = $1', [id]);
const rows = (page) => page.$$('#c-rooms tr');
const rowOf = (page, title) => rows(page).find((tr) => tr.querySelector('td:nth-child(2) div').textContent.replace('▶ ', '') === title);
const buttonIn = (tr, text) => [...tr.querySelectorAll('button')].find((b) => b.textContent === text);

test('会場コントロール: 表示・入力ソース・待機・並び替え・運用メモ・参加 QR・PIP をボタンで操作できる', async () => {
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main/control', { html: 'control.html', script: 'control.js' });
  const other = await socketOf(env, admin.client, sockets); // 別の会場コントロール
  try {
    await until(() => rows(page).length === 2, { msg: '演目の一覧' });
    assert.equal(page.text('#c-title'), 'LT 大会 / メイン — 会場コントロール');
    assert.equal(page.text('#c-active'), '待機画面（演目未選択）');
    assert.match(page.text('#c-url-live'), /\/t\/demo\/lt1\/tr\/main\/live$/);
    // トラックの切替リンク（2 つあるので出る）
    assert.ok(!page.$('#c-tracks').classList.contains('hidden'));
    assert.equal(page.$('#c-tracks a').getAttribute('href'), '/t/demo/lt1/tr/sub/control');
    await other.emitWithAck('event:join', { eventId: ev.eventId });
    await other.emitWithAck('control:join', { trackId: ev.trackId });

    // 表示（画面共有のまま）
    await until(() => rowOf(page, '一番目').querySelectorAll('select option').length === 2, { msg: 'ソースの選択肢（NanoKVM）' });
    assert.equal(rowOf(page, '一番目').querySelectorAll('select option')[1].textContent, 'KVM 一号 ○'); // 配信していない
    // NanoKVM が配信を始める（中継サーバの Webhook）→ 取り直すと「●LIVE」
    assert.equal(await postWebhook(env, published('lt-dev-kvm-1', 'lt-dev-kvm-1', 'TR_kvm')), 200);
    click(page, page.$('#c-refresh'));
    await until(() => rowOf(page, '一番目').querySelectorAll('select option')[1].textContent === 'KVM 一号 ●LIVE', { msg: 'NanoKVM の配信中' });
    assert.ok(page.$$('#c-devices .live-badge.on').length === 1, 'NanoKVM の一覧にも LIVE');
    // 発表者が配信を始める（演目の画面共有の部屋）→ live:status ですぐに「● LIVE」
    assert.equal(await postWebhook(env, published(`lt-${ev.programId}`, `lt-present-${ev.programId}`, 'TR_scr')), 200);
    await until(() => rowOf(page, '一番目').querySelector('.live-badge.on'), { msg: '演目の配信中' });
    assert.equal(rowOf(page, '二番目').querySelector('.live-badge.on'), null);
    click(page, buttonIn(rowOf(page, '一番目'), '表示'));
    await until(async () => (await track()).on_air_program_id === ev.programId, { msg: 'オンエア' });
    await until(() => page.text('#c-active') === '▶ 一番目', { msg: '表示中の見出し' });

    // 二番目を NanoKVM で表示（ソースを選んでから「表示」）
    const sel = rowOf(page, '二番目').querySelector('select');
    sel.value = `dev:${kvm}`;
    sel.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    click(page, buttonIn(rowOf(page, '二番目'), '表示'));
    await until(async () => (await track()).on_air_program_id === p2, { msg: '二番目をオンエア' });
    const pr = await program(p2);
    assert.deepEqual([pr.source_kind, pr.source_device_id], ['device', kvm]);

    // 待機へ
    click(page, page.$('#c-standby'));
    await until(async () => (await track()).on_air_program_id === null, { msg: '待機' });

    // 並び替え（▼）。ほかの画面にも programs:order が届く
    const order = waitFor(other, 'programs:order');
    click(page, buttonIn(rowOf(page, '一番目'), '▼'));
    assert.deepEqual((await order).order, [p2, ev.programId]);
    assert.equal((await program(p2)).sort_order, 1);
    await until(() => rows(page)[0].textContent.includes('二番目'), { msg: '並びの表示' });

    // 運用メモ（Enter で保存。ほかの会場コントロールにも届く）
    const memoGot = waitFor(other, 'program:memo');
    const memo = page.$(`[data-memo-for="${ev.programId}"]`);
    // 空の行は「＋ メモ」だけ（入力欄は畳む。2026-12-02）。押すと欄を出して入力へ
    const memoAdd = memo.previousElementSibling;
    assert.equal(memoAdd.textContent, '＋ メモ');
    assert.deepEqual([memoAdd.classList.contains('hidden'), memo.classList.contains('hidden')], [false, true]);
    click(page, memoAdd);
    assert.deepEqual([memoAdd.classList.contains('hidden'), memo.classList.contains('hidden')], [true, false]);
    assert.equal(page.window.document.activeElement, memo);
    memo.value = '照明を落とす';
    memo.dispatchEvent(new page.window.Event('input', { bubbles: true }));
    memo.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    assert.deepEqual(await memoGot, { programId: ev.programId, memo: '照明を落とす' });
    assert.equal((await program(ev.programId)).control_memo, '照明を落とす');
    memo.blur(); // 欄を離れる（メモがあるので欄は出したまま）
    assert.ok(!memo.classList.contains('hidden'));
    // ほかの画面からのメモの変更は、入力していない欄に反映される
    await other.emitWithAck('program:set-memo', { programId: p2, memo: '別端末から' });
    await until(() => page.$(`[data-memo-for="${p2}"]`).value === '別端末から', { msg: '別端末のメモ' });
    assert.ok(!page.$(`[data-memo-for="${p2}"]`).classList.contains('hidden'), 'メモが入った行は欄を出す');
    // 空にして欄を離れると「＋ メモ」に戻る
    await other.emitWithAck('program:set-memo', { programId: p2, memo: '' });
    await until(() => page.$(`[data-memo-for="${p2}"]`).classList.contains('hidden'), { msg: '空のメモは畳む' });
    assert.ok(!page.$(`[data-memo-for="${p2}"]`).previousElementSibling.classList.contains('hidden'));

    // 参加 QR
    click(page, page.$('#c-qr'));
    await until(async () => (await track()).qr_visible === true, { msg: 'QR を出す' });
    await until(() => page.text('#c-qr') === '参加QR 表示中', { msg: 'QR のボタン' }); // PIP と同じ書き方（「：」は入れない）

    // PIP: 演目ごとの表示（PIP の文字もボタンの中。「：」は入れない）と、トラックの送出元
    assert.equal(rowOf(page, '一番目').querySelector('.ctl-pip').textContent, 'PIP 非表示', 'ボタンの外に「PIP」の文字を置かない');
    click(page, buttonIn(rowOf(page, '一番目'), 'PIP 非表示'));
    await until(async () => (await program(ev.programId)).overlay_visible === true, { msg: 'PIP の表示' });
    await until(() => buttonIn(rowOf(page, '一番目'), 'PIP 表示中'), { msg: 'PIP のボタン' });
    await until(() => page.$$('#o-device option').length === 2, { msg: '送出元の選択肢' });
    const dev = page.$('#o-device');
    dev.value = ov;
    dev.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    await until(async () => (await track()).overlay_device_id === ov, { msg: '送出元' });

    // ほかの端末のオンエアにも追従する
    await other.emitWithAck('track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
    await until(() => page.text('#c-active') === '▶ 一番目', { msg: 'ほかの端末の切替' });

    // ポップアップ（プレビュー・一括プレビュー・オーバーレイ編集）はトラックの URL
    click(page, page.$('#o-popout'));
    click(page, page.$('#c-multiview'));
    click(page, buttonIn(rowOf(page, '二番目'), 'プレビュー'));
    click(page, page.$('#c-devices .ctl-dev button'));
    assert.deepEqual(page.opened.map((o) => o.href.split('?')[0]), [
      '/t/demo/lt1/tr/main/overlay-edit', '/t/demo/lt1/tr/main/multiview', '/t/demo/lt1/tr/main/preview', '/t/demo/lt1/tr/main/preview',
    ]);
    // 行の「プレビュー」は、入力ソースが NanoKVM の演目でも発表者の画面共有（v1 と同じ。preview-token の kind: 'screen'）
    const rowQ = new URLSearchParams(page.opened[2].href.split('?')[1]);
    assert.deepEqual([rowQ.get('programId'), rowQ.get('kind'), rowQ.get('label')], [p2, 'screen', '二番目（画面共有）']);
    // NanoKVM の映像は「配信デバイスの状況」の欄から（今までどおり）
    const devQ = new URLSearchParams(page.opened[3].href.split('?')[1]);
    assert.deepEqual([devQ.get('deviceId'), devQ.get('kind'), devQ.get('label')], [kvm, null, 'KVM 一号']);

    // 演目ごとの発表ページ（新しいタブ）
    const present = rowOf(page, '二番目').querySelector('.ctl-act a.ctl-present');
    assert.equal(present.textContent, '発表ページ');
    assert.equal(present.getAttribute('href'), `/t/demo/lt1/p/${p2}/present`);
    assert.deepEqual([present.getAttribute('target'), present.getAttribute('rel')], ['_blank', 'noopener']);
  } finally {
    page.close();
  }
});

test('会場コントロール: トラックの切り替えは、そのトラックの別のウィンドウで開く（この画面は移らない）。テーマの切り替えは画面の上', async () => {
  const opened = [];
  const win = { focused: 0, location: { href: 'about:blank' }, focus() { this.focused += 1; } };
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main/control', {
    html: 'control.html', script: 'control.js',
    setup: (w) => { w.open = (url, name, features) => { opened.push({ url, name, features }); return win; }; },
  });
  try {
    await until(() => rows(page).length === 2, { msg: '演目の一覧' });
    assert.ok(page.$('.head .theme-toggle'), 'テーマの切り替え（左のメニューが無いので画面の上）');
    const ev2 = new page.window.MouseEvent('click', { bubbles: true, cancelable: true });
    page.$('#c-tracks a').dispatchEvent(ev2);
    assert.ok(ev2.defaultPrevented, 'この画面（Stream Deck をつなぐ画面）は移らない');
    assert.deepEqual(opened, [{ url: '', name: 'ltcs_ctl_t_demo_lt1_tr_sub_control', features: 'width=1280,height=860' }]);
    assert.equal(win.location.href, '/t/demo/lt1/tr/sub/control');
    assert.equal(win.focused, 1);
    assert.equal(page.navigations.length, 0);
  } finally {
    page.close();
  }
});

/**
 * 画面の Socket で、name の要求の最初の 1 回だけ応答が届かなかったことにする（TIMEOUT。サーバは処理する。切断で応答が
 * 消えた・サーバが重いときと同じ見え方）。画面が送った要求の名前を calls に残す。openPage の setup に渡す。
 */
function ackLost(name, calls) {
  return (w) => {
    const make = w.io;
    w.io = (...args) => {
      const s = make(...args);
      const timeout = s.timeout.bind(s);
      let lost = false;
      s.timeout = (ms) => {
        const t = timeout(ms);
        return {
          emit(event, payload, cb) {
            calls.push(event);
            if (event !== name || lost) return t.emit(event, payload, cb);
            lost = true;
            t.emit(event, payload, () => {});
            setTimeout(() => cb(new Error('operation has timed out')), 0);
            return t;
          },
        };
      };
      return s;
    };
  };
}

test('会場コントロール: 入るときに応答が無ければ（TIMEOUT）、少し待って入り直す。「できない」を出していても、入り直せたら戻す', async () => {
  await env.su.query("UPDATE programs SET control_memo = '入り直しの確認' WHERE id = $1", [ev.programId]);
  const calls = [];
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main/control', {
    html: 'control.html', script: 'control.js', setup: ackLost('control:join', calls),
  });
  try {
    await until(() => /応答がありません/.test(page.text('#c-msg')), { msg: '応答なしの知らせ' });
    assert.ok(page.$('#c-fatal').classList.contains('hidden'), '「できない」にしない');
    assert.equal(page.$(`[data-memo-for="${ev.programId}"]`).value, '', 'まだ入れていない（運用メモは control:join の応答）');
    await until(() => calls.filter((c) => c === 'control:join').length === 2, { ms: 6000, msg: '3 秒後に入り直す' });
    await until(() => page.$(`[data-memo-for="${ev.programId}"]`).value === '入り直しの確認', { msg: '入り直して運用メモ' });

    // 進行できなくなった（room:left）→ つながり直して入れたら戻す
    const s = page.sockets[0];
    env.io.of('/').sockets.get(s.id).emit('room:left', { kind: 'control', id: ev.trackId, reason: 'forbidden' });
    await until(() => !page.$('#c-fatal').classList.contains('hidden'), { msg: '「できない」' });
    assert.ok(page.$('#c-main').classList.contains('hidden'));
    s.disconnect();
    s.connect();
    await until(() => page.$('#c-fatal').classList.contains('hidden') && !page.$('#c-main').classList.contains('hidden'), { msg: '入り直して戻る' });
  } finally {
    page.close();
  }
});

// 一覧の読み直しと知らせの順序（遅れて返った一覧で元に戻さない）の試験は control_refresh.test.js（画面を 1 つだけ開くファイル）にある

test('会場コントロール: 進行の権限が無い人には「できない」と出す', async () => {
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/control', { html: 'control.html', script: 'control.js' });
  try {
    await until(() => !page.$('#c-fatal').classList.contains('hidden'), { msg: '権限なしの表示' });
    assert.equal(page.text('#c-fatal-msg'), 'この操作はできません。');
  } finally {
    page.close();
  }
});
