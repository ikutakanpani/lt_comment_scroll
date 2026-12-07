# サーバ側の映像合成（合成プログラム）

会場ディスプレイの映像（演目の映像・カメラ割込み・演者 PIP・外部 PIP）を**サーバで重ねて**、端末へは完成した映像を 1 本だけ送るプログラムです。
流れるコメントとコメントの投影は、今までどおり端末で重ねます。

動かし方は 3 つあります（設定で決まります）。

| 動かし方 | 決まり方 | すること | 読むもの |
|---|---|---|---|
| **本番**（仕事を聞く） | `COMPOSE_KEY` がある | LT に「いま合成するトラック」を聞き、トラックごとに重ねて、LT が指定した部屋へ送出する | すぐ下の「本番（合成サーバ）での導入」。仕様は [`doc/v2/16_server_compose.md`](../doc/v2/16_server_compose.md) |
| 検証（キオスクとして追従） | `KIOSK_KEY` がある | 本番 LT にキオスクとしてつなぎ（読み取りだけ）、重ねて、試験用の中継サーバへ出す | 「検証」から下。仕様と確かめた記録は [`doc/v2/15_server_compose_test.md`](../doc/v2/15_server_compose_test.md) |
| 検証（試験用の映像） | どちらのキーも無い | 試験用の映像を重ねて、試験用の中継サーバへ出す（本番 LT につながない） | 同上 |

動かすのは NVIDIA の GPU（T4 など）を載せた Linux（x86_64・glibc）。GPU が無くても動きます（ソフトウェアで符号化。H.265 は送れません）。

## 本番（合成サーバ）での導入

合成サーバ（GPU を載せた中継サーバ）と**同じ機械**に置きます（縮小変換 `preview-transcoder` と同じ置き方）。特権の操作を含みます（運用する人が実行してください）。

- 必要なもの: NVIDIA のドライバ（`nvidia-smi` で GPU が見えること。`libnvidia-encode.so.1` があること）、Node.js 20.6 以上（`/usr/bin/node`。違う場所なら、ユニットの `ExecStart` を直す）、その機械の中継サーバ（LiveKit）、LT へ出ていく HTTPS。
- 持つ秘密は LT の**合成キー**だけです（中継サーバの API Secret は要りません。トークンは LT が出します）。
- 確認用ページ・試験用の中継サーバ・証明書は使いません（口を開ける必要もありません）。

```sh
# 1) LT 側: この中継サーバの合成キーを発行する（表示は 1 回だけ。発行し直すと前のキーは無効になる）
#    サーバ管理の画面（/sys →「中継サーバ」→「合成キーを発行」）か、LT のサーバで:
sudo ltcs media-server compose-key <中継サーバの名前>

# 2) 合成サーバ側: プログラムを置く（このディレクトリを /opt/lt-stage-compositor へ。node_modules は含めない）
sudo mkdir -p /opt/lt-stage-compositor
sudo cp -r index.mjs src package.json /opt/lt-stage-compositor/      # package-lock.json があれば、それも
cd /opt/lt-stage-compositor && sudo npm ci --omit=dev                 # package-lock.json が無いときは sudo npm install --omit=dev

# 3) 設定ファイル（env.example を参考に。「本番」の所だけでよい）
sudo install -m 600 -o root -g root env.example /etc/lt-stage-compositor.env
sudoedit /etc/lt-stage-compositor.env     # LT_URL・COMPOSE_KEY（1 で発行した合成キー）・LIVEKIT_LOCAL_URL=ws://127.0.0.1:7880

# 4) 常駐サービス
sudo install -m 644 stage-compositor.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now stage-compositor.service
journalctl -u stage-compositor.service -f
```

