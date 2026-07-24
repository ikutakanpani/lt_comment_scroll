# LT Comment Scroll 詳細設計書

- owner:
- author:
- status: draft
- updated: 2026-06-19
- related:
  - ../00_project/project_policy.md
  - ../01_requirements/requirements.md
  - ./basic_design.md

## 1. 目的

本書は、基本設計書（`basic_design.md`）の方針に基づき、実装に直接落とせる粒度で、ディレクトリ構成・DB スキーマ（DDL）・REST API・Socket.IO イベント契約・本人性／認可・画面詳細・スタイリングを定義する。

## 2. 設計原則

- 状態の真実はサーバー（SQLite）が持つ。クライアントは Socket イベントで同期する。
- 投稿・編集・削除・リアクションは Socket イベント経由。初期表示と管理操作は REST。
- サーバーは受信ペイロードを必ず検証（必須・文字数・NG ワード・本人性・認可）してから永続化・配信する。
- クライアントへ配信するコメント表現に author_secret を含めない。
- 表示はすべてテキストとして挿入（`textContent`）し、HTML を解釈させない（XSS 防止）。

## 3. 実装技術構成

- ランタイム: Node.js 22.5+ / CommonJS。
- HTTP/静的配信: Express。
- リアルタイム: Socket.IO（サーバー同梱の client を `/socket.io/socket.io.js` から配信）。
- 永続化: Node.js 組み込みの `node:sqlite`（`DatabaseSync`・同期 API・単一ファイル）。
  - 基本設計では better-sqlite3 を想定していたが、実行環境にネイティブビルドツール（make/gcc）が無いため、ネイティブ依存ゼロで同等の同期 SQLite API を持つ組み込み `node:sqlite` を採用した。API 形（`prepare/run/get/all/exec`・PRAGMA）はほぼ同一で設計と等価。外部依存は express と socket.io のみ。
- ID 生成: `crypto.randomUUID()`。
- フロント: 素の HTML/CSS/JS（ES Modules）。ビルド工程なし。

## 4. ディレクトリ構成方針

```
lt_comment_scroll/
├── package.json
├── .env.example
├── README.md
├── doc/                         # 設計文書（本書ほか）
├── data/                        # SQLite ファイル(.gitignore)
│   └── lt_comment.db
├── src/
│   ├── server.js                # 起動・Express・Socket.IO 結線・ルーティング
│   ├── config.js                # 環境変数読み込み（ポート/パスコード/NG方針）
│   ├── db.js                    # node:sqlite 接続・スキーマ初期化(migrate)
│   ├── presenters.js            # DB行→公開表現(event/room/comment、secret除外)
│   ├── repositories/
│   │   ├── eventRepo.js         # events CRUD・ランダム slug 生成
│   │   ├── roomRepo.js          # rooms CRUD（event 配下）
│   │   ├── commentRepo.js       # comments CRUD・履歴取得
│   │   ├── reactionRepo.js      # reactions トグル・集計
│   │   └── ngWordRepo.js        # ng_words CRUD（event 配下）
│   ├── services/
│   │   ├── ngWordService.js     # NGワード適用(伏字化/ブロック) ※words を受け取る純関数
│   │   ├── identity.js          # 入力正規化・author_secret 検証
│   │   └── rateLimiter.js       # 投稿レート制限
│   ├── http/
│   │   ├── publicRoutes.js      # イベント情報/部屋一覧/履歴 GET（slug スコープ）
│   │   └── adminRoutes.js       # 管理(パスコード認可) イベント/部屋CRUD/モデレーション/NG
│   └── realtime/
│       ├── socket.js            # join/postComment/edit/delete/react ハンドラ
│       ├── stream.js            # ライブ配信（画面共有フレーム中継）ハンドラ
│       └── stage.js             # ステージ（演目のリアルタイム切替）ハンドラ
└── public/
    ├── index.html               # 参加者: 表示名 + 部屋一覧 + チャット (SPA的に切替)
    ├── display.html             # モニター表示
    ├── live.html                # ライブ視聴（画面共有 + 流れるコメント）※ステージモード兼用
    ├── present.html             # 発表者（画面共有の配信元）
    ├── control.html             # 会場コントロール（ステージ演目切替）
    ├── admin.html               # 管理画面（イベント作成 + 配下管理）
    ├── css/
    │   └── style.css
    └── js/
        ├── common.js            # 識別子/Cookie/テーマ/API/Socket 接続の共通
        ├── danmaku.js           # ニコニコ風の流れるコメント描画（重なり回避なし）
        ├── participant.js       # 参加者画面ロジック
        ├── display.js           # モニター表示ロジック（部屋固定/ステージ両モード）
        ├── live.js              # ライブ視聴ロジック（部屋固定/ステージ両モード）
        ├── present.js           # 発表者（キャプチャ・フレーム送出）ロジック
        ├── control.js           # 会場コントロール（演目切替）ロジック
        └── admin.js             # 管理画面ロジック
```

