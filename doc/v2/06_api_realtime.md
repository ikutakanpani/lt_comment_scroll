# v2 API とリアルタイム（契約）

- status: approved
- updated: 2026-12-08（第 16 版: `POST /api/livekit/camera-stopped` と `camera:live` の `stopped`（14 §7.1））。第 15 版（同日）: `POST /api/livekit/camera-diag`（カメラ入力の送出の状態。14 §5.1.1）を足した）。第 14 版（同日）: `publish-token` の応答に `composed` を足した（§2.6。送出コーデックの選択。09 §2.10）。同じ日に足した `POST /api/livekit/publish-info`（合成かどうかだけ）は、開いたときに取る `publish-token` と判定が重なるので、点検で外した）。2026-12-06（第 13 版: 演者映像（演者 PIP・カメラ割込み）の API と Socket を足した（§2.6・§4.3〜§4.5。中身は [14](14_presenter_camera.md) §10・§12）。第 12 版（2026-12-04）: ゲスト参加リンクの入口の組み合わせ（§2.1・§2.2・§2.4）、投稿者の ID とモデレーション用の投稿者の情報（§2.10）。第 11 版（2026-12-01）: セキュリティの点検（[../03_security/security_audit.md](../03_security/security_audit.md) §13.1.4）で直したことを反映 — エラーコード（§1）、本人確認と回復リンク（§2.1）、デバイスのキーの再発行・無効化・削除（§2.4）、PIP の画像の上限と送出元の状態（§2.5・§2.7・§4.4・§4.5）、投稿者の鍵は大会ごと（§2.5・§2.10・§4.5）、Socket の回数の制限と切断の理由（§2.10・§4.1・§4.3）。第 10 版（同日）: 点検の結果に合わせて、エラーコードの表（§1）・経路の表（§2）・知らせの宛先（§4.4・§4.5）を今の実装と後の決定にそろえた。第 9 版（2026-11-30）: W9 の管理画面のために足した応答（§2.12）を反映）
- related: [04_roles_permissions.md](04_roles_permissions.md)（権限 ID）、[03_accounts_auth.md](03_accounts_auth.md)、[07_media_servers.md](07_media_servers.md)、[08_devices.md](08_devices.md)

## 1. 共通

| 項目 | 決まり |
|---|---|
| 認証 | ログイン Cookie（`__Host-ltcs_sid`）・ゲスト Cookie（`__Host-ltcs_gid`）・デバイス Cookie（`__Host-ltcs_did`）・デバイスキー（`X-Device-Key`）・サービスキー（`Authorization: Bearer`）・LiveKit の署名・（第 2 段階）メトリクス用のトークン |
| 状態を変える要求 | `Content-Type: application/json`・`X-LTCS: 1`・`Origin` が自オリジン（[03](03_accounts_auth.md) §13）。機器・サービス向けは対象外 |
| 本文の大きさ | JSON は 32 KB まで（`/api/sys/settings` だけ 256 KB。利用規約・プライバシーポリシーが各 20,000 文字のため）。LiveKit の Webhook は 64 KB、PIP の画像は `OVERLAY_MAX_BYTES`（既定 1 MiB）まで。超えたら 413（コードは `VALIDATION_ERROR`） |
| エラーの形 | `{"error": {"code": "…", "message": "…", "details"?: {…}}}`（v1 と同じ） |
| 見えないリソース | 404（存在を明かさない。[04](04_roles_permissions.md) §7） |
| ページ（HTML） | 未ログインならログインへ（`returnTo` 付き）。見られないものは 404 ページ。画面の中のデータは API で取り直す |
| 段階 | 表の「段階」が 2 の API は、第 1 段階ではルートを作らない（404）。パスは予約しておく |

| コード | HTTP | 意味 |
|---|---|---|
| `UNAUTHENTICATED` | 401 | ログインしていない・セッション切れ |
| `REAUTH_REQUIRED` | 403 | 10 分以内の本人確認（再認証）が要る。SSO の連携・解除と外部 IdP の設定の変更は 2026-11-30 から第 1 段階、ほかは第 2 段階（[03](03_accounts_auth.md) §11）。401 ではないので、画面はログインへ送らず、本人確認をしてから送り直す |
| `NO_PASSKEY` | 409 | 本人確認に使うパスキーが 1 つも登録されていない（画面は連携済みの外部 SSO での本人確認へ進む。2026-11-30） |
| `IDP_UNAVAILABLE` | 502 | 外部 SSO の IdP に接続できない（開始のとき。2026-11-30） |
| `FORBIDDEN` | 403 | 見えているが、その操作はできない |
| `NOT_FOUND` | 404 | 無い、または見られない |
| `MEMBERSHIP_PENDING`・`TENANT_SUSPENDED` | 403 | 承認待ち・テナント停止中 |
| `RECOVERY_NOT_ALLOWED` | 403 | その人には回復リンクを出せない（ほかのテナントにも所属・管理者・停止中のアカウント） |
| `VALIDATION_ERROR` | 400（本文が大きすぎるときは 413） | 入力の誤り（`details` に項目）・JSON の形式の誤り |
| `NG_WORD` | 400 | NG 語を含むため投稿できない（NG 語の方式が「投稿させない」のとき。伏字にする方式では返さない。§2.10） |
| `INVALID_IMAGE` | 400 | PIP の画像が WebP でない（`POST /api/overlay/push`。v1 と同じ） |
| `OVERLAY_STORAGE_FULL` | 507 | 保持する PIP の画像の合計の上限（`OVERLAY_TOTAL_MAX_BYTES`。既定 64 MiB。全テナントの合計）を超える（`POST /api/overlay/push`。2026-12-01。[08](08_devices.md) §9） |
| `OVERLAY_RETRY` | 503 | PIP の画像の受け取りが 5 分を越えて続き、その間の取り消し（無効化・再発行・削除）を確かめられない（`POST /api/overlay/push`。送り直せば通る。ふつうは起きない。2026-12-01。[08](08_devices.md) §9） |
| `CONFLICT` | 409 | 重複（slug など）・状態の競合 |
| `PROGRAM_LIVE` | 409 | （2026-12-09 から使っていない。前は、配信中の演目の中継サーバの変更を断った。[07](07_media_servers.md) §4） |
| `PROGRAM_CLOSED` | 403 | 受付を終了した演目には投稿できない（§2.10） |
| `COMMENT_HIDDEN` | 409 | 非表示になったコメントは本人も編集できない（§2.10） |
| `VIDEO_CLOSED` | 403 | 一般参加者への映像の公開が OFF（視聴のトークン。[07](07_media_servers.md) §17） |
| `PRESENTER_EDIT_OFF` | 403 | 発表者が題名・説明を編集できない設定（[04](04_roles_permissions.md) §4.6） |
| `LAST_ADMIN` | 409 | 最後のテナント管理者・サーバ管理者は外せない |
| `QUOTA_EXCEEDED` | 409 | テナントの利用上限（第 2 段階。`details` に上限の種類と値） |
| `RATE_LIMITED` | 429 | 回数の上限（HTTP は `Retry-After` を付ける）。Socket の操作は、どのイベントも接続ごとの制限でこのコードを返すことがある（§4.1） |
| `MEDIA_SERVER_UNAVAILABLE` | 503 | 中継サーバが無効・未割当 |
| `PREVIEW_UNCONFIGURED` | 503 | 一括プレビューの変換キーがどの中継サーバにも無い（§2.6） |
| `INTERNAL` | 500 | サーバの中の失敗（中身は返さず、ログにだけ出す）。DB（ltcs_system）の接続の空きを 5 秒（`DB_POOL_WAIT_MS`）待っても取れなかった要求もこれになる（専用のコードは無い。2026-12-01。[05](05_database.md) §8） |

- 上の表は HTTP と Socket の応答（ack。§4.5）で共通。`TIMEOUT` はサーバが返すコードではなく、Socket の応答が無いときに画面の側で作る（§4.1）。
- Socket の接続そのものを断るときの理由（`UNAUTHENTICATED`・`FORBIDDEN_ORIGIN`・`TOO_MANY_CONNECTIONS`）は §4.1。
- `MEDIA_SERVER_BUSY` はエラーではなく、応答に添える警告（`warnings`。§2.12）。

## 2. REST API

### 2.1 認証・アカウント

