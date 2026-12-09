# v2 DB 設計（PostgreSQL）

- status: approved
- updated: 2026-12-06（演者映像（演者 PIP・カメラ割込み）の列とトリガを足した（§4.8・§7。移行 0007。版は 7 になる。[14](14_presenter_camera.md)）。2026-12-04: ゲスト参加リンクの入口の組み合わせの列を足した（§4.7・§7。移行 0006。版は 6 になる）。`settings` に `commentAuthorId`（§4.3）。2026-12-01: セキュリティの点検（[../03_security/security_audit.md](../03_security/security_audit.md) §13.1.4）で直したことを反映: ltcs_system のプールを 2 つに分けた・空きを待つ上限（§5.1・§8）、Webhook の入室の確かめでの `devices` の読み取り（§5.1）。DDL・マイグレーションは変えていない（版は 5 のまま）。同日: 点検の結果に合わせて、前の節の古い記述を今の実装と後の決定にそろえた。`0002_step2.sql` は第 1 段階で適用済み（§2・§3・§4.2・§7）、`settings` の中身（§4.3）、ltcs_system を使ってよい場所（§5.1）、バックアップの回の決め方（§9.2）。DDL は変えていない。2026-11-30: W11 のバックアップ・掃除のタイマーの実装（§12）を反映）
- related: [README.md](README.md) D-01・D-02・D-18、[04_roles_permissions.md](04_roles_permissions.md)、[10_migration_cutover.md](10_migration_cutover.md)

## 1. 選定と「強化」の中身

PostgreSQL を lt に同居させる（D-01・D-02）。lt には Arch Linux の公式パッケージの **PostgreSQL 18.6** を導入済み（設計は 16 以上で動くようにする）。v1（SQLite・起動時の追記型マイグレーション）から、次の点を強化する。

| 強化点 | v1 | v2 |
|---|---|---|
| テナント分離 | （テナント無し） | アプリの判定に加え、**行単位セキュリティ（RLS）**で DB が他テナントの行を返さない・書かせない |
| 親子の整合 | 外部キーのみ | **複合外部キー**で「子のテナント＝親のテナント」「演目の大会＝トラックの大会」などを DB が保証 |
| 業務ルール | アプリのみ | CHECK・部分一意索引・トリガで、出力デバイスの割当は 1 つ・ロールは有効なメンバーだけ等を DB が保証 |
| 型 | TEXT・INTEGER（時刻はミリ秒） | `uuid`・`timestamptz`・`jsonb`・`inet`・`bytea` |
| マイグレーション | 起動時に列の有無を見て追加 | **版付きの SQL ファイル**＋チェックサム。起動時は版の一致だけ確かめる |
| 権限 | 1 つの接続 | DB のロールを分ける（アプリ用は RLS の対象・認証系の表に触れない） |
| バックアップ | ファイルのコピー | 検証してから置き換える `pg_dump`（当面は最新の 1 世代）、鍵の別保管、復元の確認。世代・別の場所は設定で足せる（§9） |
| 監査 | なし | 追記だけの監査ログ（アプリからは書き換え・削除できない） |

## 2. 規約

- 主キーは `uuid`（`gen_random_uuid()`）。v1 の ID（UUID）は移行で**そのまま引き継ぐ**（LiveKit の部屋名 `lt-<演目ID>` が変わらない）。監査ログ・通知だけ連番。
- 時刻は `timestamptz`（UTC で保存し、表示は大会のタイムゾーン）。
- 列挙は `text` ＋ CHECK（値の追加がマイグレーション 1 行で済む）。
- テナント配下の表はすべて `tenant_id` を持ち、親への外部キーを `(親ID, tenant_id)` の複合にする（子だけ別テナントになることが構造上ありえない）。
- 文字数の上限は CHECK で持つ（画面・API の検証と同じ値）。
- メールアドレスは小文字にそろえて保存する。**一意にしない**（D-16）。
- 秘密（中継サーバ・外部 IdP の秘密、招待・ゲストリンクの再表示用トークン）は `LTCS_MASTER_KEY` で AES-256-GCM 暗号化した `bytea`。照合用は SHA-256（回復コードは HMAC）。
- **第 2 段階は表の追加だけで済むようにする**（D-20）。第 2 段階の機能が使う列・値（運営スタッフのロール、発表者の招待の種類、利用上限）は 0001 に入れておく。その表を足す `0002_step2.sql` も、第 1 段階で適用済み（表を先に用意しただけで、機能は第 2 段階。外部 SSO の 2 つの表だけは 2026-11-30 から使っている。§4.2・§4.5）。第 2 段階でさらに表や列を足すときは、新しい番号（0006 以降）のファイルにする（§7）。

## 3. 表の全体像

```
tenants ─┬─ tenant_memberships ─── users ─┬─ passkeys
         │   （申請中/有効/却下/参加禁止）   ├─ sessions
         ├─ role_assignments               ├─ recovery_tokens（管理者が発行する回復リンク）
         │   （テナント管理者/大会管理者/   ├─ external_identities ── identity_providers（外部 SSO。§4.5）
         │    運営スタッフ/発表者）          ├─ recovery_codes（第 2 段階）
         ├─ invites（参加・発表者の招待）     ├─ notifications（第 2 段階）
         ├─ tenant_media_servers ── media_servers  └─ push_subscriptions（第 2 段階）
         ├─ tenant_iot_numbers
         ├─ devices ─┬─ device_event_bindings（入力 ⇔ 大会：多対多）
         │           ├─ device_output_assignments（出力 → 1 つ：トラック追従 or 演目固定）
         │           └─ device_sessions（キオスク）
         ├─ ng_words（テナント共通 / 大会）
         └─ events ─┬─ tracks ── programs ── comments ── reactions
                    ├─ guest_links ── guests
                    └─ legacy_event_slugs（v1 の URL の転送）
server_settings・auth_flows・audit_logs・schema_migrations
```

図の「第 2 段階」は、**使い始める段階**を指す。表そのもの（0002）は第 1 段階で作ってある（§4.2・§7）。`external_identities`・`identity_providers` は、外部 SSO の前倒しで 2026-11-30 から使っている（§4.5）。

## 4. DDL

### 4.1 第 1 段階（`src/db/migrations/0001_init.sql`）

