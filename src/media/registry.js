'use strict';

// 中継サーバの台帳（メモリ）。仕様: doc/v2/07_media_servers.md §2・§7
//   起動時・台帳の変更の知らせ（bus の media_servers.changed。CLI からは NOTIFY で届く）・照合の各回に DB から読み直す。
//   API Secret はここで復号して持つ（以後の署名・Webhook の検証に使う。画面・ログ・JSON には出さない＝列挙されない値）。
//   復号できないサーバは「使えない」（トークンを出さない・照合しない・Webhook を受けない）として 1 回だけ記録する。
//   トークンを出すのは状態が「使用中」「縮退中」のサーバだけ（「停止」は出さない。縮退中は新しい割当に出さないだけ）。
//   照合と Webhook は「停止」のサーバも続ける（配信中の演目を、止めたサーバから付け替えてしまわないため）。

const crypto = require('node:crypto');

/**
 * @param {{ load: () => Promise<object[]>, decrypt: (row: object) => string, log?: Console, missReloadMs?: number,
 *           now?: () => number }} deps
 *   load: media_servers の行（api_secret_enc・preview_key_hash を含む）。decrypt: 行の Secret を復号（失敗は例外）
 */
function createRegistry({ load, decrypt, log = console, missReloadMs = 5000, now = Date.now }) {
  let byId = new Map();
  let byKey = new Map();
  let byPreview = new Map();
  let byCompose = new Map();
  const broken = new Set(); // 復号できなかったサーバ（記録は 1 回）
  const listeners = new Set();
  let chain = Promise.resolve();
  let lastMissReload = -Infinity;
  let loadedOnce = false;

  function entryOf(row) {
    let secret = null;
    try {
      secret = decrypt(row);
    } catch {
      secret = null;
    }
    if (!secret) {
      if (!broken.has(row.id)) log.error(`[media] 中継サーバ「${row.name}」の API Secret を復号できません。使わずに続けます（登録し直してください）`);
      broken.add(row.id);
    } else {
      broken.delete(row.id);
    }
    const e = {
      id: row.id,
      name: row.name,
      wsUrl: row.ws_url,
      apiUrl: row.api_url,
      apiKey: row.api_key,
      fallbackUrl: row.fallback_url || null,
      status: row.status,
      maxLivePrograms: row.max_live_programs ?? null,
      hasPreviewKey: !!row.preview_key_hash,
      /** 合成キーがある＝合成サーバ（16 §1） */
      hasComposeKey: !!row.compose_key_hash,
      /** Secret を持っている（照合・Webhook ができる） */
      ready: !!secret,
      /** トークンを出せる */
      usable: !!secret && row.status !== 'disabled',
    };
    Object.defineProperty(e, 'secret', { value: secret, enumerable: false });
    Object.defineProperty(e, 'previewKeyHash', { value: row.preview_key_hash ? Buffer.from(row.preview_key_hash).toString('hex') : null, enumerable: false });
    Object.defineProperty(e, 'composeKeyHash', { value: row.compose_key_hash ? Buffer.from(row.compose_key_hash).toString('hex') : null, enumerable: false });
    return Object.freeze(e);
  }

  /** DB から読み直す（重ならないよう順に）。消えた・Secret を失ったサーバは知らせる（配信中の扱いを外す）。 */
  function reload() {
    const run = chain.then(async () => {
      const rows = await load();
      const nextId = new Map();
      const nextKey = new Map();
      const nextPreview = new Map();
      const nextCompose = new Map();
      for (const row of rows) {
        const e = entryOf(row);
        nextId.set(e.id, e);
        nextKey.set(e.apiKey, e);
        if (e.previewKeyHash) nextPreview.set(e.previewKeyHash, e);
        if (e.composeKeyHash) nextCompose.set(e.composeKeyHash, e);
      }
      const lost = [...byId.values()].filter((old) => old.ready && !(nextId.get(old.id) && nextId.get(old.id).ready)).map((old) => old.id);
      byId = nextId;
      byKey = nextKey;
      byPreview = nextPreview;
      byCompose = nextCompose;
      loadedOnce = true;
      for (const fn of listeners) {
        try {
          fn({ lost });
        } catch (e) {
          log.error(`[media] 台帳の知らせの処理に失敗: ${e.message}`);
        }
      }
    });
    chain = run.catch(() => {});
    return run;
  }

  /** 見つからないとき、読み直してもう一度（CLI で足した直後・知らせの取りこぼしに備える。5 秒に 1 回まで） */
  async function retry(find) {
    const hit = find();
    if (hit) return hit;
    if (loadedOnce && now() - lastMissReload < missReloadMs) return null;
    lastMissReload = now();
    try {
      await reload();
    } catch (e) {
      log.error(`[media] 中継サーバの台帳を読めません: ${e.message}`);
      return null;
    }
    return find();
  }

  const sha256hex = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

  return {
    reload,
    /** @returns {object|null} */
    get: (id) => byId.get(id) || null,
    /** ID で引く（無ければ読み直して）。 */
    find: (id) => retry(() => byId.get(id) || null),
    /** Webhook の iss（API Key）で引く（無ければ読み直して）。 */
    findByApiKey: (key) => (typeof key === 'string' && key ? retry(() => byKey.get(key) || null) : Promise.resolve(null)),
    /** 縮小変換のサービスキー（平文）で引く。 */
    findByPreviewKey: (key) => (typeof key === 'string' && key.length >= 16 && key.length <= 256
      ? retry(() => byPreview.get(sha256hex(key)) || null) : Promise.resolve(null)),
    /** 合成プログラムのキー（平文）で引く（16 §6.1）。 */
    findByComposeKey: (key) => (typeof key === 'string' && key.length >= 16 && key.length <= 256
      ? retry(() => byCompose.get(sha256hex(key)) || null) : Promise.resolve(null)),
    list: () => [...byId.values()],
    /** 台帳の変化（{lost: 使えなくなったサーバの ID}）。@returns {() => void} 止める関数 */
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

module.exports = { createRegistry };
