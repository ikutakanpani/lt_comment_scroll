# v2 全体構成・技術選定・URL 体系

- status: approved
- updated: 2026-12-06（第 8 版: 演者映像の画面（§5）・移行 0007 と部品（§8）・カメラの使用の許可（§5）を足した（[14](14_presenter_camera.md)）。第 7 版（2026-12-01）: セキュリティの点検（[../03_security/security_audit.md](../03_security/security_audit.md) §13.1.4）で足した設定値（§7: Socket の回数の制限・接続の照合・DB のプール・PIP の画像の合計の上限）と、状態の置き場所（§9）を反映。第 6 版（同日）: 実装と後の決定に合わせて整えた。外部 SSO の前倒し（§1〜§3・§7）・ブラウザ側のライブラリの置き場所（§3）・バックアップの頻度（§2）・管理画面と規約の URL（§5・§6）・実装が読む環境変数（§7）・実際のディレクトリ構成（§8）。第 5 版（2026-11-30）: §7 のバックアップの設定・§8 のファイルの置き場所を W9〜W11 の実装に合わせた）
- related: [README.md](README.md)・[03_accounts_auth.md](03_accounts_auth.md)・[05_database.md](05_database.md)・[07_media_servers.md](07_media_servers.md)

## 1. 全体構成

```
[利用者の端末]  スマホ / PC（ブラウザ・PWA）          [会場の機器]  キオスク・NanoKVM・オーバーレイ送出・Stream Deck(PC経由)
      |  HTTPS / WSS（Web Push は第 2 段階）                |  HTTPS（デバイスキー）        |  WebRTC
      v                                                     v                              v
[前段のリバースプロキシ（TLS 終端・既存）]                                         [中継サーバ群（LiveKit）]
      |                                                                               VM1: LiveKit + 縮小変換 + 互換モード受け口
      v                                                                               VM-n: LiveKit + 縮小変換（第 2 段階で追加）
[lt: ltcs（Node.js 単一プロセス）]  <---- Webhook（各中継サーバ → LT）----------------  |
   - 画面（静的 HTML/JS）・REST API・Socket.IO                                         |
   - 認証（パスキー・外部 SSO・セッション）・権限判定                                   |
   - 中継サーバの台帳・トークン署名・照合（RoomService） ---------------------------->  |
   - 発表者モニターの描画（別プロセス）--------> [IoT サーバ] → 液晶
   - （第 2 段階）通知・プッシュ送信 -----------> [ブラウザのプッシュサービス]
   - （第 2 段階）/metrics <-------------------- [既存の Prometheus / Grafana]
   - 外部 SSO（2026-11-30 に第 1 段階へ前倒し）--> [外部 IdP（Google・GitHub）]
[lt: PostgreSQL 18（同居）]  [lt: ltcs CLI]  [lt: /var/backups/ltcs（ダンプ。当面は最新の 1 世代・lt の中だけ。D-18）]
```

メールサーバとはつながない（メールは送らない。D-07）。

## 2. コンポーネントと責務

| コンポーネント | 責務 | 段階 |
|---|---|---|
| HTTP（Express） | 画面の配信（ログイン状態で振り分け）・REST API・機器向け API | 1 |
| 認証 | パスキー（WebAuthn）・外部 SSO（Google・GitHub。2026-11-30 に第 1 段階へ前倒し。[03](03_accounts_auth.md) §9）・招待・ゲスト・回復リンク・セッション・CSRF・レート制限。再認証（本人確認）は、SSO の連携・解除と外部 IdP の設定の変更だけ第 1 段階で求める（[03](03_accounts_auth.md) §11）。回復コードと、そのほかの操作の再認証は第 2 段階 | 1・2 |
| 権限判定（authz） | 「誰が・何を・どのリソースに」を 1 か所で判定（[04](04_roles_permissions.md) §7） | 1 |
| 業務の処理（`src/domain/`） | テナント文脈のトランザクション内でのクエリ（非同期）。当初は「リポジトリ」（`repositories/`）と呼んでいたが、W5 から `domain/` に置いた（§8） | 1 |
| リアルタイム（Socket.IO） | 接続時の認証、入室時の権限判定、配信（トラック・演目・運用者・利用者） | 1 |
| 中継サーバの台帳 | サーバごとの URL・鍵（復号してメモリに保持）、トークン署名、Webhook 検証、照合 | 1 |
| 発表者モニター | 液晶の描画（別プロセス）・IoT への送信 | 1 |
| 監査 | 操作の記録（追記のみ）。画面は第 2 段階 | 1・2 |
| CLI（`ltcs`） | マイグレーション・v1 移行・テナント作成・招待リンク・サーバ管理者の昇格・回復リンク・期限切れの掃除・バックアップ | 1 |
| バックアップ | 毎日（既定 3 時）と、大会の開催中は毎時の `pg_dump`（タイマーは毎時 5 分に起動し、取るかはスクリプトが決める）。読めることを確かめてから、最新の 1 世代を置き換える（[05](05_database.md) §9・§12） | 1 |
| 通知 | アプリ内の通知の保存と配信、Web Push の送信 | 2 |
| 書き出し | 大会のコメント（CSV/JSON）・テナントの全データ（JSON） | 2 |
| 利用上限 | テナントごとの上限の判定 | 2 |
| メトリクス | `/metrics`（Prometheus のテキスト形式） | 2 |
| 縮小変換（preview-transcoder） | 一括プレビュー用の縮小（中継サーバごとに 1 つ） | 1（VM1）・2（追加分） |