```sql
-- PostgreSQL 16 以上。ltcs_owner で実行する（§5.1）。

-- ========== 共通の関数 ==========
CREATE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END $$;

-- 現在の文脈（アプリが set_config(..., true) でトランザクションごとに設定。§5.3）
CREATE FUNCTION app_tenant_id() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT NULLIF(current_setting('ltcs.tenant_id', true), '')::uuid $$;
CREATE FUNCTION app_user_id() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT NULLIF(current_setting('ltcs.user_id', true), '')::uuid $$;

-- ========== サーバ全体 ==========
CREATE TABLE server_settings (
  key         text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_]{0,63}$'),
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid
);

CREATE TABLE tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$'),
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  settings    jsonb NOT NULL DEFAULT '{}',          -- §4.3
  quotas      jsonb NOT NULL DEFAULT '{}',          -- 利用上限（第 2 段階で判定。空＝無制限）§4.3
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),  -- WebAuthn の user handle にも使う
  email              text NOT NULL                                 -- 自己申告・未確認・一意にしない（D-16）
                     CHECK (email = lower(email) AND char_length(email) BETWEEN 3 AND 254 AND email LIKE '_%@_%'),
  email_idp_verified boolean NOT NULL DEFAULT false,              -- 第 2 段階: IdP が確認済みと返したメールのまま
  nickname           text NOT NULL CHECK (char_length(nickname) BETWEEN 1 AND 32),
  is_server_admin    boolean NOT NULL DEFAULT false,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  last_tenant_id     uuid REFERENCES tenants(id) ON DELETE SET NULL,
  terms_accepted_at  timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  last_login_at      timestamptz
);
CREATE INDEX users_email ON users(email);           -- CLI の検索用（一意ではない）

CREATE TABLE passkeys (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id   bytea NOT NULL UNIQUE,
  public_key      bytea NOT NULL,                     -- COSE 形式
  sign_count      bigint NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
  transports      text[] NOT NULL DEFAULT '{}',
  aaguid          uuid,
  backup_eligible boolean NOT NULL DEFAULT false,
  backed_up       boolean NOT NULL DEFAULT false,
  label           text NOT NULL DEFAULT '' CHECK (char_length(label) <= 64),
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_used_at    timestamptz
);
CREATE INDEX passkeys_user ON passkeys(user_id);

CREATE TABLE sessions (
  token_hash   bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),   -- sha256(Cookie の値)
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  auth_method  text NOT NULL CHECK (auth_method IN ('passkey','oidc','recovery')),
  authed_at    timestamptz NOT NULL DEFAULT now(),   -- 最後に本人確認した時刻（第 2 段階の再認証）
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  ip           inet,
  user_agent   text CHECK (char_length(user_agent) <= 256)
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expires ON sessions(expires_at);

CREATE TABLE auth_flows (                              -- 認証の途中状態（チャレンジ・登録の途中・第 2 段階の OIDC）
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       text NOT NULL CHECK (kind IN ('passkey_login','passkey_register','signup','recovery','reauth','oidc')),
  payload    jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_flows_expires ON auth_flows(expires_at);

CREATE TABLE recovery_tokens (                         -- 管理者が発行する回復リンク（[03] §12.2）
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  issued_by  uuid REFERENCES users(id) ON DELETE SET NULL,          -- CLI は NULL
  issued_via text NOT NULL CHECK (issued_via IN ('tenant_admin','server_admin','cli')),
  tenant_id  uuid REFERENCES tenants(id) ON DELETE SET NULL,         -- テナント管理者が発行したとき
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX recovery_tokens_user ON recovery_tokens(user_id);

-- ========== 中継サーバ・IoT 番号（サーバ管理者が管理し、テナントへ割り当てる）==========
CREATE TABLE media_servers (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name              text NOT NULL UNIQUE CHECK (char_length(name) BETWEEN 1 AND 40),
  ws_url            text NOT NULL CHECK (ws_url ~ '^wss?://'),     -- ブラウザ・機器が接続する URL
  api_url           text NOT NULL CHECK (api_url ~ '^https?://'),  -- RoomService（LT から）
  api_key           text NOT NULL UNIQUE,                          -- Webhook の iss で引く
  api_secret_enc    bytea NOT NULL,
  preview_key_hash  bytea UNIQUE,                                  -- 縮小変換のサービスキー（sha256）
  compose_key_hash  bytea UNIQUE,                                  -- サーバ合成の合成キー（sha256。あれば合成サーバ。0008。16 §9）
  fallback_url      text CHECK (fallback_url ~ '^wss://'),         -- 互換モードの受け口（任意）
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active','draining','disabled')),
  max_live_programs int CHECK (max_live_programs > 0),             -- 同時配信の目安（超えると割当時に警告）
  note              text NOT NULL DEFAULT '' CHECK (char_length(note) <= 200),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tenant_media_servers (                    -- テナントが使える中継サーバ
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  media_server_id uuid NOT NULL REFERENCES media_servers(id),        -- 使用中は消せない
  is_default      boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, media_server_id)
);
CREATE UNIQUE INDEX tenant_media_servers_one_default ON tenant_media_servers(tenant_id) WHERE is_default;

CREATE TABLE tenant_iot_numbers (                      -- テナントが使える IoT の番号（1 つの番号は 1 テナントだけ）
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  iot_number int NOT NULL UNIQUE CHECK (iot_number > 0),
  PRIMARY KEY (tenant_id, iot_number)
);

-- ========== 大会・トラック ==========
CREATE TABLE events (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  slug                    text NOT NULL CHECK (slug ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$'
                                               AND lower(slug) NOT IN ('admin','api','new','settings')),
  title                   text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 100),
  description             text NOT NULL DEFAULT '' CHECK (char_length(description) <= 2000),
  status                  text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  starts_at               timestamptz,
  ends_at                 timestamptz,
  timezone                text NOT NULL DEFAULT 'Asia/Tokyo',
  default_media_server_id uuid,
  qr_guest_link_id        uuid,                       -- 会場 QR に出すゲストリンク（外部キーは後で）
  settings                jsonb NOT NULL DEFAULT '{}',          -- §4.3
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (tenant_id, default_media_server_id)
    REFERENCES tenant_media_servers(tenant_id, media_server_id) ON DELETE SET NULL (default_media_server_id),
  CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at >= starts_at)
);
CREATE UNIQUE INDEX events_tenant_slug ON events(tenant_id, lower(slug));
CREATE INDEX events_tenant_status ON events(tenant_id, status, starts_at);

CREATE TABLE tracks (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               uuid NOT NULL,
  event_id                uuid NOT NULL,
  slug                    text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,19}$'),
  name                    text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  sort_order              int NOT NULL DEFAULT 0,
  on_air_program_id       uuid,                       -- オンエア中の演目（NULL=待機。外部キーは後で）
  default_media_server_id uuid,
  qr_visible              boolean NOT NULL DEFAULT false,
  overlay_device_id       uuid,                       -- このトラックの PIP に使うオーバーレイ送出（外部キーは後で）
  overlay_x               real NOT NULL DEFAULT 70 CHECK (overlay_x BETWEEN 0 AND 100),
  overlay_y               real NOT NULL DEFAULT 70 CHECK (overlay_y BETWEEN 0 AND 100),
  overlay_w               real NOT NULL DEFAULT 25 CHECK (overlay_w > 0 AND overlay_w <= 100),
  overlay_h               real NOT NULL DEFAULT 25 CHECK (overlay_h > 0 AND overlay_h <= 100),
  overlay_lock_geometry   boolean NOT NULL DEFAULT true,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, slug),
  UNIQUE (id, event_id),
  FOREIGN KEY (event_id, tenant_id) REFERENCES events(id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, default_media_server_id)
    REFERENCES tenant_media_servers(tenant_id, media_server_id) ON DELETE SET NULL (default_media_server_id)
);
CREATE INDEX tracks_event_order ON tracks(event_id, sort_order);

-- ========== デバイス ==========
CREATE TABLE devices (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code            text NOT NULL UNIQUE CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$'),  -- LiveKit の部屋名・identity（サーバ全体で一意。新規は自動採番）
  kind            text NOT NULL CHECK (kind IN ('nanokvm','overlay','kiosk','lcd')),
  io_class        text NOT NULL CHECK (io_class = CASE WHEN kind IN ('nanokvm','overlay') THEN 'input' ELSE 'output' END),
  name            text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
  key_hash        bytea UNIQUE CHECK (key_hash IS NULL OR octet_length(key_hash) = 32),   -- NULL=未発行
  media_server_id uuid,                               -- NanoKVM の配信先（ホーム）
  iot_number      int,                                -- 発表者モニター（lcd）の IoT の番号
  settings        jsonb NOT NULL DEFAULT '{}',        -- kiosk: {"dmScale":1}
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  last_seen_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (id, io_class),
  FOREIGN KEY (tenant_id, media_server_id) REFERENCES tenant_media_servers(tenant_id, media_server_id),
  FOREIGN KEY (tenant_id, iot_number) REFERENCES tenant_iot_numbers(tenant_id, iot_number),
  CHECK ((kind = 'nanokvm') = (media_server_id IS NOT NULL)),
  CHECK ((kind = 'lcd') = (iot_number IS NOT NULL)),
  CHECK (kind <> 'lcd' OR key_hash IS NULL)
);
CREATE UNIQUE INDEX devices_iot_number ON devices(iot_number) WHERE iot_number IS NOT NULL;

CREATE TABLE device_event_bindings (                   -- 入力デバイス ⇔ 大会（多対多）
  device_id  uuid NOT NULL,
  event_id   uuid NOT NULL,
  tenant_id  uuid NOT NULL,
  io_class   text NOT NULL DEFAULT 'input' CHECK (io_class = 'input'),   -- 出力デバイスは括り付けられない
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (device_id, event_id),
  FOREIGN KEY (device_id, io_class)  REFERENCES devices(id, io_class) ON DELETE CASCADE,
  FOREIGN KEY (device_id, tenant_id) REFERENCES devices(id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (event_id, tenant_id)  REFERENCES events(id, tenant_id)  ON DELETE CASCADE
);
CREATE INDEX device_event_bindings_event ON device_event_bindings(event_id);

-- ========== 演目 ==========
CREATE TABLE programs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  event_id         uuid NOT NULL,
  track_id         uuid NOT NULL,
  title            text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 100),
  description      text NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),
  speaker_label    text NOT NULL DEFAULT '' CHECK (char_length(speaker_label) <= 64),   -- 表示用の登壇者名
  sort_order       int NOT NULL DEFAULT 0,
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  scheduled_at     timestamptz,
  duration_min     int CHECK (duration_min BETWEEN 1 AND 600),
  media_server_id  uuid NOT NULL,                     -- 中継サーバ（最小単位＝演目）
  source_kind      text NOT NULL DEFAULT 'screen' CHECK (source_kind IN ('screen','device')),
  source_device_id uuid,
  overlay_visible  boolean NOT NULL DEFAULT false,
  projection       jsonb CHECK (projection IS NULL OR projection->>'kind' IN ('pin','list')),   -- §4.3
  control_memo     text NOT NULL DEFAULT '' CHECK (char_length(control_memo) <= 100),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, track_id),
  UNIQUE (id, event_id),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (track_id, event_id)  REFERENCES tracks(id, event_id)  ON DELETE CASCADE,
  FOREIGN KEY (event_id, tenant_id) REFERENCES events(id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, media_server_id) REFERENCES tenant_media_servers(tenant_id, media_server_id),
  FOREIGN KEY (source_device_id, event_id) REFERENCES device_event_bindings(device_id, event_id),  -- 大会に括り付けた入力だけ
  CHECK ((source_kind = 'device') = (source_device_id IS NOT NULL))
);
CREATE INDEX programs_track_order ON programs(track_id, sort_order);
CREATE INDEX programs_event ON programs(event_id);
CREATE INDEX programs_media_server ON programs(media_server_id);

ALTER TABLE tracks
  ADD CONSTRAINT tracks_on_air_fk FOREIGN KEY (on_air_program_id, id)
      REFERENCES programs(id, track_id) ON DELETE SET NULL (on_air_program_id),   -- 自トラックの演目だけ・消したら待機
  ADD CONSTRAINT tracks_overlay_fk FOREIGN KEY (overlay_device_id, event_id)
      REFERENCES device_event_bindings(device_id, event_id) ON DELETE SET NULL (overlay_device_id);

-- ========== 招待・所属 ==========
CREATE TABLE invites (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind          text NOT NULL DEFAULT 'member' CHECK (kind IN ('member','presenter')),   -- presenter は第 2 段階
  event_id      uuid,                                 -- 発表者の招待のとき
  program_id    uuid,                                 -- 発表者の招待のとき
  token_hash    bytea NOT NULL UNIQUE,
  token_enc     bytea NOT NULL,                       -- 管理画面で再表示するため（マスターキーで暗号化）
  label         text NOT NULL DEFAULT '' CHECK (char_length(label) <= 64),
  approval_mode text NOT NULL CHECK (approval_mode IN ('auto','manual')),
  expires_at    timestamptz NOT NULL,
  max_uses      int CHECK (max_uses > 0),
  use_count     int NOT NULL DEFAULT 0 CHECK (use_count >= 0),
  revoked_at    timestamptz,
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (event_id, tenant_id)  REFERENCES events(id, tenant_id)  ON DELETE CASCADE,
  FOREIGN KEY (program_id, event_id) REFERENCES programs(id, event_id) ON DELETE CASCADE,   -- 演目が消えたらリンクも消える
  CHECK ((kind = 'presenter') = (program_id IS NOT NULL)),
  CHECK ((kind = 'presenter') = (event_id IS NOT NULL)),
  CHECK (max_uses IS NULL OR use_count <= max_uses)
);

CREATE TABLE tenant_memberships (
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status       text NOT NULL CHECK (status IN ('pending','active','rejected','banned')),
  invite_id    uuid,                                  -- 使った招待（発表者の招待なら承認時に指名する）
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_at   timestamptz,
  decided_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (tenant_id, user_id),
  FOREIGN KEY (invite_id, tenant_id) REFERENCES invites(id, tenant_id) ON DELETE SET NULL (invite_id)
);
CREATE INDEX tenant_memberships_user ON tenant_memberships(user_id);
CREATE INDEX tenant_memberships_pending ON tenant_memberships(tenant_id) WHERE status = 'pending';

-- ========== ロール ==========
CREATE TABLE role_assignments (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL,
  user_id    uuid NOT NULL,
  role       text NOT NULL CHECK (role IN ('tenant_admin','event_admin','event_staff','presenter')),  -- event_staff は第 2 段階
  event_id   uuid,
  track_id   uuid,                                    -- 運営スタッフの担当トラック（NULL=全トラック）
  program_id uuid,
  granted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id)   REFERENCES tenant_memberships(tenant_id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (event_id, tenant_id)  REFERENCES events(id, tenant_id)    ON DELETE CASCADE,
  FOREIGN KEY (track_id, event_id)   REFERENCES tracks(id, event_id)     ON DELETE CASCADE,
  FOREIGN KEY (program_id, event_id) REFERENCES programs(id, event_id)   ON DELETE CASCADE,
  CHECK ((role = 'tenant_admin' AND event_id IS NULL     AND track_id IS NULL AND program_id IS NULL)
      OR (role = 'event_admin'  AND event_id IS NOT NULL AND track_id IS NULL AND program_id IS NULL)
      OR (role = 'event_staff'  AND event_id IS NOT NULL                      AND program_id IS NULL)
      OR (role = 'presenter'    AND event_id IS NOT NULL AND track_id IS NULL AND program_id IS NOT NULL))
);
CREATE UNIQUE INDEX role_tenant_admin ON role_assignments(tenant_id, user_id)  WHERE role = 'tenant_admin';
CREATE UNIQUE INDEX role_event_admin  ON role_assignments(event_id, user_id)   WHERE role = 'event_admin';
CREATE UNIQUE INDEX role_event_staff  ON role_assignments(event_id, user_id, track_id) NULLS NOT DISTINCT WHERE role = 'event_staff';
CREATE UNIQUE INDEX role_presenter    ON role_assignments(program_id, user_id) WHERE role = 'presenter';
CREATE INDEX role_user ON role_assignments(user_id);

-- ========== ゲスト ==========
CREATE TABLE guest_links (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL,
  event_id   uuid NOT NULL,
  token_hash bytea NOT NULL UNIQUE,
  token_enc  bytea NOT NULL,                          -- 管理画面の再表示・会場 QR 用
  label      text NOT NULL DEFAULT '' CHECK (char_length(label) <= 64),
  expires_at timestamptz NOT NULL,
  max_uses   int CHECK (max_uses > 0),
  use_count  int NOT NULL DEFAULT 0 CHECK (use_count >= 0),
  revoked_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, event_id),
  FOREIGN KEY (event_id, tenant_id) REFERENCES events(id, tenant_id) ON DELETE CASCADE,
  CHECK (max_uses IS NULL OR use_count <= max_uses)
);
CREATE INDEX guest_links_event ON guest_links(event_id);

ALTER TABLE events ADD CONSTRAINT events_qr_link_fk FOREIGN KEY (qr_guest_link_id, id)
  REFERENCES guest_links(id, event_id) ON DELETE SET NULL (qr_guest_link_id);       -- 自大会のリンクだけ

CREATE TABLE guests (                                  -- ゲスト 1 人＝ブラウザのセッション 1 つ
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  event_id      uuid NOT NULL,
  guest_link_id uuid NOT NULL,
  nickname      text NOT NULL CHECK (char_length(nickname) BETWEEN 1 AND 32),
  session_hash  bytea NOT NULL UNIQUE CHECK (octet_length(session_hash) = 32),
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  ip            inet,
  UNIQUE (id, event_id),
  FOREIGN KEY (guest_link_id, event_id) REFERENCES guest_links(id, event_id) ON DELETE CASCADE,
  FOREIGN KEY (event_id, tenant_id)     REFERENCES events(id, tenant_id)     ON DELETE CASCADE
);
CREATE INDEX guests_link ON guests(guest_link_id);

-- ========== コメント ==========
CREATE TABLE comments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  event_id        uuid NOT NULL,
  program_id      uuid NOT NULL,
  author_user_id  uuid REFERENCES users(id) ON DELETE SET NULL,
  author_guest_id uuid,
  legacy_author   text CHECK (char_length(legacy_author) <= 64),   -- v1 から移したコメントの投稿者識別子（編集不可）
  display_name    text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 32),  -- 投稿時点の名前
  body            text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 500),
  status          text NOT NULL DEFAULT 'visible' CHECK (status IN ('visible','hidden')),
  edited          boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (program_id, event_id) REFERENCES programs(id, event_id) ON DELETE CASCADE,
  FOREIGN KEY (event_id, tenant_id)  REFERENCES events(id, tenant_id)  ON DELETE CASCADE,
  FOREIGN KEY (author_guest_id, event_id) REFERENCES guests(id, event_id) ON DELETE SET NULL (author_guest_id),  -- ゲストは自大会だけ
  CHECK (num_nonnulls(author_user_id, author_guest_id, legacy_author) <= 1)
);
CREATE INDEX comments_program_time ON comments(program_id, created_at);
CREATE INDEX comments_author_user  ON comments(author_user_id)  WHERE author_user_id  IS NOT NULL;
CREATE INDEX comments_author_guest ON comments(author_guest_id) WHERE author_guest_id IS NOT NULL;

CREATE TABLE reactions (
  comment_id uuid NOT NULL,
  tenant_id  uuid NOT NULL,
  actor_key  text NOT NULL CHECK (actor_key ~ '^[ugxl]:.{1,64}$'),   -- u:利用者 g:ゲスト x:退会者（無作為）l:v1
  type       text NOT NULL CHECK (type IN ('like','smile','cry','surprise','praise')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (comment_id, actor_key, type),
  FOREIGN KEY (comment_id, tenant_id) REFERENCES comments(id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX reactions_actor ON reactions(actor_key);

CREATE TABLE ng_words (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  event_id   uuid,                                    -- NULL=テナント共通
  word       text NOT NULL CHECK (char_length(word) BETWEEN 1 AND 64),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (event_id, tenant_id) REFERENCES events(id, tenant_id) ON DELETE CASCADE,
  UNIQUE NULLS NOT DISTINCT (tenant_id, event_id, word)
);

-- ========== 出力デバイスの割当（1 台につき 1 つ）==========
CREATE TABLE device_output_assignments (
  device_id    uuid PRIMARY KEY,                     -- 主キー＝ 1 台につき割当は 1 つだけ
  tenant_id    uuid NOT NULL,
  io_class     text NOT NULL DEFAULT 'output' CHECK (io_class = 'output'),   -- 入力デバイスは割り当てられない
  event_id     uuid NOT NULL,
  track_id     uuid NOT NULL,
  program_id   uuid,                                 -- mode='fixed_program' のときだけ
  mode         text NOT NULL CHECK (mode IN ('follow_track','fixed_program')),
  display_mode text NOT NULL DEFAULT 'live' CHECK (display_mode IN ('live','display')),   -- キオスクの表示（映像/コメント）
  updated_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (device_id, io_class)  REFERENCES devices(id, io_class)  ON DELETE CASCADE,
  FOREIGN KEY (device_id, tenant_id) REFERENCES devices(id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (event_id, tenant_id)  REFERENCES events(id, tenant_id)  ON DELETE CASCADE,
  FOREIGN KEY (track_id, event_id)   REFERENCES tracks(id, event_id)   ON DELETE CASCADE,
  FOREIGN KEY (program_id, track_id) REFERENCES programs(id, track_id) ON UPDATE CASCADE,  -- 演目の移動に付いていく
  CHECK ((mode = 'fixed_program') = (program_id IS NOT NULL))
);
CREATE INDEX device_output_track   ON device_output_assignments(track_id);
CREATE INDEX device_output_program ON device_output_assignments(program_id) WHERE program_id IS NOT NULL;

CREATE TABLE device_sessions (                         -- キオスクの画面用（[08] §7）
  token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  device_id  uuid NOT NULL,
  tenant_id  uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  FOREIGN KEY (device_id, tenant_id) REFERENCES devices(id, tenant_id) ON DELETE CASCADE
);

-- ========== 監査ログ・v1 の URL ==========
CREATE TABLE audit_logs (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  tenant_id   uuid REFERENCES tenants(id) ON DELETE SET NULL,   -- サーバ全体の操作は NULL
  actor_kind  text NOT NULL CHECK (actor_kind IN ('user','guest','device','service','cli','system')),
  actor_id    uuid,                                   -- 外部キーにしない（削除後も記録を残す）
  actor_label text NOT NULL DEFAULT '' CHECK (char_length(actor_label) <= 100),   -- 記録時点のニックネーム等（メールは載せない）
  action      text NOT NULL CHECK (action ~ '^[a-z_]+(\.[a-z_]+)+$'),           -- 例 member.approve
  target_type text,
  target_id   text,
  details     jsonb NOT NULL DEFAULT '{}',
  ip          inet
);
CREATE INDEX audit_logs_tenant_time ON audit_logs(tenant_id, at DESC);
CREATE INDEX audit_logs_time ON audit_logs(at);

CREATE TABLE legacy_event_slugs (                      -- v1 の /<slug>/… を新しい URL へ転送する
  slug     text PRIMARY KEY,
  event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE
);
```

