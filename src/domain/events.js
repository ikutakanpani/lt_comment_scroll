'use strict';

// 大会・トラック・演目。仕様: doc/v2/01_requirements.md §4.8・§4.9、07_media_servers.md §3・§3.1・§4、05 §6
//   ltcs_app のテナント文脈（withTenant）で呼ぶ（RLS が効く）。
//   大会の作成で「メイン」トラックを作る。トラックの既定の中継サーバは、テナントの設定 mediaDistribution が
//   auto（既定）なら、テナントに許可された使用中のサーバのうち受け持つトラックが最も少ないもの（同数なら名前順）。
//   演目の中継サーバは トラック → 大会 → テナントの既定 の順。どれも無ければ MEDIA_SERVER_UNAVAILABLE（503）。

const crypto = require('node:crypto');
const { ApiError, errors } = require('../http/errors');
const { EVENT_SLUG_RE, TRACK_SLUG_RE } = require('../authz/resolve');
const { UUID_RE } = require('../db/context');
const { text, dateOrNull, isTimeZone, check, mapPgError, has } = require('./common');
const { settingsOf, mergeSettings } = require('./tenants');

const RESERVED_EVENT_SLUGS = ['admin', 'api', 'new', 'settings'];
const MAX_TRACKS = 8;
const EVENT_STATUSES = ['draft', 'published', 'archived'];

const mediaUnavailable = () => new ApiError(503, 'MEDIA_SERVER_UNAVAILABLE', '中継サーバが割り当てられていません。サーバ管理者に依頼してください');

const PROGRAM_MESSAGES = {
  tracks_on_air_fk: 'オンエア中の演目は別のトラックへ移せません',
  programs_tenant_id_media_server_id_fkey: 'このテナントで使えない中継サーバです',
  programs_track_id_event_id_fkey: '同じ大会のトラックを選んでください',
};

/** v1 と同じ形の無作為な slug（12 文字。先頭は英数字）。 */
function randomSlug() {
  for (;;) {
    const s = crypto.randomBytes(9).toString('base64url');
    if (/^[A-Za-z0-9]/.test(s)) return s;
  }
}

// ---------- 中継サーバの振り分け ----------
async function pickServerForTrack(q, tenantId) {
  const t = await q('SELECT settings FROM tenants WHERE id = $1', [tenantId]);
  if (settingsOf(t.rows[0]?.settings).mediaDistribution !== 'auto') return null;
  const r = await q(
    `SELECT ms.id,
            (SELECT count(*) FROM tracks tr JOIN events e ON e.id = tr.event_id
              WHERE tr.default_media_server_id = ms.id AND e.status IN ('draft', 'published')) AS load
       FROM tenant_media_servers tm JOIN media_servers ms ON ms.id = tm.media_server_id
      WHERE tm.tenant_id = $1 AND ms.status = 'active'
      ORDER BY load, ms.name LIMIT 1`,
    [tenantId],
  );
  return r.rows[0] ? r.rows[0].id : null;
}

async function serverForProgram(q, { tenantId, eventId, trackId }) {
  const r = await q(
    `SELECT COALESCE(tr.default_media_server_id, e.default_media_server_id,
                     (SELECT media_server_id FROM tenant_media_servers WHERE tenant_id = $1 AND is_default)) AS id
       FROM tracks tr JOIN events e ON e.id = tr.event_id WHERE tr.id = $2 AND e.id = $3`,
    [tenantId, trackId, eventId],
  );
  if (!r.rows[0]) throw errors.validation({ trackId: 'この大会のトラックを選んでください' });
  if (!r.rows[0].id) throw mediaUnavailable();
  return r.rows[0].id;
}

// ---------- 大会 ----------
function eventInput(input, { partial }) {
  const v = {};
  const details = {};
  if (!partial || has(input, 'title')) {
    v.title = text(input.title, { min: 1, max: 100 });
    if (!v.title) details.title = '1〜100 文字';
  }
  if (has(input, 'description')) {
    v.description = text(input.description, { max: 2000, multiline: true });
    if (v.description === null) details.description = '2000 文字まで';
  }
  for (const k of ['startsAt', 'endsAt']) {
    if (!has(input, k)) continue;
    v[k] = dateOrNull(input[k]);
    if (v[k] === undefined) details[k] = 'ISO 8601 の日時か null';
  }
  if (v.startsAt && v.endsAt && v.endsAt < v.startsAt) details.endsAt = '開始より後にしてください';
  if (has(input, 'timezone')) {
    if (isTimeZone(input.timezone)) v.timezone = input.timezone;
    else details.timezone = 'IANA のタイムゾーン（例 Asia/Tokyo）';
  }
  check(details);
  return v;
}

