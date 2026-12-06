'use strict';
// Stream Deck + XL の実機 I/O（WebHID）。deck-controller から注入される surface の実装。
// 公式ライブラリ（自サーバ配信の /sd.js）で開き、キー（112×112）と細長液晶（1200×100）に描画し、
// キー/ダイヤル/液晶タッチの入力を onInput コールバックへ流す。開発機では検証できない（実機確認）。
// 対応機種は Stream Deck + XL だけ（盤面・ダイヤル・細長液晶をこの機種に合わせて作っている）。
// ライブラリ（/sd.js）は接続するときに読み込む。

export const SUPPORTED = Object.freeze({ vendorId: 0x0fd9, productId: 0x00c6, model: 'plus-xl', name: 'Stream Deck + XL', buttons: 36, encoders: 6 });

// 機器の応答を待ちすぎない（抜けた機器への書き込みは、終わらないことがある）
function settle(fn, ms) {
  let p;
  try { p = Promise.resolve(fn()); } catch (e) { p = Promise.resolve(); }
  return Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))]);
}
function failure(code, message) { const e = new Error(message); e.code = code; return e; }

const KEY = 112;        // キーの一辺（px）。PLUS_XL の pixelSize
const STRIP_W = 1200, STRIP_H = 100;

// ---- 描画の道具 ----
function fitFont(ctx, text, maxW, startPx, minPx) {
  let px = startPx;
  for (; px >= minPx; px--) { ctx.font = `bold ${px}px system-ui, sans-serif`; if (ctx.measureText(text).width <= maxW) break; }
  return px;
}
function wrap(ctx, text, maxW, px) {
  ctx.font = `bold ${px}px system-ui, sans-serif`;
  const units = text.match(/[A-Za-z0-9][A-Za-z0-9.\-_/]*|\s+|[\s\S]/gu) || [];
  const lines = []; let cur = '';
  for (const u of units) {
    if (!cur && /^\s+$/u.test(u)) continue;
    if (ctx.measureText(cur + u).width <= maxW) cur += u;
    else { if (cur) lines.push(cur.trimEnd()); cur = /^\s+$/u.test(u) ? '' : u; }
  }
  if (cur) lines.push(cur.trimEnd());
  return lines;
}

// 幅に収まらない文字列は末尾を「…」にする（現在の ctx.font で測る）
function ellipsize(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(t + '…').width > maxW) t = t.slice(0, -1);
  return t + '…';
}

function keyCanvas() {
  const cv = document.createElement('canvas'); cv.width = KEY; cv.height = KEY; return cv;
}

// spec: { label, sub, bg, fg, border, dot } を 112×112 のキーに描く
function drawKey(ctx, spec) {
  ctx.clearRect(0, 0, KEY, KEY);
  ctx.fillStyle = spec.bg || '#0c1016';
  ctx.fillRect(0, 0, KEY, KEY);
  if (spec.border) { ctx.strokeStyle = spec.border; ctx.lineWidth = 6; ctx.strokeRect(3, 3, KEY - 6, KEY - 6); }
  const label = String(spec.label || '');
  const sub = spec.sub ? String(spec.sub) : '';
  const fg = spec.fg || '#eef3f8';
  const memo = spec.memo ? String(spec.memo) : '';
  if (memo) {
    ctx.fillStyle = '#ffd98a';
    ctx.font = '13px system-ui, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.fillText(ellipsize(ctx, memo, KEY - 12 - (spec.dot ? 22 : 0)), 6, 6);
  }
  const top = spec.top ? String(spec.top) : '';
  if (top) {
    ctx.fillStyle = spec.topColor || '#b9c6d4';
    ctx.font = '16px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    ctx.fillText(top.length > 9 ? top.slice(0, 8) + '…' : top, KEY / 2, 6);
  }
  if (label) {
    const px = fitFont(ctx, label, KEY - 14, 26, 13);
    const lines = wrap(ctx, label, KEY - 12, px).slice(0, sub ? 2 : 3);
    ctx.fillStyle = fg; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const lh = Math.round(px * 1.15);
    const blockH = lines.length * lh;
    const cy = (sub ? (KEY - 20) / 2 : KEY / 2) + (top || memo ? 8 : 0);
    let y = cy - blockH / 2 + lh / 2;
    ctx.font = `bold ${px}px system-ui, sans-serif`;
    for (const l of lines) { ctx.fillText(l, KEY / 2, y); y += lh; }
  }
  if (sub) {
    ctx.fillStyle = spec.subColor || '#cdd9e5';
    ctx.font = '17px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(sub.length > 10 ? sub.slice(0, 9) + '…' : sub, KEY / 2, KEY - 9);
  }
  if (spec.dot) { ctx.fillStyle = spec.dot; ctx.beginPath(); ctx.arc(KEY - 14, 14, 7, 0, Math.PI * 2); ctx.fill(); }
}