（RLS・権限・トリガは §5.2・§6 に続く。同じ 0001_init.sql に入れる。）

DDL の中の注記は、適用済みのファイルと同じにしてあるので直さない（§7）。注記が「第 2 段階」としているもののうち、次の 3 つは外部 SSO の前倒しで 2026-11-30 から使っている（[03](03_accounts_auth.md) §9・§11）: `users.email_idp_verified`（外部 SSO が確かめたメール。API の項目は `emailIdpVerified`）、`sessions.authed_at`（再認証。第 1 段階で求めるのは、SSO の連携・解除と外部 IdP の設定の変更だけ）、`auth_flows` の `oidc`（SSO の途中状態）。

### 4.2 第 2 段階の表（`src/db/migrations/0002_step2.sql`。表の追加だけ。第 1 段階で適用済み）

第 2 段階の機能が使う表を、先に用意する。**第 1 段階で適用済み**（2026-11-29 に作り、切替のときに 0001 と一緒に流した。[10](10_migration_cutover.md) §10）。回復コード・通知・プッシュの購読の表は、第 2 段階で使い始めるまで空のまま。`identity_providers`・`external_identities` は、外部 SSO の前倒しで 2026-11-30 から使っている（§4.5）。

```sql
-- 外部 SSO（OIDC）
CREATE TABLE identity_providers (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug              text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,30}$'),
  display_name      text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 40),
  issuer            text NOT NULL CHECK (issuer ~ '^https://'),
  client_id         text NOT NULL,
  client_secret_enc bytea NOT NULL,
  scopes            text NOT NULL DEFAULT 'openid email profile',
  allow_signup      boolean NOT NULL DEFAULT true,
  enabled           boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE external_identities (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_id  uuid NOT NULL REFERENCES identity_providers(id) ON DELETE CASCADE,
  subject      text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 255),
  email        text,                                  -- 連携時点の IdP 上のメール（参考）
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  UNIQUE (provider_id, subject),
  UNIQUE (user_id, provider_id)
);

-- 回復コード（1 人 1 つ。作り直しで置き換え）
CREATE TABLE recovery_codes (
  user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code_hmac  bytea NOT NULL UNIQUE,                   -- HMAC（マスターキー由来の鍵）。コードからアカウントを引く
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at    timestamptz
);

-- アプリ内の通知
CREATE TABLE notifications (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id  uuid REFERENCES tenants(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('membership_requested','membership_decided','presenter_assigned',
                                           'turn_soon','admin_entered','recovery_used')),
  payload    jsonb NOT NULL DEFAULT '{}',             -- 表示に要る最小限（大会名・演目名・遷移先のパス）
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at    timestamptz
);
CREATE INDEX notifications_user_time ON notifications(user_id, created_at DESC);

-- Web Push の購読（端末ごと）
CREATE TABLE push_subscriptions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint        text NOT NULL UNIQUE CHECK (endpoint ~ '^https://'),
  p256dh          text NOT NULL,
  auth            text NOT NULL,
  kinds           text[] NOT NULL DEFAULT '{}',       -- 受け取る種類（空＝すべて）
  user_agent      text CHECK (char_length(user_agent) <= 256),
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_success_at timestamptz,
  failure_count   int NOT NULL DEFAULT 0
);
CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);

-- 自分の行だけ（アプリ用）。送信・作成は ltcs_system
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_rows ON notifications TO ltcs_app USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());
ALTER TABLE push_subscriptions ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_rows ON push_subscriptions TO ltcs_app USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());
GRANT SELECT, UPDATE (read_at) ON notifications TO ltcs_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON push_subscriptions TO ltcs_app;
CREATE TRIGGER t_touch BEFORE UPDATE ON identity_providers FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
```