## 3. 技術選定

| 用途 | 採用 | 理由 | 採らなかった案 |
|---|---|---|---|
| DB | PostgreSQL 18（lt に導入済み。16 以上で動く）＋ `pg`（node-postgres） | RLS でテナント分離を DB でも強制、複合外部キー・CHECK・トリガで整合性、同時書き込み、`pg_dump` によるバックアップ | SQLite の強化（RLS が無い） |
| パスキー | `@simplewebauthn/server`（検証はすべてサーバ）。ブラウザ側は `public/js/webauthn.js`（ブラウザの JSON 変換の API `PublicKeyCredential.parse…FromJSON`・`toJSON()` を使い、無いブラウザでは自前で base64url と JSON を変換するだけ。当初の案の `@simplewebauthn/browser` は使っていない） | 署名・CBOR・認証器データの検証を自作しない（誤りが即、なりすましになる） | 自作 |
| 外部 SSO（2026-11-30。Google・GitHub） | `openid-client`（6.9.0。依存の `jose`・`oauth4webapi` も版を固定） | PKCE・nonce・ID トークン検証・discovery の実績。Node 22.12 以降は CommonJS から `require` できる。GitHub（OIDC ではない）の認可コードの引き換えにも使える | passport・自作 |
| プッシュ通知（第 2 段階） | `web-push` | VAPID 署名・ペイロード暗号化を自作しない | — |
| メトリクス（第 2 段階） | 依存を足さず、Prometheus のテキスト形式を自前で出す（カウンタ・ゲージ数個） | 必要な値が少ない | prom-client |
| リアルタイム・映像 | Socket.IO・`livekit-server-sdk`・`@livekit/rtc-node`（変換）（すべて既存） | 既存資産 | — |
| テスト | `node:test` ＋ 実 PostgreSQL（試験のたびに `initdb` で使い捨てのクラスタを立てる。`test/helpers/pg.js`。入れられない場合の代わりの案だった PGlite＝WASM 版 PostgreSQL は使っていない） | 権限・RLS を本物の PostgreSQL の挙動で確かめる | DB のモック |

- 依存は v1 の 3 つ（express・socket.io・livekit-server-sdk）に、第 1 段階で 3 つ（pg・@simplewebauthn/server・openid-client）を足した（openid-client は当初は第 2 段階の予定で、2026-11-30 の外部 SSO の前倒しで足した）。第 2 段階で 1 つ（web-push）を足す。発表者モニターの描画に使う `@napi-rs/canvas` は、v1 と同じく `optionalDependencies` に置く。試験だけの依存（devDependencies）として socket.io-client・jsdom（画面の結合テスト。W6）を使う。livekit-client も devDependencies で、まとめたものを `public/vendor/` に同梱してあるので、本番では入れない。メール用のライブラリは入れない。`package-lock.json` で版を固定し、追加時に `npm audit` と変更履歴を確認する。
- ビルド工程は作らない。ブラウザ用ライブラリは、1 ファイルにまとめたものをそのまま置く: `public/vendor/livekit-client.esm.mjs`（映像）・`public/sd.js`（Stream Deck。v1 と同じ場所）・`public/js/qrcode.mjs`（会場の画面に出す参加 QR）。

## 4. 配置