/** 大会を作る（下書き）。「メイン」トラックも作る。 */
async function createEvent(q, { tenantId, slug, ...input }) {
  const v = eventInput(input, { partial: false });
  let s = slug;
  if (s === undefined || s === null || s === '') s = randomSlug();
  else if (typeof s !== 'string' || !EVENT_SLUG_RE.test(s) || RESERVED_EVENT_SLUGS.includes(s.toLowerCase())) {
    throw errors.validation({ slug: '英数字・_・- の 1〜40 文字（admin・api・new・settings は不可）' });
  }
  let ev;
  try {
    ev = (await q(
      `INSERT INTO events (tenant_id, slug, title, description, starts_at, ends_at, timezone)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 'Asia/Tokyo')) RETURNING *`,
      [tenantId, s, v.title, v.description ?? '', v.startsAt ?? null, v.endsAt ?? null, v.timezone ?? null],
    )).rows[0];
  } catch (e) {
    return mapPgError(e, { unique: 'その slug の大会はすでにあります' });
  }
  const server = await pickServerForTrack(q, tenantId);
  const track = (await q(
    "INSERT INTO tracks (tenant_id, event_id, slug, name, default_media_server_id) VALUES ($1, $2, 'main', 'メイン', $3) RETURNING *",
    [tenantId, ev.id, server],
  )).rows[0];
  return { event: ev, track };
}

/** 大会の情報・設定（大会管理者）。slug は変えない（URL を保つ）。 */
async function updateEvent(q, eventId, input) {
  const v = eventInput(input, { partial: true });
  const cur = (await q('SELECT * FROM events WHERE id = $1 FOR UPDATE', [eventId])).rows[0];
  if (!cur) throw errors.notFound();
  const starts = 'startsAt' in v ? v.startsAt : cur.starts_at;
  const ends = 'endsAt' in v ? v.endsAt : cur.ends_at;
  if (starts && ends && new Date(ends) < new Date(starts)) throw errors.validation({ endsAt: '開始より後にしてください' });
  const settings = input.settings ? mergeSettings(cur.settings, input.settings, { scope: 'event' }) : cur.settings;
  let server = cur.default_media_server_id;
  if (has(input, 'defaultMediaServerId')) {
    server = input.defaultMediaServerId;
    if (server !== null && (typeof server !== 'string' || !UUID_RE.test(server))) throw errors.validation({ defaultMediaServerId: 'ID か null' });
  }
  try {
    return (await q(
      `UPDATE events SET title = $2, description = $3, starts_at = $4, ends_at = $5, timezone = $6, settings = $7,
              default_media_server_id = $8 WHERE id = $1 RETURNING *`,
      [eventId, v.title ?? cur.title, v.description ?? cur.description, starts, ends, v.timezone ?? cur.timezone,
        JSON.stringify(settings), server],
    )).rows[0];
  } catch (e) {
    return mapPgError(e, { foreign: 'このテナントで使えない中継サーバです' });
  }
}

/** 公開・終了・下書きに戻す（テナント管理者）。 */
async function setEventStatus(q, eventId, status) {
  if (!EVENT_STATUSES.includes(status)) throw errors.validation({ status: EVENT_STATUSES.join('・') });
  const r = await q('UPDATE events SET status = $2 WHERE id = $1 RETURNING id, slug, status', [eventId, status]);
  if (!r.rowCount) throw errors.notFound();
  return r.rows[0];
}

async function deleteEvent(q, eventId) {
  const r = await q('DELETE FROM events WHERE id = $1 RETURNING id, slug, title', [eventId]);
  if (!r.rowCount) throw errors.notFound();
  return r.rows[0];
}