function drawStrip(ctx, spec) {
  ctx.clearRect(0, 0, STRIP_W, STRIP_H);
  // カメラ割込み中（spec.cut）は赤紫（「カメラ割込み」のキーと同じ色合い）。投影中は赤
  ctx.fillStyle = spec.cut ? '#2a0f22' : (spec.live ? '#2a0f13' : '#0c1016');
  ctx.fillRect(0, 0, STRIP_W, STRIP_H);
  // --- 上段: 状態 / 演目名 / 時計 ---
  const topY = 24;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = spec.cut ? '#ff8ad0' : (spec.live ? '#ff6b7e' : '#9fb0c0');
  ctx.font = 'bold 30px system-ui, sans-serif'; ctx.textAlign = 'left';
  ctx.fillText(spec.state || '', 20, topY);
  // 時計（右）を先に測り、残りの幅に 演目名（＋運用メモ）を収める
  ctx.font = 'bold 28px ui-monospace, monospace';
  const clockW = ctx.measureText(spec.clock || '').width;
  const midLeft = 250, midRight = STRIP_W - 20 - clockW - 24;
  const memo = spec.memo ? String(spec.memo) : '';
  ctx.fillStyle = '#eef3f8'; ctx.font = '24px system-ui, sans-serif';
  const title = ellipsize(ctx, spec.title || '', (midRight - midLeft) * (memo ? 0.55 : 1));
  ctx.fillText(title, midLeft, topY);
  if (memo) {
    const x = midLeft + ctx.measureText(title).width + 22;
    ctx.fillStyle = '#ffd98a'; ctx.font = '20px system-ui, sans-serif';
    if (midRight - x > 60) ctx.fillText(ellipsize(ctx, memo, midRight - x), x, topY);
  }
  ctx.fillStyle = '#eef3f8'; ctx.textAlign = 'right'; ctx.font = 'bold 28px ui-monospace, monospace';
  ctx.fillText(spec.clock || '', STRIP_W - 20, topY);
  // --- 下段: ダイヤルの役割。上を横一直線で閉じ、縦の仕切り（隣と共有）で区切る。下線は無し ---
  const dials = spec.dials || [];
  const n = 6, segW = STRIP_W / n, segTop = 48;
  // 区画の背景（spec.dialBg。動かす PIP の選択を色で示す: 外部 PIP＝緑・演者 PIP＝琥珀色）。線と文字より先に塗る
  const dialBg = spec.dialBg || [];
  for (let i = 0; i < n; i++) {
    if (!dialBg[i]) continue;
    ctx.fillStyle = dialBg[i];
    ctx.fillRect(i * segW, segTop, segW, STRIP_H - segTop);
  }
  ctx.strokeStyle = '#39424e'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, segTop); ctx.lineTo(STRIP_W, segTop); ctx.stroke();                 // 上の横線（一直線で閉じる）
  for (let i = 1; i < n; i++) { ctx.beginPath(); ctx.moveTo(i * segW, segTop); ctx.lineTo(i * segW, STRIP_H); ctx.stroke(); }  // 縦の仕切り
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const cy = (segTop + STRIP_H) / 2 + 2;
  for (let i = 0; i < n; i++) {
    const flashing = spec.flash && spec.flash.index === i;
    ctx.font = flashing ? 'bold 26px system-ui, sans-serif' : '22px system-ui, sans-serif';
    // 背景を塗った区画は、文字を白にして読みやすくする
    ctx.fillStyle = dialBg[i] ? (flashing ? '#ffffff' : '#eef3f8') : (flashing ? '#46d39a' : '#aebccb');
    const t = flashing ? String(spec.flash.text) : String(dials[i] || '');
    ctx.fillText(t.length > 10 ? t.slice(0, 9) + '…' : t, i * segW + segW / 2, cy);
  }
}

