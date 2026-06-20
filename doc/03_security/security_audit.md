# セキュリティ監査記録

- 対象: `lt_comment_scroll`（LT 大会向けリアルタイムコメント共有・Express + Socket.io + SQLite）
- 観点: インジェクション（SQL / XSS / コマンド）・認可・入力検証・DoS・情報漏えい

## 1. 既存実装の評価（良好な点）

| 観点 | 結果 | 根拠 |
|---|---|---|
| **SQL インジェクション** | 安全 | 全 SQL が `db.prepare(...)` のパラメータ化クエリ。動的 UPDATE（`roomRepo.update`）もカラム名は固定ホワイトリストで、値のみプレースホルダ。 |
| **XSS（保存型）** | 安全 | フロントは `innerHTML` 等を一切使わず、共通 `el()` ヘルパが `textContent` / `createTextNode` で描画。コメント本文・表示名・タイトルは全てテキストとして挿入され、HTML/スクリプトは実行されない。 |
| **秘密値の漏えい** | 安全 | `author_secret` は presenter で除外し、クライアントへ送出しない。 |
| **URL 推測** | 安全 | イベント slug は `randomBytes(9)` の base64url（約 72bit）。 |
| **入力検証** | 妥当 | 表示名・本文・タイトル等は型・前後空白・最大長を検証。NG ワード（伏字/拒否）・トークンバケットによるレート制限あり。 |

## 2. 本監査で追加したハードニング（多層防御）

| # | 内容 | 実装 |
|---|---|---|
| H-1 | **セキュリティヘッダ / CSP** を全レスポンスに付与（`script-src 'self'`＝インライン script 禁止、`object-src 'none'`、`frame-ancestors 'self'`、`X-Content-Type-Options: nosniff`、`X-Frame-Options`、`Referrer-Policy`、`Permissions-Policy`） | `src/server.js` |
| H-2 | **リクエストボディ上限**（`express.json({ limit })`＝既定 32kb）で過大ペイロード DoS を抑止 | `src/server.js` / `src/config.js` |
| H-3 | **管理パスコードの定数時間比較**（`crypto.timingSafeEqual`）でタイミング攻撃を回避 | `src/http/adminRoutes.js` |
| H-4 | **クライアント識別子の長さ検証**（`authorId` / `authorSecret` を 1〜128 文字に制限）で DB 肥大・濫用を抑止 | `src/services/identity.js` / `src/realtime/socket.js` |
| H-5 | **制御文字の除去**（表示名・本文・設定値から C0/DEL を除去。本文は改行・タブのみ許可） | `src/services/identity.js` / `src/services/settingsService.js` |
| H-6 | 追加した設定機能（サイト名・注意事項）も**サーバー側で検証・サニタイズ**し、クライアントは `textContent` で描画 | `src/services/settingsService.js` 他 |

## 3. 残課題・運用上の推奨

- **管理パスコード**: 既定値 `changeme`。本番では `ADMIN_PASSCODE` を必ず十分な強度に設定する（既定値起動時は警告ログを出力）。
- **HTTPS / WSS**: CSP は `ws:`/`wss:` 双方を許可。公開時はリバースプロキシで TLS 終端し WSS を使用すること。
- **CSP の `style-src 'unsafe-inline'`**: HTML の `style=""` 属性のために許可している。インラインスタイルを CSS クラスへ移行できれば撤去可能。
- 監査は静的レビュー＋スモークテスト（公開/管理 API・サニタイズ・配信）で実施。動的侵入テストは対象外。