| ホスト | 役割 | 資源 |
|---|---|---|
| lt（社内 LAN の中） | ltcs（Node.js）・PostgreSQL・CLI・バックアップのタイマー・（第 2 段階）ステージング | Arch Linux。**4 vCPU / 約 2 GB / ディスク割当 16 GB**（ルートは 10.5 GB のまま。OS 側の拡張は [10](10_migration_cutover.md) §2.1）。PostgreSQL 18.6 は導入済み（v1 と同居して使用量 約 80 MB 増）。目安の内訳: Node 約 250 MB・PostgreSQL 約 250 MB・液晶描画 約 100 MB・ステージング 約 300 MB・OS |
| VM1（vps-01） | LiveKit・縮小変換・互換モード受け口 | 既存（4 vCPU / 8 GB） |
| 追加の中継サーバ（第 2 段階） | LiveKit・縮小変換 | 4 vCPU / 8 GB・帯域 1 Gbps 目安（[07](07_media_servers.md) §13） |
| バックアップ（D-18） | 当面は lt の中（`/var/backups/ltcs`）に最新の 1 世代 | 別の場所への複製・世代管理は、決めたときに設定で足す（[05](05_database.md) §9.5） |

## 5. URL 体系

ログイン URL は共通。テナント以下はパスにテナントを含める（共有リンク・複数タブ・PWA で文脈がずれない）。

| URL | 画面 | 必要な権限 |
|---|---|---|
| `/` | ログイン済みならポータル、未ログインならログイン | — |
| `/login` | ログイン（共通） | — |
| `/invite/{token}` | 招待（新規登録・参加申請。第 2 段階は発表者の招待も同じ URL） | — |
| `/g/{token}` | ゲスト参加リンク（ゲスト参加・ログイン・アカウントでの参加。入口はリンクごと。[03](03_accounts_auth.md) §7.1） | — |
| `/recover/{token}` | 回復リンク（管理者が発行）で新しいパスキーを登録 | — |
| `/recover/code` | 回復コードで新しいパスキーを登録（第 2 段階） | — |
| `/auth/sso/{idp}/callback` | 外部 SSO の戻り（Google・GitHub。開始は `POST /api/auth/sso/{idp}/start`。2026-11-30） | — |
| `/terms`・`/privacy` | 利用規約・プライバシーポリシー（登録・ゲスト参加の前に読む。[09](09_portal_pwa.md) §7.4） | — |
| `/offline.html` | オフライン画面（Service Worker がつながらないときに返す。[09](09_portal_pwa.md) §4.7） | — |
| `/portal` | テナント選択・通知（第 2 段階） | ログイン |
| `/account` | アカウント設定 | ログイン |
| `/deck-probe`・`/deck-bringup` | Stream Deck の確認用（WebHID だけで確かめる。サーバのデータには触れない。2026-12-01） | ログイン |
| `/sys` | サーバ管理（URL は 1 つ。区分は `#名前` で切り替える。下の階層の URL は無い） | サーバ管理者 |
| `/t/{tenant}` | テナントのホーム（大会一覧・自分の発表） | 聴講者以上 |
| `/t/{tenant}/admin` | テナント管理（大会・メンバー・招待・ゲスト・デバイス・設定。記録（監査ログの画面）は第 2 段階。URL は 1 つで、区分は `#名前` で切り替える） | テナント管理者 |
| `/t/{tenant}/{event}` | 大会ページ（トラック・演目・参加） | 大会を見られる人（ゲストを含む） |
| `/t/{tenant}/{event}/manage` | 大会管理（トラック・演目・発表者・運営スタッフ・NG 語・機器の割当先） | 大会管理者 |
| `/t/{tenant}/{event}/moderation` | モデレーター画面 | 大会管理者・運営スタッフ（担当トラックの演目） |
| `/t/{tenant}/{event}/tr/{track}` | トラックの視聴（オンエア追従・投稿） | 大会を見られる人 |
| `/t/{tenant}/{event}/tr/{track}/live` | ステージ・ライブ（会場モニター。映像＋流れるコメント） | 大会を見られる人・割り当てたキオスク |
| `/t/{tenant}/{event}/tr/{track}/display` | ステージ・コメント表示（参加 QR） | 同上 |
| `/t/{tenant}/{event}/tr/{track}/control` | 会場コントロール（Stream Deck） | 大会管理者・運営スタッフ（担当トラック） |
| `/t/{tenant}/{event}/tr/{track}/multiview`・`/preview`・`/overlay-edit` | 一括プレビュー・1 ソースのプレビュー・オーバーレイ位置の編集 | 同上 |
| `/t/{tenant}/{event}/tr/{track}/camera`・`/camera-edit` | 演者映像のカメラ入力（小さい別のウィンドウ。**カメラを使えるのはこの画面だけ**: ほかの画面は `Permissions-Policy: camera=()`、この画面だけ `camera=(self)`）・演者 PIP の配置と切り抜きの編集（2026-12-06。[14](14_presenter_camera.md)） | 同上 |
| `/t/{tenant}/{event}/p/{program}` | 演目を指定して開くコメント画面（演目ページ。開いた後は、トラックのオンエアに付いていく。[09](09_portal_pwa.md) §2.9。2026-12-01） | 大会を見られる人 |
| `/t/{tenant}/{event}/p/{program}/live`・`/display` | 演目を指定したライブ・コメント表示（演目固定。オンエアには付いていかない） | 大会を見られる人・割り当てたキオスク |
| `/t/{tenant}/{event}/p/{program}/present` | 発表ページ（画面共有・コメント。オンエアには付いていかない） | その演目の発表者・大会管理者 |
| `/kiosk`（`#k=キー`） | キオスクの入口（**v1 と同じ**） | デバイスキー |
| `/metrics` | メトリクス（第 2 段階） | メトリクス用のトークン |
| `/healthz` | 死活 | — |
| `/{v1 の slug}/…` | v1 の URL からの転送（[10](10_migration_cutover.md) §7） | — |

