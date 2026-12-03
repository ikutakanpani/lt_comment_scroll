'use strict';

// 回数の制限を超えた操作を流し続ける接続を切る。2026-12-01 の点検（確かめで出た点）。
// 仕様: doc/v2/06_api_realtime.md §4.1、03_accounts_auth.md §13
//   接続ごとの制限（test/realtime/socket_limits.test.js）は、超えた分を RATE_LIMITED で断るだけだったので、
//   ゲスト 1 人が 1 本の接続から休みなく送り続けると、断る応答を返す処理だけで、ほかの全員の HTTP・Socket が
//   100 倍以上遅くなった。断った回数が 1 秒の間に上限（既定 100 回）を超えたら、session:ended
//   （reason: "rate_limited"）を送って切る。
//   制限の値は既定のまま（瞬間 40 回・以後 1 秒に 20 回・同時に 8 つ・断るのは 1 秒に 100 回まで）。
//   試験が時間に左右されないよう、接続ごとの制限の時計は試験が進める（realtimeOpts.now）。
//   切るときは、読むのをその場で止め、1 秒後に TCP の接続も閉じる（WebSocket の閉じる手順に応じない相手は、
//   そのままだと 30 秒のあいだ送り続けられ、サーバはそれを読み続けていた）。

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const crypto = require('node:crypto');
const { io: connect } = require('socket.io-client');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { ask, SID, GID } = require('../helpers/socket');
const { createGuestLink } = require('../../src/auth/guests');
const { errors } = require('../../src/http/errors');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
const BURST = 40; //   瞬間の回数（既定）
const PER_SEC = 20; // 以後 1 秒あたり（既定）
const KICK = 100; //   1 秒の間に断る回数の上限（既定）。これを超えたら切る

let env;
let tA;
let ev;
let m1;
let guest;
let clock = Date.now(); // 接続ごとの制限が見る時刻（試験が進める。進めなければ、回数は戻らない）

test.before(async () => {
  env = await startTestApp({ socket: true, realtimeOpts: { now: () => clock } });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1' });
  m1 = await newUser(env, authnFactory, { tenantId: tA, email: 'm1@example.com', nickname: 'メンバー1' });
  const { token } = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId });
  guest = env.client();
  const j = await guest.post(`/api/guest-links/${token}/join`, { nickname: 'ゲストさん', acceptTerms: true });
  assert.equal(j.status, 201, JSON.stringify(j.body));
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

/** 接続する。切られた理由（session:ended）は、取りこぼさないよう最初から待ち受ける。 */
function open(client) {
  const cookie = [[SID, client.cookie(SID)], [GID, client.cookie(GID)]].filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
  const socket = connect(env.base, { transports: ['websocket'], extraHeaders: { cookie, origin: ORIGIN }, reconnection: false, forceNew: true });
  sockets.push(socket);
  const state = { socket, reason: null };
  socket.on('session:ended', (p) => { state.reason = p && p.reason; });
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(state));
    socket.once('connect_error', (e) => reject(new Error(`接続できません: ${e.message}`)));
  });
}