- 正常なら `起動しました（仕事を聞く・LT=…）` と出ます。合成トラックで演目をオンエアにすると `[大会 ／ トラック] 合成を始めました`・`出力 h264: 送り始めました` が出て、オンエアを外すと `合成を止めます` になります。1 分ごとに `状態: 合成中（1 トラック）…=30fps` の 1 行が出ます。
- 合成している間、`nvidia-smi --query-gpu=encoder.stats.sessionCount --format=csv` が合成中のトラックの数なら、GPU で符号化しています（0 ならソフトウェアの符号化。動きますが CPU を使います）。
- `LIVEKIT_LOCAL_URL` を書くと、同じ機械の中継サーバへは、LT が案内した URL の代わりにそこへつなぎます（外を回らない）。
- LT に届かない間は、最後に受け取った仕事のまま合成を続けます（`LT に届きません（…）。いまの合成は続けます`）。LT から仕事が無いと言われたら止めます。
- `合成キーが使えません` と出たら、キーを発行し直して `/etc/lt-stage-compositor.env` を直し、`sudo systemctl restart stage-compositor.service`。
- 設定が足りないとき（`設定が足りません: …`）は、起動し直しを繰り返さずに止まります。直してから `sudo systemctl restart stage-compositor.service`。
- 演目の映像（カメラ割込み中は演者映像）が、内容が変わっていないのに途切れたとき（発表者の回線断・中継サーバと切れた）は、黒にしないで**最後の絵を出し続けます**（`主の映像が途切れました。最後の絵を出し続けます` → 戻ると `主の映像が戻りました`。1 分ごとの記録には `止めた絵` と出る）。演目・入力ソースを替えた・割込みを解除した・発表者が自分で配信を止めたときは、残しません（[09](../doc/v2/09_portal_pwa.md) §7.17）。
- 自分で立ち直る仕組み（記録に出る文言）:
  - 符号化の子プロセスを止めて起動し直す: `符号化のプロセスが絵を受け取りません`（5 秒）・`…送出を始めません`（絵を渡しているのに 60 秒）・`…符号化していません`（送出中なのに 10 秒）。
  - プロセスごと終わって、systemd に起動し直してもらう: `仕事を聞く処理が 60 秒進んでいません`・`受け止めていない例外`／`受け止めていない失敗`（終了コード 1）。
  - メモリが 3 GB を越えたら、systemd がこのサービスを止めて起動し直す（ユニットの `MemoryMax`。ふつうは 0.3〜0.4 GB。同じ機械の中継サーバを守るため）。
- ユニット（`stage-compositor.service`）を新しくしたときは、置き直して `sudo systemctl daemon-reload` してから起動し直す。
- 止める: `sudo systemctl disable --now stage-compositor.service`（そのサーバのトラックは、自動で端末合成に戻ります。配信には影響しません）。
- 新しい版にする: 2) の `cp` と `npm ci` をやり直して `sudo systemctl restart stage-compositor.service`。

設定（`/etc/lt-stage-compositor.env`）:

| 名前 | 既定 | 内容 |
|---|---|---|
| `LT_URL` | （必須） | LT の URL |
| `COMPOSE_KEY` | （必須） | LT で発行した合成キー。これがあると本番の動かし方になる（`KIOSK_KEY` より優先） |
| `LIVEKIT_LOCAL_URL` | （空＝LT の案内のまま） | 同じ機械の中継サーバの URL（例 `ws://127.0.0.1:7880`） |
| `BITRATE_H264` | 6000000 | 出力のビットレート（bps）。コーデックは H.264 だけ |
| `OUTPUT_WIDTH`・`OUTPUT_HEIGHT`・`OUTPUT_FPS` | 1920・1080・30 | 出力の大きさ・fps |
| `DECODER`・`ENCODER`・`CAMERA_STANDBY` | `sw`・`auto`・1 | 下の「設定（`.env`）」と同じ |
| `FRAME_TRANSPORT` | `shm` | 重ね終えた絵を、符号化の子プロセスへ渡す方法。`shm`＝共有メモリ（`/dev/shm` のファイル。トラックごとに絵 4 枚分＝1080p で約 12 MB。作ってすぐ名前を消すので、`/dev/shm` には残らない）／`pipe`＝前からのパイプ。`/dev/shm` が使えないときは、1 行記録して自動でパイプになる（記録の `絵の受け渡し: …`）。[16](../doc/v2/16_server_compose.md) §13.7 |
| `GPU_METRICS` | `on` | この機械の GPU の状態（`nvidia-smi`: 使用率・符号化・復号・メモリ・温度・符号化の本数）を、仕事を聞くついでに LT へ報告する（LT のサーバ管理 →「メトリクス」に出る。[07](../doc/v2/07_media_servers.md) §18.5）。`off` で止める。`nvidia-smi` が無ければ何もしない |

# 検証

ここから下は、検証のときの動かし方（キオスクとして追従・試験用の映像）です。

- **検証用**です。本番の LT・中継サーバには入れません。
- 本番 LT には**キオスクとして**つなぎます（読み取りだけ）。本番 LT・中継サーバの変更は要りません。

## 中身