- slug の規則: テナントは英小文字・数字・ハイフン 3〜32 文字。大会は英数字・`_`・`-` 1〜40 文字（v1 の slug をそのまま使えるように大文字と `_` を許す）。トラックは英小文字・数字・ハイフン 1〜20 文字。演目は ID（UUID）。
- 予約語: 大会の slug に `admin`・`api`・`new`・`settings` は使えない。トラック・演目はパスの接頭辞（`tr`・`p`）で区別するので衝突しない。
- 見られない大会・テナントの URL は、権限が無いのか存在しないのかを区別させない（どちらも 404）。

## 6. 画面一覧（v1 との対応）

| 画面 | v2 | v1 |
|---|---|---|
| ログイン・招待・ゲスト参加・回復 | `/login`・`/invite/…`・`/g/…`・`/recover/…` | （無し） |
| 利用規約・プライバシーポリシー | `/terms`・`/privacy` | （無し） |
| ポータル・アカウント設定 | `/portal`・`/t/{tenant}`・`/account` | （無し） |
| サーバ管理・テナント管理・大会管理 | `/sys`・`/t/{t}/admin`・`/t/{t}/{e}/manage` | `/admin`（パスコード） |
| モデレーター画面 | `/t/{t}/{e}/moderation` | `/admin/moderation` |
| 参加者（演目一覧・コメント） | `/t/{t}/{e}`・`…/tr/{track}`・`…/p/{program}` | `/{slug}`・`/{slug}/room/{id}` |
| モニター表示・ライブ視聴（演目固定） | `…/p/{program}/display`・`/live` | `/{slug}/display/{id}`・`/{slug}/live/{id}` |
| 発表者 | `…/p/{program}/present` | `/{slug}/present/{id}`（配信キー） |
| ステージ（会場モニター・コメント表示） | `…/tr/{track}/live`・`/display` | `/{slug}/stage/live`・`/stage/display` |
| 会場コントロール（Stream Deck） | `…/tr/{track}/control` | `/{slug}/control?key=`（コントロールキー） |
| 一括プレビュー・プレビュー・オーバーレイ編集 | `…/tr/{track}/multiview`・`/preview`・`/overlay-edit` | `/{slug}/multiview`・`/preview`・`/overlay-edit` |
| キオスク | `/kiosk` | `/kiosk`（同じ） |
| Stream Deck の確認用 | `/deck-probe`・`/deck-bringup` | `/deck-probe.html`・`/deck-bringup.html` |

## 7. 設定の置き場所

