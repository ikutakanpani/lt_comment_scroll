#!/bin/bash
# LT Comment Scroll v2 — DB のバックアップ（pg_dump のファイル）。仕様: doc/v2/05_database.md §9・§12
#
#   OS の postgres ユーザ（ピア認証）で動かす。アプリ（ltcs ユーザ）には pg_dump の権限を持たせない。
#   - 定期（ltcs-backup.timer が毎時起動）: 毎日 LTCS_BACKUP_DAILY_HOUR 時（既定 3 時）の回と、大会の開催中の回だけ取り、
#     ltcs-latest.dump を置き換える。開催中 = 公開中の大会で、開始〜終了（前後 1 時間を含む）。終了が無ければ開始の日、
#     開始が無ければ終了の日（大会のタイムゾーン）。どちらも無ければ、直近 1 時間にコメントがあること。
#   - 手動（sudo ltcs backup --label <名前>）: ltcs-manual-<名前>-<YYYYmmdd-HHMM>.dump。定期とは別に残す
#     （次のデプロイの成功を確かめたら手で消す）。sudo ltcs backup（名前なし）は --force（最新のものを今すぐ取り直す）。
#   - 書き方: 一時ファイルに書き、pg_restore --list で読めることを確かめてから名前を置き換える（失敗したら前のファイルが残る）。
#   - 成功したら状態ファイル（ltcs-backup.state: 時刻・理由・ファイル名・バイト数をタブ区切り）を書き、監査ログ
#     （system.backup）に残す。失敗は標準エラー（journal）と終了コード 1。使い方の誤りは 2。
#   - 世代（LTCS_BACKUP_KEEP が 2 以上）: 定期の分を日付つきの名前（ltcs-<YYYYmmdd-HHMM>.dump。latest とハードリンク）でも
#     残し、古いものから消す。既定は 1（最新だけ。D-18）。
#
# 使い方: ltcs-backup.sh [--force] [--label <名前>]
# 設定（環境変数。ltcs-backup.service は /etc/ltcs-backup.env から読む。どれも省略できる）:
#   LTCS_BACKUP_DIR        置き場所（既定 /var/backups/ltcs。所有者 postgres・グループ ltcs-backup・2750（setgid）で作っておく）
#   LTCS_BACKUP_KEEP       定期の世代数（既定 1）
#   LTCS_BACKUP_DB         DB 名か接続 URI（既定 ltcs）
#   LTCS_BACKUP_GROUP      ファイルのグループ（既定 ltcs-backup。無ければ所有者だけが読める）
#   LTCS_BACKUP_DAILY_HOUR 毎日取る時（0〜23。既定 3）
#   LTCS_BACKUP_ACTOR      監査ログの実行者（ラッパーが sudo した人を渡す。無ければ system:backup）
set -euo pipefail

DIR="${LTCS_BACKUP_DIR:-/var/backups/ltcs}"
KEEP="${LTCS_BACKUP_KEEP:-1}"
DB="${LTCS_BACKUP_DB:-ltcs}"
GROUP="${LTCS_BACKUP_GROUP:-ltcs-backup}"
DAILY_HOUR="${LTCS_BACKUP_DAILY_HOUR:-3}"
ACTOR="${LTCS_BACKUP_ACTOR:-}"

log() { echo "[ltcs-backup] $*"; }
fail() { echo "[ltcs-backup] 失敗: $*" >&2; exit 1; }
usage() { echo "[ltcs-backup] $*" >&2; echo "使い方: ltcs-backup.sh [--force] [--label <名前>]" >&2; exit 2; }

