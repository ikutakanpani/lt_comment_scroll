'use strict';

// Socket.IO の接続時の認証と、失効・権限の変更での切断。仕様: doc/v2/03_accounts_auth.md §10・§13、04 §5・§7
//   接続時: Origin が自オリジンか → Cookie からログイン（__Host-ltcs_sid）・ゲスト（__Host-ltcs_gid）・
//           キオスクのデバイスのセッション（__Host-ltcs_did。W8）を引く。どれも無ければ接続させない。
//           主体（所属・ロール）は接続時に 1 回読み、socket.data に置く（入室・操作の判定に使う）。
//   切断:   bus の知らせで、該当する接続を切る（クライアントは再接続して権限を取り直す）。
//             sessions.revoked {userId, tokenHashes} … そのセッションの接続（all: true ならその利用者の全接続）
//             membership.changed・roles.changed {tenantId, userId} … その利用者の全接続
//             user.deleted・user.disabled {userId} … その利用者の全接続
//             guests.revoked {guestIds} … そのゲストの接続（参加の期限 guests.expires_at が来たときも、その接続を切る）
//             tenant.suspended・tenant.deleted {tenantId} … そのテナントに所属する利用者・そのテナントのゲスト・デバイスの接続
//             device.changed {deviceId} … そのデバイスの接続（キー・割当・無効化。08 §6・§7）
//           CLI など別のプロセスからの知らせは services/busBridge.js が bus へ流す。
//   照合:   知らせだけに頼らず、開いている接続を DB と照合して切る（2026-12-01 の点検）。
//             ・つながった直後: 切断の台帳に載せてから、主体をもう一度 DB で確かめる。接続時の認証は DB を読んでから
//               台帳に載るまでに間があり、その間に届いた知らせ（「すべての端末からログアウト」など）はこの接続に届かない。
//               盗んだ Cookie で接続を開き続ければ、その間に入って失効の後も残れた。確かめ終わるまで、操作は待たせる
//               （socket.data.verified。realtime/index.js の handle）。
//             ・一定の間隔（既定 60 秒。opts.recheckMs）: 全部の接続をまとめて照合する。知らせの取りこぼし
//               （LISTEN の切れ目）と、知らせの無い変化＝期限切れ（利用者のセッションの無操作 30 日・最長 90 日、
//               デバイスのセッションの 24 時間、後から短くされたゲストの期限）を塞ぐ。問い合わせは、接続の数によらず
//               主体の種類（利用者・ゲスト・デバイス）ごとに 1 回。
//             見るもの: セッション・ゲスト・デバイスのセッションの失効と期限、利用者・デバイスの停止、テナントの停止、
//             所属・ロール・キオスクの割当が接続時と同じか。違えば、知らせで切るときと同じ理由で切る（画面はつなぎ直して
//             権限を読み直す）。理由の追加: session_expired・device_session_expired・recheck_failed（直後の照合に失敗）。
//   上限:   1 つの主体（利用者・ゲスト・デバイス）が同時に開ける接続は opts.maxPerPrincipal（既定 30）まで。超えた接続は
//           TOO_MANY_CONNECTIONS で断る（同時に開いて抜けた分は、つながった後に too_many_connections で切る）。
//           会場の Wi-Fi は全員が同じ IP になるので、IP ごとの上限は付けない。

const { NAMES, parseCookies } = require('../auth/cookies');
const { findSession } = require('../auth/sessions');
const { findGuestSession } = require('../auth/guests');
const { findDeviceSession } = require('../auth/deviceKeys');
const { loadPrincipal, guestPrincipal, devicePrincipal } = require('../authz/resolve');
const { authorize } = require('../authz/authorize');

const add = (map, key, socket) => {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(socket);
};
const remove = (map, key, socket) => {
  const set = map.get(key);
  if (!set) return;
  set.delete(socket);
  if (!set.size) map.delete(key);
};

// setTimeout の上限（約 24.8 日）を超える先でも、その時刻に 1 回だけ呼ぶ。プロセスの終了は妨げない
const MAX_TIMER_MS = 2 ** 31 - 1;
function runAt(at, fn) {
  let timer = null;
  const arm = () => {
    const ms = at - Date.now();
    timer = setTimeout(ms > MAX_TIMER_MS ? arm : fn, Math.max(0, Math.min(ms, MAX_TIMER_MS)));
    if (timer.unref) timer.unref();
  };
  arm();
  return { cancel: () => clearTimeout(timer) };
}