/** 切られるのを待って、理由（session:ended の reason）を返す。ms 以内に切られなければ null。 */
async function endedReason(state, ms = 3000) {
  const until = Date.now() + ms;
  while (state.socket.connected && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
  return state.socket.connected ? null : state.reason;
}

const codeOf = (r) => (r.ok ? 'ok' : r.error.code);
const join = (state) => ask(state.socket, 'event:join', { eventId: ev.eventId });
/** 応答を待たずに n 回送る。返った応答は codes に入る。 */
function fire(state, n) {
  const codes = [];
  const bodies = [];
  for (let i = 0; i < n; i += 1) {
    state.socket.emit('event:join', { eventId: ev.eventId }, (r) => {
      codes.push(codeOf(r));
      bodies.push(r);
    });
  }
  return { codes, bodies };
}

test('1 本の Socket から大量に送り続けると、断る応答は上限まで。超えたら session:ended（rate_limited）を送って切る', async () => {
  const attacker = await open(guest);
  const tab = await open(guest); //    同じゲストの別のタブ
  const victim = await open(m1.client);
  assert.equal((await join(victim)).ok, true);

  const N = 2000;
  const sent = fire(attacker, N);
  assert.equal(await endedReason(attacker), 'rate_limited', '回数を超えて送り続けた接続が切られない');
  // 断る応答（RATE_LIMITED）を返すのは上限（100 回）まで。その先は応答を作らずに切る（断る処理を負荷にしない）
  const limited = sent.bodies.filter((r) => !r.ok);
  assert.equal(limited.length, KICK);
  assert.ok(sent.codes.filter((c) => c === 'ok').length <= BURST);
  assert.ok(sent.codes.length < N);
  // 断る応答は、ふつうの RATE_LIMITED と同じ形・同じ文
  assert.deepEqual(limited[0], { error: { code: 'RATE_LIMITED', message: errors.rateLimited(1).message } });
  assert.deepEqual(limited[KICK - 1], limited[0]);

  // 切るのはその接続だけ。同じゲストの別のタブ・ほかの人はそのまま
  assert.equal(tab.socket.connected, true);
  assert.equal(tab.reason, null);
  assert.equal((await join(tab)).ok, true);
  assert.equal(victim.socket.connected, true);
  assert.equal((await join(victim)).ok, true);
  // つなぎ直せば、また使える（画面は切断を受けて 1〜2 秒後につなぎ直す）
  const again = await open(guest);
  assert.equal((await join(again)).ok, true);
});

test('ふつうの速さ（瞬間 40 回を使い切り、1 秒に 20 回を少し超える）では、RATE_LIMITED を返すだけで切らない', async () => {
  const s = await open(m1.client);
  // 瞬間: 続けて 60 回（40 回が通り、20 回は断る）
  const first = [];
  for (let i = 0; i < 60; i += 1) first.push(codeOf(await join(s)));
  assert.deepEqual(first, [...Array(BURST).fill('ok'), ...Array(20).fill('RATE_LIMITED')]);

  // 以後 20 秒のあいだ、1 秒に 30 回（20 回ほどが通り、10 回ほどは断る）。断った回数は合わせて 100 回を超えるが、
  // 1 秒の間には 100 回に届かないので切らない
  const codes = [];
  for (let sec = 0; sec < 20; sec += 1) {
    for (let i = 0; i < 30; i += 1) {
      clock += 1000 / 30;
      codes.push(codeOf(await join(s)));
    }
  }
  const ok = codes.filter((c) => c === 'ok').length;
  const limited = codes.filter((c) => c === 'RATE_LIMITED').length;
  assert.equal(ok + limited, 600);
  assert.ok(ok >= 20 * PER_SEC - 2 && ok <= 20 * PER_SEC + 2, `通った回数: ${ok}`);
  assert.ok(limited + 20 > KICK, `断った回数: ${limited}`);
  assert.equal(s.socket.connected, true);
  assert.equal(s.reason, null);
});

test('切るのは、1 秒の間に断った回数が上限を超えたとき（ちょうど上限まで・次の 1 秒は切らない）', async () => {
  const s = await open(m1.client);
  for (let i = 0; i < BURST; i += 1) assert.equal((await join(s)).ok, true);
  // ちょうど上限（100 回）まで断られても切らない
  for (let i = 0; i < KICK; i += 1) assert.equal(codeOf(await join(s)), 'RATE_LIMITED');
  assert.equal(s.socket.connected, true);
  // 1 秒たてば数え直す（その 1 秒で戻った 20 回が通り、また 100 回まで断る）
  clock += 1000;
  for (let i = 0; i < PER_SEC; i += 1) assert.equal((await join(s)).ok, true);
  for (let i = 0; i < KICK; i += 1) assert.equal(codeOf(await join(s)), 'RATE_LIMITED');
  assert.equal(s.socket.connected, true);
  assert.equal(s.reason, null);
  // 同じ 1 秒の間の 101 回目で切る（応答は返さない）
  const last = fire(s, 1);
  assert.equal(await endedReason(s), 'rate_limited');
  assert.deepEqual(last.codes, []);
});

/** WebSocket の 1 フレーム（クライアント → サーバ。文字列）。 */
function wsFrame(text) {
  const body = Buffer.from(text);
  assert.ok(body.length < 126);
  const mask = crypto.randomBytes(4);
  for (let i = 0; i < body.length; i += 1) body[i] ^= mask[i % 4];
  return Buffer.concat([Buffer.from([0x81, 0x80 | body.length]), mask, body]);
}

/**
 * 生の TCP で Socket.IO（WebSocket）につなぐ。サーバからの閉じる合図（close フレーム）には応じない
 * （行儀のよくないクライアントのまね）。
 * @returns {Promise<{sock: import('node:net').Socket, received: () => string, closed: Promise<void>}>}
 */
function openRaw(client) {
  const u = new URL(env.base);
  const sock = net.connect(Number(u.port), u.hostname);
  let got = Buffer.alloc(0);
  sock.on('data', (d) => { got = Buffer.concat([got, d]); });
  sock.on('error', () => {});
  const closed = new Promise((resolve) => { sock.once('close', resolve); });
  const received = () => got.toString('latin1');
  const until = async (needle) => {
    const end = Date.now() + 3000;
    while (!received().includes(needle)) {
      assert.ok(Date.now() < end, `サーバから ${needle} が届きません`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  return new Promise((resolve, reject) => {
    sock.once('error', reject);
    sock.once('connect', async () => {
      try {
        sock.write([
          'GET /socket.io/?EIO=4&transport=websocket HTTP/1.1', `Host: ${u.host}`, 'Upgrade: websocket', 'Connection: Upgrade',
          `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`, 'Sec-WebSocket-Version: 13', `Origin: ${ORIGIN}`,
          `Cookie: ${GID}=${client.cookie(GID)}`, '', '',
        ].join('\r\n'));
        await until('"sid"'); //    Engine.IO の open
        sock.write(wsFrame('40')); // Socket.IO の接続（名前空間 /）
        await until('40{'); //      その応答
        resolve({ sock, received, closed });
      } catch (e) {
        reject(e);
      }
    });
  });
}

test('切った接続は、相手が閉じる手順に応じなくても、読むのを止めて 1 秒ほどで TCP ごと閉じる', async () => {
  const raw = await openRaw(guest);
  const one = wsFrame(`421["event:join",{"eventId":"${ev.eventId}"}]`);
  raw.sock.write(Buffer.concat(Array(BURST + KICK + 1).fill(one)));
  // 切る前に理由が届く
  const end = Date.now() + 3000;
  while (!raw.received().includes('"rate_limited"') && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  assert.ok(raw.received().includes('["session:ended",{"reason":"rate_limited"}]'), '回数を超えて送り続けた接続に、切る理由が届かない');
  // 閉じる合図に応じず、送り続ける。サーバが TCP を閉じる（ws の既定のままだと、30 秒は開いたままになる）
  const more = Buffer.concat(Array(500).fill(one));
  const pump = setInterval(() => { if (!raw.sock.destroyed) raw.sock.write(more); }, 20);
  try {
    const t0 = Date.now();
    const got = await Promise.race([raw.closed.then(() => 'closed'), new Promise((r) => setTimeout(() => r('open'), 5000))]);
    assert.equal(got, 'closed', '切った後も TCP の接続が開いたまま');
    assert.ok(Date.now() - t0 < 4000);
  } finally {
    clearInterval(pump);
    raw.sock.destroy();
  }
  // ほかの接続は使える
  const other = await open(m1.client);
  assert.equal((await join(other)).ok, true);
});
