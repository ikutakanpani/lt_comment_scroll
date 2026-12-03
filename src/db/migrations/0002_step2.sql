-- このファイルは doc/v2/05_database.md の DDL を抜き出したもの（仕様書が正）。
-- 適用済みのファイルは直さない。直すときは新しい番号のファイルを足し、仕様書も直す。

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