### 4.1 役割分担

- repositories: SQL に閉じた CRUD。ビジネス判断を持たない。
- services: NG ワード適用・本人性検証・レート制限などの判断ロジック。
- http: REST エンドポイント。リクエスト検証 → service/repo → レスポンス。
- realtime: Socket イベント受信 → 検証 → 永続化 → 当該部屋へブロードキャスト。

## 5. データベース設計

SQLite。起動時に `db.js` が以下 DDL を冪等に適用する（`CREATE TABLE IF NOT EXISTS`）。

### 5.1 DDL

```sql
-- イベント（LT 大会）。参加者/モニター向けのランダム URL を slug で識別する。
CREATE TABLE IF NOT EXISTS events (
  id             TEXT PRIMARY KEY,          -- UUID
  slug           TEXT NOT NULL UNIQUE,      -- base64url 12文字(≒72bit) のランダム識別子
  title          TEXT NOT NULL,             -- 大会名
  created_at     INTEGER NOT NULL,          -- epoch ms
  control_key    TEXT NOT NULL DEFAULT '',  -- 会場コントロール（ステージ切替）キー(base64url 16文字・秘匿)
  active_room_id TEXT                       -- ステージ表示中の部屋。NULL=待機
);

-- 部屋（LT 題名）。イベント配下。
CREATE TABLE IF NOT EXISTS rooms (
  id            TEXT PRIMARY KEY,          -- UUID
  event_id      TEXT NOT NULL,             -- 所属イベント
  title         TEXT NOT NULL,             -- LT 題名
  description   TEXT NOT NULL DEFAULT '',  -- 説明
  status        TEXT NOT NULL DEFAULT 'open', -- 'open' | 'closed'
  created_at    INTEGER NOT NULL,          -- epoch ms
  sort_order    INTEGER NOT NULL DEFAULT 0, -- 一覧表示順
  presenter_key TEXT NOT NULL DEFAULT '',   -- ライブ配信開始キー(base64url 16文字・秘匿)
  FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_rooms_event ON rooms(event_id, sort_order);

-- コメント
CREATE TABLE IF NOT EXISTS comments (
  id           TEXT PRIMARY KEY,         -- UUID
  room_id      TEXT NOT NULL,
  author_id    TEXT NOT NULL,            -- 公開識別子
  author_secret TEXT NOT NULL,           -- 本人性検証用(非公開)
  display_name TEXT NOT NULL,            -- 投稿時点の表示名
  body         TEXT NOT NULL,            -- 本文(NG適用後)
  status       TEXT NOT NULL DEFAULT 'visible', -- 'visible' | 'hidden'
  edited       INTEGER NOT NULL DEFAULT 0,       -- 0/1
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_comments_room ON comments(room_id, created_at);

-- リアクション（comment×author×type で一意）
CREATE TABLE IF NOT EXISTS reactions (
  comment_id TEXT NOT NULL,
  author_id  TEXT NOT NULL,
  type       TEXT NOT NULL DEFAULT 'like',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (comment_id, author_id, type),
  FOREIGN KEY (comment_id) REFERENCES comments(id) ON DELETE CASCADE
);

-- NG ワード（イベント単位）
CREATE TABLE IF NOT EXISTS ng_words (
  event_id   TEXT NOT NULL,
  word       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, word),
  FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
);
```

- `PRAGMA foreign_keys = ON;` を接続時に有効化し、イベント削除で配下の部屋・コメント・リアクション・NGワードを、部屋削除でコメント・リアクションを連鎖削除する。
- `PRAGMA journal_mode = WAL;` で読み書き並行性を確保する。
- `db.js` は起動時、events 概念導入前の旧スキーマ（rooms に `event_id` 列が無い等）を検出した場合、開発データを破棄して再作成する（本番運用前提なしの簡易マイグレーション）。
- slug は `crypto.randomBytes(9).toString('base64url')`（12文字）で生成し、衝突時はリトライする。

追加マイグレーション: `presenter_key`（rooms）・`control_key` / `active_room_id`（events）列を持たない既存 DB には、起動時に `ALTER TABLE ADD COLUMN` で列を追加し、既存行へキーを採番する（`db.js`・冪等）。

