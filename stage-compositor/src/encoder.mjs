// 符号化と送出の子プロセス（encoder-worker.mjs）の親側。仕様: doc/v2/15_server_compose_test.md §5.1
//
// 重ね終えた絵を子へ渡す。子が追いつかないときは、溜めずに捨てる（遅延を積まない）。子が落ちたら起動し直す。
//
// 渡し方は 2 つ（2026-12-07。doc/v2/16_server_compose.md §13.7）:
//   shm（既定）… 共有メモリ。/dev/shm に作ったファイル（絵 N 枚分の枠）へ、絵を 1 回の書き込みで置き、どの枠に置いたかだけを
//     子へ知らせる（プロセス間の合図の口）。子は、その枠を、符号化へ渡す入れ物へ直接読む。子が「受け取った」と返すまで、
//     その枠は使わない。空いた枠が無ければ捨てる。
//     前はパイプで 1 秒に 93 MB を流していて、親で 1 枚の写し＋細切れの書き込み、子で細切れの読み込み＋つなぎ直しが要った
//     （本番で測って、親のカーネルの時間が 1 コアの約 9%、子は全体で約 20%）。
//   pipe … 標準入力のパイプ（前からの渡し方。そのまま残してある）。共有メモリが使えないとき（/dev/shm が無い・書けない・途中で
//     失敗した）は、1 行記録して、こちらで渡す。設定 FRAME_TRANSPORT=pipe で、はじめからこちらにできる。
//   ファイルは、作ってすぐに名前を消す（開いたままの番号だけで使う。子へは、起動のときに番号ごと引き継ぐ）。このプロセスが
//   どんな終わり方をしても、/dev/shm に残らない。
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'encoder-worker.mjs');
const SHM_FD = 4; // 子から見た、共有メモリのファイルの番号（起動のときの stdio の 5 番目）

/**
 * @param {object} o
 * @param {{width:number,height:number,fps:number}} o.video
 * @param {Array<{codec:string, bitrate:number, room:string, connect:()=>Promise<{url:string,token:string}>}>} o.outputs
 * @param {'auto'|'sw'} [o.mode] auto＝GPU があれば使う／sw＝ソフトウェアで符号化
 * @param {number} [o.notLiveKillMs] 絵を渡しているのに、子がこの時間どの出力も送り始めなければ、止めて起動し直す
 * @param {number} [o.stallKillMs] 送出中なのに、渡した絵がこの時間 1 枚も符号化されなければ、止めて起動し直す
 * @param {number} [o.stallMinFrames] 上の 2 つの見張りで「絵を渡している」とみなす、その間に渡した枚数の下限
 * @param {number} [o.watchMs] 見張りの間隔
 * @param {number} [o.restartMs] 子が止まってから起動し直すまでの時間
 * @param {Function} [o.spawnImpl] 試験用（child_process の spawn の代わり）
 * @param {'shm'|'pipe'} [o.transport] 絵の渡し方（上の説明。shm が使えなければ pipe になる）
 * @param {string} [o.shmDir] 共有メモリのファイルを作る場所
 * @param {number} [o.shmSlots] 共有メモリの枠の数（子が受け取り終えていない絵を、何枚まで置くか）
 * @param {number} [o.stuckKillMs] 子がこの時間 1 枚も絵を受け取らなければ（渡せずに捨て続けていれば）、止めて起動し直す
 * @param {object} [o.fsImpl] 試験用（node:fs の代わり。openSync・writeSync・unlinkSync・closeSync）
 */
