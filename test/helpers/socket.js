'use strict';

// Socket.IO の試験の小物（接続・応答を待つ・知らせを待つ）。

const { io: connect } = require('socket.io-client');
const { ORIGIN } = require('./app');

const SID = '__Host-ltcs_sid';
const GID = '__Host-ltcs_gid';

/**
 * Cookie と Origin を付けて接続する。
 * @param {object} env startTestApp の戻り値
 * @param {Record<string, string|undefined>} cookies
 * @returns {Promise<import('socket.io-client').Socket>}
 */
function openSocket(env, cookies = {}, { origin = ORIGIN, list = null } = {}) {
  const cookie = Object.entries(cookies).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (origin) headers.origin = origin;
  const socket = connect(env.base, { transports: ['websocket'], extraHeaders: headers, reconnection: false, forceNew: true });
  if (list) list.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', (e) => reject(new Error(`接続できません: ${e.message}`)));
  });
}

/** ログイン中のクライアント（TestClient）の Cookie で接続する。 */
const socketOf = (env, client, list) => openSocket(env, { [SID]: client.cookie(SID), [GID]: client.cookie(GID) }, { list });

/** 送って応答を待つ。 */
function ask(socket, event, payload = {}, ms = 3000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${event} の応答がありません`)), ms);
    socket.emit(event, payload, (res) => {
      clearTimeout(t);
      resolve(res);
    });
  });
}

/**
 * 知らせを待つ（filter に合うもの）。ms 以内に来なければ null。
 * @returns {Promise<any>}
 */
function waitFor(socket, event, { ms = 2000, filter = () => true } = {}) {
  return new Promise((resolve) => {
    const on = (payload) => {
      if (!filter(payload)) return;
      clearTimeout(t);
      socket.off(event, on);
      resolve(payload);
    };
    const t = setTimeout(() => {
      socket.off(event, on);
      resolve(null);
    }, ms);
    socket.on(event, on);
  });
}

/** 知らせを集める（stop() で止めて、受けたものを返す）。 */
function collect(socket, event) {
  const got = [];
  const on = (p) => got.push(p);
  socket.on(event, on);
  return {
    got,
    stop() {
      socket.off(event, on);
      return got;
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { openSocket, socketOf, ask, waitFor, collect, sleep, SID, GID };
