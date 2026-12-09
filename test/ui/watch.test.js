'use strict';

// 画面: トラック視聴・演目ページ（watch.html・js/watch.js）。実物の画面の JS を jsdom で動かす（LiveKit の接続は偽物）。
// 仕様: doc/v2/09_portal_pwa.md §2.8・§2.9、06 §4

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask } = require('../helpers/socket');
const { openPage, until, click } = require('../helpers/ui');
const { verify, addMediaServer, postWebhook, published, unpublished } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
let env;
let tA;
let ev;
let p2;
let admin;
let member;
let other;

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  await env.su.query("UPDATE programs SET title = '一番目' WHERE id = $1", [ev.programId]);
  p2 = (await env.su.query("INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, '二番目', $4, 2) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId])).rows[0].id;
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  other = await newUser(env, authnFactory, { tenantId: tA, email: 'o@example.com', nickname: 'ほかの人' });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

const items = (page) => page.$$('#w-feed .msg');
const itemOf = (page, body) => items(page).find((n) => n.querySelector('.bubble').textContent === body);
const btnIn = (node, text) => [...node.querySelectorAll('button')].find((b) => b.textContent === text);
// 「…」・「☺＋」を押して出たメニューの項目を押す（09 §3.3）
const pick = (page, anchor, match) => {
  click(page, anchor);
  const item = page.$$('.popmenu button').find((b) => (typeof match === 'string' ? b.textContent === match : match(b)));
  assert.ok(item, `メニューの項目: ${match}`);
  click(page, item);
};

test('トラック視聴: オンエアの演目の映像とコメント。投稿・リアクション・自分のコメントの編集削除、オンエアの切替の案内', async () => {
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const poster = await socketOf(env, other.client, sockets);
  await ask(poster, 'comment:create', { programId: ev.programId, body: 'ほかの人の声' });
  let sw = null; // 偽の Service Worker（制御中）。視聴の画面は新しい版でも勝手に読み直さない（09 §4.4）
  const setup = (w) => {
    sw = new w.EventTarget();
    sw.controller = {};
    sw.register = async () => ({ update: async () => {} });
    Object.defineProperty(w.navigator, 'serviceWorker', { configurable: true, value: sw });
  };
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main', {
    html: 'watch.html', script: 'watch.js', prompt: '直した',
    setup: (w) => { setup(w); w.__switchNoticeMs = 400; }, // 切り替わった知らせを早く消す（本番は 6 秒）
  });
  try {
    await until(() => page.text('#w-title') === '一番目' && itemOf(page, 'ほかの人の声'), { msg: '演目とコメント' });
    sw.dispatchEvent(new page.window.Event('controllerchange'));
    assert.equal(page.text('#pwa-update span'), '新しい版があります。配信・視聴が終わってから更新してください。');
    assert.deepEqual(page.navigations, [], '勝手に読み直さない');
    await until(() => globalThis.__livekit.connects.length === 1, { msg: '映像' });
    assert.equal(itemOf(page, 'ほかの人の声').querySelector('.more-btn'), null, 'ほかの人のコメントは直せない（「…」を出さない）');
    // 簡易リアクション: 全種類をいつも並べる（数が 0 のものは絵文字だけ。09 §3.3）
    assert.deepEqual([...itemOf(page, 'ほかの人の声').querySelectorAll('.react-chip')].map((b) => [b.getAttribute('data-type'), b.textContent]),
      [['like', '👍'], ['smile', '😄'], ['cry', '😢'], ['surprise', '😲'], ['praise', '🎉']]);
    // 投稿
    page.$('#w-input').value = '私の声';
    click(page, page.$('#w-send'));
    await until(() => itemOf(page, '私の声'), { msg: '投稿' });
    assert.ok(itemOf(page, '私の声').classList.contains('own'));
    // リアクション（ほかの人のコメント）: 1 回押せば付く
    const chip = () => itemOf(page, 'ほかの人の声').querySelector('.react-chip[data-type="like"]');
    click(page, chip());
    await until(() => chip() && chip().classList.contains('on'), { msg: 'リアクション' });
    assert.equal(chip().textContent, '👍 1');
    // もう一度押すと外れる（数が 0 に戻れば絵文字だけ）
    click(page, chip());
    await until(() => chip() && !chip().classList.contains('on') && chip().textContent === '👍', { msg: 'リアクションを外す' });
    // 自分のコメントの編集・削除（「…」の中）
    pick(page, itemOf(page, '私の声').querySelector('.more-btn'), '編集');
    await until(() => itemOf(page, '直した'), { msg: '編集' });
    pick(page, itemOf(page, '直した').querySelector('.more-btn'), '削除');
    await until(() => !itemOf(page, '直した'), { msg: '削除' });
    // ほかの人の新しい投稿が届く
    await ask(poster, 'comment:create', { programId: ev.programId, body: '追加の声' });
    await until(() => itemOf(page, '追加の声'), { msg: '新しい投稿' });
    // オンエアの切替 → 案内と、前の演目に戻るボタン。案内は少しすると消える（09 §2.8）
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: p2 });
    await until(() => page.text('#w-title') === '二番目', { msg: '切替' });
    assert.match(page.text('#w-switched'), /次の演目「二番目」に切り替わりました（前の演目:「一番目」）/);
    assert.equal(items(page).length, 0, '一覧は新しい演目へ');
    click(page, btnIn(page.$('#w-switched'), '前の演目に戻る'));
    assert.deepEqual(page.navigations, [`/t/demo/lt1/p/${ev.programId}`]);
    await until(() => page.$('#w-switched').classList.contains('hidden'), { msg: '案内が自動で消える' });
  } finally {
    page.close();
  }
});

