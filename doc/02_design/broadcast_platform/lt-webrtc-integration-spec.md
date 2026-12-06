# LT Comment Scroll × WebRTC配信基盤(LiveKit) 連携仕様書 — LT専用化版

> **v2 との関係**: この文書は v1（タグ `v1-final`）の記録として残します。v2 では [07_media_servers.md](../../v2/07_media_servers.md)（v2 の中継サーバ）に置き換わりました。仕様書群の入口は [doc/v2/](../../v2/README.md)。

- 作成日: 2026-10-17 / 改訂: 2026-10-24（**LT 専用化アーキテクチャへ全面改訂**。実装完了・デプロイ待ちを反映）
- 状態: **実装完了（本書 = as-built 設計）/ デプロイ・受け入れ待ち**。ブランチ `webrtc-integration`。
- 目的: LT コメントシステム(`lt_comment_scroll`)の**映像周りを WebRTC(LiveKit)化**する。従来の JPEG/Socket.IO フレーム中継を廃し、映像は **VM1 の LiveKit SFU** が直接ファンアウトする。コメント/リアクション/部屋・イベント管理/ステージ(演目)切替は LT 側のまま。
- **アーキテクチャ決定（2026-10-24 確定）= 「LT 専用化」**: 旧構想で VM2(配信管理サーバ)に分離していた機能
  - トークン署名(JWT 発行)
  - LiveKit Webhook 受信(LIVE 状態把握)
  - RoomService(参加者強制退出)
  - マトリクススイッチャー(演目切替)

  を**すべて LT の Node.js プロセスへ統合**した。残る分離要素は **VM1(LiveKit SFU, `wss://webrtc.example.com`)のみ**。マトリクスは LT の**ネイティブ・ステージ機構**（`active_room_id` + Socket.IO `stage:update` + クライアント側ダブルバッファ）へ畳み込んだ。
- **この決定の帰結**:
  - VM2 の API 契約・CORS・マトリクス route API・view-key は**すべて不要**になった。
  - LiveKit API secret の所在は **2 箇所**(VM1 の設定 + LT ホストの `/etc/ltcs.env`)。LT がサーバ間で JWT を署名する（ブラウザへは短命 JWT のみ）。
  - LIVE 状態は LiveKit が LT の `/api/livekit/webhook` へ直接 webhook する。
- 対象リポジトリ:
  - `lt_comment_scroll`（Node.js + Express + Socket.IO + SQLite）… フォーク `webrtc-integration` で改修。
  - WebRTC 配信基盤（VM1 LiveKit SFU）… **既存の稼働系をそのまま利用**（本連携での改修なし）。
  - `NanoKVM`（配信元②、別セッションで publisher ファーム構築済）… **ファーム無改修**で LT の「HDMI 入力枠」として静的バインド取り込み（§5）。
- 使用 SDK（2026-10 時点で確認済）:
  - サーバ: `livekit-server-sdk@2.19.2`（`AccessToken` / `RoomServiceClient` / `WebhookReceiver`。`toJwt()` は async）。
  - ブラウザ: `livekit-client@2.23.0`（self-host。`public/vendor/livekit-client.esm.mjs`）。

> 本書は実装済みコードの as-built 設計である。クラス名・関数名はコードに準拠。

---

## 1. スコープ

### 1.1 本連携で行うこと

- LT の**ライブ配信（画面共有）経路を JPEG/Socket.IO ファンアウトから WebRTC(LiveKit SFU 経由)へ置換**。
  - 発表者ページ(`/<slug>/present/<roomId>`): `getDisplayMedia` の映像を **LiveKit publisher** として VM1 へ publish。
  - 視聴ページ(`/<slug>/live/<roomId>` / `/<slug>/stage/live`): **LiveKit subscriber** として VM1 から受信。
- **トークン発行・LIVE 把握・RoomService・演目切替をすべて LT 内で完結**（LT 専用化）。LT は `livekit-server-sdk` で JWT を署名し、LiveKit Webhook を自分で受ける。
- **配信元の二系統（フェイルオーバ）**: 発表者は通常ブラウザ画面共有で配信するが、不調端末では **NanoKVM 経由(HDMI 入力)に置換**。両者は同一 room(`lt-<roomId>`)へ publish し、**同時 1 ソースのみ**（§5）。切替は `source:set`（Socket.IO, control_key 認可）。
- **視聴の二入口**: ①通常ブラウザ（LT 視聴 URL）②**ラズパイ kiosk**（電源 on だけで表示, §4.6）。
- **コメント(danmaku)・リアクション・部屋/イベント管理・ステージ切替は LT 側のまま**（Socket.IO / SQLite）。映像だけを LiveKit に載せ替える。