### 5.2 コメントの公開表現（クライアント配信形）

`author_secret` を除外し、リアクション集計を付与した形で配信・取得する。

```jsonc
{
  "id": "uuid",
  "roomId": "uuid",
  "authorId": "uuid",          // 公開識別子（自分判定用に own と突合）
  "displayName": "ゲスト1234",
  "body": "発表おもしろい！",
  "status": "visible",         // hidden はモニター/参加者表示から除外
  "edited": false,
  "createdAt": 1718800000000,
  "updatedAt": 1718800000000,
  "reactions": { "like": 3 }   // type ごとの件数
}
```

## 6. 本人性・認可設計

### 6.1 参加者識別子（author_id / author_secret）

- 初回アクセス時、クライアントが未保持なら `common.js` が生成して保持する。
  - `authorId = crypto.randomUUID()`（公開）
  - `authorSecret = crypto.randomUUID()`（秘密、本人性検証用）
- 保持先: Cookie（`ltcs_author_id`, `ltcs_author_secret`, `ltcs_display_name`）。要件「Cookie 保存」に合わせる。
  - 属性: `path=/; max-age=31536000; SameSite=Lax`。本人性トークンは JS から送出するため **HttpOnly にはしない**（HttpOnly だと JS が秘密値を Socket ペイロードへ載せられず、本ツールの本人性照合方式が成立しない）。
  - 表示名は日本語等を含むため Cookie 値は `encodeURIComponent` でエンコードして保存する。
  - 読み書きは `common.js` の薄い Cookie ヘルパ（`getCookie/setCookie`）に集約する。
- 投稿時、クライアントは `authorId` と `authorSecret` を送信。サーバーはコメントへ両者を保存。
- 編集・削除時、クライアントは `authorSecret` を送信。サーバーは対象コメントの `author_secret` と一致する場合のみ許可。

### 6.2 管理認可（パスコード）と URL 秘匿モデル

- 管理は固定の `/admin` に集約する（主催者のみが使う）。環境変数 `ADMIN_PASSCODE` を正とする。
- 管理画面はパスコードを入力し（成功時 sessionStorage 保持）、以降の管理 REST 呼び出しに `X-Admin-Passcode` ヘッダで付与。サーバーは管理ルートでヘッダを照合し、不一致は 401。パスコードはサーバーログに出力しない。
- 参加者・モニターの公開面は **イベントごとのランダム URL（slug）配下** に置き、URL 自体を秘匿の手段とする。`/admin` はパスコードで保護されるため、公開 URL から管理面は開けない。
- すべてのイベントは単一の `ADMIN_PASSCODE` で管理する（主催者単独運用前提）。テナント分離は参加者向け URL の秘匿で実現する。

## 7. REST API 設計

ベース: `/api`。レスポンスは JSON。エラーは `{ "error": { "code": "...", "message": "..." } }`。

### 7.1 公開 API（参加者・モニター、イベント slug スコープ）

| メソッド | パス | 概要 | 認可 |
| --- | --- | --- | --- |
| GET | `/api/events/:slug` | イベント情報（title） | なし |
| GET | `/api/events/:slug/rooms` | 当該イベントの部屋一覧（status 付き） | なし |
| GET | `/api/events/:slug/rooms/:roomId` | 部屋詳細（所属イベントを検証） | なし |
| GET | `/api/events/:slug/rooms/:roomId/comments?limit=200` | 直近コメント履歴（visible のみ、reactions 集計込み、昇順） | なし |

- 部屋は `room.event_id` が slug のイベントと一致する場合のみ返す（他イベントの roomId では 404）。
- 履歴の `limit` 既定 200・上限 500。`createdAt` 昇順で返し、クライアントはそのまま下に積む。
- 投稿・編集・削除・リアクションは REST に置かず Socket イベントとする（リアルタイム配信と一体化のため）。ただし Socket 不通時のフォールバックは本フェーズでは持たない（未決事項）。

### 7.2 管理 API（`X-Admin-Passcode` 必須）