test('視聴: モデレーターが非表示にしたコメントは消え、再表示したら、開いたままの画面でも時刻の順の位置に戻る（流れるコメントには流さない）', async () => {
  const p3 = (await env.su.query(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, sort_order, media_server_id) VALUES ($1, $2, $3, '再表示の演目', 9, $4) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  )).rows[0].id;
  // 投稿するのは、この試験だけの利用者（続けて投稿するので、ほかの試験の投稿者の回数の制限を使わない）
  const writer = await newUser(env, authnFactory, { tenantId: tA, email: 'reshow@example.com', nickname: '投稿する人' });
  const poster = await socketOf(env, writer.client, sockets);
  await ask(poster, 'program:join', { programId: p3 });
  const send = async (body) => (await ask(poster, 'comment:create', { programId: p3, body })).comment;
  const a = await send('一つ目');
  const b = await send('二つ目');
  const c = await send('三つ目');
  const page = await openPage(env, member.client, `/t/demo/lt1/p/${p3}`, { html: 'watch.html', script: 'watch.js' });
  const bodies = () => items(page).map((n) => n.querySelector('.bubble').textContent);
  const mod = (id, op) => admin.client.post(`/api/t/demo/e/lt1/comments/${id}/${op}`);
  try {
    await until(() => bodies().length === 3, { msg: '一覧' });
    // 真ん中を非表示 → 消える
    assert.equal((await mod(b.id, 'hide')).status, 200);
    await until(() => bodies().join() === '一つ目,三つ目', { msg: '非表示で消える' });
    // 再表示 → 読み直さなくても、元の位置（時刻の順）に戻る
    assert.equal((await mod(b.id, 'unhide')).status, 200);
    await until(() => bodies().join() === '一つ目,二つ目,三つ目', { msg: `再表示で戻る（いまは ${bodies().join()}）` });
    // 戻ったコメントにもリアクションできる（控えにも戻っている）
    assert.ok(itemOf(page, '二つ目').querySelector('button'), '操作の札がある');
    // 末尾・先頭のコメントでも同じ
    for (const [x, want] of [[c, '一つ目,二つ目'], [a, '二つ目,三つ目']]) {
      assert.equal((await mod(x.id, 'hide')).status, 200);
      await until(() => bodies().join() === want, { msg: '非表示' });
      assert.equal((await mod(x.id, 'unhide')).status, 200);
      await until(() => bodies().join() === '一つ目,二つ目,三つ目', { msg: `再表示（いまは ${bodies().join()}）` });
    }
    // 本人の編集（一覧にあるコメントの comment:update）は、今までどおりその場で書き換わる（増えない）
    assert.ok((await ask(poster, 'comment:edit', { commentId: a.id, body: '一つ目（直した）' })).comment);
    await until(() => bodies().join() === '一つ目（直した）,二つ目,三つ目', { msg: '編集' });
  } finally {
    page.close();
  }
});