/** 会場 QR に出すゲストリンク（自大会のリンクだけ。DB の外部キー）。 */
async function setQrLink(q, eventId, guestLinkId) {
  if (guestLinkId !== null && (typeof guestLinkId !== 'string' || !UUID_RE.test(guestLinkId))) throw errors.validation({ guestLinkId: 'ID か null' });
  try {
    await q('UPDATE events SET qr_guest_link_id = $2 WHERE id = $1', [eventId, guestLinkId]);
  } catch (e) {
    mapPgError(e, { foreign: 'この大会のゲストリンクを選んでください' });
  }
}

// ---------- トラック ----------
async function createTrack(q, { tenantId, eventId, name, slug }) {
  const n = text(name, { min: 1, max: 40 });
  if (!n) throw errors.validation({ name: '1〜40 文字' });
  const existing = (await q('SELECT slug, sort_order FROM tracks WHERE event_id = $1 FOR UPDATE', [eventId])).rows;
  if (existing.length >= MAX_TRACKS) throw new ApiError(409, 'CONFLICT', `トラックは 1 つの大会に ${MAX_TRACKS} つまでです`);
  let s = slug;
  if (s === undefined || s === null || s === '') {
    const used = new Set(existing.map((x) => x.slug));
    for (let i = existing.length + 1; ; i += 1) {
      if (!used.has(`t${i}`)) {
        s = `t${i}`;
        break;
      }
    }
  } else if (typeof s !== 'string' || !TRACK_SLUG_RE.test(s)) {
    throw errors.validation({ slug: '英小文字・数字・ハイフン 1〜20 文字' });
  }
  const order = existing.reduce((m, x) => Math.max(m, x.sort_order), 0) + 1;
  const server = await pickServerForTrack(q, tenantId);
  try {
    return (await q(
      'INSERT INTO tracks (tenant_id, event_id, slug, name, sort_order, default_media_server_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
      [tenantId, eventId, s, n, order, server],
    )).rows[0];
  } catch (e) {
    return mapPgError(e, { unique: 'その slug のトラックはすでにあります' });
  }
}

async function updateTrack(q, { eventId, trackId, input }) {
  const cur = (await q('SELECT * FROM tracks WHERE id = $1 AND event_id = $2 FOR UPDATE', [trackId, eventId])).rows[0];
  if (!cur) throw errors.notFound();
  const details = {};
  let name = cur.name;
  if (has(input, 'name')) {
    name = text(input.name, { min: 1, max: 40 });
    if (!name) details.name = '1〜40 文字';
  }
  let slug = cur.slug;
  if (has(input, 'slug')) {
    slug = input.slug;
    if (typeof slug !== 'string' || !TRACK_SLUG_RE.test(slug)) details.slug = '英小文字・数字・ハイフン 1〜20 文字';
  }
  let server = cur.default_media_server_id;
  if (has(input, 'defaultMediaServerId')) {
    server = input.defaultMediaServerId;
    if (server !== null && (typeof server !== 'string' || !UUID_RE.test(server))) details.defaultMediaServerId = 'ID か null';
  }
  // 一般参加者への映像の公開（null＝大会の設定に従う）
  let viewerVideo = cur.viewer_video;
  if (has(input, 'viewerVideo')) {
    viewerVideo = input.viewerVideo;
    if (viewerVideo !== null && typeof viewerVideo !== 'boolean') details.viewerVideo = 'true・false・null（大会に従う）のどれか';
  }
  // 演者映像（14 §4）: 演者 PIP・カメラ割込みを使うか。割込みを「使わない」にしたら、割込み中も解除する。
  // どちらも「使わない」にしたら、入力に選んでいた NanoKVM を放す（ブラウザのカメラへ戻す。演目の入力ソースに選べるように）
  let cameraPip = cur.camera_pip_enabled;
  if (has(input, 'cameraPip')) {
    cameraPip = input.cameraPip;
    if (typeof cameraPip !== 'boolean') details.cameraPip = 'true か false';
  }
  let cameraCut = cur.camera_cut_enabled;
  if (has(input, 'cameraCut')) {
    cameraCut = input.cameraCut;
    if (typeof cameraCut !== 'boolean') details.cameraCut = 'true か false';
  }
  check(details);
  const releaseCamera = !cameraPip && !cameraCut;
  try {
    return (await q(
      `UPDATE tracks SET name = $2, slug = $3, default_media_server_id = $4, viewer_video = $5,
              camera_pip_enabled = $6, camera_cut_enabled = $7, camera_cut = (camera_cut AND $7),
              camera_source_kind = CASE WHEN $8 THEN 'browser' ELSE camera_source_kind END,
              camera_device_id = CASE WHEN $8 THEN NULL ELSE camera_device_id END
        WHERE id = $1 RETURNING *`,
      [trackId, name, slug, server, viewerVideo, cameraPip, cameraCut, releaseCamera])).rows[0];
  } catch (e) {
    return mapPgError(e, { unique: 'その slug のトラックはすでにあります', foreign: 'このテナントで使えない中継サーバです' });
  }
}

