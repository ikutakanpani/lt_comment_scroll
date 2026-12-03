'use strict';

// v1（SQLite）から v2（PostgreSQL）へのデータの移行（`ltcs migrate-v1`）。仕様: doc/v2/10_migration_cutover.md §3・§9
//   - 1 つのトランザクションで入れる（途中で失敗したら何も入らない。--dry-run は最後に取り消して報告だけ出す。呼び出し側）。
//   - 報告: 件数の照合表（v1・v2・差の理由）と、判断が要ったデータ（§3.2）の一覧。大会の公開・終了の判断も載せる。
//   - v1 にはアカウントが無いので、移るのは大会・演目・コメント・リアクション・NG 語・機器・設定と、v1 の env の中継サーバ。
//   - ID は v1 のまま（大会・演目・コメント・機器。v1 も UUID）。機器の code は v1 の device_id のまま（現場の機器の設定を変えない）。
//   - 文字列は v2 の規則に合わせる（表示の向きを入れ替える文字・制御文字を落とし、長すぎれば切り詰める。件数を報告）。

const fs = require('node:fs');
const crypto = require('node:crypto');
const { record } = require('../services/audit');
const { sha256 } = require('../services/crypto');
const media = require('../services/mediaServers');
const { publish } = require('../services/busBridge');
const { UUID_RE } = require('../db/context');

const REACTION_TYPES = ['like', 'smile', 'cry', 'surprise', 'praise'];
const EVENT_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const RESERVED_SLUGS = ['admin', 'api', 'new', 'settings'];
const DEVICE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const KIND_MAP = Object.freeze({ nanokvm: 'nanokvm', overlay: 'overlay', raspi: 'kiosk', lcd: 'lcd' });
const INPUT_KINDS = ['nanokvm', 'overlay'];
const QUALITIES = ['lite', 'standard', 'high'];
const CHUNK = 500;

// ---------- 読み込み ----------

/** v1 の SQLite を読む（読み取り専用）。表が足りなければ例外。 */
function readV1(file) {
  if (!fs.existsSync(file)) throw new Error(`v1 の SQLite がありません: ${file}`);
  // node:sqlite は Node 22.5 以降（v1 と同じ）。読み込みは移行のときだけなので、ここで読む
  // eslint-disable-next-line global-require
  const { DatabaseSync } = require('node:sqlite');
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch (e) {
    throw new Error(`v1 の SQLite を開けません: ${e.message}（停止した後のコピーを、-wal・-shm があれば一緒に置いてください）`);
  }
  try {
    const has = (t) => !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    for (const t of ['events', 'rooms', 'comments', 'reactions']) {
      if (!has(t)) throw new Error(`v1 の表がありません: ${t}（v1 の DB ですか）`);
    }
    const all = (t, order = '') => (has(t) ? db.prepare(`SELECT * FROM ${t}${order}`).all().map((r) => ({ ...r })) : []);
    return {
      events: all('events', ' ORDER BY created_at, id'),
      rooms: all('rooms', ' ORDER BY event_id, sort_order, created_at, id'),
      comments: all('comments', ' ORDER BY created_at, id'),
      reactions: all('reactions', ' ORDER BY created_at'),
      ngWords: all('ng_words', ' ORDER BY created_at'),
      settings: all('settings'),
      devices: all('devices', ' ORDER BY created_at, id'),
      eventDevices: all('event_devices', ' ORDER BY created_at'),
    };
  } finally {
    db.close();
  }
}

/** v1 の env ファイル（KEY=VALUE。# のコメント・export・引用符に対応）を読む。 */
function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

// ---------- 小物 ----------

/** 表示の向きを入れ替える文字・制御文字を落とす（multiline なら改行・タブは残す）。v2 の入力の規則（06 §2.10）に合わせる */
function clean(value, { multiline = false } = {}) {
  let s = String(value ?? '').normalize('NFC').replace(/\p{Bidi_Control}/gu, '');
  s = multiline ? s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '') : s.replace(/[\u0000-\u001f\u007f]/g, ' ');
  return s.trim();
}

