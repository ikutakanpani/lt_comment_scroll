'use strict';

// サーバの状態（メトリクス画面。サーバ管理 →「メトリクス」）。仕様: doc/v2/07_media_servers.md §18
//   LT サーバ: CPU（機械全体）・メモリ・接続数（Socket）を、このプロセスが OS から読む。
//   中継サーバ: 接続数（LiveKit の参加者の数）は LT が RoomService で数え、機械の CPU・メモリ・ネットワークは、
//               縮小変換プログラムが preview-jobs の要求に載せてくる報告（reportHost）を使う。
//   10 秒ごとに採り、直近 1 時間ぶんだけをメモリに持つ（DB には保存しない。再起動で消える）。
//   数だけを扱う（テナント名・利用者・IP は持たない）。

const fs = require('node:fs');
const nodeOs = require('node:os');

const STEP_MS = 10000;
const WINDOW_MS = 60 * 60 * 1000;
const HOST_STALE_MS = 15000;
const ROOMS_TIMEOUT_MS = 4000;

const round1 = (n) => Math.round(n * 10) / 10;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const between = (v, lo, hi) => isNum(v) && v >= lo && v <= hi;

/** 全部のコアの CPU 時間の合計と、そのうちの待ち（idle） */
function cpuTimes(osImpl) {
  let idle = 0;
  let total = 0;
  for (const c of osImpl.cpus()) {
    for (const v of Object.values(c.times)) total += v;
    idle += c.times.idle;
  }
  return { idle, total };
}

/** 機械のメモリ（バイト）。Linux は /proc/meminfo の MemAvailable（キャッシュを空きに数える）。読めなければ os の値 */
function readMemory(osImpl, readFile) {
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
  return { total: osImpl.totalmem(), available: osImpl.freemem() };
}

/** 同じ長さの配列で持つ時系列（古いものから捨てる） */
function createSeries(keys, size) {
  const t = [];
  const cols = Object.fromEntries(keys.map((k) => [k, []]));
  return {
    push(at, values) {
      t.push(Math.round(at / 1000));
      for (const k of keys) cols[k].push(isNum(values[k]) ? values[k] : null);
      if (t.length > size) {
        t.shift();
        for (const k of keys) cols[k].shift();
      }
    },
    toJSON: () => ({ t: [...t], ...Object.fromEntries(keys.map((k) => [k, [...cols[k]]])) }),
  };
}

/**
 * 縮小変換プログラムの報告を確かめる（範囲の外・形の違うものは、報告ごと捨てる）。
 * @returns {{cpu: number|null, cores: number|null, memTotal: number|null, memAvailable: number|null,
 *            rxBps: number|null, txBps: number|null, netIf: string|null}|null}
 */
function parseHostReport(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = { cpu: null, cores: null, memTotal: null, memAvailable: null, rxBps: null, txBps: null, netIf: null };
  const has = (k) => raw[k] !== undefined && raw[k] !== null;
  if (has('cpu')) {
    if (!between(raw.cpu, 0, 100)) return null;
    out.cpu = round1(raw.cpu);
  }
  if (has('cores')) {
    if (!Number.isInteger(raw.cores) || !between(raw.cores, 1, 4096)) return null;
    out.cores = raw.cores;
  }
  if (has('memTotal') || has('memAvailable')) {
    if (!between(raw.memTotal, 1, 2 ** 50) || !between(raw.memAvailable, 0, raw.memTotal)) return null;
    out.memTotal = Math.round(raw.memTotal);
    out.memAvailable = Math.round(raw.memAvailable);
  }
  for (const k of ['rxBps', 'txBps']) {
    if (!has(k)) continue;
    if (!between(raw[k], 0, 1e12)) return null;
    out[k] = Math.round(raw[k]);
  }
  if (has('netIf')) {
    if (typeof raw.netIf !== 'string' || !/^[A-Za-z0-9_.:@-]{1,32}$/.test(raw.netIf)) return null;
    out.netIf = raw.netIf;
  }
  if (out.cpu === null && out.memTotal === null && out.rxBps === null && out.txBps === null) return null;
  return out;
}

/**
 * 合成プログラム（サーバ合成。16）が載せてくる GPU の報告を確かめる（範囲の外・形の違うものは、報告ごと捨てる）。07 §18.5
 * @returns {{name: string|null, util: number, enc: number|null, dec: number|null, memUsed: number|null, memTotal: number|null,
 *            temp: number|null, sessions: number|null}|null}
 */
