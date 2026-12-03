-- このファイルは doc/v2/05_database.md の DDL を抜き出したもの（仕様書が正）。
-- 適用済みのファイルは直さない。直すときは新しい番号のファイルを足し、仕様書も直す。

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

-- ========== トリガ（仕様書 §6）==========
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

-- ========== 行単位セキュリティと権限（仕様書 §5.2）==========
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