/** 文字数（コードポイント）で切り詰める */
function cut(s, max) {
  const chars = [...s];
  return chars.length > max ? { text: chars.slice(0, max).join(''), cut: true } : { text: s, cut: false };
}

const toDate = (ms) => {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n) : new Date(0);
};
const dateText = (d) => (d ? d.toISOString().slice(0, 10) : '—');
const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const clamp = (v, lo, hi, def) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(hi, Math.max(lo, n));
};

/** v1 の投稿者の識別子 → v2 の legacy_author・actor_key（l:…）の中身（64 文字まで。長い・改行入りは SHA-256 で短くする） */
function legacyKey(authorId) {
  const s = String(authorId ?? '');
  if (/^[^\r\n]{1,64}$/.test(s)) return { key: s, hashed: false };
  return { key: `h${crypto.createHash('sha256').update(s).digest('hex').slice(0, 63)}`, hashed: true };
}

/** VM1 の互換モードの受け口（v1 は LiveKit の URL と同じホストの /fb/ingest を使っていた） */
function fallbackUrlOf(wsUrl) {
  try {
    const u = new URL(wsUrl);
    return u.protocol === 'wss:' ? `wss://${u.host}/fb/ingest` : null;
  } catch {
    return null;
  }
}

/** まとめて入れる（unnest。列と型の一覧・行の配列） */
async function bulkInsert(q, table, columns, rows, conflict = '') {
  for (let i = 0; i < rows.length; i += CHUNK) {
    const part = rows.slice(i, i + CHUNK);
    const arrays = columns.map((c, j) => part.map((r) => r[j]));
    const params = columns.map((c, j) => `$${j + 1}::${c.type}[]`).join(', ');
    await q(`INSERT INTO ${table} (${columns.map((c) => c.name).join(', ')}) SELECT * FROM unnest(${params}) ${conflict}`, arrays);
  }
}

// ---------- 移行 ----------

/**
 * v1 のデータを v2 へ入れる（q はトランザクションの中）。
 * @param {Function} q
 * @param {{ v1: ReturnType<typeof readV1>, env: Record<string, string>, tenantSlug: string, tenantName: string,
 *           publishSince: Date, cipher: ReturnType<import('../services/crypto').createCipher>, actor: object }} opts
 * @returns {Promise<{ tenantId: string, counts: Array<[string, number, number, string]>, notes: string[], events: object[] }>}
 */