### 1.2 演目切替 = LT ネイティブのステージ機構（マトリクスを畳み込み）

- 旧構想の「VM2 マトリクススイッチャーを API 駆動」は**破棄**。演目切替は LT の既存ステージ機構を使う:
  - LT の**イベント** ↔ Socket ルーム `event:<eventId>`。
  - LT の**部屋(演目)** ↔ LiveKit room `lt-<roomId>`。
  - オペレーターが演目を切替えると、LT は ①`events.active_room_id` を更新(DB) ②`stage:update` を `event:<eventId>` へ配信。
  - 視聴側 `stage/live` は `stage:update` を合図に、**クライアント側のダブルバッファ**（`public/js/livekitView.js`）で新 room へ**無瞬断切替**（新 room を裏バッファで connect → 最初の映像再生後に入替）。
- **理由**: 無瞬断切替・ルーティングの権威を LT が直接持つことで、VM2 との 2-state 同期・route リトライ・リコンサイラ・SSE・CORS が**まるごと不要**になる（複雑性の除去）。映像ルートの権威は `active_room_id`（DB）に一本化。
- **部屋固定視聴 `/<slug>/live/<roomId>`** は演目に追従せず、その room 直結（view トークン, §4.2(a)）。

### 1.3 本連携で行わないこと（明示）

- VM2(配信管理サーバ)の構築・API 契約・CORS・マトリクス route API・view-key（**すべて不要化**）。
- NanoKVM ファーム本体の改修（静的バインドで room 割当のみ連携）。
- コメント/リアクション/NG ワード/認証(本人性)など LT 既存責務の変更。

---

## 2. 現状(As-Is)と目標(To-Be)

### 2.1 As-Is（旧 lt_comment_scroll の映像経路）

```
発表者ブラウザ ─getDisplayMedia→ canvas→JPEG(dataURL)
   │ Socket.IO 'stream:start'/'stream:frame'(≥150ms, ≤6MB)
   ▼
[LT Node.js 単一プロセス]  live Map(roomId→最新frame) ── volatile fanout ──▶ 視聴ブラウザ ×N(<img>+danmaku)
   └ ステージ: active_room_id(DB) + 'stage:update'(Socket.IO)
```
- 旧実装: `src/realtime/stream.js`(JPEG 中継)、`present.js`(送出)、`live.js`(受信)。視聴者数に比例して LT 下り帯域が増加。

### 2.2 To-Be（LT 専用化 + WebRTC）

```
配信元(1 room=1ソース):
 発表者ブラウザ ─publish(H.264)┐             ┌─ 映像データプレーン ─┐          ┌→ 視聴ブラウザ ×N(<video>)
 問題PC ─HDMI→ NanoKVM ─publish─┼─room lt-<id>→│  [VM1 LiveKit SFU]   │─subscribe┤
 (フェイルオーバ, §5)           ┘   wss://webrtc.example.com      └          └→ ラズパイ kiosk(§4.6)
   ▲ ①publish/device トークン(JWT)                                      │ ②view トークン(JWT)
   │ (LT が署名)                                                        ▼
[LT Node.js(=制御プレーン全部)]
   │  livekit-server-sdk: AccessToken 署名 / RoomServiceClient / WebhookReceiver
   │  POST /api/livekit/{publish,view,device}-token  … JWT 発行(§6)
   │  POST /api/livekit/webhook  ←───(LIVE 状態 webhook)─── VM1 LiveKit
   │  コメント/リアクション(Socket.IO・既存)──danmaku──▶ 視聴/kiosk(<video>上に重畳)
   └  ステージ: active_room_id(DB) + 'stage:update' ──▶ stage/live がダブルバッファ切替(client)
```

- 映像は LT を経由せず **VM1(SFU)が直接ファンアウト** → LT 帯域から映像が外れ視聴者スケールが改善。
- LT は**制御プレーンのすべて**（認可・トークン署名・LIVE 把握・演目切替・RoomService）を担う。

### 2.3 責務分界

| 関心事 | LT（本プロセス） | VM1 LiveKit SFU |
|---|---|---|
| 参加者本人性・コメント・リアクション・NG | ○ | − |
| 部屋/イベント/演目(active_room_id)の判断 | ○（権威） | − |
| 発表者認可(presenter_key)・視聴認可(slug)・演目認可(control_key) | ○ | − |
| LiveKit トークン発行(署名) | ○（`livekit-server-sdk`） | − |
| LiveKit API secret 保持 | ○（`/etc/ltcs.env`） | ○（SFU 設定） |
| Webhook 受信(LIVE 把握) | ○（`/api/livekit/webhook`） | 送信元 |
| RoomService(強制退出) | ○（指示） | 実行 |
| 演目切替(ルーティング) | ○（`active_room_id` + `stage:update` + client ダブルバッファ） | − |
| 映像メディア転送・TURN・ICE | − | ○ |

