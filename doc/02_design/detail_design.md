# LT Comment Scroll 詳細設計書

> **v2 との関係**: この文書は v1（タグ `v1-final`）の記録として残します。v2 では [README.md](../v2/README.md)（v2 の仕様書群（DB は 05、API と Socket は 06、画面は 09））に置き換わりました。仕様書群の入口は [doc/v2/](../v2/README.md)。

- owner:
- author:
- status: draft
- updated: 2026-11-27
- related:
  - ../00_project/project_policy.md
  - ../01_requirements/requirements.md
  - ./basic_design.md
  - ./presenter_lcd_spec.md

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
├── assets/
│   └── fonts/                   # 発表者モニターの画面に使うフォント（Source Han Sans JP Bold・OFL）8.10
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
│   │   ├── rateLimiter.js       # 投稿レート制限
│   │   └── presenterLcd.js      # 発表者モニター: 映す内容の決定・描画プロセスの起動と見張り 8.10
│   ├── lcd/                     # 発表者モニターの描画プロセス（本体が fork する別プロセス）8.10
│   │   ├── worker.js            # 時刻の刻み・合成・IoT サーバへの送信・失敗時の待ち
│   │   ├── render.js            # 画面の合成（@napi-rs/canvas）
│   │   ├── iot.js               # IoT サーバ（画面の受け口）への要求
│   │   └── webpInfo.js          # WebP の大きさの読み取り（伸長前の検査）
│   ├── http/
│   │   ├── publicRoutes.js      # イベント情報/部屋一覧/履歴 GET（slug スコープ）
│   │   └── adminRoutes.js       # 管理(パスコード認可) イベント/部屋CRUD/モデレーション/NG
│   └── realtime/
│       ├── socket.js            # join/postComment/edit/delete/react ハンドラ
│       ├── stream.js            # ライブ配信（画面共有フレーム中継）ハンドラ
│       ├── stage.js             # ステージ（演目のリアルタイム切替）ハンドラ
│       ├── reflow.js            # コメントの再表示（リアクション契機の間引き・モデレーター操作）8.8
│       └── projection.js        # 投影状態（固定表示/一覧）の永続・配信 8.9
│       （このほか liveState.js＝配信中の判定、overlay.js＝外部 PIP の操作。発表者モニターはこれらの変化を受ける）
└── public/
    ├── index.html               # 参加者: 表示名 + 部屋一覧 + チャット (SPA的に切替)
    ├── display.html             # モニター表示
    ├── live.html                # ライブ視聴（画面共有 + 流れるコメント）※ステージモード兼用
    ├── present.html             # 発表者（画面共有の配信元）
    ├── control.html             # 会場コントロール（ステージ演目切替）
    ├── admin.html               # 管理画面（イベント作成 + 配下管理）
    ├── moderation.html          # モデレーター画面（別ウィンドウ。モデレーション/NG/投影）9.3a
    ├── css/
    │   └── style.css
    ├── qr/                      # 参加用 QR コード画像 <slug>.svg（大会ごとの運用データ。Git 管理外）9.2
    └── js/
        ├── common.js            # 識別子/Cookie/テーマ/API/Socket 接続の共通
        ├── admin-auth.js        # 管理パスコードの保持と管理 API 呼び出し（管理/モデレーター画面共用）
        ├── danmaku.js           # ニコニコ風の流れるコメント描画（重なり回避なし）
        ├── projection.js        # 投影（固定表示/一覧）の描画（会場モニター/モニター表示共用）
        ├── participant.js       # 参加者画面ロジック
        ├── display.js           # モニター表示ロジック（部屋固定/ステージ両モード）
        ├── live.js              # ライブ視聴ロジック（部屋固定/ステージ両モード）
        ├── present.js           # 発表者（キャプチャ・フレーム送出）ロジック
        ├── control.js           # 会場コントロール（演目切替）ロジック
        ├── moderation.js        # モデレーター画面ロジック
        └── admin.js             # 管理画面ロジック
