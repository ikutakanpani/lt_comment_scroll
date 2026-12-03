'use strict';

// コメント・リアクション（演目ごと）。仕様: doc/v2/01_requirements.md §4.14（v1 の FR-03〜06・09b）、06 §2.5・§4.3・§4.4、
//   05 comments・reactions、04 §4.3・§4.5
//   ltcs_app のテナント文脈（withTenant）で呼ぶ。権限の判定（投稿・モデレーション）は呼び出し側で済ませる。
//
//   投稿者（actor）: 利用者 { kind: 'user', userId } かゲスト { kind: 'guest', guestId }。名前は投稿時点のニックネームを残す。
//   本人の判定は author_user_id・author_guest_id（v1 の authorSecret は廃止）。v1 から移したコメント（legacy_author）と
//   退会した人のコメント（author_user_id が NULL）は、誰も本人として編集・削除できない。
//   画面へ送る形（publicComment）に投稿者の ID は入れない。代わりに投稿者の鍵（author。HMAC の先頭 16 文字）を入れ、
//   画面は入室の応答で受け取る自分の鍵と比べて、編集・削除のボタンを出す。
//   投稿者の鍵は大会ごと（HMAC の入力に大会の ID を入れる。同じ大会の中では、演目をまたいで同じ人の鍵は同じ）。
//   2026-12-01 の点検: 入力が 'u:<利用者の ID>' だけで、どのテナントのどの大会でも同じ値だった。両方を見られる人が、
//   名前を変えた後の投稿や別のテナントでの投稿を、同じ人のものだと突き合わせられた（鍵の目的は本人の画面の見分けだけ）。
//   NG 語: テナント共通＋大会の語。方式（伏字 mask／拒否 block）は 大会の設定 → テナントの設定 → 既定 mask。
//   非表示のコメントは本人も編集できない（削除はできる）。リアクションは表示中のコメントにだけ付けられる。

const { ApiError, errors } = require('../http/errors');
const { BADGE_KINDS } = require('./tenants');

const REACTION_TYPES = Object.freeze(['like', 'smile', 'cry', 'surprise', 'praise']);
const BODY_MAX = 500;
const HISTORY_DEFAULT = 200;
const HISTORY_MAX = 500;
const MODERATION_LIMIT = 2000;
const NG_MASK = '●';

// ---------- 投稿者 ----------
/** reactions.actor_key と同じ形の鍵（u:利用者・g:ゲスト）。 */
function actorKeyOf(actor) {
  if (actor && actor.kind === 'user' && actor.userId) return `u:${actor.userId}`;
  if (actor && actor.kind === 'guest' && actor.guestId) return `g:${actor.guestId}`;
  throw new Error('actor の形が違います');
}

/** コメントの行の投稿者の鍵（退会した人は null）。 */
function rowActorKey(row) {
  if (row.author_user_id) return `u:${row.author_user_id}`;
  if (row.author_guest_id) return `g:${row.author_guest_id}`;
  if (row.legacy_author) return `l:${row.legacy_author}`;
  return null;
}

/**
 * 投稿者の鍵を作る関数（マスターキーの HMAC の先頭 12 バイト＝ 16 文字。ID を明かさず、本人の画面だけが自分の鍵と比べられる）。
 * 鍵は大会ごと（入力は「大会の ID | 主体の鍵」。大会の ID は UUID で形が決まっているので、区切りで取り違えない）。
 * コメントの鍵は行の event_id、本人の鍵（me.author）はその演目の大会の ID で作る（同じ値でないと、自分のコメントに
 * 編集・削除が出ない）。大会の ID を渡し忘れた呼び出しは、黙って合わない鍵を作らずに落とす。
 * @returns {(eventId: string, actorKey: string) => string}
 */
function authorKeyFor(cipher) {
  return (eventId, actorKey) => {
    if (typeof eventId !== 'string' || !eventId || typeof actorKey !== 'string' || !actorKey) {
      throw new Error('投稿者の鍵には、大会の ID と主体の鍵が要ります');
    }
    return cipher.hmac('comment_author', `${eventId}|${actorKey}`).subarray(0, 12).toString('base64url');
  };
}

