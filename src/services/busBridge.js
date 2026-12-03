'use strict';

// プロセスをまたぐ知らせ（CLI → Web のプロセス）。PostgreSQL の LISTEN/NOTIFY を使う。
//   CLI がアカウントを停止・セッションを失効・テナントを停止したとき、Web のプロセスの bus に同じ知らせを流し、
//   開いている画面（Socket）を切る（doc/v2/03_accounts_auth.md §10「失効は開いている画面にも効かせる」）。
//   publish はトランザクションの中で呼ぶと、コミットしたときだけ届く（取り消したら届かない）。
//   Buffer（セッションのハッシュなど）は {"$b64": "..."} にして送り、受け取ったら戻す。
//   NOTIFY の中身は 8000 バイト未満なので、大きいものは呼び出し側で小さくする（例: sessions.revoked は all: true）。

const CHANNEL = 'ltcs_bus';
const MAX_PAYLOAD = 7500;

function encode(value) {
  if (Buffer.isBuffer(value)) return { $b64: value.toString('base64') };
  if (Array.isArray(value)) return value.map(encode);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encode(v)]));
  return value;
}

function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === 'object') {
    if (typeof value.$b64 === 'string' && Object.keys(value).length === 1) return Buffer.from(value.$b64, 'base64');
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decode(v)]));
  }
  return value;
}

/** 知らせを送る。大きすぎるときは例外（呼び出し側で小さくする）。 */
async function publish(q, type, payload = {}) {
  const text = JSON.stringify({ type, payload: encode(payload) });
  if (Buffer.byteLength(text) > MAX_PAYLOAD) throw new Error(`知らせが大きすぎます（${type}）`);
  await q('SELECT pg_notify($1, $2)', [CHANNEL, text]);
}

/**
 * 知らせを受けて bus へ流す（Web のプロセスで 1 つ）。切れたら繋ぎ直す。
 * @param {{ connect: () => Promise<import('pg').Client>, bus: import('node:events').EventEmitter, log?: Console,
 *           retryMs?: number }} opts  connect は LISTEN 用の専用の接続を返す（src/db/pool.js の createListenClient）
 * @returns {{ ready: Promise<void>, stop: () => Promise<void> }}
 */
function startListener({ connect, bus, log = console, retryMs = 2000 }) {
  let client = null;
  let stopped = false;
  let timer = null;
  let markReady;
  const ready = new Promise((resolve) => { markReady = resolve; });

  const onNotification = (msg) => {
    if (msg.channel !== CHANNEL) return;
    try {
      const { type, payload } = JSON.parse(msg.payload);
      if (typeof type === 'string') bus.emit(type, decode(payload || {}));
    } catch (e) {
      log.error(`[bus] 知らせを読めません: ${e.message}`);
    }
  };

  async function open() {
    if (stopped) return;
    try {
      client = await connect();
      client.on('notification', onNotification);
      client.on('error', (e) => {
        log.error(`[bus] 接続のエラー: ${e.message}`);
        retry();
      });
      await client.query(`LISTEN ${CHANNEL}`);
      markReady();
    } catch (e) {
      log.error(`[bus] LISTEN できません: ${e.message}`);
      retry();
    }
  }

  function retry() {
    if (stopped || timer) return;
    const c = client;
    client = null;
    if (c) c.end().catch(() => {});
    timer = setTimeout(() => {
      timer = null;
      open();
    }, retryMs);
    timer.unref?.();
  }

  open();
  return {
    ready,
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (client) await client.end().catch(() => {});
    },
  };
}

module.exports = { publish, startListener, encode, decode, CHANNEL };