// 接続時の主体と、いまの DB の中身を比べるための文字列（並びによらない）
const cell = (v) => (v === null || v === undefined ? '' : String(v));
const printOf = (rows) => rows.map((row) => row.map(cell).join('|')).sort().join(',');
const assignmentPrint = (a) => (a ? [a.eventId, a.trackId, a.programId, a.mode, a.displayMode].map(cell).join('|') : '');

// 照合の問い合わせ（主体の種類ごとに 1 回。条件は接続時の findSession・findGuestSession・findDeviceSession と同じ。
// 切る理由を分けたいので、WHERE で落とさずに列で返す）
const USERS_SQL = `
  SELECT s.token_hash, s.revoked_at IS NOT NULL AS revoked, s.expires_at <= now() AS expired,
         u.status AS user_status, u.is_server_admin,
         (SELECT COALESCE(json_agg(json_build_array(m.tenant_id, m.status, t.status)), '[]'::json)
            FROM tenant_memberships m JOIN tenants t ON t.id = m.tenant_id WHERE m.user_id = u.id) AS memberships,
         (SELECT COALESCE(json_agg(json_build_array(r.tenant_id, r.role, r.event_id, r.track_id, r.program_id)), '[]'::json)
            FROM role_assignments r WHERE r.user_id = u.id) AS roles
    FROM sessions s JOIN users u ON u.id = s.user_id
   WHERE s.token_hash = ANY($1::bytea[])`;
const GUESTS_SQL = `
  SELECT g.id, g.revoked_at IS NOT NULL AS revoked, g.expires_at <= now() AS expired, t.status AS tenant_status
    FROM guests g JOIN tenants t ON t.id = g.tenant_id
   WHERE g.id = ANY($1::uuid[])`;
const DEVICES_SQL = `
  SELECT s.token_hash, s.revoked_at IS NOT NULL AS revoked, s.expires_at <= now() AS expired,
         d.status, d.kind, t.status AS tenant_status, a.event_id, a.track_id, a.program_id, a.mode, a.display_mode
    FROM device_sessions s JOIN devices d ON d.id = s.device_id JOIN tenants t ON t.id = d.tenant_id
    LEFT JOIN device_output_assignments a ON a.device_id = d.id
   WHERE s.token_hash = ANY($1::bytea[])`;

const b64 = (buf) => Buffer.from(buf).toString('base64');

/**
 * @param {import('socket.io').Server} io
 * @param {{ pools: {system: import('pg').Pool}, bus: import('node:events').EventEmitter,
 *           csrf: { isSameOrigin: (headers: object) => boolean }, log?: Console,
 *           opts?: { recheckMs?: number, maxPerPrincipal?: number } }} deps
 *   opts.recheckMs: 開いている接続を照合する間隔（ms。既定 60000。0 以下で定期の照合を止める）。
 *   opts.maxPerPrincipal: 1 つの主体が同時に開ける接続の数（既定 30）。
 */
