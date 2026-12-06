// この機械の GPU の状態（nvidia-smi）。LT のメトリクス画面へ報告する（doc/v2/07_media_servers.md §18.5）。
// 5 秒ごとに取り直して、最新の値を持っておく（取るのは別プロセス。合成の処理を待たせない）。nvidia-smi が無ければ何もしない。
import { execFile } from 'node:child_process';

const QUERY = 'name,utilization.gpu,utilization.encoder,utilization.decoder,memory.used,memory.total,temperature.gpu,encoder.stats.sessionCount';

/** nvidia-smi の 1 行（csv,noheader,nounits）→ 報告の形。読めなければ null */
export function parseSmiLine(line) {
  const v = String(line || '').split(',').map((x) => x.trim());
  if (v.length < 8) return null;
  const num = (x) => (/^-?\d+(\.\d+)?$/.test(x) ? Number(x) : null);
  const util = num(v[1]);
  if (util === null) return null;
  const out = { util };
  if (/^[\x20-\x7e]{1,64}$/.test(v[0])) out.name = v[0];
  const enc = num(v[2]); if (enc !== null) out.enc = enc;
  const dec = num(v[3]); if (dec !== null) out.dec = dec;
  const used = num(v[4]); const total = num(v[5]);
  if (used !== null && total !== null && total > 0) { out.memUsed = Math.round(used * 1048576); out.memTotal = Math.round(total * 1048576); }
  const temp = num(v[6]); if (temp !== null) out.temp = Math.round(temp);
  const ses = num(v[7]); if (ses !== null) out.sessions = Math.round(ses);
  return out;
}

/** @param {{intervalMs?: number, run?: Function}} [o] run は試験用（nvidia-smi の代わり） */
export function createGpuStats({ intervalMs = 5000, run = null } = {}) {
  let latest = null;
  let at = 0;
  let gone = false; // nvidia-smi が無い: 以後は試さない
  let timer = null;
  const exec = run || ((cb) => execFile('nvidia-smi', [`--query-gpu=${QUERY}`, '--format=csv,noheader,nounits'], { timeout: 4000 }, cb));
  function refresh() {
    if (gone) return;
    exec((err, out) => {
      if (err) { if (err.code === 'ENOENT') gone = true; latest = null; return; }
      latest = parseSmiLine(String(out).trim().split('\n')[0]);
      at = Date.now();
    });
  }
  return {
    start() { refresh(); timer = setInterval(refresh, intervalMs); if (timer.unref) timer.unref(); },
    stop() { clearInterval(timer); },
    /** 最新の値（15 秒より古ければ無し）。@returns {object|null} */
    sample: () => (latest && Date.now() - at < 15000 ? latest : null),
  };
}
