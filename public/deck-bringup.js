'use strict';
// Stream Deck + XL（productId 0x00c6）の起動確認。公式 Elgato ライブラリ（自サーバ配信の /sd.js）を使う。
// デッキを開く → 36キーに番号を描く → 明るさ設定 → キー/ダイヤル/液晶タッチの入力をログ。
// サーバには一切アクセスしない（WebHID のみ）。CSP(script-src 'self')に合わせ外部モジュールは /sd.js のみ。

import { requestStreamDecks, getStreamDecks } from '/sd.js';

const $ = (id) => document.getElementById(id);
const statusEl = $('status');

function log(msg, cls) {
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = msg;
  $('log').prepend(line);
}
function setStatus(msg, cls) { statusEl.textContent = msg; statusEl.className = cls || ''; }

if (!('hid' in navigator)) {
  setStatus('この環境では WebHID が使えません。Chrome か Edge（HTTPS または localhost）で開いてください。', 'bad');
}

let deck = null;
let buttons = [];

// 1 キー（112×112）に番号を描いた canvas を作る
function keyCanvas(control) {
  const s = control.pixelSize?.width || 112;
  const cv = document.createElement('canvas');
  cv.width = s; cv.height = s;
  const ctx = cv.getContext('2d');
  const hue = Math.round((control.index / Math.max(1, buttons.length)) * 300);
  ctx.fillStyle = `hsl(${hue} 45% 28%)`;
  ctx.fillRect(0, 0, s, s);
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = `bold ${Math.round(s * 0.42)}px system-ui, sans-serif`;
  ctx.fillText(String(control.index), s / 2, s / 2 - 6);
  ctx.font = `${Math.round(s * 0.16)}px system-ui, sans-serif`;
  ctx.fillStyle = '#cfe0ef';
  ctx.fillText(`r${control.row} c${control.column}`, s / 2, s - 16);
  return cv;
}

async function paintKey(control) {
  try { await deck.fillKeyCanvas(control.index, keyCanvas(control)); }
  catch (e) { log(`キー#${control.index} 描画エラー: ${e.message}`, 'bad'); }
}
async function paintAll() {
  for (const b of buttons) await paintKey(b);
}
async function flashKey(index) {
  const b = buttons.find((c) => c.index === index);
  if (!b || !deck) return;
  try { await deck.fillKeyColor(index, 255, 255, 255); } catch (e) { /* 無視 */ }
  setTimeout(() => { if (deck) paintKey(b); }, 140);
}

async function setup(d) {
  deck = d;
  const controls = d.CONTROLS || [];
  buttons = controls.filter((c) => c.type === 'button').sort((a, b) => a.index - b.index);
  const encoders = controls.filter((c) => c.type === 'encoder');
  const lcds = controls.filter((c) => c.type === 'lcd-segment');

  // 機種・個体情報（取れないものは飛ばす）
  const info = [];
  info.push(`製品: ${d.PRODUCT_NAME || d.MODEL || '(名称取得不可)'}`);
  info.push(`controls: ${controls.length}（ボタン ${buttons.length} / ダイヤル ${encoders.length} / 液晶 ${lcds.length}）`);
  try { info.push(`シリアル: ${await d.getSerialNumber()}`); } catch (e) { /* 任意 */ }
  try { info.push(`ファーム: ${await d.getFirmwareVersion()}`); } catch (e) { /* 任意 */ }
  if (lcds[0]) info.push(`液晶: ${lcds[0].pixelSize?.width}×${lcds[0].pixelSize?.height}`);
  $('info').textContent = info.join('\n');
  log('接続成功。36キーに番号を描画します', 'ok');

  try { await d.clearPanel(); } catch (e) { /* 一部機種で未対応でも続行 */ }
  await d.setBrightness(Number($('bright').value) || 80);
  await paintAll();

  d.on('down', (c) => {
    const where = c.type === 'button' ? ` (r${c.row} c${c.column})` : '';
    log(`▼ ${c.type} #${c.index}${where}`);
    if (c.type === 'button') flashKey(c.index);
  });
  d.on('up', (c) => log(`▲ ${c.type} #${c.index}`, 'dim'));
  d.on('rotate', (c, value) => log(`⟳ ダイヤル #${c.index}  ${value > 0 ? '+' : ''}${value}`));
  d.on('lcdShortPress', (c, pos) => log(`▣ 液晶 タップ x=${pos?.x ?? '?'} y=${pos?.y ?? '?'}`));
  d.on('lcdLongPress', (c, pos) => log(`▣ 液晶 長押し x=${pos?.x ?? '?'}`));
  d.on('lcdSwipe', (c, from, to) => log(`▣ 液晶 スワイプ x=${from?.x ?? '?'} → ${to?.x ?? '?'}`));
  d.on('error', (e) => log('デバイスエラー: ' + (e?.message || e), 'bad'));

  setStatus(`接続中: ${d.PRODUCT_NAME || 'Stream Deck'}（ボタン${buttons.length}/ダイヤル${encoders.length}）`, 'ok');
}

async function connect(viaRequest) {
  if (!('hid' in navigator)) return;
  try {
    const decks = viaRequest ? await requestStreamDecks() : await getStreamDecks();
    if (!decks || !decks.length) {
      log(viaRequest ? 'デッキが選ばれませんでした' : '許可済みのデッキがありません（まず「接続」を押してください）', 'dim');
      return;
    }
    if (decks.length > 1) log(`${decks.length} 台見つかりました。1台目を使います`, 'dim');
    await setup(decks[0]);
  } catch (e) {
    setStatus('接続エラー: ' + (e?.message || e), 'bad');
    log('接続エラー: ' + (e?.message || e) + '（公式 Stream Deck アプリが起動していると奪われます。終了してください）', 'bad');
  }
}

$('connect').addEventListener('click', () => connect(true));
$('reconnect').addEventListener('click', () => connect(false));
$('repaint').addEventListener('click', () => { if (deck) paintAll(); });
$('clear').addEventListener('click', async () => { if (deck) { try { await deck.clearPanel(); } catch (e) { log(e.message, 'bad'); } } });
$('forget').addEventListener('click', async () => {
  if (!deck) return;
  try { await deck.close(); } catch (e) { /* 無視 */ }
  deck = null; buttons = [];
  setStatus('切断しました', 'dim'); log('切断しました', 'dim');
});
$('clearlog').addEventListener('click', () => $('log').replaceChildren());
$('bright').addEventListener('input', (e) => {
  $('brightval').textContent = e.target.value + '%';
  if (deck) deck.setBrightness(Number(e.target.value)).catch(() => {});
});

if ('hid' in navigator) {
  setStatus('WebHID 利用可。「接続」を押してデッキを選んでください。', 'ok');
  // 既に許可済みなら自動で開く
  getStreamDecks().then((ds) => { if (ds && ds.length) { log('許可済みデッキを検出。自動接続します', 'dim'); setup(ds[0]); } }).catch(() => {});
}