> secret 所在は **VM1 + LT の 2 箇所**。LT 専用化により VM2 は存在しない。

---

## 3. room 対応付け規約（LT ⇄ LiveKit）

- LiveKit room 名 = **`lt-<roomId>`**、イベント = **`lt-<eventId>`**（LT の主キーは乱数 TEXT）。
  - 実装 `src/services/livekit.js` `roomName(baseId)`: `LIVEKIT_ROOM_PREFIX`(既定 `lt-`) を付与し、`LIVEKIT_ROOM_MAXLEN`(既定 64) と `LIVEKIT_ROOM_PATTERN`(既定 `^[A-Za-z0-9_-]+$`) に収まればそのまま、逸脱時は `lt-<sha1(id)>` を maxlen で切詰める決定的写像（写像表不要）。
  - NanoKVM 等 LT 外の room(`evt-*`/`dev-*`)と衝突しないよう `lt-` を予約。
- publisher identity = **`lt-present-<roomId>`**（room あたり単一発表者。重複 identity 制御で引き継ぎ）。
- device identity = **`lt-dev-<deviceId>`**（NanoKVM 等）。
- viewer identity = **`lt-view-<乱数>`**（匿名・視聴者ごと一意）。
- 「配信中(LIVE)」判定: LiveKit Webhook を LT が直接受信し、room ごとの映像トラック在否で判定（§6.4）。既存の LIVE バッジ（`control.js`・`publicRoutes` の部屋一覧 `live` フラグ）は `liveState.isLive(roomId)` で駆動。

---

## 4. 映像パスの置換設計（LT フォーク側）

### 4.1 発表者ページ `public/js/present.js`

- `getDisplayMedia({ video:{frameRate,width,height}, audio: publishAudio })`。**既定は音声なし**（`LIVEKIT_PUBLISH_AUDIO=false`）。publish は映像トラックのみ。
- JPEG キャプチャループ（旧 `captureFrame`/`tick`/`stream:frame`）を撤去し、`livekit-client` の `Room.connect` + `localParticipant.publishTrack` に置換:
  - `publishTrack(videoTrack, { name:'screen', source: Track.Source.ScreenShare, videoCodec:'h264', videoEncoding:{ maxBitrate:q.maxBitrate, maxFramerate:q.fps }, degradationPreference:'maintain-resolution', simulcast:false })`。
  - `contentHint:'motion'`（動画対応。スライド主体でも 24fps で可読）。
- トークン取得（§6.1）:
  1. `fetchPublishToken(roomId, presenterKey)` → `POST /api/livekit/publish-token`。
  2. 応答 `{ url, roomId, publishAudio, token }` を受け `Room.connect(url, token)` → `publishTrack`。
  3. 切断時（`RoomEvent.Disconnected`）は再取得・再接続。`DisconnectReason.DUPLICATE_IDENTITY`（二重接続による引き継ぎ）は再接続せずに終了表示。
- 引き継ぎ: identity を `lt-present-<roomId>` に固定し、LiveKit の重複 identity 制御で旧接続が落ちる挙動を利用。
- 発表者プレビューの danmaku(`comment:new` 購読)は現状維持（Socket.IO）。

### 4.2 ライブ視聴ページ `public/js/live.js` / `public/js/livekitView.js`

- `public/live.html` から旧 `<img id="l-frame">` を撤去。映像は `livekitView.js` が `<video>` を動的生成し、danmaku レイヤ(`#l-dm`)の下へ重畳（z-index: 映像 < live-wait(z2) < dm-layer(z3)）。
- `createStageVideo(stageEl, { onLive })`（`livekitView.js`）が二つの `<video>`（前面/裏）を持ち、`show(roomId, url, token)` / `clear()` を提供。`RoomEvent.TrackSubscribed`/`TrackUnsubscribed` で attach/detach。
- **視聴は 2 モード**:

  **(a) 部屋固定 `/<slug>/live/<roomId>`（room 直結）**
  - `fetchViewToken(slug, roomId)` → `POST /api/livekit/view-token` → `video.show(roomId, url, token)`。演目に追従しない。
  - NanoKVM フェイルオーバ（§5）の track 交替は同一 room 内で自然追従。

  **(b) 演目追従 `/<slug>/stage/live`（ステージ機構）**
  - Socket.IO `event:join` → `stage:update` を購読。切替のたびに `video.show(newRoomId, url, token)` を呼び、`livekitView.js` が**ダブルバッファで無瞬断切替**（裏バッファで新 room を connect → 最初の映像再生 or `SWAP_GRACE_MS`(1500ms) 経過で入替、シーケンス番号で古い切替を破棄）。待機状態(`active_room_id=null`)で `video.clear()`。
  - コメントは `stage:update` に従い `room:leave`/`room:join` で切替（danmaku）。