export async function createWebhidSurface() {
  let deck = null;
  let hidDevice = null;    // 接続した HID 機器（抜けたかどうかの判定に使う）
  let inputCb = null;
  let goneCb = null;
  let onHidDisconnect = null;
  const kc = keyCanvas();
  const kctx = kc.getContext('2d');
  const sc = document.createElement('canvas'); sc.width = STRIP_W; sc.height = STRIP_H;
  const sctx = sc.getContext('2d');

  function wire(d) {
    d.on('down', (c) => { if (!inputCb) return; if (c.type === 'button') inputCb({ type: 'keyDown', index: c.index }); else if (c.type === 'encoder') inputCb({ type: 'encoderDown', index: c.index }); });
    d.on('up', (c) => { if (inputCb && c.type === 'button') inputCb({ type: 'keyUp', index: c.index }); });
    d.on('rotate', (c, value) => { if (inputCb) inputCb({ type: 'rotate', index: c.index, value }); });
    d.on('error', (e) => console.error('[deck]', e));
  }

  function detach() {
    if (onHidDisconnect && navigator.hid) navigator.hid.removeEventListener('disconnect', onHidDisconnect);
    onHidDisconnect = null;
  }

  const surface = {
    async connect() {
      if (!navigator.hid) throw failure('UNSUPPORTED_BROWSER', 'このブラウザは WebHID に対応していません');
      // ブラウザの機器選択画面には、対応機種（Stream Deck + XL）だけを出す
      let devices;
      try {
        devices = await navigator.hid.requestDevice({ filters: [{ vendorId: SUPPORTED.vendorId, productId: SUPPORTED.productId }] });
      } catch (e) {
        if (e && e.name === 'NotFoundError') throw failure('NOT_SELECTED', 'デッキが選ばれませんでした');
        throw e;
      }
      const dev = devices && devices[0];
      if (!dev) throw failure('NOT_SELECTED', 'デッキが選ばれませんでした');
      if (dev.vendorId !== SUPPORTED.vendorId || dev.productId !== SUPPORTED.productId) {
        throw failure('UNSUPPORTED_MODEL', `この機種には対応していません（${SUPPORTED.name} だけ）`);
      }
      const { openDevice } = await import('/sd.js');
      const d = await openDevice(dev);
      const controls = d.CONTROLS || [];
      const count = (type) => controls.filter((c) => c.type === type).length;
      if (d.MODEL !== SUPPORTED.model || count('button') !== SUPPORTED.buttons || count('encoder') !== SUPPORTED.encoders || count('lcd-segment') < 1) {
        await settle(() => d.close(), 1500);
        throw failure('UNSUPPORTED_MODEL', `この機種には対応していません（${SUPPORTED.name} だけ）`);
      }
      deck = d;
      hidDevice = dev;
      wire(deck);
      // 抜けたら知らせる（この機器のときだけ）。抜けた機器にはもう書き込まない。
      onHidDisconnect = (e) => {
        const gone = e && e.device;
        if (!deck || !gone) return;
        if (gone !== hidDevice && !(gone.vendorId === SUPPORTED.vendorId && gone.productId === SUPPORTED.productId)) return;
        deck = null;
        detach();
        if (goneCb) goneCb();
      };
      navigator.hid.addEventListener('disconnect', onHidDisconnect);
      await settle(() => deck && deck.clearPanel(), 2000);
      await settle(() => deck && deck.setBrightness(80), 2000);
      return { name: d.PRODUCT_NAME || SUPPORTED.name, buttons: count('button'), encoders: count('encoder') };
    },
    /** USB が抜けたときに呼ぶ関数を登録する */
    onGone(fn) { goneCb = fn; },
    paintKey(index, spec) {
      if (!deck) return;
      drawKey(kctx, spec || {});
      // 失敗（通信断など）は握りつぶす（呼び出し側のループを止めない）
      deck.fillKeyCanvas(index, kc).catch(() => {});
    },
    fillStrip(spec) {
      if (!deck) return;
      try {
        drawStrip(sctx, spec || {});
        const data = sctx.getImageData(0, 0, STRIP_W, STRIP_H);
        deck.fillLcd(0, data.data, { format: 'rgba' }).catch(() => {});
      } catch (e) { /* 液晶が無い/未対応でも全体を止めない */ }
    },
    setBrightness(p) { if (deck) deck.setBrightness(p).catch(() => {}); },
    onInput(cb) { inputCb = cb; },
    /** 切断する。gone=true（抜けた）なら機器には書き込まない。機器の応答は 1.5 秒までしか待たない。 */
    async close({ gone = false } = {}) {
      detach();
      const d = deck;
      deck = null;
      if (!d) return;
      if (!gone) {
        // 切断したらキーと細長液晶を消す（もう操作されていないことが分かるように）
        await settle(() => d.clearPanel(), 1500);
        await settle(() => d.clearLcdSegment(0), 1500);
      }
      await settle(() => d.close(), 1500);
    },
    connected() { return !!deck; },
  };
  return surface;
}
