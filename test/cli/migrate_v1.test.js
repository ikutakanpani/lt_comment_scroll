'use strict';

// v1 からの移行（ltcs migrate-v1）と v1 の URL の転送。仕様: doc/v2/10_migration_cutover.md §3・§7・§9
//   v1 の SQLite（試験用に v1 の最終の形で作る）→ 使い捨ての PostgreSQL。CLI の run() を同じプロセスで呼ぶ。
//   移した後に、v1 のキーのままの NanoKVM・キオスクが動くこと（現場の機器の設定を変えない）も確かめる。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { makeV1Db } = require('../helpers/v1db');
const { run } = require('../../src/cli/index');
const { legacyKey, parseEnvFile, clean } = require('../../src/cli/migrateV1');

const DAY = 86_400_000;
const now = Date.now();
const hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
const id = () => crypto.randomUUID();
const RLO = String.fromCodePoint(0x202e); // 表示の向きを入れ替える文字

// ---- v1 のデータ ----
const E4 = id();
const E3 = id();
const EBAD = id();
const EDUP = id();
const R1 = id();
const R2 = id();
const R3 = id();
const R4 = id();
const C1 = id();
const C2 = id();
const C3 = id();
const C4 = id();
const C5 = id();
const KVM = id();
const KVM2 = id();
const PI = id();
const LCD = id();
const LCD2 = id();
const OVL = id();
const BAD = id();
const longAuthor = 'a'.repeat(100);
// v1 が画面から発行したキーは 24 バイトの base64url（32 文字）
const KVM_KEY = 'kvmKey-0123456789abcdefghijklmnop';
const PI_KEY = 'piKey-0123456789abcdefghijklmnopq';
const OVL_KEY = 'ovlKey-0123456789abcdefghijklmnop';

let env;
let dir;
let sqlite;
let envFile;