### 4.3 jsonb の中身

| 列 | 形 |
|---|---|
| `tenants.settings` | `{"posterNotice": "…", "ngWordMode": "mask"\|"block", "streamQuality": "standard"\|…, "viewerVideo": true\|false, "presenterEdit": true\|false, "commentBadges": {"presenter": true\|false, "staff": true\|false, "guest": true\|false}, "presenterInvites": {"enabled": true, "approval": "auto"\|"manual"}, "mediaDistribution": "auto"\|"manual"}`（`presenterInvites` は第 2 段階。`mediaDistribution` は中継サーバの振り分けで、無ければ `auto`。値と、トラックを作るときの自動の振り分けは第 1 段階からあり、画面だけが第 2 段階。[07](07_media_servers.md) §3.1。`viewerVideo` は一般参加者への映像の公開で、無ければ公開。[07](07_media_servers.md) §17。`presenterEdit` は発表者による演目の題名・説明の編集で、無ければできない。§4.6。`commentBadges` はコメントの印（発表者・運営・ゲスト）で、無い種類は付けない。2026-12-03。[09](09_portal_pwa.md) §7.13。DB の版は変えていない＝ jsonb のキーを足しただけ。`commentAuthorId`（true\|false）は投稿者の ID を視聴のコメント一覧に出すかで、無ければ出さない。2026-12-04。[09](09_portal_pwa.md) §7.14。これも jsonb のキーを足しただけ） |
| `tenants.quotas`（第 2 段階で判定） | `{"maxEvents": 20, "maxTracksPerEvent": 4, "maxDevices": 30, "maxMembers": 500, "maxLivePrograms": 4, "maxGuestLinksPerEvent": 10}`（無いキー＝無制限） |
| `events.settings` | `tenants.settings` と同じキーで上書き（無いキーはテナントの値。`viewerVideo`・`presenterEdit`・`commentAuthorId` も同じ。`commentBadges` は種類ごとに、無い種類がテナントの値）。`mediaDistribution` はテナントだけが持ち、大会では上書きできない |
| `server_settings` | キー `site_title`・`terms`・`privacy_policy`・`default_poster_notice`（値は JSON 文字列） |
| `programs.projection` | `{"kind":"pin","id":"<commentId>"}` または `{"kind":"list","title":"…","ids":["<commentId>",…]}`（v1 と同じ形） |
| `devices.settings` | キオスク `{"dmScale": 1.0}` |
| `auth_flows.payload` | 種類ごと（チャレンジ・登録の途中の入力・招待・returnTo など） |

### 4.4 利用開始の後の追加（`src/db/migrations/0003_track_viewer_video.sql`。2026-11-30）

```sql
-- 一般参加者への映像の公開（トラックの上書き。NULL＝大会の設定に従う / true＝公開する / false＝公開しない。07 §17）
ALTER TABLE tracks ADD COLUMN viewer_video boolean;
```

### 4.5 外部 SSO（Google・GitHub。`src/db/migrations/0004_sso_providers.sql`。2026-11-30）

0002 の `identity_providers`・`external_identities` を使う（[03](03_accounts_auth.md) §9）。0002 の表は汎用 OIDC の形なので、IdP の種類の欄を足す。

```sql
-- IdP の種類（google・github は LT が窓口の URL を知っている。oidc は汎用（未実装）。03 §9.1）
ALTER TABLE identity_providers
  ADD COLUMN kind text NOT NULL DEFAULT 'oidc' CHECK (kind IN ('oidc','google','github'));
-- google・github はサーバ全体で 1 つずつ（slug も種類と同じ名前にする）
CREATE UNIQUE INDEX identity_providers_kind ON identity_providers(kind) WHERE kind <> 'oidc';
-- ログインのたびに引く
CREATE INDEX external_identities_user ON external_identities(user_id);
```

- `issuer` には各社の発行者（`https://accounts.google.com`・`https://github.com`）を入れる（GitHub は OIDC ではないので記録用）。`scopes` は各社の既定（03 §9.1）。
- Apple は Apple Developer Program（有料）が要るので実装しない（利用者の判断。2026-11-30。03 §9）。足すときは、新しい番号の移行で `kind` の CHECK に `apple` を、Team ID・Key ID の置き場所（例: `options jsonb`）を足す。
- 表を読み書きするのは ltcs_system（認証・サーバ管理）だけ（ltcs_app には権限を与えない。0002 と同じ）。

### 4.6 発表者による演目の編集（`src/db/migrations/0005_program_presenter_edit.sql`。2026-11-30）