- **音声なし**: subscribe は映像のみ。`<video>` は `muted` 固定（autoplay 制約を実質回避）。
- LIVE バッジは Socket.IO `stream:status`（§6.4, `liveState` 発）で更新。
- コメント投稿/購読(`comment:create`/`comment:new`)・部屋更新は Socket.IO のまま不変。

### 4.3 モニター表示 `public/js/display.js` / `stage/display`

- コメントスクロール専用で映像を含まない → **無改修**（`stage:update` でコメント切替のみ）。

### 4.4 画質プリセット

`public/js/common.js` `STREAM_QUALITY_PRESETS`（`config.js` `streamQualityLevels=['standard','high']` と一致）:

| tier | 解像度 | maxBitrate | fps | 用途 |
|---|---|---|---|---|
| **standard（既定）** | 1920×1080 | **6 Mbps** | **24** | スライド + 動画の両対応（確定の基準） |
| high | 1920×1080 | 8 Mbps | 24 | 高ビットレート（2026-12-07 に 30 → 24fps。利用者の指示。コマ数は標準と同じ） |

- 既定 standard = **1080p / 6 Mbps / 24fps（ユーザー確定）**。`contentHint:'motion'` + 24fps を基準。
- **音声 publish しない**（映像のみ）。`degradationPreference:'maintain-resolution'`（可読性優先）、視聴少人数のため `simulcast:false`。

### 4.5 撤去・変更した既存要素

| 対象 | 変更 |
|---|---|
| `src/realtime/stream.js` | **削除**（JPEG 中継）。LIVE 状態は `src/realtime/liveState.js` へ。 |
| `src/realtime/socket.js` | `stream.register` 呼出を撤去。コメント/ステージ系は維持。 |
| `src/config.js` | `streamMaxFrameChars`/`streamMinFrameIntervalMs`/`socketMaxBufferBytes` を撤去。`livekit` 設定群 + `jsonEnv` 追加。 |
| `src/server.js` | `maxHttpBufferSize` 緩和を撤去。webhook raw route 追加、`liveState.init(io)`、`/api/livekit` マウント、CSP 更新（§9）。 |
| `public/present.html`/`live.html` | `<video>`（動的生成）・`livekit-client` 自己ホスト読込・danmaku 重畳の DOM 調整。 |
| `public/js/common.js` | `fetchPublishToken`/`fetchViewToken`/`STREAM_QUALITY_PRESETS` 追加、`LIVEKIT_UNCONFIGURED` エラー追加、`INVALID_FRAME` 撤去。 |
| `src/http/publicRoutes.js` | 部屋一覧 `live` フラグを `liveState.isLive(r.id)` へ。 |
| `src/http/adminRoutes.js` | 部屋削除時 `stream.endForRoom` → `liveState.clearRoom`。 |

### 4.6 視聴デバイス: ラズパイ kiosk（起動するだけで表示）

- **方式**: kiosk ブラウザ（Chromium `--kiosk --app=<URL>`）+ 固定 URL `https://<LT>/<slug>/stage/live`。§4.2(b) のステージ追従 + danmaku をそのまま享受。
- 配備物（`deploy/kiosk/`）:
  - `start-kiosk.sh`: `xset` で画面ブランク/DPMS 抑止 → `chromium-browser`(無ければ `chromium`) を `--kiosk --app="$LTCS_KIOSK_URL"` で起動。URL は `/etc/default/ltcs-kiosk` の `LTCS_KIOSK_URL`。
  - `ltcs-kiosk.service`: `graphical.target` 後に起動、`Restart=always`、`User=pi`、`DISPLAY=:0`/`XAUTHORITY`。
- autoplay: 音声トラック無しのため制約回避（`muted` 明示）。
- 特定部屋固定で見せたい場合は `/<slug>/live/<roomId>` を指定。

---

## 5. 配信元: ブラウザ画面共有 / NanoKVM HDMI 入力（フェイルオーバ）

