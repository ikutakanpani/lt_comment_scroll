-- このファイルは doc/v2/05_database.md §4.8 の DDL を抜き出したもの（仕様書が正）。
-- 適用済みのファイルは直さない。直すときは新しい番号のファイルを足し、仕様書も直す。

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