| もの | 役割 |
|---|---|
| `index.mjs`・`src/` | 合成プログラム（本番 LT に追従 → 中継サーバから受信 → 重ねる → 試験用の中継サーバへ送出）と、確認用ページの口（HTTPS）。本番の動かし方は `src/jobs.mjs` |
| `stage-compositor.service`・`env.example` | 本番の常駐（systemd）と、設定の見本 |
| `public/` | 確認用ページ（完成映像＋流れるコメント＋数字） |
| `src/encoder-worker.mjs` | 符号化と送出だけの子プロセス（復号はソフトウェア・符号化は GPU、にするために分けてある） |
| `selftest.mjs` | 自己診断（合成で増える遅延を測る。本番には触れない） |
| `scripts/setup.sh` | 用意（Node.js・依存・試験用の LiveKit・証明書・`.env`）。**特権は要らない**（すべてこのディレクトリの中） |
| `scripts/install-units.sh` | 常駐にする（`systemctl --user`） |
| `scripts/make-cert.sh` | 証明書の作り直し |

## 必要なもの

- NVIDIA のドライバ（`libnvidia-encode.so.1`・`libnvcuvid.so.1`・`libcuda.so.1` があること。`nvidia-smi` で GPU が見えること）
- 外へ出ていく通信（本番 LT の HTTPS、中継サーバの WebRTC、導入のときに nodejs.org・registry.npmjs.org・github.com）
- LAN の端末から届く口: **TCP 8443**（確認用ページ）・**UDP 7882**（映像）・**TCP 7881**（UDP が通らないときの映像）
- LT の `public/`（流れるコメントの部品を読む。既定は 1 つ上の `../public`。リポジトリごと置けばそのまま）

## 導入

```sh
# 1) 置く（リポジトリごと。例: ~/ltcs-compose）。stage-compositor/ と public/ が要る
cd ~/ltcs-compose/stage-compositor

# 2) 用意（特権なし）。LAN の IP は自動で見つける（違うときは引数で渡す）
scripts/setup.sh            # または scripts/setup.sh 192.0.2.10

# 3) 自己診断（試験用の中継サーバを一時的に動かして測る。本番には触れない）
livekit/livekit-server --config livekit/livekit.yaml >/tmp/lk-selftest.log 2>&1 &
node/bin/node --env-file=.env selftest.mjs --codecs h264 --seconds 60     # Node.js を自分で入れているなら node --env-file=…
kill %1
```

自己診断は「そのまま受ける（中継 1 回）」と「合成を通して受ける」の遅延を並べて出します。差が、合成で増える遅延です。
`GPU …: 符号化の本数 1` のように出れば、NVENC が使われています。

- つないだ直後は遅延が大きく、数分かけて下がります（受ける側の待ち時間の自動調整）。「5 秒ごとの中央値」で推移が見えます。
- `--mix split`（既定。復号はソフトウェア・符号化は GPU）／`--mix hw`（復号も GPU）／`--mix sw`（どちらもソフトウェア）で比べられます。
- H.265 を測るときは `--codecs h264,h265 --recv hw`（ソフトウェアの H.265 の復号器が無いため、受ける側を GPU にする）。

### まず試験用の映像で見る（本番 LT につながない）

`.env` の `KIOSK_KEY` が空の間は、本番 LT につながずに、試験用の映像（動く帯・左上に時刻の印・演者 PIP・外部 PIP つき）を重ねて出します。
この状態で起動（下の「起動」）すれば、確認用ページ・証明書・端末ごとのコーデックの対応を、本番に触れずに確かめられます。

### 本番 LT の側（画面の操作だけ）

1. テナント管理 →「デバイス」→ 追加（種別: **キオスク**。名前は「合成の検証」など）
2. 「キーを発行」（表示は 1 回だけ）
3. そのキオスクを、大会の**トラックへ割り当てる**（演目固定の割当には対応していません）
4. テストサーバの `.env` に書く:

```sh
LT_URL=https://<本番 LT のホスト名>
KIOSK_KEY=<発行したキー>
```

やめるときは、テナント管理でそのキオスクを無効にする（または削除する）だけです。

### 起動

```sh
# 常駐（ログアウトの後も動かすには、一度だけ特権で: sudo loginctl enable-linger "$USER"）
scripts/install-units.sh
journalctl --user -u ltcs-compose -f

# 止める・外す
systemctl --user disable --now ltcs-compose ltcs-compose-livekit
```

手動で動かすなら、`livekit/livekit-server --config livekit/livekit.yaml` と `node --env-file=.env index.mjs` を別々の端末で。

### 口を開ける（ファイアウォールを使っているとき。特権）

