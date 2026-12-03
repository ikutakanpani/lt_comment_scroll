'use strict';

// 画面: モデレーター（public/moderation.html・js/moderation.js）。実物の画面の JS を jsdom で動かし、ボタンを押して確かめる。
// 仕様: doc/v2/06_api_realtime.md §2.5・§4（mod:event:{id}）、04 §4.3

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask, waitFor } = require('../helpers/socket');
const { openPage, until, click, holdFetch } = require('../helpers/ui');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
let env;
let tA;
let ev;
let p2;
let admin;
let member;

const one = async (text, params) => (await env.su.query(text, params)).rows[0];

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  await env.su.query("UPDATE programs SET title = '一番目' WHERE id = $1", [ev.programId]);
  const t2 = (await one("INSERT INTO tracks (tenant_id, event_id, slug, name, sort_order) VALUES ($1, $2, 'sub', 'サブ', 2) RETURNING id", [tA, ev.eventId])).id;
  p2 = (await one(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id) VALUES ($1, $2, $3, 'サブの演目', $4) RETURNING id",
    [tA, ev.eventId, t2, env.mediaServerId],
  )).id;
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

const rowOf = (page, body) => page.$$('.mod-row').find((r) => r.querySelector('.mod-body').textContent === body);
const buttonIn = (node, text) => [...node.querySelectorAll('button')].find((b) => b.textContent === text);