**要件**: 画面共有が動かない端末では HDMI 出力 → NanoKVM に置換。NanoKVM を LT の「HDMI 入力枠」として使う。

### 5.1 原則: 1 room = 1 ソース

- ブラウザ発表者と NanoKVM は**同一 room `lt-<roomId>`** へ publish。視聴側は room 内の単一映像トラックを表示するだけ。
- **同時 1 ソース**をアプリ規約として LT が担保（HDMI 切替時はブラウザ publish を退出させる等, §5.3）。

### 5.2 room 割当（静的バインド）

- **方式確定: (A) 静的バインド。** `LIVEKIT_DEVICES`（JSON）で `deviceId → { key, roomId }` を宣言。例:
  `LIVEKIT_DEVICES='{"stage-a":{"key":"<device-secret>","roomId":"<roomId>"}}'`
- NanoKVM は `POST /api/livekit/device-token`（`{deviceId, key}`）で当該 room の publish トークンを取得し、`lt-<roomId>` へ publish。**部屋とデバイスは 1:1**。張替 API は不要。
- secret 非配置: NanoKVM は device-key のみ保持（LiveKit secret は LT のみ）。

### 5.3 フェイルオーバ操作（`source:set`, control_key 認可）

- `public/control.html` の入力ソース切替 UI（`c-src-screen` / `c-src-device`）→ `control.js` `setSource(source)` → Socket.IO `source:set { slug, controlKey, roomId, source }`。
- `src/realtime/stage.js` `source:set` ハンドラ（control_key を定数時間比較）:
  - `source==='screen'`: `LIVEKIT_DEVICES` のうち当該 room にバインドされた device を `removeParticipant(room.id, deviceIdentity(devId))` で退出。
  - `source==='device'`: 発表者 `removeParticipant(room.id, presentIdentity(room.id))` を退出。
- 視聴側は同一 room 内の track 交替を `TrackSubscribed`/`TrackUnsubscribed` で自然追従（ダブルバッファ不要）。
- LIVE 判定（§6.4）は「room に映像 publisher が 1 つでも在室」で真。

---

## 6. 制御プレーン（LT 内）: トークン発行・LIVE 把握

**原則**: LiveKit API secret は VM1 + LT の 2 箇所。LT がサーバ側で JWT を署名し、ブラウザ/デバイスへはトークンのみ返す。実装 `src/services/livekit.js`（署名/RoomService/webhook）+ `src/http/livekitRoutes.js`（HTTP I/F）。

- 共通: ルータ先頭で `livekit.configured()`（`apiKey`+`apiSecret` 有無）を見て未設定なら **503 `LIVEKIT_UNCONFIGURED`**。各ハンドラは発行前に `liveState.register(room.id)`（webhook の room 名 → roomId 逆引き登録）。
- トークン grant（`mint`）: 最小権限。`canPublishData:false` 固定（コメントは Socket.IO）。
  - publisher: `canPublish:true` / `canSubscribe:false`、TTL=`publishTtlSec`(6h)。
  - device: publisher と同じ grant、identity=`lt-dev-<deviceId>`。
  - viewer: `canSubscribe:true` / `canPublish:false`、TTL=`viewTtlSec`(1h)、identity ランダム。

### 6.1 `POST /api/livekit/publish-token` — 発表者

- ボディ `{ roomId, presenterKey }`。`roomRepo.get(roomId)` → `room.presenter_key` を `safeEqual` 定数時間比較。不一致/欠如は 403。room 無しは 404。
- 応答(200): `{ url, roomId, publishAudio, token }`（`token = await livekit.publishToken(room.id, room.title)`）。

### 6.2 `POST /api/livekit/view-token` — 視聴者

- ボディ `{ slug, roomId }`。`eventRepo.getBySlug(slug)` → room が当該 event 配下かを検証（slug 秘匿が認可）。
- 応答(200): `{ url, roomId, publishAudio, token }`（`viewToken`）。

### 6.3 `POST /api/livekit/device-token` — NanoKVM 等（静的バインド）

- 認可は 2 形式を受理（NanoKVM ファーム無改修のため）:
  - (1) 明示指定: ボディ `{ deviceId, key }`。`config.livekit.devices[deviceId].key` を `safeEqual`。
  - (2) **NanoKVM ファーム形式**: ヘッダ `X-Device-Key`（`deviceId` は送られない）。鍵で `LIVEKIT_DEVICES` を**逆引き**して deviceId を特定。
