'use strict';

// 管理画面: v2 へ移すときに抜けていた v1 の機能を戻したもの（2026-12-01）。実物の画面の JS を jsdom で動かす。
//   - 大会の管理: 演目の「…」の「発表ページを開く」「発表ページの URL をコピー」（v1 は部屋ごとの発表者 URL を開けた・写せた）
//   - 大会の管理・テナント管理: 発表者モニターの IoT 番号（#16）と、状態の文言の取り直し（画面が見えている間 5 秒ごと。
//     行は作り直さない＝開いた欄・書きかけはそのまま。08 §11「v1 と同じ」）
//   - 数: 大会の管理の演目の行に表示中のコメントの数、テナント管理の大会の行に演目の数（v1 の一覧の列）
// 仕様: doc/v2/09_portal_pwa.md §2.12・§7.2、08 §11

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { openPage, until, click } = require('../helpers/ui');

const authnFactory = () => new SoftAuthenticator();
let env;
let tA;
let ev;
let admin;
let lcdDev; // 発表者モニター（IoT 番号 16。lt1 に割り当てる）
let lcdState = { state: 'pending' }; // 偽の発表者モニターの部品が返す状態（試験の中で変える）

test.before(async () => {
  env = await startTestApp({ socket: true, pages: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  // 表示中 2 件・非表示 1 件のコメント
  for (const status of ['visible', 'visible', 'hidden']) {
    await env.su.query(
      "INSERT INTO comments (tenant_id, event_id, program_id, display_name, body, status) VALUES ($1, $2, $3, '名前', '本文', $4)",
      [tA, ev.eventId, ev.programId, status],
    );
  }
  // 発表者モニター: 描画プロセスの代わりに、状態だけを返す偽物（起動の側 src/server.js が app.locals に置くもの）
  await env.su.query('INSERT INTO tenant_iot_numbers (tenant_id, iot_number) VALUES ($1, 16), ($1, 17)', [tA]);
  env.app.locals.presenterLcd = { statusOf: () => lcdState };
  const r = await admin.client.post('/api/t/demo/admin/devices', { kind: 'lcd', name: '手元の液晶', iotNumber: 16 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  lcdDev = r.body.device;
  assert.equal((await admin.client.put(`/api/t/demo/admin/devices/${lcdDev.id}/assignment`, { eventId: ev.eventId })).status, 200);
});
test.after(async () => { await env?.stop(); });
test.beforeEach(() => env.deps.limiter.reset());

const btnIn = (node, text) => node && [...node.querySelectorAll('button')].find((b) => b.textContent === text);
const set = (page, node, value) => {
  node.value = value;
  node.dispatchEvent(new page.window.Event('input', { bubbles: true }));
  node.dispatchEvent(new page.window.Event('change', { bubbles: true }));
};
const tab = (page, id) => click(page, page.$(`[data-tab="${id}"]`));
// 行の「…」を開いて項目を押す。押した項目を返す
const menu = (page, row, label) => {
  click(page, row.querySelector('.more-btn'));
  const items = page.$$('.popmenu button');
  const item = items.find((b) => b.textContent === label);
  if (!item) throw new Error(`「…」に「${label}」がありません（${items.map((b) => b.textContent).join('・')}）`);
  click(page, item);
  return item;
};
const openRow = (page, row, label) => {
  if (!row.classList.contains('open')) click(page, btnIn(row, label));
  return row;
};
// 画面が見えているか（document.visibilityState）を変える
const setVisible = (page, visible) => {
  Object.defineProperty(page.document, 'visibilityState', { configurable: true, get: () => (visible ? 'visible' : 'hidden') });
  page.document.dispatchEvent(new page.window.Event('visibilitychange'));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('大会の管理: 演目の「…」から発表ページを開く・URL を写す（写せなければ選んで写せる欄）。演目の行に表示中のコメントの数', async () => {
  const copied = [];
  const prompts = [];
  const page = await openPage(env, admin.client, '/t/demo/lt1/manage#programs', {
    html: 'event-manage.html',
    script: 'event-manage.js',
    setup: (w) => {
      w.isSecureContext = true;
      Object.defineProperty(w.navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { copied.push(t); } } });
      w.prompt = (message, value) => { prompts.push({ message, value }); return null; };
    },
  });
  const url = `/t/demo/lt1/p/${ev.programId}/present`;
  try {
    const row = await until(() => page.$(`[data-program="${ev.programId}"]`), { msg: '演目の行' });
    // 表示中のコメントの数（非表示は数えない）
    assert.match(row.querySelector('.arow-meta').textContent, /コメント 2/);
    // 補足は既定と違うものだけ（中継サーバがトラックの見出しと同じ・入力が画面共有なら出さない。2026-12-02）
    assert.doesNotMatch(row.querySelector('.arow-meta').textContent, /中継: |入力: /);
    assert.match(page.text('[data-track="main"] .tr-head .arow-meta'), /中継サーバ: .+?（既定）/);
    // 「…」の中（削除は最後の赤い文字のまま）
    click(page, row.querySelector('.more-btn'));
    assert.deepEqual(page.$$('.popmenu button').map((b) => b.textContent), ['発表ページを開く', '発表ページの URL をコピー', '削除']);
    click(page, row.querySelector('.more-btn')); // 閉じる

    // 開く: 新しいタブ（大会の管理の画面は残す）
    menu(page, row, '発表ページを開く');
    assert.deepEqual(page.opened, [{ href: url, name: '_blank' }]);
    assert.equal((await admin.client.get(url)).status, 200, '大会・テナントの管理者は発表ページを開ける');

    // URL を写す（クリップボード）
    menu(page, page.$(`[data-program="${ev.programId}"]`), '発表ページの URL をコピー');
    await until(() => copied.length === 1, { msg: 'コピー' });
    assert.equal(copied[0], `${ORIGIN}${url}`);
    await until(() => /「演目」の発表ページの URL をコピーしました/.test(page.text('#em-msg') || ''), { msg: `知らせ（${page.text('#em-msg')}）` });
    // 写せないブラウザ（http など）: URL を選んで写せる欄を出す
    Object.defineProperty(page.window.navigator, 'clipboard', { configurable: true, value: undefined });
    menu(page, page.$(`[data-program="${ev.programId}"]`), '発表ページの URL をコピー');
    await until(() => prompts.length === 1, { msg: '写す欄' });
    assert.equal(prompts[0].value, `${ORIGIN}${url}`);
    assert.match(prompts[0].message, /発表ページの URL/);
  } finally {
    page.close();
  }
});

test('大会の管理: 発表者モニターの IoT 番号（#16）と、状態の文言の取り直し（画面が見えている間だけ。行・開いた欄・選びかけはそのまま）', async () => {
  lcdState = { state: 'pending' };
  let polls = 0; // デバイスの一覧の取得の回数
  const page = await openPage(env, admin.client, '/t/demo/lt1/manage#devices', {
    html: 'event-manage.html',
    script: 'event-manage.js',
    setup: (w) => {
      w.__lcdPollMs = 200; // 本番は 5 秒
      const f = w.fetch;
      w.fetch = (input, init) => {
        if (/\/devices$/.test(String(input))) polls += 1;
        return f(input, init);
      };
    },
  });
  const status = () => page.$(`[data-lcd-status="${lcdDev.id}"]`);
  try {
    const row = await until(() => page.$(`#em-outputs [data-device="${lcdDev.code}"]`), { msg: '発表者モニターの行' });
    assert.match(row.querySelector('.arow-meta').textContent, /IoT 番号 #16/);
    assert.equal(status().textContent, '… 確認中');
    // 割当先の欄を開いて、演目を選びかける（保存しない）
    openRow(page, row, '割当先を変える');
    const pick = row.querySelector('select[aria-label="手元の液晶 の演目の固定"]');
    set(page, pick, ev.programId);

    // 状態が変わる → 文言だけ書き換わる（行・開いた欄・選びかけはそのまま）
    lcdState = { state: 'ok', online: true, width: 320, height: 240 };
    await until(() => status().textContent === '● 表示中（320×240）', { msg: `取り直し（${status().textContent}）` });
    assert.ok(status().classList.contains('ok'));
    assert.equal(page.$(`#em-outputs [data-device="${lcdDev.code}"]`), row, '行は作り直さない');
    assert.ok(row.classList.contains('open'), '開いた欄はそのまま');
    assert.equal(row.querySelector('select[aria-label="手元の液晶 の演目の固定"]'), pick);
    assert.equal(pick.value, ev.programId, '選びかけはそのまま');

    // 画面が見えない間は取りに行かない
    setVisible(page, false);
    await sleep(300); // 途中の取得が終わるのを待つ
    const before = polls;
    assert.ok(before >= 2, `最初の読み込みと取り直しで一覧を取っている（${before} 回）`);
    lcdState = { state: 'ok', online: false };
    await sleep(800);
    assert.equal(polls, before, '見えない間は取りに行かない');
    assert.equal(status().textContent, '● 表示中（320×240）');
    // 見えるようになったら、すぐ取り直す
    setVisible(page, true);
    await until(() => status().textContent === '○ 機器がオフライン（つながると表示されます）', { ms: 1500, msg: `見えたらすぐ（${status().textContent}）` });
  } finally {
    page.close();
  }
});

test('テナント管理: 大会の行に演目の数。発表者モニターの行に IoT 番号（#16）と、取り直す状態の文言（開いた設定・選びかけはそのまま）', async () => {
  lcdState = { state: 'pending' };
  const page = await openPage(env, admin.client, '/t/demo/admin#devices', {
    html: 'tenant-admin.html', script: 'tenant-admin.js', setup: (w) => { w.__lcdPollMs = 200; },
  });
  const status = () => page.$(`[data-lcd-status="${lcdDev.id}"]`);
  try {
    const row = await until(() => page.$(`#ta-devices [data-device="${lcdDev.code}"]`), { msg: '発表者モニターの行' });
    assert.match(row.querySelector('.arow-meta').textContent, /IoT 番号 #16/);
    assert.equal(status().textContent, '… 確認中');
    // 設定を開いて、IoT 番号を選びかける（保存しない）
    openRow(page, row, '設定');
    const iot = row.querySelector('select[aria-label="手元の液晶 の IoT 番号"]');
    set(page, iot, '17');
    lcdState = { state: 'error', code: 'network' };
    await until(() => status().textContent === '⚠ IoT サーバに接続できません', { msg: `取り直し（${status().textContent}）` });
    assert.ok(status().classList.contains('warn'));
    assert.equal(page.$(`#ta-devices [data-device="${lcdDev.code}"]`), row, '行は作り直さない');
    assert.ok(row.classList.contains('open'));
    assert.equal(row.querySelector('select[aria-label="手元の液晶 の IoT 番号"]').value, '17', '選びかけはそのまま');
    assert.equal((await env.su.query('SELECT iot_number FROM devices WHERE id = $1', [lcdDev.id])).rows[0].iot_number, 16);

    // 大会の行の演目の数（v1 の大会の一覧の「部屋数」）
    tab(page, 'events');
    const evRow = await until(() => page.$('#ta-events [data-event="lt1"]'), { msg: '大会の行' });
    const n = (await env.su.query('SELECT count(*)::int AS n FROM programs WHERE event_id = $1', [ev.eventId])).rows[0].n;
    assert.match(evRow.querySelector('.arow-meta').textContent, new RegExp(`演目 ${n}`));
    // URL の名前は行に出さない（「…」の「大会ページの URL をコピー」から。2026-12-02）
    assert.doesNotMatch(evRow.querySelector('.arow-meta').textContent, /lt1/);
    click(page, evRow.querySelector('.more-btn'));
    assert.ok(page.$$('.popmenu button').some((b) => b.textContent === '大会ページの URL をコピー'));
    click(page, evRow.querySelector('.more-btn')); // 閉じる
    // デバイスの識別子（code）も行には出さず、開いた欄の下に
    assert.doesNotMatch(row.querySelector('.arow-meta').textContent, new RegExp(lcdDev.code));
    assert.equal(row.querySelector('.arow-body .dev-code').textContent, `識別子（code）: ${lcdDev.code}`);
  } finally {
    page.close();
  }
});
