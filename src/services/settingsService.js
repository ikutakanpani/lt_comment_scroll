'use strict';

// 公開設定（サイト名・投稿者向け注意事項）の既定値と、検証/サニタイズ付き更新。
// クライアントへ配信する値はここで一元管理する。表示側は textContent で描画するため
// 値に HTML が含まれてもスクリプトとしては実行されない（XSS 対策はサニタイズと描画の二重）。

const config = require('../config');
const settingsRepo = require('../repositories/settingsRepo');

const KEYS = { SITE_TITLE: 'site_title', POSTER_NOTICE: 'poster_notice' };

const DEFAULTS = {
  [KEYS.SITE_TITLE]: 'LT Comment Scroll',
  [KEYS.POSTER_NOTICE]:
    '投稿の前にお読みください。\n'
    + '・誹謗中傷、差別的・攻撃的な発言は禁止です。\n'
    + '・個人情報やプライバシーを侵害する内容は投稿しないでください。\n'
    + '・登壇者と参加者への敬意を持ってご利用ください。',
};

// 単一行用: すべての制御文字（C0 + DEL）を除去
const CTRL_SINGLE = new RegExp('[\\u0000-\\u001f\\u007f]', 'g');
// 複数行用: 改行(LF)・タブは残し、他の制御文字を除去
const CTRL_MULTI = new RegExp('[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]', 'g');

/** クライアントへ返す公開設定。未設定キーは既定値で補完する。 */
function getPublic() {
  const stored = settingsRepo.getAll();
  return {
    siteTitle: stored[KEYS.SITE_TITLE] ?? DEFAULTS[KEYS.SITE_TITLE],
    posterNotice: stored[KEYS.POSTER_NOTICE] ?? DEFAULTS[KEYS.POSTER_NOTICE],
  };
}

// 制御文字を除去し前後空白を整え、上限長で切り詰める。
function clean(s, max, { multiline = false } = {}) {
  if (typeof s !== 'string') return '';
  const cleaned = s.replace(multiline ? CTRL_MULTI : CTRL_SINGLE, multiline ? '' : ' ');
  return cleaned.trim().slice(0, max);
}

/**
 * admin からの設定更新（部分更新可）。
 * 各値を検証・サニタイズして保存し、最新の公開設定を返す。
 * @throws code=INVALID_TITLE サイト名が空
 */
function update({ siteTitle, posterNotice }) {
  if (siteTitle !== undefined) {
    const v = clean(siteTitle, config.maxSiteTitleLen);
    if (!v) {
      const e = new Error('site title required');
      e.code = 'INVALID_TITLE';
      throw e;
    }
    settingsRepo.set(KEYS.SITE_TITLE, v);
  }
  if (posterNotice !== undefined) {
    // 注意事項は空も許容（admin が非表示にできる）
    settingsRepo.set(KEYS.POSTER_NOTICE, clean(posterNotice, config.maxNoticeLen, { multiline: true }));
  }
  return getPublic();
}

module.exports = { getPublic, update, DEFAULTS, KEYS };
