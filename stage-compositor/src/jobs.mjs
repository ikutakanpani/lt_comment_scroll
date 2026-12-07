// 仕事を聞いて、トラックごとに合成する（本番の動かし方）。仕様: doc/v2/16_server_compose.md §6.2・§8
//
// LT に「いま合成するトラック」を聞く（POST /api/livekit/compose-jobs。合成キー。応答を待たせる問い合わせ）。
// 応答のとおりになるように、トラックごとの合成（mixer.mjs）と符号化（encoder.mjs）を増やし・減らす。
//   - 新しいトラック: 符号化と合成を作って始め、画面の状態（scene）を渡す。
//   - 続いているトラック: トークンを新しいものに差し替え、画面の状態が変わっていれば渡す（作り直さない）。
//   - 応答から消えたトラック: 止める。
// トラック同士は独立（1 つが失敗しても、ほかは続ける。失敗したトラックは次の応答でやり直す）。
// LT に届かない間は、最後に受け取った仕事のまま合成を続ける（映像を止めない）。止めるのは、LT から「仕事なし」と言われたときだけ。
// 映像の部品（@livekit/rtc-node）は、ここでは読み込まない（合成と符号化の作り方を外から受け取る。試験では偽物を渡す）。
// 記録に、合成キー・トークンは出さない。

const trimSlash = (s) => String(s || '').replace(/\/+$/, '');
const validConn = (c) => !!c && typeof c.url === 'string' && !!c.url && typeof c.room === 'string' && !!c.room && typeof c.token === 'string' && !!c.token;
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
/** p が終わるか ms たつまで待つ。終わったら true・待ちきれなければ false（p が失敗しても投げない。p はそのまま続く） */
const settledWithin = (p, ms) => new Promise((resolve) => {
  const timer = setTimeout(() => resolve(false), ms);
  const done = () => { clearTimeout(timer); resolve(true); };
  Promise.resolve(p).then(done, done);
});

// 間隔の既定の値。LT は、最後の問い合わせから 10 秒で、この合成サーバを「応答なし」とみなして、そのサーバの全トラックを
// 端末合成へ戻す（LT の src/media/compose.js の ALIVE_MS）。聞き直しの間隔は、それより十分短くする（2026-12-06 の点検。
// 前は上限 30 秒・503 は 10 秒で、1 つのトラックの失敗や LT の起動し直しのたびに、健全なトラックまで端末合成へ戻っていた）。
// 合成キーが断られたとき（authRetryMs）は別（LT は、もう完成映像を案内していない）
export const DEFAULTS = Object.freeze({
  waitMs: 25000, timeoutExtraMs: 10000, retryMinMs: 2000, retryMaxMs: 5000, authRetryMs: 30000, authStopMs: 120000, unavailableRetryMs: 3000,
  // 変化のあった応答の後、次を聞くまでの最短の間隔。続けての操作（割込みの入り切り・PIP を動かす）を、この分だけ待たせる
  // （前は 200 ms）
  minIntervalMs: 50,
  // closeWaitMs は、合成を止める処理の上限（入力を閉じる 5 秒・符号化 3 秒を並べて待つ。mixer.mjs）より少し長く
  imageTimeoutMs: 10000, closeWaitMs: 6000, stallMs: 60000,
});