- どちらでも room/identity は **LT 側 `LIVEKIT_DEVICES` の静的バインド**（`dev.roomId` の room、identity=`lt-dev-<deviceId>`）で決定。リクエストの `room`（NanoKVM config の `room=` 行）は**無視**。
- 応答(200): `{ url, roomId, publishAudio, token, deviceId }`（`deviceToken`）。NanoKVM ファームは `url`+`token` のみ使用（room は JWT 内）。

### 6.4 `POST /api/livekit/webhook` — LIVE 状態（LiveKit → LT）

- `src/server.js` で **`express.json` より前に** `express.raw({ type:'*/*' })` で生ボディを受ける（WebhookReceiver の署名検証に生本文が必要）。
- `livekit.receiveWebhook(body, Authorization)`（`WebhookReceiver.receive`）で検証 → `liveState.handleWebhook(ev)`。検証失敗は 401、成功は 200。
- `src/realtime/liveState.js`:
  - メモリ上に `pubs: roomName → Map(identity → Set(trackSid))` / `started` / `idByName` を保持。
  - `handleWebhook` が `track_published`(映像=`type 1|'VIDEO'` のみ加算) / `track_unpublished` / `participant_left` / `room_finished` を処理。
  - LIVE 遷移時に `stream:status { roomId, live, startedAt }` を `room:<roomId>` へ emit。
  - `isLive(roomId)` / `statusPayload(roomId)` / `clearRoom(roomId)`（部屋削除時オフライン通知）/ `register(roomId)` / `init(io)` を公開。
- **LiveKit 管理コンソールで webhook 送信先に `https://<LT の公開 URL>/api/livekit/webhook` を登録**すること（§11, deploy 注記）。
- プロセス再起動で状態は失われるが、以後の webhook で再構成される（恒久 DB 化は不要と判断）。

---

## 7. ステージ（演目切替）= LT ネイティブ機構 + クライアント・ダブルバッファ

- 制御・実行ともに **LT 内で完結**（VM2 マトリクス廃止）。`src/realtime/stage.js`:
  - `event:join`（`event:<eventId>` ルームへ join、`statePayload` 返却）。
  - `stage:set { slug, controlKey, roomId }`（control_key 認可）→ `eventRepo.setActiveRoom` で DB 更新 → `stage:update` を `event:<eventId>` へ配信。
  - `source:set`（§5.3）。
- **切替シーケンス**:
  1. `control.js` → `stage:set`（controlKey）→ `stage.js`: `active_room_id` 更新(DB)。
  2. `stage:update { slug, activeRoomId, room }` を `event:<eventId>` へ配信。
  3. 視聴側:
     - `stage/live`(§4.2b): `livekitView.js` が新 room を**ダブルバッファ接続 → 無瞬断切替**。コメントは `room:leave`/`room:join`。
     - `stage/display`: `stage:update` でコメント即時切替。
- 権威は **`active_room_id`（DB）に一本化**。2-state 同期・route リトライ・リコンサイラは**不要**（LT 専用化の主目的）。

---

## 8. シーケンス（要約）

### 8.1 発表者が配信開始
```
present.js → fetchPublishToken(roomId, presenterKey) → LT POST /api/livekit/publish-token
LT: presenter_key 照合 → livekit.publishToken(署名, canPublish) → {url, token}
present.js: livekit-client Room.connect(wss://webrtc.…, token) → publishTrack(H.264, no audio)
VM1 → (webhook) → LT POST /api/livekit/webhook → liveState: LIVE=on → control/部屋一覧へ
```

### 8.2 視聴者が視聴（部屋固定）
```
live.js → fetchViewToken(slug, roomId) → LT POST /api/livekit/view-token（slug 秘匿で認可）
LT: event 配下検証 → livekit.viewToken(canSubscribe) → {url, token}
live.js: createStageVideo.show → Room.connect → TrackSubscribed → <video>。danmaku は Socket.IO 重畳
```

### 8.3 ステージ演目切替（オペレーター）
```
control.js → Socket.IO 'stage:set'(controlKey) → stage.js: active_room_id 更新(DB)
stage.js → 'stage:update'(event:<eventId>)
stage/live: livekitView.js が新 room を裏バッファ接続 → 最初の映像 or 1500ms 後に入替（無瞬断）
            コメントは room:leave/join で切替
stage/display: stage:update でコメント切替
```

### 8.4 ブラウザ画面共有 → NanoKVM(HDMI)フェイルオーバ（§5.3）
```
control.html 入力ソース切替 → control.js setSource('device') → Socket.IO 'source:set'(controlKey)
stage.js: livekit.removeParticipant(room, presentIdentity) で発表者を退出
NanoKVM: device-key → LT /api/livekit/device-token(room=lt-<id>) → publish(H.264, 同一 room)
視聴側: 同一 room 内の track 交替を TrackUnsubscribed→TrackSubscribed で自然追従
```