| メソッド・パス | 認証 | 内容 | 段階 |
|---|---|---|---|
| `POST /api/auth/passkey/options` | — | ログインの options（`flowId`） | 1 |
| `POST /api/auth/passkey/verify` | — | ログイン → Cookie | 1 |
| `POST /api/auth/signup/options` | — | 登録開始（招待トークン `invite`、またはアカウントでの参加を受けるゲスト参加リンクのトークン `guestLink`（2026-12-04。[03](03_accounts_auth.md) §7.1）・メール・ニックネーム・同意）→ パスキー作成の options | 1 |
| `POST /api/auth/signup/complete` | — | パスキー登録 → アカウント・所属・Cookie | 1 |
| `POST /api/auth/recovery/options`・`/complete` | 回復リンクのトークン | 新しいパスキーの登録（ほかのセッションは失効）。管理者が出したリンクは、使うとき（両方）にも発行のときの条件を確かめ直す。外れていれば 404（「このリンクは使えません」。理由は出さない）で、そのリンクは失効し、監査ログに `recovery.reject` が残る（CLI のリンクは確かめ直さない。2026-12-01。[03](03_accounts_auth.md) §12.2） | 1 |
| `POST /api/auth/logout` | ログイン | ログアウト（この端末） | 1 |
| `GET /api/me` | ログイン | 自分・所属（テナント名・状態）・ロール・画面で使う権限の要約・パスキーの数 | 1 |
| `GET /api/me/nav?tenant=&event=` | ログイン（ゲスト・未ログインは 401。画面は枠を出さない） | 共通の枠（下のタブ・左のメニュー）の中身: サイト名・自分・テナント（指定が無ければ前回のテナント、所属が 1 つならそれ）・開いている大会と使える運営の画面（大会の `manage`・`moderate`、トラックごとに `operate`・映像を見られるか `watch`。07 §17）・開催中の大会・運営する大会・自分の演目・テナント管理（承認待ちの数）・サーバ管理（[09](09_portal_pwa.md) §3.1・§7.5） | 1（2026-11-30） |
| `PATCH /api/me` | ログイン | ニックネーム・メールアドレス（未確認のまま保存）・前回のテナント | 1 |
| `GET /api/me/passkeys`・`POST /api/me/passkeys/options`→`POST`・`PATCH /{id}`・`DELETE /{id}` | ログイン（追加の 2 つは、10 分以内の本人確認が要る。古ければ 403 `REAUTH_REQUIRED`。2026-12-01。[03](03_accounts_auth.md) §11。第 2 段階は削除にも再認証） | パスキー（追加は options で flowId を受けてから登録の 2 段階） | 1 |
| `GET /api/me/sessions`・`DELETE /{id}`・`DELETE`（全部） | ログイン | ログイン中の端末 | 1 |
| `POST /api/me/tenants/{tenant}/leave` | ログイン | テナントからの脱退 | 1 |
| `DELETE /api/me` | ログイン（第 1 段階はニックネームの入力、第 2 段階は再認証） | 退会 | 1 |
| `POST /api/auth/reauth/options`・`/verify` | ログイン | 本人確認（パスキー。自分のパスキーだけ受け、セッションの `authed_at` を今にする。[03](03_accounts_auth.md) §11）。パスキーが 1 つも無ければ `options` が 409 `NO_PASSKEY`。そのとき、画面は連携済みの外部 SSO（`intent: reauth`）での本人確認へ進む | 1（2026-11-30） |
| `POST /api/me/recovery-code` | ログイン・再認証 | 回復コードの作成・作り直し（表示は 1 回） | 2 |
| `POST /api/auth/recovery-code/options`・`/complete` | 回復コード | 新しいパスキーの登録 | 2 |
| `GET /api/auth/sso/providers` | — | 使える外部 SSO（`[{slug, kind, name, signup}]`。ログイン・招待の画面のボタン） | 1（2026-11-30） |
| `POST /api/auth/sso/{idp}/start` | `intent` による（`login`・`signup` はだれでも、`link`・`reauth` はログイン。`link` は本人確認） | 外部 SSO の開始。`{intent, invite?, returnTo?}` → `{url}`（IdP の認可 URL）と結び付けの Cookie（`__Host-ltcs_sso`。[03](03_accounts_auth.md) §9.2）。`link` で本人確認が古ければ 403 `REAUTH_REQUIRED`、IdP に接続できなければ 502 `IDP_UNAVAILABLE` | 1（2026-11-30） |
| `GET /auth/sso/{idp}/callback` | state と結び付けの Cookie | IdP からの戻り（`/api` の外。query だけで受け、POST は受けない）。処理の後に画面へ 303 で移す。失敗はログイン・招待・アカウント設定の画面に `?sso=<理由>` を付けて戻す | 1（2026-11-30） |
| `GET /api/auth/sso/signup` | SSO の登録の途中（Cookie） | IdP から受け取った登録の初期値（IdP の名前・メール・名前） | 1（2026-11-30） |
| `POST /api/auth/sso/signup/complete` | SSO の登録の途中（Cookie） | `{email, nickname, acceptTerms}` → アカウント・連携・所属・セッション（`next` を返す） | 1（2026-11-30） |
| `GET /api/me/identities`・`DELETE /{id}` | ログイン（解除は本人確認） | SSO の連携の一覧（`providers`: 使える IdP と、止めた IdP でも連携済みのもの。連携済みなら IdP 上のメール・日時）・ログイン方法の数（`loginMethods`）・本人確認から 10 分以内か（`recentlyAuthed`）・解除（最後のログイン方法は 409） | 1（2026-11-30） |
| `GET /api/me/notifications`・`POST /api/me/notifications/read` | ログイン | 通知の一覧・既読 | 2 |
| `GET /api/push/public-key`・`POST`・`DELETE /api/me/push-subscriptions` | ログイン | プッシュの購読（端末ごと・種類の選択） | 2 |

### 2.2 招待・ゲスト

| メソッド・パス | 認証 | 内容 | 段階 |
|---|---|---|---|
| `GET /api/invites/{token}` | — | テナント名・承認方式・種類（参加／発表者: 大会名・演目名）・使えるか | 1（発表者は 2） |
| `POST /api/invites/{token}/accept` | ログイン | 参加申請（自動承認なら即メンバー）・発表者の招待なら指名 | 1（発表者は 2） |
| `GET /api/guest-links/{token}` | — | 大会名・テナント名・注意書き・使えるか。2026-12-04 から、入口の組み合わせ（`guest`: ゲスト参加を受けるか・`account`: `none`・`manual`・`auto`）と、開いた人の状態（`loggedIn`・`membership`・`me: {nickname}`・`member`・`joined`・`next`・`eventPath`）も返す（[03](03_accounts_auth.md) §7.1） | 1 |
| `POST /api/guest-links/{token}/join` | — | ニックネーム → ゲスト Cookie（ゲスト参加を受けないリンクは 403） | 1 |
| `POST /api/guest-links/{token}/accept` | ログイン | ログイン済みの人が、このリンクからテナントに参加する（2026-12-04。自動承認なら即メンバー。応答は `{status, next}`。`next` は有効なら大会ページ・申請中は null。アカウントでの参加を受けないリンクは 403） | 1 |
| `PATCH /api/guest/me`・`POST /api/guest/leave` | ゲスト | ニックネームの変更・退出 | 1 |

### 2.3 ポータル・大会の閲覧

| メソッド・パス | 権限 | 内容 |
|---|---|---|
| `GET /api/t/{tenant}` | `tenant.view` | テナントと自分のロール |
| `GET /api/t/{tenant}/events` | `tenant.view` | 見られる大会（開催中・今後・過去） |
| `GET /api/t/{tenant}/my-programs` | `tenant.view` | 自分が発表者の演目（大会・トラック・予定時刻・状態・発表ページの URL・発表者が題名・説明を編集できるか `editable`。04 §4.6） |
| `GET /api/t/{tenant}/e/{event}` | `event.view` | 大会・トラック・演目・オンエア・注意書き `notice`（大会 → テナント → サーバ → 組み込みの既定）・サイト名 `siteTitle`（サーバの設定。無ければ null。2026-12-01）（運用メモは含めない） |
| `GET /api/legal/{terms\|privacy}` | —（ログイン不要） | 利用規約・プライバシーポリシーの文面 `{title, siteTitle, text, updatedAt}`（サーバの設定に入れた文面。入っていなければ `text` は null。`/terms`・`/privacy` のページが使う。登録・ゲスト参加の前に読めるよう、ログインは要らない。[09](09_portal_pwa.md) §7.4） |

### 2.4 テナント管理

| メソッド・パス | 権限 | 内容 | 段階 |
|---|---|---|---|
| `GET /api/t/{tenant}/admin/members?status=` | `tenant.members` | メンバー・申請の一覧（メールと、外部 SSO（IdP）で確かめられたか `emailIdpVerified`。`emailVerified` はメールを確かめないので常に false。画面は一覧の上に「本人の申告」と示し、IdP で確かめられたものにだけ「確認済み」と付ける。[03](03_accounts_auth.md) §2。`GET /api/me`・`GET /api/sys/users` も同じ項目） | 1 |
| `PATCH /api/t/{tenant}/admin/members/{userId}` | `tenant.members` | 承認・却下・参加禁止・解除（承認時、発表者の招待で来た人は指名も） | 1 |
| `DELETE /api/t/{tenant}/admin/members/{userId}` | `tenant.members` | 除名 | 1 |
| `POST /api/t/{tenant}/admin/members/{userId}/recovery-link` | `tenant.recovery`（第 2 段階は再認証） | 回復リンクの発行（表示は 1 回。対象外なら `RECOVERY_NOT_ALLOWED`） | 1 |
| `POST`・`DELETE /api/t/{tenant}/admin/roles` | `tenant.roles` | テナント管理者・大会管理者の指名・解除 | 1 |
| `GET`・`POST`・`DELETE /api/t/{tenant}/admin/invites[/{id}]` | `tenant.invites` | 招待リンク（作成時と一覧（再表示）で URL を返す。QR は返さない。管理画面はコピーして渡す。2026-12-01 利用者の判断「実態に合わせる」。[03](03_accounts_auth.md) §1） | 1 |
| `GET`・`POST`・`PATCH`・`DELETE /api/t/{tenant}/admin/guest-links[/{id}]` | `tenant.guest_links` | ゲスト参加リンク（2026-12-04: 作成と `PATCH` で入口の組み合わせ `guestEnabled`・`accountMode` を決める・変える。一覧にも返す。[03](03_accounts_auth.md) §7.1。一覧は `?eventId=` で大会を絞れる。招待リンクと同じく URL だけを返す。会場の画面に出す参加 QR は別の機能。§2.5 の `qr-link`・§4.5 の `track:join`） | 1 |
| `GET`・`POST`・`PATCH`・`DELETE /api/t/{tenant}/admin/devices[/{id}]` | `tenant.devices` | デバイスの台帳。無効化（`PATCH` の `status: disabled`）と削除は、すでに出したものにも効かせる: キオスクはセッションを失効して開いている画面を切り、NanoKVM はホームの中継サーバの部屋 `lt-dev-<code>` から外し、オーバーレイ送出は前に送られた画像を消す（2026-12-01。中継サーバに届かないときは記録して、操作は成功させる）。NanoKVM の無効化（`PATCH`）と削除の応答には、中継サーバの部屋から外せたかの `kicked`（true＝届いた、false＝届かなかった・待つ上限 `DEVICE_KICK_WAIT_MS` に間に合わなかった）を足す（`{device, kicked}`・`{ok, kicked}`。外す依頼をしないときは載せない。残った接続は 1 分ごとの照合が外す。[08](08_devices.md) §6） | 1 |
| `POST /api/t/{tenant}/admin/devices/{id}/key` | `tenant.devices` | キーの発行・再発行（平文はこの応答だけ）。再発行（前のキーが有るとき）は、無効化と同じく、キオスクの画面を切り、NanoKVM を中継サーバの部屋から外し、オーバーレイ送出の前の画像を消す（2026-12-01。初めての発行では何も切らない）。応答は `{key, kioskUrl?（キオスク）, kicked?（NanoKVM の再発行。無効化と同じ意味）}` | 1 |
| `PUT`・`DELETE /api/t/{tenant}/admin/devices/{id}/events/{eventId}` | `tenant.devices` | 入力デバイスの括り付け・解除 | 1 |
| `PUT`・`DELETE /api/t/{tenant}/admin/devices/{id}/assignment` | `tenant.devices` | 出力デバイスの大会への割当・解除 | 1 |
| `GET`・`POST /api/t/{tenant}/admin/events` | `tenant.events` | テナント管理の大会の一覧（§2.9・§2.12）・大会の作成（「メイン」トラックも作る） | 1 |
| `PATCH`・`DELETE /api/t/{tenant}/admin/events/{id}` | `tenant.events` | 公開・終了・削除 | 1 |
| `GET`・`PATCH /api/t/{tenant}/admin/settings` | `tenant.settings` | テナント設定・既定の中継サーバ・（第 2 段階）発表者の招待の可否と承認方式 | 1 |
| `GET`・`POST`・`DELETE /api/t/{tenant}/admin/ng-words` | `tenant.settings` | テナント共通の NG 語 | 1 |
| `GET /api/t/{tenant}/admin/export` | `tenant.export`・再認証 | テナントの全データ（JSON） | 2 |
| `GET /api/t/{tenant}/admin/audit?from=&to=&action=&actor=` | `tenant.audit` | 監査ログ | 2 |
| `GET /api/t/{tenant}/admin/usage` | `tenant.settings` | 利用上限と現在の使用量 | 2 |