```

### 4.1 役割分担

- repositories: SQL に閉じた CRUD。ビジネス判断を持たない。
- services: NG ワード適用・本人性検証・レート制限などの判断ロジック。
- http: REST エンドポイント。リクエスト検証 → service/repo → レスポンス。
- realtime: Socket イベント受信 → 検証 → 永続化 → 当該部屋へブロードキャスト。
- lcd: 発表者モニターの描画プロセス。本体（services/presenterLcd.js）から「映す内容」を受け取り、合成と送信だけを行う。DB には触れない。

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
  projection    TEXT,                       -- 投影状態(JSON)。NULL=なし。8.9 参照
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

追加マイグレーション: `presenter_key`（rooms）・`control_key` / `active_room_id`（events）列を持たない既存 DB には、起動時に `ALTER TABLE ADD COLUMN` で列を追加し、既存行へキーを採番する（`db.js`・冪等）。`rooms.projection`（投影状態）も同じ方式で追加する（既定 NULL=投影なし）。`devices.iot_device`（発表者モニターの IoT のデバイス番号。INTEGER・既定 NULL）も同じ方式で追加する。デバイス台帳の種別（`devices.kind`）は `nanokvm` / `raspi` / `overlay` / `lcd`（発表者モニター）。`lcd` は接続キーを持たない（`key_hash` は空）。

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
| GET | `/api/admin/events/:slug/rooms/:roomId/comments` | モデレーション用（hidden 含む直近 2000 件・昇順・reactions 集計込み）。応答 `{ comments, projection }`（projection は 8.9 の公開表現） |
| POST | `/api/admin/comments/:commentId/hide` | コメント非表示化（commentId はグローバル一意）。投影中なら投影から外す |
| POST | `/api/admin/comments/:commentId/delete` | コメント削除。投影中なら投影から外す |
| POST | `/api/admin/comments/:commentId/flow` | コメントをもう一度流す（`comment:reflow` cause=`moderator` を部屋へ配信）。非表示は `409 COMMENT_HIDDEN` |
| PUT | `/api/admin/events/:slug/rooms/:roomId/projection` | 投影状態の設定。body `{ kind:'pin', commentId }` / `{ kind:'list', title, commentIds }` / `{ kind:'none' }`。応答 `{ projection }`（8.9） |
| GET | `/api/admin/devices` | デバイス台帳の一覧。各デバイスに `iotDevice`（発表者モニター以外は null）。発表者モニター（`kind:'lcd'`）には `lcdStatus`（8.10）を付ける |
| POST | `/api/admin/devices` | デバイス登録（`deviceId`・`kind`・`label`）。応答 `{ device, key }`（接続キーの平文はこの応答だけ）。`kind:'lcd'` は `iotDevice`（1〜2147483647 の整数）が必須（`400 INVALID_IOT_DEVICE`）、ほかの発表者モニターと同じ番号は `409 IOT_DEVICE_IN_USE`、`key` は `null` |
| PATCH | `/api/admin/devices/:id` | 表示名・種別の変更。発表者モニターは `iotDevice` も変更できる。種別を `lcd` へ／`lcd` から変えるのは `400 INVALID_DEVICE_KIND` |
| POST | `/api/admin/devices/:id/regenerate-key` | 接続キーの再発行。発表者モニターは `400 INVALID_DEVICE_KIND` |
| DELETE | `/api/admin/devices/:id` | デバイス削除（括り付けも解除） |
| GET / POST | `/api/admin/events/:slug/devices` | 大会への括り付けの一覧／追加（body `{ id }`）。出力専用（`raspi`）と発表者モニター（`lcd`）は 1 大会のみ（`409 RASPI_ALREADY_ASSOCIATED` / `409 LCD_ALREADY_ASSOCIATED`） |
| DELETE | `/api/admin/events/:slug/devices/:id` | 括り付けの解除 |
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
| `room:join` | `{ roomId }` | 当該 Socket を `room:<roomId>` に join。ack で `{ ok, room, projection }`（projection は現在の投影状態の公開表現・8.9。投影画面の途中接続/再接続/演目切替の同期用）。 |
| `room:leave` | `{ roomId }` | leave。 |
| `comment:create` | `{ roomId, authorId, authorSecret, displayName, body }` | 検証→NG適用→保存→`comment:new` を部屋へ broadcast。ack で `{ ok, comment }` か `{ error }`。 |
| `comment:edit` | `{ commentId, authorSecret, body }` | 本人性検証→NG適用→更新(edited=1)→`comment:update` を部屋へ broadcast。 |
| `comment:delete` | `{ commentId, authorSecret }` | 本人性検証→削除→`comment:remove` を部屋へ broadcast。 |
| `reaction:toggle` | `{ commentId, authorId, type }` | トグル→集計→`comment:reactions` を部屋へ broadcast。**付与**のときは再表示判定（8.8）を通し、通れば `comment:reflow` も broadcast。 |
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
| `comment:reflow` | `{ roomId, cause, types, comment }` | 会場モニター・発表者プレビューが当該コメントを強調表示でもう一度流す。`cause`=`reaction`（リアクション付与）/`moderator`（モデレーター操作）。`types`=今回付いたリアクション種別の配列（moderator では空）。`comment`=コメント公開表現（5.2）。流れるコメントを持たない画面は無視する。 |
| `projection:update` | `{ roomId, projection }` | 投影画面が固定表示/一覧を差し替える。`projection`=`{ kind:'none' }` / `{ kind:'pin', comment }` / `{ kind:'list', title, items:[comment…] }`（8.9）。モデレーター画面は投影中表示を更新。 |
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

### 8.8 コメントの再表示（reflow.js / FR-15・FR-17「もう一度流す」）

会場モニターの流れるコメント向けに `comment:reflow` を `room:<roomId>` へ配信する。契機は 2 つ。

- `reaction`: `reaction:toggle` が**付与**（`reactionRepo.toggle` の戻り値 true）で、対象コメントが `visible` のとき。取消では配信しない。
- `moderator`: 管理 API `POST /api/admin/comments/:commentId/flow`（管理パスコード認可）。間引きは掛けない。

リアクション契機は、認証のない参加者の操作で会場の画面を動かす経路になるため、次の順で間引く。**いずれもリアクション自体（件数の記録・`comment:reactions` の配信・ack）は止めず、再表示だけを間引く。**

| # | 単位 | 規則 | 既定値 |
| --- | --- | --- | --- |
| 1 | 同一（コメント × authorId × 種別） | 一度再表示の契機になったら一定時間は再び契機にしない（取消→再付与の連打対策） | 10 分（`repeatTtlMs`） |
| 2 | 接続（Socket） | トークンバケット。使い切ると当該接続からの契機を無視 | バースト 5・回復 0.5 回/秒 |
| 3 | 同一コメント | 集約。1 件目は即時に配信し、以後 `windowMs` の間に付いた分は種別をまとめて窓の終わりに 1 回配信（窓内に追加が続く限り窓ごとに 1 回） | 5 秒（`REFLOW_WINDOW_MS`） |
| 4 | 部屋 | トークンバケット。使い切った分は破棄せず 3 の保留に回し、次の窓で再試行する | バースト 8・回復 2 回/秒 |

- 窓の終わりに配信する時点でコメントが削除・非表示になっていれば配信しない。窓の間に付けて取り消された種別（配信時点で件数 0）は `types` から除き、残りが無ければ配信しない。
- ペイロードの `types` は今回の配信に含めるリアクション種別（`config.reactionTypes` の部分集合）、`comment.reactions` は配信時点の全種別の件数。
- 状態（契機の記録・集約中のコメント・バケット）はメモリのみ。再起動で失われても支障はない（次のリアクションから通常どおり動作）。
- `REACTION_REFLOW=off` でリアクション契機の再表示を無効化できる（モデレーター操作の「もう一度流す」は影響を受けない）。

### 8.9 投影状態（projection.js / FR-17 固定表示・一覧）

- 演目（部屋）ごとに投影状態を 1 つ持ち、`rooms.projection` に JSON で永続する（NULL=なし）。
  - 固定表示: `{"kind":"pin","id":"<commentId>"}`
  - 一覧: `{"kind":"list","title":"<見出し>","ids":["<commentId>", …]}`（順序=表示順）
- 設定は管理 API `PUT /api/admin/events/:slug/rooms/:roomId/projection`（管理パスコード認可）。
  - `kind:'pin'`: `commentId` が当該部屋の `visible` コメントであること。存在しない/他部屋は `404 NOT_FOUND`、非表示は `409 COMMENT_HIDDEN`。
  - `kind:'list'`: `commentIds`（配列）から、当該部屋の `visible` コメントだけを順序を保って重複排除し、先頭から最大 10 件（`config.projection.maxItems`）を採用する。1 件も残らなければ `400 EMPTY_LIST`。`title` は制御文字を除去し 40 文字（`maxTitleLen`）に切り詰める（空可）。
  - `kind:'none'`: 解除。それ以外の `kind` は `400 INVALID_KIND`。
  - 固定表示と一覧は排他（後から設定した方で上書き）。
- 公開表現（`projection.publicState(room)`）はコメント本体を解決して返す。その時点で非表示・削除済みのコメントは除外し、結果が空なら `kind:'none'` とする。
  - `{ kind:'none' }` / `{ kind:'pin', comment }` / `{ kind:'list', title, items:[comment…] }`（comment は 5.2 の公開表現）
- 配信: 状態が変わるたびに `projection:update { roomId, projection }` を `room:<roomId>` へ broadcast。`room:join` の ack と、管理 API のコメント一覧応答にも現在値を含める。
- コメントの非表示・削除（管理 API・本人による `comment:delete`）時は `projection.onCommentGone` が投影状態から当該コメントを取り除き、変化があれば `projection:update` を配信する（一覧が空になれば解除）。部屋の削除時は行ごと消える。
- リアクション件数・本文編集の反映は、投影画面側が既存の `comment:reactions` / `comment:update` を受けて表示中の項目をその場で更新する（サーバーは再配信しない）。一覧の順序は投影時点のまま固定。

### 8.10 発表者モニター（presenterLcd.js / lcd/ / FR-18）

全体と画面の配置・更新の決まり・IoT サーバとのやりとりは `presenter_lcd_spec.md` を正とする。ここでは実装の割り振りを定める。

- **有効条件**: `IOT_SCREEN_TOKEN`（32 文字以上・空白なし）が設定されていること。未設定なら `presenterLcd.init()` は何もせず、タイマーも子プロセスも持たない。
- **対象**: 種別 `lcd` のデバイスで、IoT のデバイス番号があり、大会に括り付いているもの（括り付けは 1 大会）。同じ番号が重なった場合は先の 1 台だけを対象にする。
- **映す内容（本体が作る）**: 液晶ごとに次を作る（`presenterLcd.computeTargets()`）。
  - `state`: `live`（ステージに演目があり `liveState.statusPayload(sourceResolve.effectiveKey(room)).live`）/ `stop`（演目あり・配信なし）/ `wait`（`events.active_room_id` が無い）
  - `title`（演目の題名。待機中は大会名）、`overlayVisible`（演目あり かつ `rooms.overlay_visible`）、`overlay`（`{ eventId }` または null。画像そのものは別に渡す）
  - 液晶での文言は `live`＝「投影中」、`stop`＝「投影停止」、`wait`＝「待機中」（描画プロセスの `lcd/render.js` が持つ）
- **作り直すきっかけ**: `presenterLcd.touch()`（次の箇所から呼ぶ。数十ミリ秒まとめてから作り直す）と、1 秒ごとの定期実行（取りこぼしの備え）。前回と同じなら描画プロセスへは送らない。
  - `liveState` の配信中の変化（`liveState.onChange`）、`stage.setActiveRoom`、`overlay:set-visible`、`overlay:clear`、`source:set`、管理 API の大会・部屋・デバイス・括り付けの変更
  - オーバーレイ画像の push は呼ばない（定期実行で拾う）。画像を描画プロセスへ渡すのは、大会ごとに最短 `LCD_IMAGE_INTERVAL_MS` に 1 回。クリアはすぐ渡す。
- **描画プロセス**: `child_process.fork('src/lcd/worker.js', { serialization: 'advanced', execArgv: [], env: { PATH, TZ, NODE_ENV } })`。
  - 本体 → 描画: `{ t:'init', cfg }`（宛先・トークン・フォント・時間の設定）、`{ t:'targets', list:[{ id, iot, model }] }`（全量の入れ替え）、`{ t:'image', eventId, version, buf }`（buf=null で破棄）
  - 描画 → 本体: `{ t:'ready' }`、`{ t:'status', id, iot, s }`（管理画面用の状態）、`{ t:'fatal', reason }`（ライブラリ・フォントを読み込めない。直後に終了コード 78 で終わる）
  - 描画プロセスは 1 秒ごと（秒の変わり目）に、液晶ごとに「映る内容の鍵」（状態・時計の文字列・題名・画像の版・PIP 表示の可否・画面の大きさ）を作り（時計の文字列は、`live`・`stop` では秒まで、`wait` では「時:分」）、前回送った鍵と違うとき、または同じ鍵のまま 60 秒たったときに、合成して送る。送信は液晶ごとに同時に 1 つで、待っている画面は最新の 1 枚だけ。送るものが無い間は、10 秒ごとに状態（`GET …/status`）だけを取り直す。失敗の後は、直ったときに同じ内容でも送り直す。
  - 一覧から消えた液晶（括り付けの解除・削除・番号の変更）には「未割り当て」を 1 回送る。親との通信路が切れたとき（本体の終了・異常終了）と SIGTERM / SIGINT を受けたときは、「LT 停止中」を 1 回送って（最長 1.5 秒）終わる。
  - WebP は、伸長する前にヘッダーから大きさを読み、縦×横が 400 万画素を超えるものは伸長しない。
- **見張り**: 描画プロセスが終了コード 78 以外で終わったら起動し直す（1・2・5・10・30 秒。60 秒動き続けたら 1 秒に戻す）。起動し直したら init・画像・targets を渡し直す。`ready` を返す前に終わるのが 5 回続いたら、起動し直すのをやめる（`lcdStatus` は `error` / `renderer`）。
- **管理画面用の状態（`lcdStatus`）**: `{ state, code?, httpStatus?, online?, width?, height? }`。`state` は `disabled`（トークン未設定）/ `unbound`（括り付けなし）/ `pending`（結果待ち）/ `ok` / `error`。`code` は IoT サーバの `error`（`unauthorized`・`disabled`・`not_found`・`no_screen` など）、`network`（接続不可・時間切れ）、`renderer`（描画プロセスを起動できない）、`no_number`（番号が未設定）。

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
- リアクション時の再表示（`comment:reflow`）は**行わない**（件数バッジの更新のみ。FR-15）。
- 投影（8.9）: フィード領域（`#d-stage`）に `projection.js` を載せる。固定表示はフィードの上にドック表示（フィードを覆わない）、一覧はフィード全面に重ねる。`room:join` の ack と `projection:update` で同期し、演目切替・待機・部屋削除で消す。固定表示の出入りでフィードの高さが変わるため、反映後にフィードを最下部へ寄せ直す。文字サイズ（`--d-font`）・行間（`--d-gap`）は投影カードにも継承させるため `#d-stage` に設定する。
- 参加用 QR コード（FR-07。2026-11-27 追加）: 大会ごとの画像 `public/qr/<slug>.svg` が置かれている大会だけ、フィード領域（`#d-stage`）の右上に常時表示する（部屋固定・ステージの両モード、待機中も表示）。
  - 仕組み: `display.js` の `mountEventQr()` が起動時に `<img class="display-qr" src="/qr/<slug>.svg">` を `#d-stage` へ追加する。読み込めたら表示して `#d-stage` に `has-qr` を付け、読み込めなければ（画像が無い大会）要素を取り除く。サーバ側の処理・設定・DB は使わない（静的ファイルの配置だけで有効／無効が切り替わり、サーバの再起動は要らない。開いている画面には再読み込みで反映される）。
  - 配置: `position: absolute` でヘッダの下・画面右端に置く。大きさは `.display-stage` の `--qr-size`（既定 `min(40vh, 32vw)`＝画面の高さの約 40%。白い枠を含む 1 辺）、端からの距離は `--qr-gap`。白地はテーマによらず固定。
  - 重なり: 流れるコメントは QR を避けない（上へ流れた古いコメントの右端に重なる。投影と同じ方針）。固定表示・一覧（投影）は `has-qr` のとき右側を空け、QR と重ならない幅にする。表示調整パネル（⚙）は QR より前面。
  - 画像: QR は誤り訂正レベル M・周囲 4 モジュールの余白込みの SVG。エンコードする URL は画像作成時に決める（参加者 URL `https://<公開ホスト>/<slug>/`）。画像は大会ごとの運用データなので Git では管理しない（`.gitignore` の `public/qr/`）。slug を知らなければ画像の URL は分からない（ディレクトリ一覧は配信しない）。