export function createEncoder({
  video, outputs, mode = 'auto', source = 'camera', padSec = 0, padKbps = 0, padKeep = false, log = () => {},
  notLiveKillMs = 60000, stallKillMs = 10000, stallMinFrames = 5, watchMs = 1000, restartMs = 2000, spawnImpl = spawn,
  transport = 'shm', shmDir = '/dev/shm', shmSlots = 4, stuckKillMs = 5000, fsImpl = fs,
}) {
  const FRAME = video.width * video.height + 2 * ((video.width >> 1) * (video.height >> 1));
  const free = [];
  let child = null;
  let stopped = false;
  let dropped = 0;
  let restarts = 0;
  let fed = 0; // 子へ渡した枚数（捨てた分は数えない）
  let lastFlushAt = Date.now(); // 子が最後に絵を受け取り終えた時刻（パイプ: 書き終えた時刻・共有メモリ: 「受け取った」が届いた時刻）
  let stuckSince = 0;
  // 共有メモリ（使っている間だけ）。fd: ファイルの番号、busy[i]: 枠 i に置いた絵の通し番号（0＝空き。子の「受け取った」で 0 に戻す）
  /** @type {{fd: number, busy: number[]}|null} */
  let shm = null;
  let wantShm = transport !== 'pipe'; // 共有メモリを使うつもりか（使えないと分かったら false。以後はパイプ）
  let announced = false;
  let seq = 0;
  let state = outputs.map((o) => ({ codec: o.codec, live: false, frames: 0, error: null }));
  let restartTimer = null;
  let watchTimer = null;
  // 見張り（watchChild）の覚え。notLiveSince: どの出力も送出していない状態が始まった時刻、stallSince: 送出中なのに符号化が
  // 0 枚の状態が始まった時刻。それぞれ、そのときまでに渡した枚数を覚えておく（その後に渡した枚数で「渡している」を判断する）
  const watch = { notLiveSince: 0, notLiveFed: 0, stallSince: 0, stallFed: 0 };

  function scheduleRestart() {
    clearTimeout(restartTimer);
    restartTimer = setTimeout(start, restartMs);
  }

  // 子の見張り（2026-12-06 の点検）。前は「子が絵を受け取らない」（capture の中）しか見ていなかった。子は絵を読み続けるが
  // 送出していない（中継サーバへの接続・公開が返らない）・送出中なのに符号化が進まない、を拾って起動し直す。
  // 絵を渡していない間（合成が止まっている・子が読まずに捨てている）は、止めない（渡した枚数で確かめる）
  function watchChild() {
    const c = child;
    if (stopped || !c) return;
    const t = Date.now();
    const kill = (text) => {
      watch.notLiveSince = t;
      watch.notLiveFed = fed;
      watch.stallSince = 0;
      log(text);
      try { c.kill('SIGKILL'); } catch (e) { /* もう居ない */ }
    };
    const live = state.filter((s) => s.live);
    if (!live.length) {
      watch.stallSince = 0;
      if (!watch.notLiveSince) { watch.notLiveSince = t; watch.notLiveFed = fed; }
      if (t - watch.notLiveSince >= notLiveKillMs && fed - watch.notLiveFed >= stallMinFrames) {
        kill(`符号化のプロセスが ${Math.round(notLiveKillMs / 1000)} 秒たっても送出を始めません。止めて起動し直します`);
      }
      return;
    }
    watch.notLiveSince = 0;
    // 送出中の出力すべてで、この 1 秒に符号化した枚数が 0（数字が取れていない出力は、止まっているとはみなさない）
    if (!live.every((s) => s.rtc && s.rtc.fps === 0)) { watch.stallSince = 0; return; }
    if (!watch.stallSince) { watch.stallSince = t; watch.stallFed = fed; return; }
    if (t - watch.stallSince >= stallKillMs && fed - watch.stallFed >= stallMinFrames) {
      kill(`符号化のプロセスが、渡した絵を ${Math.round(stallKillMs / 1000)} 秒符号化していません。止めて起動し直します`);
    }
  }

  // ---------- 共有メモリ（2026-12-07。16 §13.7） ----------
  function closeShm() {
    const s = shm;
    shm = null;
    if (s) { try { fsImpl.closeSync(s.fd); } catch (e) { /* 閉じられなくても続ける */ } }
  }
  /** 共有メモリをやめて、以後はパイプで渡す（1 行記録する）。動いている子は、パイプからも受け取れる */
  function shmOff(why) {
    closeShm();
    if (!wantShm) return;
    wantShm = false;
    log(`絵の受け渡し: ${why}。パイプで渡します`);
  }
  /** 共有メモリのファイルを用意する（この符号化で 1 つ。子を起動し直しても使い回す）。使えなければ、パイプにする */
  function openShm() {
    if (!wantShm || shm) return;
    let fd = null;
    let file = null;
    try {
      file = path.join(shmDir, `lt-stage-compositor-${process.pid}-${randomBytes(8).toString('hex')}.i420`);
      fd = fsImpl.openSync(file, 'wx+', 0o600); // 新しく作る（同じ名前があれば失敗）。読み書きは自分だけ
      // すぐに名前を消す（番号だけで使う。どんな終わり方をしても残らない）
      fsImpl.unlinkSync(file);
      file = null;
      // 全部の枠に 1 度書いて、置き場所の空きを先に確かめる（足りなければ、ここで分かる＝パイプにする。途中で足りなくならない）
      const zero = Buffer.alloc(FRAME);
      for (let i = 0; i < shmSlots; i++) {
        if (fsImpl.writeSync(fd, zero, 0, FRAME, i * FRAME) !== FRAME) throw new Error('書き切れません');
      }
      shm = { fd, busy: new Array(shmSlots).fill(0) };
    } catch (e) {
      if (fd !== null) { try { fsImpl.closeSync(fd); } catch (e2) { /* 続ける */ } }
      if (file !== null && fd !== null) { try { fsImpl.unlinkSync(file); } catch (e2) { /* 消せなくても続ける */ } }
      shmOff(`共有メモリ（${shmDir}）が使えません（${(e && (e.code || e.message)) || e}）`);
    }
  }
  /** 子が、渡した絵を受け取らない: 決めた時間続いたら、止めて起動し直す（完成映像を止めたままにしない） */
  function stuck(c) {
    const t = Date.now();
    if (!stuckSince) stuckSince = t;
    if (t - lastFlushAt > stuckKillMs && t - stuckSince > stuckKillMs) {
      stuckSince = 0;
      lastFlushAt = t;
      log('符号化のプロセスが絵を受け取りません。止めて起動し直します');
      try { c.kill('SIGKILL'); } catch (e) { /* もう居ない */ }
    }
  }
  /** 共有メモリで渡す。書き込みは、ここで終わる（戻ったあと、data は書き換えてよい。写しは取らない） */
  function captureShm(c, data) {
    if (!c.connected) { dropped += 1; return; }
    const slot = shm.busy.indexOf(0);
    if (slot < 0) {
      dropped += 1; // 空いた枠が無い（子が、前に渡した絵をまだ受け取っていない）
      stuck(c);
      return;
    }
    stuckSince = 0;
    try {
      if (fsImpl.writeSync(shm.fd, data, 0, FRAME, slot * FRAME) !== FRAME) throw new Error('書き切れません');
    } catch (e) {
      dropped += 1;
      shmOff(`共有メモリへ書けません（${(e && (e.code || e.message)) || e}）`);
      return;
    }
    const n = ++seq;
    shm.busy[slot] = n;
    try {
      c.send({ type: 'frame', slot, seq: n });
    } catch (e) {
      shm.busy[slot] = 0; // 知らせられなかった（子との口が閉じた）: 渡していない
      dropped += 1;
      return;
    }
    fed += 1;
  }

  function start() {
    if (stopped) return;
    if (!watchTimer) {
      watchTimer = setInterval(watchChild, watchMs);
      if (watchTimer.unref) watchTimer.unref();
    }
    openShm();
    if (!announced) {
      announced = true;
      if (shm) log(`絵の受け渡し: 共有メモリ（${shmDir}・絵 ${shmSlots} 枚分）`);
      else if (transport === 'pipe') log('絵の受け渡し: パイプ');
    }
    const cfg = {
      video, source, padSec, padKbps, padKeep, outputs: outputs.map((o) => ({ codec: o.codec, bitrate: o.bitrate, room_name: o.room })),
      shm: shm ? { fd: SHM_FD, slots: shmSlots } : null,
    };
    const env = { ...process.env, ENCODER_CONFIG: JSON.stringify(cfg) };
    if (mode === 'sw') env.LK_DISABLE_NVDEC = '1'; // この部品では、これで符号化もソフトウェアになる
    else delete env.LK_DISABLE_NVDEC;
    let c;
    try {
      // 共有メモリのファイルは、開いたままの番号を子へ引き継ぐ（子の SHM_FD 番）。パイプ（標準入力）も、いつでも使えるように開けておく
      c = spawnImpl(process.execPath, [WORKER], { env, stdio: shm ? ['pipe', 'inherit', 'inherit', 'ipc', shm.fd] : ['pipe', 'inherit', 'inherit', 'ipc'] });
    } catch (e) {
      // プロセスを作れない（メモリ不足など）: ここで投げずに、間をあけてやり直す
      restarts += 1;
      log(`符号化のプロセスを起動できません（${e.message}）。起動し直します`);
      scheduleRestart();
      return;
    }
    child = c;
    lastFlushAt = Date.now();
    watch.notLiveSince = Date.now();
    watch.notLiveFed = fed;
    watch.stallSince = 0;
    // 子が居なくなった（止まった・起動できなかった）: 1 度だけ、起動し直しを予約する
    let ended = false;
    const gone = (why) => {
      if (ended) return;
      ended = true;
      if (child === c) {
        child = null;
        if (shm) shm.busy.fill(0); // 受け取りを待っていた枠を空ける（次の子は、はじめから）
      }
      state = state.map((s) => ({ ...s, live: false }));
      if (stopped) return;
      restarts += 1;
      log(`符号化のプロセスが止まりました（${why}）。起動し直します`);
      scheduleRestart();
    };
    if (c.stdin) c.stdin.on('error', () => {}); // 子が落ちた後の書き込み
    // 'error' を受けないと、起動の失敗・合図の送り損ねで、合成のプロセスごと落ちる（2026-12-06 の点検）。
    // 起動できなかったとき（pid が無い）は 'exit' が来ないので、ここで起動し直す
    c.on('error', (e) => {
      log(`符号化のプロセスでエラー（${(e && e.message) || e}）`);
      if (c.pid === undefined) gone((e && (e.code || e.message)) || 'error');
    });
    c.on('message', async (m) => {
      if (!m) return;
      if (m.type === 'log') log(m.m);
      if (m.type === 'state') state = m.outs;
      if (m.type === 'done' && child === c && shm) {
        // 子が、共有メモリの枠の絵を受け取った: その枠を空ける
        const i = shm.busy.indexOf(m.seq);
        if (i >= 0) { shm.busy[i] = 0; lastFlushAt = Date.now(); }
        if (m.error) shmOff(`符号化のプロセスが共有メモリを読めません（${m.error}）`);
      }
      if (m.type === 'connect') {
        const o = outputs.find((x) => x.codec === m.codec);
        try {
          const conn = await o.connect();
          if (c.connected) c.send({ type: 'connect', id: m.id, url: conn.url, token: conn.token });
        } catch (e) {
          if (c.connected) c.send({ type: 'connect', id: m.id, error: e.message });
        }
      }
    });
    c.on('exit', (code, sig) => gone(sig || code));
  }

  return {
    start,
    /**
     * 重ね終えた絵（I420。出力の大きさ）を送る。data は呼び出しの後で書き換えてよい（共有メモリ: ここで書き込みを終える。
     * パイプ: ここで写しを取る）。data を書き換えることはない
     */
    capture(data) {
      const c = child;
      if (!c) { dropped += 1; return; }
      if (shm) { captureShm(c, data); return; }
      if (!c.stdin || !c.stdin.writable) { dropped += 1; return; }
      if (c.stdin.writableLength >= FRAME) {
        dropped += 1; // 前の 1 枚がまだ流れていない
        // 子が絵を受け取らないまま 5 秒たった: 子が固まっている。止めて起動し直す（完成映像を止めたままにしない）
        stuck(c);
        return;
      }
      stuckSince = 0;
      const b = free.pop() || Buffer.allocUnsafe(FRAME);
      b.set(data);
      fed += 1;
      c.stdin.write(b, () => { lastFlushAt = Date.now(); if (free.length < 4) free.push(b); });
    },
    /**
     * capture() が、戻るまでに data を使い終えて、写しも取らないか（＝共有メモリで渡しているか）。そのときは、呼び出し側は
     * 絵を写さずに、元の入れ物をそのまま渡してよい（mixer.mjs。16 §13.7）
     */
    direct: () => !!shm,
    stats: () => ({
      outputs: outputs.map((o) => ({ codec: o.codec, room: o.room, bitrate: o.bitrate, ...(state.find((s) => s.codec === o.codec) || {}) })),
      dropped, restarts, mode, transport: wantShm ? 'shm' : 'pipe',
    }),
    async stop() {
      stopped = true;
      clearInterval(watchTimer);
      clearTimeout(restartTimer);
      const c = child;
      child = null;
      if (c) {
        await new Promise((resolve) => {
          const t = setTimeout(() => { c.kill('SIGKILL'); resolve(); }, 3000);
          c.once('exit', () => { clearTimeout(t); resolve(); });
          c.kill('SIGTERM');
        });
      }
      closeShm(); // 共有メモリのファイルを閉じる（名前は作ったときに消してある。閉じれば、中身も消える）
    },
  };
}