```sql
-- 発表者による題名・説明の編集（演目の上書き。NULL＝大会の設定に従う / true＝できる / false＝できない。04 §4.6）
ALTER TABLE programs ADD COLUMN presenter_edit boolean;
```

- 大会・テナントは `settings` の `presenterEdit`（大会は無ければテナントに従う。テナントは無ければ**できない**）。表を足さないので RLS・権限は 0001 のまま。

### 4.7 ゲスト参加リンクの入口の組み合わせ（`src/db/migrations/0006_guest_link_account.sql`。2026-12-04）

```sql
-- ゲスト参加リンクの入口の組み合わせ（2026-12-04。03 §7.1）。
--   guest_enabled: ゲストとして参加できるか（既定はできる＝今までどおり）。
--   account_mode : このリンクからのアカウントでの参加（新規登録・既存のアカウント）。
--                  none＝受けない（既定）/ manual＝承認制（申請中 → テナント管理者が判断）/ auto＝自動承認。
--   どちらも受けないリンクは作れない。
ALTER TABLE guest_links ADD COLUMN guest_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE guest_links ADD COLUMN account_mode text NOT NULL DEFAULT 'none'
  CHECK (account_mode IN ('none','manual','auto'));
ALTER TABLE guest_links ADD CONSTRAINT guest_links_some_entrance CHECK (guest_enabled OR account_mode <> 'none');

-- 所属が使ったゲスト参加リンク（招待リンクなら invite_id。承認待ちの一覧に名前を出す）。リンクが消えたら空にする。
ALTER TABLE tenant_memberships ADD COLUMN guest_link_id uuid REFERENCES guest_links(id) ON DELETE SET NULL;
```

- 既にあるリンクは、既定の値（ゲスト参加だけ）になる＝今までと同じ動き。列を足すだけなので RLS・権限は 0001 のまま（どちらの表も、もともとテナントの文脈で読み書きできる）。
- `tenant_memberships.guest_link_id` と `invite_id` は、申請し直すたびに、使った方だけを入れ、もう一方は空にする。

### 4.8 演者映像（演者 PIP・カメラ割込み。`src/db/migrations/0007_presenter_camera.sql`。2026-12-06）

```sql
-- 演者映像（演者 PIP・カメラ割込み。2026-12-06。doc/v2/14_presenter_camera.md）。
--   演者映像＝演者を写すカメラの映像。トラックごとに 1 つ。入力はブラウザのカメラ（browser）か、大会に括り付けた NanoKVM（device）。
--   camera_pip_enabled / camera_cut_enabled : トラックの設定（使う・使わない。既定は使わない＝今までどおり）。
--   camera_pip_x・y・w                      : 演者 PIP の左上の位置と幅（映像の枠に対する %）。高さは切り抜きの縦横比から決まる。
--   camera_crop_x・y・w・h                  : 切り抜き（元の映像のうち出す四角形。%）。
--   camera_cut                              : カメラ割込み中か（演目の映像の代わりに演者映像を出す）。
--   deck_row2                               : Stream Deck の行 2 の役割（source＝入力ソース / camera_pip＝演者 PIP）。
--   programs.camera_pip_visible             : 演者 PIP の表示（演目ごと。外部 PIP の overlay_visible と同じ持ち方）。
ALTER TABLE tracks
  ADD COLUMN camera_pip_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN camera_cut_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN camera_source_kind text NOT NULL DEFAULT 'browser' CHECK (camera_source_kind IN ('browser','device')),
  ADD COLUMN camera_device_id   uuid,
  ADD COLUMN camera_pip_x       real NOT NULL DEFAULT 5   CHECK (camera_pip_x BETWEEN 0 AND 100),
  ADD COLUMN camera_pip_y       real NOT NULL DEFAULT 70  CHECK (camera_pip_y BETWEEN 0 AND 100),
  ADD COLUMN camera_pip_w       real NOT NULL DEFAULT 25  CHECK (camera_pip_w > 0 AND camera_pip_w <= 100),
  ADD COLUMN camera_crop_x      real NOT NULL DEFAULT 0   CHECK (camera_crop_x BETWEEN 0 AND 100),
  ADD COLUMN camera_crop_y      real NOT NULL DEFAULT 0   CHECK (camera_crop_y BETWEEN 0 AND 100),
  ADD COLUMN camera_crop_w      real NOT NULL DEFAULT 100 CHECK (camera_crop_w > 0 AND camera_crop_x + camera_crop_w <= 100.001),
  ADD COLUMN camera_crop_h      real NOT NULL DEFAULT 100 CHECK (camera_crop_h > 0 AND camera_crop_y + camera_crop_h <= 100.001),
  ADD COLUMN camera_cut         boolean NOT NULL DEFAULT false,
  ADD COLUMN deck_row2          text NOT NULL DEFAULT 'source' CHECK (deck_row2 IN ('source','camera_pip')),
  ADD CONSTRAINT tracks_camera_source CHECK ((camera_source_kind = 'device') = (camera_device_id IS NOT NULL)),
  ADD CONSTRAINT tracks_camera_cut_enabled CHECK (camera_cut_enabled OR NOT camera_cut),
  -- 大会に括り付けた入力だけ（括り付けを外すときは、下のトリガが先にブラウザのカメラへ戻す）
  ADD CONSTRAINT tracks_camera_fk FOREIGN KEY (camera_device_id, event_id) REFERENCES device_event_bindings(device_id, event_id);

ALTER TABLE programs ADD COLUMN camera_pip_visible boolean NOT NULL DEFAULT false;

-- 1 台の NanoKVM を、同じ大会の 2 つのトラックの演者映像にはできない
CREATE UNIQUE INDEX tracks_camera_device ON tracks(event_id, camera_device_id) WHERE camera_device_id IS NOT NULL;

-- 入力デバイスを大会から外したら、演目の入力ソースは画面共有へ、トラックの演者映像はブラウザのカメラへ戻す
CREATE OR REPLACE FUNCTION release_device_sources() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE programs SET source_kind = 'screen', source_device_id = NULL
   WHERE event_id = OLD.event_id AND source_device_id = OLD.device_id;
  UPDATE tracks SET camera_source_kind = 'browser', camera_device_id = NULL
   WHERE event_id = OLD.event_id AND camera_device_id = OLD.device_id;
  RETURN OLD;
END $$;

-- 用途を分ける: 演者映像に選んだ NanoKVM は、その大会の演目の入力ソースにできない。その逆もできない。
--   同時の操作がすれ違わないよう、（大会・デバイス）ごとにトランザクションの間だけの番を取ってから確かめる。
CREATE FUNCTION camera_device_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  dev uuid;
BEGIN
  IF TG_TABLE_NAME = 'tracks' THEN dev := NEW.camera_device_id; ELSE dev := NEW.source_device_id; END IF;
  IF dev IS NULL THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('ltcs/camera-device/' || NEW.event_id::text || '/' || dev::text, 0));
  IF TG_TABLE_NAME = 'tracks' THEN
    IF EXISTS (SELECT 1 FROM programs WHERE event_id = NEW.event_id AND source_device_id = dev) THEN
      RAISE EXCEPTION 'device is used as a program source' USING ERRCODE = 'check_violation', CONSTRAINT = 'camera_device_in_use';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM tracks WHERE event_id = NEW.event_id AND camera_device_id = dev) THEN
    RAISE EXCEPTION 'device is used as a presenter camera' USING ERRCODE = 'check_violation', CONSTRAINT = 'source_device_is_camera';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_track_camera_device BEFORE INSERT OR UPDATE OF camera_device_id ON tracks
  FOR EACH ROW EXECUTE FUNCTION camera_device_guard();
CREATE TRIGGER t_program_source_camera BEFORE INSERT OR UPDATE OF source_device_id ON programs
  FOR EACH ROW EXECUTE FUNCTION camera_device_guard();
```

- 既にあるトラック・演目は、既定の値（使わない・表示しない）になる＝今までと同じ動き。列とトリガを足すだけなので RLS・権限は 0001 のまま。
- `release_device_sources`（0001 のトリガの関数）を置き換えて、括り付けの解除・デバイスの削除のときに、トラックの演者映像の入力もブラウザのカメラへ戻す（外部キー `tracks_camera_fk` が残って止まらないように）。
- 用途の重なり（演者映像に選んだ NanoKVM を演目の入力ソースにしない・その逆）は、アプリ（`src/domain/camera.js`・`operate.js`）が確かめ、トリガ `camera_device_guard` でも断る（制約名 `camera_device_in_use`・`source_device_is_camera`）。同時の操作は、（大会・デバイス）ごとのトランザクションの間だけの番（`pg_advisory_xact_lock`）で順に通す。
- どちらも「使わない」にしたトラックは、アプリが入力をブラウザのカメラへ戻す（NanoKVM を押さえたままにしない。[14](14_presenter_camera.md) §4）。

## 5. テナント分離（RLS）と DB のロール

### 5.1 ロール（DB の初期設定。スーパーユーザが 1 回だけ実行）

```sql
CREATE ROLE ltcs_owner  LOGIN PASSWORD '…';             -- 表の所有者。マイグレーション（CLI）だけが使う
CREATE ROLE ltcs_app    LOGIN PASSWORD '…';             -- Web アプリの通常処理。RLS の対象
CREATE ROLE ltcs_system LOGIN PASSWORD '…' BYPASSRLS;   -- 認証・機器の照合・Webhook・照合・サーバ管理・CLI・掃除・通知
CREATE DATABASE ltcs OWNER ltcs_owner ENCODING 'UTF8' TEMPLATE template0;
```