### 9.2a ライブ視聴画面（`live.html` + `live.js`）

- URL `/:slug/live/:roomId`（部屋固定モード）または `/:slug/stage/live`（ステージモード）。部屋情報取得 → Socket 接続 → `room:join` → `stream:state`（ack）で現在の配信状態・最新フレームを初期同期。
- ステージモード: `stage:update` で部屋を切替（弾幕クリア・フレームリセット → 新しい部屋の `room:join` + `stream:state`）。投稿欄は表示中の部屋へ投稿する。
- ステージ: `img`（`object-fit: contain`・黒背景）へ `stream:frame` の data URL をそのまま代入。非配信時は待機表示を重畳（直前フレームは消さない）。
- 流れるコメント: `comment:new` 受信ごとに `danmaku.js` の `push(body)`。縦位置は `Math.random()` による純粋ランダムで、**重なり回避（レーン管理・衝突判定・位置調整）は実装しない**（特許配慮の恒久方針。`danmaku.js` 冒頭コメントに明記）。横断は Web Animations API の linear アニメーション（約 7〜9 秒・揺らぎ付き）、終了で DOM から除去。同時表示は上限 120 件で古いものから間引く。
- ヘッダ: LIVE バッジ・コメント表示 ON/OFF・全画面化。下部に表示名 + コメント投稿欄（`comment:create`、参加者画面と同一契約。closed 部屋では無効化）。
- 再表示（8.8）: `comment:reflow` 受信で `danmaku.push(body, { className, badges, duration })`。強調は枠付きの帯（`.dm-reflow`）とし、本文の前にバッジを置く。`cause=reaction` は `types` の種別ごとに「絵文字 + 現在の件数」、`cause=moderator` は 📌 と件数 1 以上の全種別（`.dm-pick`）。縦位置は通常と同じ純粋ランダムで、横断時間だけ少し長くする（約 9〜11 秒）。
- 投影（8.9）: ステージ（`#l-stage`）に `projection.js` を載せる（z-index: 映像 0 < PIP 1 < 待機 2 < 流れるコメント 3 < 投影 4）。固定表示は画面下部のカード、一覧は中央のパネル。文字サイズはステージの高さ基準で算出する（4K・等倍表示でも比率が保たれる）。流れるコメントは投影の背面を通り、投影を避ける位置調整はしない。
- Socket ルームへの join は接続ごとに失われるため、再接続時（`connect`）は同じ部屋でも `room:join` をやり直す（部屋固定モードの初回接続を含む）。