test('演目ページ: その演目だけ。受付終了は閲覧だけ（投稿欄を止める）', async () => {
  await env.su.query("UPDATE programs SET status = 'closed' WHERE id = $1", [p2]);
  const page = await openPage(env, member.client, `/t/demo/lt1/p/${p2}`, { html: 'watch.html', script: 'watch.js' });
  try {
    await until(() => page.text('#w-title') === '二番目', { msg: '演目' });
    await until(() => !page.$('#w-closed').classList.contains('hidden'), { msg: '受付終了' });
    assert.equal(page.$('#w-input').disabled, true);
    assert.ok(page.$('#w-stage').classList.contains('hidden'), '演目ページは映像を出さない');
    assert.equal(globalThis.__livekit.connects.length, 0);
  } finally {
    page.close();
  }
});

test('トラック視聴: 中継サーバを付け替えた演目は、配信が始まったら新しいサーバへつなぎ直す（07 §4。会場モニターと同じ）', async () => {
  const SECRET3 = 'vm3-livekit-api-secret-abcdefghijklmn';
  const vm3 = await addMediaServer(env, { name: 'VM3', wsUrl: 'wss://vm3.example.test', apiKey: 'key-vm3', secret: SECRET3, tenantId: tA });
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js' });
  try {
    await until(() => page.text('#w-title') === '一番目' && globalThis.__livekit.connects.length === 1, { msg: 'VM1 へ接続' });
    assert.equal(globalThis.__livekit.connects[0].url, 'wss://webrtc.example.test');
    // 配信していない間に、トラックの中継サーバを VM3 へ付け替える（演目も一緒に移る。07 §4。画面には中継サーバを出さないので、
    // この時点ではつなぎ直さない）
    assert.ok((await admin.client.patch(`/api/t/demo/e/lt1/tracks/${ev.trackId}`, { defaultMediaServerId: vm3 })).body.moved >= 1);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(globalThis.__livekit.connects.length, 1);
    // 発表者が VM3 で配信を始める → live:status → 視聴のトークンを取り直して VM3 へ
    assert.equal(await postWebhook(env, published(`lt-${ev.programId}`, `lt-present-${ev.programId}`, 'TR_W'), { apiKey: 'key-vm3', secret: SECRET3 }), 200);
    await until(() => globalThis.__livekit.connects.length === 2, { msg: 'VM3 へつなぎ直し' });
    const last = globalThis.__livekit.connects[1];
    assert.deepEqual([last.url, verify(last.token, SECRET3).video.room], ['wss://vm3.example.test', `lt-${ev.programId}`]);
  } finally {
    page.close();
    // 後の試験のために戻す（トラックはテナントの既定＝VM1 に従う。演目も一緒に戻る）
    await postWebhook(env, unpublished(`lt-${ev.programId}`, `lt-present-${ev.programId}`, 'TR_W'), { apiKey: 'key-vm3', secret: SECRET3 });
    await admin.client.patch(`/api/t/demo/e/lt1/tracks/${ev.trackId}`, { defaultMediaServerId: null });
  }
});

test('投稿欄の 👏: 「👏」と 4〜8 個の「8」をすぐ投稿する（投稿欄の書きかけは残す）。トラック視聴は映像の上にもコメントを流す（💬 で ON/OFF）', async () => {
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const poster = await socketOf(env, other.client, sockets);
  await ask(poster, 'program:join', { programId: ev.programId });
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js' });
  try {
    await until(() => page.text('#w-title') === '一番目' && !page.$('#w-clap').disabled, { msg: '演目' });
    page.$('#w-input').value = '書きかけ';
    click(page, page.$('#w-clap'));
    await until(() => items(page).some((n) => /^👏8{4,8}$/.test(n.querySelector('.bubble').textContent)), { msg: '拍手' });
    assert.equal(page.$('#w-input').value, '書きかけ', '書きかけは消さない');
    // 流れるコメント: ほかの人の新しいコメントが映像の上に流れる
    await until(() => globalThis.__livekit.connects.length >= 1, { msg: '映像' });
    await ask(poster, 'comment:create', { programId: ev.programId, body: '流れるコメント' });
    await until(() => page.$$('#w-dm .dm-item').some((n) => n.textContent.includes('流れるコメント')), { msg: '映像の上に流れる' });
    // 💬 で止める（端末に覚える）。止めている間は流さない
    click(page, page.$('#w-dm-toggle'));
    assert.equal(page.$('#w-dm-toggle').getAttribute('aria-pressed'), 'false');
    assert.equal(page.$$('#w-dm .dm-item').length, 0, '流れている途中のものも消す');
    assert.equal(page.window.localStorage.getItem('ltcs_watch_dm'), '0');
    await ask(poster, 'comment:create', { programId: ev.programId, body: '止めている間' });
    await until(() => itemOf(page, '止めている間'), { msg: '一覧には出る' });
    assert.equal(page.$$('#w-dm .dm-item').length, 0, '流さない');
  } finally {
    page.close();
  }
});