- 接続情報: アプリは `DATABASE_URL`（ltcs_app）と `DATABASE_SYSTEM_URL`（ltcs_system）を `/etc/ltcs.env` で受け取る。ltcs_owner の接続情報は CLI 専用の `/etc/ltcs-owner.env`（root だけが読める）に置き、Web アプリには渡さない。バックアップは OS の `postgres` ユーザ（ピア認証）で取る（§9）。
- ltcs_system を使ってよいのは、`src/auth/` と認証・アカウントの API（`src/http/authRoutes.js`・`linkRoutes.js`・`meRoutes.js`・`ssoRoutes.js`。`ssoRoutes.js` は外部 SSO。[03](03_accounts_auth.md) §9）・主体とリソースの解決（`src/authz/http.js`。REST のモデレーションと Socket の入室・操作は、ここの `createResolver` が返す解決の関数だけを使い、ltcs_system を直接持たない）・Socket の接続時の認証（`src/realtime/auth.js`）・`src/http/sysRoutes.js`・中継サーバ（`src/media/`。台帳と Secret の読み込み・Webhook・照合・変換のジョブ。テナントをまたぐ。2026-12-01 から、Webhook の入室の確かめで `devices` を code で引く＝`kind`・`status`・`key_hash`。[07](07_media_servers.md) §7）・リソースの解決（ID → テナント）・通知の作成と送信・CLI・掃除・起動（`src/server.js`・`src/config.js` が環境変数から 2 系統の接続と LISTEN を作る）に限る。発表者モニター（`src/services/presenterLcd.js`）は、IoT 液晶に映す内容をテナントをまたいで集めるので、`src/server.js` が ltcs_system の読み取り（SELECT 1 本）を `query` の関数として渡す（[08](08_devices.md) §15。`presenterLcd.js` 自身はプールを持たない）。それ以外の場所での使用（`pools.system`・`withSystem(`）と、`src/db/` 以外での `pg` の直接の読み込みは `test/arch/system_pool.test.js` が検出する（許す場所を足すときは、そのテストの一覧と本節を一緒に直す）。
- **ltcs_system のプールは 2 つ**（2026-12-01 の点検で分けた。`src/db/pool.js`）: 認証の照合（HTTP の Cookie・Socket の接続時と照合）と HTTP の処理は今までの `pools.system`、Socket の操作の解決（ID → テナント）は `pools.systemRealtime` で引く（`src/authz/http.js` の `createResolver(pools, { realtime: true })`。使うのは `src/realtime/index.js` だけ）。
  - 理由: 解決と認証の照合が同じ 4 本を取り合い、参加 QR から入ったゲスト 1 人が操作を流し続けるだけで、全員の照合を待たせられた。分けたので、操作をいくら流しても認証・HTTP の側の接続は減らない。
  - 使ってよい場所の決まりと `test/arch/system_pool.test.js` の一覧は変えていない（`pools.systemRealtime` も `pools.system` の書き方に当たるので、同じ見張りが効く）。本数・待ちの上限は §8。

### 5.2 ポリシーと権限（0001_init.sql の続き）

```sql
-- テナント配下の表: 現在のテナントの行だけ読める・書ける
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['invites','tenant_memberships','role_assignments','events','tracks','programs',
      'devices','device_event_bindings','device_output_assignments','device_sessions','guest_links','guests',
      'comments','reactions','ng_words','tenant_media_servers','tenant_iot_numbers','audit_logs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I TO ltcs_app '
                   'USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
  END LOOP;
END $$;

-- tenants: 現在のテナントの行だけ
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_self ON tenants TO ltcs_app USING (id = app_tenant_id());

-- users: 自分と、現在のテナントのメンバーだけ見える。更新は自分だけ
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
CREATE POLICY users_read ON users FOR SELECT TO ltcs_app
  USING (id = app_user_id() OR EXISTS (SELECT 1 FROM tenant_memberships m
                                       WHERE m.user_id = users.id AND m.tenant_id = app_tenant_id()));
CREATE POLICY users_update_self ON users FOR UPDATE TO ltcs_app
  USING (id = app_user_id()) WITH CHECK (id = app_user_id());

-- 権限（ltcs_app は認証系の表に触れない。秘密の列は読めない）
GRANT USAGE ON SCHEMA public TO ltcs_app, ltcs_system;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ltcs_system;
ALTER DEFAULT PRIVILEGES FOR ROLE ltcs_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ltcs_system;          -- 0002 以降の表にも効く
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ltcs_app, ltcs_system;
GRANT SELECT, INSERT, UPDATE, DELETE ON invites, tenant_memberships, role_assignments, events, tracks, programs,
      devices, device_event_bindings, device_output_assignments, guest_links, guests, comments, reactions, ng_words TO ltcs_app;
GRANT SELECT ON tenant_media_servers, tenant_iot_numbers, server_settings, legacy_event_slugs TO ltcs_app;
GRANT UPDATE (is_default) ON tenant_media_servers TO ltcs_app;               -- テナント管理者が許可済みのサーバから既定を選ぶ
GRANT SELECT, UPDATE (name, settings, updated_at) ON tenants TO ltcs_app;
GRANT SELECT (id, name, ws_url, fallback_url, status) ON media_servers TO ltcs_app;
GRANT SELECT ON users TO ltcs_app;
GRANT UPDATE (nickname, email, last_tenant_id, updated_at) ON users TO ltcs_app;
GRANT SELECT, INSERT ON audit_logs TO ltcs_app;
-- passkeys・sessions・auth_flows・recovery_tokens・device_sessions は ltcs_system だけ
```

### 5.3 アプリ側の使い方

```js
// テナント文脈のトランザクション。set_config(..., true) はトランザクション内だけ有効（SET LOCAL 相当）。
await db.withTenant({ tenantId, userId }, async (q) => {
  // BEGIN; SELECT set_config('ltcs.tenant_id', $1, true), set_config('ltcs.user_id', $2, true);
  await q('INSERT INTO comments (...) VALUES (...)', [...]);
  // COMMIT（例外なら ROLLBACK）
});
```

- テナント配下のクエリは**必ず** `withTenant` の中で行う。文脈が無いと `app_tenant_id()` が NULL になり、0 行（書き込みは失敗）＝閉じる側に倒れる。
- コネクションプールで次の利用者に文脈が残らないよう、`set_config` は必ずトランザクション内（`is_local = true`）で使う。

## 6. 整合性の担保（DB が守るルール）

| ルール | 仕組み |
|---|---|
| 子のテナントは親と同じ | 複合外部キー `(親ID, tenant_id)` |
| 演目の大会はトラックの大会と同じ | `programs (track_id, event_id) → tracks (id, event_id)` |
| オンエアの演目は自トラックの演目 | `tracks (on_air_program_id, id) → programs (id, track_id)`。オンエア中の演目は別トラックへ移せない（外部キー違反） |
| 演目を消したらトラックは待機へ | 上の外部キーの `ON DELETE SET NULL (on_air_program_id)` |
| 入力ソース・オーバーレイは大会に括り付けた入力デバイスだけ | `(source_device_id, event_id)`・`(overlay_device_id, event_id) → device_event_bindings` |
| 入力デバイスだけが大会に括り付く／出力デバイスだけが割当を持つ | `(device_id, io_class) → devices (id, io_class)` と各表の `CHECK (io_class = …)` |
| **出力デバイスの割当は 1 台につき 1 つ** | `device_output_assignments` の主キー＝`device_id` |
| 演目固定の割当は、そのトラックの演目 | `(program_id, track_id) → programs (id, track_id)`（演目の移動に付いていく） |
| 中継サーバはテナントに許可されたものだけ | `(tenant_id, media_server_id) → tenant_media_servers` |
| NanoKVM だけがホームの中継サーバを持つ／発表者モニターだけが IoT 番号を持つ | `devices` の CHECK |
| IoT 番号はテナントに割り当てられたものだけ・1 番号＝ 1 台 | `(tenant_id, iot_number) → tenant_iot_numbers`・部分一意索引 |
| ゲストのコメントは自大会だけ | `comments (author_guest_id, event_id) → guests (id, event_id)` |
| 会場 QR のリンクは自大会のリンクだけ | `events (qr_guest_link_id, id) → guest_links (id, event_id)` |
| 発表者の招待は自大会の演目だけ・演目が消えたらリンクも消える | `invites (program_id, event_id) → programs (id, event_id) ON DELETE CASCADE` |
| 運営スタッフの担当トラックは自大会のトラックだけ・トラックが消えたら担当も外れる | `role_assignments (track_id, event_id) → tracks (id, event_id) ON DELETE CASCADE` |
| テナントの既定の中継サーバは 1 つ | 部分一意索引 `WHERE is_default` |
| ロールの範囲の形（テナント/大会/トラック/演目） | `role_assignments` の CHECK |

トリガ（0001_init.sql の続き）:

```sql
-- updated_at の自動更新
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenants','users','media_servers','events','tracks','devices','programs','comments'] LOOP
    EXECUTE format('CREATE TRIGGER t_touch BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t);
  END LOOP;
END $$;

-- メールアドレスを書き換えたら「IdP で確認済み」を外す（第 2 段階の表示用）
CREATE FUNCTION reset_email_idp_verified() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.email IS DISTINCT FROM OLD.email AND current_user <> 'ltcs_system' THEN
    NEW.email_idp_verified := false;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_email_changed BEFORE UPDATE OF email ON users
  FOR EACH ROW EXECUTE FUNCTION reset_email_idp_verified();

-- 所属が有効でなくなったら、そのテナントのロールを外す
CREATE FUNCTION drop_roles_on_inactive() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'active' AND NEW.status <> 'active' THEN
    DELETE FROM role_assignments WHERE tenant_id = NEW.tenant_id AND user_id = NEW.user_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_membership_status AFTER UPDATE OF status ON tenant_memberships
  FOR EACH ROW EXECUTE FUNCTION drop_roles_on_inactive();

-- ロールは有効なメンバーにだけ付けられる
CREATE FUNCTION require_active_member() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM tenant_memberships
                 WHERE tenant_id = NEW.tenant_id AND user_id = NEW.user_id AND status = 'active') THEN
    RAISE EXCEPTION 'role requires an active membership' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_role_member BEFORE INSERT OR UPDATE ON role_assignments
  FOR EACH ROW EXECUTE FUNCTION require_active_member();

-- 入力デバイスを大会から外したら、その大会でそれを入力ソースにしていた演目は画面共有へ戻す
CREATE FUNCTION release_device_sources() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE programs SET source_kind = 'screen', source_device_id = NULL
   WHERE event_id = OLD.event_id AND source_device_id = OLD.device_id;
  RETURN OLD;
END $$;
CREATE TRIGGER t_binding_release BEFORE DELETE ON device_event_bindings
  FOR EACH ROW EXECUTE FUNCTION release_device_sources();

-- 演目を消したら、その演目に固定していた出力デバイスはトラック追従へ戻す
CREATE FUNCTION release_fixed_outputs() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE device_output_assignments SET mode = 'follow_track', program_id = NULL WHERE program_id = OLD.id;
  RETURN OLD;
END $$;
CREATE TRIGGER t_program_release BEFORE DELETE ON programs
  FOR EACH ROW EXECUTE FUNCTION release_fixed_outputs();

-- 監査ログは追記だけ（掃除をする ltcs_system と、テナントの削除に伴う tenant_id の NULL 化を除く）
CREATE FUNCTION audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user = 'ltcs_system' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  -- テナントを消すと外部キー（ON DELETE SET NULL）が tenant_id を NULL にする。これは表の所有者の権限で走るので、
  -- 「tenant_id だけを NULL にする」更新だけは通す（ほかの列は変えられない）
  IF TG_OP = 'UPDATE' AND OLD.tenant_id IS NOT NULL AND NEW.tenant_id IS NULL
     AND (to_jsonb(NEW) - 'tenant_id') = (to_jsonb(OLD) - 'tenant_id') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'audit_logs is append-only';
END $$;
CREATE TRIGGER t_audit_append BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_append_only();
```

アプリで守るルール（DB では表しにくいもの。テストで確かめる）: テナントの最後のテナント管理者を外さない、入力ソースは NanoKVM・オーバーレイは overlay 種別だけ、演目の中継サーバ（`programs.media_server_id`）はいつもトラックの中継サーバに合わせる（[07](07_media_servers.md) §4。2026-12-09 から。前は「配信中の演目の中継サーバを変えない」）、大会あたりのトラックは 8 まで、回復リンクの対象の制限（[03](03_accounts_auth.md) §12.2）、テナントの削除（CLI だけ）は大会 → デバイス → テナントの順に消す（演目・デバイスが参照する「テナントが使える中継サーバ・IoT 番号」が、連鎖の順番によっては先に消えて外部キーで止まるため）、第 2 段階の利用上限（テナントの行を `SELECT … FOR UPDATE` で押さえてから数えて作る。同時の作成で上限を越えないように）。

## 7. マイグレーション

- ファイル: `src/db/migrations/NNNN_名前.sql`（4 桁の連番）。`ltcs migrate` が ltcs_owner で番号順に、1 ファイル＝ 1 トランザクションで適用する。最初の形は `0001_init.sql`、第 2 段階の機能が使う表は `0002_step2.sql`（表の追加だけ。§4.2）、利用開始の後の追加は `0003_track_viewer_video.sql`（§4.4）・`0004_sso_providers.sql`（§4.5）・`0005_program_presenter_edit.sql`（§4.6）・`0006_guest_link_account.sql`（§4.7。2026-12-04）・`0007_presenter_camera.sql`（§4.8。2026-12-06）・`0008_server_compose.sql`（合成キーの列。2026-12-06。[16](16_server_compose.md) §9）・`0009_program_server_follows_track.sql`（2026-12-09。表・列は変えず、いまある演目の `media_server_id` をトラックの中継サーバへそろえるだけ。[07](07_media_servers.md) §4）。**0001〜0005 はどれも第 1 段階で適用済み**（0001・0002 は切替のとき、0003〜0005 はその後の配置で流した。どれも 2026-11-30。[10](10_migration_cutover.md) §10）。0006 は 2026-12-04 01:07 の配置で流した（**今の版は 6**。[10](10_migration_cutover.md) §10.23）。0002 は表を先に用意しただけで、機能は第 2 段階。これから表や列を足すときは、新しい番号（0007 以降）のファイルにする。
- 記録: `schema_migrations (version int PRIMARY KEY, name text, checksum text, applied_at timestamptz)`。**適用済みのファイルの内容が変わっていたら（チェックサム不一致）止める**（適用済みのファイルは直さず、新しい番号で直す）。
- 起動時: アプリは DB の版がコードの期待と一致するかだけを確かめ、ずれていれば起動しない（自動で DDL を流さない）。実装: `src/db/migrate.js` の `assertSchemaCurrent`（`src/server.js` が ltcs_system で呼ぶ。`ltcs migrate` が `schema_migrations` の読み取りを ltcs_system に許す。アプリは読むだけだが、`schema_migrations` は 0001 より先に作るので、§5.2 の一括の付与（`ALL TABLES`）がこの表にも効き、ltcs_system は書き込みの権限も持つ。ltcs_system はもともと全部の表に書けるロールである。§5.1）。
- 前進だけ（down は書かない）。戻すときはバックアップから復元する（§9）。適用の前には必ず `ltcs backup --label before-migrate` を取る（更新の手順に入れてある。[13](13_setup.md) §12）。

## 8. 接続とサーバの設定

| 項目 | 値 |
|---|---|
| プール | アプリ用 10・システム用 4（`DB_SYSTEM_POOL_MAX`）・システム（Socket の操作の解決）用 4（`DB_REALTIME_POOL_MAX`。2026-12-01。§5.1）。ほかに LISTEN の接続が 1 本 |
| 空きの接続を待つ上限 | ltcs_system の 2 つのプールは 5 秒（`DB_POOL_WAIT_MS`。下限 100 ms。超えた要求は失敗＝ HTTP は 500・Socket は `INTERNAL`。ログに `timeout exceeded when trying to connect`。2026-12-01。それまでは上限なしで待っていた）。ltcs_app のプールには付けていない |
| `statement_timeout` | アプリ 5 秒・システム 30 秒・システム（解決用）5 秒（CLI・移行は無制限） |
| `idle_in_transaction_session_timeout` | 10 秒 |
| `application_name` | `ltcs-app`・`ltcs-system`・`ltcs-system-rt`（解決用）・`ltcs-cli` |
| PostgreSQL（lt・導入済み） | 18.6（Arch の公式パッケージ）。`initdb` はロケール＝組み込みの `C.UTF-8`（OS の glibc の更新で並び順・索引が狂わない）・`UTF8`・データのチェックサム有効。`shared_buffers=128MB`（既定）・`max_connections=30`（Web のプロセスは app 10 + system 4 + 解決 4 + LISTEN 1 = 19 本。CLI・バックアップと、PostgreSQL が管理者用に取っておく 3 本を足しても収まる）・`work_mem=4MB`・`effective_cache_size=512MB`・`log_min_duration_statement=500ms` は DB の作成時に設定。時刻は `ALTER DATABASE ltcs SET timezone TO 'UTC'` |
| 接続 | lt の中だけ（`listen_addresses=localhost`・導入済み）。認証はローカルのソケット＝`peer`、TCP＝`scram-sha-256`（導入時に「無認証（trust）」を使わない設定にした）。アプリは TCP で ltcs_app・ltcs_system として接続する |
| Arch での注意 | 全体の更新（`pacman -Syu`）で PostgreSQL のメジャー版が上がると、そのままでは起動しない（`pg_upgrade` が要る。`postgresql-old-upgrade` を使う）。lt の全体更新の前に、手動のバックアップを取り、メジャー版が上がるかを確かめる（第 2 段階の運用文書に手順を書く） |

## 9. バックアップ（当面: lt の中に最新の 1 世代。D-18）

### 9.1 方針

- 中心は `pg_dump` の**ファイル**（論理バックアップ）。小さく（数 MB〜数十 MB）、1 ファイルで DB 全体を戻せ、表 1 つだけを取り出すこともできる。
- 利用者の決定により、**当面は lt の中だけ・世代管理なし（最新の 1 世代）**。
- この形で守れるもの: 誤操作・アプリの不具合・DB のファイルの破損（ディスクが無事なとき）から、最後のバックアップの時点へ戻す。
- 守れないもの（承知のうえ）: lt のディスクの故障・lt ごとの消失（バックアップも一緒に失う）、バックアップを取った後に気付いた誤り（前の世代が無い）。
- 後で足せるように、置き場所と世代数は設定にする（`LTCS_BACKUP_DIR`・`LTCS_BACKUP_KEEP`＝既定 1）。別の場所への複製なども後から足せる（§9.5）。

### 9.2 取り方

