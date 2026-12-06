'use strict';

// 発表者モニター（IoT 液晶）の描画プロセス。LT サーバ本体（services/presenterLcd.js）が fork する。
//
// 本体から「映す内容」とオーバーレイ画像を受け取り、機器の画面と同じ大きさの PNG を合成して、
// IoT サーバの受け口へ送る。DB には触れない。仕様は doc/02_design/presenter_lcd_spec.md。
//
//   本体 → 描画: { t:'init', cfg } / { t:'targets', list:[{ id, iot, model }] } / { t:'image', eventId, version, buf }
//   描画 → 本体: { t:'ready' } / { t:'status', id, iot, s } / { t:'fatal', reason }
//
// 画像の伸長と描画に、既製のバイナリを含むライブラリ（@napi-rs/canvas）を使う。その不具合や
// 壊れた画像で本体（コメント・映像）が止まらないように、別のプロセスにしてある。

const render = require('./render');
const iotApi = require('./iot');
const { webpSize } = require('./webpInfo');

const EX_CONFIG = 78;          // ライブラリ・フォントを読み込めない（本体は起動し直さない）
const RESEND_MS = 60 * 1000;   // 同じ画面が続いたときに、もう一度送るまでの時間（IoT サーバの動かし直しへの備え）
const STATUS_MS = 10 * 1000;   // 送るものが無い間、状態（機器がつながっているか・画面の大きさ）を取り直す間隔
const FINAL_TIMEOUT_MS = 1500; // 終了時・切り離し時の最後の 1 枚を待つ時間

let cfg = null;
let iot = null;        // ふだんの要求用
let iotQuick = null;   // 最後の 1 枚用（待つ時間が短い）
let stopping = false;

// IoT のデバイス番号 -> 液晶ごとの状態
//   id       devices.id（本体への状態の報告に使う）
//   model    本体が決めた「映す内容」
//   size     機器の画面の大きさ { w, h }。分かるまで null
//   sentKey  最後に送れた画面の鍵 / sentAt その時刻 / okAt 最後に要求が成功した時刻
//   busy     要求を出している最中か / dirty その間に内容が変わったか / abort 中断用
//   retryAt  失敗の後、次に試してよい時刻 / netFails 続けて失敗した回数（5xx・応答なし）
//   sizeMismatches 画面の大きさの食い違い（422）が続いた回数
//   status   本体へ知らせた状態 / reported その JSON
const devs = new Map();

// eventId -> { version, img, bad }（img=読み込み済みの画像。bad=大きすぎる・読めない）
const images = new Map();
// eventId -> その大会について最後に受けた指示の通し番号（読み込みは非同期なので、古い結果を捨てるのに使う）
const imageOrders = new Map();
let imageOrder = 0;