async function migrateV1(q, { v1, env, tenantSlug, tenantName, publishSince, cipher, actor }) {
  const notes = [];
  const note = (text) => notes.push(text);
  const settings = Object.fromEntries(v1.settings.map((s) => [s.key, s.value]));

  // ===== テナント（既定）=====
  if ((await q('SELECT 1 FROM tenants WHERE slug = $1', [tenantSlug])).rowCount) {
    throw new Error(`テナント ${tenantSlug} はすでにあります（移行は空の DB に対して 1 回だけ。DB を作り直してから移してください）`);
  }
  const tSettings = { ngWordMode: env.NG_WORD_MODE === 'block' ? 'block' : 'mask' };
  if (typeof settings.poster_notice === 'string') {
    const n = cut(clean(settings.poster_notice, { multiline: true }), 2000);
    tSettings.posterNotice = n.text;
    if (n.cut) note('投稿の注意書きが 2000 文字を超えていたので切り詰めました');
  }
  if (QUALITIES.includes(settings.stream_quality)) tSettings.streamQuality = settings.stream_quality;
  const tenantId = (await q('INSERT INTO tenants (slug, name, settings) VALUES ($1, $2, $3) RETURNING id',
    [tenantSlug, tenantName, JSON.stringify(tSettings)])).rows[0].id;

  // ===== サーバの設定（サイト名）=====
  if (typeof settings.site_title === 'string' && clean(settings.site_title)) {
    const t = cut(clean(settings.site_title), 60);
    if (t.cut) note('サイト名が 60 文字を超えていたので切り詰めました');
    await q(`INSERT INTO server_settings (key, value) VALUES ('site_title', $1)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(t.text)]);
  }

  // ===== 中継サーバ VM1（v1 の env から）=====
  // 中継サーバの URL に既定は無い（前は特定のサーバの URL が既定だった。2026-12-03 に外した）
  const wsUrl = (env.LIVEKIT_URL || '').trim();
  const apiKey = (env.LIVEKIT_API_KEY || '').trim();
  const apiSecret = (env.LIVEKIT_API_SECRET || '').trim();
  if (!apiKey || !apiSecret) throw new Error('v1 の env に LIVEKIT_API_KEY・LIVEKIT_API_SECRET がありません（--v1-env に v1 の env を渡してください）');
  if (!/^wss?:\/\/[^/\s]+/.test(wsUrl)) throw new Error('v1 の env に LIVEKIT_URL（wss://ホスト名）がありません（--v1-env に v1 の env を渡してください）');
  let server = (await q('SELECT id, name, preview_key_hash FROM media_servers WHERE api_key = $1', [apiKey])).rows[0];
  if (server) {
    note(`中継サーバは、登録済みの「${server.name}」（同じ API Key）を使いました`);
  } else {
    const fallbackUrl = fallbackUrlOf(wsUrl);
    if (!fallbackUrl) note(`LIVEKIT_URL が wss:// ではないので、互換モードの受け口は入れませんでした（${wsUrl}）`);
    const row = await media.addMediaServer(q, cipher, {
      name: 'VM1', wsUrl, apiUrl: (env.LIVEKIT_HOST || '').trim() || undefined, apiKey, apiSecret, fallbackUrl,
      note: 'v1 から移行',
    });
    server = { id: row.id, name: row.name, preview_key_hash: null };
  }
  const previewKey = (env.PREVIEW_SERVICE_KEY || '').trim();
  if (previewKey && !server.preview_key_hash) {
    await q('UPDATE media_servers SET preview_key_hash = $2 WHERE id = $1', [server.id, sha256(previewKey)]);
  } else if (!previewKey) {
    note('PREVIEW_SERVICE_KEY が無いので、変換キーは入れませんでした（一括プレビューを使うなら ltcs media-server preview-key で発行）');
  }
  await q('INSERT INTO tenant_media_servers (tenant_id, media_server_id, is_default) VALUES ($1, $2, true)', [tenantId, server.id]);
  const serverId = server.id;

  // ===== 機器（大会より先に台帳だけ。括り付けは大会の後）=====
  const devices = new Map(); // v1 の devices.id → { id, kind, code }
  const usedKeys = new Set();
  let devSkipped = 0;
  for (const d of v1.devices) {
    const kind = KIND_MAP[d.kind];
    const code = String(d.device_id ?? '');
    if (!kind) { devSkipped += 1; note(`機器 ${code}: 種類 ${d.kind} は v2 に無いので移しませんでした`); continue; }
    if (!DEVICE_CODE_RE.test(code)) { devSkipped += 1; note(`【要対応】機器 ${code}: 識別子が v2 の形（英数字・_・- の 48 文字まで）に合わないので移しませんでした（登録し直して機器の設定を変える）`); continue; }
    if (!isUuid(d.id)) { devSkipped += 1; note(`機器 ${code}: ID が UUID ではないので移しませんでした`); continue; }
    let keyHash = null;
    if (typeof d.key_hash === 'string' && /^[0-9a-f]{64}$/i.test(d.key_hash)) keyHash = Buffer.from(d.key_hash, 'hex');
    else if (d.key_hash) note(`機器 ${code}: キーのハッシュの形が違うので、キー未発行として入れました`);
    if (kind === 'lcd' && keyHash) { keyHash = null; }
    if (keyHash && usedKeys.has(keyHash.toString('hex'))) { keyHash = null; note(`機器 ${code}: ほかの機器と同じキーだったので、キー未発行として入れました（発行し直す）`); }
    if (keyHash) usedKeys.add(keyHash.toString('hex'));
    else if (kind !== 'lcd' && !d.key_hash) note(`機器 ${code}: キーが無いので、キー未発行のまま入れました（使うには発行が要る）`);
    let iot = null;
    if (kind === 'lcd') {
      iot = Number(d.iot_device);
      if (!Number.isInteger(iot) || iot < 1) { devSkipped += 1; note(`【要対応】発表者モニター ${code}: IoT 番号が無いので移しませんでした（登録し直す）`); continue; }
      await q('INSERT INTO tenant_iot_numbers (tenant_id, iot_number) VALUES ($1, $2) ON CONFLICT (tenant_id, iot_number) DO NOTHING', [tenantId, iot]);
    }
    const dev = {};
    if (kind === 'kiosk') {
      const scale = clamp(d.dm_scale ?? 1, 0.5, 4, 1);
      if (Number(d.dm_scale ?? 1) !== scale) note(`キオスク ${code}: 流れるコメントの大きさ ${d.dm_scale} を ${scale} にしました（0.5〜4）`);
      dev.dmScale = Math.round(scale * 100) / 100;
    }
    const name = cut(clean(d.label) || code, 64).text;
    await q(
      `INSERT INTO devices (id, tenant_id, code, kind, io_class, name, key_hash, media_server_id, iot_number, settings, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [d.id, tenantId, code, kind, INPUT_KINDS.includes(kind) ? 'input' : 'output', name, keyHash, kind === 'nanokvm' ? serverId : null, iot,
        JSON.stringify(dev), toDate(d.created_at), toDate(d.updated_at || d.created_at)],
    );
    devices.set(d.id, { id: d.id, kind, code, name });
  }

  // v1 の env（LIVEKIT_DEVICES）で手書きしたキー: v2 は 16〜256 文字の表示できる ASCII だけを受け付ける（画面から発行した
  // v1 のキーは 32 文字なので通る）。短いキーの機器は、そのままでは使えないので報告する（ハッシュからは長さが分からない）
  if (env.LIVEKIT_DEVICES) {
    let list = null;
    try { list = JSON.parse(env.LIVEKIT_DEVICES); } catch { note('v1 の env の LIVEKIT_DEVICES を読めませんでした（機器のキーの長さを確かめていません）'); }
    if (list && typeof list === 'object') {
      for (const [code, d] of Object.entries(list)) {
        if (d && typeof d.key === 'string' && d.key && !/^[\x21-\x7e]{16,256}$/.test(d.key)) {
          note(`【要対応】機器 ${code}: v1 の env のキーが v2 の形（16〜256 文字）に合わないので、そのままでは使えません（キーを発行し直して機器に設定する）`);
        }
      }
    }
  }

  // ===== 大会・メイン トラック =====
  const lastActivity = new Map(); // 大会 → 最後のコメント・演目の作成
  const roomEvent = new Map(v1.rooms.map((r) => [r.id, r.event_id]));
  const bump = (eventId, ms) => { if (Number(ms) > (lastActivity.get(eventId) || 0)) lastActivity.set(eventId, Number(ms)); };
  for (const r of v1.rooms) bump(r.event_id, r.created_at);
  for (const c of v1.comments) bump(roomEvent.get(c.room_id), c.created_at);

  const events = new Map(); // v1 の events.id → { id, trackId, slug, title }
  const usedSlugs = new Set();
  const eventReport = [];
  let evSkipped = 0;
  for (const e of v1.events) {
    if (!isUuid(e.id)) { evSkipped += 1; note(`【要対応】大会 ${e.slug}: ID が UUID ではないので移しませんでした`); continue; }
    const original = String(e.slug ?? '');
    let slug = original;
    if (!EVENT_SLUG_RE.test(slug) || RESERVED_SLUGS.includes(slug.toLowerCase())) {
      slug = `ev-${crypto.randomBytes(6).toString('hex')}`;
      note(`大会 ${original}: slug が v2 の形に合わないので ${slug} にしました（v1 の URL は転送します）`);
    }
    if (usedSlugs.has(slug.toLowerCase())) {
      const base = slug.slice(0, 37);
      let n = 2;
      while (usedSlugs.has(`${base}-${n}`.toLowerCase())) n += 1;
      slug = `${base}-${n}`;
      note(`大会 ${original}: 小文字にすると別の大会の slug と重なるので ${slug} にしました（v1 の URL は転送します）`);
    }
    usedSlugs.add(slug.toLowerCase());
    const title = cut(clean(e.title) || '（無題の大会）', 100);
    if (title.cut) note(`大会 ${original}: 名前が 100 文字を超えていたので切り詰めました`);
    const last = lastActivity.get(e.id) || Number(e.created_at) || 0;
    const status = last >= publishSince.getTime() ? 'published' : 'archived';
    const created = toDate(e.created_at);
    await q(
      `INSERT INTO events (id, tenant_id, slug, title, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $6)`,
      [e.id, tenantId, slug, title.text, status, created],
    );
    const trackId = (await q(
      `INSERT INTO tracks (tenant_id, event_id, slug, name, default_media_server_id, qr_visible,
                           overlay_x, overlay_y, overlay_w, overlay_h, overlay_lock_geometry, created_at, updated_at)
       VALUES ($1, $2, 'main', 'メイン', $3, $4, $5, $6, $7, $8, $9, $10, $10) RETURNING id`,
      [tenantId, e.id, serverId, !!Number(e.qr_visible || 0), clamp(e.overlay_x ?? 70, 0, 100, 70), clamp(e.overlay_y ?? 70, 0, 100, 70),
        clamp(e.overlay_w ?? 25, 0.1, 100, 25), clamp(e.overlay_h ?? 25, 0.1, 100, 25), e.overlay_lock_geometry === undefined ? true : !!Number(e.overlay_lock_geometry), created],
    )).rows[0].id;
    await q('INSERT INTO legacy_event_slugs (slug, event_id) VALUES ($1, $2)', [original, e.id]);
    events.set(e.id, { id: e.id, trackId, slug, title: title.text, activeRoomId: e.active_room_id || null });
    eventReport.push({ v1Slug: original, slug, title: title.text, status, lastActivity: last ? new Date(last) : null });
  }

  // ===== 機器の括り付け（入力）・割当（出力。最新の 1 つ）=====
  const bound = new Set(); // `${deviceId}|${eventId}`
  const latestOverlay = new Map(); // 大会 → オーバーレイ送出（最新の括り付け）
  const latestOutput = new Map(); // 機器 → 括り付け（最新）
  let bindings = 0;
  let assignments = 0;
  let edSkipped = 0;
  for (const ed of v1.eventDevices) {
    const dev = devices.get(ed.device_id);
    const ev = events.get(ed.event_id);
    if (!dev || !ev) { edSkipped += 1; continue; }
    if (INPUT_KINDS.includes(dev.kind)) {
      await q('INSERT INTO device_event_bindings (device_id, event_id, tenant_id, created_at) VALUES ($1, $2, $3, $4)',
        [dev.id, ev.id, tenantId, toDate(ed.created_at)]);
      bound.add(`${dev.id}|${ev.id}`);
      bindings += 1;
      if (dev.kind === 'overlay') latestOverlay.set(ev.id, dev.id);
    } else {
      if (latestOutput.has(dev.id)) {
        edSkipped += 1;
        note(`${dev.kind === 'kiosk' ? 'キオスク' : '発表者モニター'} ${dev.code}: 複数の大会に括り付いていたので、最も新しい大会「${ev.title}」に割り当てました`);
      }
      latestOutput.set(dev.id, ed);
    }
  }
  for (const [devId, ed] of latestOutput) {
    const dev = devices.get(devId);
    const ev = events.get(ed.event_id);
    const displayMode = dev.kind === 'kiosk' && ed.display_mode === 'display' ? 'display' : 'live';
    await q(
      `INSERT INTO device_output_assignments (device_id, tenant_id, event_id, track_id, mode, display_mode, updated_at)
       VALUES ($1, $2, $3, $4, 'follow_track', $5, $6)`,
      [devId, tenantId, ev.id, ev.trackId, displayMode, toDate(ed.created_at)],
    );
    assignments += 1;
  }
  for (const [eventId, devId] of latestOverlay) {
    await q('UPDATE tracks SET overlay_device_id = $2 WHERE event_id = $1', [eventId, devId]);
  }

  // ===== 演目 =====
  const commentsOfRoom = new Map();
  for (const c of v1.comments) {
    if (!commentsOfRoom.has(c.room_id)) commentsOfRoom.set(c.room_id, new Set());
    commentsOfRoom.get(c.room_id).add(c.id);
  }
  const programs = new Map(); // v1 の rooms.id → { id, eventId, trackId }
  // 並び: v1 の sort_order は作成時刻（ミリ秒）が入っていることがあり（新しい部屋は末尾に付くように）、v2 の int に入らない。
  // v1 の並び（sort_order・作成時刻・ID の順に読んでいる）を保ったまま、大会ごとに 1, 2, 3… と振り直す
  const orderOf = new Map();
  let roomSkipped = 0;
  for (const r of v1.rooms) {
    const ev = events.get(r.event_id);
    if (!ev || !isUuid(r.id)) { roomSkipped += 1; if (ev) note(`演目 ${r.id}: ID が UUID ではないので移しませんでした`); continue; }
    const sortOrder = (orderOf.get(ev.id) || 0) + 1;
    orderOf.set(ev.id, sortOrder);
    const title = cut(clean(r.title) || '（無題）', 100);
    if (title.cut) note(`演目「${title.text}…」: 題名が 100 文字を超えていたので切り詰めました`);
    const desc = cut(clean(r.description, { multiline: true }), 1000);
    if (desc.cut) note(`演目「${title.text}」: 説明が 1000 文字を超えていたので切り詰めました`);
    const memo = cut(clean(r.control_memo), 100);
    let sourceKind = 'screen';
    let sourceDevice = null;
    if (r.source_kind === 'device' && r.source_device_id) {
      const dev = devices.get(r.source_device_id);
      if (dev && dev.kind === 'nanokvm' && bound.has(`${dev.id}|${ev.id}`)) {
        sourceKind = 'device';
        sourceDevice = dev.id;
      } else {
        note(`演目「${title.text}」: 入力ソースの NanoKVM がこの大会に括り付いていないので、画面共有に戻しました`);
      }
    }
    let projection = null;
    if (r.projection) {
      let p = null;
      try { p = JSON.parse(r.projection); } catch { p = null; }
      const mine = commentsOfRoom.get(r.id) || new Set();
      if (p && p.kind === 'pin' && typeof p.id === 'string' && mine.has(p.id)) projection = { kind: 'pin', id: p.id };
      else if (p && p.kind === 'list' && Array.isArray(p.ids)) {
        const ids = p.ids.filter((x) => typeof x === 'string' && mine.has(x));
        if (ids.length) projection = { kind: 'list', title: cut(clean(p.title), 40).text, ids };
      }
      if (!projection) note(`演目「${title.text}」: 投影が消えたコメントを指していたので外しました`);
    }
    await q(
      `INSERT INTO programs (id, tenant_id, event_id, track_id, title, description, sort_order, status, media_server_id,
                             source_kind, source_device_id, overlay_visible, projection, control_memo, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15)`,
      [r.id, tenantId, ev.id, ev.trackId, title.text, desc.text, sortOrder, r.status === 'closed' ? 'closed' : 'open', serverId,
        sourceKind, sourceDevice, !!Number(r.overlay_visible || 0), projection ? JSON.stringify(projection) : null, memo.text, toDate(r.created_at)],
    );
    programs.set(r.id, { id: r.id, eventId: ev.id, trackId: ev.trackId });
  }
  // オンエア（v1 の active_room_id）
  for (const ev of events.values()) {
    if (!ev.activeRoomId) continue;
    const p = programs.get(ev.activeRoomId);
    if (p && p.eventId === ev.id) await q('UPDATE tracks SET on_air_program_id = $2 WHERE id = $1', [ev.trackId, p.id]);
    else note(`大会「${ev.title}」: オンエアの演目が見つからないので待機にしました`);
  }

  // ===== コメント =====
  const commentRows = [];
  const migrated = new Set();
  let cutNames = 0;
  let cutBodies = 0;
  let emptyNames = 0;
  let hashedAuthors = 0;
  let cSkipped = 0;
  for (const c of v1.comments) {
    const p = programs.get(c.room_id);
    if (!p || !isUuid(c.id)) { cSkipped += 1; continue; }
    const body = cut(clean(c.body, { multiline: true }), 500);
    if (!body.text) { cSkipped += 1; continue; }
    let name = cut(clean(c.display_name), 32);
    if (!name.text) { emptyNames += 1; name = { text: '名無し', cut: false }; }
    if (name.cut) cutNames += 1;
    if (body.cut) cutBodies += 1;
    const author = legacyKey(c.author_id);
    if (author.hashed) hashedAuthors += 1;
    commentRows.push([c.id, tenantId, p.eventId, p.id, author.key, name.text, body.text, c.status === 'hidden' ? 'hidden' : 'visible',
      !!Number(c.edited || 0), toDate(c.created_at), toDate(c.updated_at || c.created_at)]);
    migrated.add(c.id);
  }
  await bulkInsert(q, 'comments', [
    { name: 'id', type: 'uuid' }, { name: 'tenant_id', type: 'uuid' }, { name: 'event_id', type: 'uuid' }, { name: 'program_id', type: 'uuid' },
    { name: 'legacy_author', type: 'text' }, { name: 'display_name', type: 'text' }, { name: 'body', type: 'text' }, { name: 'status', type: 'text' },
    { name: 'edited', type: 'boolean' }, { name: 'created_at', type: 'timestamptz' }, { name: 'updated_at', type: 'timestamptz' },
  ], commentRows);
  if (cutNames) note(`コメント ${cutNames} 件: 表示名が 32 文字を超えていたので切り詰めました`);
  if (cutBodies) note(`コメント ${cutBodies} 件: 本文が 500 文字を超えていたので切り詰めました`);
  if (emptyNames) note(`コメント ${emptyNames} 件: 表示名が空だったので「名無し」にしました`);
  if (hashedAuthors) note(`コメント ${hashedAuthors} 件: v1 の投稿者の識別子が長いので、短い形（ハッシュ）にしました（同じ人は同じ形）`);

  // ===== リアクション =====
  const reactionRows = [];
  const seen = new Set();
  let rUnknown = 0;
  let rOrphan = 0;
  for (const r of v1.reactions) {
    if (!migrated.has(r.comment_id)) { rOrphan += 1; continue; }
    if (!REACTION_TYPES.includes(r.type)) { rUnknown += 1; continue; }
    const actor = `l:${legacyKey(r.author_id).key}`;
    const k = `${r.comment_id}|${actor}|${r.type}`;
    if (seen.has(k)) continue;
    seen.add(k);
    reactionRows.push([r.comment_id, tenantId, actor, r.type, toDate(r.created_at)]);
  }
  await bulkInsert(q, 'reactions', [
    { name: 'comment_id', type: 'uuid' }, { name: 'tenant_id', type: 'uuid' }, { name: 'actor_key', type: 'text' },
    { name: 'type', type: 'text' }, { name: 'created_at', type: 'timestamptz' },
  ], reactionRows, 'ON CONFLICT DO NOTHING');
  if (rUnknown) note(`リアクション ${rUnknown} 件: v2 に無い種類なので移しませんでした`);

  // ===== NG 語（大会ごと）=====
  let ngLong = 0;
  let ngCount = 0;
  const ngSeen = new Set();
  for (const w of v1.ngWords) {
    const ev = events.get(w.event_id);
    if (!ev) continue;
    const word = clean(w.word);
    if (!word || [...word].length > 64) { ngLong += 1; continue; }
    const k = `${ev.id}|${word}`;
    if (ngSeen.has(k)) continue;
    ngSeen.add(k);
    await q('INSERT INTO ng_words (tenant_id, event_id, word, created_at) VALUES ($1, $2, $3, $4)', [tenantId, ev.id, word, toDate(w.created_at)]);
    ngCount += 1;
  }
  if (ngLong) note(`NG 語 ${ngLong} 件: 空か 64 文字を超えていたので入れませんでした`);

  // ===== 照合表 =====
  const v2count = async (sql) => (await q(sql, [tenantId])).rows[0].n;
  const counts = [
    ['大会', v1.events.length, await v2count('SELECT count(*)::int AS n FROM events WHERE tenant_id = $1'), evSkipped ? `移さなかった ${evSkipped}` : ''],
    ['トラック', 0, await v2count('SELECT count(*)::int AS n FROM tracks WHERE tenant_id = $1'), '大会ごとに「メイン」を 1 つ'],
    ['演目（v1 の部屋）', v1.rooms.length, await v2count('SELECT count(*)::int AS n FROM programs WHERE tenant_id = $1'), roomSkipped ? `移さなかった ${roomSkipped}` : ''],
    ['コメント', v1.comments.length, await v2count('SELECT count(*)::int AS n FROM comments WHERE tenant_id = $1'), cSkipped ? `本文が空・演目が無い ${cSkipped}` : ''],
    ['リアクション', v1.reactions.length, await v2count('SELECT count(*)::int AS n FROM reactions WHERE tenant_id = $1'),
      [rUnknown ? `種類が無い ${rUnknown}` : '', rOrphan ? `コメントが無い ${rOrphan}` : ''].filter(Boolean).join('・')],
    ['NG 語', v1.ngWords.length, ngCount, [ngLong ? `空・長すぎ ${ngLong}` : '', v1.ngWords.length - ngCount - ngLong > 0 ? `重複・大会が無い ${v1.ngWords.length - ngCount - ngLong}` : ''].filter(Boolean).join('・')],
    ['機器', v1.devices.length, await v2count('SELECT count(*)::int AS n FROM devices WHERE tenant_id = $1'), devSkipped ? `移さなかった ${devSkipped}` : ''],
    ['大会と機器の括り付け', v1.eventDevices.length, bindings + assignments, `入力の括り付け ${bindings}・出力の割当 ${assignments}${edSkipped ? `・使わなかった ${edSkipped}` : ''}`],
    ['v1 の URL の転送', v1.events.length, await v2count('SELECT count(*)::int AS n FROM legacy_event_slugs l JOIN events e ON e.id = l.event_id WHERE e.tenant_id = $1'), ''],
  ];

  await record(q, {
    tenantId, actor, action: 'system.migrate_legacy', targetType: 'tenant', targetId: tenantId,
    details: { counts: Object.fromEntries(counts.map(([k, a, b]) => [k, { v1: a, v2: b }])), notes: notes.length },
  });
  await publish(q, 'media_servers.changed', {});
  return { tenantId, counts, notes, events: eventReport, serverId };
}

/** 報告の文（標準出力へ） */
function formatReport(result, { dryRun, publishSince, tenantSlug = '…' }) {
  const lines = [];
  lines.push(dryRun ? '＝＝ v1 からの移行（試し。DB は変えていません）＝＝' : '＝＝ v1 からの移行（完了）＝＝');
  lines.push('');
  lines.push('件数の照合表（v1 → v2）:');
  for (const [name, a, b, why] of result.counts) lines.push(`  ${name}: ${a} → ${b}${why ? `（${why}）` : ''}`);
  lines.push('');
  lines.push(`大会の状態（${dateText(publishSince)} 以降にコメントか演目の作成があれば公開、無ければ終了）:`);
  for (const e of result.events) {
    lines.push(`  ${e.v1Slug} → /t/${tenantSlug}/${e.slug}「${e.title}」: ${e.status === 'published' ? '公開' : '終了'}（最後の動き ${dateText(e.lastActivity)}）`);
  }
  lines.push('');
  if (result.notes.length) {
    lines.push(`判断したこと・要対応（${result.notes.length} 件）:`);
    for (const n of result.notes) lines.push(`  - ${n}`);
  } else {
    lines.push('判断が要ったデータはありません。');
  }
  return lines.join('\n');
}

module.exports = { readV1, parseEnvFile, migrateV1, formatReport, legacyKey, clean, fallbackUrlOf };