test('演目ページ: オンエアが替わったら、開いている演目に関わらず次の演目へ移る（v1 と同じ）。自動切替を OFF にすると確かめる', async () => {
  await env.su.query("UPDATE programs SET status = 'open' WHERE id = $1", [p2]); // 前の試験で受付終了にした
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const page = await openPage(env, member.client, `/t/demo/lt1/p/${p2}`, {
    html: 'watch.html', script: 'watch.js', setup: (w) => { w.__switchNoticeMs = 400; },
  });
  try {
    await until(() => page.text('#w-title') === '二番目' && !page.$('#w-input').disabled, { msg: 'オンエアでない演目を開く' });
    assert.ok(!page.$('#w-auto').classList.contains('hidden'), '自動切替のボタン');
    assert.equal(page.$('#w-auto').getAttribute('aria-pressed'), 'true', '既定は ON');
    page.$('#w-input').value = '書きかけのコメント';
    // 待機に替わったときは移らない
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: null });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(page.text('#w-title'), '二番目');
    // オンエアがほかの演目に替わった → 移る（画面はそのまま。書きかけは残り、URL も替わる）
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
    await until(() => page.text('#w-title') === '一番目', { msg: '自動で移る' });
    assert.match(page.text('#w-switched'), /次の演目「一番目」に切り替わりました（前の演目:「二番目」）/);
    assert.equal(page.window.location.pathname, `/t/demo/lt1/p/${ev.programId}`);
    assert.equal(page.$('#w-input').value, '書きかけのコメント');
    assert.deepEqual(page.navigations, [], '読み直さない');
    // 前の演目に戻る（画面のまま。知らせは出し直さない）
    click(page, [...page.$('#w-switched').querySelectorAll('button')].find((b) => b.textContent === '前の演目に戻る'));
    await until(() => page.text('#w-title') === '二番目', { msg: '前の演目に戻る' });
    assert.ok(page.$('#w-switched').classList.contains('hidden'));
    assert.equal(page.window.location.pathname, `/t/demo/lt1/p/${p2}`);
    // 自動切替を OFF（端末に覚える）→ 替わっても移らず、確かめる（押すまで残す）
    click(page, page.$('#w-auto'));
    assert.equal(page.$('#w-auto').getAttribute('aria-pressed'), 'false');
    assert.equal(page.window.localStorage.getItem('ltcs_auto_follow'), '0');
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: null });
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
    await until(() => /演目が「一番目」に切り替わりました。切り替えますか？/.test(page.text('#w-switched')), { msg: '確かめる' });
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(!page.$('#w-switched').classList.contains('hidden'), '確かめる知らせは自動で消さない');
    assert.equal(page.text('#w-title'), '二番目', 'OFF では移らない');
    click(page, [...page.$('#w-switched').querySelectorAll('button')].find((b) => b.textContent === '切り替える'));
    await until(() => page.text('#w-title') === '一番目', { msg: '切り替える' });
  } finally {
    page.close();
  }
});

test('演目ページ: 受付を開け直したら、開いたままの画面でも投稿できる', async () => {
  const p4 = (await env.su.query(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order, status) VALUES ($1, $2, $3, '四番目', $4, 4, 'closed') RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  )).rows[0].id;
  const page = await openPage(env, member.client, `/t/demo/lt1/p/${p4}`, { html: 'watch.html', script: 'watch.js' });
  try {
    await until(() => page.text('#w-title') === '四番目' && page.$('#w-input').disabled, { msg: '受付終了' });
    assert.equal((await admin.client.patch(`/api/t/demo/e/lt1/programs/${p4}`, { status: 'open' })).status, 200);
    await until(() => !page.$('#w-input').disabled, { msg: '開け直し' });
    page.$('#w-input').value = '開いた';
    click(page, page.$('#w-send'));
    await until(() => itemOf(page, '開いた'), { msg: '投稿' });
  } finally {
    page.close();
  }
});