| 設定 | 置き場所 | 段階 | 備考 |
|---|---|---|---|
| `DATABASE_URL`（アプリ用）・`DATABASE_SYSTEM_URL`（システム用） | env（`/etc/ltcs.env`） | 1 | DB のロールを分ける（[05](05_database.md) §5） |
| `DATABASE_OWNER_URL`（表の所有者用） | env（`/etc/ltcs-owner.env`。root だけが読める） | 1 | `ltcs migrate` だけが使う。Web のプロセスと、CLI のほかのコマンドには渡さない（[03](03_accounts_auth.md) §14・[05](05_database.md) §5.1） |
| `LTCS_MASTER_KEY` | env | 1 | 中継サーバ・IdP の秘密、リンクのトークンの暗号化に使う鍵（32 バイト）。**DB のダンプとは別の場所にも控える**（[05](05_database.md) §9） |
| `PUBLIC_ORIGIN`（`https://lt.example.com`） | env | 1 | Origin 検査・リンクの生成・WebAuthn の origin |
| `WEBAUTHN_RP_ID` | env | 1 | D-12（省略すると `PUBLIC_ORIGIN` のホスト名） |
| `WEBAUTHN_RP_NAME`（既定 `LT Comment Scroll`） | env | 1 | パスキーの作成の画面に出るサービス名 |
| `PORT`（既定 3000）・`TRUST_PROXY`（既定 1） | env | 1 | 待ち受けるポートと、前段のプロキシの数（IP の取り出し） |
| `RATE_PER_SEC`（既定 1）・`RATE_BURST`（既定 5） | env | 1 | 投稿の間引き（利用者・ゲストごと。`RATE_BURST` 件まで続けて、以後は 1 秒に `RATE_PER_SEC` 件。v1 と同じ名前・既定）。自分のコメントの編集・削除も同じ値で別に数える（2026-12-01） |
| `SOCKET_RATE_PER_SEC`（既定 20）・`SOCKET_RATE_BURST`（既定 40）・`SOCKET_MAX_CONCURRENT`（既定 8） | env（任意。既定のままでよい） | 1 | Socket の接続ごとの回数の制限（全部の操作を合わせて、瞬間 `SOCKET_RATE_BURST` 回・以後 1 秒に `SOCKET_RATE_PER_SEC` 回。同時に処理するのは `SOCKET_MAX_CONCURRENT` まで。超えた分は `RATE_LIMITED`。2026-12-01 の点検で足した。[06](06_api_realtime.md) §4.1） |
| `SOCKET_KICK_REFUSALS`（既定 100。下限 10） | env（任意。既定のままでよい） | 1 | 上の制限で断った回数が、1 秒の間にこの数を超えた接続は、`session:ended`（`reason: "rate_limited"`）を送って切る（断る処理を負荷にされないため。2026-12-01 の点検の確かめで足した。[06](06_api_realtime.md) §4.1） |
| `JOIN_RATE_PER_SEC`（既定 5）・`JOIN_RATE_BURST`（既定 30） | env（任意） | 1 | 演目への入室（`program:join`）の間引き（利用者・ゲスト・デバイスごと。2026-12-01） |
| `SOCKET_MAX_PER_PRINCIPAL`（既定 30） | env（任意） | 1 | 1 つの主体（利用者・ゲスト・デバイス）が同時に開ける Socket の接続の数（超えた接続は `TOO_MANY_CONNECTIONS`。IP ごとの上限は無い。2026-12-01） |
| `SOCKET_RECHECK_SEC`（既定 60。下限 5） | env（任意） | 1 | 開いている Socket の接続を DB と照合する間隔（秒）。失効・停止・権限の変更の知らせの取りこぼしと、期限切れ（ログインの無操作 30 日・最長 90 日、キオスクのセッションの 24 時間）を、この間隔で見つけて切る（2026-12-01。[03](03_accounts_auth.md) §10） |
| `DB_SYSTEM_POOL_MAX`（既定 4）・`DB_REALTIME_POOL_MAX`（既定 4。どちらも 1〜20）・`DB_POOL_WAIT_MS`（既定 5000。下限 100） | env（任意） | 1 | ltcs_system の 2 つのプール（認証・HTTP 用と、Socket の操作の解決用）の本数と、空きの接続を待つ上限（ms。超えた要求は失敗＝ HTTP は 500・Socket は `INTERNAL`）。ltcs_app の 10 本・LISTEN の 1 本と合わせて、PostgreSQL の `max_connections`（本番は 30）に収まる数にする（2026-12-01。[05](05_database.md) §8） |
| `REACTION_REFLOW`（既定は有効。`off` で止める）・`REFLOW_WINDOW_MS`（既定 5000。下限 200） | env | 1 | リアクションが付いたコメントを会場モニターにもう一度流すかと、同じコメントの再表示をまとめる間隔（ms）。モデレーターの「流す」は止めない（v1 と同じ名前・既定） |
| `IOT_SCREEN_TOKEN`・`IOT_SCREEN_URL`・`LCD_*`（`LCD_IMAGE_INTERVAL_MS`・`LCD_HTTP_TIMEOUT_MS`・`LCD_FONT_PATH`・`LCD_BACKOFF_SCALE`） | env | 1 | 発表者モニター。トークン（32 文字以上）か、IoT サーバの URL（`IOT_SCREEN_URL`。既定は無い。2026-12-03 に外した）が未設定なら何もしない。時計の表示はプロセスのタイムゾーン（`TZ`）に従う |
| `OVERLAY_CORS_ORIGINS`（既定 `*`。`off` で許さない）・`OVERLAY_MAX_BYTES`（既定 1048576＝1 MB。下限 1024） | env | 1 | 外部 PIP の送出を許すオリジンと、1 回の送信で受け付ける画像の上限（v1 と同じ。W8） |
| `OVERLAY_TOTAL_MAX_BYTES`（既定 67108864＝64 MiB。下限は `OVERLAY_MAX_BYTES`） | env（任意） | 1 | メモリに保持する PIP の画像の合計の上限（全テナントの合計）。超える送信は 507 `OVERLAY_STORAGE_FULL`（差し替えは前の画像の分を差し引いて数える。2026-12-01 の点検で足した。[08](08_devices.md) §9） |
| `MEDIA_PUBLISH_AUDIO`（既定 false） | env | 1 | 発表・NanoKVM の音声を配信するか（v1 の `LIVEKIT_PUBLISH_AUDIO`。W7） |
| `DEVICE_KICK_WAIT_MS`（既定 3000。100〜8000） | env（任意） | 1 | NanoKVM のキーの再発行・無効化・削除で、配信中の接続を中継サーバの部屋から外す依頼の結果を待つ上限（ms）。越えたら、操作は成功のまま応答に `kicked: false` を載せ、管理画面に「配信中の接続を切れませんでした」と出す（2026-12-01 の確かめで足した。[08](08_devices.md) §6） |
| `PREVIEW_WIDTH`・`PREVIEW_HEIGHT`・`PREVIEW_FPS`・`PREVIEW_BITRATE`・`PREVIEW_POLL_MS`・`PREVIEW_DEMAND_TTL_MS` | env | 1 | 一括プレビューの縮小変換（v1 と同じ名前・既定・下限。変換プログラムへは `preview-jobs` の応答で伝える。2026-12-01 に戻した） |
| `LTCS_BACKUP_DIR`（既定 `/var/backups/ltcs`）・`LTCS_BACKUP_KEEP`（既定 1）・`LTCS_BACKUP_DB`（既定 `ltcs`）・`LTCS_BACKUP_GROUP`（既定 `ltcs-backup`）・`LTCS_BACKUP_DAILY_HOUR`（既定 3） | env（`/etc/ltcs-backup.env`。秘密を含まないので `/etc/ltcs.env` と分けた。W11） | 1 | バックアップの置き場所（lt の中）・世代数・DB 名・ファイルのグループ（取りに行く受け口のユーザを入れる）・毎日の時刻（[05](05_database.md) §12）。実行者を記録に残す `LTCS_BACKUP_ACTOR` は CLI のラッパーが渡すもので、設定には書かない |
| `LTCS_APP_DIR`（既定 `/opt/lt_comment_scroll`）・`LTCS_NODE`（既定 `/usr/bin/node`） | CLI のラッパー（`deploy/ltcs`）を呼ぶときの環境（`/etc/ltcs.env` を読む前に見る） | 1 | コードと node の置き場所を変えるときだけ |
| `LTCS_OWNER_PASSWORD`・`LTCS_APP_PASSWORD`・`LTCS_SYSTEM_PASSWORD`・`POSTGRES_PASSWORD` | Compose の `.env`（`.env.example`） | 1 | Docker で動かすときだけ。DB のスーパーユーザと 3 つのロールのパスワード（`compose.yaml` が `DATABASE_URL` などを組み立てる） |
| `LTCS_KIOSK_URL` | キオスク端末の `/etc/default/ltcs-kiosk` | 1 | キオスクの起動 URL（`/kiosk#k=キー`。[08](08_devices.md) §7）。LT の側では読まない |
| `HOST_METRICS`（既定は報告する。`off` で止める）・`HOST_NET_IF`（省くと既定の経路のインターフェース） | 中継サーバの VM の `/etc/lt-preview-transcoder.env` | 1 | 変換プログラムが、その機械の CPU・メモリ・ネットワークを LT へ報告する（メトリクス画面。[07](07_media_servers.md) §18.2。2026-12-03）。LT の側に設定は無い（常に採る） |
| `LT_URL`・`PREVIEW_SERVICE_KEY`・`LIVEKIT_URL_OVERRIDE`・`PREVIEW_CODEC`（既定 vp8） | 中継サーバの VM の `/etc/lt-preview-transcoder.env` | 1 | 変換プログラム（preview-transcoder）の設定（[07](07_media_servers.md) §9）。ここの `PREVIEW_SERVICE_KEY` は、そのサーバの変換キー（LT の側は台帳にハッシュで持つ。下の「廃止」は LT の env の話） |
| `VAPID_PUBLIC_KEY`・`VAPID_PRIVATE_KEY`・`VAPID_SUBJECT` | env | 2 | Web Push。`VAPID_SUBJECT` はメールではなくサイトの URL を使う |
| `METRICS_TOKEN` | env | 2 | `/metrics` の Bearer トークン |
| `LIVEKIT_URL`・`LIVEKIT_API_KEY`・`LIVEKIT_API_SECRET`・`LIVEKIT_HOST`・`PREVIEW_SERVICE_KEY` | **廃止** | — | 移行時に中継サーバの台帳へ取り込む（移行ツールが v1 の env から読む。[10](10_migration_cutover.md) §3） |
| `DB_PATH`・`NG_WORD_MODE`・`HISTORY_LIMIT`・`LIVEKIT_DEVICES` | **廃止** | — | DB は PostgreSQL、NG 語の方式はテナント・大会の設定、機器はデバイス管理（[08](08_devices.md)）に置き換え。`NG_WORD_MODE`・`LIVEKIT_DEVICES` は、移行ツールが v1 の env から読む |
| `ADMIN_PASSCODE` | **廃止** | — | ロールに置き換え |
| サイト名・利用規約・プライバシーポリシー・既定の注意書き | DB（`server_settings`） | 1 | サーバ管理画面 |
| 注意書き・NG 語の方式（伏字/拒否）・画質の既定・発表者の招待の承認方式 | DB（`tenants.settings`） | 1・2 | テナント管理画面 |
| 利用上限 | DB（`tenants.quotas`） | 2 | サーバ管理画面 |
| 大会ごとの上書き | DB（`events.settings`） | 1 | 大会管理画面 |
| 中継サーバ・外部 IdP | DB（秘密は暗号化） | 1 | サーバ管理画面（外部 IdP は 2026-11-30 に第 1 段階へ前倒し。設定の変更には再認証が要る） |

