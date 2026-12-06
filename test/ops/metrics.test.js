'use strict';

// サーバの状態（メトリクス画面）。仕様: doc/v2/07_media_servers.md §18
//   採取と保持（src/services/metrics.js）・縮小変換プログラムの報告（preview-transcoder/src/hoststats.mjs と poller.mjs）・
//   API（GET /api/sys/metrics の権限と中身）・画面（サーバ管理 →「メトリクス」）。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { createMetrics, parseHostReport } = require('../../src/services/metrics');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf } = require('../helpers/socket');
const { openPage, until, click } = require('../helpers/ui');

const authnFactory = () => new SoftAuthenticator();
const GIB = 2 ** 30;
const TRANSCODER = path.join(__dirname, '..', '..', 'preview-transcoder', 'src');
const load = (file) => import(pathToFileURL(path.join(TRANSCODER, file)).href);

/** 偽の OS（CPU 時間を試験が進める）。busy: 使った分、idle: 待った分（ms。全コアの合計） */
function fakeOs({ cores = 4, total = 8 * GIB, free = 6 * GIB } = {}) {
  const times = { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 };
  return {
    advance({ busy = 0, idle = 0 }) { times.user += busy; times.idle += idle; },
    cpus: () => Array.from({ length: cores }, () => ({ times: { ...times, user: times.user / cores, idle: times.idle / cores } })),
    totalmem: () => total,
    freemem: () => free,
    loadavg: () => [0.42, 0.3, 0.2],
  };
}
const meminfo = (totalKb, availKb) => `MemTotal:       ${totalKb} kB\nMemFree:          1000 kB\nMemAvailable:   ${availKb} kB\n`;
const fakeProc = () => {
  let cpu = 0;
  return { spend(us) { cpu += us; }, cpuUsage: () => ({ user: cpu, system: 0 }), memoryUsage: () => ({ rss: 123 * 2 ** 20 }), uptime: () => 3723 };
};

test('採取: LT サーバの CPU（差分）・メモリ（MemAvailable）・接続数と、直近の分だけ持つこと', async () => {
  const os = fakeOs();
  const proc = fakeProc();
  let at = 1_800_000_000_000;
  let conns = { total: 3, user: 2, guest: 1, device: 0 };
  const m = createMetrics({
    registry: { list: () => [] }, connections: () => conns, os, proc, now: () => at,
    readFile: () => meminfo(4_000_000, 1_000_000), stepMs: 0, windowMs: 30000, // 既定の 10 秒きざみで 3 点だけ持つ
  });
  assert.equal(m.snapshot().lt.current, null, '採る前は値なし');
  os.advance({ busy: 2500, idle: 7500 });
  proc.spend(500_000); // 0.5 秒の CPU 時間を 10 秒で使った = 5 %
  at += 10000;
  await m.sample();
  let s = m.snapshot();
  assert.deepEqual([s.stepSec, s.windowSec], [10, 30]);
  assert.equal(s.lt.current.cpu, 25);
  assert.equal(s.lt.current.mem, 75, '使用率 = (全体 − 空き) / 全体。空きは MemAvailable');
  assert.deepEqual([s.lt.current.memTotal, s.lt.current.memAvailable], [4_000_000 * 1024, 1_000_000 * 1024]);
  assert.deepEqual([s.lt.current.cores, s.lt.current.load1, s.lt.current.procCpu, s.lt.current.uptimeSec], [4, 0.4, 5, 3723]);
  assert.deepEqual(s.lt.current.conns, { total: 3, user: 2, guest: 1, device: 0 });
  assert.deepEqual(s.lt.series, { t: [1_800_000_010], cpu: [25], mem: [75], conns: [3] });
  // 4 回採ると、古い 1 点を捨てる
  for (const busy of [0, 10000, 5000]) {
    os.advance({ busy, idle: 10000 - busy });
    at += 10000;
    conns = { ...conns, total: conns.total + 1 };
    await m.sample();
  }
  s = m.snapshot();
  assert.deepEqual(s.lt.series.cpu, [0, 100, 50]);
  assert.deepEqual(s.lt.series.conns, [4, 5, 6]);
  assert.equal(s.lt.series.t.length, 3);
});