### 2.5 大会管理・進行・モデレーション

| メソッド・パス | 権限 | 内容 | 段階 |
|---|---|---|---|
| `GET`・`PATCH /api/t/{tenant}/e/{event}/manage` | `event.manage` | 大会の情報・設定（応答の中身は §2.9・§2.12） | 1 |
| `POST`・`PATCH`・`DELETE /api/t/{tenant}/e/{event}/tracks[/{id}]`・`PUT …/tracks/order` | `event.manage` | トラック（PATCH の `viewerVideo`: true・false・null（大会に従う）で一般参加者への映像の公開の上書き。PATCH の応答の `track` に、上書きの値 `viewerVideoSetting`（無ければ null）と実効の値 `viewerVideo` を入れる。[07](07_media_servers.md) §17。PATCH で `defaultMediaServerId` を送ると、そのトラックの演目も必ず同じ中継サーバへ移る（配信中の演目も。配信は切れる）。応答に `moved`（移した数）・`cut`（配信中だった演目の題名）・`warnings`（移した先の同時配信の目安。[07](07_media_servers.md) §16）。2026-12-09 から（前は `movePrograms: true` を付けたときだけ・配信中は残した）。[07](07_media_servers.md) §4） | 1 |
| `POST`・`PATCH`・`DELETE /api/t/{tenant}/e/{event}/programs[/{id}]` | `event.manage` | 演目（PATCH でトラックの移動も。中継サーバは選べない＝いつもトラックの中継サーバ。`mediaServerId` を渡すと 400。応答の `program.mediaServerId` は読むだけ。[07](07_media_servers.md) §4。`presenterEdit`: true・false・null（大会に従う）で発表者の編集の上書き。04 §4.6） | 1 |
| `POST /api/t/{tenant}/e/{event}/programs/media-server` | `event.manage` | （作らない。2026-12-09。演目はトラックの中継サーバに付いていくので、トラックの中継サーバを変えれば足りる。[07](07_media_servers.md) §4） | — |
| `GET /api/t/{tenant}/e/{event}/member-search?q=` | `tenant.member_lookup` | 発表者・スタッフの候補（ニックネーム・一部を伏せたメール）。応答 `{members: [{userId, nickname, email}], more}`。**`q` が空なら有効なメンバーの全員**（一覧から選ぶ画面のため。2026-12-02。[09](09_portal_pwa.md) §7.10）。探し方はニックネームの一部か、メールアドレスの完全一致（前方一致では探さない。伏せたメールを復元させないため）。ニックネームの順で最大 300 件、続きがあれば `more: true`（画面は、打った文字で探させる） | 1 |
| `POST`・`DELETE /api/t/{tenant}/e/{event}/programs/{id}/presenters[/{userId}]` | `event.manage` | 発表者の指名・解除 | 1 |
| `GET /api/t/{tenant}/e/{event}/programs/{id}/own` | `program.present` | 発表ページ用: 題名・説明と、いま発表者として編集できるか（`editable`。設定が「できる」で、`program.edit_own` を持つ）。[04](04_roles_permissions.md) §4.6 | 1（2026-11-30） |
| `PATCH /api/t/{tenant}/e/{event}/programs/{id}/own` | `program.edit_own` | 発表者による題名・説明の編集（ほかのキーは 400。設定が「できない」なら 403 `PRESENTER_EDIT_OFF`）。変えたら `program:update` | 1（2026-11-30） |
| `GET`・`POST`・`DELETE /api/t/{tenant}/e/{event}/ng-words` | `event.moderate` | 大会の NG 語 | 1 |
| `PUT /api/t/{tenant}/e/{event}/qr-link` | `event.manage` | 会場 QR に出すゲストリンク | 1 |
| `GET /api/t/{tenant}/e/{event}/devices` | `event.devices_view` | 括り付けた入力と割り当てられた出力 `{devices: [{id, code, kind, ioClass, name, status, lastSeenAt, live, assignment?}]}`（`live` は NanoKVM だけ。W8） | 1 |
| `PATCH /api/t/{tenant}/e/{event}/outputs/{deviceId}` | `event.outputs` | 出力デバイスの割当先（トラック・演目）・表示モード | 1 |
| `GET /api/t/{tenant}/e/{event}/programs/{id}/comments` | `event.view` | 表示中のコメント（直近 200 件・`?limit=` で 500 件まで）・投影・自分のリアクション・自分の投稿者の鍵（`me.author`。この大会の鍵。§2.10） | 1 |
| `GET /api/t/{tenant}/e/{event}/programs/{id}/comments?all=1` | `event.moderate`（担当トラック） | 非表示を含むコメント（直近 2000 件）・投影 | 1 |
| `POST /api/t/{tenant}/e/{event}/comments/{id}/hide`・`/unhide`・`DELETE …/comments/{id}` | `event.moderate`（担当トラック） | 非表示・再表示・削除 | 1 |
| `POST /api/t/{tenant}/e/{event}/programs/{id}/projection`・`POST …/comments/{id}/flow` | `event.operate`（担当トラック） | 投影・もう一度流す（モデレーター画面から） | 1 |
| `GET /api/t/{tenant}/e/{event}/tr/{track}/overlay.webp?v=` | `event.view`（W8 で割り当てたキオスクも） | トラックの PIP の画像（メモリ。版が同じ再取得は 304）。出すのは、送出元のデバイスが有効のときだけ（無効・送出元なし・画像なしは 404。2026-12-01） | 1 |
| `GET`・`POST`・`DELETE /api/t/{tenant}/e/{event}/staff[/{id}]` | `event.manage` | 運営スタッフの指名・解除（`{userId, trackIds: [] \| null}`。null＝全トラック） | 2 |
| `GET`・`POST`・`DELETE /api/t/{tenant}/e/{event}/programs/{id}/presenter-invites[/{inviteId}]` | `event.presenter_invites` | 発表者の招待リンク（作成時と再表示で URL。招待リンクと同じく QR は返さない。§2.4） | 2 |
| `GET /api/t/{tenant}/e/{event}/export?format=csv\|json&hidden=0\|1` | `event.export` | コメントの書き出し（演目・トラック・時刻・表示名・本文・リアクション数・状態） | 2 |

### 2.6 配信（ブラウザ向け。パスは v1 と同じ `/api/livekit/*`、認可だけ変わる）

| メソッド・パス | 権限 | 内容 |
|---|---|---|
| `POST /api/livekit/publish-token {programId}` | `program.publish` | `{url, token, room, publishAudio, streamQuality, composed, fallbackUrl?}`（演目の中継サーバ。`streamQuality` は大会 → テナントの設定で、発表ページが画質を決める。`composed` はサーバ合成のトラックか。合成のときだけ送出コーデックを選べる。09 §2.10）。第 2 段階は同時配信数の上限も判定 |
| `POST /api/livekit/publish-stopped {programId}` | `program.publish` | 発表者が自分で配信を止めた（「配信停止」・ブラウザの「共有を停止」）ことの知らせ（2026-12-07。[09](09_portal_pwa.md) §7.17）。発表ページが、切る前に送る。応答 `{ok: true}`。LT は、その演目に「発表者が止めた」の印を付ける（メモリの中だけ。その演目の部屋で次に映像の送出が始まったら消える。LT を起動し直すと消える）。印は、演目の表現の `stopped` と `live:status` の `stopped` で画面へ、サーバ合成の仕事の `scene.program.stopped` で合成プログラムへ伝わる |
| `POST /api/livekit/view-token {programId}` または `{trackId}` | `event.view`／割り当てたキオスク（W8） | 視聴 `{programId, url, token, room, sourceId, sourceKind}`。演目の実効ソース（画面共有か NanoKVM か）を解決し、そのサーバの URL を返す。`{trackId}` はオンエアの演目（待機なら `{programId: null}`）。画面は `url` と `room` で映像の切替（ダブルバッファ）を見分ける。トラックの一般参加者への映像の公開が OFF なら、運営（`event.operate`）とキオスク以外は `403 VIDEO_CLOSED`（[07](07_media_servers.md) §17） |
| `POST /api/livekit/preview-token {programId, kind?}` または `{deviceId, trackId}` | `event.operate` | 1 ソースのプレビュー `{url, token, room, sourceId, sourceKind}`（30 分）。`{programId}` は演目の実効ソース（オーバーレイ編集）、`{programId, kind: "screen"}` は入力ソースによらず演目の画面共有の部屋（会場コントロールの行の「プレビュー」。v1 と同じ。2026-12-01）、NanoKVM はトラックの大会に括り付けたものだけ。`kind` が `"screen"` 以外・`deviceId` と一緒なら `400 VALIDATION_ERROR` |
| `POST /api/livekit/multiview-token {trackId}` | `event.operate` | 一括プレビュー（需要を延長。既定 30 秒・`PREVIEW_DEMAND_TTL_MS`）。`{ttlSec, onAirProgramId, tiles, devices, servers: [{url, room, token}]}`（中継サーバごとの接続。[07](07_media_servers.md) §15）。変換キーがどのサーバにも無ければ `503 PREVIEW_UNCONFIGURED` |
| `POST /api/livekit/devices-status {eventId}` | `event.devices_view` | 括り付けた入力デバイス `{devices: [{id, code, kind, name, status, live}]}`（`live` は NanoKVM だけ。ほかは null。NanoKVM には、演者映像に選ばれていればそのトラックの `cameraTrackId`。2026-12-06） |
| `POST /api/livekit/camera-token {trackId}` | `event.operate` | 演者映像の送出（ブラウザのカメラ。2026-12-06）`{url, token, room}`。部屋は `lt-cam-<トラックID>`。使わないトラック・入力が NanoKVM のトラックは `409`（[14](14_presenter_camera.md) §10.2） |
| `POST /api/livekit/camera-stopped {trackId}` | `event.operate` | カメラ入力のウィンドウで「停止」を押した（中継サーバから切る前に）。そのトラックに「カメラを自分で止めた」の印（次に送り始めたら消える）。割込みの最後の絵を残さない。`{ok: true}`（2026-12-08。[14](14_presenter_camera.md) §7.1） |
| `POST /api/livekit/camera-diag {trackId, …}` | `event.operate` | カメラ入力のウィンドウの送出の状態（送っている間 6 秒ごと。取り込み・符号化・描画のコマ数、処理の遅れ、隠れ扱いか。`start`・`stop`）。サーバのログ `[camdiag]` に、異常が起きた・戻った瞬間と 1 分ごとの要約を残すだけ（DB には残さない）。`{ok: true}`（2026-12-08。[14](14_presenter_camera.md) §5.1.1） |
| `POST /api/livekit/view-token {trackId, kind: "camera"}`・`preview-token {trackId, kind: "camera"}` | `event.view`／`event.operate` | トラックの演者映像の視聴・プレビュー（2026-12-06）。視聴は、一般参加者への映像の公開が OFF なら `403 VIDEO_CLOSED`（上の視聴と同じ）。使わないトラックは `404`。一括プレビューの応答には `camera`（演者映像のタイル）が入る |
| `POST /api/livekit/view-token {trackId, kind: "stage"}` | `event.view`／割り当てたキオスク | サーバ合成の完成映像の視聴 `{url, token, room: "lt-out-<トラックID>", composed: true}`（2026-12-06。[16](16_server_compose.md) §7.1）。一般参加者への映像の公開が OFF なら `403 VIDEO_CLOSED`（上の視聴と同じ）。そのトラックがいまサーバ合成でなければ `409 CONFLICT`（画面は端末合成として取り直す。入り直しの後の確かめにも使う） |