function isAuthor(row, actor) {
  if (actor.kind === 'user') return !!row.author_user_id && row.author_user_id === actor.userId;
  if (actor.kind === 'guest') return !!row.author_guest_id && row.author_guest_id === actor.guestId;
  return false;
}

/**
 * 画面へ送るコメント。
 * @param {object} row comments の行（投稿者の鍵は行の event_id で作るので、event_id を含む行を渡す）
 * @param {object} [reactions] {type: 件数}
 * @param {(eventId: string, actorKey: string) => string} [authorKey] 投稿者の鍵を作る関数（無ければ author は null）
 */
function publicComment(row, reactions = {}, authorKey = null) {
  const k = rowActorKey(row);
  return {
    id: row.id,
    programId: row.program_id,
    displayName: row.display_name,
    body: row.body,
    status: row.status,
    edited: row.edited,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    reactions,
    author: k && authorKey ? authorKey(row.event_id, k) : null,
    // コメントの印（発表者・運営・ゲスト。attachBadges が行に付けたもの。付けていない行・当てはまらない行は null。09 §7.13）
    badge: BADGE_KINDS.includes(row.badge) ? row.badge : null,
  };
}

// ---------- コメントの印（09 §7.13）----------
// 種類ごとの実効の設定（大会 → テナント → 付けない）。jsonb の true/false だけを読む（ほかの値は「決めていない」）
const badgeOn = (kind) => `COALESCE(
  CASE jsonb_typeof(e.settings->'commentBadges'->'${kind}') WHEN 'boolean' THEN (e.settings->'commentBadges'->>'${kind}')::boolean END,
  CASE jsonb_typeof(t.settings->'commentBadges'->'${kind}') WHEN 'boolean' THEN (t.settings->'commentBadges'->>'${kind}')::boolean END,
  false)`;
const BADGE_SQL = `
  SELECT c.id,
         CASE
           WHEN c.author_guest_id IS NOT NULL THEN CASE WHEN ${badgeOn('guest')} THEN 'guest' END
           WHEN c.author_user_id IS NULL THEN NULL
           WHEN ${badgeOn('presenter')} AND EXISTS (
                  SELECT 1 FROM role_assignments ra
                   WHERE ra.role = 'presenter' AND ra.program_id = c.program_id AND ra.user_id = c.author_user_id) THEN 'presenter'
           WHEN ${badgeOn('staff')} AND EXISTS (
                  SELECT 1 FROM role_assignments ra
                   WHERE ra.tenant_id = c.tenant_id AND ra.user_id = c.author_user_id
                     AND (ra.role = 'tenant_admin' OR (ra.role IN ('event_admin', 'event_staff') AND ra.event_id = c.event_id))) THEN 'staff'
         END AS badge
    FROM comments c JOIN events e ON e.id = c.event_id JOIN tenants t ON t.id = c.tenant_id
   WHERE c.id = ANY($1::uuid[])`;

/**
 * コメントの行に印（row.badge）を付ける。印は保存せず、いまの役割と設定から決める（設定・指名を変えると、過去のコメントの
 * 印も変わる）。発表者はその演目の発表者だけ。当てはまるものが複数なら 発表者 → 運営 の順で、有効な最初のもの。
 * テナントの文脈（withTenant）の中で呼ぶ。
 * @param {Function} q
 * @param {object[]} rows comments の行（その場で書き足す）
 * @returns {Promise<object[]>} 同じ配列
 */
async function attachBadges(q, rows) {
  const list = rows.filter(Boolean);
  if (!list.length) return rows;
  const r = await q(BADGE_SQL, [list.map((row) => row.id)]);
  const byId = new Map(r.rows.map((x) => [x.id, x.badge]));
  for (const row of list) row.badge = byId.get(row.id) || null;
  return rows;
}

// ---------- 本文・NG 語 ----------
/**
 * 本文の正規化。改行・タブ以外の制御文字と、表示の向きを入れ替える文字・行区切りを落とし、前後の空白を除く。
 * 長すぎる分は v1 と同じく切り詰める（500 文字。コードポイントで数える）。空なら ''。
 */