```sh
sudo ufw status                 # inactive なら何もしなくてよい
sudo ufw allow 8443/tcp
sudo ufw allow 7882/udp
sudo ufw allow 7881/tcp
```

## 見る

`https://<テストサーバの IP>:8443/?k=<合言葉>`（合言葉は `.env` の `PAGE_KEY`。`scripts/setup.sh` の最後にも出ます）

| 付けるもの | 意味 |
|---|---|
| `&codec=h265` | はじめに選ぶコーデック |
| `&auto=3` | 流れるコメントを自動で流す（毎秒 1・3・10） |
| `&clean=1` | 数字を出さない（会場モニターと同じ見え方。映像のダブルクリックで数字を出す） |

- 数字の「この端末」の行に、受けているコーデック・復号器（ハードウェアかどうか）・受信の待ち時間・止まった回数が出ます。
- 「受けられる」の行は、その端末のブラウザが受けられるコーデックです（H.265 が無い端末は H.265 を選んでも映りません）。

### 証明書

自己署名なので、はじめに警告が出ます。

- **PC**: 警告を承知で進めば見られます。
- **iPhone・ラズパイ**: このテスト用の認証局を端末に入れて信頼させるのが確実です。認証局の証明書は `https://<IP>:8443/ca.crt`（`certs/ca.crt` と同じ）。
  - iPhone: Safari で開いてプロファイルを入れる → 設定 → 一般 → 情報 → 証明書信頼設定 で有効にする。
  - ラズパイ（Chromium）: `certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n "LT compose test CA" -i ca.crt`
- テストが済んだら、端末から認証局を外してください。`certs/ca.key` は外へ出さないでください（この鍵で作った証明書を、認証局を入れた端末が信じます）。

## 設定（`.env`）

| 名前 | 既定 | 内容 |
|---|---|---|
| `LT_URL` | （必須） | 本番 LT の URL |
| `COMPOSE_KEY`・`LIVEKIT_LOCAL_URL` | （空） | 本番の動かし方（上の「本番（合成サーバ）での導入」）。検証では空のまま |
| `KIOSK_KEY` | （空＝試験用の映像） | キオスクのキー。空の間は本番 LT につながない |
| `LT_ORIGIN` | `LT_URL` と同じ | LT の公開 URL が `LT_URL` と違うときだけ |
| `LIVEKIT_URL`・`LIVEKIT_API_KEY`・`LIVEKIT_API_SECRET` | `setup.sh` が作る | 試験用の中継サーバ |
| `OUTPUT_CODECS` | `h264,h265` | 送るコーデック（`h264`・`h265`・`av1`・`vp9`・`vp8`。並べた数だけ同時に符号化する） |
| `OUTPUT_WIDTH`・`OUTPUT_HEIGHT`・`OUTPUT_FPS` | 1920・1080・30 | 出力の大きさ・fps |
| `BITRATE_H264` ほか | 6M・4M（h265）・3M（av1）・4M（vp9） | ビットレート（bps） |
| `HTTPS_PORT` | 8443 | 確認用ページの口 |
| `PAGE_KEY` | `setup.sh` が作る | 確認用ページの合言葉 |
| `DECODER` | `sw` | 復号。`sw`＝ソフトウェア（遅延が小さい）／`gpu`＝NVDEC（T4 で測ると 1 回あたり 50 ms ほど遅い） |
| `ENCODER` | `auto` | 符号化。`auto`＝GPU があれば NVENC・無ければソフトウェア／`sw`＝ソフトウェア（H.265 は送れない） |

T4 は AV1 の符号化ができないので、`av1` は CPU での符号化になります（重い）。H.265 を受けられるのは Chrome 136 以降（ハードウェアの復号器がある機械）と Safari で、ラズパイ 4B の Chromium と Firefox は受けられません。

## 秘密

`.env`（キオスクのキー・試験用の中継サーバのキー・合言葉）、`livekit/livekit.yaml`、`certs/*.key` は、利用者だけが読める権限（600）で作ります。Git には入れません（`.gitignore`）。記録にキー・トークンは出しません。
本番の `/etc/lt-stage-compositor.env`（合成キー）は root だけが読める権限（600）で置きます。

## 片付け

```sh
systemctl --user disable --now ltcs-compose ltcs-compose-livekit
rm ~/.config/systemd/user/ltcs-compose*.service && systemctl --user daemon-reload
rm -rf ~/ltcs-compose
```

本番 LT のキオスク（合成の検証）も削除してください。
