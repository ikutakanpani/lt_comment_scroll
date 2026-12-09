'use strict';

// 演者映像のカメラ入力の、送出の状態の記録（2026-12-08。doc/v2/14_presenter_camera.md §5.1.1）。
//
// 利用者の報告「カメラ入力のウィンドウが、送っている最中に突然固まる（ブラウザ全体は固まらない。RDP 先の PC で使っている）」の
// 切り分けのため。カメラ入力のウィンドウが、送っている間 6 秒ごとに、取り込み・符号化・確認の映像の描画のコマ数と、ウィンドウの
// 処理の遅れ・隠れ扱いかを送ってくる（POST /api/livekit/camera-diag）。ここで前回と比べ、異常が起きた瞬間・戻った瞬間と、
// 1 分ごとの要約をサーバのログ（journalctl -u ltcs の [camdiag]）に残す。DB には残さない（再起動で忘れてよい）。
//
// 見分けたいこと:
//   取り込みが止まった   … カメラ（ドライバ・USB）から絵が来ない。送出も止まる
//   符号化が止まった     … 絵は来ているのに、送る側の符号化が進まない（重すぎる・符号化器の不具合）
//   描画だけ止まった     … 送出は続いているのに、確認の映像が描かれない（ウィンドウが隠れ扱い・RDP の描画）。会場は動いている
//   ウィンドウの処理の遅れ … ウィンドウの JS が長く止まった（そのプロセスが重い）
//   報告が途切れた       … 6 秒ごとの報告が来ない（ウィンドウごと固まった・回線）。戻ったときに、何秒来なかったかを残す

const INTERVAL_MS = 6000; // ウィンドウが送ってくる間隔（public/js/camera.js の DIAG_EVERY × STATS_MS）
const GAP_MS = INTERVAL_MS * 3; // これより長く報告が来なければ「途切れた」
const SUMMARY_MS = 60_000;
const FORGET_MS = 10 * 60_000; // これより長く報告の無いトラックは忘れる

const num = (v, max = 1e12) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : null);
const str = (v, max = 40) => (typeof v === 'string' ? v.replace(/[^\x20-\x7e]/g, '').slice(0, max) : null);

/** 送られてきた本文から、使う値だけを取り出す（形の違う値は null） */
function sanitize(b) {
  const o = b && typeof b === 'object' ? b : {};
  return {
    start: o.start === true,
    codec: ['h264', 'vp9', 'av1'].includes(o.codec) ? o.codec : null,
    quality: ['dual', '1080', '480'].includes(o.quality) ? o.quality : null,
    vis: o.vis === 'hidden' ? 'hidden' : o.vis === 'visible' ? 'visible' : null,
    focus: typeof o.focus === 'boolean' ? o.focus : null,
    capFrames: num(o.capFrames),
    capFps: num(o.capFps, 1000),
    encFrames: num(o.encFrames),
    sentFps: num(o.sentFps, 1000),
    paintFps: num(o.paintFps, 1000),
    lagMs: num(o.lagMs, 3_600_000),
    width: num(o.width, 10000),
    height: num(o.height, 10000),
    limit: ['none', 'cpu', 'bandwidth', 'other'].includes(o.limit) ? o.limit : null,
    encoder: str(o.encoder),
    trackState: ['live', 'ended'].includes(o.trackState) ? o.trackState : null,
    muted: typeof o.muted === 'boolean' ? o.muted : null,
  };
}

const PROBLEM_TEXT = {
  capture: '取り込みが止まっている（カメラから絵が来ない）',
  encode: '符号化が止まっている（絵は来ているのに送れていない）',
  paint: '確認の映像の描画が止まっている（送出は続いている）',
  hidden: 'ウィンドウが隠れ扱い',
  lag: 'ウィンドウの処理が止まった',
  muted: 'カメラの映像が一時停止扱い（muted）',
  ended: 'カメラの映像が終わった（ended）',
};

