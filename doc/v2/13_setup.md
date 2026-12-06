# v2 構築手順（新しいサーバに入れる）

- status: approved
- updated: 2026-12-03（第 1 版）
- related: [02_architecture.md](02_architecture.md) §7（設定の一覧）、[03_accounts_auth.md](03_accounts_auth.md) §14・§15（CLI・最初の管理者）、[05_database.md](05_database.md) §5.1・§8・§9（ロール・接続・バックアップ）、[07_media_servers.md](07_media_servers.md)（中継サーバ）、[08_devices.md](08_devices.md)（デバイス）

何も無いサーバに LT Comment Scroll v2 を入れて、最初の管理者がログインできるところまでの手順。
`/opt` に直接置いて systemd で動かす形を書く（Docker Compose で動かす形は [README](../../README.md) の「Docker Compose で起動」）。
v1 から移すときは、§4 までを済ませてから [10_migration_cutover.md](10_migration_cutover.md) §3・§4。

**確かめた範囲**（2026-12-03）: §3〜§5 と §8 は、空の PostgreSQL 18.6 と Node.js 25 の上で、ここに書いたコマンドの順に通した
（ロールと DB の作成 → マイグレーション → テナント・中継サーバの登録 → 招待リンクからの登録 → 昇格 → 管理画面）。
OS のユーザ・systemd の単位・バックアップ（§2・§6）は、稼働中のサーバと同じ内容。Docker Compose の形は、まだ通していない。

## 1. 必要なもの

| もの | 条件 |
|---|---|
| サーバ | systemd のある Linux。稼働中の例は 4 vCPU・メモリ 2 GB・ディスク 16 GB（DB も同じサーバ。映像は中継サーバを通るので、ここには流れない） |
| Node.js | 22.12 以上。**`/usr/bin/node` にあること**（OS のパッケージなど、全員が読める場所。ホームの下の nvm は、サービスから見えない） |
| PostgreSQL | 18（16 以上で動く設計だが、確かめているのは 18）。同じサーバに置き、外には開けない |
| 前段のリバースプロキシ | TLS の終端と WebSocket の中継（§7）。**パスキーは HTTPS でしか使えない**（例外は `http://localhost` だけ） |
| 公開のホスト名 | 例 `lt.example.com`。後から変えると、登録済みのパスキーは使えなくなる（作り直し） |
| 中継サーバ（LiveKit） | 1 台以上（§9）。**演目は必ずどれかの中継サーバに割り当てる**ので、映像を使わない場合も、登録が無いと演目を作れない |

## 2. OS のユーザと、コードの配置

```bash
# アプリを動かす専用のユーザ（ログインしない）
sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin ltcs

# コードを /opt/lt_comment_scroll に置く（v2 の枝。所有者は root のまま＝アプリ自身は書き換えられない）
sudo git clone --branch v2 <このリポジトリの URL> /opt/lt_comment_scroll
cd /opt/lt_comment_scroll
sudo npm ci --omit=dev

# CLI のラッパー（sudo ltcs … で使う）
sudo install -m 755 -o root -g root deploy/ltcs /usr/local/bin/ltcs
```

- `npm ci` は、発表者モニター用の `@napi-rs/canvas`（任意。OS・CPU ごとの出来合いの部品）も入れる。入らなくても、ほかの機能は動く。
- 置き場所や node の場所を変えるときは、`deploy/ltcs.service` の `WorkingDirectory`・`ExecStart` と、`deploy/ltcs` の先頭の `APP_DIR`・`NODE`、`deploy/ltcs-backup.service` の `ExecStart` を合わせて直す。

## 3. DB（ロール 3 つと DB）

PostgreSQL を入れて起動しておく。新しく `initdb` するなら、ロケールは OS の更新で並び順が変わらない組み込みの `C.UTF-8` を勧める
（`initdb --locale-provider=builtin --builtin-locale=C.UTF-8 -E UTF8 --data-checksums`）。

