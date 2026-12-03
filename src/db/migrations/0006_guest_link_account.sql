-- このファイルは doc/v2/05_database.md §4.7 の DDL を抜き出したもの（仕様書が正）。
-- 適用済みのファイルは直さない。直すときは新しい番号のファイルを足し、仕様書も直す。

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