/**
 * @param {object} o
 * @param {string} o.ltUrl LT の URL（https://…）
 * @param {string} o.composeKey 合成キー
 * @param {{width:number,height:number,fps:number}} o.video 出力の大きさ・fps
 * @param {number} o.bitrate 出力のビットレート（bps）
 * @param {string} [o.codec] 出力のコーデック（本番は h264 だけ）
 * @param {'auto'|'sw'} [o.encoderMode] 符号化（encoder.mjs の mode）
 * @param {'shm'|'pipe'} [o.frameTransport] 符号化のプロセスへの絵の渡し方（encoder.mjs の transport）
 * @param {'camera'|'screenshare'} [o.outputSource] 出力の映像の種別（encoder.mjs の source）
 * @param {boolean} [o.cameraStandby] 演者映像をあらかじめ受けておく（mixer.mjs）
 * @param {string} [o.localLivekitUrl] 同じ機械の中継サーバの URL（あれば、完成映像と同じ中継サーバへは、ここへつなぐ）
 * @param {Function} o.decodeOverlay 画像 → 重ねる用の絵（overlay.mjs）
 * @param {Function} o.createMixer mixer.mjs の createMixer
 * @param {Function} o.createEncoder encoder.mjs の createEncoder
 * @param {Function} [o.fetchImpl]
 * @param {number} [o.waitMs] LT に応答を待ってもらう時間
 * @param {number} [o.timeoutExtraMs] waitMs に足して、応答をあきらめるまでの時間
 * @param {number} [o.retryMinMs] 届かないときに聞き直す間隔（倍にしていく。はじめの値）
 * @param {number} [o.retryMaxMs] 同（上限）
 * @param {number} [o.authRetryMs] 合成キーが断られたときに聞き直す間隔
 * @param {number} [o.authStopMs] 合成キーが断られ続けたとき、この時間で合成を止める
 * @param {number} [o.unavailableRetryMs] 503 のときに聞き直す間隔
 * @param {number} [o.minIntervalMs] 続けて聞くときの最短の間隔（すぐ返る応答が続いても、LT を叩き続けない）
 * @param {number} [o.imageTimeoutMs] 外部 PIP の画像をあきらめるまでの時間
 * @param {number} [o.closeWaitMs] 前の合成を止め終わるのを待つ上限（越えたら、待たずに先へ進む）
 * @param {number} [o.stallMs] 1 回の「聞いて反映する」がこの時間終わらなければ、プロセスを終わらせる（onStall）
 * @param {Function} [o.onStall] 上のときに呼ぶ（既定は process.exit(1)。systemd が起動し直す。試験では差し替える）
 */