設定値の決まり方: **大会 → テナント → サーバ → 組み込みの既定**の順に、最初に値があるものを使う。

## 8. ディレクトリ構成

第 1 段階（W1〜W13）と、切替の後の追加（2026-11-30〜12-01）までの、実際の構成（当初は予定として書いた）。

```
src/
  server.js                起動（設定 → DB の 2 系統 → DB の版の確かめ → app.js → HTTP → Socket.IO → CLI からの知らせの LISTEN）・終了
  app.js                   Express の組み立て（死活 → PWA の manifest・sw.js → 静的ファイル → CSRF → 認証の文脈 → API → 画面 → v1 の URL の転送）
  config.js                env の読み込み（§7）
  cli.js                   ltcs CLI の入口（中身は cli/）
  cli/  index.js（コマンドの振り分け）・commands.js・migrateV1.js（v1 からの移行）・util.js
  db/  pool.js（app/system の 2 系統。system は、認証・HTTP 用と Socket の操作の解決用の 2 つのプール。2026-12-01）・context.js（withTenant/withSystem）・migrate.js・
       migrations/0001_init.sql・0002_step2.sql（表の追加だけ。第 1 段階で適用済み。表を使う機能は第 2 段階。
       identity_providers・external_identities だけは、外部 SSO の前倒しで第 1 段階から使う）・
       0003_track_viewer_video.sql・0004_sso_providers.sql・0005_program_presenter_edit.sql（2026-11-30。05 §4.4〜§4.6）・
       0006_guest_link_account.sql（2026-12-04。05 §4.7）・0007_presenter_camera.sql（2026-12-06。05 §4.8）
  auth/  sessions.js・passkeys.js・invites.js・guests.js・tickets.js（登録の入口。2026-12-04）・recovery.js・csrf.js・rateLimit.js・deviceKeys.js（W7）・
         account.js・cookies.js・flows.js・middleware.js（認証の文脈）・validate.js（入力の検査）・
         sso.js（外部 SSO）・reauth.js（再認証。どちらも 2026-11-30 に第 1 段階へ前倒し）・（第 2 段階）recoveryCodes.js
  authz/  permissions.js（04 の表そのもの）・authorize.js・resolve.js・http.js（API・ページの保護）
  domain/                  業務の処理（非同期・テナント文脈）: tenants・members・events・ngWords（W5）・comments・operate・
                           projection・devices・common（当初の予定の repositories/ は作らず、W5 からここに置いた）
  media/                   中継サーバ（W7）: registry（台帳）・tokens・rooms・liveState・sync（照合）・demand（一括プレビュー）・sources・index
  services/                overlayImages・presenterLcd（W8）＋ mediaServers・audit・crypto・busBridge・purge・
                           （第 2 段階）notify・push・exports・quotas・metrics。バックアップはここに置かず、deploy/ltcs-backup.sh で取る
  http/  pages.js・authRoutes.js・ssoRoutes.js（外部 SSO）・linkRoutes.js（招待・ゲスト参加のリンク）・meRoutes.js・portalRoutes.js・
         sysRoutes.js・tenantAdminRoutes.js・eventRoutes.js・moderationRoutes.js・livekitRoutes.js・kioskRoutes.js・overlayRoutes.js・
         deviceRoutes.js（W8）・pwaRoutes.js（W10）・healthz.js（W11）・legalRoutes.js（W13）・legacyRedirects.js（W12）・
         securityHeaders.js・errors.js・（第 2 段階）metricsRoute.js
  realtime/  auth.js（接続時の認証・失効での切断・開いている接続の照合）・index.js（入室の判定・配信の受け口）・comments.js・tracks.js（旧 stage・overlay・qr）・
             control.js・reflow.js・notify.js・rooms.js・buckets.js（W6）
  lcd/                     発表者モニターの描画（v1 から。iot.js・render.js・webpInfo.js・worker.js）
public/
  auth.html（ログイン・招待・ゲスト・回復。W9 で 1 枚にまとめた）・portal.html・account.html・home.html・event.html・watch.html・
  sys.html・tenant-admin.html・event-manage.html（W9）・legal.html（W13）ほか既存画面
  css/・js/（画面ごとの JS。webauthn.js＝パスキーのブラウザ側、qrcode.mjs＝参加 QR の生成）・legal/（規約のひな形）・
  sw.js（版は配信時に埋める）・offline.html・favicon.svg・icons/（[icons/](icons/preview.png) の推奨案）。manifest は pwaRoutes.js が返す（W10）・
  sd.js（Stream Deck のライブラリ。v1 と同じ場所）・vendor/（livekit-client.esm.mjs）
deploy/  ltcs（CLI のラッパー）・ltcs.service・ltcs-purge.service/.timer・ltcs-backup.sh/.service/.timer（W11）・
         ltcs.env.example・ltcs-backup.env.example・backup-pull.example.md・docker/initdb/（Compose の DB の初期設定）・
         kiosk/（キオスク端末の起動スクリプトと systemd の単位）・（第 2 段階）ltcs-staging.service
preview-transcoder/        一括プレビューの縮小変換（中継サーバの VM で動かす別のプログラム。v1 から）
test/                      自動テスト（node:test。helpers/pg.js が使い捨ての PostgreSQL を立てる）
compose.yaml・Dockerfile・.env.example   Docker で動かすときの定義
```