function tell(msg, done) {
  if (!process.connected) { if (done) done(); return; }
  try { process.send(msg, done); } catch (e) { if (done) done(); }
}
const log = (...a) => console.log('[lcd]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad2 = (n) => String(n).padStart(2, '0');

function clockText(sec, withSeconds) {
  const d = new Date(sec * 1000);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return withSeconds ? `${hm}:${pad2(d.getSeconds())}` : hm;
}

/** 本体の「映す内容」と今の時刻から、画面に出るものを決める（これが変わったときだけ描いて送る）。 */
function viewOf(model, now) {
  // 時計は「秒の変わり目」で進める（刻みの揺れで、数字が飛んだり止まったりしない）。
  // 秒まで出すのは、ステージに演目が出ている間（投影中・投影停止）。この間は毎秒 1 枚送る。
  // 待機中は「時:分」にして、変化が無ければ 1 分に 1 枚しか送らない
  const sec = Math.floor(now / 1000);
  const withSeconds = model.state === 'live' || model.state === 'stop' || model.state === 'camera';
  let image = 'none';
  let version = 0;
  if (model.overlay) {
    const im = images.get(model.overlay.eventId);
    if (im) { image = im.bad ? 'bad' : 'ok'; version = im.version; }
  }
  return {
    state: model.state,
    title: model.title || '',
    clock: clockText(sec, withSeconds),
    image,
    version,
    visible: !!model.overlayVisible,
  };
}

function imageOf(model) {
  const im = model.overlay && images.get(model.overlay.eventId);
  return im && !im.bad ? im.img : null;
}

// ---- 本体への状態の報告（管理画面用）----
function report(dev, status) {
  dev.status = status;
  const json = JSON.stringify(status);
  if (json === dev.reported) return;
  dev.reported = json;
  if (status.state === 'ok') log(`#${dev.iot}: 送信できています（${status.width}×${status.height}、機器は${status.online ? '接続中' : 'オフライン'}）`);
  else if (status.state === 'error') log(`#${dev.iot}: 送信できません（${status.code}${status.httpStatus ? `、HTTP ${status.httpStatus}` : ''}）`);
  tell({ t: 'status', id: dev.id, iot: dev.iot, s: status });
}

// ---- 失敗の扱い（仕様 5 章の表）----
function onFailure(dev, r) {
  const k = cfg.backoffScale;
  let wait;
  if (r.status === 401 || r.code === 'disabled') wait = 60000;                 // トークンの不一致・IoT サーバ側の未設定
  else if (r.status === 404 || r.status === 409) wait = 30000;                 // 番号の誤り・画面を持つ機器が無い
  else if (r.status >= 400 && r.status < 500) wait = 60000;                    // 送り方の誤り
  else {                                                                       // 5xx・応答なし・時間切れ
    dev.netFails += 1;
    wait = Math.min(2000 * 2 ** (dev.netFails - 1), 30000);
  }
  dev.retryAt = Date.now() + wait * k;
  dev.sentKey = '';              // 直ったら、同じ内容でも送り直す（IoT サーバが画面を忘れているかもしれない）
  report(dev, { state: 'error', code: r.code, httpStatus: r.status || undefined });
}

function onSuccess(dev, info) {
  dev.netFails = 0;
  dev.retryAt = 0;
  dev.okAt = Date.now();
  if (!dev.size || dev.size.w !== info.width || dev.size.h !== info.height) {
    dev.size = { w: info.width, h: info.height };
    dev.sentKey = '';            // 大きさが変わった: 描き直す
  }
  report(dev, { state: 'ok', online: info.online, width: info.width, height: info.height });
}

// ---- 送信 ----
async function fetchSize(dev) {
  dev.busy = true;
  dev.abort = new AbortController();
  const r = await iot.status(dev.iot, dev.abort.signal);
  dev.busy = false;
  if (stopping) return;
  if (dev.gone) { finishGone(dev); return; }
  if (r.ok) { onSuccess(dev, r.info); evaluate(dev); } else onFailure(dev, r);
}

async function transmit(dev, key, view) {
  dev.busy = true;
  dev.dirty = false;
  dev.abort = new AbortController();
  let r;
  try {
    const png = render.renderScreen(view, dev.size, imageOf(dev.model));
    r = await iot.put(dev.iot, png, dev.abort.signal);
  } catch (e) {
    console.error('[lcd] 画面を合成できません:', e && e.message);
    r = { ok: false, status: 0, code: 'render' };
  }
  dev.busy = false;
  if (stopping) return;
  if (dev.gone) { finishGone(dev); return; }
  if (r.ok) {
    dev.sentKey = key;
    dev.sentAt = Date.now();
    dev.sizeMismatches = 0;
    onSuccess(dev, r.info);
  } else if (r.status === 422 && r.code === 'size_mismatch') {
    dev.size = null;             // 画面の大きさが変わった: 取り直して描き直す
    dev.sentKey = '';
    dev.sizeMismatches += 1;
    // 取り直しても食い違いが続くとき（IoT サーバの応答が一貫しない）は、すぐには繰り返さない
    if (dev.sizeMismatches >= 3) { dev.sizeMismatches = 0; onFailure(dev, r); }
  } else {
    onFailure(dev, r);
  }
  // 送っている間に内容が変わっていれば、最新の内容で、すぐ次を送る
  if (dev.dirty || !dev.size || !dev.sentKey) evaluate(dev);
}

/** この液晶に、いま送るべきものがあれば送る。 */
function evaluate(dev) {
  if (stopping || dev.gone) return;
  if (dev.busy) { dev.dirty = true; return; }
  const now = Date.now();
  if (now < dev.retryAt) return;
  if (!dev.size) { fetchSize(dev); return; }
  const view = viewOf(dev.model, now);
  const key = `${dev.size.w}x${dev.size.h}|${JSON.stringify(view)}`;
  if (key === dev.sentKey && now - dev.sentAt < RESEND_MS) {
    // 送るものが無い間（配信していない間）は、ときどき状態だけを取り直す。
    // 機器がつながったか・トークンが有効か・画面の大きさが変わっていないかを、管理画面へ早く出すため
    if (now - dev.okAt >= STATUS_MS) fetchSize(dev);
    return;
  }
  transmit(dev, key, view);
}

function evaluateAll() {
  for (const dev of devs.values()) evaluate(dev);
}

// ---- 一覧から消えた液晶（括り付けの解除・削除・番号の変更）: 「未割り当て」を 1 回送って、忘れる ----
function finishGone(dev) {
  if (devs.get(dev.iot) === dev) devs.delete(dev.iot);
  if (devs.has(dev.iot)) return;            // 同じ番号が、もう一度対象になっている: 送らない
  if (!dev.size || stopping) return;
  const png = render.renderNotice('detached', dev.size, { clock: clockText(Math.floor(Date.now() / 1000), false) });
  iotQuick.put(dev.iot, png).then((r) => log(`#${dev.iot}: 対象から外れました（「未割り当て」の送信: ${r.ok ? '成功' : r.code}）`));
}

function setTargets(list) {
  const next = new Map();
  for (const t of Array.isArray(list) ? list : []) {
    if (!Number.isInteger(t.iot) || t.iot <= 0 || !t.model || next.has(t.iot)) continue;
    next.set(t.iot, t);
  }
  for (const [n, dev] of devs) {
    if (next.has(n)) continue;
    dev.gone = true;
    if (dev.busy) { if (dev.abort) dev.abort.abort(); } else finishGone(dev);   // 要求中なら、終わってから送る
  }
  for (const [n, t] of next) {
    const dev = devs.get(n);
    if (dev && !dev.gone) { dev.id = t.id; dev.model = t.model; continue; }
    devs.set(n, {
      iot: n, id: t.id, model: t.model, size: null, sentKey: '', sentAt: 0, okAt: 0,
      busy: false, dirty: false, abort: null, retryAt: 0, netFails: 0, sizeMismatches: 0, gone: false, status: null, reported: '',
    });
  }
  evaluateAll();
}

async function setImage(eventId, version, buf) {
  const order = ++imageOrder;
  imageOrders.set(eventId, order);
  if (!buf) { images.delete(eventId); imageOrders.delete(eventId); evaluateAll(); return; }
  const size = webpSize(buf);
  if (!size || size.width < 1 || size.height < 1 || size.width * size.height > cfg.maxImagePixels) {
    images.set(eventId, { version, img: null, bad: true });
    evaluateAll();
    return;
  }
  let entry;
  try {
    const img = await render.loadImage(Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength));
    entry = img.width * img.height > cfg.maxImagePixels ? { version, img: null, bad: true } : { version, img, bad: false };
  } catch (e) {
    entry = { version, img: null, bad: true };
  }
  // 読み込みの間に、次の指示（新しい画像・クリア）が届いていたら、この結果は捨てる
  if (imageOrders.get(eventId) !== order) return;
  images.set(eventId, entry);
  evaluateAll();
}