| メソッド | パス | 概要 |
| --- | --- | --- |
| POST | `/api/admin/login` | パスコード検証（成否のみ返す。クライアント保持の確認用） |
| GET | `/api/admin/events` | イベント一覧（roomCount 付き） |
| POST | `/api/admin/events` | イベント作成（title 必須）→ slug 発行 |
| PATCH | `/api/admin/events/:slug` | イベント改名（title） |
| DELETE | `/api/admin/events/:slug` | イベント削除（配下を連鎖削除・各部屋へ通知） |
| GET | `/api/admin/events/:slug/rooms` | 部屋一覧（commentCount 付き） |
| POST | `/api/admin/events/:slug/rooms` | 部屋作成（title 必須, description 任意） |
| PATCH | `/api/admin/events/:slug/rooms/:roomId` | 部屋更新（title/description/status/sort_order） |
| DELETE | `/api/admin/events/:slug/rooms/:roomId` | 部屋削除（コメント・リアクション連鎖削除） |
| GET | `/api/admin/events/:slug/rooms/:roomId/comments` | モデレーション用（hidden 含む全件） |
| POST | `/api/admin/comments/:commentId/hide` | コメント非表示化（commentId はグローバル一意） |
| POST | `/api/admin/comments/:commentId/delete` | コメント削除 |
| GET | `/api/admin/events/:slug/ng-words` | NG ワード一覧（当該イベント） |
| POST | `/api/admin/events/:slug/ng-words` | NG ワード追加（word） |
| DELETE | `/api/admin/events/:slug/ng-words/:word` | NG ワード削除 |

- イベント/部屋の作成・更新・削除、コメント非表示・削除は、結果を Socket で関連部屋へ通知する（8 章）。
- 部屋を返す管理 API（一覧・作成・更新）は `presenterKey`（配信キー）を含む admin 表現（`presenters.adminRoom`）で返す。イベントを返す管理 API（一覧・作成）は `controlKey`・`activeRoomId` を含む admin 表現（`adminEvent`）で返す。公開 API・Socket ブロードキャストは公開表現のみで、これらのキーを決して含めない。
- 公開 `GET /api/events/:slug/rooms` は各部屋に `live`（画面共有配信中か）を含める（コントロール画面の表示用）。

## 8. Socket.IO イベント設計

接続名前空間はデフォルト（`/`）。クライアントは入室時に部屋へ `join` する。

### 8.1 クライアント → サーバー

| イベント | ペイロード | 処理 |
| --- | --- | --- |
| `room:join` | `{ roomId }` | 当該 Socket を `room:<roomId>` に join。ack で `{ ok }`。 |
| `room:leave` | `{ roomId }` | leave。 |
| `comment:create` | `{ roomId, authorId, authorSecret, displayName, body }` | 検証→NG適用→保存→`comment:new` を部屋へ broadcast。ack で `{ ok, comment }` か `{ error }`。 |
| `comment:edit` | `{ commentId, authorSecret, body }` | 本人性検証→NG適用→更新(edited=1)→`comment:update` を部屋へ broadcast。 |
| `comment:delete` | `{ commentId, authorSecret }` | 本人性検証→削除→`comment:remove` を部屋へ broadcast。 |
| `reaction:toggle` | `{ commentId, authorId, type }` | トグル→集計→`comment:reactions` を部屋へ broadcast。 |
| `stream:start` | `{ roomId, presenterKey }` | 配信キーを定数時間比較で検証→配信者登録（既存配信は引き継ぎ、旧配信者へ `stream:taken-over`）→部屋へ `stream:status`。 |
| `stream:frame` | `{ roomId, frame }` | 現配信者のみ受理。data URL 形式（jpeg/webp/png）・サイズ上限・最小間隔を検証→最新フレームとしてメモリ保持→部屋へ volatile `stream:frame`。 |
| `stream:stop` | `{ roomId }` | 現配信者のみ。配信状態を破棄→部屋へ `stream:status`（live:false）。 |
| `stream:state` | `{ roomId }` | ack で `{ live, startedAt, frame }`（途中入室者の初期同期用。frame は保持中の最新フレーム）。 |
| `event:join` | `{ slug }` | 当該 Socket を `event:<eventId>` に join（ステージ画面・コントロール画面用）。ack で `{ ok, event, activeRoomId, room }`（現在のステージ状態）。 |
| `stage:set` | `{ slug, controlKey, roomId }` | コントロールキーを定数時間比較で検証→`active_room_id` を永続更新（`roomId: null` で待機）→イベントへ `stage:update` を broadcast。部屋の所属イベントも検証。 |

### 8.2 サーバー → クライアント（部屋単位 broadcast）