```bash
# パスワードを 3 つ作る。接続の URL に埋め込むので、記号の入らない 16 進にする
#   （openssl rand -base64 は / が入ることがあり、URL として読めなくなる）
OWNER_PW=$(openssl rand -hex 24); APP_PW=$(openssl rand -hex 24); SYSTEM_PW=$(openssl rand -hex 24)

sudo -u postgres psql -v ON_ERROR_STOP=1 -v o="$OWNER_PW" -v a="$APP_PW" -v s="$SYSTEM_PW" <<'SQL'
CREATE ROLE ltcs_owner  LOGIN PASSWORD :'o';             -- 表の所有者。マイグレーションだけが使う
CREATE ROLE ltcs_app    LOGIN PASSWORD :'a';             -- ふだんの処理。行単位セキュリティの対象
CREATE ROLE ltcs_system LOGIN PASSWORD :'s' BYPASSRLS;   -- 認証・CLI・掃除など
CREATE DATABASE ltcs OWNER ltcs_owner ENCODING 'UTF8' TEMPLATE template0;
SQL
```

- アプリは TCP（`127.0.0.1:5432`）でパスワードを使ってつなぐ。`pg_hba.conf` の `host … 127.0.0.1/32` の行が `scram-sha-256` になっていることを確かめる
  （`trust` になっていたら直す。場所は `sudo -u postgres psql -c 'SHOW hba_file'`）。バックアップは OS の `postgres` ユーザのピア認証（`local … peer`）で取る。
- 接続は最大 19 本（アプリ 10・システム 4＋4・通知の待ち受け 1）。`max_connections` は 30 以上（既定の 100 のままでよい）。
- 3 つのパスワードは、次の §4 で設定に書いたら、パスワード管理ツールなどにも控える（シェルの変数は、作業が済んだら端末ごと閉じる）。

## 4. 設定（env）とマイグレーション

```bash
cd /opt/lt_comment_scroll

# アプリの設定（root:ltcs 0640。ひな形を置いてから書き換える）
sudo install -m 640 -o root -g ltcs deploy/ltcs.env.example /etc/ltcs.env
sudoedit /etc/ltcs.env

# 表の所有者の接続（root だけが読める。migrate だけが使い、Web のプロセスには渡さない）
sudo install -m 600 -o root -g root /dev/null /etc/ltcs-owner.env
sudoedit /etc/ltcs-owner.env
```

`/etc/ltcs.env` で必ず書き換えるもの（ほかは既定のままで動く。全部の一覧は [02](02_architecture.md) §7）:

| 項目 | 値 |
|---|---|
| `PUBLIC_ORIGIN` | 利用者が開く URL（例 `https://lt.example.com`。末尾に `/` やパスを付けない） |
| `WEBAUTHN_RP_ID` | そのホスト名（例 `lt.example.com`。消せば `PUBLIC_ORIGIN` のホスト名になる） |
| `DATABASE_URL` | `postgres://ltcs_app:<APP_PW>@127.0.0.1:5432/ltcs` |
| `DATABASE_SYSTEM_URL` | `postgres://ltcs_system:<SYSTEM_PW>@127.0.0.1:5432/ltcs` |
| `LTCS_MASTER_KEY` | `openssl rand -base64 32` の出力（こちらは URL に入れないので base64 でよい） |
| `PORT`・`TRUST_PROXY` | 待ち受けるポート（例の 8080。前段のプロキシの転送先と合わせる）と、前段のプロキシの数 |

`/etc/ltcs-owner.env` は 1 行だけ:

```
DATABASE_OWNER_URL=postgres://ltcs_owner:<OWNER_PW>@127.0.0.1:5432/ltcs
```

**`LTCS_MASTER_KEY` と DB のパスワードは、バックアップ（ダンプ）とは別の場所に必ず控える**。マスターキーを失うと、ダンプを戻しても、
中継サーバの Secret・招待やゲストのリンク・外部 SSO の秘密が読めない（[05](05_database.md) §9.3）。

```bash
sudo ltcs migrate            # 表を作る。「完了: 7 件を適用しました」
sudo ltcs migrate --check    # 「最新です（版 7）」
```

## 5. 起動