// ---- 終了: 「LT 停止中」を 1 回送って終わる（本体の終了・異常終了・SIGTERM / SIGINT）----
async function shutdown() {
  if (stopping) return;
  stopping = true;
  if (!cfg) process.exit(0);
  const clock = clockText(Math.floor(Date.now() / 1000), false);
  const jobs = [];
  for (const dev of devs.values()) {
    if (dev.abort) dev.abort.abort();       // 途中の送信が、後から届いて上書きしないように止める
    if (!dev.size || dev.gone) continue;
    try { jobs.push(iotQuick.put(dev.iot, render.renderNotice('offline', dev.size, { clock }))); } catch (e) { /* 描けなければ送らない */ }
  }
  await Promise.race([Promise.allSettled(jobs), sleep(FINAL_TIMEOUT_MS + 300)]);
  process.exit(0);
}

// ---- 時刻の刻み: 秒の変わり目の少し後に、全部の液晶を見直す ----
function scheduleTick() {
  setTimeout(() => { evaluateAll(); scheduleTick(); }, 1000 - (Date.now() % 1000) + 15);
}

function init(c) {
  cfg = c;
  try {
    render.init({ fontPath: cfg.fontPath });
  } catch (e) {
    const reason = e && e.lcdReason === 'canvas' ? 'canvas' : 'font';
    console.error(`[lcd] 描画の準備ができません（${reason === 'canvas' ? '画像ライブラリ @napi-rs/canvas を読み込めません' : 'フォントを読み込めません'}）: ${e && e.message}`);
    stopping = true;
    tell({ t: 'fatal', reason }, () => process.exit(EX_CONFIG));
    setTimeout(() => process.exit(EX_CONFIG), 500);
    return;
  }
  iot = iotApi.create({ url: cfg.url, token: cfg.token, timeoutMs: cfg.timeoutMs });
  iotQuick = iotApi.create({ url: cfg.url, token: cfg.token, timeoutMs: FINAL_TIMEOUT_MS });
  scheduleTick();
  tell({ t: 'ready' });
}

process.on('message', (m) => {
  if (!m || typeof m !== 'object' || stopping) return;
  if (m.t === 'init' && !cfg) init(m.cfg);
  else if (!cfg) return;
  else if (m.t === 'targets') setTargets(m.list);
  else if (m.t === 'image') setImage(String(m.eventId), Number(m.version) || 0, m.buf || null);
});
process.on('disconnect', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('uncaughtException', (e) => { console.error('[lcd] 予期しないエラー:', e); process.exit(1); });
process.on('unhandledRejection', (e) => { console.error('[lcd] 予期しないエラー:', e); process.exit(1); });

// 本体から起動されたのでなければ（通信路が無ければ）、何もせずに終わる
if (!process.send) {
  console.error('[lcd] このファイルは、LT サーバ本体から起動されます');
  process.exit(2);
}