/** 消せるのは、演目が無く、最後の 1 つでないトラックだけ（演目ごと消える事故を防ぐ）。 */
async function deleteTrack(q, { eventId, trackId }) {
  const all = (await q('SELECT id FROM tracks WHERE event_id = $1 FOR UPDATE', [eventId])).rows.map((x) => x.id);
  if (!all.includes(trackId)) throw errors.notFound();
  if (all.length <= 1) throw new ApiError(409, 'CONFLICT', '最後のトラックは消せません');
  const n = (await q('SELECT count(*)::int AS n FROM programs WHERE track_id = $1', [trackId])).rows[0].n;
  if (n) throw new ApiError(409, 'CONFLICT', `演目が ${n} 件あります。先に別のトラックへ移すか消してください`);
  return (await q('DELETE FROM tracks WHERE id = $1 RETURNING id, slug, name', [trackId])).rows[0];
}

async function reorderTracks(q, { eventId, ids }) {
  const all = (await q('SELECT id FROM tracks WHERE event_id = $1 FOR UPDATE', [eventId])).rows.map((x) => x.id);
  if (!Array.isArray(ids) || ids.length !== all.length || new Set(ids).size !== ids.length || !ids.every((id) => all.includes(id))) {
    throw errors.validation({ ids: 'この大会のトラックの ID をすべて、重複なく' });
  }
  for (const [i, id] of ids.entries()) await q('UPDATE tracks SET sort_order = $2 WHERE id = $1', [id, i + 1]);
}

// ---------- 演目 ----------
function programInput(input, { partial }) {
  const v = {};
  const details = {};
  if (!partial || has(input, 'title')) {
    v.title = text(input.title, { min: 1, max: 100 });
    if (!v.title) details.title = '1〜100 文字';
  }
  if (has(input, 'description')) {
    v.description = text(input.description, { max: 1000, multiline: true });
    if (v.description === null) details.description = '1000 文字まで';
  }
  if (has(input, 'speakerLabel')) {
    v.speakerLabel = text(input.speakerLabel, { max: 64 });
    if (v.speakerLabel === null) details.speakerLabel = '64 文字まで';
  }
  if (has(input, 'status')) {
    if (input.status === 'open' || input.status === 'closed') v.status = input.status;
    else details.status = 'open か closed';
  }
  if (has(input, 'scheduledAt')) {
    v.scheduledAt = dateOrNull(input.scheduledAt);
    if (v.scheduledAt === undefined) details.scheduledAt = 'ISO 8601 の日時か null';
  }
  if (has(input, 'durationMin')) {
    v.durationMin = input.durationMin;
    if (v.durationMin !== null && !(Number.isInteger(v.durationMin) && v.durationMin >= 1 && v.durationMin <= 600)) details.durationMin = '1〜600 の整数か null';
  }
  if (has(input, 'sortOrder')) {
    v.sortOrder = input.sortOrder;
    if (!Number.isInteger(v.sortOrder) || Math.abs(v.sortOrder) > 100000) details.sortOrder = '整数';
  }
  if (has(input, 'trackId')) {
    if (typeof input.trackId === 'string' && UUID_RE.test(input.trackId)) v.trackId = input.trackId;
    else details.trackId = 'ID';
  }
  // 演目ごとには選べない（いつもトラックの中継サーバ。07 §4）。前の版の画面・道具が送ってきたら、黙って捨てずに断る
  if (has(input, 'mediaServerId')) details.mediaServerId = '演目ごとには選べません（トラックの中継サーバに載ります）';
  // 発表者による題名・説明の編集の上書き（null＝大会に従う。04 §4.6）
  if (has(input, 'presenterEdit')) {
    v.presenterEdit = input.presenterEdit;
    if (v.presenterEdit !== null && typeof v.presenterEdit !== 'boolean') details.presenterEdit = 'true・false・null（大会に従う）のどれか';
  }
  check(details);
  return v;
}

