'use strict';

// 発表者モニター（IoT 液晶）の本体側。仕様: doc/v2/08_devices.md §10、v1 の doc/02_design/presenter_lcd_spec.md
//   割り当てた液晶ごとに「映す内容」を決め（トラック追従＝オンエアの演目、演目固定＝その演目）、描画プロセス
//   （src/lcd/worker.js。v1 のまま）へ渡す。画面の合成と IoT サーバへの送信は描画プロセスが行う（画像の伸長・描画の
//   ライブラリの不具合で本体が止まらないように。本体はそのライブラリを読み込まない）。描画プロセスは見張り、落ちたら起動し直す。
//   映す内容: 待機（オンエア無し）・投影中（演目の実効ソースが配信中。画面共有なら発表者、NanoKVM ならその機器）・投影停止、
//   演目の題名、PIP の画像（トラックの送出元のデバイスの画像。演目の PIP の表示が ON のときだけ）。
//   カメラ割込み中（14 §8.6）は、帯を「カメラ中」にする（発表者に、自分の画面が会場に出ていないことが分かるように。
//   トラック追従の液晶と、演目固定でその演目がオンエアの液晶。演者 PIP は液晶には出さない）。
//   描画プロセスへの画像の鍵（v1 は大会の ID）は、v2 ではオーバーレイ送出のデバイスの ID を使う（描画プロセスは中身を問わない）。
//   作り直すのは、bus の stage.changed・event.changed・device.changed、配信中の変化、PIP の画像の変化と、1 秒ごと（取りこぼしの備え）。
//   IOT_SCREEN_TOKEN・IOT_SCREEN_URL が無ければ何もしない（タイマーも子プロセスも持たない）。

const path = require('node:path');
const { fork: nodeFork } = require('node:child_process');

const WORKER = path.join(__dirname, '..', 'lcd', 'worker.js');
const EX_CONFIG = 78; // 描画プロセス: ライブラリ・フォントを読み込めない
const RESTART_STEPS = [1000, 2000, 5000, 10000, 30000];
const STABLE_MS = 60 * 1000;
const MAX_FAILED_STARTS = 5;

// 割り当てた液晶と、映す演目（トラック追従はオンエア、演目固定はその演目）・入力ソース・PIP の送出元
// PIP の送出元は、有効なオーバーレイ送出のときだけ（無効にしたデバイスの前の画像を映さない。2026-12-01 の点検の指摘）
const TARGETS_SQL = `
  SELECT d.id, d.iot_number, e.title AS event_title, od.id AS overlay_device_id,
         p.id AS program_id, p.title AS program_title, p.overlay_visible, p.source_kind,
         (tr.camera_cut_enabled AND tr.camera_cut
          AND (a.mode <> 'fixed_program' OR a.program_id = tr.on_air_program_id)) AS camera_cut,
         sd.code AS source_code, sd.kind AS source_device_kind, sd.status AS source_device_status
    FROM devices d
    JOIN tenants t ON t.id = d.tenant_id AND t.status = 'active'
    JOIN device_output_assignments a ON a.device_id = d.id
    JOIN events e ON e.id = a.event_id
    JOIN tracks tr ON tr.id = a.track_id
    LEFT JOIN programs p ON p.id = (CASE WHEN a.mode = 'fixed_program' THEN a.program_id ELSE tr.on_air_program_id END)
    LEFT JOIN devices sd ON sd.id = p.source_device_id
    LEFT JOIN devices od ON od.id = tr.overlay_device_id AND od.kind = 'overlay' AND od.status = 'active'
   WHERE d.kind = 'lcd' AND d.status = 'active' AND d.iot_number IS NOT NULL
   ORDER BY d.iot_number`;

/**
 * @param {{ query: (text: string, params?: any[]) => Promise<{rows: object[]}>, bus: import('node:events').EventEmitter,
 *           live: {statusOf: Function, deviceStatus: Function, onChange: Function}, overlayImages: object,
 *           cfg: object, log?: Console, fork?: Function }} deps
 *   query は ltcs_system（テナントをまたいで液晶を集める。起動の側で渡す）。cfg は config.lcd。fork は試験で差し替える。
 */