function parseGpuReport(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const has = (k) => raw[k] !== undefined && raw[k] !== null;
  if (!between(raw.util, 0, 100)) return null;
  const out = { name: null, util: round1(raw.util), enc: null, dec: null, memUsed: null, memTotal: null, temp: null, sessions: null };
  for (const k of ['enc', 'dec']) {
    if (!has(k)) continue;
    if (!between(raw[k], 0, 100)) return null;
    out[k] = round1(raw[k]);
  }
  if (has('memTotal') || has('memUsed')) {
    if (!between(raw.memTotal, 1, 2 ** 50) || !between(raw.memUsed, 0, raw.memTotal)) return null;
    out.memTotal = Math.round(raw.memTotal);
    out.memUsed = Math.round(raw.memUsed);
  }
  if (has('temp')) {
    if (!between(raw.temp, 0, 200)) return null;
    out.temp = Math.round(raw.temp);
  }
  if (has('sessions')) {
    if (!Number.isInteger(raw.sessions) || !between(raw.sessions, 0, 10000)) return null;
    out.sessions = raw.sessions;
  }
  if (has('name')) {
    if (typeof raw.name !== 'string' || !/^[\x20-\x7e]{1,64}$/.test(raw.name)) return null;
    out.name = raw.name;
  }
  return out;
}

const usedPct = (total, available) => (total > 0 ? round1(((total - available) / total) * 100) : null);
const settle = (promise, ms) => new Promise((resolve) => {
  const timer = setTimeout(() => resolve(null), ms);
  if (timer.unref) timer.unref();
  promise.then((v) => resolve(v), () => resolve(null)).finally(() => clearTimeout(timer));
});

/**
 * @param {{ registry: {list: () => object[]}, health?: (id: string) => {up: boolean|null, failures: number},
 *           liveCount?: (id: string) => number, countRooms?: (server: object) => Promise<{rooms: number, participants: number}>,
 *           connections?: () => {total: number, user: number, guest: number, device: number},
 *           os?: typeof nodeOs, proc?: NodeJS.Process, readFile?: (path: string) => string, now?: () => number,
 *           stepMs?: number, windowMs?: number, hostStaleMs?: number, roomsTimeoutMs?: number, log?: Console }} deps
 *   stepMs: 採る間隔（0 なら自動では採らない。試験が sample() を呼ぶ）
 */