test('採取: /proc/meminfo が読めなければ OS の値を使う', async () => {
  const m = createMetrics({
    registry: { list: () => [] }, os: fakeOs({ total: 8 * GIB, free: 2 * GIB }), proc: fakeProc(), stepMs: 0,
    readFile: () => { throw new Error('ENOENT'); },
  });
  await m.sample();
  assert.equal(m.snapshot().lt.current.mem, 75);
});

test('採取: 中継サーバの接続数（参加者の数）と機械の報告。遅い・落ちているサーバはほかを待たせず、値なしで残す', async () => {
  let at = 1_800_000_000_000;
  let list = [
    { id: 'a', name: 'SFU-A', status: 'active', ready: true },
    { id: 'b', name: 'SFU-B', status: 'active', ready: true }, // 応答しない
    { id: 'c', name: 'SFU-C', status: 'disabled', ready: true }, // 停止: 聞かない
    { id: 'd', name: 'SFU-D', status: 'active', ready: false }, // Secret を復号できない: 聞かない
  ];
  const asked = [];
  const m = createMetrics({
    registry: { list: () => list }, os: fakeOs(), proc: fakeProc(), now: () => at, stepMs: 0, roomsTimeoutMs: 60,
    health: (id) => ({ up: id === 'a' ? true : null, failures: 0 }), liveCount: (id) => (id === 'a' ? 2 : 0),
    countRooms: (s) => {
      asked.push(s.id);
      if (s.id === 'b') return new Promise(() => {});
      return Promise.resolve({ rooms: 3, participants: 41 });
    },
  });
  assert.equal(m.reportHost('a', { cpu: 12.34, cores: 4, memTotal: 8 * GIB, memAvailable: 6 * GIB, rxBps: 1_000_000, txBps: 9_000_000, netIf: 'eth0' }), true);
  assert.equal(m.reportHost('zz', { cpu: 1 }), false, '台帳に無いサーバの報告は捨てる');
  assert.equal(m.reportHost('b', { cpu: 101 }), false, '範囲の外は捨てる');
  const started = Date.now();
  await m.sample();
  assert.ok(Date.now() - started < 1000, '応答しないサーバを待ち続けない');
  assert.deepEqual(asked.sort(), ['a', 'b']);
  let s = m.snapshot();
  const [a, b, c] = s.mediaServers;
  assert.deepEqual([a.name, a.status, a.up, a.live], ['SFU-A', 'active', true, 2]);
  assert.deepEqual(a.host, { reporting: true, lastAt: at, cores: 4, netIf: 'eth0' });
  assert.deepEqual(a.current, {
    cpu: 12.3, mem: 25, memTotal: 8 * GIB, memAvailable: 6 * GIB, rx: 1_000_000, tx: 9_000_000, conns: 41, rooms: 3,
    // GPU（合成プログラムの報告。§18.5）は、報告が無ければ値なし
    gpu: null, gpuEnc: null, gpuDec: null, gpuMemUsed: null, gpuMemTotal: null, gpuTemp: null, gpuSessions: null,
  });
  assert.equal(a.gpu, null);
  assert.deepEqual(b.current.conns, null);
  assert.deepEqual([b.host.reporting, b.host.lastAt, c.current.conns], [false, null, null]);
  // 報告が 15 秒より古くなったら「報告なし」。線は値なしで続ける
  at += 20000;
  await m.sample();
  s = m.snapshot();
  assert.equal(s.mediaServers[0].host.reporting, false);
  assert.equal(s.mediaServers[0].host.lastAt, at - 20000, '最後に届いた時刻は残す');
  assert.deepEqual(s.mediaServers[0].series.cpu, [12.3, null]);
  assert.deepEqual(s.mediaServers[0].series.conns, [41, 41]);
  // 台帳から消えたサーバの分は捨てる
  list = list.slice(1);
  await m.sample();
  assert.deepEqual(m.snapshot().mediaServers.map((x) => x.id), ['b', 'c', 'd']);
  assert.equal(m.reportHost('a', { cpu: 1 }), false);
});