function createPresenterLcd({ query, bus, live, overlayImages, cfg, log = console, fork = nodeFork }) {
  let started = false;
  let child = null;
  let childReady = false;
  let childStartedAt = 0;
  let fatal = null; // 'canvas' | 'font' | 'crash'（起動し直さない）
  let failedStarts = 0;
  let restartTimer = null;
  let restartStep = 0;
  let touchTimer = null;
  let pollTimer = null;
  let lastTargetsJson = '';
  let warned = '';
  let syncing = null;
  let again = false;
  const offs = [];
  const statuses = new Map(); // devices.id -> 描画プロセスが知らせた状態
  const sentImages = new Map(); // オーバーレイ送出のデバイス ID -> { version, at }

  /** 液晶ごとの「映す内容」 [{ id, iot, overlayKey, model }] */
  async function computeTargets() {
    const rows = (await query(TARGETS_SQL)).rows;
    return rows.map((r) => {
      if (!r.program_id) {
        return {
          id: r.id, iot: r.iot_number, overlayKey: null,
          model: { state: r.camera_cut ? 'camera' : 'wait', title: r.event_title, overlayVisible: false },
        };
      }
      const kvm = r.source_kind === 'device' && r.source_device_kind === 'nanokvm' && r.source_device_status === 'active';
      const isLive = kvm ? live.deviceStatus(r.source_code).live : live.statusOf(r.program_id).live;
      return {
        id: r.id,
        iot: r.iot_number,
        overlayKey: r.overlay_device_id || null,
        model: { state: r.camera_cut ? 'camera' : (isLive ? 'live' : 'stop'), title: r.program_title, overlayVisible: !!r.overlay_visible },
      };
    });
  }

  function post(msg) {
    if (!child || !child.connected) return;
    try {
      child.send(msg);
    } catch {
      // 終了の途中。exit で扱う
    }
  }

  async function syncNow() {
    let targets;
    try {
      targets = await computeTargets();
    } catch (e) {
      if (warned !== e.message) {
        warned = e.message;
        log.error(`[lcd] 映す内容を作れません: ${e.message}`);
      }
      return;
    }
    if (!child) {
      if (targets.length && !fatal && !restartTimer) spawnWorker();
      return;
    }
    if (!childReady) return;

    // PIP の画像: 使う送出元の分だけ渡す。差し替えは送出元ごとに最短 imageIntervalMs に 1 回（v1 と同じ）
    const now = Date.now();
    const minGap = cfg.imageIntervalMs - 50;
    const used = new Set(targets.map((t) => t.overlayKey).filter(Boolean));
    for (const key of used) {
      const cur = overlayImages.get(key);
      const sent = sentImages.get(key) || { version: 0, at: 0 };
      if (!cur) {
        if (sent.version) {
          post({ t: 'image', eventId: key, version: 0, buf: null });
          sentImages.set(key, { version: 0, at: 0 });
        }
      } else if (sent.version !== cur.version && (!sent.version || now - sent.at >= minGap)) {
        post({ t: 'image', eventId: key, version: cur.version, buf: cur.buf });
        sentImages.set(key, { version: cur.version, at: now });
      }
    }
    for (const [key, sent] of sentImages) {
      if (used.has(key)) continue;
      if (sent.version) post({ t: 'image', eventId: key, version: 0, buf: null });
      sentImages.delete(key);
    }

    const list = targets.map((t) => ({
      id: t.id,
      iot: t.iot,
      model: { ...t.model, overlay: t.overlayKey && (sentImages.get(t.overlayKey) || {}).version ? { eventId: t.overlayKey } : null },
    }));
    const json = JSON.stringify(list);
    if (json !== lastTargetsJson) {
      lastTargetsJson = json;
      post({ t: 'targets', list });
    }
  }

  /** 作り直す（重ならないように。最中に頼まれたら、終わってからもう 1 回） */
  function sync() {
    if (!started) return Promise.resolve();
    if (syncing) {
      again = true;
      return syncing;
    }
    syncing = syncNow().finally(() => {
      syncing = null;
      if (again) {
        again = false;
        sync();
      }
    });
    return syncing;
  }

  function spawnWorker() {
    childReady = false;
    statuses.clear();
    sentImages.clear();
    lastTargetsJson = '';
    // 描画プロセスには秘密を持たせない（環境変数は最小限だけ引き継ぐ。IoT のトークンは init で渡す）
    const env = {};
    for (const k of ['PATH', 'TZ', 'NODE_ENV']) if (process.env[k] !== undefined) env[k] = process.env[k];
    let me;
    try {
      me = fork(WORKER, [], { serialization: 'advanced', execArgv: [], env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    } catch (e) {
      log.error(`[lcd] 描画プロセスを起動できません: ${e.message}`);
      scheduleRestart();
      return;
    }
    child = me;
    childStartedAt = Date.now();
    let wasReady = false;
    me.on('message', (m) => {
      if (child !== me || !m || typeof m !== 'object') return;
      if (m.t === 'ready') {
        wasReady = true;
        failedStarts = 0;
        childReady = true;
        sync();
      } else if (m.t === 'status' && m.s && typeof m.s === 'object') statuses.set(String(m.id), { ...m.s, iot: m.iot });
      else if (m.t === 'fatal') fatal = m.reason === 'canvas' ? 'canvas' : 'font';
    });
    me.on('error', () => { /* 起動の失敗など。exit で扱う */ });
    me.on('exit', (code, signal) => {
      if (child !== me) return;
      child = null;
      childReady = false;
      statuses.clear();
      if (!started) return;
      if (code === EX_CONFIG) {
        if (!fatal) fatal = 'font';
        log.error('[lcd] 描画プロセスを起動できないため、発表者モニターを止めます（LT のほかの機能は動きます）');
        return;
      }
      if (!wasReady) {
        failedStarts += 1;
        if (failedStarts >= MAX_FAILED_STARTS) {
          fatal = 'crash';
          log.error(`[lcd] 描画プロセスが起動のたびに終了します（code=${code} signal=${signal}）。発表者モニターを止めます`);
          return;
        }
      }
      log.error(`[lcd] 描画プロセスが終了しました（code=${code} signal=${signal}）。起動し直します`);
      if (Date.now() - childStartedAt >= STABLE_MS) restartStep = 0;
      scheduleRestart();
    });
    post({
      t: 'init',
      cfg: { url: cfg.url, token: cfg.token, fontPath: cfg.fontPath, timeoutMs: cfg.timeoutMs, backoffScale: cfg.backoffScale, maxImagePixels: cfg.maxImagePixels },
    });
  }

  function scheduleRestart() {
    if (restartTimer) return;
    const wait = RESTART_STEPS[Math.min(restartStep, RESTART_STEPS.length - 1)] * (cfg.backoffScale || 1);
    restartStep += 1;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      sync();
    }, wait);
    if (restartTimer.unref) restartTimer.unref();
  }

  /** 映す内容が変わったかもしれない（少しまとめてから作り直す） */
  function touch() {
    if (!started || touchTimer) return;
    touchTimer = setTimeout(() => {
      touchTimer = null;
      sync();
    }, 30);
    if (touchTimer.unref) touchTimer.unref();
  }

  const EVENTS = ['stage.changed', 'event.changed', 'event.deleted', 'device.changed', 'tenant.suspended'];

  return {
    /** 起動時に 1 度だけ呼ぶ */
    start() {
      if (started) return;
      if (!cfg.enabled) {
        if (cfg.token && !/^https?:\/\/[^/\s]+/.test(cfg.url || '')) log.warn('[lcd] IOT_SCREEN_URL（IoT サーバの URL）が未設定か、http(s) の URL でないため、発表者モニターは無効です');
        else if (cfg.token) log.warn('[lcd] IOT_SCREEN_TOKEN が 32 文字未満か、空白を含むため、発表者モニターは無効です');
        return;
      }
      started = true;
      for (const name of EVENTS) {
        bus.on(name, touch);
        offs.push(() => bus.off(name, touch));
      }
      offs.push(live.onChange(touch));
      offs.push(overlayImages.onChange(touch));
      pollTimer = setInterval(() => { sync(); }, cfg.pollMs || 1000);
      if (pollTimer.unref) pollTimer.unref();
      log.info(`[lcd] 発表者モニター（IoT 液晶）: 有効（宛先 ${cfg.url}）`);
      touch();
    },
    /** 止める（描画プロセスとの通信路を切る。描画プロセスは最後の 1 枚「LT 停止中」を送って終わる。v1 と同じ） */
    stop() {
      if (!started) return;
      started = false;
      for (const off of offs.splice(0)) {
        try { off(); } catch { /* 無視 */ }
      }
      clearInterval(pollTimer);
      clearTimeout(touchTimer);
      clearTimeout(restartTimer);
      touchTimer = null;
      restartTimer = null;
      if (child && child.connected) {
        try { child.disconnect(); } catch { /* 終了の途中 */ }
      }
    },
    sync,
    touch,
    /**
     * 管理画面に出す状態（v1 の lcdStatus と同じ形）。
     * @param {{id: string, iot_number?: number, iotNumber?: number}} dev
     * @param {boolean} assigned 割当があるか
     */
    statusOf(dev, assigned) {
      if (!cfg.enabled) return { state: 'disabled' };
      const iot = dev.iotNumber ?? dev.iot_number;
      if (!iot) return { state: 'error', code: 'no_number' };
      if (!assigned) return { state: 'unbound' };
      if (fatal) return { state: 'error', code: 'renderer' };
      const st = statuses.get(String(dev.id));
      if (!st || st.iot !== iot) return { state: 'pending' };
      const { iot: _omit, ...rest } = st;
      return rest;
    },
  };
}

module.exports = { createPresenterLcd, TARGETS_SQL };