| イベント | ペイロード | 受信側の挙動 |
| --- | --- | --- |
| `comment:new` | コメント公開表現 | 末尾に追加し自動スクロール。 |
| `comment:update` | コメント公開表現 | 対象を本文差し替え・「編集済み」表示。 |
| `comment:remove` | `{ commentId }` | 対象を表示から除去。 |
| `comment:reactions` | `{ commentId, reactions }` | 対象のリアクション数を更新。 |
| `room:update` | 部屋表現 | 部屋状態（open/closed・題名）を更新。closed なら入力欄を無効化。 |
| `room:closed-deleted` | `{ roomId }` | 部屋削除通知。参加者/モニターを一覧へ戻す。 |
| `stream:status` | `{ roomId, live, startedAt }` | ライブ視聴画面の LIVE/待機表示を切替。 |
| `stream:frame` | `{ roomId, frame }` | 配信画面（img）を最新フレームへ差し替え。volatile 配信（詰まり時は古いフレームを破棄）。 |
| `stream:taken-over` | `{ roomId }` | （旧配信者宛）別端末が配信を引き継いだ通知。ローカルのキャプチャを停止。 |
| `stage:update` | `{ slug, activeRoomId, room }` | （`event:<eventId>` 宛）ステージ画面は当該部屋へ表示を切替（null なら待機表示）。コントロール画面は選択状態を更新。 |

### 8.3 検証・エラー方針

- `comment:create`: body を trim、1〜500 文字、空不可。レート制限（`rateLimiter`）超過時は ack で `{ error: { code: 'RATE_LIMITED' } }`。
- `comment:edit/delete`: `authorSecret` 不一致は `{ error: { code: 'FORBIDDEN' } }`。
- closed 部屋への `comment:create` は `{ error: { code: 'ROOM_CLOSED' } }`。
- すべての本文は保存前に NG ワード適用（8.4）。

### 8.4 NG ワード適用（ngWordService）

- NG ワードはイベント単位。`comment:create`/`comment:edit` 時に、対象部屋の `event_id` から `ngWordRepo.listByEvent` で語句を取得し適用する。`ngWordService.apply(body, words)` は語句配列を受け取る純関数。
- 既定方針は環境変数 `NG_WORD_MODE`（`mask` | `block`、既定 `mask`）。
- `mask`: 本文中の NG ワード出現箇所を同字数の伏字（`●`）へ置換して保存・配信。
- `block`: NG ワードを含む投稿を拒否し、ack で `{ error: { code: 'NG_WORD' } }`。
- 判定は大文字小文字を無視した部分一致（日本語はそのまま部分一致）。

### 8.5 レート制限（rateLimiter）

- author_id 単位のトークンバケット。既定: 1 件/秒、バースト 5。超過は `RATE_LIMITED`。
- 値は `config.js` 経由で環境変数から調整可能。

### 8.6 ライブ配信（stream.js）

- 配信状態は `Map<roomId, { socketId, frame, frameAt, startedAt }>` のメモリ保持のみ（永続化なし。プロセス再起動で配信終了扱い）。
- 認可: `stream:start` の `presenterKey` を `rooms.presenter_key` と定数時間比較。以降のフレーム・停止は登録済み `socketId` の一致で認可する。
- フレーム検証: `data:image/(jpeg|webp|png);base64,` 形式のみ・`STREAM_MAX_FRAME_CHARS`（既定 6M 文字。最高画質プリセットが通る値）以下・`STREAM_MIN_FRAME_INTERVAL_MS`（既定 150ms = 最大 5fps + クライアントタイマーの揺らぎ余裕）でサーバー側スロットル。Socket.IO の `maxHttpBufferSize` は 8MB に引き上げ。
- 画質プリセット: サイト設定 `stream_quality`（`low` | `standard` | `high` | `ultra`、既定 `standard`）。管理 API `PUT /api/admin/settings` の `streamQuality` で更新（不明値は `INVALID_QUALITY`）。公開 `GET /api/settings` にも含まれ、発表者クライアントが配信開始時に取得して適用する。プリセットの実値（解像度・fps・JPEG 品質）はクライアント `common.js` の `STREAM_QUALITY_PRESETS` に一元定義（low: 960px/1fps/q0.6、standard: 1280px/2fps/q0.75、high: 1920px/3fps/q0.85、ultra: 2560px/5fps/q0.92）。
- 配信終了条件: `stream:stop`／配信者ソケット切断／部屋・イベント削除（adminRoutes から `stream.endForRoom`）。いずれも部屋へ `stream:status`（live:false）を通知。
- 引き継ぎ: 正しいキーによる新たな `stream:start` は既存配信を置き換え、旧配信者へ `stream:taken-over` を通知（発表者端末のリロード・回線断復帰を想定）。旧ソケットからのフレームは `NOT_PRESENTER` で拒否。

### 8.7 ステージ切替（stage.js）

