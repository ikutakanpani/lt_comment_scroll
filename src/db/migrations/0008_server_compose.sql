-- サーバ合成（会場の映像をサーバで重ねて、完成した映像を送る）。仕様: doc/v2/16_server_compose.md §9
--   合成キー: 中継サーバごとに 1 つ。合成プログラム（stage-compositor）が LT に仕事を聞くためのキー。SHA-256 だけを保存する
--   （変換キー preview_key_hash と同じ扱い。ltcs_app からは読めない）。キーのある中継サーバが「合成サーバ」。
--   トラック・演目には列を足さない（設定は無い。条件は、既にある既定の中継サーバ・割当から決まる）。
ALTER TABLE media_servers ADD COLUMN compose_key_hash bytea UNIQUE;