### 2.7 機器・サービス向け（**パス・認証・応答の形は v1 と同じ**。現場の機器の設定を変えない）

| メソッド・パス | 認証 | 内容 |
|---|---|---|
| `POST /api/kiosk/resolve` | デバイスキー（キオスク） | 割当先の解決（v1 の応答の項目＋`trackName` 等）。デバイス Cookie も発行 |
| `POST /api/overlay/push` | デバイスキー（オーバーレイ送出）・CORS | 画像の送信（v1 の `?slug=` は受け付けて無視。画像はデバイスに付く）。応答 `{ok, version, tracks: 送出先のトラックの数, overlay}`（`overlay` は v1 と同じ形 `{hasImage, version, x, y, w, h, lockGeometry, imageUrl}`。位置・大きさ・位置固定は送出先がちょうど 1 トラックのときだけ。2026-12-01）。保持する画像の合計の上限を超える送信は 507 `OVERLAY_STORAGE_FULL`（差し替えは前の画像の分を差し引いて数える）。受け取りの途中でデバイスの無効化・キーの再発行・削除が確定したら 403（消した後に前のキーの画像が戻らない。どちらも 2026-12-01。受け取りはデバイスの行をロックしないので、送り続けても無効化・再発行・削除を待たせない。5 分を越えて続いた受け取りは 503 `OVERLAY_RETRY`。[08](08_devices.md) §9） |
| `GET /api/overlay/state` | デバイスキー（オーバーレイ送出）・CORS | 送信の結果の確かめ `{ok, hasImage, version, imageUrl, tracks: [{trackId, x, y, w, h, lockGeometry}], overlay}`（v1 の `GET /api/events/{slug}/overlay` の代わり。v2 の画像はデバイスに付くので、パスと認証は v1 と変えた。2026-12-01） |
| `GET /api/overlay/image.webp?v=` | 同 | このデバイスのいまの画像（無ければ 404・同じ版の再取得は 304。v1 の `…/overlay.webp` の代わり。2026-12-01） |
| `POST /api/livekit/device-token` | デバイスキー（NanoKVM。`X-Device-Key` か本文の `{deviceId, key}`） | ホームの中継サーバの `{url, roomId, room, publishAudio, token, deviceId}`（v1 の形＋`room`）。トークンには、参加者の metadata としてキーの世代 `{"keyGen": …}` を入れる（応答の形と有効期間の 6 時間は変えない。2026-12-01。[08](08_devices.md) §8） |
| `POST /api/livekit/preview-jobs` | サービスキー（中継サーバごと。`Authorization: Bearer`） | その中継サーバの変換ジョブ（v1 の形。知らないキーは 403、停止中のサーバは 503）。本文に `host`（その機械の CPU・メモリ・ネットワーク）があれば、メトリクス画面用に覚える（2026-12-03。[07](07_media_servers.md) §18.2） |
| `POST /api/livekit/compose-jobs` | 合成キー（中継サーバごと。`Authorization: Bearer`） | サーバ合成の仕事（いま合成するトラック・画面の状態・トークン）。`since` が今の版と同じなら、変化があるまで応答を待つ（[16](16_server_compose.md) §6.2）。知らないキーは 403、停止中のサーバは 503。相手が応答の前に接続を閉じたら、待ちをすぐ解く。本文の `stats`（トラックごとの状態）は形を確かめて覚える（2026-12-06） |
| `GET /api/livekit/compose-overlay?trackId=…` | 合成キー | 仕事のトラックの外部 PIP の画像（[16](16_server_compose.md) §6.2） |
| `POST /api/livekit/webhook` | LiveKit の署名（`iss`＝中継サーバの API Key） | 配信状態（200 か 401 だけ。本文が 64 KB を超えたら 413。§1）。NanoKVM の部屋への入室（`participant_joined`）では、トークンのキーの世代を確かめ、今のキーのものでなければ部屋から外す（応答は待たせない。2026-12-01。[07](07_media_servers.md) §7）。合成プログラムの identity（`lt-compose-…`）での入室も、トークンの合成キーの世代を確かめ、今のキーのものでなければ外す（2026-12-06。[16](16_server_compose.md) §11） |
| `GET /healthz` | — | 死活（DB に接続できるか）。**実装済み（W11）**: `ltcs_app` で `SELECT 1`（2 秒で打ち切り）→ `200 {status: "ok", db: "ok"}` ／ `503 {status: "error", db: "error"}`（理由はログだけ）。`Cache-Control: no-store`。ログイン・静的ファイルより前に置く |
| `GET /metrics`（第 2 段階） | `Authorization: Bearer <METRICS_TOKEN>` | Prometheus のテキスト形式（§5） |

### 2.8 サーバ管理

| メソッド・パス | 権限 | 内容 | 段階 |
|---|---|---|---|
| `GET`・`POST`・`PATCH /api/sys/tenants[/{id}]` | `sys.tenants` | テナント | 1 |
| `POST /api/sys/tenants/{id}/admins`・`DELETE /api/sys/tenants/{id}/admins/{userId}` | `sys.tenants` | テナント管理者の指名（本文 `{userId}`）・解除（解除する人はパスで指定する。テナント側のロールの解除（§2.9）とは形が違う）。自分を加える＝立ち入りも。第 2 段階で通知 | 1 |
| `GET`・`POST`・`PATCH`・`DELETE /api/sys/media-servers[/{id}]` | `sys.media_servers` | 中継サーバ（秘密は書くだけ・表示しない） | 1 |
| `POST /api/sys/media-servers/{id}/test` | `sys.media_servers` | 疎通確認（RoomService の一覧取得） | 1 |
| `POST /api/sys/media-servers/{id}/preview-key` | `sys.media_servers` | 縮小変換のサービスキーの発行（表示は 1 回。前のキーは無効。W7） | 1 |
| `POST`・`DELETE /api/sys/media-servers/{id}/compose-key` | `sys.media_servers` | サーバ合成の合成キーの発行（表示は 1 回。前のキーは無効）・削除（合成サーバでなくなる）。[16](16_server_compose.md) §6.1 | 1 |
| `GET /api/sys/metrics` | `sys.metrics` | サーバの状態（LT サーバと中継サーバの、いまの値と直近 1 時間の推移。メモリにだけ持つ。2026-12-03。[07](07_media_servers.md) §18.3） | 1 |
| `PUT /api/sys/tenants/{id}/media-servers` | `sys.media_servers` | テナントが使えるサーバと既定 | 1 |
| `PUT /api/sys/tenants/{id}/iot-numbers` | `sys.iot_numbers` | テナントが使える IoT 番号 | 1 |
| `GET`・`PATCH /api/sys/users[/{id}]` | `sys.users` | アカウントの一覧・停止・再開 | 1 |
| `POST /api/sys/users/{id}/recovery-link` | `sys.users` | 回復リンクの発行（サーバ管理者は対象外。CLI で） | 1 |
| `GET`・`PATCH /api/sys/settings` | `sys.settings` | サーバの設定 | 1 |
| `GET /api/sys/idps`・`PUT`・`DELETE /api/sys/idps/{google\|github}` | `sys.idps`（変更は本人確認。古ければ 403 `REAUTH_REQUIRED`） | 外部 SSO の設定。取得は Google・GitHub の両方の一覧 `{idps: [...]}` だけ（種類ごとの GET は無い）。登録・変更（PUT）と削除（DELETE）は種類ごと（秘密は返さない。リダイレクト URI を返す。連携している人が居る IdP の削除は 409） | 1（2026-11-30） |
| `PUT /api/sys/tenants/{id}/quotas` | `sys.quotas` | 利用上限 | 2 |
| `GET /api/sys/audit` | `sys.audit` | 全体の監査ログ | 2 |

### 2.9 第 1 段階の実装（W5。2026-11-29）