- イベントごとの「ステージ表示中の部屋」は `events.active_room_id` に永続（サーバー再起動・画面リロード後も保持）。
- 認可: `stage:set` の `controlKey` を `events.control_key` と定数時間比較。切替対象の部屋は当該イベント所属かを検証（他イベントの roomId は `ROOM_NOT_FOUND`）。
- 通知: 切替結果は `event:<eventId>` の Socket ルームへ `stage:update` として broadcast。ステージ画面・コントロール画面は `event:join` でこのルームに入る。
- 部屋削除時: 削除対象がステージ表示中なら `clearIfActive`（adminRoutes から削除前に呼ぶ）で待機状態へ戻し `stage:update`（null）を通知する。
- ステージ画面（display.js / live.js のステージモード）: `stage:update` 受信で `room:leave` → 表示リセット →（部屋があれば）履歴/配信状態を取得し `room:join`。切替連打時は roomId 不一致の古い応答を破棄する。再接続時は `event:join` の ack で最新状態へ同期。

## 9. 画面詳細設計

### 9.1 参加者画面（`index.html` + `participant.js`）

URL `/:slug`（または `/:slug/room/:roomId`）。`participant.js` は先頭セグメントを slug として読み、`GET /api/events/:slug` で存在確認（無ければ「イベントが見つかりません」を表示）。状態を JS で 3 ビュー切替（名前入力／部屋一覧／チャット）。

- 名前入力ビュー: 表示名 input（1〜32 文字）＋「はじめる」。保存後、部屋一覧へ。ヘッダに「名前変更」導線。
- 部屋一覧ビュー: `GET /api/events/:slug/rooms` をカード表示（ヘッダにイベント名）。open は「入室」、closed は「閲覧のみ」。選択で chat へ（`history.pushState` で `/:slug/room/:roomId`）。
- チャットビュー:
  - 入室時 `GET /api/events/:slug/rooms/:roomId/comments` で履歴描画 → `room:join`。
  - メッセージ行: 表示名・本文・時刻・リアクションボタン＋数。自分（authorId 一致）は編集／削除メニュー。
  - 入力欄: テキスト＋送信。Enter 送信（Shift+Enter 改行）。送信で `comment:create`。
  - 自動スクロール: 最下部追従。ユーザーが上方向に一定量スクロールしたら停止し「最新へ」ボタン表示、押下／最下部復帰で再開（FR-05）。
  - closed 部屋では入力欄を無効化（`room:update` で動的反映）。
  - 受信 `comment:new/update/remove/reactions` を DOM へ反映。
- ヘッダにテーマ切替（🌙/☀️）を配置（11.3）。

### 9.2 モニター表示画面（`display.html` + `display.js`）

- URL `/:slug/display/:roomId`（部屋固定モード）または `/:slug/stage/display`（ステージモード。パス第 2 セグメントが `stage` かで判定）。
- ステージモード: 起動時とソケット接続時に `event:join` で現在の演目へ同期し、`stage:update` で部屋を切替（履歴再取得・feed 差し替え）。待機時は「演目の開始をお待ちください」を表示。
- 履歴ロード（`GET /api/events/:slug/rooms/:roomId/comments`）→ `room:join` → 受信イベントを大きなフォントで下から積む。
- 常時最下部追従の自動スクロール（最新が下端）。
- 表示調整パネル（⚙）: 文字サイズ・行間・自動スクロール速度は端末 localStorage（`ltcs.display`）保持。テーマは共通 Cookie（11.3）で切替。
- `hidden` 化・削除・編集・リアクションもリアルタイム反映。投稿欄は持たない。

### 9.2a ライブ視聴画面（`live.html` + `live.js`）

- URL `/:slug/live/:roomId`（部屋固定モード）または `/:slug/stage/live`（ステージモード）。部屋情報取得 → Socket 接続 → `room:join` → `stream:state`（ack）で現在の配信状態・最新フレームを初期同期。
- ステージモード: `stage:update` で部屋を切替（弾幕クリア・フレームリセット → 新しい部屋の `room:join` + `stream:state`）。投稿欄は表示中の部屋へ投稿する。
- ステージ: `img`（`object-fit: contain`・黒背景）へ `stream:frame` の data URL をそのまま代入。非配信時は待機表示を重畳（直前フレームは消さない）。
- 流れるコメント: `comment:new` 受信ごとに `danmaku.js` の `push(body)`。縦位置は `Math.random()` による純粋ランダムで、**重なり回避（レーン管理・衝突判定・位置調整）は実装しない**（特許配慮の恒久方針。`danmaku.js` 冒頭コメントに明記）。横断は Web Animations API の linear アニメーション（約 7〜9 秒・揺らぎ付き）、終了で DOM から除去。同時表示は上限 120 件で古いものから間引く。
- ヘッダ: LIVE バッジ・コメント表示 ON/OFF・全画面化。下部に表示名 + コメント投稿欄（`comment:create`、参加者画面と同一契約。closed 部屋では無効化）。