### 9.2b 発表者画面（`present.html` + `present.js`）

- URL `/:slug/present/:roomId?key=<presenterKey>`（key はクエリから自動入力・手入力も可）。
- 「画面共有を開始」→ サイト設定から画質プリセットを再取得（`loadSiteSettings(true)`）→ `getDisplayMedia`（video のみ・プリセットの fps 指定）→ `stream:start` 成功でキャプチャループ開始。
- キャプチャループ: プリセットの fps 間隔で video → canvas（プリセットの最大幅へ縮小）→ `toDataURL('image/jpeg', プリセットの品質)`。直前フレームと同一文字列なら送信を間引き、無変化でも 5 秒ごとに 1 枚は送る（キーフレーム）。ステータス行に適用中のプリセット・解像度・フレームサイズを表示。
- プレビュー上に視聴者と同じ流れるコメントを重畳（`comment:new` → danmaku）。再表示（`comment:reflow`）も視聴者と同じ強調表示で流す。投影の固定表示・一覧はプレビューには出さない。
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
  - デバイスの括り付け: 台帳のデバイスを選んで括り付ける。出力専用（ラズパイ）は表示モードを選べる。発表者モニターは、括り付けた大会のステージに追従する（選ぶものは無い）。
  - モデレーション・NG ワード: 「モデレーション画面を開く」ボタンのみを置き、操作は別ウィンドウのモデレーター画面（9.3a）で行う。ボタンは `window.open('/admin/moderation?slug=<slug>', 'ltcs_mod_<slug>', …)` を **noopener なし**で開く（sessionStorage のパスコードを新ウィンドウへ引き継ぐため）。