force=0
label=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --force) force=1; shift ;;
    --label)
      [[ $# -ge 2 && -n "$2" ]] || usage "--label には名前が要ります"
      label="$2"
      shift 2
      ;;
    *) usage "知らない引数です: $1" ;;
  esac
done
[[ -z "$label" || "$label" =~ ^[A-Za-z0-9_-]{1,40}$ ]] || usage "名前は英数字・_・- の 1〜40 文字にしてください"
[[ "$KEEP" =~ ^[1-9][0-9]{0,3}$ ]] || usage "LTCS_BACKUP_KEEP は 1 以上の整数にしてください"
[[ "$DAILY_HOUR" =~ ^([0-9]|1[0-9]|2[0-3])$ ]] || usage "LTCS_BACKUP_DAILY_HOUR は 0〜23 にしてください"
if [[ -n "$ACTOR" && ! "$ACTOR" =~ ^[A-Za-z0-9._-]{1,64}$ ]]; then ACTOR="cli"; fi
[[ -d "$DIR" ]] || fail "置き場所がありません: ${DIR}（例: install -d -o postgres -g ${GROUP} -m 2750 ${DIR}）"

umask 027
psql_run() { psql -X -q -t -A -v ON_ERROR_STOP=1 -d "$DB" "$@"; }

# 同時に動かさない（手動は定期の終わりを待つ。10 分まで）
exec 9>"${DIR}/.ltcs-backup.lock"
flock -w 600 9 || fail "ほかのバックアップが終わりません"

# 大会の開催中か（postgres は RLS の外。05 §9.2）
ACTIVE_SQL="
SELECT count(*) FROM events e
 WHERE e.status = 'published' AND (
   (e.starts_at IS NOT NULL AND e.ends_at IS NOT NULL
      AND now() BETWEEN e.starts_at - interval '1 hour' AND e.ends_at + interval '1 hour')
   OR (e.starts_at IS NOT NULL AND e.ends_at IS NULL
      AND (now() AT TIME ZONE e.timezone)::date = (e.starts_at AT TIME ZONE e.timezone)::date)
   OR (e.starts_at IS NULL AND e.ends_at IS NOT NULL
      AND (now() AT TIME ZONE e.timezone)::date = (e.ends_at AT TIME ZONE e.timezone)::date)
   OR (e.starts_at IS NULL AND e.ends_at IS NULL
      AND EXISTS (SELECT 1 FROM comments c WHERE c.event_id = e.id AND c.created_at > now() - interval '1 hour'))
 );"

reason=""
if [[ -n "$label" ]]; then
  reason="manual"
elif [[ $force -eq 1 ]]; then
  reason="forced"
elif [[ $((10#$(date +%H))) -eq $DAILY_HOUR ]]; then
  reason="daily"
else
  active="$(psql_run -c "$ACTIVE_SQL")" || fail "大会の開催中かを確かめられません（DB: ${DB}）"
  if [[ "$active" =~ ^[0-9]+$ && "$active" -gt 0 ]]; then reason="event"; fi
fi
if [[ -z "$reason" ]]; then
  log "取りません（毎日 ${DAILY_HOUR} 時の回でも、大会の開催中でもありません）"
  exit 0
fi

stamp="$(date +%Y%m%d-%H%M)"
if [[ -n "$label" ]]; then
  name="ltcs-manual-${label}-${stamp}.dump"
else
  name="ltcs-latest.dump"
fi
final="${DIR}/${name}"
tmp="${final}.tmp"
cleanup() { rm -f -- "$tmp"; }
trap cleanup EXIT

pg_dump -Fc -d "$DB" -f "$tmp" || fail "pg_dump が失敗しました（前のファイルはそのまま）"
pg_restore --list "$tmp" >/dev/null || fail "書いたファイルを読めません（pg_restore --list）。前のファイルはそのまま"
chmod 0640 "$tmp"
if getent group "$GROUP" >/dev/null 2>&1; then
  # 置き場所の setgid（2750）でグループは付いている。付いていなければ付ける（postgres がそのグループに入っているときだけできる）
  if [[ "$(stat -c %G -- "$tmp")" != "$GROUP" ]]; then
    chgrp "$GROUP" "$tmp" || fail "グループを ${GROUP} にできません（置き場所を chmod 2750 にしてください）"
  fi
else
  log "グループ ${GROUP} がありません（所有者だけが読めます）"
fi
mv -f -- "$tmp" "$final"
trap - EXIT
bytes="$(stat -c %s "$final")"

# 世代（定期の分だけ）
if [[ -z "$label" && $KEEP -gt 1 ]]; then
  ln -f -- "$final" "${DIR}/ltcs-${stamp}.dump"
  find "$DIR" -maxdepth 1 -type f -name 'ltcs-[0-9]*.dump' -printf '%f\n' | sort -r | tail -n +"$((KEEP + 1))" |
    while IFS= read -r old; do rm -f -- "${DIR:?}/${old}"; done
fi

# 状態ファイル（最後に成功した時刻）
printf '%s\t%s\t%s\t%s\n' "$(date -Iseconds)" "$reason" "$name" "$bytes" > "${DIR}/ltcs-backup.state.tmp"
mv -f -- "${DIR}/ltcs-backup.state.tmp" "${DIR}/ltcs-backup.state"

# 監査ログ（失敗してもバックアップは成功のまま。表が無い・接続できないときは警告だけ）
actor_kind="system"
actor_label="backup"
if [[ -n "$ACTOR" ]]; then actor_kind="cli"; actor_label="$ACTOR"; fi
if ! psql_run -v kind="$actor_kind" -v label="$actor_label" -v reason="$reason" -v file="$name" -v bytes="$bytes" >/dev/null <<'SQL'
INSERT INTO audit_logs (actor_kind, actor_label, action, details)
VALUES (:'kind', :'label', 'system.backup',
        jsonb_build_object('reason', :'reason', 'file', :'file', 'bytes', (:'bytes')::bigint));
SQL
then
  echo "[ltcs-backup] 警告: 監査ログに残せませんでした（バックアップは取れています）" >&2
fi

log "取りました: ${final}（${bytes} バイト・理由 ${reason}）"