export function createJobRunner({
  ltUrl, composeKey, video, bitrate, codec = 'h264', encoderMode = 'auto', outputSource = 'camera', cameraStandby = true,
  frameTransport = 'shm',
  localLivekitUrl = '', decodeOverlay, log = () => {}, createMixer, createEncoder, fetchImpl = fetch, scaler = null, gpuStats = null,
  waitMs = DEFAULTS.waitMs, timeoutExtraMs = DEFAULTS.timeoutExtraMs, retryMinMs = DEFAULTS.retryMinMs, retryMaxMs = DEFAULTS.retryMaxMs,
  authRetryMs = DEFAULTS.authRetryMs, authStopMs = DEFAULTS.authStopMs, unavailableRetryMs = DEFAULTS.unavailableRetryMs,
  minIntervalMs = DEFAULTS.minIntervalMs, imageTimeoutMs = DEFAULTS.imageTimeoutMs, closeWaitMs = DEFAULTS.closeWaitMs,
  stallMs = DEFAULTS.stallMs, onStall = () => process.exit(1),
}) {
  const base = trimSlash(ltUrl);
  const endpoint = `${base}/api/livekit/compose-jobs`;
  const auth = { authorization: `Bearer ${composeKey}` };
  const local = String(localLivekitUrl || '').trim();
  /** @type {Map<string, any>} 合成しているトラック */
  const tracks = new Map();
  /** @type {Map<string, Promise<void>>} 止めている途中のトラック（同じトラックを始め直すときは、止め終わるのを待つ） */
  const stopping = new Map();
  /** @type {Map<string, {message: string, label: string}>} 始められなかった・反映できなかったトラック（同じ理由は 1 度だけ記録する） */
  const failed = new Map();
  const st = {
    started: false, stopped: false, status: '起動前', version: null,
    since: null, // 次の問い合わせに付ける版（null＝付けない＝すぐ返してもらう）
    fresh: false, // 合成・符号化がトークンを求めた: 次は版を付けずに聞いて、新しいトークンをすぐもらう
    problem: '', retryMs: 0, failMs: 0, ctrl: null, wake: null, loop: null, stopPromise: null,
    tickAt: 0, // いまの「聞いて反映する」を始めた時刻（していない間は 0。見張り用）
    watchTimer: null,
  };

  function problem(text) {
    if (text !== st.problem) { log(text); st.problem = text; }
  }

  // ---------- 仕事（応答の 1 件）の読み取り ----------
  /** 応答の 1 件を、つなぐ先を決めた形にする。完成映像と同じ中継サーバ（＝この機械）へは、localLivekitUrl があればそこへつなぐ */
  function readJob(raw, trackId) {
    if (!validConn(raw.output)) throw new Error('応答の形が違います（output）');
    const outUrl = trimSlash(raw.output.url);
    const conn = (c) => (validConn(c) ? { url: local && trimSlash(c.url) === outUrl ? local : c.url, room: c.room, token: c.token } : null);
    const inputs = raw.inputs || {};
    return {
      trackId,
      label: typeof raw.label === 'string' && raw.label ? raw.label : trackId,
      output: conn(raw.output),
      inputs: { program: conn(inputs.program), camera: conn(inputs.camera) },
      scene: raw.scene ?? null,
    };
  }
  const connKey = (c) => (c ? `${c.url}|${c.room}` : '-');
  const inputKeyOf = (job) => `${connKey(job.inputs.program)} ${connKey(job.inputs.camera)}`;

  // ---------- トラックごとの合成 ----------
  /** 外部 PIP の画像（scene.overlay.imageUrl。LT の中のパス）→ Buffer */
  async function fetchImage(imageUrl) {
    const p = String(imageUrl || '');
    if (!p.startsWith('/')) throw new Error('画像の URL が違います'); // LT の外へ合成キーを送らない
    const res = await fetchImpl(base + p, { headers: { ...auth }, redirect: 'manual', signal: AbortSignal.timeout(imageTimeoutMs) });
    if (!res.ok) throw new Error(`画像を取れません（HTTP ${res.status}）`);
    return Buffer.from(await res.arrayBuffer());
  }

  function createTrack(job) {
    const t = { trackId: job.trackId, label: job.label, job, outKey: connKey(job.output), inputKey: null, sceneJson: null, mixer: null, encoder: null, closed: false, closing: null };
    const tlog = (m) => log(`[${t.label}] ${m}`);
    t.encoder = createEncoder({
      video,
      mode: encoderMode,
      transport: frameTransport,
      source: outputSource,
      outputs: [{
        codec,
        bitrate,
        room: job.output.room,
        // つなぎ直すたびに、いちばん新しい応答のトークンを使う
        connect: async () => {
          if (t.closed) throw new Error('このトラックの合成は止めました');
          st.fresh = true;
          return { url: t.job.output.url, token: t.job.output.token };
        },
      }],
      log: tlog,
    });
    try {
      t.mixer = createMixer({
        video,
        scaler, // 拡大・縮小を別スレッドで行う部品（全トラックで共有。省けば、合成のスレッドで計算する）
        encoder: t.encoder,
        source: {
          // 演目の映像は {programId}、演者映像は {trackId, kind: 'camera'}（mixer.mjs）。どちらも、いちばん新しい応答のものを返す
          fetchViewToken: async (body) => {
            const camera = !!body && body.kind === 'camera';
            const c = t.closed ? null : t.job.inputs[camera ? 'camera' : 'program'];
            if (!c) {
              const e = new Error(camera ? '演者映像の入力がありません' : '演目の映像の入力がありません');
              e.code = 'NOT_FOUND';
              throw e;
            }
            st.fresh = true;
            return { url: c.url, room: c.room, token: c.token };
          },
          fetchImage,
        },
        decodeOverlay,
        cameraStandby,
        log: tlog,
      });
    } catch (e) {
      Promise.resolve().then(() => t.encoder.stop()).catch(() => {});
      throw e;
    }
    return t;
  }

  /** 止める（何度呼んでもよい）。合成を止めると、符号化も止まる（mixer.mjs の stop） */
  function closeTrack(t) {
    if (t.closing) return t.closing;
    t.closed = true;
    t.closing = (async () => {
      try {
        await t.mixer.stop();
      } catch (e) {
        log(`[${t.label}] 止めるときにエラー（${e.message}）`);
        try { await t.encoder.stop(); } catch (e2) { /* 止められるだけ止める */ }
      }
    })();
    return t.closing;
  }

  /** 画面の状態を渡す（変わったときだけ）。入力の部屋が変わった・入力が現れたときは、同じ状態でも取り直してもらう */
  function applyScene(t, job) {
    const sceneJson = JSON.stringify(job.scene);
    const inputKey = inputKeyOf(job);
    const refresh = t.inputKey !== null && inputKey !== t.inputKey;
    if (sceneJson === t.sceneJson && !refresh) return;
    t.mixer.setScene(job.scene, { refresh });
    t.sceneJson = sceneJson;
    t.inputKey = inputKey;
  }

  /**
   * 前の合成を止め終わるのを待つ。上限つき（closeWaitMs）: 止める処理が返らなくても、仕事を聞くループを止めたままにしない
   * （待ちきれなければ、記録して先へ進む。前は待ち続けたので、切断が返らないと全トラックの追従が止まった。2026-12-06 の点検）
   */
  async function waitClosed(p, label) {
    if (!(await settledWithin(p, closeWaitMs))) log(`[${label}] 前の合成を止め終わりません（${Math.round(closeWaitMs / 1000)} 秒待ちました）。待たずに先へ進みます`);
  }

  async function startTrack(job) {
    const pending = stopping.get(job.trackId);
    if (pending) await waitClosed(pending, job.label); // 同じ部屋へ、前の送出と重ねて入らない
    if (st.stopped) return;
    const t = createTrack(job);
    tracks.set(t.trackId, t);
    try {
      await t.mixer.start();
      if (t.closed) return; // 始めている間に止められた（stop）
      applyScene(t, job);
    } catch (e) {
      if (tracks.get(t.trackId) === t) tracks.delete(t.trackId);
      await waitClosed(closeTrack(t), t.label);
      throw e;
    }
    log(`[${t.label}] 合成を始めました（送出先の部屋 ${job.output.room}）`);
  }

  function removeTrack(t) {
    tracks.delete(t.trackId);
    log(`[${t.label}] 合成を止めます（LT の仕事から外れました）`);
    const p = closeTrack(t).finally(() => { if (stopping.get(t.trackId) === p) stopping.delete(t.trackId); });
    stopping.set(t.trackId, p);
  }

  /** 応答の仕事のとおりにする。すべてのトラックがうまくいったら true */
  async function reconcile(jobs) {
    let ok = true;
    const seen = new Set();
    for (const raw of jobs) {
      if (st.stopped) return true;
      const trackId = raw && (typeof raw.trackId === 'string' || typeof raw.trackId === 'number') ? String(raw.trackId) : '';
      if (!trackId || seen.has(trackId)) continue;
      seen.add(trackId); // 形のおかしい 1 件でも、続いている合成は止めない
      let what = '合成を始められません';
      let label = typeof raw.label === 'string' && raw.label ? raw.label : trackId;
      try {
        const job = readJob(raw, trackId);
        label = job.label;
        let cur = tracks.get(trackId);
        if (cur && cur.outKey !== connKey(job.output)) {
          // 送出先が変わった: 作り直す
          tracks.delete(trackId);
          log(`[${cur.label}] 送出先が変わりました。合成を作り直します`);
          await waitClosed(closeTrack(cur), cur.label);
          cur = null;
        }
        if (!cur) await startTrack(job);
        else {
          what = '画面の状態を反映できません';
          cur.job = job; // トークンは応答のたびに新しい
          cur.label = job.label;
          applyScene(cur, job);
        }
        failed.delete(trackId);
      } catch (e) {
        ok = false;
        const message = `${what}（${String((e && e.message) || e).slice(0, 200)}）`;
        const prev = failed.get(trackId);
        if (!prev || prev.message !== message) log(`[${label}] ${message}。次の応答でやり直します`);
        failed.set(trackId, { message, label });
      }
    }
    if (st.stopped) return true;
    for (const t of [...tracks.values()]) if (!seen.has(t.trackId)) removeTrack(t);
    for (const id of [...failed.keys()]) if (!seen.has(id)) failed.delete(id);
    return ok;
  }

  // ---------- LT への問い合わせ ----------
  function mixerStats(t) {
    try { return t.mixer.stats(); } catch (e) { return null; }
  }

  /** 問い合わせに載せる、トラックごとの状態（LT の管理の画面用。小さくまとめる） */
  function compactStats() {
    const out = [];
    for (const t of tracks.values()) {
      const s = mixerStats(t) || {};
      out.push({
        trackId: t.trackId,
        fps: (s.output && s.output.fps) || 0,
        // 映像が途切れて最後の絵を出している間は、その印を付ける（2026-12-07。09 §7.17。LT は 32 文字までの文字列として受ける）
        main: s.held ? `${s.heldSize || ''}（止めた絵）` : ((s.main && s.main.size) || null),
        lastError: s.lastError || null,
        dropped: (s.encoder && s.encoder.dropped) || 0,
        restarts: (s.encoder && s.encoder.restarts) || 0,
        upSec: s.upSec || 0,
      });
    }
    for (const [trackId, f] of failed) {
      if (!tracks.has(trackId)) out.push({ trackId, fps: 0, main: null, lastError: f.message, dropped: 0, restarts: 0, upSec: 0 });
    }
    return out;
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); if (st.wake === done) st.wake = null; resolve(); };
      const timer = setTimeout(done, ms);
      st.wake = done;
    });
  }

  function fail(status, text, delay) {
    st.status = status;
    st.since = null; // 戻ったら、待たされずに今の仕事をもらう
    problem(text);
    return delay;
  }
  const backoff = () => { st.retryMs = Math.min(st.retryMs ? st.retryMs * 2 : retryMinMs, retryMaxMs); return st.retryMs; };
  const reason = (e) => (e && e.cause && e.cause.code ? `${e.message}: ${e.cause.code}` : String((e && e.message) || e));

  /** 1 回聞いて反映する。次に聞くまでの待ち時間（ms）を返す */
  async function tick() {
    const sent = st.fresh ? null : st.since;
    st.fresh = false;
    const body = { waitMs, stats: compactStats() };
    // その機械の GPU の状態（メトリクス画面。あれば載せる。LT が古くても、知らない項目は読まれないだけ）
    const gpu = gpuStats ? gpuStats.sample() : null;
    if (gpu) body.gpu = gpu;
    if (sent !== null) body.since = sent;
    const startedAt = Date.now();
    const ctrl = new AbortController();
    st.ctrl = ctrl;
    const timer = setTimeout(() => ctrl.abort(), waitMs + timeoutExtraMs);
    let data;
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
        redirect: 'manual',
      });
      if (!res.ok) {
        try { await res.arrayBuffer(); } catch (e) { /* 本文は使わない */ }
        if (res.status === 401 || res.status === 403) {
          // キーを消された・発行し直された: LT はもう完成映像を案内しない（端末合成に戻っている）。断られ続けたら、合成を止める
          // （GPU を使い続けない）。すぐには止めない（LT 側の一時的な読み直しの失敗で、動いている合成を落とさないため）
          if (!st.authFailAt) st.authFailAt = Date.now();
          if (tracks.size && Date.now() - st.authFailAt >= authStopMs) {
            log(`合成キーが ${Math.round(authStopMs / 1000)} 秒断られ続けたので、合成を止めます`);
            for (const t of [...tracks.values()]) removeTrack(t);
          }
          return fail('合成キーが使えません', '合成キーが使えません（COMPOSE_KEY が、LT で発行した合成キーと違います。発行し直した・消したときは、新しいキーを設定してください）', authRetryMs);
        }
        if (res.status === 503) return fail('LT が仕事を出していません（503）', 'LT が仕事を出していません（HTTP 503。中継サーバが停止中・LT の起動の途中）。いまの合成は続けます', unavailableRetryMs);
        return fail('LT に届きません', `LT の応答が異常です（HTTP ${res.status}）。いまの合成は続けます`, backoff());
      }
      st.authFailAt = 0;
      data = await res.json();
      if (!data || !Array.isArray(data.jobs)) throw new Error('応答の形が違います');
    } catch (e) {
      if (st.stopped) return 0;
      return fail('LT に届きません', `LT に届きません（${ctrl.signal.aborted ? '応答がありません' : reason(e)}）。いまの合成は続けます`, backoff());
    } finally {
      clearTimeout(timer);
      if (st.ctrl === ctrl) st.ctrl = null;
    }
    if (st.stopped) return 0;
    if (st.problem) { log('LT と通信できています'); st.problem = ''; }
    st.retryMs = 0;
    const ok = await reconcile(data.jobs);
    if (st.stopped) return 0;
    st.version = data.version ?? null;
    st.status = tracks.size ? `合成中（${tracks.size} トラック）` : '待機中（合成するトラックなし）';
    if (!ok) {
      // うまくいかなかったトラックがある: 間をあけて、版を付けずに聞き直す（次の応答でやり直す）
      st.since = null;
      st.failMs = Math.min(st.failMs ? st.failMs * 2 : retryMinMs, retryMaxMs);
      return st.failMs;
    }
    st.failMs = 0;
    st.since = st.version;
    const elapsed = Date.now() - startedAt;
    // 版が同じなのに、待たされずに返ってきた（LT が応答を待たせていない）: LT の言う間隔（pollMs）で聞く
    if (sent !== null && String(data.version) === String(sent) && elapsed < waitMs / 2) {
      return clamp(Number(data.pollMs) || 2000, minIntervalMs, 5000);
    }
    // 変化があった・待ってから返ってきた: すぐ次を聞く（次の変化を待たせない）
    return Math.max(0, minIntervalMs - elapsed);
  }

  async function loop() {
    while (!st.stopped) {
      let delay;
      st.tickAt = Date.now();
      try {
        delay = await tick();
      } catch (e) {
        st.since = null;
        problem(`仕事の反映でエラー（${reason(e)}）`);
        delay = backoff();
      }
      st.tickAt = 0;
      if (st.stopped) break;
      if (delay > 0) await sleep(delay);
    }
  }

  // 自分の見張り（2026-12-06 の点検）: 1 回の「聞いて反映する」が終わらないまま stallMs たったら、プロセスを終わらせる
  // （systemd が起動し直す）。ここが止まると、合成は動き続けても LT の操作に追従しなくなり、LT からは「応答なし」に見える。
  // プロセスは生きているので、誰も起動し直さない。問い合わせは waitMs + timeoutExtraMs で必ず切れるので、ふつうは起きない
  // （起きるのは、合成の始め方・止め方が返らないとき）。問い合わせの時間切れより短くは見張らない
  const stallLimitMs = Math.max(stallMs, (waitMs + timeoutExtraMs) * 1.5);
  function watchStall() {
    if (st.stopped || !st.tickAt || Date.now() - st.tickAt < stallLimitMs) return;
    clearInterval(st.watchTimer);
    log(`仕事を聞く処理が ${Math.round(stallLimitMs / 1000)} 秒進んでいません。プロセスを終わらせます（常駐なら、起動し直されます）`);
    onStall();
  }

  return {
    /** 聞き始める（すぐ戻る） */
    start() {
      if (st.started || st.stopped) return;
      st.started = true;
      st.status = '起動中';
      st.loop = loop();
      st.watchTimer = setInterval(watchStall, Math.max(10, Math.min(5000, stallLimitMs / 4)));
      if (st.watchTimer.unref) st.watchTimer.unref();
    },
    /** 聞くのをやめ（途中の問い合わせも打ち切る）、すべての合成を止める */
    stop() {
      if (st.stopPromise) return st.stopPromise;
      st.stopped = true;
      st.status = '停止';
      clearInterval(st.watchTimer);
      if (st.ctrl) st.ctrl.abort();
      if (st.wake) st.wake();
      const all = [...tracks.values()];
      tracks.clear();
      st.stopPromise = (async () => {
        await Promise.allSettled([...all.map((t) => closeTrack(t)), ...stopping.values()]);
        if (st.loop) await st.loop;
      })();
      return st.stopPromise;
    },
    /**
     * @param {{interval?: boolean}} [o] interval: トラックごとに、前に聞いてからの分の数字（mixer.mjs の intervalStats。呼ぶと
     *   数え直すので、1 分ごとの記録だけが使う）も付ける
     */
    stats({ interval = false } = {}) {
      const intervalOf = (t) => {
        try { return typeof t.mixer.intervalStats === 'function' ? t.mixer.intervalStats() : null; } catch (e) { return null; }
      };
      return {
        status: st.status,
        version: st.version,
        tracks: [...tracks.values()].map((t) => ({
          trackId: t.trackId, label: t.label, mixer: mixerStats(t), ...(interval ? { interval: intervalOf(t) } : {}),
        })),
      };
    },
  };
}