---

## 9. セキュリティ / CSP

- **CSP（`src/server.js`）**:
  - `script-src 'self'`: `livekit-client` は `public/vendor/livekit-client.esm.mjs` に自己ホスト（CDN 無し）。
  - `connect-src 'self' ws: wss:`: LT 自身（トークン取得・Socket.IO）+ VM1 SFU（シグナリング wss）。
  - `media-src 'self' blob:` / `worker-src 'self' blob:` を追加（WebRTC の MediaStream/worker 用）。
  - ICE/STUN/TURN（UDP/TCP/TURNS443）は CSP 非対象。
- **secret 所在**: LiveKit API secret は **VM1 + LT（`/etc/ltcs.env`, 権限 root:ltcs 0640）** のみ。ブラウザ/デバイスへは短命 JWT のみ。
- **認可境界**: 発表=presenter_key / 視聴=slug 秘匿 / 演目・ソース切替=control_key / device=device-key。いずれも `safeEqual` 定数時間比較。
- **TTL**: publish JWT = 6h（`LIVEKIT_PUBLISH_TTL_SEC`）、view JWT = 1h（`LIVEKIT_VIEW_TTL_SEC`）。切断・期限前に再取得。剥奪は TTL 切れ + 必要時 `removeParticipant`。
- 既存 LT のセキュリティ（レート制限・NG ワード・本人性トークン）は不変。

---

## 10. ネットワーク / ポート / ドメイン

- 発表者/視聴ブラウザ → **VM1**: `wss://webrtc.example.com`（443, シグナリング + メディア + TURN/TLS）。媒体 UDP 50000–50100 / ICE-TCP 7881 / TURNS 443 フォールバック。
- 発表者/視聴ブラウザ → **LT**: 既定 3000（前段リバプロで HTTPS）。トークン取得 + コメント Socket.IO。
- **VM1 → LT**: `https://<LT>/api/livekit/webhook`（LIVE webhook, §6.4）。LiveKit コンソールに登録。
- **LT → VM1**: `LIVEKIT_HOST`（既定は `LIVEKIT_URL` の ws→http 読替）への RoomService 呼出（`removeParticipant`）。
- `getDisplayMedia`/WebRTC は secure context 必須 → LT 前段の HTTPS 化は必須。
- 旧構想の VM2 向けクロスオリジン/CORS/SSE は**不要**（LT 専用化）。
- 地域制限（JP 限定）下では VM1 到達が JP IP に限られる点に留意。

---

## 11. 環境変数（`.env.example` / `deploy/ltcs.env.example` / `compose.yaml`）

実装の `src/config.js` に準拠:
- `LIVEKIT_URL` = `wss://webrtc.example.com`（SFU wss）
- `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET`（**サーバのみ・コミット禁止・0640**）
- `LIVEKIT_HOST`（任意。RoomService/HTTP。未設定なら `LIVEKIT_URL` を ws→http 読替）
- `LIVEKIT_ROOM_PREFIX` = `lt-`、`LIVEKIT_ROOM_MAXLEN` = `64`、`LIVEKIT_ROOM_PATTERN` = `^[A-Za-z0-9_-]+$`
- `LIVEKIT_PUBLISH_TTL_SEC` = `21600`(6h)、`LIVEKIT_VIEW_TTL_SEC` = `3600`(1h)
- `LIVEKIT_PUBLISH_AUDIO` = `false`（映像のみ）
- `LIVEKIT_DEVICES` = `{}`（NanoKVM 静的バインド。`{"stage-a":{"key":"...","roomId":"..."}}`）
- kiosk: `/etc/default/ltcs-kiosk` の `LTCS_KIOSK_URL`（§4.6）

> **デプロイ注記**: LiveKit 管理コンソールで webhook 送信先に `https://<このホストの公開 URL>/api/livekit/webhook` を登録すること（LIVE 把握に必須）。

### 11.1 デプロイ成果物（`deploy/`）

- `deploy/ltcs.service`（systemd, `/opt/lt_comment_scroll`, User=ltcs, ハードニング: `ProtectSystem=strict` + `ReadWritePaths=/opt/lt_comment_scroll/data`, `NoNewPrivileges` 他）。
- `deploy/ltcs.env.example`（`/etc/ltcs.env` 雛形）。
- `compose.yaml`（Docker。`LIVEKIT_*` env passthrough、`ltcs-data` volume、healthcheck）。
- `deploy/kiosk/{start-kiosk.sh, ltcs-kiosk.service}`（ラズパイ kiosk, §4.6）。
- `public/vendor/livekit-client.esm.mjs`（+ `.map`）自己ホスト。`livekit-client` は devDependency だが本番では `public/vendor` 同梱のため `npm ci --omit=dev` で可。