### 9.2b 発表者画面（`present.html` + `present.js`）

- URL `/:slug/present/:roomId?key=<presenterKey>`（key はクエリから自動入力・手入力も可）。
- 「画面共有を開始」→ サイト設定から画質プリセットを再取得（`loadSiteSettings(true)`）→ `getDisplayMedia`（video のみ・プリセットの fps 指定）→ `stream:start` 成功でキャプチャループ開始。
- キャプチャループ: プリセットの fps 間隔で video → canvas（プリセットの最大幅へ縮小）→ `toDataURL('image/jpeg', プリセットの品質)`。直前フレームと同一文字列なら送信を間引き、無変化でも 5 秒ごとに 1 枚は送る（キーフレーム）。ステータス行に適用中のプリセット・解像度・フレームサイズを表示。
- プレビュー上に視聴者と同じ流れるコメントを重畳（`comment:new` → danmaku）。
- 終了処理: 停止ボタン／ブラウザの「共有を停止」（track `ended`）→ `stream:stop`。`stream:taken-over` 受信・再接続失敗時はローカルのキャプチャを停止して通知表示。Socket 再接続時は共有が生きていれば `stream:start` を再送して配信を継続する。
- 制約: `getDisplayMedia` はセキュアコンテキスト必須（localhost 以外は HTTPS 必須）。

### 9.2c 会場コントロール画面（`control.html` + `control.js`）

- URL `/:slug/control?key=<controlKey>`（key はクエリから自動入力・手入力も可）。オフライン会場のオペレーター向け。
- `event:join` で現在のステージ状態を取得し、公開 API の部屋一覧（`live` フラグ付き）をテーブル表示。「この演目を表示」で `stage:set`、「待機画面に戻す」で `stage:set { roomId: null }`。
- `stage:update` を受けて表示中マーカーを更新（複数のコントロール端末・管理操作との併用を想定）。誤ったキーでの切替は `FORBIDDEN` となりキー入力へ戻す。
- ステージ URL（`/stage/display`・`/stage/live`）のコピー導線を画面内に持つ（会場・配信先への事前配布用）。

### 9.3 管理画面（`admin.html` + `admin.js`）

- 固定 URL `/admin`。パスコード入力 → `POST /api/admin/login` 成功でパスコードを sessionStorage 保持、以降ヘッダ付与。401 時はログイン画面へ戻す。
- サイト設定カード: ページ名称・投稿者向け注意事項・**ライブ配信の画質**（プリセット select、全部屋共通・次回の配信開始から適用）を `PUT /api/admin/settings` で保存。
- イベント管理: 作成フォーム（大会名）、一覧（大会名・部屋数・参加者URL `/:slug/`・改名・削除・「管理する」）。作成で slug 発行。
- イベント詳細ヘッダ: 参加者 URL に加え、会場コントロール URL（`/:slug/control?key=<controlKey>`・秘匿）とステージ URL（`/:slug/stage/display`・`/:slug/stage/live`）のコピー導線。
- イベント選択後の配下管理（同一画面下部に展開）:
  - 部屋管理: 作成フォーム、一覧（題名・状態・コメント数・各行の入室 URL `/:slug/room/:roomId`／モニター URL `/:slug/display/:roomId`／ライブ視聴 URL `/:slug/live/:roomId`／発表者 URL `/:slug/present/:roomId?key=<presenterKey>`（秘匿・発表者本人のみに共有）のコピー・題名編集・受付終了/再開・削除）。
  - モデレーション: 部屋を選んでコメント一覧（hidden 含む）を表示し、非表示／削除を実行。
  - NG ワード（当該イベントのみ）: 一覧・追加・削除。
- ヘッダにテーマ切替を配置。

## 10. ルーティング設計（HTTP）