```bash
sudo cp deploy/ltcs.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ltcs

curl -s http://127.0.0.1:8080/healthz      # {"status":"ok","db":"ok"}
journalctl -u ltcs -n 20 --no-pager        # 「[ltcs] https://lt.example.com で受け付けています（ポート 8080）」
```

起動できないときは、journal に「`[ltcs] 起動できません: …`」と理由が出る（§11）。

## 6. 毎日の掃除とバックアップ

```bash
# 期限切れのデータの削除（毎日 4:30 ごろ）
sudo cp deploy/ltcs-purge.service deploy/ltcs-purge.timer /etc/systemd/system/

# バックアップ（毎日 3 時と、大会の開催中は毎時。最新の 1 つを /var/backups/ltcs/ltcs-latest.dump に置く）
sudo groupadd --system ltcs-backup
sudo install -d -o postgres -g ltcs-backup -m 2750 /var/backups/ltcs
sudo cp deploy/ltcs-backup.service deploy/ltcs-backup.timer /etc/systemd/system/

sudo systemctl daemon-reload
sudo systemctl enable --now ltcs-purge.timer ltcs-backup.timer

sudo ltcs backup             # 今すぐ 1 回取って、取れることを確かめる
sudo ltcs purge --dry-run    # 消す件数だけ出す
```

- 世代を残す・置き場所を変えるときは `/etc/ltcs-backup.env`（[`deploy/ltcs-backup.env.example`](../../deploy/ltcs-backup.env.example)）。
  別のホストへの複製は [`deploy/backup-pull.example.md`](../../deploy/backup-pull.example.md)。考え方と復元の手順は [05](05_database.md) §9。

## 7. 前段のリバースプロキシ

TLS の終端はここで行う（このリポジトリには含めない）。要るのは次の 3 つ。nginx の例は [README](../../README.md) の「前段のリバースプロキシ」。

- `https://<公開のホスト名>/` を、アプリの `http://127.0.0.1:<PORT>` へ転送する。
- **WebSocket を通す**（`Upgrade`・`Connection` のヘッダを中継する）。通っていないと、画面は開くがコメントが流れない。
- `X-Forwarded-For`・`X-Forwarded-Proto` を付ける。前段の数を `TRUST_PROXY` に合わせる（レート制限・監査ログの IP に使う）。

## 8. 最初の管理者

アカウントが 1 つも無い状態から、サーバ管理者を作る。コマンドはサーバで、登録はブラウザで行う。

```bash
# 1) テナント（団体）を作る
sudo ltcs tenant create --slug demo --name Demo

# 2) 1 回だけ使える招待リンクを出す（URL が表示される）
sudo ltcs invite create --tenant demo --approval auto --expires 1d --max-uses 1
```

3. 表示された URL をブラウザで開き、メールアドレスとニックネームを入れて「パスキーを作って登録」。

```bash
# 4) そのアカウントをサーバ管理者にし、テナント管理者にも指名する（<自分> は登録したメールアドレス）
sudo ltcs user promote <自分>
sudo ltcs tenant add-admin demo <自分>
```

5. 画面を開き直すと、左のメニューに「サーバ管理」（`/sys`）と「テナント管理」（`/t/demo/admin`）が出る（ログインし直さなくてよい）。
6. **自分のパスキーを、別の端末でもう 1 つ登録する**（「アカウント」→ パスキー）。サーバ管理者が全部のパスキーを失くしたときの回復は、サーバの CLI（`sudo ltcs user recovery-link <自分>`）だけ。
7. 「サーバ管理」→「サーバの設定」で、サイト名・利用規約・プライバシーポリシーを入れる（「ひな形を読み込む」で読み込み、【】の所を書き換えて保存）。
   入れるまで、規約のページは「まだ用意されていません」と出る。招待リンクを配る前に済ませる。

CLI の一覧は `sudo ltcs help`。管理画面の使い方は [利用マニュアル](../usersmanual/README.md) §5・§6。

## 9. 中継サーバ（LiveKit）をつなぐ