test('報告の確かめ: 形・範囲の違うものは報告ごと捨てる', () => {
  assert.deepEqual(parseHostReport({ cpu: 50, cores: 2, memTotal: 100, memAvailable: 40, rxBps: 1.4, txBps: 2.6, netIf: 'ens192' }),
    { cpu: 50, cores: 2, memTotal: 100, memAvailable: 40, rxBps: 1, txBps: 3, netIf: 'ens192' });
  // 1 回目の報告（差分が無いので CPU・ネットワークが無い）
  assert.deepEqual(parseHostReport({ cores: 2, memTotal: 100, memAvailable: 40 }),
    { cpu: null, cores: 2, memTotal: 100, memAvailable: 40, rxBps: null, txBps: null, netIf: null });
  for (const bad of [
    null, 'x', [], {}, { cores: 4 }, { cpu: -1 }, { cpu: '5' }, { cpu: NaN }, { cpu: 5, cores: 0 }, { cpu: 5, cores: 1.5 },
    { memTotal: 100 }, { memTotal: 100, memAvailable: 101 }, { memTotal: 0, memAvailable: 0 }, { cpu: 5, rxBps: -1 },
    { cpu: 5, txBps: 1e13 }, { cpu: 5, netIf: '<script>' }, { cpu: 5, netIf: 'x'.repeat(33) }, { cpu: 5, netIf: 7 },
  ]) assert.equal(parseHostReport(bad), null, JSON.stringify(bad));
});

test('変換プログラム: この機械の状態（CPU の差分・メモリ・既定の経路のインターフェースの bps）', async () => {
  const { createHostStats } = await load('hoststats.mjs');
  const os = fakeOs({ cores: 2 });
  let at = 1000;
  const net = { eth0: [1000, 5000], lo: [9e9, 9e9], docker0: [7e6, 7e6] };
  const files = {
    '/proc/meminfo': () => meminfo(2_000_000, 500_000),
    '/proc/net/route': () => 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n'
      + 'docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n'
      + 'wlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0\n'
      + 'eth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0\n',
    '/proc/net/dev': () => 'Inter-|   Receive                                                |  Transmit\n'
      + ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n'
      + Object.entries(net).map(([n, [rx, tx]]) => `${n.padStart(6)}: ${rx} 10 0 0 0 0 0 0 ${tx} 10 0 0 0 0 0 0`).join('\n') + '\n',
  };
  const readFile = (p) => files[p]();
  const h = createHostStats({ os, readFile, now: () => at });
  // 1 回目: 差分が無いので CPU・ネットワークは無い
  assert.deepEqual(h.sample(), { cores: 2, memTotal: 2_000_000 * 1024, memAvailable: 500_000 * 1024, netIf: 'eth0' });
  os.advance({ busy: 600, idle: 1400 });
  net.eth0 = [1000 + 250_000, 5000 + 2_500_000]; // 2 秒で 250 kB と 2.5 MB
  at += 2000;
  assert.deepEqual(h.sample(), { cpu: 30, cores: 2, memTotal: 2_000_000 * 1024, memAvailable: 500_000 * 1024, rxBps: 1_000_000, txBps: 10_000_000, netIf: 'eth0' });
  // 数え直し（再起動など）で減ったら、その回は出さない
  net.eth0 = [10, 10];
  at += 2000;
  const reset = h.sample();
  assert.deepEqual([reset.rxBps, reset.txBps, reset.netIf], [undefined, undefined, 'eth0']);
  // 指定したインターフェース。無いものを指定したら、別のもので代えない
  const d = createHostStats({ os, readFile, now: () => at, netIf: 'docker0' });
  assert.equal(d.sample().netIf, 'docker0');
  assert.equal(createHostStats({ os, readFile, now: () => at, netIf: 'nope0' }).sample().netIf, undefined);
  // 既定の経路が無ければ、lo 以外の合計
  files['/proc/net/route'] = () => 'Iface\tDestination\n';
  const all = createHostStats({ os, readFile, now: () => at });
  all.sample();
  net.eth0 = [10 + 1000, 10];
  net.docker0 = [7e6 + 1000, 7e6];
  at += 1000;
  assert.deepEqual([all.sample().rxBps, all.sample().netIf], [16000, 'all']);
  // /proc が無い OS: メモリは OS の値、ネットワークは無し
  const bare = createHostStats({ os: fakeOs({ total: 8 * GIB, free: 2 * GIB }), readFile: () => { throw new Error('ENOENT'); }, now: () => at });
  assert.deepEqual(bare.sample(), { cores: 4, memTotal: 8 * GIB, memAvailable: 2 * GIB });
});