test.before(async () => {
  env = await startTestApp({ pages: true });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ltcs-v1-'));
  sqlite = path.join(dir, 'lt_comment.db');
  envFile = path.join(dir, 'v1.env');
  fs.writeFileSync(envFile, [
    '# v1 の env', 'ADMIN_PASSCODE=old', 'LIVEKIT_URL=wss://webrtc.example.test', 'export LIVEKIT_API_KEY="key-v1"',
    "LIVEKIT_API_SECRET='v1-secret-0123456789abcdef'", 'PREVIEW_SERVICE_KEY=preview-key-1  # 変換', 'NG_WORD_MODE=block',
    `LIVEKIT_DEVICES='{"stage-a":{"key":"short","roomId":"x"}}'`,
  ].join('\n'));
  makeV1Db(sqlite, {
    events: [
      { id: E4, slug: 'demoEvent004', title: '第4回 Demo', created_at: now - 30 * DAY, control_key: 'ck4', active_room_id: R1, overlay_x: 60, qr_visible: 1, overlay_lock_geometry: 0 },
      { id: E3, slug: 'demoEvent003', title: '第3回 Demo', created_at: now - 300 * DAY, control_key: 'ck3', active_room_id: id() },
      { id: EBAD, slug: '-weird_slug', title: `${RLO}変な slug`, created_at: now - 400 * DAY },
      { id: EDUP, slug: 'demoevent004', title: '小文字で重なる', created_at: now - 25 * DAY }, // 後から作った方に -2
    ],
    rooms: [
      { id: R1, event_id: E4, title: '一番手', status: 'open', created_at: now - 20 * DAY, sort_order: 1, presenter_key: 'pk1', source_kind: 'device', source_device_id: KVM,
        overlay_visible: 1, projection: JSON.stringify({ kind: 'pin', id: C1 }), control_memo: '照明' },
      { id: R2, event_id: E4, title: '二番手', status: 'closed', created_at: now - 20 * DAY, sort_order: 2, source_kind: 'device', source_device_id: KVM2,
        projection: JSON.stringify({ kind: 'list', title: '上位', ids: [id()] }) },
      { id: R3, event_id: E4, title: 'あ'.repeat(130), created_at: now - 20 * DAY, sort_order: now - 20 * DAY }, // v1 の新しい部屋は sort_order に作成時刻（ミリ秒）
      { id: R4, event_id: E3, title: '昔の演目', created_at: now - 300 * DAY },
    ],
    comments: [
      { id: C1, room_id: R1, author_id: 'author-a', author_secret: 's1', display_name: '名前', body: 'こんにちは', created_at: now - 2 * DAY, updated_at: now - 2 * DAY },
      { id: C2, room_id: R1, author_id: 'author-b', author_secret: 's2', display_name: 'B', body: '消された', status: 'hidden', edited: 1, created_at: now - 2 * DAY, updated_at: now - DAY },
      { id: C3, room_id: R1, author_id: 'author-c', author_secret: 's3', display_name: 'な'.repeat(40), body: `${RLO}逆さ`, created_at: now - 2 * DAY, updated_at: now - 2 * DAY },
      { id: C4, room_id: R4, author_id: longAuthor, author_secret: 's4', display_name: '昔の人', body: '昔のコメント', created_at: now - 300 * DAY, updated_at: now - 300 * DAY },
      { id: C5, room_id: R1, author_id: 'author-d', author_secret: 's5', display_name: '空', body: `${RLO}  `, created_at: now - 2 * DAY, updated_at: now - 2 * DAY },
    ],
    reactions: [
      { comment_id: C1, author_id: 'author-b', type: 'like', created_at: now - DAY },
      { comment_id: C1, author_id: 'author-b', type: 'smile', created_at: now - DAY },
      { comment_id: C1, author_id: 'author-c', type: 'heart', created_at: now - DAY },
      { comment_id: C4, author_id: longAuthor, type: 'like', created_at: now - 300 * DAY },
      { comment_id: C5, author_id: 'author-a', type: 'like', created_at: now - DAY },
    ],
    ng_words: [
      { event_id: E4, word: 'ばか', created_at: now - 10 * DAY },
      { event_id: E4, word: 'x'.repeat(70), created_at: now - 10 * DAY },
    ],
    settings: [
      { key: 'site_title', value: 'Demo LT', updated_at: now },
      { key: 'poster_notice', value: '投稿は節度をもって', updated_at: now },
      { key: 'stream_quality', value: 'high', updated_at: now },
    ],
    devices: [
      { id: KVM, device_id: 'nanokvm-01', kind: 'nanokvm', label: '演台の PC', key_hash: hex(KVM_KEY), created_at: now - 100 * DAY, updated_at: now - 100 * DAY },
      { id: KVM2, device_id: 'nanokvm-02', kind: 'nanokvm', label: '', key_hash: '', created_at: now - 100 * DAY, updated_at: now - 100 * DAY },
      { id: PI, device_id: 'raspi-01', kind: 'raspi', label: '右モニター', key_hash: hex(PI_KEY), dm_scale: 2, created_at: now - 100 * DAY, updated_at: now - 100 * DAY },
      { id: LCD, device_id: 'lcd-01', kind: 'lcd', label: '液晶', key_hash: '', iot_device: 101, created_at: now - 100 * DAY, updated_at: now - 100 * DAY },
      { id: LCD2, device_id: 'lcd-02', kind: 'lcd', label: '番号なし', key_hash: '', created_at: now - 100 * DAY, updated_at: now - 100 * DAY },
      { id: OVL, device_id: 'overlay-01', kind: 'overlay', label: 'PIP', key_hash: hex(OVL_KEY), created_at: now - 100 * DAY, updated_at: now - 100 * DAY },
      { id: BAD, device_id: 'bad id!', kind: 'nanokvm', label: '形が違う', key_hash: '', created_at: now - 100 * DAY, updated_at: now - 100 * DAY },
    ],
    event_devices: [
      { event_id: E4, device_id: KVM, created_at: now - 50 * DAY },
      { event_id: E3, device_id: KVM2, created_at: now - 300 * DAY },
      { event_id: E3, device_id: PI, created_at: now - 300 * DAY, display_mode: 'live' },
      { event_id: E4, device_id: PI, created_at: now - 40 * DAY, display_mode: 'display' },
      { event_id: E4, device_id: LCD, created_at: now - 40 * DAY },
      { event_id: E4, device_id: OVL, created_at: now - 40 * DAY },
    ],
  });
});
test.after(async () => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  await env?.stop();
});