function createMetrics({
  registry, health = () => ({ up: null, failures: 0 }), liveCount = () => 0, countRooms = null,
  connections = () => ({ total: 0, user: 0, guest: 0, device: 0 }),
  os: osImpl = nodeOs, proc = process, readFile = (p) => fs.readFileSync(p, 'utf8'), now = Date.now,
  stepMs = STEP_MS, windowMs = WINDOW_MS, hostStaleMs = HOST_STALE_MS, gpuStaleMs = 30000, roomsTimeoutMs = ROOMS_TIMEOUT_MS, log = console,
}) {
  const step = stepMs > 0 ? stepMs : STEP_MS;
  const size = Math.max(Math.round(windowMs / step), 1);
  const lt = { series: createSeries(['cpu', 'mem', 'conns'], size), current: null };
  /** @type {Map<string, {series: ReturnType<typeof createSeries>, host: {at: number, data: object}|null, current: object}>} */
  const servers = new Map();
  let prevCpu = cpuTimes(osImpl);
  let prevProc = { usage: proc.cpuUsage(), at: now() };
  let timer = null;
  let first = null;
  let sampling = null;

  const entry = (id) => {
    if (!servers.has(id)) {
      servers.set(id, { series: createSeries(['cpu', 'mem', 'rx', 'tx', 'conns', 'gpu', 'gpuEnc'], size), host: null, gpu: null, current: emptyServer() });
    }
    return servers.get(id);
  };
  const emptyServer = () => ({
    cpu: null, mem: null, memTotal: null, memAvailable: null, rx: null, tx: null, conns: null, rooms: null,
    gpu: null, gpuEnc: null, gpuDec: null, gpuMemUsed: null, gpuMemTotal: null, gpuTemp: null, gpuSessions: null,
  });

  function sampleLt(at) {
    const cpu = cpuTimes(osImpl);
    const dTotal = cpu.total - prevCpu.total;
    const cpuPct = dTotal > 0 ? round1(Math.min(Math.max(1 - (cpu.idle - prevCpu.idle) / dTotal, 0), 1) * 100) : null;
    prevCpu = cpu;
    const usage = proc.cpuUsage();
    const dMs = at - prevProc.at;
    const procCpu = dMs > 0 ? round1(((usage.user + usage.system) - (prevProc.usage.user + prevProc.usage.system)) / 1000 / dMs * 100) : null;
    prevProc = { usage, at };
    const mem = readMemory(osImpl, readFile);
    const c = connections();
    lt.current = {
      cpu: cpuPct,
      mem: usedPct(mem.total, mem.available),
      memTotal: mem.total,
      memAvailable: mem.available,
      cores: osImpl.cpus().length,
      load1: round1(osImpl.loadavg()[0]),
      procCpu: procCpu !== null && procCpu >= 0 ? procCpu : null,
      rss: proc.memoryUsage().rss,
      uptimeSec: Math.round(proc.uptime()),
      conns: { total: c.total, user: c.user, guest: c.guest, device: c.device },
    };
    lt.series.push(at, { cpu: lt.current.cpu, mem: lt.current.mem, conns: c.total });
  }

  async function sampleServers(at) {
    const list = registry.list();
    // 参加者の数は、Secret を持っていて止めていないサーバだけ聞く（1 台の遅れがほかを待たせないよう、並べて聞いて打ち切る）
    const counts = await Promise.all(list.map((s) => (countRooms && s.ready && s.status !== 'disabled'
      ? settle(Promise.resolve().then(() => countRooms(s)), roomsTimeoutMs) : Promise.resolve(null))));
    list.forEach((s, i) => {
      const e = entry(s.id);
      const host = e.host && at - e.host.at <= hostStaleMs ? e.host.data : null;
      const rooms = counts[i] && isNum(counts[i].participants) ? counts[i] : null;
      const gpu = e.gpu && at - e.gpu.at <= gpuStaleMs ? e.gpu.data : null; // GPU（合成プログラムの報告。07 §18.5）
      e.current = {
        gpu: gpu ? gpu.util : null,
        gpuEnc: gpu ? gpu.enc : null,
        gpuDec: gpu ? gpu.dec : null,
        gpuMemUsed: gpu ? gpu.memUsed : null,
        gpuMemTotal: gpu ? gpu.memTotal : null,
        gpuTemp: gpu ? gpu.temp : null,
        gpuSessions: gpu ? gpu.sessions : null,
        cpu: host ? host.cpu : null,
        mem: host && host.memTotal ? usedPct(host.memTotal, host.memAvailable) : null,
        memTotal: host ? host.memTotal : null,
        memAvailable: host ? host.memAvailable : null,
        rx: host ? host.rxBps : null,
        tx: host ? host.txBps : null,
        conns: rooms ? rooms.participants : null,
        rooms: rooms && isNum(rooms.rooms) ? rooms.rooms : null,
      };
      e.series.push(at, e.current);
    });
    for (const id of [...servers.keys()]) if (!list.some((s) => s.id === id)) servers.delete(id);
  }

  /** 1 回採る（前の回が終わっていなければ、その回を待つ） */
  function sample() {
    if (!sampling) {
      sampling = (async () => {
        const at = now();
        try {
          sampleLt(at);
        } catch (e) {
          log.error(`[metrics] LT サーバの状態を読めません: ${e.message}`);
        }
        try {
          await sampleServers(at);
        } catch (e) {
          log.error(`[metrics] 中継サーバの状態を採れません: ${e.message}`);
        }
      })().finally(() => { sampling = null; });
    }
    return sampling;
  }

  return {
    sample,
    /**
     * 縮小変換プログラムの報告を覚える（最新の 1 件）。台帳に無いサーバ・形の違う報告は捨てる。
     * @returns {boolean} 覚えたか
     */
    reportHost(serverId, raw) {
      const data = parseHostReport(raw);
      if (!data || !registry.list().some((s) => s.id === serverId)) return false;
      entry(serverId).host = { at: now(), data };
      return true;
    },
    /**
     * 合成プログラム（サーバ合成）の GPU の報告を覚える（最新の 1 件）。台帳に無いサーバ・形の違う報告は捨てる。
     * @returns {boolean} 覚えたか
     */
    reportGpu(serverId, raw) {
      const data = parseGpuReport(raw);
      if (!data || !registry.list().some((s) => s.id === serverId)) return false;
      entry(serverId).gpu = { at: now(), data };
      return true;
    },
    /** 画面へ返す形（GET /api/sys/metrics） */
    snapshot() {
      const at = now();
      return {
        now: at,
        stepSec: Math.round(step / 1000),
        windowSec: Math.round((size * step) / 1000),
        lt: { current: lt.current, series: lt.series.toJSON() },
        mediaServers: registry.list().map((s) => {
          const e = entry(s.id);
          const fresh = !!e.host && at - e.host.at <= hostStaleMs;
          return {
            id: s.id,
            name: s.name,
            status: s.status,
            up: health(s.id).up,
            live: liveCount(s.id),
            host: {
              reporting: fresh,
              lastAt: e.host ? e.host.at : null,
              cores: e.host ? e.host.data.cores : null,
              netIf: e.host ? e.host.data.netIf : null,
            },
            // GPU（報告があったサーバだけ。無ければ null＝画面に出さない）
            gpu: e.gpu ? { reporting: at - e.gpu.at <= gpuStaleMs, lastAt: e.gpu.at, name: e.gpu.data.name } : null,
            current: e.current,
            series: e.series.toJSON(),
          };
        }),
      };
    },
    /** 採り始める（起動の少し後に 1 回、以後は stepMs ごと） */
    start() {
      if (timer || stepMs <= 0) return;
      const run = () => sample().catch((e) => log.error(`[metrics] 採取に失敗: ${e.message}`));
      first = setTimeout(run, Math.min(2000, stepMs));
      timer = setInterval(run, stepMs);
      if (first.unref) first.unref();
      if (timer.unref) timer.unref();
    },
    stop() {
      if (first) clearTimeout(first);
      if (timer) clearInterval(timer);
      first = null;
      timer = null;
    },
  };
}

module.exports = { createMetrics, parseHostReport, parseGpuReport, STEP_MS, WINDOW_MS };
