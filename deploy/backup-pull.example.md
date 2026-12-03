# バックアップを別のホストから取りに行く（設定例）

仕様: [doc/v2/05_database.md](../doc/v2/05_database.md) §9.5（別の場所への複製）。**当面は使わない**（D-18: lt の中に最新の 1 世代）。
lt のディスクの故障・lt ごとの消失にも備えると決めたときに、この形で足す。

- lt からは送らない。**別のホストから lt へ取りに行く**（lt が乗っ取られても、複製を消されない）。
- lt 側は **読み取り専用**（`rrsync -ro`）で、バックアップの置き場所の中だけを見せる。シェルは開かない。

## lt 側（1 回だけ）

```bash
# 取りに行く専用のユーザ（ログインのパスワードなし）。バックアップのグループに入れて、ダンプ（0640）を読めるようにする
sudo useradd --system --create-home --shell /bin/bash --groups ltcs-backup ltcs-pull
sudo install -d -o ltcs-pull -g ltcs-pull -m 0700 /home/ltcs-pull/.ssh
# 取りに行くホストの公開鍵を、読み取り専用・置き場所の中だけに制限して登録する
#   rrsync の場所は `command -v rrsync` で確かめる（無ければ rsync のパッケージを入れる）
echo 'command="/usr/bin/rrsync -ro /var/backups/ltcs/",restrict ssh-ed25519 AAAA...（取りに行くホストの公開鍵） ltcs-pull@backup-host' \
  | sudo tee /home/ltcs-pull/.ssh/authorized_keys >/dev/null
sudo chown ltcs-pull:ltcs-pull /home/ltcs-pull/.ssh/authorized_keys
sudo chmod 0600 /home/ltcs-pull/.ssh/authorized_keys
```

## 取りに行くホスト側

```bash
# 取りに行く（パスは rrsync が見せる置き場所からの相対。作業中のファイルと鍵のファイルは除く）
rsync -a --exclude '*.tmp' --exclude '.ltcs-backup.lock' \
  -e 'ssh -i ~/.ssh/ltcs_pull' ltcs-pull@lt.example.internal:/ /srv/backup/ltcs/current/

# 世代はこちら側で持つ（例: 毎日 1 つを日付の名前で残し、30 日より古いものを消す）
cp --reflink=auto /srv/backup/ltcs/current/ltcs-latest.dump "/srv/backup/ltcs/daily/ltcs-$(date +%Y%m%d).dump"
find /srv/backup/ltcs/daily -name 'ltcs-*.dump' -mtime +30 -delete
```

- cron・systemd のタイマーで、lt の毎日 3 時の回（3:05 ごろに終わる）より後に動かす。
- 取りに行ったファイルが読めるかは `pg_restore --list <ファイル>` で確かめる。
- マスターキー（`LTCS_MASTER_KEY`）は、ダンプと**別の場所**に控える（同じ場所に置かない。§9.3）。
