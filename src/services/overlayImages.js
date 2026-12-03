'use strict';

// PIP のオーバーレイ画像（メモリだけに置く。ディスク・DB には書かない。v1 の services/overlay.js と同じ考え）。
// 仕様: doc/v2/08_devices.md §9、02_architecture.md §9
//   v2 では画像はオーバーレイ送出のデバイスに付く（v1 は大会ごと）。そのデバイスを PIP の送出元にしている
//   トラックすべてに出る。再起動すると消え、送出端末の次の送信で戻る。
//   画像の受け取り（POST /api/overlay/push）は W8。ここは置き場所と、変化の知らせ（onChange）だけを持つ。
//   メモリを使い切らせないための決まり（2026-12-01 の点検の指摘。それまでは削除しても残り、合計の上限も無かった）:
//   - 消す: 会場コントロールのクリア（remove）、デバイスの削除・無効化・キーの再発行（revoke。http/deviceRoutes.js）、
//     テナントの削除（removeTenant。CLI からの tenant.deleted の知らせ。app.js）。
//   - 保持する画像の合計に上限を置く（OVERLAY_TOTAL_MAX_BYTES。既定 64 MiB）。超える保存は断る
//     （すでに持っているデバイスの差し替えは、前の画像の分を差し引いて数える）。
//   取り消しの後の保存を断る（2026-12-01 の確かめの指摘）:
//   - デバイスの無効化・キーの再発行・削除（revoke）と、進行中の受け取り（POST /api/overlay/push）が重なると、画像を消した後に
//     前のキーの画像が置き直される。はじめは受け取りの側がデバイスの行を共有ロックして防いでいたが、前のキーで送り続けるだけで
//     行のロックが途切れず、管理者の無効化・再発行・削除を止められた（漏れたキーを止める操作を、漏れたキーの持ち主が止められる）。
//   - そこで DB のロックをやめ、ここで順番を見る。取り消しのたびに通し番号を進めて、デバイス（テナントの削除はテナント）ごとに
//     覚える。受け取りは、キーの照合より前に今の番号を取り（mark）、保存のときに渡す。そのデバイスの取り消しが mark より後なら
//     保存を断る（code: 'OVERLAY_REVOKED'）。キーの照合が通るのは取り消しが DB に確定する前だけなので、確定の後に呼ばれる
//     revoke の番号は、必ずその受け取りの mark より後になる。
//   - 取り消しの記録は、保持する時間（5 分）を過ぎたら古いものから捨てる（作成と削除の繰り返しで増え続けないように）。
//     捨てた取り消しより前に始めた受け取りは、取り消されたかをもう確かめられないので、どのデバイスでも断る
//     （code: 'OVERLAY_MARK_EXPIRED'。5 分を越えて続く受け取りだけ。送り直せば通る）。

const TOTAL_MAX_BYTES = 64 * 1024 * 1024;
const REVOKE_KEEP_MS = 5 * 60 * 1000;

/** WebP の署名（RIFF ???? WEBP）。 */
function isWebp(buf) {
  return Buffer.isBuffer(buf) && buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
}

const refuse = (code, message) => {
  const e = new Error(message);
  e.code = code;
  return e;
};

/**
 * @param {{ totalMaxBytes?: number, revokeKeepMs?: number, now?: () => number }} [opts]
 *   totalMaxBytes: 保持する画像の合計の上限（バイト。省くと 64 MiB）。
 *   revokeKeepMs: 取り消しの記録を保持する時間（省くと 5 分）。now: 時計（試験用）。
 */