async function createProgram(q, { tenantId, eventId, input }) {
  const v = programInput(input, { partial: false });
  if (!v.trackId) throw errors.validation({ trackId: 'トラックを選んでください' });
  const server = await serverForProgram(q, { tenantId, eventId, trackId: v.trackId }); // いつもトラックの中継サーバ（07 §4）
  const order = (await q('SELECT COALESCE(max(sort_order), 0) + 1 AS n FROM programs WHERE track_id = $1', [v.trackId])).rows[0].n;
  try {
    return (await q(
      `INSERT INTO programs (tenant_id, event_id, track_id, title, description, speaker_label, sort_order, status, scheduled_at,
                             duration_min, media_server_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8, 'open'), $9, $10, $11) RETURNING *`,
      [tenantId, eventId, v.trackId, v.title, v.description ?? '', v.speakerLabel ?? '', v.sortOrder ?? order, v.status ?? null,
        v.scheduledAt ?? null, v.durationMin ?? null, server],
    )).rows[0];
  } catch (e) {
    return mapPgError(e, PROGRAM_MESSAGES);
  }
}

/**
 * 演目を変える。ほかのトラックへ移したら、中継サーバも移した先のトラックのものになる（07 §4）。
 * @returns {Promise<object>} 更新した行。中継サーバが替わったときは previous_server_id（前のサーバ）を足す
 */
async function updateProgram(q, { eventId, programId, input }) {
  const v = programInput(input, { partial: true });
  const cur = (await q('SELECT * FROM programs WHERE id = $1 AND event_id = $2 FOR UPDATE', [programId, eventId])).rows[0];
  if (!cur) throw errors.notFound();
  const moving = v.trackId && v.trackId !== cur.track_id;
  // 移した先のトラックの中継サーバ。決まらない（テナントの既定も無い）・この大会のトラックでない（下の UPDATE が外部キーで断る）
  // ときは、いまのサーバのまま
  let server = cur.media_server_id;
  if (moving) {
    const to = (await q(
      `SELECT COALESCE(tr.default_media_server_id, e.default_media_server_id,
                       (SELECT media_server_id FROM tenant_media_servers WHERE tenant_id = $1 AND is_default)) AS id
         FROM tracks tr JOIN events e ON e.id = tr.event_id WHERE tr.id = $2 AND e.id = $3`,
      [cur.tenant_id, v.trackId, eventId],
    )).rows[0];
    if (to && to.id) server = to.id;
  }
  let order = v.sortOrder ?? cur.sort_order;
  if (moving && v.sortOrder === undefined) {
    order = (await q('SELECT COALESCE(max(sort_order), 0) + 1 AS n FROM programs WHERE track_id = $1', [v.trackId])).rows[0].n;
  }
  try {
    const row = (await q(
      `UPDATE programs SET title = $2, description = $3, speaker_label = $4, status = $5, scheduled_at = $6, duration_min = $7,
              sort_order = $8, track_id = $9, media_server_id = $10, presenter_edit = $11 WHERE id = $1 RETURNING *`,
      [programId, v.title ?? cur.title, v.description ?? cur.description, v.speakerLabel ?? cur.speaker_label, v.status ?? cur.status,
        'scheduledAt' in v ? v.scheduledAt : cur.scheduled_at, 'durationMin' in v ? v.durationMin : cur.duration_min, order,
        v.trackId ?? cur.track_id, server, 'presenterEdit' in v ? v.presenterEdit : cur.presenter_edit],
    )).rows[0];
    if (row.media_server_id !== cur.media_server_id) row.previous_server_id = cur.media_server_id;
    return row;
  } catch (e) {
    return mapPgError(e, PROGRAM_MESSAGES);
  }
}