// ---------- API・画面（実際のサーバ）----------
let env;
let tA;
let ev;
let sa;
let admin;
let member;
const sockets = [];
const KEY = 'preview-key-of-vm1-0123456789';
const jobs = (key, body) => env.client().post('/api/livekit/preview-jobs', body, { csrf: false, headers: { authorization: `Bearer ${key}` } });

test.before(async () => {
  env = await startTestApp({ socket: true, mediaOpts: { countRooms: async () => ({ rooms: 2, participants: 17 }) } });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  sa = await newUser(env, authnFactory, { tenantId: tA, email: 'sa@example.com', nickname: 'サーバ管理者' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [sa.userId]);
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'ta@example.com', nickname: 'テナント管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  await env.su.query('UPDATE media_servers SET preview_key_hash = $2 WHERE id = $1',
    [env.mediaServerId, crypto.createHash('sha256').update(KEY).digest()]);
  await env.media.reload();
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

test('GET /api/sys/metrics: サーバ管理者だけ。テナント管理者・メンバー・未ログインには返さない', async () => {
  assert.equal((await env.client().get('/api/sys/metrics')).status, 401);
  assert.equal((await member.client.get('/api/sys/metrics')).status, 403);
  assert.equal((await admin.client.get('/api/sys/metrics')).status, 403);
  await env.metrics.sample();
  const res = await sa.client.get('/api/sys/metrics');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual([res.body.stepSec, res.body.windowSec], [10, 3600]);
  assert.ok(res.body.lt.current.memTotal > 0 && res.body.lt.current.cores >= 1);
  const [ms] = res.body.mediaServers;
  assert.deepEqual([ms.id, ms.status, ms.current.conns, ms.current.rooms, ms.host.reporting], [env.mediaServerId, 'active', 17, 2, false]);
  // 数だけ（テナント・利用者・接続先の URL・鍵を含めない）
  const text = JSON.stringify(res.body);
  for (const secret of ['Demo', 'demo', 'sa@example.com', 'サーバ管理者', 'wss://', 'apiKey', KEY]) assert.ok(!text.includes(secret), secret);
});

test('接続数: 開いている Socket を、利用者・ゲスト・デバイスに分けて数える', async () => {
  const before = env.socketAuth.connectionCounts();
  await socketOf(env, member.client, sockets);
  await socketOf(env, admin.client, sockets);
  await until(() => env.socketAuth.connectionCounts().total === before.total + 2, { msg: '接続' });
  await env.metrics.sample();
  const cur = (await sa.client.get('/api/sys/metrics')).body.lt.current.conns;
  assert.deepEqual(cur, { total: before.total + 2, user: before.user + 2, guest: before.guest, device: before.device });
});

test('変換プログラムの報告: 仕事を聞く要求に載せた機械の状態が、その中継サーバの値として出る', async () => {
  const { createPoller } = await load('poller.mjs');
  const { createHostStats } = await load('hoststats.mjs');
  const os = fakeOs({ cores: 8 });
  let at = Date.now();
  let rx = 0;
  const readFile = (p) => {
    if (p === '/proc/meminfo') return meminfo(16_000_000, 4_000_000);
    if (p === '/proc/net/route') return 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\neth0\t00000000\t01010101\t0003\t0\t0\t0\t00000000\n';
    return `h1\nh2\n  eth0: ${rx} 1 0 0 0 0 0 0 ${rx * 4} 1 0 0 0 0 0 0\n`;
  };
  const applied = [];
  const poller = createPoller({
    ltUrl: env.base, serviceKey: KEY, fetchImpl: fetch, hostStats: createHostStats({ os, readFile, now: () => at }),
    reconciler: { apply: async (b) => { applied.push(b); }, stopAll: async () => {} },
  });
  assert.equal(await poller.tick(), 2000, '1 回目（CPU・ネットワークの差分なし）も、仕事はふつうに返る');
  os.advance({ busy: 9000, idle: 1000 });
  rx = 500_000;
  at += 2000;
  await poller.tick();
  assert.equal(applied.length, 2);
  await env.metrics.sample();
  const ms = (await sa.client.get('/api/sys/metrics')).body.mediaServers[0];
  assert.deepEqual([ms.host.reporting, ms.host.cores, ms.host.netIf], [true, 8, 'eth0']);
  assert.deepEqual([ms.current.cpu, ms.current.mem, ms.current.rx, ms.current.tx], [90, 75, 2_000_000, 8_000_000]);
  assert.deepEqual([ms.series.cpu.at(-1), ms.series.rx.at(-1), ms.series.conns.at(-1)], [90, 2_000_000, 17]);

  // 形の違う報告は捨てる（仕事の応答はそのまま。前の値は残る）
  const bad = await jobs(KEY, { host: { cpu: 'たくさん', memTotal: -1 } });
  assert.equal(bad.status, 200);
  assert.ok(Array.isArray(bad.body.jobs));
  assert.equal((await sa.client.get('/api/sys/metrics')).body.mediaServers[0].host.cores, 8);
  // 古い変換プログラム（本文が {}）・知らないキー
  assert.equal((await jobs(KEY, {})).status, 200);
  assert.equal((await jobs('x'.repeat(40), { host: { cpu: 1 } })).status, 403);
  // 停止中の中継サーバの報告も受け取る（仕事は 503）
  await env.su.query("UPDATE media_servers SET status = 'disabled' WHERE id = $1", [env.mediaServerId]);
  await env.media.reload();
  assert.equal((await jobs(KEY, { host: { cpu: 33, cores: 2 } })).status, 503);
  await env.metrics.sample();
  const stopped = (await sa.client.get('/api/sys/metrics')).body.mediaServers[0];
  assert.deepEqual([stopped.status, stopped.current.cpu, stopped.current.conns], ['disabled', 33, null], '停止中のサーバには参加者の数を聞かない');
  await env.su.query("UPDATE media_servers SET status = 'active' WHERE id = $1", [env.mediaServerId]);
  await env.media.reload();
});

test('画面: サーバ管理 →「メトリクス」に、LT サーバと中継サーバの値と図が出る。表でも見られ、図の上に指を置くと値が出る', async () => {
  await jobs(KEY, { host: { cpu: 95.5, cores: 4, memTotal: 8 * GIB, memAvailable: 2 * GIB, rxBps: 1_500_000, txBps: 48_000_000, netIf: 'eth0' } });
  await env.metrics.sample();
  const page = await openPage(env, sa.client, '/sys#metrics', { html: 'sys.html', script: 'sys.js' });
  try {
    await until(() => page.$$('.mt-card').length === 2, { msg: 'カード' });
    const [lt, sfu] = page.$$('.mt-card');
    await until(() => page.$$('#s-tenants .arow').length === 1, { msg: 'ほかの区分の読み込み' });
    assert.equal(page.$('#s-msg').textContent, '', '誤りの知らせは出ていない');
    const tiles = (card) => [...card.querySelectorAll('.mt-tile')].map((t) => ({
      label: t.querySelector('.mt-label').textContent,
      value: t.querySelector('.mt-value').textContent,
      sub: t.querySelector('.mt-sub').textContent,
      lines: [...t.querySelectorAll('path.mt-line')].map((p) => p.getAttribute('d')),
    }));
    assert.equal(lt.querySelector('.mt-title').textContent, 'LT サーバ');
    const ltTiles = tiles(lt);
    assert.deepEqual(ltTiles.map((t) => t.label), ['CPU（機械全体）', 'メモリ', '接続数（開いている画面）']);
    assert.match(ltTiles[0].value, /^\d+\.\d %/);
    assert.match(ltTiles[2].sub, /^利用者 \d+・ゲスト \d+・デバイス \d+$/);
    assert.ok(ltTiles.every((t) => t.lines.length === 1 && t.lines[0].startsWith('M')), '線が描かれている');
    assert.match(lt.querySelector('.mt-note').textContent, /^稼働 .+LT のプロセス: CPU /);

    assert.match(sfu.querySelector('.mt-title').textContent, /^中継サーバ: .+使用中/);
    const s = tiles(sfu);
    assert.deepEqual(s.map((t) => t.label), ['CPU（機械全体）', 'メモリ', 'ネットワーク', '接続数（参加者）']);
    assert.equal(s[0].value, '95.5 %⚠ 高い', '90 % 以上は札を付ける');
    assert.deepEqual([s[0].sub, s[1].value, s[1].sub], ['4 コア', '75.0 %', '使用 6.0 GiB / 8.0 GiB']);
    assert.deepEqual([s[2].value, s[2].sub, s[2].lines.length], ['受信1.5 Mbps送信48.0 Mbps', 'インターフェース eth0', 2]);
    assert.deepEqual([s[3].value, s[3].sub], ['17', '部屋 2']);
    assert.equal(sfu.querySelector('.mt-note'), null, '中継サーバのカードに説明文は置かない');
    // 表でも見られる
    const head = [...sfu.querySelectorAll('.mt-table th')].map((th) => th.textContent);
    assert.deepEqual(head, ['時刻', 'CPU', 'メモリ', '受信', '送信', '接続数']);
    assert.ok(sfu.querySelectorAll('.mt-table tbody tr').length >= 1);
    // 図の上に指を置くと、その時刻の値を出す
    const plot = sfu.querySelectorAll('.mt-plot')[2];
    plot.dispatchEvent(new page.window.MouseEvent('pointermove', { clientX: 10, bubbles: true }));
    assert.match(plot.querySelector('.mt-tip').textContent, /^\d{1,2}:\d{2}:\d{2}　受信 .+・送信 .+$/);
    assert.ok(!plot.querySelector('.mt-tip').classList.contains('hidden'));
    plot.dispatchEvent(new page.window.MouseEvent('pointerleave'));
    assert.ok(plot.querySelector('.mt-tip').classList.contains('hidden'));
  } finally {
    page.close();
  }
});

test('画面: 機械の報告が無い中継サーバは、札の中に「報告なし」とだけ出す（説明文は出さない。接続数は出る）', async () => {
  // 別のアプリを立てず、報告を持たない中継サーバを足す
  await env.su.query(
    `INSERT INTO media_servers (name, ws_url, api_url, api_key, api_secret_enc)
     VALUES ('SFU-2', 'wss://sfu2.example.test', 'https://sfu2.example.test', 'key-sfu2', $1)`,
    [env.deps.cipher.encrypt('secret-of-sfu2-0123456789abcdef', 'media_server')],
  );
  await env.media.reload();
  await env.metrics.sample();
  const page = await openPage(env, sa.client, '/sys#metrics', { html: 'sys.html', script: 'sys.js' });
  try {
    await until(() => page.$$('.mt-card').length === 3, { msg: 'カード' });
    const card = page.$$('.mt-card').find((c) => c.querySelector('.mt-title').textContent.includes('SFU-2'));
    // ほかの区分の読み込みが終わるのを待つ（読み込みの途中で画面を閉じると、失敗の知らせのタイマーが残る）
    await until(() => page.$$('#s-tenants .arow').length === 1, { msg: 'ほかの区分の読み込み' });
    assert.equal(page.$('#s-msg').textContent, '', '誤りの知らせは出ていない');
    assert.equal(card.querySelector('.mt-note'), null, '説明文は出さない（札の中の「報告なし」だけ）');
    const values = [...card.querySelectorAll('.mt-tile')].map((t) => [t.querySelector('.mt-value').textContent, t.querySelector('.mt-sub').textContent]);
    assert.deepEqual(values, [['—', '報告なし'], ['—', '報告なし'], ['受信—送信—', '報告なし'], ['17', '部屋 2']]);
    // ほかの区分へ移ってから戻ると、すぐ読み直す（開いている間だけ読む）
    let calls = 0;
    const snapshot = env.metrics.snapshot;
    env.metrics.snapshot = () => { calls += 1; return snapshot(); };
    try {
      click(page, page.$('[data-tab="servers"]'));
      assert.ok(page.$('#tab-metrics').classList.contains('hidden'));
      assert.equal(calls, 0);
      click(page, page.$('[data-tab="metrics"]'));
      await until(() => calls === 1, { msg: '区分を開いたら読む' });
    } finally {
      env.metrics.snapshot = snapshot;
    }
  } finally {
    page.close();
  }
});