**実装済み**: §2.3（ポータル・大会の閲覧）、§2.4（デバイスを除く）、§2.5（モデレーション・進行・デバイスの割当先を除く）、§2.8（縮小変換のサービスキーを除く）。残りは W6（モデレーション・進行・投影）・W7（中継サーバのサービスキー・配信）・W8（デバイス）。

| 置き場所 | 中身 |
|---|---|
| `src/domain/` | 業務の処理（`tenants.js`・`members.js`・`events.js`・`ngWords.js`・`common.js`）。テナント配下は ltcs_app の `withTenant`（RLS）で呼ぶ |
| `src/http/` | `portalRoutes.js`（§2.3）・`tenantAdminRoutes.js`（§2.4）・`eventRoutes.js`（§2.5）・`sysRoutes.js`（§2.8。ltcs_system） |
| 試験 | `test/domain/admin.test.js`（テナント管理・サーバ管理 10 件）・`test/domain/events.test.js`（大会の管理・ポータル 6 件） |

決めたこと・明確にしたこと:

- `GET /api/t/{tenant}/e/{event}` は、大会・トラック・演目（発表者を含む。運用メモ・中継サーバは含めない）に加え、`notice`（大会 → テナント → サーバ → 組み込みの既定の順。組み込みは v1 の文言。2026-12-01）・`siteTitle`（サーバの設定のサイト名。無ければ null）・`viewer`（利用者・ゲスト・キオスクのどれか `kind` と、ニックネーム（キオスクはデバイスの名前））・`can`（画面の出し分け用の `event.participate`・`manage`・`operate`・`moderate`）を返す。管理用（`/manage`）は運用メモ・中継サーバ・大会の設定・会場 QR のリンクも返す。
- `GET /api/t/{tenant}` は、テナント・自分のロール・テナント単位の権限を返し、テナント管理者には承認待ちの件数（`pendingCount`）も返す。`GET /api/t/{tenant}/events` は、開催中（公開中で開始〜終了の間、または日時未設定）・今後（開始前・下書き）・過去（終了にした大会と、終わりの日時を過ぎた大会）に分け、見られない大会（下書き）は含めない（分け方は [09](09_portal_pwa.md) §2.6 と同じ）。
- テナント管理の一覧用に `GET /api/t/{tenant}/admin/events`（`tenant.events`）を足した。
- メンバーの操作は `PATCH …/members/{userId}` の `{"action": "approve"|"reject"|"ban"|"unban"}`。参加禁止の解除は所属の行を消す（招待リンクから申請し直せる状態）。自分自身には使えない。ロールの解除は `DELETE …/admin/roles` に本文（`{userId, role, eventId}`）を付ける。
- 大会の作成は slug を省くと v1 と同じ形の無作為な 12 文字。slug は作成後に変えない（URL を保つ）。トラックは大会あたり 8 つまで。消せるのは、演目が無く、最後の 1 つでないトラックだけ（演目ごと消える事故を防ぐ）。演目を別のトラックへ移すと末尾に並ぶ。
- 中継サーバの自動の振り分け（[07](07_media_servers.md) §3.1）の「受け持つトラックの数」は、そのテナントの公開中・下書きの大会のトラックで数える（RLS の中で数えるため）。
- テナント管理者が既定の中継サーバを選べるよう、ltcs_app に `tenant_media_servers.is_default` の更新の権限を足した（[05](05_database.md) §5.2）。
- 変更の知らせ（W6 の画面への配信が使う）: `event.changed`・`event.deleted`（`{tenantId, eventId}`）。所属・ロールの変更は `membership.changed`・`roles.changed`（開いている画面の切断）。

### 2.10 第 1 段階の実装（W6 の前半。2026-11-29）

**実装済み**: §2.5 のコメントの一覧・モデレーション・投影・もう一度流す・PIP の画像（`src/http/moderationRoutes.js`）と、§4 の Socket（§4.5）。演目の変更・削除（大会管理の API）は画面へ `program:update`・`program:removed` で知らせる。

| 置き場所 | 中身 |
|---|---|
| `src/domain/` | `comments.js`（投稿・本人の編集削除・非表示/再表示/削除・リアクション・NG 語・一覧）・`projection.js`（投影）・`operate.js`（オンエア・入力ソース・PIP・参加 QR・運用メモ・並び替え）。`events.js` に画面へ送る演目・トラックの形（`programView`・`trackView`）を足した |
| `src/realtime/` | `index.js`（入室の判定・配信の受け口・大会の変更での判定し直し）・`comments.js`・`tracks.js`・`control.js`・`reflow.js`・`notify.js`（HTTP と Socket の共通の知らせ）・`rooms.js`・`buckets.js` |
| `src/services/overlayImages.js` | PIP の画像（メモリ。オーバーレイ送出のデバイスごと。受け取りは W8） |
| 試験 | `test/realtime/comments.test.js`（11 件）・`test/realtime/tracks.test.js`（8 件） |

決めたこと・明確にしたこと:

- **投稿者の ID と、モデレーション用の投稿者の情報**（2026-12-04。[09](09_portal_pwa.md) §7.14）: ID は画面が `author` から作る（先頭 4 バイトの 16 進 8 文字）ので、コメントの形は変えていない。足したもの:
  - `program:join` の応答に `showAuthorId`（視聴の一覧に ID を出すか。設定 `commentAuthorId` の実効の値）。大会の管理の取得（`GET …/manage`）に、テナントの値 `tenantCommentAuthorId`。
  - `GET …/programs/{id}/comments?all=1`（`event.moderate`）の応答に `authors`: `{投稿者の鍵: {kind: "user"|"guest", email, emailVerified, emailMasked}}`。メールは、テナント管理者（`tenant.members`）には全部、ほかのモデレーターには一部を伏せた形で、`emailMasked` がその印。
  - `GET /api/t/{tenant}/e/{event}/comments/{id}/author`（`event.moderate`）: コメント 1 件の投稿者（`{author: {key, kind, email, emailVerified, emailMasked}}`。投稿者の無いコメントは `{author: null}`）。開いた後に届いたコメントの投稿者を、モデレーション画面が引く。
  - 参加者へ送るコメント・一覧（`all` なし）には、メールアドレスも種類も載せない。
- **コメントの印**（2026-12-03。[09](09_portal_pwa.md) §7.13）: 画面へ送るコメント（`program:join`・コメントの一覧・`comment:new`・`comment:update`・投影の中のコメント）に `badge`（`"presenter"`・`"staff"`・`"guest"`・`null`）を入れる。サーバが、その時点の役割と設定（`commentBadges`。テナントの設定 `PATCH …/admin/settings` と、大会の設定 `PATCH …/manage` の `settings`）から決める。誰がどの役割かは送らない。大会の管理の取得（`GET …/manage`）に、テナントの値 `tenantCommentBadges` を足した。
- **投稿者の鍵**: 画面へ送るコメントに利用者・ゲストの ID は入れない。代わりに `author`（マスターキーの HMAC の先頭 16 文字。v1 から移したコメント・退会した人のものは別の値か null）を入れ、本人の画面は `program:join` の応答・コメントの一覧の `me.author` と比べて編集・削除のボタンを出す。
  - **投稿者の鍵は大会ごと**（2026-12-01 の点検で直した）。`author` と `me.author` は、マスターキーの HMAC（用途 `comment_author`）へ「大会の ID | 主体の鍵（`u:`利用者の ID・`g:`ゲストの ID・`l:`v1 の投稿者）」を入れた値の先頭 12 バイト（base64url で 16 文字）。同じ大会の中では演目をまたいで同じ人の鍵は同じで、別の大会・別のテナントでは違う値になる。
  - 理由: 入力が利用者の ID だけだったので、2 つの大会を見られる人が、名前を変えた後の投稿や別のテナントでの投稿を同じ人のものだと突き合わせられた。鍵の目的は、本人の画面が自分の投稿に編集・削除を出すことだけ。
  - コメントの `author` は行の大会の ID で、`me.author` はその演目の大会の ID で作る（`src/domain/comments.js` の `authorKeyFor`・`publicComment`。大会の ID を渡さない呼び出しは例外にする。黙って合わない鍵を作ると、自分のコメントに編集・削除が出なくなるため）。鍵は保存せず毎回計算するので、DB の変更は無い（配置した時点で、全コメントの `author` が新しい値になる）。
  - v1 から移したコメント（誰の `me.author` とも合わない別の値。値そのものは大会ごとになった）と、退会した人のコメント（null）の扱いは今までどおり。投影の中のコメントの `author` は null。
- **本文**: 改行・タブ以外の制御文字、表示の向きを入れ替える文字（`\p{Bidi_Control}`）、行区切りを落とす。500 文字を超えた分は v1 と同じく切り詰める。NG 語は長い語から当てる（伏字は一致した文字数の `●`）。方式は 大会の設定 → テナントの設定 → 伏字。
- **受付終了の演目**: 投稿だけ不可（`PROGRAM_CLOSED`）。リアクション・本人の編集削除はできる（v1 と同じ。[04](04_roles_permissions.md) §9 の残りを決めた）。大会が終了・下書きなら、どれもできない。
- **非表示のコメント**: 本人も編集できない（`COMMENT_HIDDEN`）。削除はできる。リアクションは表示中のコメントにだけ付けられる（非表示は `NOT_FOUND`）。
- **間引き**: 投稿は主体（利用者・ゲスト）ごとに 5 件まで続けて、以後 1 秒に 1 件（v1 と同じ）。リアクションは主体ごとに 30 回まで続けて、以後 1 秒に 10 回（v1 には無かった連打の備え。人の操作では掛からない）。
  - 2026-12-01 の点検で足したもの: 自分のコメントの編集・削除（合わせて 5 件まで続けて、以後 1 秒に 1 件。値は投稿と同じで、投稿とは別に数える）と、`program:join`（30 回まで続けて、以後 1 秒に 5 回。`JOIN_RATE_BURST`・`JOIN_RATE_PER_SEC`。1 回で最大 500 件を読むため。接続の数の上限 30 と同じにして、全部のタブが一度に入り直しても当たらない）。
  - 主体ごとの間引きは、解決（DB の読み取り）より前に数える（主体の鍵は接続の最初の主体: 利用者 → ゲスト → デバイス）。前は解決の後に数えていたので、無い ID・見られない ID を流し続ければ、間引きに当たらずに DB の接続を使い続けられた。そのため、通らなかった操作（見つからない・受付終了・権限なし）も回数に入る。
  - これとは別に、接続ごとの制限（全部の操作を合わせて）がある（§4.1）。回数の表は [03](03_accounts_auth.md) §13。