async function cli(args) {
  const out = [];
  const err = [];
  const code = await run(args, {
    env: { DATABASE_SYSTEM_URL: env.db.systemUrl, LTCS_MASTER_KEY: env.masterKey, PUBLIC_ORIGIN: ORIGIN, SUDO_USER: 'operator' },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const one = async (sql, params) => (await env.su.query(sql, params)).rows[0];
const ARGS = ['migrate-v1', '--tenant', 'demo', '--tenant-name', 'Demo'];

test('小物: v1 の env の読み方・投稿者の識別子・文字の掃除', () => {
  assert.deepEqual(parseEnvFile('# c\nA=1\nexport B="x y"\nC=\'z\'\nD=v # note\nbad line'), { A: '1', B: 'x y', C: 'z', D: 'v' });
  assert.deepEqual(legacyKey('author-a'), { key: 'author-a', hashed: false });
  const h = legacyKey('a'.repeat(100));
  assert.equal(h.hashed, true);
  assert.match(h.key, /^h[0-9a-f]{63}$/);
  assert.equal(legacyKey('a'.repeat(100)).key, h.key, '同じ人は同じ形');
  assert.equal(clean(`${RLO}abc\u0007`), 'abc');
});

test('試し（--dry-run）: 照合表と判断を出し、DB は変えない。使い方の誤りは 2', async () => {
  const r = await cli([...ARGS, '--sqlite', sqlite, '--v1-env', envFile, '--dry-run']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /試し。DB は変えていません/);
  assert.match(r.out, /大会: 4 → 4/);
  assert.match(r.out, /コメント: 5 → 4（本文が空・演目が無い 1）/);
  assert.match(r.out, /リアクション: 5 → 3（種類が無い 1・コメントが無い 1）/);
  assert.match(r.out, /demoEvent004 → \/t\/demo\/demoEvent004「第4回 Demo」: 公開/);
  assert.match(r.out, /demoevent004 → \/t\/demo\/demoevent004-2「小文字で重なる」: 公開/);
  assert.match(r.out, /【要対応】機器 stage-a: v1 の env のキーが v2 の形/);
  assert.match(r.out, /demoEvent003 → \/t\/demo\/demoEvent003「第3回 Demo」: 終了/);
  assert.match(r.out, /【要対応】発表者モニター lcd-02: IoT 番号が無い/);
  assert.match(r.out, /【要対応】機器 bad id!: 識別子が v2 の形/);
  assert.equal((await env.su.query("SELECT 1 FROM tenants WHERE slug = 'demo'")).rowCount, 0, 'DB は変えない');
  assert.equal((await env.su.query("SELECT 1 FROM media_servers WHERE api_key = 'key-v1'")).rowCount, 0);

  assert.equal((await cli(['migrate-v1', '--sqlite', sqlite])).code, 2);
  assert.equal((await cli([...ARGS, '--sqlite', sqlite, '--publish-since', 'きのう'])).code, 2);
  const missing = await cli([...ARGS, '--sqlite', path.join(dir, 'none.db'), '--v1-env', envFile]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /v1 の SQLite がありません/);
  const noEnv = await cli([...ARGS, '--sqlite', sqlite]);
  assert.equal(noEnv.code, 1);
  assert.match(noEnv.err, /LIVEKIT_API_KEY・LIVEKIT_API_SECRET がありません/);
  // 中継サーバの URL に既定は無い（v1 の env に LIVEKIT_URL が要る。2026-12-03）
  const noUrlEnv = path.join(dir, 'v1-no-url.env');
  fs.writeFileSync(noUrlEnv, fs.readFileSync(envFile, 'utf8').split('\n').filter((l) => !l.startsWith('LIVEKIT_URL=')).join('\n'));
  const noUrl = await cli([...ARGS, '--sqlite', sqlite, '--v1-env', noUrlEnv]);
  assert.equal(noUrl.code, 1);
  assert.match(noUrl.err, /LIVEKIT_URL（wss:\/\/ホスト名）がありません/);
});

test('移行: テナント・設定・中継サーバ VM1・大会（公開/終了・slug の直し）・演目・コメント・リアクション・NG 語・機器・括り付けと割当', async () => {
  const r = await cli([...ARGS, '--sqlite', sqlite, '--v1-env', envFile]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /v1 からの移行（完了）/);
  assert.match(r.out, /sudo ltcs backup --label after-migrate/);
  const t = await one("SELECT id, name, settings FROM tenants WHERE slug = 'demo'");
  assert.deepEqual(t.settings, { ngWordMode: 'block', posterNotice: '投稿は節度をもって', streamQuality: 'high' });
  assert.equal((await one("SELECT value FROM server_settings WHERE key = 'site_title'")).value, 'Demo LT');
  // 中継サーバ（Secret は暗号化・互換モードの受け口・変換キー・テナントの既定）
  const ms = await one("SELECT * FROM media_servers WHERE api_key = 'key-v1'");
  assert.deepEqual([ms.name, ms.ws_url, ms.api_url, ms.fallback_url], ['VM1', 'wss://webrtc.example.test', 'https://webrtc.example.test', 'wss://webrtc.example.test/fb/ingest']);
  assert.equal(env.deps.cipher.decryptString(ms.api_secret_enc, 'media_server'), 'v1-secret-0123456789abcdef');
  assert.ok(Buffer.from(ms.preview_key_hash).equals(crypto.createHash('sha256').update('preview-key-1').digest()));
  assert.equal((await one('SELECT is_default FROM tenant_media_servers WHERE tenant_id = $1 AND media_server_id = $2', [t.id, ms.id])).is_default, true);
  // 大会（ID はそのまま。公開・終了は直近 60 日の動き。slug の直し）
  const evs = Object.fromEntries((await env.su.query('SELECT id, slug, title, status FROM events WHERE tenant_id = $1', [t.id])).rows.map((e) => [e.id, e]));
  assert.deepEqual([E4, E3, EBAD, EDUP].map((x) => evs[x].status), ['published', 'archived', 'archived', 'published']);
  assert.equal(evs[E4].slug, 'demoEvent004');
  assert.equal(evs[E3].slug, 'demoEvent003');
  assert.match(evs[EBAD].slug, /^ev-[0-9a-f]{12}$/);
  assert.equal(evs[EBAD].title, '変な slug', '表示の向きを入れ替える文字は落とす');
  assert.equal(evs[EDUP].slug, 'demoevent004-2');
  // メイン トラック（オンエア・PIP の送出元・座標・QR）
  const tr = await one("SELECT * FROM tracks WHERE event_id = $1 AND slug = 'main'", [E4]);
  assert.deepEqual([tr.name, tr.on_air_program_id, tr.overlay_device_id, tr.overlay_x, tr.qr_visible, tr.overlay_lock_geometry, tr.default_media_server_id],
    ['メイン', R1, OVL, 60, true, false, ms.id]);
  assert.equal((await one("SELECT on_air_program_id FROM tracks WHERE event_id = $1", [E3])).on_air_program_id, null, '見つからないオンエアは待機');
  // 演目（入力ソース・投影・題名の切り詰め・受付）
  const p1 = await one('SELECT * FROM programs WHERE id = $1', [R1]);
  assert.deepEqual([p1.source_kind, p1.source_device_id, p1.projection, p1.control_memo, p1.overlay_visible, p1.media_server_id],
    ['device', KVM, { kind: 'pin', id: C1 }, '照明', true, ms.id]);
  const p2 = await one('SELECT * FROM programs WHERE id = $1', [R2]);
  assert.deepEqual([p2.source_kind, p2.projection, p2.status], ['screen', null, 'closed'], '括り付いていない NanoKVM・消えたコメントの投影は外す');
  assert.equal([...(await one('SELECT title FROM programs WHERE id = $1', [R3])).title].length, 100);
  // 並びは v1 のまま、大会ごとに 1, 2, 3… と振り直す（v1 の sort_order のミリ秒は v2 の int に入らない）
  const order = (await env.su.query('SELECT id, sort_order FROM programs WHERE event_id = $1 ORDER BY sort_order', [E4])).rows;
  assert.deepEqual(order.map((x) => [x.id, x.sort_order]), [[R1, 1], [R2, 2], [R3, 3]]);
  assert.equal((await one('SELECT sort_order FROM programs WHERE id = $1', [R4])).sort_order, 1);
  // コメント（投稿者は legacy_author・切り詰め・空は移さない）
  const cs = (await env.su.query('SELECT id, legacy_author, display_name, body, status, edited, author_user_id FROM comments WHERE tenant_id = $1', [t.id])).rows;
  assert.equal(cs.length, 4);
  const c = Object.fromEntries(cs.map((x) => [x.id, x]));
  assert.deepEqual([c[C1].legacy_author, c[C1].author_user_id, c[C2].status, c[C2].edited], ['author-a', null, 'hidden', true]);
  assert.equal([...c[C3].display_name].length, 32);
  assert.equal(c[C3].body, '逆さ');
  assert.equal(c[C4].legacy_author, legacyKey(longAuthor).key);
  assert.ok(!c[C5]);
  // リアクション（l: ＋ v1 の投稿者）
  const rs = (await env.su.query('SELECT comment_id, actor_key, type FROM reactions WHERE tenant_id = $1 ORDER BY comment_id, type', [t.id])).rows;
  assert.equal(rs.length, 3);
  assert.ok(rs.some((x) => x.comment_id === C1 && x.actor_key === 'l:author-b' && x.type === 'smile'));
  assert.ok(rs.some((x) => x.comment_id === C4 && x.actor_key === `l:${legacyKey(longAuthor).key}`));
  // NG 語（大会ごと。長すぎは入れない）
  assert.deepEqual((await env.su.query('SELECT word FROM ng_words WHERE event_id = $1', [E4])).rows.map((x) => x.word), ['ばか']);
  // 機器（code は v1 の device_id。キーのハッシュ・種類・ホーム・IoT 番号・大きさ）
  const ds = Object.fromEntries((await env.su.query('SELECT * FROM devices WHERE tenant_id = $1', [t.id])).rows.map((x) => [x.code, x]));
  assert.deepEqual(Object.keys(ds).sort(), ['lcd-01', 'nanokvm-01', 'nanokvm-02', 'overlay-01', 'raspi-01']);
  assert.deepEqual([ds['raspi-01'].kind, ds['raspi-01'].settings, ds['raspi-01'].name], ['kiosk', { dmScale: 2 }, '右モニター']);
  assert.deepEqual([ds['nanokvm-01'].media_server_id, ds['nanokvm-02'].key_hash, ds['nanokvm-02'].name], [ms.id, null, 'nanokvm-02']);
  assert.deepEqual([ds['lcd-01'].iot_number, ds['lcd-01'].key_hash], [101, null]);
  assert.equal((await one('SELECT tenant_id FROM tenant_iot_numbers WHERE iot_number = 101')).tenant_id, t.id);
  // 括り付け（入力）・割当（出力は最新の大会・追従・表示モード）
  assert.equal((await env.su.query('SELECT 1 FROM device_event_bindings WHERE tenant_id = $1', [t.id])).rowCount, 3);
  const a = await one('SELECT * FROM device_output_assignments WHERE device_id = $1', [PI]);
  assert.deepEqual([a.event_id, a.track_id, a.mode, a.display_mode], [E4, tr.id, 'follow_track', 'display']);
  assert.equal((await one('SELECT event_id FROM device_output_assignments WHERE device_id = $1', [LCD])).event_id, E4);
  // 転送表・監査ログ
  assert.equal((await env.su.query('SELECT 1 FROM legacy_event_slugs')).rowCount, 4);
  const audit = await one("SELECT actor_kind, actor_label, details FROM audit_logs WHERE action = 'system.migrate_legacy'");
  assert.deepEqual([audit.actor_kind, audit.actor_label, audit.details.counts['コメント']], ['cli', 'operator', { v1: 5, v2: 4 }]);

  // もう一度は断る（空の DB に 1 回だけ）
  const again = await cli([...ARGS, '--sqlite', sqlite, '--v1-env', envFile]);
  assert.equal(again.code, 1);
  assert.match(again.err, /すでにあります/);
});

test('移した後: v1 のキーのままの NanoKVM・キオスクが動く（現場の機器の設定を変えない）', async () => {
  await env.media.reload();
  const kvm = env.client();
  const tok = await kvm.post('/api/livekit/device-token', {}, { headers: { 'x-device-key': KVM_KEY } });
  assert.equal(tok.status, 200, JSON.stringify(tok.body));
  assert.deepEqual([tok.body.deviceId, tok.body.roomId, tok.body.url], ['nanokvm-01', 'dev-nanokvm-01', 'wss://webrtc.example.test']);
  const kiosk = env.client();
  const res = await kiosk.post('/api/kiosk/resolve', { key: PI_KEY });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.assigned, true);
  assert.match(res.body.view, /^\/t\/demo\/demoEvent004\/tr\/main\/display/);
});

test('v1 の URL の転送: 参加者・モニター・発表は 301、運営の画面は 302、クエリは引き継がない、知らない slug は 404', async () => {
  const c = env.client();
  const loc = async (p) => {
    const r = await c.get(p);
    return [r.status, r.headers.get('location')];
  };
  const B = '/t/demo/demoEvent004';
  assert.deepEqual(await loc('/demoEvent004'), [301, B]);
  assert.deepEqual(await loc('/demoEvent004/'), [301, B]);
  assert.deepEqual(await loc(`/demoEvent004/room/${R1}`), [301, `${B}/p/${R1}`]);
  assert.deepEqual(await loc(`/demoEvent004/display/${R1}`), [301, `${B}/p/${R1}/display`]);
  assert.deepEqual(await loc(`/demoEvent004/live/${R1}`), [301, `${B}/p/${R1}/live`]);
  assert.deepEqual(await loc(`/demoEvent004/present/${R1}?key=pk1`), [301, `${B}/p/${R1}/present`]);
  assert.deepEqual(await loc('/demoEvent004/stage/display'), [301, `${B}/tr/main/display`]);
  assert.deepEqual(await loc('/demoEvent004/stage/live'), [301, `${B}/tr/main/live`]);
  assert.deepEqual(await loc('/demoEvent004/control?key=ck4'), [302, `${B}/tr/main/control`]);
  assert.deepEqual(await loc('/demoEvent004/deck?key=ck4'), [302, `${B}/tr/main/control`]);
  assert.deepEqual(await loc('/demoEvent004/multiview'), [302, `${B}/tr/main/multiview`]);
  assert.deepEqual(await loc('/demoEvent004/preview'), [302, `${B}/tr/main/preview`]);
  assert.deepEqual(await loc('/demoEvent004/overlay-edit'), [302, `${B}/tr/main/overlay-edit`]);
  assert.deepEqual(await loc('/demoevent004'), [301, '/t/demo/demoevent004-2']);
  const weird = await loc('/-weird_slug');
  assert.equal(weird[0], 301);
  assert.match(weird[1], /^\/t\/demo\/ev-[0-9a-f]{12}$/);
  assert.deepEqual(await loc('/admin'), [302, '/portal']);
  assert.deepEqual(await loc('/admin/moderation'), [302, '/portal']);
  assert.equal((await c.get('/nosuchslug')).status, 404);
  assert.equal((await c.get('/demoEvent004/room/not-a-uuid')).status, 404);
  assert.equal((await c.get('/kiosk')).status, 200, 'キオスクは転送しない');
  assert.equal((await c.get('/portal')).status, 302, 'v2 の画面は横取りしない（未ログインはログインへ）');
});