| 種類 | いつ | 置き場所・名前 | 残し方 |
|---|---|---|---|
| 定期 | 毎日 3 時の回（3:05）。大会の開催中（公開中の大会の開始〜終了の間、日時が無ければ開催日。前後 1 時間を含むことと、日時が欠けている大会の決め方は §12）は毎時（毎時 5 分）も | `/var/backups/ltcs/ltcs-latest.dump` | 取れたことを確かめてから前のものと置き換える（最新の 1 つだけ） |
| 手動 | デプロイ・マイグレーションの前（`ltcs backup --label <名前>`） | `/var/backups/ltcs/ltcs-manual-<名前>-YYYYmmdd-HHMM.dump` | 定期のものとは別に残し、次のデプロイの成功を確かめたら手で消す（戻しのため） |

- 書き方: 一時ファイル（`ltcs-latest.dump.tmp`）に書き、`pg_restore --list` で読めることを確かめてから名前を置き換える（同じファイルシステムの中の `mv` は一瞬で入れ替わる）。失敗したときは前のファイルがそのまま残る。
- 実行: systemd のタイマー（`ltcs-backup.timer`・毎時 5 分）が `deploy/ltcs-backup.sh` を OS の `postgres` ユーザ（ピア認証）で動かす。取るかどうかはスクリプトが決め、毎日 3 時の回（`LTCS_BACKUP_DAILY_HOUR`。既定 3）と大会の開催中の回だけ取る（§12）。アプリ（ltcs ユーザ）には `pg_dump` の権限を持たせない。
- 置き場所の権限: 所有者 postgres・グループ `ltcs-backup`・ディレクトリ `2750`（setgid。作ったファイルがグループ `ltcs-backup` を受け継ぐ。postgres はこのグループに入れないので、`chgrp` では付けられない）・ファイル `0640`（メールアドレスを含むため、誰でも読めるようにしない）。
- 最後に成功した時刻を状態ファイルに書く（失敗は journal に出し、第 2 段階は `/metrics` から警報）。
- 大会の開催中に毎時で上書きするので、開催中の誤りに気付く前に上書きされうる。そのときは手動のバックアップ（デプロイ前のもの）か、§9.5 の世代管理で補う。

### 9.3 鍵の別保管（必須）

- `/etc/ltcs.env` の `LTCS_MASTER_KEY` と DB のパスワード、`/etc/ltcs-owner.env` を、パスワード管理ツールなどに控える（ダンプとは別の場所）。
- マスターキーを失うと、ダンプを戻しても、中継サーバの秘密・招待とゲストリンクの再表示用トークン・外部 IdP（Google・GitHub）の秘密が読めない（中継サーバの秘密は LiveKit 側の値で、外部 IdP の秘密は各社の管理画面の値で入れ直せる。リンクは作り直し）。

### 9.4 復元

- 手順: サービス停止 → `sudo -u postgres pg_restore --clean --if-exists -d ltcs /var/backups/ltcs/ltcs-latest.dump` → `ltcs migrate --check` → 起動。表 1 つだけなら別の DB へ戻して取り出す。
- 確認: 第 1 段階は切替の前に 1 回、別の DB（`ltcs_restore_check`）へ戻して件数を確かめる。第 2 段階は毎週自動で同じことをして結果を記録する（推奨の要素）。

### 9.5 後で足せるもの（利用者が決めたとき）

| 足すもの | やり方 | 守れるようになるもの |
|---|---|---|
| 世代管理 | `LTCS_BACKUP_KEEP` を増やす（日付付きの名前で残し、古いものから消す。例: 毎日 14・毎週 8・大会ごと 1 年） | 気付くのが遅れた誤りから戻す |
| 別の場所への複製 | 別のホストから lt へ取りに行く（読み取り専用の受け口・`rrsync -ro`）。lt から複製を消せない | lt の故障・消失 |
| VM ごとのバックアップ | Proxmox の vzdump / PBS など | OS・設定ごと丸ごと戻す |
| 時点復元 | WAL アーカイブ（pgBackRest など） | 「消す直前」まで戻す |

## 10. 保持期間と自動削除（`ltcs purge`・毎日）

| データ | 削除の条件 |
|---|---|
| `sessions` | 失効・期限切れから 7 日 |
| `auth_flows` | 期限切れ |
| `recovery_tokens` | 使用済み・失効・期限切れから 30 日 |
| `device_sessions` | 期限切れから 1 日 |
| `tenant_memberships`（申請中） | 90 日で却下にする |
| `tenant_memberships`（却下） | 90 日で削除（参加禁止は残す） |
| `invites`・`guest_links` | 期限切れ・失効から 180 日（記録として残してから消す） |
| `guests` | 大会の終了または期限から 30 日（コメントは残り、表示名もそのまま。投稿者との結び付きだけ外れる） |
| `audit_logs` | 1 年。IP アドレスは 90 日で消す |
| `notifications`（第 2 段階） | 既読から 90 日・未読でも 180 日 |
| `push_subscriptions`（第 2 段階） | プッシュサービスが「無い」（404・410）と返したら即時。180 日使われなければ削除 |
| `comments`・`reactions` | 自動では消さない（大会の削除で消える） |
| バックアップのファイル | 定期は最新の 1 つ（置き換え）。手動は次のデプロイの成功後に手で消す（§9.2） |

## 11. 容量の見積り

コメント 1 件 約 1 KB として、年 10 万件で約 100 MB、索引を含めて 300 MB 程度。セッション・監査ログ・通知を含めても 1 GB に届かない見込み。ダンプは圧縮で DB の数分の 1（数 MB〜数十 MB）。当面は最新の 1 世代＋手動分なので、バックアップの容量は問題にならない。

## 12. 第 1 段階の実装（W11。2026-11-30）

**実装済み**: §9.1〜§9.2（バックアップ）・§10（掃除のタイマー）。§9.4 の復元の確認は切替の予行で行う（[10](10_migration_cutover.md) §3）。

| 置き場所 | 中身 |
|---|---|
| `deploy/ltcs-backup.sh` | バックアップ本体（bash。OS の `postgres` ユーザでピア認証）。定期・`--force`・`--label <名前>`。一時ファイル → `pg_restore --list` で確かめる → `mv` で置き換え。`flock` で重ねて動かさない（手動は 10 分まで待つ） |
| `deploy/ltcs-backup.service`・`.timer` | 毎時 5 分にスクリプトを起動（取るかどうかはスクリプトが決める）。`User=postgres`・`UMask=0027`・書けるのは置き場所だけ（`ReadWritePaths`）。`Persistent=true` |
| `deploy/ltcs-purge.service`・`.timer` | 毎日 4:30 ごろ（3 時のバックアップの後）に `ltcs purge` |
| `deploy/ltcs`（ラッパー） | `sudo ltcs backup [--label <名前>]` は `postgres` ユーザでスクリプトを動かす（`/etc/ltcs.env` の秘密は渡さない。`env -i`）。名前なしは `--force` |
| `deploy/ltcs-backup.env.example` | 設定（`/etc/ltcs-backup.env`）の例 |
| `deploy/backup-pull.example.md` | 別のホストから取りに行く受け口の設定例（`rrsync -ro`。§9.5。当面は使わない） |

決めたこと・明確にしたこと:

- **大会の開催中**（毎時も取る条件）: 公開中の大会で、開始〜終了の間（前後 1 時間を含む）。終了が無ければ開始の日、開始が無ければ終了の日（どちらも大会のタイムゾーンの日付）。**日時がどちらも無ければ、直近 1 時間にその大会のコメントがあること**（§9.2 の「日時が無ければ開催日」を、日付の分からない大会でも当日に毎時取れるようにした）。
- **名前なしの `ltcs backup`** は「最新のもの（`ltcs-latest.dump`）を今すぐ取り直す」。デプロイ・マイグレーションの前は `--label` を付けて、定期とは別に残す。
- **世代**（`LTCS_BACKUP_KEEP` が 2 以上）: 定期の分を `ltcs-<YYYYmmdd-HHMM>.dump` の名前でも残し（最新とハードリンクなので容量は増えない）、古いものから消す。手動の分は数に入れない（手で消す）。既定は 1（最新だけ。D-18）。
- **状態ファイル** `ltcs-backup.state`: 最後に成功した時刻・理由（`daily`・`event`・`forced`・`manual`）・ファイル名・バイト数（タブ区切り）。失敗は標準エラー（journal）と終了コード 1（systemd の単位が失敗になる）。使い方の誤りは 2。
- **監査ログ**: 成功したら `system.backup`（実行者は、定期は `system:backup`、手動は sudo した人。名前に使えない文字があれば `cli`）。記録に失敗してもバックアップは成功のまま（警告だけ）。
- **設定の置き場所**: バックアップの設定は `/etc/ltcs-backup.env`（秘密を含まない。無くてもよい）。`postgres` ユーザのプロセスに `/etc/ltcs.env`（マスターキー・DB のパスワード）を渡さないため、[02](02_architecture.md) §7 の「`LTCS_BACKUP_DIR` は `/etc/ltcs.env`」から変えた（ラッパーは両方を読む）。
- **グループ** `ltcs-backup` が無いときは、ファイルを所有者（postgres）だけが読める形で置き、その旨をログに出す（取りに行く受け口を使うときにグループを作る）。
- 試験: `test/ops/backup.test.js`（5 件。使い捨ての PostgreSQL に本物の `pg_dump` で取り、読めること・権限・状態ファイル・監査ログ・開催中の判定・手動・失敗時に前のファイルが残ること・世代を確かめる）。本番の `postgres` ユーザ・systemd のタイマーでの動作は、配置のとき（予行）に確かめる。