test('モデレーター画面: コメントの追従・非表示・再表示・削除・投影・NG 語（トラックをまたいで演目を選べる）', async () => {
  const poster = await socketOf(env, member.client, sockets);
  const viewer = await socketOf(env, member.client, sockets);
  await ask(viewer, 'program:join', { programId: ev.programId });
  const first = (await ask(poster, 'comment:create', { programId: ev.programId, body: '最初の声' })).comment;
  const page = await openPage(env, admin.client, '/t/demo/lt1/moderation', { html: 'moderation.html', script: 'moderation.js' });
  try {
    await until(() => page.text('#mod-title') === '「LT 大会」モデレーション', { msg: '見出し' });
    // 今の画面で開く（共通の枠を出す。テーマの切り替えは枠の中。2026-12-01 利用者の判断。09 §3.1）
    assert.ok(!page.$('body').hasAttribute('data-shell-window'));
    assert.equal(page.$('#mod-main .head .theme-toggle'), null, '画面の上には置かない（枠にある）');
    // 保留中の更新の知らせは、見出しの行の件数の場所（一覧の上に空きを取らない。出入りで一覧は動かない。2026-12-02）
    assert.equal(page.$('#mod-pending').parentElement, page.$('#mod-count').parentElement);
    assert.ok(page.$('#mod-pending').closest('.ops-card-head'));
    assert.equal(page.$('#mod-list').previousElementSibling.className, 'ops-card-head');
    // 演目の選択（トラックごとのまとまり）
    assert.deepEqual(page.$$('#mod-room optgroup').map((g) => g.getAttribute('label')), ['メイン', 'サブ']);
    await until(() => rowOf(page, '最初の声'), { msg: '履歴' });
    // 新しい投稿が届く
    await ask(poster, 'comment:create', { programId: ev.programId, body: '二つ目の声' });
    await until(() => rowOf(page, '二つ目の声'), { msg: '新しい投稿' });

    // 非表示（視聴者には消える）→ 行は残り「再表示」が出る
    const gone = waitFor(viewer, 'comment:remove', { filter: (x) => x.commentId === first.id });
    click(page, buttonIn(rowOf(page, '最初の声'), '非表示'));
    assert.ok(await gone, '視聴者から消える');
    await until(() => buttonIn(rowOf(page, '最初の声'), '再表示'), { msg: '再表示のボタン' });
    assert.equal((await one('SELECT status FROM comments WHERE id = $1', [first.id])).status, 'hidden');
    click(page, buttonIn(rowOf(page, '最初の声'), '再表示'));
    await until(() => buttonIn(rowOf(page, '最初の声'), '非表示'), { msg: '再表示した' });

    // 固定表示 → 投影の状態に出る
    click(page, buttonIn(rowOf(page, '最初の声'), '📌 投影（固定）'));
    await until(() => page.text('#mod-proj .mod-proj-label') === '📌 固定表示中', { msg: '固定表示' });
    // ほかの人（会場コントロール）の投影の解除も届く
    const ctl = await socketOf(env, admin.client, sockets);
    await ask(ctl, 'control:projection', { programId: ev.programId, kind: 'none' });
    await until(() => page.text('#mod-proj') === '投影中のコメントはありません。', { msg: '投影の解除が届く' });
    // 一覧で投影（見えている並び）
    click(page, page.$('#lp-go'));
    await until(() => page.text('#mod-proj .mod-proj-label') === '📋 一覧を投影中', { msg: '一覧の投影' });
    const proj = (await one('SELECT projection FROM programs WHERE id = $1', [ev.programId])).projection;
    assert.equal(proj.kind, 'list');
    assert.equal(proj.title, '新着コメント');

    // 削除は行の「…」の中（赤い塗りのボタンは並べない。09 §3.3）。確認は「はい」
    assert.equal(buttonIn(rowOf(page, '二つ目の声'), '削除'), undefined, '行には削除のボタンを出さない');
    click(page, rowOf(page, '二つ目の声').querySelector('.more-btn'));
    const del = await until(() => page.$$('.popmenu button').find((b) => b.textContent === '削除'), { msg: '「…」のメニュー' });
    assert.ok(del.classList.contains('danger'), '削除は赤い文字');
    click(page, del);
    await until(() => !rowOf(page, '二つ目の声'), { msg: '削除' });
    assert.equal(page.$('.popmenu'), null, 'メニューは閉じる');
    assert.equal((await env.su.query("SELECT 1 FROM comments WHERE body = '二つ目の声'")).rowCount, 0);

    // 別のトラックの演目へ
    const sel = page.$('#mod-room');
    sel.value = p2;
    sel.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    await until(() => page.text('#mod-count') === '全 0 件中 0 件を表示', { msg: '演目の切替' });
    await ask(poster, 'comment:create', { programId: p2, body: 'サブへ' });
    await until(() => rowOf(page, 'サブへ'), { msg: 'サブの演目の投稿' });

    // NG 語（この大会だけ）
    await until(() => page.text('#ng-list') === 'NG 語は未登録です。', { msg: 'NG 語の一覧' });
    page.$('#ng-input').value = 'だめ';
    click(page, page.$('#ng-add'));
    await until(() => page.$$('#ng-list .tag').length === 1, { msg: 'NG 語の追加' });
    assert.equal((await env.su.query("SELECT 1 FROM ng_words WHERE word = 'だめ' AND event_id = $1", [ev.eventId])).rowCount, 1);
    click(page, page.$('#ng-list .tag button'));
    await until(() => page.text('#ng-list') === 'NG 語は未登録です。', { msg: 'NG 語の削除' });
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

test('モデレーター画面: 入るときの応答なし（TIMEOUT）は少し待って入り直す。つなぎ直したら、切れている間のオンエア（▶・案内）・演目の変化を取り直す', async () => {
  // メインのトラックに 2 つ目の演目（一番目の後ろ）
  const p3 = (await one(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, '二番目', $4, 5) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  )).id;
  const ctl = await socketOf(env, admin.client, sockets); // 別の端末の会場コントロール
  const poster = await socketOf(env, member.client, sockets);
  const calls = [];
  const page = await openPage(env, admin.client, '/t/demo/lt1/moderation', {
    html: 'moderation.html', script: 'moderation.js', setup: ackLost('moderation:join', calls),
  });
  const option = (id) => page.$$('#mod-room option').find((o) => o.value === id);
  try {
    await until(() => page.text('#mod-title') === '「LT 大会」モデレーション', { msg: '見出し' });
    // 1) 入るときに応答が無い（切断で応答が消えた・サーバが重い）: 「できません」にせず、3 秒後に入り直す
    await until(() => /応答がありません/.test(page.text('#mod-msg')), { msg: '応答なしの知らせ' });
    assert.ok(page.$('#mod-fatal').classList.contains('hidden'), '「できません」にしない');
    assert.ok(!calls.includes('event:join'));
    await until(() => calls.filter((c) => c === 'moderation:join').length === 2, { ms: 6000, msg: '3 秒後に入り直す' });
    await until(() => calls.includes('event:join'), { msg: '大会のルームにも入る' });
    assert.equal(page.$('#mod-room').value, ev.programId);
    // 入り直した後は、オンエアの切替がその場で届く（▶ と、見ている演目のトラックの案内）
    await ask(ctl, 'track:set-on-air', { trackId: ev.trackId, programId: p3 });
    await until(() => option(p3).textContent === '▶ 二番目', { msg: 'オンエアの ▶' });
    await until(() => page.text('#mod-stage-note').includes('メインでオンエア中の演目は「二番目」です。'), { msg: 'オンエアの案内' });

    // 2) 切れている間にオンエアが替わった（知らせは届かない）→ つなぎ直したら ▶ と案内を取り直す
    const s = page.sockets[0];
    s.disconnect();
    await until(() => page.text('#mod-conn') === '切断（再接続中…）', { msg: '切断の表示' });
    await ask(ctl, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(option(p3).textContent, '▶ 二番目', '切れている間の知らせは届かない');
    s.connect();
    await until(() => option(ev.programId).textContent === '▶ 一番目', { msg: 'つなぎ直して ▶ を取り直す' });
    assert.equal(option(p3).textContent, '二番目');
    assert.equal(page.text('#mod-stage-note'), '', 'オンエア中の演目を見ているので案内は出さない');
    assert.equal(page.text('#mod-conn'), '接続中');

    // 3) 見ていた演目が切れている間に削除された → つなぎ直したら先頭の演目へ移り、そのコメントを読む
    const sel = page.$('#mod-room');
    sel.value = p3;
    sel.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    await until(() => page.text('#mod-count') === '全 0 件中 0 件を表示', { msg: '二番目へ' });
    s.disconnect();
    await ask(poster, 'comment:create', { programId: ev.programId, body: 'つなぎ直しの確認' });
    await env.su.query('DELETE FROM programs WHERE id = $1', [p3]);
    s.connect();
    await until(() => page.$('#mod-room').value === ev.programId && !option(p3), { msg: '先頭の演目へ移る' });
    await until(() => rowOf(page, 'つなぎ直しの確認'), { msg: '移った先のコメント' });

    // 4) 「できません」（room:left）を出していても、つながり直して入れたら戻す
    env.io.of('/').sockets.get(s.id).emit('room:left', { kind: 'moderation', id: ev.eventId, reason: 'forbidden' });
    await until(() => !page.$('#mod-fatal').classList.contains('hidden'), { msg: '「できません」' });
    s.disconnect();
    s.connect();
    await until(() => page.$('#mod-fatal').classList.contains('hidden') && !page.$('#mod-main').classList.contains('hidden'), { msg: '入り直して戻る' });
  } finally {
    page.close();
  }
});

test('モデレーター画面: つなぎ直しで演目の一覧を読む間に届いたオンエアの知らせは、遅れて返った一覧より優先する（▶ を古い演目に戻さない）', async () => {
  const ctl = await socketOf(env, admin.client, sockets);
  await ask(ctl, 'track:set-on-air', { trackId: ev.trackId, programId: null });
  const h = holdFetch('/api/t/demo/e/lt1'); // 大会の中身。サーバは読み終えたが、画面へはまだ届かない状態を作る
  const page = await openPage(env, admin.client, '/t/demo/lt1/moderation', { html: 'moderation.html', script: 'moderation.js', setup: h.setup });
  const option = (id) => page.$$('#mod-room option').find((o) => o.value === id);
  try {
    // 「接続中」は最初から出ているので、大会のルームに入れた（オンエアの知らせが届く）ことを確かめてから切る
    await until(() => page.sockets.length && page.sockets[0].connected && option(ev.programId), { msg: '開いた' });
    // 「つながった・一覧が出た」だけでは、まだ大会のルームに入り終えていないことがある（入る前に送った知らせは届かない。
    // 並行して動く試験が多いときに落ちた。2026-12-03）。サーバの側で、ルームに入ったことを確かめてから送る
    const inRoom = (name) => !!env.io.sockets.adapter.rooms.get(name)?.has(page.sockets[0].id);
    await until(() => inRoom(`event:${ev.eventId}`) && inRoom(`mod:event:${ev.eventId}`), { msg: '大会のルームに入った' });
    await ask(ctl, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
    await until(() => option(ev.programId).textContent === '▶ 一番目', { msg: '知らせが届く' });
    await ask(ctl, 'track:set-on-air', { trackId: ev.trackId, programId: null });
    await until(() => option(ev.programId).textContent === '一番目', { msg: 'オンエアなし' });
    const s = page.sockets[0];
    s.disconnect();
    await until(() => page.text('#mod-conn') === '切断（再接続中…）', { msg: '切断' });
    h.on = true;
    s.connect();
    // つなぎ直して入り、一覧を読み直す（サーバは読み終えた: オンエアなし）。その応答を止めている間にオンエアが替わる
    await until(() => h.held.length === 1, { msg: '一覧の読み直し' });
    await ask(ctl, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
    await until(() => option(ev.programId).textContent === '▶ 一番目', { msg: '知らせで ▶' });
    h.release();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(option(ev.programId).textContent, '▶ 一番目', '遅れて返った一覧で ▶ を外さない');
    assert.equal(page.text('#mod-conn'), '接続中');
  } finally {
    h.release();
    page.close();
  }
});

test('モデレーター画面: 権限の無い人には出さない', async () => {
  const page = await openPage(env, member.client, '/t/demo/lt1/moderation', { html: 'moderation.html', script: 'moderation.js' });
  try {
    await until(() => !page.$('#mod-fatal').classList.contains('hidden'), { msg: '権限なし' });
    assert.match(page.text('#mod-fatal-msg'), /モデレーションはできません/);
  } finally {
    page.close();
  }
});