function normalizeBody(value) {
  if (typeof value !== 'string') return '';
  let s = value.normalize('NFC').replace(/\r\n?/g, '\n');
  s = s.replace(/\p{Cc}/gu, (c) => (c === '\n' || c === '\t' ? c : ''));
  s = s.replace(/[\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, '');
  s = s.trim();
  const cps = [...s];
  return cps.length > BODY_MAX ? cps.slice(0, BODY_MAX).join('').trimEnd() : s;
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * NG 語を当てる（大文字小文字は区別しない）。
 * @returns {{ok: true, body: string, matched: boolean} | {ok: false}}
 */
function applyNgWords(body, words, mode = 'mask') {
  const list = [...new Set((words || []).filter((w) => typeof w === 'string' && w))]
    .sort((a, b) => [...b].length - [...a].length); // 長い語から（短い語が長い語の一部を先に伏せないように）
  let out = body;
  let matched = false;
  for (const w of list) {
    const re = new RegExp(escapeRegExp(w), 'giu');
    if (!re.test(out)) continue;
    matched = true;
    if (mode === 'block') return { ok: false };
    out = out.replace(new RegExp(escapeRegExp(w), 'giu'), (m) => NG_MASK.repeat([...m].length));
  }
  return { ok: true, body: out, matched };
}

const modeOf = (settings) => (settings && (settings.ngWordMode === 'mask' || settings.ngWordMode === 'block') ? settings.ngWordMode : null);

/** 大会に効く NG 語と方式。 */
async function ngContext(q, eventId) {
  const s = (await q(
    'SELECT e.settings AS es, t.settings AS ts FROM events e JOIN tenants t ON t.id = e.tenant_id WHERE e.id = $1',
    [eventId],
  )).rows[0] || {};
  const words = (await q('SELECT word FROM ng_words WHERE event_id IS NULL OR event_id = $1', [eventId])).rows.map((x) => x.word);
  return { mode: modeOf(s.es) || modeOf(s.ts) || 'mask', words };
}

async function cleanBodyFor(q, eventId, body) {
  const text = normalizeBody(body);
  if (!text) throw errors.validation({ body: `1〜${BODY_MAX} 文字` });
  const ng = await ngContext(q, eventId);
  const r = applyNgWords(text, ng.words, ng.mode);
  if (!r.ok) throw new ApiError(400, 'NG_WORD', '使えない言葉が含まれているため、投稿できません');
  return r.body;
}

/** 投稿時点の名前（利用者・ゲストのニックネーム）。 */
async function nicknameOf(q, actor) {
  const r = actor.kind === 'user'
    ? await q('SELECT nickname FROM users WHERE id = $1', [actor.userId])
    : await q('SELECT nickname FROM guests WHERE id = $1 AND revoked_at IS NULL', [actor.guestId]);
  if (!r.rowCount) throw errors.unauthenticated();
  return r.rows[0].nickname;
}

// ---------- 投稿・本人の編集と削除 ----------
/** 投稿する（演目が大会のものであることは外部キーが保つ）。@returns 行 */
async function createComment(q, { tenantId, eventId, programId, actor, body }) {
  const text = await cleanBodyFor(q, eventId, body);
  const name = await nicknameOf(q, actor);
  const row = (await q(
    `INSERT INTO comments (tenant_id, event_id, program_id, author_user_id, author_guest_id, display_name, body)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [tenantId, eventId, programId, actor.kind === 'user' ? actor.userId : null,
      actor.kind === 'guest' ? actor.guestId : null, name, text],
  )).rows[0];
  await attachBadges(q, [row]);
  return row;
}

async function lockComment(q, commentId) {
  const row = (await q('SELECT * FROM comments WHERE id = $1 FOR UPDATE', [commentId])).rows[0];
  if (!row) throw errors.notFound();
  return row;
}

/** 本人の編集。@returns 行 */
async function editOwnComment(q, { commentId, actor, body }) {
  const cur = await lockComment(q, commentId);
  if (!isAuthor(cur, actor)) throw errors.forbidden('自分のコメントだけ編集できます');
  if (cur.status !== 'visible') throw new ApiError(409, 'COMMENT_HIDDEN', '非表示になったコメントは編集できません');
  const text = await cleanBodyFor(q, cur.event_id, body);
  const row = (await q('UPDATE comments SET body = $2, edited = true WHERE id = $1 RETURNING *', [commentId, text])).rows[0];
  await attachBadges(q, [row]);
  return row;
}

/** 本人の削除。@returns {{row, projection}}（projection は投影から外れたときの新しい投影。変わらなければ undefined） */
async function deleteOwnComment(q, { commentId, actor }) {
  const cur = await lockComment(q, commentId);
  if (!isAuthor(cur, actor)) throw errors.forbidden('自分のコメントだけ削除できます');
  await q('DELETE FROM comments WHERE id = $1', [commentId]);
  const { dropFromProjection } = require('./projection');
  return { row: cur, projection: await dropFromProjection(q, cur.program_id, commentId) };
}

// ---------- モデレーション ----------
/**
 * 非表示・再表示。@returns {{row, changed: boolean, projection}}（projection は非表示で投影から外れたときだけ）
 */
async function setCommentStatus(q, { commentId, status }) {
  if (status !== 'visible' && status !== 'hidden') throw errors.validation({ status: 'visible か hidden' });
  const cur = await lockComment(q, commentId);
  if (cur.status === status) {
    await attachBadges(q, [cur]);
    return { row: cur, changed: false, projection: undefined };
  }
  const row = (await q('UPDATE comments SET status = $2 WHERE id = $1 RETURNING *', [commentId, status])).rows[0];
  await attachBadges(q, [row]);
  let projection;
  if (status === 'hidden') {
    const { dropFromProjection } = require('./projection');
    projection = await dropFromProjection(q, cur.program_id, commentId);
  }
  return { row, changed: true, projection };
}

/** モデレーターの削除。@returns {{row, projection}} */
async function removeComment(q, { commentId }) {
  const cur = await lockComment(q, commentId);
  await q('DELETE FROM comments WHERE id = $1', [commentId]);
  const { dropFromProjection } = require('./projection');
  return { row: cur, projection: await dropFromProjection(q, cur.program_id, commentId) };
}

// ---------- 読み取り ----------
/** コメントごとのリアクションの件数。@returns {Map<commentId, {type: n}>} */
async function reactionCounts(q, commentIds) {
  const out = new Map();
  if (!commentIds.length) return out;
  const r = await q(
    'SELECT comment_id, type, count(*)::int AS n FROM reactions WHERE comment_id = ANY($1::uuid[]) GROUP BY comment_id, type',
    [commentIds],
  );
  for (const x of r.rows) {
    if (!out.has(x.comment_id)) out.set(x.comment_id, {});
    out.get(x.comment_id)[x.type] = x.n;
  }
  return out;
}

/** 自分が付けたリアクション。@returns {{[commentId]: string[]}} */
async function myReactions(q, commentIds, actorKey) {
  const out = {};
  if (!commentIds.length || !actorKey) return out;
  const r = await q(
    'SELECT comment_id, type FROM reactions WHERE actor_key = $1 AND comment_id = ANY($2::uuid[]) ORDER BY comment_id, type',
    [actorKey, commentIds],
  );
  for (const x of r.rows) (out[x.comment_id] ||= []).push(x.type);
  return out;
}

const clampLimit = (value) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), HISTORY_MAX) : HISTORY_DEFAULT;
};

/**
 * 演目のコメント（直近を古い順に）。all なら非表示も含めて直近 2000 件（モデレーション）。
 * @returns {Promise<Array<{row: object, reactions: object}>>}
 */
async function listComments(q, programId, { all = false, limit } = {}) {
  const n = all ? MODERATION_LIMIT : clampLimit(limit);
  const rows = (await q(
    `SELECT * FROM (
       SELECT * FROM comments WHERE program_id = $1 ${all ? '' : "AND status = 'visible'"}
        ORDER BY created_at DESC, id DESC LIMIT $2
     ) x ORDER BY created_at, id`,
    [programId, n],
  )).rows;
  const counts = await reactionCounts(q, rows.map((r) => r.id));
  await attachBadges(q, rows);
  return rows.map((row) => ({ row, reactions: counts.get(row.id) || {} }));
}

/** コメント 1 件とリアクションの件数（表示中だけなら visibleOnly）。無ければ null。 */
async function getComment(q, commentId, { visibleOnly = false } = {}) {
  const row = (await q('SELECT * FROM comments WHERE id = $1', [commentId])).rows[0];
  if (!row || (visibleOnly && row.status !== 'visible')) return null;
  await attachBadges(q, [row]);
  return { row, reactions: (await reactionCounts(q, [row.id])).get(row.id) || {} };
}

/** リアクションの多い表示中のコメント（Stream Deck の「今の一番」・一覧の投影）。@returns {Array<{id, total}>} */
async function topComments(q, programId, n = 1) {
  const limit = Math.min(Math.max(Number.parseInt(n, 10) || 1, 1), 20);
  const r = await q(
    `SELECT c.id, count(*)::int AS total
       FROM comments c JOIN reactions r ON r.comment_id = c.id
      WHERE c.program_id = $1 AND c.status = 'visible'
      GROUP BY c.id, c.created_at ORDER BY total DESC, c.created_at, c.id LIMIT $2`,
    [programId, limit],
  );
  return r.rows.map((x) => ({ id: x.id, total: x.total }));
}

// ---------- リアクション ----------
/**
 * 付け外し（同じ人・同じ種類は 1 つ）。知らない種類は v1 と同じく like に丸める。
 * @returns {Promise<{row: object, type: string, added: boolean, reactions: object}>}
 */
async function toggleReaction(q, { tenantId, commentId, actorKey, type }) {
  const t = REACTION_TYPES.includes(type) ? type : 'like';
  const row = (await q('SELECT * FROM comments WHERE id = $1', [commentId])).rows[0];
  if (!row || row.status !== 'visible') throw errors.notFound();
  const del = await q('DELETE FROM reactions WHERE comment_id = $1 AND actor_key = $2 AND type = $3', [commentId, actorKey, t]);
  let added = false;
  if (!del.rowCount) {
    const ins = await q(
      'INSERT INTO reactions (comment_id, tenant_id, actor_key, type) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
      [commentId, tenantId, actorKey, t],
    );
    added = ins.rowCount > 0;
  }
  const reactions = (await reactionCounts(q, [commentId])).get(commentId) || {};
  if (added) await attachBadges(q, [row]); // 付けたときは、コメントを会場へもう一度流す（名前の出る画面に印も要る）
  return { row, type: t, added, reactions };
}

/**
 * モデレーション用: コメントの投稿者の種類とメールアドレス（03 §2・09 §7.14）。
 *   演目のコメント全体（programId）か、コメント 1 件（commentId）の投稿者を引く。返すのは「投稿者の鍵 → 情報」。
 *   メールアドレスはそのまま返す（一部を伏せるかは呼び出し側が、見る人の権限で決める）。ゲストと、テナントを
 *   抜けた人・退会した人にはメールが無い（null）。
 * @param {(eventId: string, actorKey: string) => string} authorKey
 * @returns {Promise<Map<string, {kind: 'user'|'guest', email: string|null, emailVerified: boolean}>>}
 */
async function commentAuthors(q, { programId = null, commentId = null }, authorKey) {
  if (!programId && !commentId) return new Map();
  const r = await q(
    `SELECT DISTINCT c.event_id, c.author_user_id, c.author_guest_id, u.email, u.email_idp_verified
       FROM comments c LEFT JOIN users u ON u.id = c.author_user_id
      WHERE ($1::uuid IS NULL OR c.program_id = $1) AND ($2::uuid IS NULL OR c.id = $2)
        AND (c.author_user_id IS NOT NULL OR c.author_guest_id IS NOT NULL)`,
    [programId, commentId],
  );
  const out = new Map();
  for (const row of r.rows) {
    out.set(authorKey(row.event_id, rowActorKey(row)), {
      kind: row.author_user_id ? 'user' : 'guest',
      email: row.author_user_id ? (row.email || null) : null,
      emailVerified: !!(row.author_user_id && row.email_idp_verified),
    });
  }
  return out;
}

module.exports = {
  REACTION_TYPES, BODY_MAX,
  actorKeyOf, rowActorKey, authorKeyFor, isAuthor, publicComment, attachBadges, normalizeBody, applyNgWords, ngContext,
  createComment, editOwnComment, deleteOwnComment, setCommentStatus, removeComment,
  reactionCounts, myReactions, listComments, getComment, topComments, toggleReaction, commentAuthors,
};