映像（発表者の画面共有・NanoKVM の HDMI）は LiveKit が中継する。LiveKit 自体の導入（TLS・TURN・ポートの開放）は、[07](07_media_servers.md) §20 の構成にする（手順と設定の見本は [`deploy/relay/`](../../deploy/relay/README.md)。細かい項目は LiveKit の公式の文書）。
LT とつなぐために要るのは次のこと。

| LiveKit の側 | 内容 |
|---|---|
| 接続 URL | 利用者のブラウザから届く `wss://…`（例 `wss://livekit.example.com`）。LT のサーバからは、同じホストの `https://…` で API を呼ぶ（別なら `--api-url` で指定） |
| API Key / Secret | LiveKit の設定（`keys`）に 1 組。LT はこれでトークンに署名する（Secret は LT の DB に暗号化して保存） |
| Webhook | 送り先を `https://<LT のホスト名>/api/livekit/webhook`、鍵をその API Key にする（配信の開始・終了を LT が知るのに使う） |

LiveKit の設定（`livekit.yaml`）の該当部分の例:

```yaml
keys:
  <API Key>: <API Secret>
webhook:
  api_key: <API Key>
  urls:
    - https://lt.example.com/api/livekit/webhook
```

LT の側（「サーバ管理」→「中継サーバ」の画面でも同じことができる）:

```bash
sudo ltcs media-server add --name SFU1 --url wss://livekit.example.com --api-key <API Key>   # Secret は入力を求められる（表示しない）
sudo ltcs media-server test SFU1                              # 「つながりました: …」
sudo ltcs media-server allow SFU1 --tenant demo --default     # テナントに使わせ、既定にする
```

- **`allow … --default` を忘れると、そのテナントでは演目を作れない**（「中継サーバが割り当てられていません」）。テナントを足すたびに行う（画面なら「サーバ管理」→ テナントの「設定」）。
- サーバ合成（会場の映像を GPU のある中継サーバで重ねて送る。[16](16_server_compose.md)）を使うなら、GPU（NVIDIA）を載せた中継サーバの機械に合成プログラムを入れる: [`stage-compositor/README.md`](../../stage-compositor/README.md)「本番（合成サーバ）での導入」（合成キーは `sudo ltcs media-server compose-key <名前>` か、サーバ管理の中継サーバの「…」から）。入れなくても、今までどおり端末で重ねて動く。
- 一括プレビュー（会場コントロール）を使うなら、中継サーバの機械に縮小変換を入れる: [`preview-transcoder/README.md`](../../preview-transcoder/README.md)（変換キーは `sudo ltcs media-server preview-key SFU1`）。入れなくても配信・視聴は動く。
- 縮小変換を入れると、その機械の CPU・メモリ・ネットワークも LT へ報告され、「サーバ管理」→「メトリクス」に出る（[07](07_media_servers.md) §18。入れていない中継サーバは、接続数だけ出る）。
- 互換モード（WebCodecs の送出を受ける別のプログラム）は、このリポジトリには含まない。受け口が無ければ `--fallback-url` は付けない（発表ページに切替が出ないだけ）。
- 2 台目以降の足し方と容量の目安は [07](07_media_servers.md) §13。

## 10. 動作の確認と、会場の機器

テナント管理の画面で大会と演目を作り、次を確かめる。

- [ ] 別の端末でゲスト参加リンク（または招待リンク）から入り、コメントが両方の画面に出る（出なければ §7 の WebSocket）
- [ ] 発表者に指名した人が、発表ページから画面共有を始めると、視聴の画面に映る
- [ ] 会場コントロールでオンエアを切り替えると、会場モニター（`…/tr/<トラック>/live`）が切り替わる
- [ ] `sudo ltcs backup` のあと、`/var/backups/ltcs/ltcs-latest.dump` ができている

会場の機器は、テナント管理の「デバイス」で登録してキーを発行する（[08](08_devices.md)）。

