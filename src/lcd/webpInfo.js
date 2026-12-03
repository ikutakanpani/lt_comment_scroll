'use strict';

// WebP の画像の大きさを、伸長する前にヘッダーから読み取る（発表者モニターの描画プロセス用）。
//
// 送出端末が push したオーバーレイ画像は、本文の大きさ（既定 1 MiB）しか検査されていない。
// 小さなファイルでも、伸長すると巨大な画素数になりうるので、伸長してよい大きさかを先に確かめる。
// 対応する形: 単純な非可逆（VP8）、可逆（VP8L）、拡張（VP8X。透過・アニメーションなどを含む）。

/**
 * @param {Uint8Array} buf WebP のバイト列
 * @returns {{width:number, height:number}|null} 読み取れなければ null
 */
function webpSize(buf) {
  if (!buf || buf.length < 30) return null;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return null;
  const chunk = b.toString('latin1', 12, 16);
  if (chunk === 'VP8X') {
    // 本文（20 バイト目から）: フラグ 1 + 予約 3 + 幅-1（24 ビット）+ 高さ-1（24 ビット）
    return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
  }
  if (chunk === 'VP8 ') {
    // 本文: フレームの印 3 バイト + 開始コード 9d 01 2a + 幅（下位 14 ビット）+ 高さ（下位 14 ビット）
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    // 本文: 印 0x2f + 幅-1（14 ビット）+ 高さ-1（14 ビット）+ …
    if (b[20] !== 0x2f) return null;
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  return null;
}

module.exports = { webpSize };