- **記録**: 非表示・再表示・削除（`comment.hide`・`comment.unhide`・`comment.delete`）。本文は記録に残さない。
- **PIP の画像はデバイスに付く**（[08](08_devices.md) §9）ので、会場コントロールのクリア（`overlay:clear`）は、同じ送出元を使うほかのトラックからも画像を消す（次の送信で戻る）。画像は、送出元のデバイスの無効化・キーの再発行・削除と、テナントの削除でも消える。出すのは送出元が有効のときだけ（2026-12-01。[08](08_devices.md) §9）。

### 2.11 第 1 段階の実装（W7。2026-11-29）

**実装済み**: §2.6・§2.7 の配信（`device-token` まで。キオスク・オーバーレイの受け取りは W8）と、§2.8 の変換キーの発行。中身と決めたことは [07](07_media_servers.md) §15。

- `src/http/livekitRoutes.js`（画面向けは CSRF の対象・テナントの文脈で読む。機器・サービス向けは対象外）、`src/media/`（台帳・署名・配信中の判定・照合）、`src/auth/deviceKeys.js`。
- 配信中（`live`・`startedAt`・`live:status`）は `src/media` の liveState（`deps.live`）。演目の配信中は「発表者の画面共有が出ている」こと。
- `GET /api/sys/media-servers` の各行に `has_preview_key` と `state: {up, failures, live}`（照合の応答・配信中の部屋の数）を足した。
  - 合成サーバの行には `has_compose_key` と `state.compose = {alive, jobs, active, multiple, tracks: [{trackId, label, fps, lastError}]}`（2026-12-06。`multiple`＝同じ合成キーで合成プログラムが複数動いているようだ。`tracks`＝仕事のトラックごとの、合成プログラムの報告。応答が無い間は `fps`・`lastError` とも null。[16](16_server_compose.md) §10）。

### 2.12 管理画面のために足した応答（W9。2026-11-30）

管理画面（[09](09_portal_pwa.md) §7.2）が 1 回の取得で表示できるように、次を足した（権限は元の API のまま）。

| API | 足したもの |
|---|---|
| `GET /api/sys/tenants` | 各テナントに `mediaServers: [{id, name, isDefault}]`（使える中継サーバと既定）・`iotNumbers: [number]`（IoT 番号）。`created_at` は `createdAt` にそろえた |
| `GET`・`PATCH /api/t/{tenant}/admin/settings` | `iotNumbers: [number]`（このテナントの IoT 番号。発表者モニターの登録・変更の選択肢） |
| `GET /api/t/{tenant}/admin/events` | 各大会に `programCount`（演目の数。v1 の大会の一覧の「部屋数」。2026-12-01） |
| `GET`・`PATCH /api/t/{tenant}/e/{event}/manage` | 演目ごとに `commentCount`（表示中のコメントの数。非表示は数えない。v1 の部屋の一覧の「コメント数」。2026-12-01）と `presenterEditSetting`（発表者の編集の上書き。null＝大会に従う）。トラックごとに `viewerVideoSetting`（映像の公開の上書き。null＝大会に従う）と実効の値 `viewerVideo`。`tenantViewerVideo`・`tenantPresenterEdit`（大会の設定の「テナントに従う」の今の値。[07](07_media_servers.md) §17・[04](04_roles_permissions.md) §4.6）。`mediaServers: [{id, name, status, isDefault, planned, maxLivePrograms, over}]`（このテナントで使える中継サーバと、この大会での同時配信の見込み・目安。[07](07_media_servers.md) §16）・`guestLinks: [{id, label, expiresAt, maxUses, useCount, usable}]`（この大会のゲスト参加リンク。会場 QR の選択用。**URL・トークンは出さない**。大会管理者はゲストリンクの一覧の API を使えないため） |
| `POST …/programs`・`PATCH …/programs/{id}` | `warnings: [{code: "MEDIA_SERVER_BUSY", mediaServerId, name, planned, max, message}]`（同時配信の目安を超えたとき。拒否はしない。PATCH は `trackId` を渡したときだけ確かめる） |

## 3. 画面とデータの取り方

- 画面の HTML は静的なまま（ビルドなし）。画面の JS が `GET /api/me` と各 API で中身を取る。
- 画面の操作ボタンの表示/非表示は、サーバ・テナントの単位は `/api/me` の権限の要約（`GET /api/t/{tenant}` の `permissions` も同じ）で、大会・トラックの単位は大会の取得（`GET /api/t/{tenant}/e/{event}`）の `can` と `/api/me/nav`（トラックごとの `operate`・`watch`）で決める（利便のため。守りはサーバ）。`/api/me` の要約には、大会・トラックの単位の権限は入らない。

## 4. Socket.IO

### 4.1 接続

- 接続時に Cookie からログイン・ゲスト・デバイスのどれかを特定し、主体を `socket.data` に持つ。どれも無ければ接続を断る（`UNAUTHENTICATED`）。`Origin` も確かめる（自オリジンでなければ `FORBIDDEN_ORIGIN`）。断った理由は、接続の失敗（`connect_error`）の文として画面に届く。
- ルームへの入室（`*:join`）のたびに権限を判定し、通ったときだけ入れる。以後のイベントも毎回判定する（入室時の判定結果を保持し、権限の変更の通知で取り直す。[04](04_roles_permissions.md) §7）。運営スタッフは担当トラックのルームにだけ入れる。
- セッションの失効・権限の変更で、その利用者（`user:{id}`）・ゲストリンク（`guestlink:{id}`）・デバイス（`device:{id}`）の接続に `session:ended` を送ってから切断する。画面は再接続し、権限が無ければログイン・404 へ。
- 画面は接続のたびにルームへ入り直す。入室の応答が無い（`TIMEOUT`）・一時的な失敗（`INTERNAL` など、権限・削除以外）のときは、つながっていれば 3 秒後に入り直し、「見られない・できない」にするのは断られたとき（`FORBIDDEN`・`NOT_FOUND` など）だけ（入り直せたら戻す）。モデレーター・会場コントロールは、つなぎ直したら演目の一覧（オンエアの ▶・案内）・配信の状態も取り直す（v1 と同じ。2026-12-01）。
- **`session:ended` の `reason`**: `session_revoked`・`membership_changed`・`roles_changed`・`user_deleted`・`user_disabled`・`guest_revoked`・`guest_expired`・`tenant_suspended`・`tenant_deleted`・`device_changed`。2026-12-01 に足したもの: `session_expired`（利用者のセッションの期限）・`device_session_expired`（デバイスのセッションの 24 時間）・`too_many_connections`・`recheck_failed`（つながった直後の照合に失敗）・`rate_limited`（回数の制限を超えて送り続けた接続。下の「接続の数と回数の上限」）。画面は `reason` を使わず、切断を受けて 1〜2 秒後につなぎ直す（つなぎ直しが `UNAUTHENTICATED` で断られたらログインへ。キオスクの中の画面は、外側のキオスクに解決し直してもらう）。
- 投稿のレート制限・再表示の間引きは v1 と同じ（主体の単位が利用者・ゲストになる）。
- **接続の数と回数の上限**（2026-12-01 の点検で足した。数は既定の値で、ふつうの画面の使い方では当たらない）: 1 つの主体（利用者・ゲスト・デバイス）が同時に開ける接続は 30 まで（`SOCKET_MAX_PER_PRINCIPAL`）。超えた接続は `TOO_MANY_CONNECTIONS` で断る（同時に開いて数え漏れた分は、つながった後に `session:ended`（`reason: "too_many_connections"`）で切る）。1 つの接続の操作は、全部を合わせて瞬間 40 回・以後 1 秒に 20 回まで、同時に処理するのは 8 つまで。主体ごとには、投稿・リアクション（§2.10）のほかに、自分のコメントの編集と削除（合わせて、投稿と同じ値）と `program:join`（30 回まで続けて、以後 1 秒に 5 回）も間引く。超えた分には `RATE_LIMITED` を返す（権限や ID の誤りで通らなかった操作も回数に入る）。接続ごとの制限で断った回数が 1 秒の間に 100 回を超えた接続は、応答の代わりに `session:ended`（`reason: "rate_limited"`）を送って切る。
  - `TOO_MANY_CONNECTIONS` は接続の失敗（`connect_error`）の文として届く。画面は、`UNAUTHENTICATED` 以外の断られ方と同じく、間をあけて（2 秒から倍々で 60 秒まで）つなぎ直す（専用の文言は出さない）。IP ごとの上限は付けていない（会場の Wi-Fi は全員が同じ IP のため）。
  - 接続ごとの制限を超えた操作は、DB に触れずに断る。値は env で変えられる（`SOCKET_RATE_BURST`・`SOCKET_RATE_PER_SEC`・`SOCKET_MAX_CONCURRENT`・`SOCKET_KICK_REFUSALS`。[02](02_architecture.md) §7）。Stream Deck のダイヤルを速く回し続けると（1 秒に 20 回を超えて 2 秒以上）当たることがある。実機で当たるようなら値を上げる。
  - 断るだけでなく切るのは、断る処理を負荷にされないため（2026-12-01 の確かめ: ゲスト 1 人が 1 本の接続から休みなく送り続けると、断る応答を返す処理だけで、ほかの全員の HTTP・Socket が 100 倍以上遅くなった）。断る応答は固定の本文（`RATE_LIMITED`）で、切る接続には返さない。切るのはその接続だけ（同じ人の別のタブは残る）。切るときは、WebSocket の読み取りをその場で止め、1 秒後に TCP の接続も閉じる（閉じる手順に応じない相手に、送り続けさせない）。画面は、ほかの `session:ended` と同じく 1〜2 秒後につなぎ直す。ふつうの画面は当たらない（瞬間 40 回を使い切った後、1 秒に 120 回を超えて送り続けたときだけ。主体ごとの間引きで断った分は数えない）。
  - Socket の操作の解決（ID → テナント）は、認証の照合とは別の DB のプールで引く（操作をいくら流しても、認証・HTTP の側の接続は減らない。[05](05_database.md) §5.1・§8）。
