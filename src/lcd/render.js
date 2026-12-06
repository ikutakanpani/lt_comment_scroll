'use strict';

// 発表者モニター（IoT 液晶）の画面の合成（描画プロセス用）。
// 配置は doc/02_design/presenter_lcd_spec.md の 3 章（画像を大きく映す横置き。480×320 が基準）。
//
//   ┌ 状態の帯 ──────────────┐  ● 投影中 / □ 投影停止 / 待機中 … 右に時計
//   │ 画像の領域             │  オーバーレイ画像（無ければ題名を大きく）
//   └ 下の帯 ────────────────┘  題名
//
// 文字は fillText でそのまま描く（マークアップとしては解釈されない）。

const fs = require('node:fs');

let lib = null;                 // @napi-rs/canvas（init で読み込む。無ければ例外）
const FONT = 'LtLcd';

const C = {
  bg: '#0b0f14', panel: '#131a22', line: '#263241', dim: '#8b98a8', text: '#f4f7fa',
  live: '#d0021b', stop: '#39424e', wait: '#1d2733',
  camera: '#8a1f5c', // カメラ割込み中（会場の画面は演者のカメラ。Stream Deck の「カメラ割込み」と同じ赤紫。14 §8.6）
};

/** ライブラリとフォントを読み込む。読み込めなければ例外（呼び出し側が「致命的」として扱う）。 */
function init({ fontPath }) {
  try {
    lib = require('@napi-rs/canvas');
  } catch (e) {
    e.lcdReason = 'canvas';     // 画像ライブラリ（または、この OS・CPU 用のバイナリ）が入っていない
    throw e;
  }
  fs.accessSync(fontPath, fs.constants.R_OK);
  if (!lib.GlobalFonts.registerFromPath(fontPath, FONT)) throw new Error(`font not loadable: ${fontPath}`);
}

/** 画像のバイト列（WebP など）を読み込む。失敗は例外。 */
function loadImage(buf) {
  return lib.loadImage(buf);
}

const font = (px) => `${px}px ${FONT}`;

// 画面の大きさごとの寸法。横置きは 480×320、縦置きは 320×480 を等倍とし、ほかは比率で拡縮する。
function metrics(W, H) {
  const s = W >= H ? Math.min(W / 480, H / 320) : Math.min(W / 320, H / 480);
  const px = (n) => Math.max(1, Math.round(n * s));
  return { W, H, px, bandH: px(40), footH: px(36) };
}

// 同じ大きさのキャンバスは使い回す（毎秒の描画で作り直さない）
const canvases = new Map();
function canvasFor(W, H) {
  const key = `${W}x${H}`;
  let cv = canvases.get(key);
  if (!cv) {
    if (canvases.size >= 8) canvases.clear();
    cv = lib.createCanvas(W, H);
    canvases.set(key, cv);
  }
  const ctx = cv.getContext('2d');
  ctx.globalAlpha = 1;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, W, H);
  return { cv, ctx };
}

/** 幅に収まるように、末尾を … で切る */
function ellipsize(ctx, s, maxW) {
  if (maxW <= 0) return '';
  if (ctx.measureText(s).width <= maxW) return s;
  const chars = Array.from(s);
  while (chars.length > 1 && ctx.measureText(chars.join('') + '…').width > maxW) chars.pop();
  return chars.join('') + '…';
}

/** 幅で折り返す（最大 maxLines 行。あふれは …）。英数字の続き（単語）は途中で切らない */
function wrap(ctx, s, maxW, maxLines) {
  const units = s.match(/[A-Za-z0-9][A-Za-z0-9.\-_/:]*|\s+|[\s\S]/gu) || [];
  const lines = [];
  let cur = '';
  const pushLine = () => { lines.push(cur.replace(/\s+$/u, '')); cur = ''; };
  for (let i = 0; i < units.length; i++) {
    let u = units[i];
    if (!cur && /^\s+$/u.test(u)) continue;                       // 行頭の空白は捨てる
    if (ctx.measureText(cur + u).width <= maxW) { cur += u; continue; }
    if (cur) {
      if (lines.length === maxLines - 1) {                          // 最後の行: 残りを … で切る
        cur = ellipsize(ctx, cur + units.slice(i).join(''), maxW); pushLine(); return lines;
      }
      pushLine();
      if (/^\s+$/u.test(u)) continue;
    }
    while (ctx.measureText(u).width > maxW) {                        // 1 単語だけで幅を超える: 文字単位で切る
      const chars = Array.from(u);
      let k = 1;
      while (k < chars.length && ctx.measureText(chars.slice(0, k + 1).join('')).width <= maxW) k++;
      if (lines.length === maxLines - 1) {
        cur = ellipsize(ctx, u + units.slice(i + 1).join(''), maxW); pushLine(); return lines;
      }
      cur = chars.slice(0, k).join(''); pushLine();
      u = chars.slice(k).join('');
    }
    cur = u;
  }
  if (cur) pushLine();
  return lines;
}

