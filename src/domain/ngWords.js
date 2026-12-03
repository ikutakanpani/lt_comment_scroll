'use strict';

// NG 語（テナント共通＝event_id が NULL・大会ごと）。仕様: doc/v2/05_database.md ng_words、06 §2.4・§2.5
//   ltcs_app のテナント文脈で呼ぶ。投稿への当て方（伏字・拒否）は W6（v1 の ngWordService と同じ）。

const { errors } = require('../http/errors');
const { text } = require('./common');

async function listNgWords(q, eventId = null) {
  const r = await q('SELECT id, word, event_id, created_at FROM ng_words WHERE event_id IS NOT DISTINCT FROM $1 ORDER BY word', [eventId]);
  return r.rows.map((x) => ({ id: x.id, word: x.word, eventId: x.event_id, createdAt: x.created_at }));
}

/** 足す（同じ語はそのまま）。@returns {Promise<{id: string, word: string, created: boolean}>} */
async function addNgWord(q, { tenantId, eventId = null, word, createdBy }) {
  const w = text(word, { min: 1, max: 64 });
  if (!w) throw errors.validation({ word: '1〜64 文字' });
  const r = await q(
    `INSERT INTO ng_words (tenant_id, event_id, word, created_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, event_id, word) DO NOTHING RETURNING id`,
    [tenantId, eventId, w, createdBy],
  );
  if (r.rowCount) return { id: r.rows[0].id, word: w, created: true };
  const cur = await q('SELECT id FROM ng_words WHERE event_id IS NOT DISTINCT FROM $1 AND word = $2', [eventId, w]);
  return { id: cur.rows[0].id, word: w, created: false };
}

async function deleteNgWord(q, { eventId = null, id }) {
  const r = await q('DELETE FROM ng_words WHERE id = $1 AND event_id IS NOT DISTINCT FROM $2 RETURNING word', [id, eventId]);
  if (!r.rowCount) throw errors.notFound();
  return r.rows[0].word;
}

module.exports = { listNgWords, addNgWord, deleteNgWord };
