// 符号化と送出の子プロセス（encoder-worker.mjs）の親側。仕様: doc/v2/15_server_compose_test.md §5.1
//
// 重ね終えた絵を子へ渡す（パイプ）。子が追いつかないときは、溜めずに捨てる（遅延を積まない）。子が落ちたら起動し直す。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'encoder-worker.mjs');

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
 */
export function createEncoder({
  video, outputs, mode = 'auto', source = 'camera', padSec = 0, padKbps = 0, padKeep = false, log = () => {},
  notLiveKillMs = 60000, stallKillMs = 10000, stallMinFrames = 5, watchMs = 1000, restartMs = 2000, spawnImpl = spawn,
}) {
  const FRAME = video.width * video.height + 2 * ((video.width >> 1) * (video.height >> 1));
  const free = [];
  let child = null;
  let stopped = false;
  let dropped = 0;
  let restarts = 0;
  let fed = 0; // 子へ渡した枚数（捨てた分は数えない）
  let lastFlushAt = Date.now(); // 子が最後に絵を受け取り終えた時刻
  let stuckSince = 0;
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

  function start() {
    if (stopped) return;
    if (!watchTimer) {
      watchTimer = setInterval(watchChild, watchMs);
      if (watchTimer.unref) watchTimer.unref();
    }
    const env = { ...process.env, ENCODER_CONFIG: JSON.stringify({ video, source, padSec, padKbps, padKeep, outputs: outputs.map((o) => ({ codec: o.codec, bitrate: o.bitrate, room_name: o.room })) }) };
    if (mode === 'sw') env.LK_DISABLE_NVDEC = '1'; // この部品では、これで符号化もソフトウェアになる
    else delete env.LK_DISABLE_NVDEC;
    let c;
    try {
      c = spawnImpl(process.execPath, [WORKER], { env, stdio: ['pipe', 'inherit', 'inherit', 'ipc'] });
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
      if (child === c) child = null;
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
    /** 重ね終えた絵（I420）を送る。data は呼び出しの後で書き換えてよい（ここで写しを取る） */
    capture(data) {
      const c = child;
      if (!c || !c.stdin || !c.stdin.writable) { dropped += 1; return; }
      if (c.stdin.writableLength >= FRAME) {
        dropped += 1; // 前の 1 枚がまだ流れていない
        // 子が絵を受け取らないまま 5 秒たった: 子が固まっている。止めて起動し直す（完成映像を止めたままにしない）
        const t = Date.now();
        if (!stuckSince) stuckSince = t;
        if (t - lastFlushAt > 5000 && t - stuckSince > 5000) {
          stuckSince = 0;
          lastFlushAt = t;
          log('符号化のプロセスが絵を受け取りません。止めて起動し直します');
          try { c.kill('SIGKILL'); } catch (e) { /* もう居ない */ }
        }
        return;
      }
      stuckSince = 0;
      const b = free.pop() || Buffer.allocUnsafe(FRAME);
      b.set(data);
      fed += 1;
      c.stdin.write(b, () => { lastFlushAt = Date.now(); if (free.length < 4) free.push(b); });
    },
    stats: () => ({
      outputs: outputs.map((o) => ({ codec: o.codec, room: o.room, bitrate: o.bitrate, ...(state.find((s) => s.codec === o.codec) || {}) })),
      dropped, restarts, mode,
    }),
    async stop() {
      stopped = true;
      clearInterval(watchTimer);
      clearTimeout(restartTimer);
      const c = child;
      child = null;
      if (!c) return;
      await new Promise((resolve) => {
        const t = setTimeout(() => { c.kill('SIGKILL'); resolve(); }, 3000);
        c.once('exit', () => { clearTimeout(t); resolve(); });
        c.kill('SIGTERM');
      });
    },
  };
}