/**
 * 演目の中継サーバを、トラックの中継サーバ（トラックの既定 → 大会の既定 → テナントの既定）にそろえる（07 §4）。
 * トラック・大会・テナントの既定を変えた後に呼ぶ。トラックの中継サーバが決まらない（テナントの既定も無い）演目は、そのまま。
 * @param {{trackId?: string, eventId?: string, tenantId?: string}} scope そろえる範囲（どれか 1 つ）
 * @returns {Promise<object[]>} 移した演目の行（previous_server_id＝前のサーバ。トラック・並びの順）
 */
async function alignProgramServers(q, scope) {
  const [col, id] = scope.trackId ? ['p.track_id', scope.trackId] : scope.eventId ? ['p.event_id', scope.eventId] : ['p.tenant_id', scope.tenantId];
  if (!id) throw new Error('alignProgramServers: 範囲がありません');
  const r = await q(
    `WITH want AS (
       SELECT p.id, p.media_server_id AS prev,
              COALESCE(tr.default_media_server_id, e.default_media_server_id,
                       (SELECT media_server_id FROM tenant_media_servers WHERE tenant_id = p.tenant_id AND is_default)) AS server
         FROM programs p JOIN tracks tr ON tr.id = p.track_id JOIN events e ON e.id = p.event_id
        WHERE ${col} = $1
     )
     UPDATE programs p SET media_server_id = w.server FROM want w
      WHERE p.id = w.id AND w.server IS NOT NULL AND p.media_server_id <> w.server
      RETURNING p.*, w.prev AS previous_server_id`,
    [id],
  );
  return r.rows.sort((a, b) => (a.track_id < b.track_id ? -1 : a.track_id > b.track_id ? 1 : a.sort_order - b.sort_order));
}

/**
 * 発表者による自分の演目の編集（題名・説明だけ。04 §4.6）。ほかのキーは 400。権限と設定は呼び元が確かめる。
 * @returns {Promise<object>} 更新した行
 */
async function updateOwnProgram(q, { eventId, programId, input }) {
  const body = input && typeof input === 'object' ? input : {};
  const extra = Object.keys(body).filter((k) => k !== 'title' && k !== 'description');
  if (extra.length) throw errors.validation(Object.fromEntries(extra.map((k) => [k, '発表者が変えられるのは題名と説明だけです'])));
  if (!has(body, 'title') && !has(body, 'description')) throw errors.validation({ title: '題名か説明を送ってください' });
  const v = programInput(body, { partial: true });
  const r = await q(
    `UPDATE programs SET title = COALESCE($3, title), description = COALESCE($4, description)
      WHERE id = $1 AND event_id = $2 RETURNING *`,
    [programId, eventId, v.title ?? null, v.description ?? null],
  );
  if (!r.rowCount) throw errors.notFound();
  return r.rows[0];
}

async function deleteProgram(q, { eventId, programId }) {
  const r = await q('DELETE FROM programs WHERE id = $1 AND event_id = $2 RETURNING id, title', [programId, eventId]);
  if (!r.rowCount) throw errors.notFound();
  return r.rows[0];
}

// ---------- 読み取り ----------
const publicEvent = (e) => ({
  id: e.id, slug: e.slug, title: e.title, description: e.description, status: e.status,
  startsAt: e.starts_at, endsAt: e.ends_at, timezone: e.timezone,
});

const NO_LIVE = Object.freeze({ statusOf: () => ({ live: false, startedAt: null }) });

/** 配信中か（W7 の liveState。無ければ配信していない扱い）。 */
function liveOf(live, programId) {
  if (live && typeof live.statusOf === 'function') return live.statusOf(programId) || { live: false, startedAt: null };
  if (live && typeof live.isProgramLive === 'function') return { live: !!live.isProgramLive(programId), startedAt: null };
  return { live: false, startedAt: null };
}

/**
 * 画面へ送る演目（大会を見られる人向け。運用メモ・中継サーバは含めない）。
 * @param {object} p programs の行
 * @param {object} [live] { statusOf(programId) → {live, startedAt} }
 */
