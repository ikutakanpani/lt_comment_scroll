'use strict';

const config = require('../config');

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// NG ワードを適用する（words はイベントごとの語句配列）。
// mode = 'mask' : 該当箇所を伏字（●）へ置換し { ok:true, body } を返す
// mode = 'block': 該当があれば { ok:false } を返す（投稿拒否）
function apply(body, words) {
  const list = (words || []).filter(Boolean);
  if (!list.length) return { ok: true, body };
  let result = body;
  let found = false;
  for (const w of list) {
    const re = new RegExp(escapeRegExp(w), 'gi');
    if (re.test(result)) {
      found = true;
      if (config.ngWordMode === 'mask') {
        result = result.replace(new RegExp(escapeRegExp(w), 'gi'), '●'.repeat([...w].length));
      }
    }
  }
  if (config.ngWordMode === 'block' && found) return { ok: false };
  return { ok: true, body: result };
}

module.exports = { apply };