/** 前回の報告と比べて、いまの異常の一覧（PROBLEM_TEXT の鍵） */
function problemsOf(d, prev) {
  const p = [];
  if (d.trackState === 'ended') p.push('ended');
  if (d.muted === true) p.push('muted');
  const captureStopped = !!prev && d.capFrames !== null && prev.capFrames !== null && d.capFrames <= prev.capFrames;
  if (captureStopped) p.push('capture');
  else if (prev && d.encFrames !== null && prev.encFrames !== null && d.encFrames <= prev.encFrames) p.push('encode');
  if (!captureStopped && d.paintFps === 0) p.push('paint');
  if (d.vis === 'hidden') p.push('hidden');
  if (d.lagMs !== null && d.lagMs >= 1000) p.push('lag');
  return p;
}

const CODEC_LABEL = { h264: 'H.264', vp9: 'VP9', av1: 'AV1' };
const fps = (v) => (v === null ? '—' : `${Math.round(v)}fps`);
/** 1 行の数字（ログに付ける） */
function figures(d) {
  const parts = [
    `${CODEC_LABEL[d.codec] || '—'}${d.encoder ? `（${d.encoder}）` : ''}`,
    d.width && d.height ? `${d.width}×${d.height}` : null,
    `取り込み ${fps(d.capFps)}`,
    `送出 ${fps(d.sentFps)}`,
    `描画 ${fps(d.paintFps)}`,
    `処理の遅れ 最大 ${d.lagMs === null ? '—' : `${Math.round(d.lagMs)}ms`}`,
    d.vis === 'hidden' ? '隠れ扱い' : d.vis === 'visible' ? '表示中' : null,
    d.focus === false ? '前面でない' : null,
    d.limit && d.limit !== 'none' ? `制限: ${d.limit === 'cpu' ? 'CPU' : d.limit === 'bandwidth' ? '回線' : 'その他'}` : null,
  ];
  return parts.filter(Boolean).join('・');
}

/**
 * @param {{log?: Console, now?: () => number}} [o]
 */
function createCameraDiag({ log = console, now = Date.now } = {}) {
  const tracks = new Map(); // trackId → { at, d, problems: string[], summaryAt }

  function forgetOld(t) {
    for (const [id, s] of tracks) if (t - s.at > FORGET_MS) tracks.delete(id);
  }

  /**
   * 1 回分の報告を受ける。
   * @param {string} trackId
   * @param {string} label ログの見出し（大会 ／ トラック）
   * @param {object} body ウィンドウが送った本文
   * @returns {{problems: string[], gapMs: number|null}}
   */
  function report(trackId, label, body) {
    const t = now();
    forgetOld(t);
    const d = sanitize(body);
    const head = `[camdiag] [${label}]`;
    const s = tracks.get(trackId);
    // 送り始め（ウィンドウが「開始」・つなぎ直しをした最初の報告）: 前の比べる相手を捨てる
    const prev = s && !d.start ? s.d : null;
    let gapMs = null;
    if (d.start) log.info(`${head} 送出を始めました: ${figures(d)}`);
    else if (s && t - s.at > GAP_MS) {
      gapMs = t - s.at;
      log.info(`${head} 報告が ${Math.round(gapMs / 1000)} 秒届いていませんでした（ウィンドウごと止まっていた・回線）。いま: ${figures(d)}`);
    }
    const problems = problemsOf(d, prev);
    const before = s && !d.start ? s.problems : [];
    const added = problems.filter((k) => !before.includes(k));
    const removed = before.filter((k) => !problems.includes(k));
    if (added.length) log.info(`${head} 異常: ${added.map((k) => PROBLEM_TEXT[k]).join('／')}。いま: ${figures(d)}`);
    if (removed.length) log.info(`${head} 戻りました: ${removed.map((k) => PROBLEM_TEXT[k]).join('／')}。いま: ${figures(d)}`);
    let summaryAt = s && !d.start ? s.summaryAt : t;
    if (t - summaryAt >= SUMMARY_MS) {
      log.info(`${head} 要約: ${figures(d)}${problems.length ? `（異常: ${problems.map((k) => PROBLEM_TEXT[k]).join('／')}）` : ''}`);
      summaryAt = t;
    }
    tracks.set(trackId, { at: t, d, problems, summaryAt });
    return { problems, gapMs };
  }

  /** ウィンドウが送出を止めた（報告の途切れと見分けるため） */
  function stopped(trackId, label) {
    if (tracks.delete(trackId)) log.info(`[camdiag] [${label}] 送出を止めました`);
  }

  return { report, stopped };
}

module.exports = { createCameraDiag, sanitize, problemsOf, INTERVAL_MS, GAP_MS };