---

## 12. 受け入れテスト

| # | テスト | 合格条件 |
|---|---|---|
| L1 | 発表者が配信開始 | presenter_key で publish トークン取得 → VM1 に H.264 publish。視聴側に到達（webrtc-internals で可視） |
| L2 | 誤 presenter_key | LT が 403。配信不可 |
| L3 | 視聴（部屋固定） | slug URL から view トークン取得 → 映像到達。danmaku が映像上を流れる |
| L4 | 視聴者スケール | 視聴者増で **LT 下り帯域が映像分増えない**（VM1 ファンアウト） |
| L5 | ステージ演目切替 | コントロールで演目変更 → `stage:update` で `stage/live` が新 room へ**ダブルバッファ無瞬断**切替。コメントも切替 |
| L5c | 権威の一致 | 複数視聴者が同時接続中に演目切替 → 全員が `active_room_id` どおり同一 room を表示 |
| L6 | 待機/停止表示 | 発表者未接続時は待機表示。切断で停止表示（track/participant イベント駆動） |
| L7 | 回線断復帰 | 発表者切断 → トークン再取得 → 再 publish で復帰。視聴側も自動再 subscribe |
| L8 | LIVE バッジ | 配信中の部屋が control/部屋一覧で LIVE 表示（webhook → liveState 由来） |
| L8b | webhook 検証 | 不正署名の webhook は 401、正当な webhook のみ LIVE 状態に反映 |
| L9 | secret 不在 | ブラウザ配布物に LiveKit API secret が無い（JWT のみ）。secret は VM1 + `/etc/ltcs.env` のみ |
| L10 | コメント回帰 | 投稿/編集/削除/リアクション/NG/レート制限が従来どおり |
| L11 | HDMI フェイルオーバ | `source:set` で NanoKVM(HDMI)へ切替 → 同一部屋で配信継続。視聴側が自然追従（§5.3/§8.4） |
| L12 | 1 ソース保証 | ブラウザ publish と NanoKVM が同時に出ない（切替時に旧ソースを `removeParticipant`） |
| L13 | ラズパイ kiosk | 電源 on だけで `stage/live` が表示され演目追従（§4.6） |
| L14 | 未設定ガード | `LIVEKIT_API_KEY`/`SECRET` 未設定時、トークン系が 503 `LIVEKIT_UNCONFIGURED` |

---

## 13. 決定事項（確定）

1. **アーキテクチャ** = **LT 専用化**（トークン署名・webhook 受信・RoomService・演目切替をすべて LT へ統合）。残る分離は VM1 SFU のみ。
2. **演目切替** = LT ネイティブ（`active_room_id` + `stage:update` + client ダブルバッファ）。VM2 マトリクス・route API・SSE・CORS・リコンサイラは**廃止**。
3. **NanoKVM** = (A) 静的バインド（`LIVEKIT_DEVICES`、部屋とデバイス 1:1、§5.2）。
4. **ラズパイ kiosk** = kiosk ブラウザ + 固定 URL `stage/live`（§4.6）。
5. **トークン I/F** = `/api/livekit/{publish,view,device}-token`（§6.1–6.3）+ `/api/livekit/webhook`（§6.4）。すべて LT 内署名。
6. **TTL** = publish 6h / view 1h（§9/§11）。
7. **画質** = standard 1080p/6Mbps/24fps（既定）/ high 1080p/8Mbps/24fps（§4.4。2026-12-07 に 30 → 24fps）。**音声なし**（映像のみ）。
8. **視聴規模** = 3〜4 名想定（simulcast off・帯域余裕）。
9. **secret 所在** = VM1 + LT（`/etc/ltcs.env`）の 2 箇所。
10. **SDK** = `livekit-server-sdk@2.19.2`（サーバ署名）/ `livekit-client@2.23.0`（self-host）。

---

## 14. 残作業

1. **LT サーバへデプロイ**（systemd or Docker）。`/etc/ltcs.env` に `LIVEKIT_API_KEY/SECRET` を配置、LiveKit コンソールに webhook 登録。※リモート共有環境への操作のため、デプロイ方式をユーザーに確認してから実施。
2. **受け入れテスト L1–L14 を消化**（§12）。
3. 本番 HTTPS 前段（リバプロ）の確認（secure context / webhook 受信 / Socket.IO WS upgrade）。
