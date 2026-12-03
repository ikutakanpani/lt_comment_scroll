-- このファイルは doc/v2/05_database.md §4.6 の DDL を抜き出したもの（仕様書が正）。
-- 適用済みのファイルは直さない。直すときは新しい番号のファイルを足し、仕様書も直す。

-- 発表者による題名・説明の編集（2026-11-30。04 §4.6）。
--   演目の上書き: NULL＝大会の設定に従う / true＝できる / false＝できない。
--   大会・テナントは settings の presenterEdit（大会は無ければテナントに従う。テナントは無ければできない）。
ALTER TABLE programs ADD COLUMN presenter_edit boolean;