## 9. 状態の置き場所

| 状態 | 置き場所 | 再起動後 |
|---|---|---|
| テナント・大会・トラック・演目・オンエア・投影・割当・運用メモ・QR の表示 | DB | そのまま |
| セッション・認証の途中状態・通知（第 2 段階） | DB | そのまま（再ログイン不要） |
| 配信中（どの部屋に映像があるか） | メモリ（liveState。中継サーバごと） | 起動時と 1 分ごとに各中継サーバと照合して戻る（v1 と同じ） |
| オーバーレイ画像 | メモリ（送出デバイスごとに最新の 1 枚。合計は `OVERLAY_TOTAL_MAX_BYTES` まで。会場コントロールのクリア、デバイスの削除・無効化・キーの再発行、テナントの削除で消す。取り消し（無効化・再発行・削除）の順番の記録も同じ場所に 5 分だけ持つ。2026-12-01。[08](08_devices.md) §9） | 送出端末の次の送信で戻る（v1 と同じく保存しない） |
| 一括プレビューの需要 | メモリ（トラックごと） | 画面が開いていれば 30 秒以内に戻る |
| 発表者モニターの描画状態 | メモリ | 起動時に描き直して送る |
| レート制限のカウンタ・メトリクスのカウンタ | メモリ（Socket の接続ごとのカウンタは接続と一緒に消える。主体ごと・IP ごとのカウンタは再起動で消える） | 消える（許容） |

## 10. 将来の水平分散への備え（今回は作らない）

- 今回は単一プロセス。複数プロセスにするときは、Socket.IO のアダプタ（PostgreSQL の LISTEN/NOTIFY を使う `@socket.io/postgres-adapter`）と、§9 のメモリの状態の共有が要る。
- そのために、状態の変更は必ずサービス層を通し（画面への配信もサービスから行う）、メモリの状態に直接触る箇所を増やさない。