function attachSocketAuth(io, { pools, bus, csrf, log = console, opts = {} }) {
  const recheckMs = opts.recheckMs ?? 60000;
  const maxPerPrincipal = Math.max(opts.maxPerPrincipal ?? 30, 1);
  const sq = (text, params) => pools.system.query(text, params);
  const bySession = new Map(); // base64(tokenHash) → Set<socket>
  const byUser = new Map(); // userId → Set<socket>
  const byGuest = new Map(); // guestId → Set<socket>
  const byDevice = new Map(); // deviceId → Set<socket>
  const byTenant = new Map(); // tenantId → Set<socket>（所属（状態を問わない）・ゲストのテナント）

  io.use(async (socket, next) => {
    try {
      const headers = socket.handshake.headers || {};
      if (!csrf.isSameOrigin(headers)) return next(new Error('FORBIDDEN_ORIGIN'));
      const cookies = parseCookies(headers.cookie);
      const auth = cookies[NAMES.session] ? await findSession(pools.system, cookies[NAMES.session]) : null;
      const guest = cookies[NAMES.guest] ? await findGuestSession(pools.system, cookies[NAMES.guest]) : null;
      const device = cookies[NAMES.device] ? await findDeviceSession(pools.system, cookies[NAMES.device]) : null;
      if (!auth && !guest && !device) return next(new Error('UNAUTHENTICATED'));
      // 主体ごとの接続の数の上限（所属・ロールを読む前に断る）
      if (countOf({ auth, guest, device }) >= maxPerPrincipal) return next(new Error('TOO_MANY_CONNECTIONS'));
      const principals = [];
      if (auth) principals.push(await loadPrincipal(sq, auth.user));
      if (guest) principals.push(guestPrincipal(guest));
      if (device) principals.push(devicePrincipal(device));
      socket.data.auth = auth;
      socket.data.guest = guest;
      socket.data.device = device;
      socket.data.principals = principals;
      const tenants = new Set();
      if (auth) for (const tenantId of principals[0].memberships.keys()) tenants.add(tenantId);
      if (guest) tenants.add(guest.tenantId);
      if (device) tenants.add(device.tenantId);
      socket.data.kickTenants = tenants;
      // 照合で比べる、接続時の主体の控え（tenants＝所属するテナントの状態は、最初の照合で控える）
      socket.data.snapshot = {
        user: auth ? {
          admin: principals[0].isServerAdmin,
          memberships: printOf([...principals[0].memberships]),
          roles: printOf(principals[0].roles.map((r) => [r.tenantId, r.role, r.eventId, r.trackId, r.programId])),
          tenants: null,
        } : null,
        device: device ? assignmentPrint(device.assignment) : null,
      };
      return next();
    } catch (e) {
      log.error(`[socket] 接続時の認証に失敗: ${e.message}`);
      return next(new Error('INTERNAL'));
    }
  });

  // 切断の対象の台帳に載せるのは、接続が成り立ってから（認証の途中でクライアントが切れると、その接続には
  // 'disconnect' が来ないので、ミドルウェアで載せると台帳に残り続ける）
  io.on('connection', (socket) => {
    const { auth, guest, device } = socket.data;
    const tenants = socket.data.kickTenants || new Set();
    let expiry = null;
    socket.on('disconnect', () => {
      if (expiry) expiry.cancel();
      if (auth) {
        remove(bySession, auth.session.tokenHash.toString('base64'), socket);
        remove(byUser, auth.user.id, socket);
      }
      if (guest) remove(byGuest, guest.id, socket);
      if (device) remove(byDevice, device.deviceId, socket);
      for (const tenantId of tenants) remove(byTenant, tenantId, socket);
    });
    if (auth) {
      add(bySession, auth.session.tokenHash.toString('base64'), socket);
      add(byUser, auth.user.id, socket);
    }
    if (guest) add(byGuest, guest.id, socket);
    if (device) add(byDevice, device.deviceId, socket);
    for (const tenantId of tenants) add(byTenant, tenantId, socket);
    // 同時に開いた接続は、認証の途中では数えられない。台帳に載せた後にもう一度数えて、超えた分を切る
    // （切断は理由を送り終えてから成り立つので、それまでに届いた操作は verified = false で断る）
    if (countOf({ auth, guest, device }) > maxPerPrincipal) {
      socket.data.verified = Promise.resolve(false);
      kick(new Set([socket]), 'too_many_connections');
      return;
    }
    // ゲストは参加の期限（guests.expires_at。既定は大会の終わり）で、開いている接続も切る（04 §4.5。HTTP は期限で 401）
    if (guest && guest.expiresAt) expiry = runAt(new Date(guest.expiresAt).getTime(), () => kick(new Set([socket]), 'guest_expired'));
    // 台帳に載せた（以後の知らせは届く）ので、ここで主体をもう一度確かめる。認証の途中に届いた失効・権限の変更を
    // 取りこぼさない（2026-12-01 の点検）。確かめられなければ切る（画面はつなぎ直す）。結果は操作の入口が待つ
    socket.data.verified = recheck([socket]).then(
      () => socket.connected,
      (e) => {
        log.error(`[socket] つながった直後の照合に失敗: ${e.message}`);
        kick(new Set([socket]), 'recheck_failed');
        return false;
      },
    );
  });

  /** その主体（利用者・ゲスト・デバイスのうち最も多いもの）で、いま台帳に載っている接続の数。 */
  function countOf({ auth, guest, device }) {
    const size = (map, key) => (map.get(key) || { size: 0 }).size;
    return Math.max(
      auth ? size(byUser, auth.user.id) : 0,
      guest ? size(byGuest, guest.id) : 0,
      device ? size(byDevice, device.deviceId) : 0,
    );
  }

  /** 利用者の接続を切る理由（切らなければ null）。row は USERS_SQL の行（無ければセッションが消えている）。 */
  function userReason(socket, row) {
    if (!row || row.revoked) return 'session_revoked';
    if (row.expired) return 'session_expired';
    if (row.user_status !== 'active') return 'user_disabled';
    const snap = socket.data.snapshot.user;
    if (row.prints.memberships !== snap.memberships) return 'membership_changed';
    if (!!row.is_server_admin !== snap.admin || row.prints.roles !== snap.roles) return 'roles_changed';
    // テナントの停止: 前の照合では有効だったテナントが、有効でなくなった（停止中のテナントのメンバーも接続はできるので、
    // 「いま停止中か」ではなく変わり目で切る。知らせ tenant.suspended と同じ）
    const before = snap.tenants;
    snap.tenants = row.prints.tenants;
    if (before) {
      for (const [tenantId, status] of row.prints.tenants) {
        if (before.get(tenantId) === 'active' && status !== 'active') return 'tenant_suspended';
      }
    }
    return null;
  }
  const guestReason = (row) => {
    if (!row || row.revoked) return 'guest_revoked';
    if (row.expired) return 'guest_expired';
    return row.tenant_status === 'active' ? null : 'tenant_suspended';
  };
  function deviceReason(socket, row) {
    if (!row || row.revoked) return 'device_changed';
    if (row.expired) return 'device_session_expired';
    if (row.tenant_status !== 'active') return 'tenant_suspended';
    if (row.status !== 'active' || row.kind !== 'kiosk') return 'device_changed';
    const now = row.event_id
      ? assignmentPrint({ eventId: row.event_id, trackId: row.track_id, programId: row.program_id, mode: row.mode, displayMode: row.display_mode })
      : '';
    return now === socket.data.snapshot.device ? null : 'device_changed';
  }

  /**
   * 接続をまとめて DB と照合し、接続時と違うものを切る。問い合わせは主体の種類ごとに 1 回（順に。プールを塞がない）。
   * @param {import('socket.io').Socket[]} list
   * @returns {Promise<{checked: number, kicked: number, queries: number}>}
   */
  async function recheck(list) {
    const sessions = new Map(); // base64(tokenHash) → Buffer
    const guests = new Set();
    const devices = new Map(); // base64(tokenHash) → Buffer
    for (const s of list) {
      const { auth, guest, device } = s.data;
      if (auth) sessions.set(b64(auth.session.tokenHash), auth.session.tokenHash);
      if (guest) guests.add(guest.id);
      if (device) devices.set(b64(device.tokenHash), device.tokenHash);
    }
    const stale = new Map(); // socket → 理由（最初に見つけたもの）
    const mark = (socket, reason) => {
      if (reason && !stale.has(socket)) stale.set(socket, reason);
    };
    let queries = 0;
    // 後ろの問い合わせが失敗しても、それまでに見つけた分は切る（テナントの停止は変わり目で見るので、
    // 切らずに抜けると次の回では見つからない。2026-12-01 の点検）
    try {
      if (sessions.size) {
        queries += 1;
        const rows = new Map();
        for (const row of (await sq(USERS_SQL, [[...sessions.values()]])).rows) {
          row.prints = {
            memberships: printOf(row.memberships.map(([tenantId, status]) => [tenantId, status])),
            roles: printOf(row.roles),
            tenants: new Map(row.memberships.map(([tenantId, , tenantStatus]) => [tenantId, tenantStatus])),
          };
          rows.set(b64(row.token_hash), row);
        }
        for (const s of list) if (s.data.auth) mark(s, userReason(s, rows.get(b64(s.data.auth.session.tokenHash))));
      }
      if (guests.size) {
        queries += 1;
        const rows = new Map((await sq(GUESTS_SQL, [[...guests]])).rows.map((row) => [row.id, row]));
        for (const s of list) if (s.data.guest) mark(s, guestReason(rows.get(s.data.guest.id)));
      }
      if (devices.size) {
        queries += 1;
        const rows = new Map((await sq(DEVICES_SQL, [[...devices.values()]])).rows.map((row) => [b64(row.token_hash), row]));
        for (const s of list) if (s.data.device) mark(s, deviceReason(s, rows.get(b64(s.data.device.tokenHash))));
      }
    } finally {
      for (const [socket, reason] of stale) kick(new Set([socket]), reason);
      if (stale.size) {
        // 知らせで切れているはずのものが照合で見つかった（期限切れ・知らせの取りこぼし）。件数と理由だけ残す（誰かは出さない）
        const by = {};
        for (const reason of stale.values()) by[reason] = (by[reason] || 0) + 1;
        log.info(`[socket] 照合で接続を切りました: ${Object.entries(by).map(([k, n]) => `${k}=${n}`).join(' ')}`);
      }
    }
    return { checked: list.length, kicked: stale.size, queries };
  }

  // 定期の照合（重ねて走らせない。前の回が終わっていなければ、その回の結果を待つ）
  let sweeping = null;
  function sweep() {
    if (!sweeping) {
      const list = [...io.sockets.sockets.values()].filter((s) => s.data.snapshot);
      sweeping = (list.length ? recheck(list) : Promise.resolve({ checked: 0, kicked: 0, queries: 0 }))
        .finally(() => { sweeping = null; });
    }
    return sweeping;
  }
  const timer = recheckMs > 0
    ? setInterval(() => sweep().catch((e) => log.error(`[socket] 開いている接続の照合に失敗: ${e.message}`)), recheckMs)
    : null;
  if (timer && timer.unref) timer.unref();

  // 切断の前に理由を送る（06 §4.1。画面は再接続し、権限が無ければログイン・404 へ）
  const kick = (set, reason) => {
    if (!set) return 0;
    let n = 0;
    for (const s of [...set]) {
      s.emit('session:ended', { reason });
      s.disconnect(true);
      n += 1;
    }
    return n;
  };
  const listeners = {
    'sessions.revoked': ({ userId, tokenHashes = [], all = false }) => {
      if (all) return kick(byUser.get(userId), 'session_revoked');
      for (const h of tokenHashes) kick(bySession.get(Buffer.from(h).toString('base64')), 'session_revoked');
      return undefined;
    },
    'membership.changed': ({ userId }) => kick(byUser.get(userId), 'membership_changed'),
    'roles.changed': ({ userId }) => kick(byUser.get(userId), 'roles_changed'),
    'user.deleted': ({ userId }) => kick(byUser.get(userId), 'user_deleted'),
    'user.disabled': ({ userId }) => kick(byUser.get(userId), 'user_disabled'),
    'guests.revoked': ({ guestIds = [] }) => {
      for (const id of guestIds) kick(byGuest.get(id), 'guest_revoked');
    },
    'tenant.suspended': ({ tenantId }) => kick(byTenant.get(tenantId), 'tenant_suspended'),
    'tenant.deleted': ({ tenantId }) => kick(byTenant.get(tenantId), 'tenant_deleted'),
    'device.changed': ({ deviceId }) => kick(byDevice.get(deviceId), 'device_changed'),
  };
  for (const [name, fn] of Object.entries(listeners)) bus.on(name, fn);

  return {
    /**
     * 接続の主体で判定する（入室・操作）。どれかの主体で許されれば { ok: true, principal }（利用者を先に試す）。
     * accept を渡すと、許された主体のうち accept が true のものだけを採る（例: コメントの投稿者本人か）。
     * 全部だめなら最初の主体の結果（accept で落ちたときは 403）。
     */
    authorizeSocket(socket, permId, resource, accept = null) {
      const list = socket.data.principals || [];
      let first = { ok: false, status: 401, code: 'UNAUTHENTICATED' };
      for (const [i, p] of list.entries()) {
        let d = authorize(p, permId, resource);
        if (d.ok && accept && !accept(p)) d = { ok: false, status: 403, code: 'FORBIDDEN' };
        if (d.ok) return { ok: true, principal: p };
        if (i === 0) first = d;
      }
      return first;
    },
    counts: () => ({ sessions: bySession.size, users: byUser.size, guests: byGuest.size, devices: byDevice.size, tenants: byTenant.size }),
    /**
     * 開いている接続の数（メトリクス画面。07 §18）。1 つの接続は 1 回だけ数える: ログインがあれば利用者、
     * 無くてデバイスがあればデバイス、残りはゲスト。
     */
    connectionCounts() {
      const c = { total: 0, user: 0, guest: 0, device: 0 };
      for (const s of io.sockets.sockets.values()) {
        c.total += 1;
        if (s.data.auth) c.user += 1;
        else if (s.data.device) c.device += 1;
        else c.guest += 1;
      }
      return c;
    },
    /** 開いている接続をいま照合する（定期の照合と同じ。走っている回があれば、その後にもう一度）。 */
    async recheck() {
      if (sweeping) await sweeping.catch(() => {});
      return sweep();
    },
    detach() {
      if (timer) clearInterval(timer);
      for (const [name, fn] of Object.entries(listeners)) bus.off(name, fn);
    },
  };
}

module.exports = { attachSocketAuth };