| 機器 | 手順 |
|---|---|
| キオスク（会場モニターのラズパイ） | 起動 URL は `https://<ホスト名>/kiosk#k=<デバイスキー>`。端末の作り方は [`deploy/kiosk/`](../../deploy/kiosk/)（デスクトップあり・X）か、[`../02_design/broadcast_platform/lt-raspi-kiosk-pi4-setup.md`](../02_design/broadcast_platform/lt-raspi-kiosk-pi4-setup.md)（Pi OS Lite・cage） |
| NanoKVM（HDMI の入力） | [08](08_devices.md) §8 |
| オーバーレイ送出（PIP） | [08](08_devices.md) §9 |
| 発表者モニター（IoT 液晶。任意） | `/etc/ltcs.env` に `IOT_SCREEN_URL` と `IOT_SCREEN_TOKEN` の両方を書いて再起動（[08](08_devices.md) §10） |

## 11. うまくいかないとき

| 症状・メッセージ | 原因と直し方 |
|---|---|
| `DATABASE_URL を URL として読めません`（古い版では `Invalid URL` とだけ出る） | DB のパスワードに `/` `?` `#` が入っている。16 進（`openssl rand -hex 24`）で作り直し、`ALTER ROLE … PASSWORD` と env の両方を直す |
| `password authentication failed for user "ltcs_…"` | env のパスワードが、ロールに設定したものと違う |
| `環境変数が足りません: …` | `/etc/ltcs.env` の必須の項目が空（§4 の表） |
| `DB に表がありません`／`DB の版が古いままです` | `sudo ltcs migrate` をしていない（更新のあとも同じ。§12） |
| `LTCS_MASTER_KEY は 32 バイトの乱数にしてください` | `openssl rand -base64 32` の出力を、そのまま 1 行で書く |
| `sudo ltcs …` で `/usr/bin/node` が無い・`ltcs` サービスが `status=203/EXEC` | Node.js が `/usr/bin/node` に無い（§1・§2 の最後の項） |
| 登録やログインで、パスキーの作成・確認が失敗する | 開いている URL が `PUBLIC_ORIGIN` と違う（ホスト名・`https`）。IP アドレスや `http://`（`localhost` を除く）では使えない |
| 画面は開くが、コメントが流れない・「切断（再接続中…）」のまま | 前段のプロキシが WebSocket を通していない（§7） |
| 演目を作ると「中継サーバが割り当てられていません」 | §9 の `media-server allow … --default` |
| `ltcs media-server test` が「つながりません」 | LT のサーバから LiveKit の `https://…` に届かない、または Key/Secret が違う |
| 発表しても、すぐには「配信中」にならない（1 分ほど遅れる） | LiveKit の Webhook が届いていない（送り先・鍵。§9）。届かなくても 1 分ごとの照合で直るので、journal に `[live] … と照合して補正しました` が毎回出るなら Webhook を疑う |

## 12. 更新（新しい版を入れる）

```bash
cd /opt/lt_comment_scroll
sudo ltcs backup --label before-update      # 手動のバックアップ（戻すときに使う。定期のものとは別に残る）
sudo git pull                               # または、新しい版のファイルを上書きで置く
sudo npm ci --omit=dev                      # package-lock.json が変わったときだけでよい
sudo ltcs migrate                           # 新しいマイグレーションがあれば適用（無ければ何もしない）
sudo systemctl restart ltcs
curl -s http://127.0.0.1:8080/healthz && journalctl -u ltcs -n 20 --no-pager
```

- マイグレーションは前へ進むだけ（戻しは無い）。戻すときは、サービスを止めてバックアップから復元する（[05](05_database.md) §9.4）。
- 新しいマイグレーションを適用する前に起動し直すと、「DB の版が古いままです」と出て起動しない（先に `sudo ltcs migrate`）。
- `deploy/` の単位やラッパーが変わった版では、`/etc/systemd/system/`・`/usr/local/bin/ltcs` も置き直す（§2・§5・§6）。
- 再起動の間（数秒）、開いている画面は「再接続中」になり、自動でつなぎ直す。大会の最中の更新は避ける。
- 開いたままの画面には「新しい版があります」と案内が出る。
- うまくいったら、手動のバックアップ（`/var/backups/ltcs/ltcs-manual-before-update-*.dump`）は消してよい。