- **開いている接続の照合**（2026-12-01 の点検で足した）: 失効・権限の変更の知らせだけに頼らず、つながった直後と一定の間隔（既定 60 秒。`SOCKET_RECHECK_SEC`）で、開いている接続を DB と照合する。接続時と違っていれば（セッション・ゲスト・デバイスのセッションの失効と期限切れ、利用者・デバイス・テナントの停止、所属・ロール・キオスクの割当の変化）、知らせで切るときと同じく `session:ended` を送って切断する。つながった直後の照合が済むまで、その接続の操作は待たせる。照合できなければ（DB の失敗など）`recheck_failed` で切る。
  - 照合で権限だけが変わっていたときは、知らせのときと同じ理由（`roles_changed`・`membership_changed`）で切る（画面はつなぎ直して権限を読み直す）。テナントの停止は、前の照合で有効だったものが有効でなくなったときに切る（停止中のテナントのメンバーも接続はできるため）。ゲストについて、大会が下書きに戻ったことは照合では見ない（今までどおり `room:left` で出す）。
  - 期限（ログインの無操作 30 日・最長 90 日、デバイスのセッションの 24 時間）は、この照合で開いている接続にも効く（最大で照合の間隔だけ遅れる。ゲストの期限は、今までどおり期限の時刻に切る）。キオスクの表示の画面は、おおよそ 1 日に 1 回つなぎ直しになる（[08](08_devices.md) §7）。
  - ログイン・登録・回復・外部 SSO で入れ替わった「このブラウザの前のセッション」の接続も、失効の知らせ（`sessions.revoked`）で切る（[03](03_accounts_auth.md) §17）。
- 1 つの接続が入れるルームは種類ごと（大会・トラック・演目・会場コントロール・モデレーター）に 1 つ。同じ種類の別のルームに入ると前のルームから出る（v1 の `room:join` と同じ）。
- 大会の変更（状態・情報）では、その大会のルームに入っている接続を判定し直し、見られなくなったルームから出して `room:left` を送る（例: 大会を下書きに戻すと、聴講者・ゲストは出される）。

### 4.2 サーバ側のルーム

| ルーム | 入る人 | 受け取るもの |
|---|---|---|
| `event:{id}` | 大会を見られる人 | 演目の一覧・並び・配信状態・オンエアの変化 |
| `track:{id}` | トラックの視聴・ステージ画面・キオスク | オンエア・QR・オーバーレイ |
| `program:{id}` | 演目のコメントを見る人 | コメント・リアクション・投影・演目の削除 |
| `ctl:track:{id}` | 大会管理者・担当の運営スタッフ（会場コントロール） | 運用メモ（一般には送らない） |
| `mod:event:{id}` | 大会管理者・運営スタッフ（モデレーター画面。スタッフには担当トラックの分だけ送る。第 1 段階はスタッフが無いので大会の全部） | 非表示を含むコメントの変化（新着・本人の編集・削除・リアクション数も）・投影 |
| `user:{id}`・`guestlink:{id}`・`device:{id}` | 本人・そのリンクのゲスト・その機器 | 失効・権限の変更・割当の変更・（第 2 段階）通知 |

### 4.3 クライアント → サーバ

| v2 | 内容（payload） | 権限 | v1 |
|---|---|---|---|
| `event:join` | `{eventId}` | `event.view` | `event:join {slug}` |
| `track:join` | `{trackId}` | `event.view`／キオスク | （新規。ステージ画面・トラック視聴） |
| `program:join`・`program:leave` | `{programId}`（`program:join` は主体ごとの間引きで `RATE_LIMITED` を返すことがある。§2.10） | `event.view` | `room:join`・`room:leave` |
| `comment:create` | `{programId, body}` | `event.participate` | `comment:create`（表示名・投稿者 ID・秘密は送らない。サーバがセッションから決める） |
| `comment:edit`・`comment:delete` | `{commentId, body?}`（主体ごとの間引きで `RATE_LIMITED` を返すことがある。§2.10） | 本人 | 同名（`authorSecret` は不要） |
| `reaction:toggle` | `{commentId, type}` | `event.participate` | 同名 |
| `track:set-on-air` | `{trackId, programId \| null}` | `event.operate` | `stage:set` |
| `program:set-source` | `{programId, kind, deviceId?}` | `event.operate` | `source:set` |
| `program:set-overlay-visible` | `{programId, visible}` | `event.operate` | `overlay:set-visible` |
| `track:overlay-geometry`・`track:overlay-lock` | `{trackId, …}` | `event.operate` | `overlay:set-geometry`・`overlay:set-lock` |
| `track:overlay-device` | `{trackId, deviceId \| null}` | `event.operate` | （新規。トラックに使うオーバーレイ送出を選ぶ） |
| `overlay:clear` | `{trackId}` | `event.operate` | 同名（トラックのオーバーレイ送出の画像を消す） |
| `track:set-qr` | `{trackId, visible}` | `event.operate` | `qr:set` |
| `track:camera-source`・`track:camera-pip-geometry`・`track:camera-crop`・`track:set-camera-cut`・`track:deck-row2` | `{trackId, …}` | `event.operate` | （新規。演者映像の入力・演者 PIP の位置と幅・切り抜き・カメラ割込み・Stream Deck の行 2 の役割。2026-12-06。[14](14_presenter_camera.md) §12） |
| `program:set-camera-pip` | `{programId, visible}` | `event.operate` | （新規。演目ごとの演者 PIP の表示） |
| `track:compose-status` | `{trackId}` | `event.operate` | （新規。サーバ合成の状態を、理由つきで取り直す。2026-12-06。[16](16_server_compose.md) §10） |
| `control:join` | `{trackId}` | `event.operate` | 同名（ack で運用メモ） |
| `control:top-comments`・`control:projection`・`control:flow` | `{programId, …}`・`{commentId}` | `event.operate` | 同名（`slug`・`controlKey` は不要） |
| `programs:reorder` | `{trackId, orderIds}` | `event.operate` | `rooms:reorder` |
| `program:set-memo` | `{programId, memo}` | `event.operate` | `room:set-memo` |
| `moderation:join` | `{eventId}` | `event.moderate` | （新規） |

- どのイベントも、接続ごとの制限（§4.1）で `RATE_LIMITED` を返すことがある（2026-12-01）。断られても休みなく送り続けた接続は、`session:ended`（`reason: "rate_limited"`）で切る（§4.1）。
- **届いた順（2026-12-06）**: サーバは、同じ接続から届いたイベントを並行に処理する（順は決めない）。ただし `track:overlay-geometry` と演者映像の操作（`track:camera-source`・`track:camera-pip-geometry`・`track:camera-crop`・`track:set-camera-cut`・`track:deck-row2`）は、同じ接続・同じトラックのものを、届いた順に 1 つずつ処理する（前のものが失敗しても、次は処理する）。応答を待たずに続けて送る使い方（Stream Deck のダイヤル・PIP を引きずる）で、後の指示が先に書かれて前の指示が上書きし、最後の一手が失われるのを防ぐ（[10](10_migration_cutover.md) §10.29 で見つかった競合）。別の接続どうしの順は決めない（後から書いた方が残る）。順番を待っている指示も「同時に処理する数」（§4.1 の 8 つ）に数えるので、同じ瞬間に 9 通以上届くと後ろは `RATE_LIMITED` になる。Stream Deck の制御部（`deck-controller.js`）は、位置の指示が `RATE_LIMITED` で断られたら、いちばん新しい値だけを約 0.3 秒後に 1 回送り直す（最後の位置を失わない。2026-12-06 の点検）。

### 4.4 サーバ → クライアント

| v2 | 宛先 | v1 |
|---|---|---|
| `comment:new`・`comment:update`・`comment:remove`・`comment:reactions`・`comment:reflow` | `program:{id}`・`mod:event:{id}`（モデレーター画面は演目のルームに入らないため、新着・本人の編集・削除・リアクション数も送る。`comment:reflow` だけは `program:{id}` だけ。非表示・再表示の送り分けは §4.5） | 同名 |
| `projection:update` | `program:{id}`・`mod:event:{id}`（モデレーター画面は演目のルームに入らないため） | 同名 |
| `program:update`・`program:removed` | `event:{id}`（`program:removed` は `program:{id}` にも。演目のルームにだけ入っている画面にも届くように） | `room:update`・`room:closed-deleted` |
| `programs:order` | `event:{id}` | `rooms:order` |
| `program:memo` | `ctl:track:{id}` | `room:memo` |
| `track:on-air` | `track:{id}`・`event:{id}` | `stage:update` |
| `track:qr` | `track:{id}` | `qr:update` |
| `track:viewer-video` | `track:{id}` | （新規。一般参加者への映像の公開の実効の値 `{trackId, viewerVideo}` が変わった。[07](07_media_servers.md) §17） |
| `overlay:update`・`overlay:visible` | `track:{id}`（`overlay:update` は、送出元のデバイスの削除（`deviceId: null`・`hasImage: false`）・無効化・キーの再発行（`hasImage: false`）でも届く。2026-12-01） | 同名 |
| `camera:update`・`camera:live`・`camera:pip-visible` | `track:{id}` | （新規。演者映像の状態・配信の状態・演目ごとの演者 PIP の表示。2026-12-06。[14](14_presenter_camera.md) §12。`camera:live` と `camera` の `stopped` はカメラ入力で「停止」を押した印。2026-12-08。14 §7.1） |
| `track:compose` | `track:{id}` | （新規。サーバ合成の入り切り `{trackId, active}`。トラックに追従する画面は、完成映像の部屋へ移る・端末合成へ戻る。2026-12-06。[16](16_server_compose.md) §6.3・§7.1） |
| `live:status` | `event:{id}` | `stream:status`（`{programId, live, startedAt, stopped}`。`stopped`＝発表者が自分で配信を止めた。印が付いた・消えたときも、この知らせを送る。2026-12-07。[09](09_portal_pwa.md) §7.17） |
| `device:dm-scale`・`device:assignment` | `device:{id}` | `device:dm-scale`・（新規。キオスクの割当変更を即時に） |
| `session:ended` | 対象の接続 | （新規。切断の直前。`{reason}`。理由の一覧は §4.1） |
| `event:changed` | `event:{id}` | （新規。大会の情報・トラック・演目の構成が変わった。画面は `GET /api/t/{tenant}/e/{event}` を取り直す） |
| `event:removed` | `event:{id}` | （新規。大会が削除された） |
| `room:left` | 対象の接続 | （新規。大会の変更で見られなくなり、ルームから出された。`{kind, id, reason}`） |
| `notification:new`（第 2 段階） | `user:{id}` | （新規。ポータルの通知の件数を即時に更新） |