function programView(p, live = NO_LIVE) {
  const st = liveOf(live, p.id);
  return {
    id: p.id,
    eventId: p.event_id,
    trackId: p.track_id,
    title: p.title,
    description: p.description,
    speakerLabel: p.speaker_label,
    sortOrder: p.sort_order,
    status: p.status,
    scheduledAt: p.scheduled_at,
    durationMin: p.duration_min,
    sourceKind: p.source_kind, //          screen＝画面共有 / device＝括り付けた NanoKVM（v1 と同じく秘密ではない）
    sourceDeviceId: p.source_device_id,
    overlayVisible: p.overlay_visible,
    cameraPipVisible: !!p.camera_pip_visible, // 演者 PIP の表示（14 §6。トラックで「使う」のときだけ画面に出る）
    live: !!st.live,
    startedAt: st.live ? st.startedAt || null : null,
    // 発表者が「配信停止」を押して止めた（次に配信が始まるまで）。画面は、この演目の映像が途切れても最後の絵を残さない
    // （待機の表示にする。2026-12-07。09 §7.17）
    stopped: !!st.stopped,
  };
}

/**
 * 一般参加者（メンバー・ゲスト・発表者）への映像の公開の実効の値。トラック → 大会 → テナントの順に上書きし、
 * どれも決めていなければ公開する。OFF でも、運営（event.operate）と会場の機器（キオスク）は見られる（07 §17）。
 * @param {boolean|null} trackValue tracks.viewer_video
 */
function effectiveViewerVideo(trackValue, eventSettings = {}, tenantSettings = {}) {
  if (typeof trackValue === 'boolean') return trackValue;
  if (eventSettings && typeof eventSettings.viewerVideo === 'boolean') return eventSettings.viewerVideo;
  if (tenantSettings && typeof tenantSettings.viewerVideo === 'boolean') return tenantSettings.viewerVideo;
  return true;
}

/**
 * 発表者による自分の演目の題名・説明の編集の実効の値。演目 → 大会 → テナントの順に上書きし、どれも決めていなければできない（04 §4.6）。
 * @param {boolean|null} programValue programs.presenter_edit
 */
function effectivePresenterEdit(programValue, eventSettings = {}, tenantSettings = {}) {
  if (typeof programValue === 'boolean') return programValue;
  if (eventSettings && typeof eventSettings.presenterEdit === 'boolean') return eventSettings.presenterEdit;
  if (tenantSettings && typeof tenantSettings.presenterEdit === 'boolean') return tenantSettings.presenterEdit;
  return false;
}

/** 演目の、発表者による編集の実効の値（無い演目は false） */
async function presenterEditOf(q, programId) {
  const r = await q(
    `SELECT p.presenter_edit, e.settings AS event_settings, t.settings AS tenant_settings
       FROM programs p JOIN events e ON e.id = p.event_id JOIN tenants t ON t.id = p.tenant_id WHERE p.id = $1`,
    [programId],
  );
  const x = r.rows[0];
  return x ? effectivePresenterEdit(x.presenter_edit, x.event_settings, x.tenant_settings) : false;
}

/** トラックの実効の値（Map: トラックの ID → boolean）。ids を省くと大会の全トラック、eventId も省くとテナントの全トラック */
async function viewerVideoOfTracks(q, { eventId = null, trackIds = null } = {}) {
  const r = await q(
    `SELECT tr.id, tr.event_id, tr.viewer_video, e.settings AS event_settings, t.settings AS tenant_settings
       FROM tracks tr JOIN events e ON e.id = tr.event_id JOIN tenants t ON t.id = tr.tenant_id
      WHERE ($1::uuid IS NULL OR tr.event_id = $1) AND ($2::uuid[] IS NULL OR tr.id = ANY($2::uuid[]))`,
    [eventId, trackIds],
  );
  return new Map(r.rows.map((x) => [x.id, effectiveViewerVideo(x.viewer_video, x.event_settings, x.tenant_settings)]));
}

/** 画面へ送るトラック。viewerVideo は実効の値（呼び元が分かっていれば渡す） */
function trackView(t, viewerVideo) {
  return {
    id: t.id, slug: t.slug, name: t.name, sortOrder: t.sort_order, onAirProgramId: t.on_air_program_id, qrVisible: t.qr_visible,
    ...(viewerVideo === undefined ? {} : { viewerVideo }),
  };
}