- デバイス台帳（大会の選択とは独立）: 登録フォーム（デバイスID・種別・表示名。種別が「発表者モニター（IoT 液晶）」のときだけ **IoT のデバイス番号**の入力欄を出す）と一覧。
  - 一覧の「端末ごとの設定」列: ラズパイは流れるコメントの文字サイズ（−／＋）、発表者モニターは IoT のデバイス番号（「変更」で入力し直す）と状態（8.10 の `lcdStatus` を文言にして表示。発表者モニターが 1 台でもあれば 5 秒ごとに一覧を取り直し、状態の文言だけを書き換える。行の作り直しはしない）。
  - 発表者モニターは接続キーを持たないので、登録時にキーを表示せず、「キー再発行」のボタンも出さない。
- ヘッダにテーマ切替を配置。

### 9.3a モデレーター画面（`moderation.html` + `moderation.js`）

- URL `/admin/moderation?slug=<slug>`。管理画面から別ウィンドウで開く（直接開いてもよい）。
- 認可: sessionStorage（`ltcs.admin.pass`）のパスコードを `X-Admin-Passcode` に付けて管理 API を呼ぶ（`admin-auth.js`）。未保持・401 のときは画面内のパスコード入力へ切り替える。
- コメント欄:
  - 部屋 select（管理 API の部屋一覧。ステージ表示中の演目に「▶」を付け、初期選択にする）。選択すると Socket の `room:join` で当該部屋を購読し、**ack（購読の確立）を待ってから** `GET …/comments` を読む（逆順だと一覧の取得後〜購読開始前に投稿されたコメントを取りこぼすため。読み込み中に届いたイベントがあれば読み込み後にもう一度差分取得する）。
  - リアルタイム反映: `comment:new`（追加）/ `comment:update`（本文）/ `comment:reactions`（件数）は差分適用、`comment:remove` は非表示か削除か区別できないため一覧を再取得する。`projection:update` で投影中表示を更新。再接続時は再 join + 再取得。
  - 並べ替え: 新しい順（既定）/ 古い順 / リアクションが多い順。絞り込み: リアクション（すべて / 付いたもののみ / 種別指定）・状態（すべて / 表示中 / 非表示）・本文と表示名の部分一致。種別指定 + 「多い順」のときはその種別の件数で並べる。すべてクライアント側で行う。
  - 各行: 表示名・時刻・状態・編集済み・リアクション件数（種別ごと + 合計）・本文と、操作ボタン「投影（固定）／投影を解除」「流す」「非表示」「削除」。非表示のコメントは投影・流す不可。
  - 誤操作防止: 一覧上にポインタがある間は、行の追加・削除・並び替え（位置が動く変更）を保留して通知バーに件数を出し、ポインタが外れるかバーを押した時点で反映する。件数・本文・状態の更新は行の位置を変えずにその場で反映する（削除された行は、反映までその位置で操作不可の表示にする）。後から出入りする通知類（保留の通知バー・ステージ切替の案内・投影欄）は常に領域を確保し、完了/エラーのメッセージは画面下部に重ねて出す（出入りで一覧を動かさない）。並べ替え・絞り込みの変更は操作者自身の操作なので即時に反映する。
  - 状態を示す class に `hidden` は使わない（共通の `.hidden { display:none }` と衝突するため `off` を使う。11 章）。