function createOverlayImages({ totalMaxBytes, revokeKeepMs, now = Date.now } = {}) {
  const maxTotal = Number.isFinite(totalMaxBytes) && totalMaxBytes > 0 ? totalMaxBytes : TOTAL_MAX_BYTES;
  const keepMs = Number.isFinite(revokeKeepMs) && revokeKeepMs > 0 ? revokeKeepMs : REVOKE_KEEP_MS;
  const images = new Map(); // deviceId → { buf, version, tenantId }
  const listeners = new Set();
  let total = 0; // 保持している画像の合計（バイト）
  // 取り消しの記録（デバイスの ID・テナントの ID → { seq, at }。古い順に並ぶ）
  const revoked = new Map();
  let seq = 0; // 取り消しの通し番号
  let floor = 0; // 捨てた取り消しのうち、いちばん新しい番号（これより前の mark は確かめられない）
  /** 取り消しを覚える（古い記録を捨ててから、末尾に足す） */
  const noteRevoked = (id) => {
    const t = now();
    for (const [key, r] of revoked) {
      if (r.at > t - keepMs) break;
      revoked.delete(key);
      floor = r.seq;
    }
    seq += 1;
    revoked.delete(id); // 入れ直して、古い順の並びを保つ
    revoked.set(id, { seq, at: t });
  };
  const revokedAfter = (id, mark) => {
    const r = id ? revoked.get(id) : null;
    return !!r && r.seq > mark;
  };
  const changed = (deviceId) => {
    for (const fn of listeners) {
      try {
        fn(deviceId);
      } catch {
        // 知らせを受ける側の失敗で、画像の差し替えを止めない
      }
    }
  };
  /** そのデバイスの画像を bytes の大きさに差し替えても、合計の上限に収まるか */
  const fits = (deviceId, bytes) => {
    const prev = images.get(deviceId);
    return total - (prev ? prev.buf.length : 0) + bytes <= maxTotal;
  };
  /** 消す。@returns {boolean} 消したか */
  const remove = (deviceId) => {
    const prev = images.get(deviceId);
    if (!prev) return false;
    images.delete(deviceId);
    total -= prev.buf.length;
    changed(deviceId);
    return true;
  };
  return {
    isWebp,
    fits,
    /**
     * 差し替える。合計の上限を超えるなら例外（code: 'OVERLAY_TOTAL_EXCEEDED'。前の画像はそのまま）。
     * mark（受け取りを始めたときの mark() の値）を渡すと、その後にデバイス・テナントが取り消されていたら例外
     * （code: 'OVERLAY_REVOKED'。確かめられないほど古い mark は 'OVERLAY_MARK_EXPIRED'）。渡さなければ確かめない。
     * @param {string} deviceId
     * @param {Buffer} buf
     * @param {{ tenantId?: string, mark?: number }} [meta] tenantId: デバイスのテナント（テナントの削除でまとめて消すため）
     * @returns {number} 新しい版（同じミリ秒に続けて届いても必ず増える）
     */
    save(deviceId, buf, { tenantId = null, mark } = {}) {
      if (mark !== undefined) {
        if (revokedAfter(deviceId, mark) || revokedAfter(tenantId, mark)) {
          throw refuse('OVERLAY_REVOKED', '受け取りの途中で、デバイスが無効・削除・キーの再発行になりました');
        }
        if (mark < floor) throw refuse('OVERLAY_MARK_EXPIRED', '受け取りに時間がかかりすぎました');
      }
      if (!fits(deviceId, buf.length)) throw refuse('OVERLAY_TOTAL_EXCEEDED', '保持できる PIP の画像の合計の上限を超えます');
      const prev = images.get(deviceId);
      const version = Math.max(Date.now(), prev ? prev.version + 1 : 0);
      total += buf.length - (prev ? prev.buf.length : 0);
      images.set(deviceId, { buf, version, tenantId: tenantId || (prev ? prev.tenantId : null) });
      changed(deviceId);
      return version;
    },
    /** @returns {{buf: Buffer, version: number}|null} */
    get(deviceId) {
      return (deviceId && images.get(deviceId)) || null;
    },
    /** 消すだけ（会場コントロールのクリア。キーは有効のままなので、進行中の受け取りは止めない）。@returns {boolean} 消したか */
    remove,
    /** 受け取りの始まりの印（今の取り消しの通し番号）。キーの照合より前に取り、save に渡す */
    mark: () => seq,
    /**
     * 取り消す（デバイスの無効化・キーの再発行・削除）: 画像を消し、これより前に始まった受け取りの保存を断る。
     * 画像が無くても覚える（まだ置いていない受け取りを断るため）。@returns {boolean} 画像を消したか
     */
    revoke(deviceId) {
      if (!deviceId) return false;
      noteRevoked(deviceId);
      return remove(deviceId);
    },
    /** そのテナントのデバイスの画像をすべて消し、進行中の受け取りの保存も断る（テナントの削除）。@returns {number} 消した数 */
    removeTenant(tenantId) {
      if (!tenantId) return 0;
      noteRevoked(tenantId);
      let n = 0;
      for (const [deviceId, image] of [...images]) {
        if (image.tenantId === tenantId && remove(deviceId)) n += 1;
      }
      return n;
    },
    /** 変化の知らせ（画面への配信・発表者モニター）。@returns 解除の関数 */
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    get size() {
      return images.size;
    },
    /** 保持している画像の合計（バイト） */
    get totalBytes() {
      return total;
    },
    /** 合計の上限（バイト） */
    get totalMaxBytes() {
      return maxTotal;
    },
    /** 覚えている取り消しの数（試験・点検用） */
    get revocations() {
      return revoked.size;
    },
  };
}

module.exports = { createOverlayImages, isWebp, TOTAL_MAX_BYTES, REVOKE_KEEP_MS };