### 4.5 第 1 段階の実装（W6 の前半。2026-11-29）

応答（ack）は成功なら `{ok: true, …}`、失敗なら `{error: {code, message, details?}}`（コードは HTTP と同じ。§1）。主な応答と知らせの形:

| イベント | 応答・中身 |
|---|---|
| `event:join` | `{eventId}`。中身は `GET /api/t/{tenant}/e/{event}` で取る（入ってから取ると取りこぼさない） |
| `track:join` | `{track: {id, slug, name, sortOrder, onAirProgramId, qrVisible, viewerVideo, eventId, qr: {visible, url}, overlay, camera, compose}, onAir: 演目 \| null}`（`viewerVideo` は一般参加者への映像の公開の実効の値。`camera` は演者映像の状態。使わないトラックは `enabled: false`。`compose` はサーバ合成の状態 `{server, active, reason}`（`server`＝合成トラックか・`active`＝いまサーバ合成か・`reason`＝サーバ合成でない理由。運営（`event.operate`）にだけ）。サーバはルームに入れてから状態を読むので、応答より先に届いた `track:compose` の方が新しい（画面はそちらを優先する）。2026-12-06。[16](16_server_compose.md) §7.1） |
| `track:compose-status` | `{compose: {server, active, reason}}`（会場コントロールが、知らせ・オンエアの変更の後に理由を取り直す） |
| `program:join` | `{program, projection, comments, myReactions: {commentId: [type]}, me: {author, canPost, canReact}}`（コメントは表示中の直近 200 件・`limit` で 500 件まで。`canPost` は投稿できるか（受付終了なら否）、`canReact` はリアクション・自分のコメントの編集削除ができるか（受付終了でも可。2026-12-01）。`author` はこの演目の大会での自分の鍵（大会ごと。同じ大会のほかの演目でも同じ値。§2.10）。応答の形は変わらない） |
| `comment:create`・`comment:edit` | `{comment}` |
| `reaction:toggle` | `{added, type, reactions}` |
| `track:set-on-air` | `{trackId, programId}`。知らせ `track:on-air {trackId, programId, program}` |
| `program:set-source` | `{programId, sourceKind, sourceDeviceId}`。オンエア中の演目なら `track:on-air` を送り直す（視聴側は実効ソースを取り直す。v1 と同じダブルバッファ） |
| `control:join` | `{trackId, memos: {programId: memo}}` |
| `programs:reorder` | `{trackId, order}`。知らせ `programs:order {trackId, order}` |
| 演目（`program`・`program:update`・`track:on-air` の `program`） | `{id, eventId, trackId, title, description, speakerLabel, sortOrder, status, scheduledAt, durationMin, sourceKind, sourceDeviceId, overlayVisible, cameraPipVisible, live, startedAt, stopped}`（運用メモ・中継サーバは含めない。`cameraPipVisible` は演者 PIP の表示。2026-12-06。`stopped` は「発表者が自分で配信を止めた」の印（`POST /api/livekit/publish-stopped`。次に配信が始まるまで true。画面共有の映像のことなので、画面は `sourceKind` が `screen` のときだけ見る）。大会の中身（`GET /api/t/{tenant}/e/{event}`）の演目・入室の応答の演目にも載る。会場モニター・視聴ページは、映像が途切れても最後の絵を残すが、`stopped` の演目は残さない。2026-12-07。[09](09_portal_pwa.md) §7.17） |
| コメント | `{id, programId, displayName, body, status, edited, createdAt, updatedAt, reactions, author}` |
| 演者映像（`camera`・`camera:update`・演者映像の操作の応答の `camera`） | `{trackId, enabled, pipEnabled, cutEnabled, source: {kind, deviceId}, live, pip: {x, y, w}, crop: {x, y, w, h}, cut, deckRow2}`（2026-12-06。[14](14_presenter_camera.md) §12） |
| PIP（`overlay`・`overlay:update`） | `{trackId, deviceId, hasImage, version, x, y, w, h, lockGeometry, imageUrl}`（送出元のデバイスが無効の間は、`track:join`・PIP の操作の応答・知らせのどれでも `hasImage: false`・`imageUrl: null`。2026-12-01） |
| 非表示・再表示 | `program:{id}` へは非表示で `comment:remove`、再表示で `comment:update`（持っていない画面は時刻の順に入れ直す）。`mod:event:{id}` へはどちらも `comment:update`（`status` 付き） |

- 画面の実装の注意: `program:join` の応答のコメントの一覧や `GET /api/t/{tenant}/e/{event}` の中身は、サーバが要求を受けたときのもの。応答を待つ間に届いた知らせ（`comment:*`・`track:on-air`）のほうが新しいことがあるので、応答で丸ごと置き換えず、待つ間の知らせを上に重ねる（視聴の画面・大会ページ・モデレーター画面。モデレーター画面のコメントの一覧は、取得中に知らせが届いたら差分を取り直す。2026-12-01。09 §7.7）。
- オンエア・入力ソース・PIP（表示・位置と大きさ・送出元）の変化は、bus の `stage.changed`（`{tenantId, eventId, trackId}`）でも知らせる（発表者モニターが使う。W8。[08](08_devices.md) §15。PIP の画像の変化は、画像の置き場からの知らせで別に伝わる）。コメントの投影（`control:projection`・モデレーター画面の投影）は対象外で、`projection:update` だけを送る（発表者モニターの「投影中」は配信中かどうかの表示で、コメントの投影とは別）。
- 配信中（`live`・`startedAt`・`live:status`）は W7 の liveState（`src/media`）を `deps.live`（`statusOf(programId)`・`isProgramLive`・`onChange(fn)`）として渡す（§2.11）。
- キオスク（デバイスの主体）の入室は W8 で足した（[08](08_devices.md) §14）。

### 4.6 画面の移植（W6。2026-11-29）

v1 の画面を v2 の URL・API・Socket へ移した（コントロールキー・配信キー・管理パスコードは廃止し、ログインと権限で判定）。

| 画面 | v2 の URL | 移したもの |
|---|---|---|
| コメント表示 | `…/tr/{track}/display`・`…/p/{program}/display` | `display.js`。参加 QR はトラックごと（中身はサーバが決める URL） |
| 会場モニター | `…/tr/{track}/live`・`…/p/{program}/live` | `live.js`（映像は view-token。W7） |
| 会場コントロール | `…/tr/{track}/control` | `control.js`・`deck-controller.js`（Stream Deck の盤面は v1 と同じ）。トラックの切替リンク・PIP の送出元の選択を足した |
| モデレーター | `/t/{tenant}/{event}/moderation` | `moderation.js`。大会の全トラックの演目を選べる。非表示のコメントに「再表示」を足した |
| 発表 | `…/p/{program}/present` | `present.js`（publish-token。W7） |
| オーバーレイ編集 | `…/tr/{track}/overlay-edit` | `overlay-edit.js`（preview-token。W7） |

- 共通: `common.js`（`pageContext`・`api`（状態を変える要求に `X-LTCS`）・`connectSocket`（サーバが切ったら繋ぎ直す、断られたらログインへ）・`ask`）と、`stage-follow.js`（オンエアへの追従）。演目を指定した画面も、参加 QR・PIP のため演目のトラックに入る。`stage-follow.js` は、演目を指定した画面を自分ではオンエアへ移さず、オンエアが替わったことを画面へ渡すだけ（移るかは画面が決める）。会場の機器の画面（`…/p/{program}/live`・`display`）と発表ページ（`…/p/{program}/present`）は付いていかない。参加者の演目ページ（`…/p/{program}`）は、画面の側でオンエアに付いていく（2026-12-01。[09](09_portal_pwa.md) §2.9）。
- **入る途中の知らせ**: サーバはルームに入れてから状態を読んで応答するので、応答より新しい知らせが先に届くことがある。画面は、入っている途中に届いたオンエア・演目・投影の知らせを応答より優先し、コメントは切替の開始から受けて応答の履歴とまとめる（取りこぼさない）。
- 一括プレビュー・プレビュー（`multiview.js`・`preview.js`）は、中継サーバごとの接続情報を返す API と一緒に W7 で移す。キオスクは W8、参加者の画面（トラック視聴・演目のコメント）は W9。
- 試験: `test/ui/`（jsdom で実物の HTML と画面の JS を動かし、本物のサーバ・Socket につなぐ。LiveKit とトークンの API は試験用の偽物）。見た目・操作感は開発機では確かめられない（利用者の実機で確認する）。

## 5. メトリクス（第 2 段階）

`GET /metrics`（Bearer トークン）。テナント名・利用者などの個人を特定する値はラベルに入れない（テナントは数だけ）。

| 名前 | 種類 | 内容 |
|---|---|---|
| `ltcs_up` | gauge | 1 |
| `ltcs_socket_connections` | gauge | Socket の接続数（`kind`=user/guest/device） |
| `ltcs_comments_total` | counter | 投稿数 |
| `ltcs_http_errors_total` | counter | 5xx の数（`route` は固定のパターン名） |
| `ltcs_live_programs` | gauge | 配信中の演目数（`media_server`=サーバ名） |
| `ltcs_media_sync_failures_total` | counter | 中継サーバとの照合の失敗（`media_server`） |
| `ltcs_media_server_up` | gauge | 照合が通っているか（`media_server`） |
| `ltcs_lcd_send_failures_total` | counter | 発表者モニターへの送信の失敗 |
| `ltcs_backup_last_success_timestamp` | gauge | 最後に成功したバックアップの時刻（バックアップのスクリプトが書く状態ファイルを読む） |
| `ltcs_db_pool_waiting` | gauge | DB の接続待ち |

警報の例（既存の Prometheus/Grafana 側）: `ltcs_up` が取れない／`ltcs_media_server_up == 0` が 2 分／`ltcs_backup_last_success_timestamp` が 26 時間より古い／`ltcs_http_errors_total` の増加。