/**
 * 数字（と :）を、決まった幅の升に 1 文字ずつ、右詰めで置く。数字が変わっても、ほかの桁が動かない
 * （＝ IoT サーバが機器へ送る差分が、変わった桁の周りだけになる）。戻り値は左端の x。
 */
function fixedDigits(ctx, s, xRight, y, px) {
  ctx.font = font(px);
  const cell = Math.ceil(px * 0.6);
  const colon = Math.ceil(px * 0.32);
  let x = xRight;
  ctx.textAlign = 'center';
  for (const ch of Array.from(s).reverse()) {
    const w = ch === ':' ? colon : cell;
    ctx.fillText(ch, x - w / 2, y);
    x -= w;
  }
  ctx.textAlign = 'left';
  return x;
}

/**
 * 状態の帯。左に状態（icon: 'dot'＝白丸 / 'box'＝白い四角の枠 / null）、右に時計（clock。空なら出さない）
 */
function drawBand(ctx, m, color, label, icon, labelColor, clock) {
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, m.W, m.bandH);
  const cy = m.bandH / 2;
  const r = m.px(7);
  let x = m.px(12);
  if (icon === 'dot') {
    ctx.fillStyle = '#ffffff';
    ctx.beginPath(); ctx.arc(x + r, cy, r, 0, Math.PI * 2); ctx.fill();
    x += r * 2 + m.px(9);
  } else if (icon === 'box') {
    ctx.strokeStyle = '#cfd6df';
    ctx.lineWidth = m.px(3);
    ctx.strokeRect(x + m.px(2), cy - r + m.px(2), r * 2 - m.px(4), r * 2 - m.px(4));
    x += r * 2 + m.px(9);
  }
  ctx.textBaseline = 'middle';
  let limit = m.W - m.px(10);
  if (clock) {
    ctx.fillStyle = '#ffffff';
    limit = fixedDigits(ctx, clock, m.W - m.px(10), cy + m.px(1), m.px(24)) - m.px(10);
  }
  ctx.fillStyle = labelColor;
  ctx.font = font(m.px(25));
  ctx.fillText(ellipsize(ctx, label, limit - x), x, cy + m.px(1));
  ctx.textBaseline = 'alphabetic';
}

/** 下の帯: 文字を左から（幅に収まらなければ …） */
function drawFooter(ctx, m, text, color) {
  const y = m.H - m.footH;
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, y, m.W, m.footH);
  ctx.fillStyle = C.line;
  ctx.fillRect(0, y, m.W, 1);
  if (!text) return;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = color || C.text;
  ctx.font = font(m.px(19));
  ctx.fillText(ellipsize(ctx, text, m.W - m.px(20)), m.px(10), y + m.footH / 2 + m.px(1));
  ctx.textBaseline = 'alphabetic';
}

/** 画像の領域の中央に、文字を何行か置く。lines: [{ text, px, color }] */
function drawCentered(ctx, m, top, height, lines) {
  const gap = m.px(8);
  const total = lines.reduce((a, l) => a + Math.round(l.px * 1.25), 0) + gap * (lines.length - 1);
  let y = top + Math.max(0, (height - total) / 2);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const l of lines) {
    const h = Math.round(l.px * 1.25);
    ctx.fillStyle = l.color;
    ctx.font = font(l.px);
    ctx.fillText(l.text, m.W / 2, y + h / 2);
    y += h + gap;
  }
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
}

/**
 * ふだんの画面。
 * @param {{state:'live'|'stop'|'wait', title:string, clock:string,
 *          image:'ok'|'none'|'bad', visible:boolean}} view
 * @param {{w:number, h:number}} size 機器の画面の大きさ
 * @param {object|null} img 読み込み済みのオーバーレイ画像（view.image が 'ok' のとき）
 * @returns {Buffer} PNG
 */