- 投影欄: 現在の投影状態（なし / 固定表示中 / 一覧投影中）と「投影を解除」。一覧の投影は「見出し（空なら並び順・絞り込みから自動生成）」と件数（3 / 5 / 8 / 10、既定 5）を指定し、**いまの並び・絞り込みの上位 N 件（表示中のコメントのみ）**を `PUT …/projection { kind:'list' }` で送る。
- ステージの演目が切り替わっても対象の部屋は自動では切り替えず、通知（「この演目へ移動」）のみ出す（操作中の一覧が入れ替わる事故を避ける）。
- NG ワード欄: 一覧・追加・削除（従来の管理画面と同じ API）。
- ヘッダにテーマ切替を配置。

## 10. ルーティング設計（HTTP）

| パス | 返すもの |
| --- | --- |
| `/` | `/admin` へ 302 リダイレクト |
| `/admin` | `public/admin.html`（主催者・固定） |
| `/admin/moderation` | `public/moderation.html`（モデレーター画面。大会はクエリ `?slug=`） |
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

- ルート評価順: `/api/admin` → `/api` → `express.static` → `/` → `/admin` → `/admin/moderation` → `/:slug/stage/display` → `/:slug/stage/live` → `/:slug/control` → `/:slug/display/:roomId` → `/:slug/live/:roomId` → `/:slug/present/:roomId` → `/:slug/room/:roomId` → `/:slug`。slug は 12 文字ランダムのため `admin` 等の固定パスと衝突しない。

