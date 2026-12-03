'use strict';

// 投影（モデレーター画面・会場コントロール → 投影画面）。仕様: v1 の詳細設計 8.9、doc/v2/05_database.md §4.3（programs.projection）
//   演目ごとに投影の状態を 1 つだけ持つ（v1 と同じ）。
//     pin  … 選んだコメント 1 件を、解除するまで固定表示する
//     list … 見出し付きの一覧（ランキング）。並びは指定の順。表示中のコメントだけ・重複なし・最大 10 件
//   固定表示と一覧は排他（後から設定した方が有効）。保存の形は {"kind":"pin","id"} / {"kind":"list","title","ids"}（v1 と同じ）。
//   画面へ送る形（publicProjection）は、その時点で表示中のコメントだけを載せ、空なら {kind:'none'}。
//   ltcs_app のテナント文脈で呼ぶ。権限（event.operate）の判定は呼び出し側。

const { errors } = require('../http/errors');
const { publicComment, reactionCounts, attachBadges } = require('./comments');

const MAX_ITEMS = 10;
const TITLE_MAX = 40;
const SCAN_MAX = 200;
const NONE = Object.freeze({ kind: 'none' });

/** 保存してある値 → 内部の形（壊れた値・知らない種類は「なし」）。 */
function readState(raw) {
  if (!raw || typeof raw !== 'object') return NONE;
  if (raw.kind === 'pin' && typeof raw.id === 'string') return { kind: 'pin', id: raw.id };
  if (raw.kind === 'list' && Array.isArray(raw.ids)) {
    return { kind: 'list', title: typeof raw.title === 'string' ? raw.title : '', ids: raw.ids.filter((x) => typeof x === 'string') };
  }
  return NONE;
}

/** 見出しの正規化（制御文字・表示の向きを変える文字を落とし、40 文字まで）。 */
function normalizeTitle(title) {
  if (typeof title !== 'string') return '';
  const s = title.normalize('NFC').replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').replace(/\p{Bidi_Control}/gu, '').trim();
  return [...s].slice(0, TITLE_MAX).join('').trim();
}

const isUuid = (s) => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

/** 演目の表示中のコメント（ids の順。無い・非表示・別の演目は除く）。 */
async function visibleRows(q, programId, ids) {
  const list = ids.filter(isUuid);
  if (!list.length) return [];
  const r = await q(
    "SELECT * FROM comments WHERE program_id = $1 AND status = 'visible' AND id = ANY($2::uuid[])",
    [programId, list],
  );
  const byId = new Map(r.rows.map((x) => [x.id, x]));
  return list.map((id) => byId.get(id)).filter(Boolean);
}

/** 画面へ送る投影（コメントとリアクションの件数を含む）。 */
async function publicProjection(q, programId, raw) {
  const st = readState(raw);
  if (st.kind === 'none') return { kind: 'none' };
  const rows = await visibleRows(q, programId, st.kind === 'pin' ? [st.id] : st.ids);
  if (!rows.length) return { kind: 'none' };
  const counts = await reactionCounts(q, rows.map((x) => x.id));
  await attachBadges(q, rows); // 投影にも名前が出るので、印も付ける（09 §7.13）
  const items = rows.map((row) => publicComment(row, counts.get(row.id) || {}));
  return st.kind === 'pin' ? { kind: 'pin', comment: items[0] } : { kind: 'list', title: st.title, items };
}

async function lockProgram(q, programId) {
  const p = (await q('SELECT id, projection FROM programs WHERE id = $1 FOR UPDATE', [programId])).rows[0];
  if (!p) throw errors.notFound();
  return p;
}

async function save(q, programId, st) {
  await q('UPDATE programs SET projection = $2 WHERE id = $1', [programId, st.kind === 'none' ? null : JSON.stringify(st)]);
  return publicProjection(q, programId, st.kind === 'none' ? null : st);
}

/** 演目の今の投影（画面へ送る形）。 */
async function currentProjection(q, programId) {
  const p = (await q('SELECT projection FROM programs WHERE id = $1', [programId])).rows[0];
  if (!p) throw errors.notFound();
  return publicProjection(q, programId, p.projection);
}

/**
 * 投影を設定する。input: {kind: 'pin', commentId} | {kind: 'list', title, commentIds} | {kind: 'none'}
 * @returns {Promise<object>} 画面へ送る投影
 */
async function setProjection(q, programId, input = {}) {
  await lockProgram(q, programId);
  if (input.kind === 'none') return save(q, programId, NONE);
  if (input.kind === 'pin') {
    if (!isUuid(input.commentId)) throw errors.notFound('コメントが見つかりません');
    const row = (await q('SELECT status FROM comments WHERE id = $1 AND program_id = $2', [input.commentId, programId])).rows[0];
    if (!row) throw errors.notFound('コメントが見つかりません');
    if (row.status !== 'visible') throw errors.conflict('非表示のコメントは投影できません');
    return save(q, programId, { kind: 'pin', id: input.commentId });
  }
  if (input.kind === 'list') {
    if (!Array.isArray(input.commentIds)) throw errors.validation({ commentIds: '表示中のコメントを 1 件以上' });
    const seen = new Set();
    const wanted = [];
    for (const id of input.commentIds.slice(0, SCAN_MAX)) {
      if (!isUuid(id) || seen.has(id)) continue;
      seen.add(id);
      wanted.push(id);
    }
    const ids = (await visibleRows(q, programId, wanted)).slice(0, MAX_ITEMS).map((x) => x.id);
    if (!ids.length) throw errors.validation({ commentIds: '表示中のコメントを 1 件以上' });
    return save(q, programId, { kind: 'list', title: normalizeTitle(input.title), ids });
  }
  throw errors.validation({ kind: 'pin・list・none のどれか' });
}

/**
 * コメントが非表示・削除になったとき、投影から外す。一覧が空になれば解除。
 * @returns {Promise<object|undefined>} 変わったときは新しい投影（画面へ送る形）、変わらなければ undefined
 */
async function dropFromProjection(q, programId, commentId) {
  const p = await lockProgram(q, programId).catch(() => null);
  if (!p) return undefined;
  const st = readState(p.projection);
  if (st.kind === 'pin' && st.id === commentId) return save(q, programId, NONE);
  if (st.kind === 'list' && st.ids.includes(commentId)) {
    const ids = st.ids.filter((id) => id !== commentId);
    return save(q, programId, ids.length ? { kind: 'list', title: st.title, ids } : NONE);
  }
  return undefined;
}

module.exports = { readState, normalizeTitle, publicProjection, currentProjection, setProjection, dropFromProjection, MAX_ITEMS, TITLE_MAX };
