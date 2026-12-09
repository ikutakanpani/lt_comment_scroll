-- 演目の中継サーバは、いつもトラックの中継サーバ（選べるのはトラックまで）。仕様: doc/v2/07_media_servers.md §4
--   前の版では、演目ごとに中継サーバを選べた。トラックの中継サーバを変えても、演目は前のサーバに残ることがあった。
--   いまある演目を、トラックの中継サーバ（トラックの既定 → 大会の既定 → テナントの既定）へそろえる。終わった大会の演目も含む。
--   トラックの中継サーバが決まらない（テナントの既定も無い）演目は、そのまま。列は足さない（programs.media_server_id は残し、
--   以後は LT がトラックに合わせて書く）。
UPDATE programs p
   SET media_server_id = w.server
  FROM (
    SELECT p2.id,
           COALESCE(tr.default_media_server_id, e.default_media_server_id,
                    (SELECT tm.media_server_id FROM tenant_media_servers tm WHERE tm.tenant_id = p2.tenant_id AND tm.is_default)) AS server
      FROM programs p2
      JOIN tracks tr ON tr.id = p2.track_id
      JOIN events e ON e.id = p2.event_id
  ) w
 WHERE p.id = w.id AND w.server IS NOT NULL AND p.media_server_id <> w.server;