## 11. スタイリング設計

- 共通トークン（CSS 変数）: 配色・余白・角丸・フォントサイズ段階を `:root` に定義。
- 参加者: モバイルファースト。チャットバブル、自分の投稿は右寄せ・強調色。下部固定の入力バー。
- モニター: 高コントラスト・大フォント。下端に最新が来る縦積み。
- 管理: 情報密度優先のテーブル/フォーム。
- すべてのユーザー入力は `textContent` で挿入し HTML 化しない。
- 状態ラベル（`.pill`）: 肯定側は `visible`（受付中・表示中・接続中）、否定側は `off`（終了・オフライン・非表示・切断）。**状態を表す class 名に `hidden` を使わない**。`hidden` は要素を消す共通ユーティリティ（`.hidden { display:none !important }`）で、状態 class として付けるとラベルごと表示されなくなる（管理画面の「終了」、コントロール画面の「終了」「○ オフライン」が表示されていなかった不具合の原因。2026-11-15 に `off` へ統一して修正）。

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
| `REACTION_REFLOW` | `on` | `off` でリアクション契機のコメント再表示を無効化（8.8） |
| `REFLOW_WINDOW_MS` | 5000 | 同一コメントの再表示をまとめる間隔（8.8 の規則 3） |
| `OVERLAY_CORS_ORIGINS` | `*` | 外部 PIP オーバーレイの送出（`/api/overlay/push`）と確認用の取得を、別オリジンのブラウザから呼べるオリジン。`*`＝どこからでも / カンマ区切りの一覧 / `off`＝許可しない（`overlay_push_spec.md` 3.4） |
| `LIVEKIT_SYNC_INTERVAL_MS` | 60000 | 配信中の把握し直し: 起動時と、この間隔で LiveKit の RoomService に公開中の映像トラックを問い合わせ、配信中の把握を補正する（読み取りのみ）。0 で無効（`live_sync_spec.md`） |
| `PREVIEW_SERVICE_KEY` | （なし） | 一括プレビュー: VM1 のプレビュー変換プログラムが LT に仕事を聞くためのサービスキー（32 文字以上）。未設定なら機能ごと無効（`multiview_spec.md`）。変換後の映像は `PREVIEW_WIDTH`(480) / `PREVIEW_HEIGHT`(270) / `PREVIEW_FPS`(10) / `PREVIEW_BITRATE`(200000) で変えられる |
| `IOT_SCREEN_TOKEN` | （なし） | 発表者モニター: IoT サーバの画面の受け口のトークン（32 文字以上）。未設定なら機能ごと無効（8.10） |
| `IOT_SCREEN_URL` | （既定なし。例 `https://iot.example.com`） | 発表者モニター: IoT サーバの入口。未設定なら発表者モニターは無効 |
| `LCD_IMAGE_INTERVAL_MS` | 1000 | 発表者モニター: オーバーレイ画像の差し替えを反映する最短の間隔（下限 200） |
| `LCD_HTTP_TIMEOUT_MS` | 5000 | 発表者モニター: IoT サーバの応答を待つ時間 |
| `LCD_FONT_PATH` | `assets/fonts/SourceHanSansJP-Bold.otf` | 発表者モニター: 画面に使うフォント |
| `LCD_BACKOFF_SCALE` | 1 | 発表者モニター: 失敗後に待つ時間の倍率（検証用） |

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
- ~~リアクション種別は `type` 列で多種対応可能だが、初期 UI は `like` 1 種。~~ → 5 種（`like` / `smile` / `cry` / `surprise` / `praise`。`config.reactionTypes` とクライアント `REACTIONS` を一致させる）を実装済み。
- 再表示の間引き値（8.8）は当日規模で要調整。`reaction:toggle` 自体にはレート制限が無い（件数の整合はトグルで保たれるが、過剰な呼び出しの抑止は未対応）。
- 投影の一覧は投影時点の順序で固定（8.9）。順位の自動更新が必要になったら、サーバー側で並び順の条件を持つ方式へ拡張する。
- レート制限の具体値（RATE_PER_SEC/BURST 初期値）の妥当性は当日規模で要調整。
- オンライン人数表示の要否（requirements 13 と連動）。