| パス | 返すもの |
| --- | --- |
| `/` | `/admin` へ 302 リダイレクト |
| `/admin` | `public/admin.html`（主催者・固定） |
| `/:slug` | `public/index.html`（参加者・部屋一覧。JS が slug を読む） |
| `/:slug/room/:roomId` | `public/index.html`（参加者・直接入室） |
| `/:slug/display/:roomId` | `public/display.html`（モニター） |
| `/:slug/live/:roomId` | `public/live.html`（ライブ視聴） |
| `/:slug/present/:roomId` | `public/present.html`（発表者。配信キーはクエリ `?key=`） |
| `/:slug/stage/display` | `public/display.html`（ステージ・モニター。演目切替に追従） |
| `/:slug/stage/live` | `public/live.html`（ステージ・ライブ視聴。演目切替に追従） |
| `/:slug/control` | `public/control.html`（会場コントロール。キーはクエリ `?key=`） |
| `/api/...` | REST（7 章） |
| `/socket.io/...` | Socket.IO |
| 静的 | `public/`（css/js）。`express.static(..., { index: false })` で `/` の自動 index 配信を抑止し上記リダイレクトを優先 |

- ルート評価順: `/api/admin` → `/api` → `express.static` → `/` → `/admin` → `/:slug/stage/display` → `/:slug/stage/live` → `/:slug/control` → `/:slug/display/:roomId` → `/:slug/live/:roomId` → `/:slug/present/:roomId` → `/:slug/room/:roomId` → `/:slug`。slug は 12 文字ランダムのため `admin` 等の固定パスと衝突しない。

## 11. スタイリング設計

- 共通トークン（CSS 変数）: 配色・余白・角丸・フォントサイズ段階を `:root` に定義。
- 参加者: モバイルファースト。チャットバブル、自分の投稿は右寄せ・強調色。下部固定の入力バー。
- モニター: 高コントラスト・大フォント。下端に最新が来る縦積み。
- 管理: 情報密度優先のテーブル/フォーム。
- すべてのユーザー入力は `textContent` で挿入し HTML 化しない。

### 11.3 テーマ（ダーク／ライト）

- 全画面共通。`html[data-theme="dark"|"light"]` で CSS 変数を切替。既定 `dark`。
- ライトは `:root[data-theme="light"]` で配色トークンのみ上書き（構造 CSS は共通）。
- 状態は Cookie `ltcs_theme` に保存し、参加者・モニター・管理で共有・永続。
- `common.js` の `applyTheme()/toggleTheme()/makeThemeToggle()` を各画面が利用。参加者・管理はヘッダにトグルボタン、モニターは表示調整パネルの「テーマ」から切替。

## 12. 設定（環境変数 / `.env.example`）

| 変数 | 既定 | 説明 |
| --- | --- | --- |
| `PORT` | 3000 | 待受ポート |
| `ADMIN_PASSCODE` | （必須） | 管理パスコード |
| `DB_PATH` | `./data/lt_comment.db` | SQLite ファイルパス |
| `NG_WORD_MODE` | `mask` | NG ワード方針（mask/block） |
| `HISTORY_LIMIT` | 200 | 履歴初期ロード件数 |
| `RATE_PER_SEC` | 1 | author あたり投稿レート |
| `RATE_BURST` | 5 | バースト許容 |
| `STREAM_MAX_FRAME_CHARS` | 6000000 | 配信フレーム（data URL）の文字数上限（最高画質プリセット対応） |
| `STREAM_MIN_FRAME_INTERVAL_MS` | 150 | フレーム受理の最小間隔（サーバー側スロットル） |

## 13. 実装上の推奨事項

- DB 書き込みは better-sqlite3 の同期 prepared statement を使い、トランザクションで一貫性を担保。
- Socket ハンドラの検証は service 層に集約し、http と共有する。
- フロントは `common.js` に識別子・API・Socket 接続を集約し、各画面 JS から再利用。
- 時刻はサーバー epoch ms を正とし、表示はクライアントでローカル整形。

## 14. 受け入れ条件（詳細設計レベル）

- 5 章 DDL で要件のデータ要件（requirements 9 章）を表現できる。
- 7・8 章の API/イベントで AC-01〜AC-07 のフローが実現できる。
- 6 章で本人性（自コメント保護）と管理認可が実装可能な粒度で定義されている。
- 9 章で 3 画面の挙動（自動スクロール含む）が実装可能な粒度で定義されている。

## 15. 未決事項

- 本人性トークンは要件どおり Cookie 保存（6.1）。秘密値を JS から扱う必要があるため非 HttpOnly。会場 LAN 想定では許容だが、公開ネットワークで運用する場合は HTTPS 必須・トークン窃取リスクを要再評価。
- Socket 不通時の REST フォールバックは未対応。
- リアクション種別は `type` 列で多種対応可能だが、初期 UI は `like` 1 種。
- レート制限の具体値（RATE_PER_SEC/BURST 初期値）の妥当性は当日規模で要調整。
- オンライン人数表示の要否（requirements 13 と連動）。
