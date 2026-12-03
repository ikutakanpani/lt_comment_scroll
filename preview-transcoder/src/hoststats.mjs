// この機械の状態（CPU・メモリ・ネットワーク）を読む。LT のメトリクス画面用に、仕事を聞く要求に載せて報告する。
// 仕様: doc/v2/07_media_servers.md §18.2
//   CPU・ネットワークは、前に読んだときからの差分（1 回目は出さない）。値が読めないものは載せない（null）。
//   Linux の /proc を読む。ほかの OS では、CPU とメモリ（os の値）だけになる。
import nodeOs from 'node:os';
import { readFileSync } from 'node:fs';

function cpuTimes(os) {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    for (const v of Object.values(c.times)) total += v;
    idle += c.times.idle;
  }
  return { idle, total };
}

function memory(os, readFile) {
  try {
    const text = readFile('/proc/meminfo');
    const kb = (name) => {
      const m = new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(text);
      return m ? Number(m[1]) * 1024 : null;
    };
    const total = kb('MemTotal');
    const available = kb('MemAvailable');
    if (total && available !== null && available <= total) return { total, available };
  } catch {
    // Linux でない・読めない
  }
  return { total: os.totalmem(), available: os.freemem() };
}

/** 既定の経路（0.0.0.0/0）を持つインターフェース。複数あればメトリックの小さい方。無ければ null */
function defaultRouteIf(readFile) {
  try {
    let best = null;
    for (const line of readFile('/proc/net/route').split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 8 || f[1] !== '00000000' || f[7] !== '00000000') continue;
      const metric = Number(f[6]) || 0;
      if (!best || metric < best.metric) best = { name: f[0], metric };
    }
    return best ? best.name : null;
  } catch {
    return null;
  }
}

/** インターフェースごとの受信・送信のバイト数（/proc/net/dev）。読めなければ null */
function netBytes(readFile) {
  try {
    const out = new Map();
    for (const line of readFile('/proc/net/dev').split('\n').slice(2)) {
      const i = line.indexOf(':');
      if (i < 0) continue;
      const f = line.slice(i + 1).trim().split(/\s+/).map(Number);
      if (f.length < 9 || !Number.isFinite(f[0]) || !Number.isFinite(f[8])) continue;
      out.set(line.slice(0, i).trim(), { rx: f[0], tx: f[8] });
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * @param {{ os?: typeof nodeOs, readFile?: (path: string) => string, now?: () => number, netIf?: string }} [opts]
 *   netIf: 数えるインターフェース（HOST_NET_IF。省くと既定の経路のもの。見つからなければ lo 以外の合計）
 */
export function createHostStats({ os = nodeOs, readFile = (p) => readFileSync(p, 'utf8'), now = () => Date.now(), netIf = '' } = {}) {
  let prevCpu = null;
  let prevNet = null; // { at, name, rx, tx }

  function readNet() {
    const all = netBytes(readFile);
    if (!all || !all.size) return null;
    const name = netIf || defaultRouteIf(readFile);
    if (name && all.has(name)) return { name, ...all.get(name) };
    if (netIf) return null; // 指定したものが無い: 別のもので代えない
    let rx = 0;
    let tx = 0;
    for (const [n, v] of all) {
      if (n === 'lo') continue;
      rx += v.rx;
      tx += v.tx;
    }
    return { name: 'all', rx, tx };
  }

  return {
    /** いまの状態（LT へ送る形）。@returns {{cpu?: number, cores: number, memTotal: number, memAvailable: number, rxBps?: number, txBps?: number, netIf?: string}} */
    sample() {
      const out = {};
      const cpu = cpuTimes(os);
      if (prevCpu) {
        const d = cpu.total - prevCpu.total;
        if (d > 0) out.cpu = Math.round(Math.min(Math.max(1 - (cpu.idle - prevCpu.idle) / d, 0), 1) * 1000) / 10;
      }
      prevCpu = cpu;
      out.cores = os.cpus().length;
      const mem = memory(os, readFile);
      out.memTotal = mem.total;
      out.memAvailable = mem.available;
      const at = now();
      const net = readNet();
      if (net) {
        const sec = prevNet ? (at - prevNet.at) / 1000 : 0;
        // 数え直し（再起動・インターフェースの作り直し）で減ったときと、数えるものが変わったときは出さない
        if (prevNet && prevNet.name === net.name && sec > 0 && net.rx >= prevNet.rx && net.tx >= prevNet.tx) {
          out.rxBps = Math.round(((net.rx - prevNet.rx) * 8) / sec);
          out.txBps = Math.round(((net.tx - prevNet.tx) * 8) / sec);
        }
        out.netIf = net.name;
        prevNet = { at, ...net };
      } else {
        prevNet = null;
      }
      return out;
    },
  };
}
