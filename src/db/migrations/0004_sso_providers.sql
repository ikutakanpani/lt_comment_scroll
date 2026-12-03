-- このファイルは doc/v2/05_database.md §4.5 の DDL を抜き出したもの（仕様書が正）。
-- 適用済みのファイルは直さない。直すときは新しい番号のファイルを足し、仕様書も直す。

-- 外部 SSO（2026-11-30。Google・GitHub。03 §9）。0002 の表は汎用 OIDC の形なので、IdP の種類の欄を足す。
--   kind: google・github は LT が窓口の URL を知っている。oidc は汎用（未実装）
ALTER TABLE identity_providers
  ADD COLUMN kind text NOT NULL DEFAULT 'oidc' CHECK (kind IN ('oidc','google','github'));
-- google・github はサーバ全体で 1 つずつ（slug も種類と同じ名前にする）
CREATE UNIQUE INDEX identity_providers_kind ON identity_providers(kind) WHERE kind <> 'oidc';
-- ログインのたびに引く
CREATE INDEX external_identities_user ON external_identities(user_id);