/**
 * テナントの大会（並びは開始日時の新しい順・作成順）。
 * programCount: 各大会の演目の数（行の program_count）も数える（テナント管理の一覧。v1 の大会の一覧の「部屋数」と同じ）。
 */
async function listEvents(q, { programCount = false } = {}) {
  const count = programCount ? ', (SELECT count(*)::int FROM programs p WHERE p.event_id = e.id) AS program_count' : '';
  return (await q(`SELECT e.*${count} FROM events e ORDER BY e.starts_at DESC NULLS LAST, e.created_at DESC`)).rows;
}

/** 演目ごとの表示中のコメントの数（Map: 演目の ID → 数）。v1 の部屋の一覧の「コメント数」と同じく、非表示は数えない */
async function visibleCommentCounts(q, programIds) {
  if (!programIds.length) return new Map();
  const r = await q(
    "SELECT program_id, count(*)::int AS n FROM comments WHERE program_id = ANY($1::uuid[]) AND status = 'visible' GROUP BY program_id",
    [programIds],
  );
  return new Map(r.rows.map((x) => [x.program_id, x.n]));
}

/**
 * 大会の中身（トラック・演目）。manage なら運用メモ・中継サーバ・設定と、演目ごとの表示中のコメントの数（commentCount）も。
 * live は配信中の判定（W7）。
 */
async function eventDetail(q, eventId, { manage = false, live = NO_LIVE } = {}) {
  const ev = (await q('SELECT * FROM events WHERE id = $1', [eventId])).rows[0];
  if (!ev) throw errors.notFound();
  const tracks = (await q('SELECT * FROM tracks WHERE event_id = $1 ORDER BY sort_order, created_at', [eventId])).rows;
  const programs = (await q('SELECT * FROM programs WHERE event_id = $1 ORDER BY sort_order, created_at', [eventId])).rows;
  const presenters = (await q(
    `SELECT r.program_id, u.id, u.nickname FROM role_assignments r JOIN users u ON u.id = r.user_id
      WHERE r.role = 'presenter' AND r.event_id = $1 ORDER BY u.nickname`, [eventId],
  )).rows;
  const video = await viewerVideoOfTracks(q, { eventId });
  const comments = manage ? await visibleCommentCounts(q, programs.map((p) => p.id)) : null;
  const out = {
    event: publicEvent(ev),
    tracks: tracks.map((t) => ({
      ...trackView(t, video.get(t.id) ?? true),
      // 管理: トラックの上書き（null＝大会の設定に従う）
      ...(manage ? {
        defaultMediaServerId: t.default_media_server_id, viewerVideoSetting: t.viewer_video,
        cameraPip: !!t.camera_pip_enabled, cameraCut: !!t.camera_cut_enabled, cameraDeviceId: t.camera_device_id, // 演者映像（14 §4）
      } : {}),
    })),
    programs: programs.map((p) => ({
      ...programView(p, live),
      presenters: presenters.filter((x) => x.program_id === p.id).map((x) => ({ userId: x.id, nickname: x.nickname })),
      ...(manage ? {
        mediaServerId: p.media_server_id, controlMemo: p.control_memo, presenterEditSetting: p.presenter_edit,
        commentCount: comments.get(p.id) || 0, // 表示中のコメントの数（大会の管理の演目の行に出す）
      } : {}),
    })),
  };
  if (manage) {
    out.event.settings = ev.settings;
    out.event.defaultMediaServerId = ev.default_media_server_id;
    out.event.qrGuestLinkId = ev.qr_guest_link_id;
  }
  return out;
}

module.exports = {
  createEvent, updateEvent, setEventStatus, deleteEvent, setQrLink,
  createTrack, updateTrack, deleteTrack, reorderTracks,
  createProgram, updateProgram, updateOwnProgram, deleteProgram, alignProgramServers,
  listEvents, visibleCommentCounts, eventDetail, publicEvent, programView, trackView, liveOf, pickServerForTrack, randomSlug,
  effectiveViewerVideo, viewerVideoOfTracks, effectivePresenterEdit, presenterEditOf,
  MAX_TRACKS, RESERVED_EVENT_SLUGS,
};