function renderScreen(view, size, img) {
  const m = metrics(size.w, size.h);
  const { cv, ctx } = canvasFor(m.W, m.H);

  // 文言は、発表者から見た言い方（自分の画面が会場に映っている＝投影中）
  if (view.state === 'live') drawBand(ctx, m, C.live, '投影中', 'dot', '#ffffff', view.clock);
  else if (view.state === 'stop') drawBand(ctx, m, C.stop, '投影停止', 'box', '#dfe5ec', view.clock);
  else if (view.state === 'camera') drawBand(ctx, m, C.camera, 'カメラ中', 'dot', '#ffffff', view.clock);
  else drawBand(ctx, m, C.wait, '待機中', null, '#dfe5ec', view.clock);

  // 画像の領域。16:9 の画像を収めると左右に隙間が残る（地の色のまま。仕様書 0 章・3.1）
  const top = m.bandH;
  const height = m.H - m.bandH - m.footH;
  ctx.fillStyle = C.panel;
  ctx.fillRect(0, top, m.W, height);

  if (view.image === 'ok' && img && img.width > 0 && img.height > 0) {
    const k = Math.min(m.W / img.width, height / img.height);
    const w = Math.max(1, Math.round(img.width * k));
    const h = Math.max(1, Math.round(img.height * k));
    ctx.globalAlpha = view.visible ? 1 : 0.3;
    ctx.drawImage(img, Math.floor((m.W - w) / 2), top + Math.floor((height - h) / 2), w, h);
    ctx.globalAlpha = 1;
    if (!view.visible) {
      // 視聴画面には出ていない: 薄く映した上に、その旨を出す
      const label = 'PIP 非表示';
      ctx.font = font(m.px(22));
      const tw = ctx.measureText(label).width;
      const bw = tw + m.px(28);
      const bh = m.px(38);
      ctx.fillStyle = 'rgba(11,15,20,0.72)';
      ctx.beginPath();
      ctx.roundRect((m.W - bw) / 2, top + (height - bh) / 2, bw, bh, m.px(8));
      ctx.fill();
      drawCentered(ctx, m, top, height, [{ text: label, px: m.px(22), color: C.text }]);
    }
  } else if (view.image === 'bad') {
    drawCentered(ctx, m, top, height, [{ text: 'オーバーレイ画像を表示できません', px: m.px(18), color: C.dim }]);
  } else {
    // 画像なし: 題名を大きく
    ctx.font = font(m.px(30));
    const titleLines = view.title ? wrap(ctx, view.title, m.W - m.px(32), 3) : [];
    drawCentered(ctx, m, top, height, [
      ...titleLines.map((text) => ({ text, px: m.px(30), color: C.text })),
      { text: 'オーバーレイ画像なし', px: m.px(14), color: C.dim },
    ]);
  }

  drawFooter(ctx, m, view.title, view.state === 'wait' ? C.dim : C.text);
  return cv.toBuffer('image/png');
}

/**
 * LT サーバが送る、そのほかの画面（仕様 3.5）。
 * @param {'offline'|'detached'} kind offline=LT 停止中 / detached=未割り当て
 * @param {{w:number, h:number}} size
 * @param {{clock:string}} info
 * @returns {Buffer} PNG
 */
function renderNotice(kind, size, info) {
  const m = metrics(size.w, size.h);
  const { cv, ctx } = canvasFor(m.W, m.H);
  const offline = kind === 'offline';
  // 時計は、ふだんの画面と同じく帯の右。止まった画面では出さない（進まない時計を出さない）
  drawBand(ctx, m, C.wait, offline ? 'LT 停止中' : '未割り当て', null, '#dfe5ec', offline ? '' : info.clock);
  const top = m.bandH;
  const height = m.H - m.bandH - m.footH;
  ctx.fillStyle = C.panel;
  ctx.fillRect(0, top, m.W, height);
  ctx.font = font(m.px(20));
  const text = offline ? 'LT サーバが停止しています' : 'LT の大会に括り付けられていません';
  const lines = wrap(ctx, text, m.W - m.px(32), 3).map((t) => ({ text: t, px: m.px(20), color: C.text }));
  if (offline) lines.push({ text: '再開すると、自動で表示が戻ります', px: m.px(14), color: C.dim });
  drawCentered(ctx, m, top, height, lines);
  drawFooter(ctx, m, offline ? `${info.clock} に停止` : '', C.dim);
  return cv.toBuffer('image/png');
}

module.exports = { init, loadImage, renderScreen, renderNotice };
