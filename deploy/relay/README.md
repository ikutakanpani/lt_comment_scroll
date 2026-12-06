# 中継サーバ（LiveKit）を 1 台入れる手順の見本

LT の中継サーバを新しく 1 台入れたときの手順（2026-12-06。GPU を載せた 2 台目＝合成サーバを入れたときのもの。Ubuntu 26.04）。
構成の決まり（口・前段・TURN と、その理由）は [`doc/v2/07_media_servers.md`](../../doc/v2/07_media_servers.md) §20。LT とのつなぎ方そのものは [`doc/v2/13_setup.md`](../../doc/v2/13_setup.md) §9、サーバ合成は [`doc/v2/16_server_compose.md`](../../doc/v2/16_server_compose.md)。
特権の操作を含みます。`<…>` は自分の値に置き換えてください。

## 入れるもの

| もの | 置き場所 | 役割 |
|---|---|---|
| LiveKit サーバ | `/usr/local/bin/livekit-server`・`/etc/livekit/livekit.yaml`・`livekit-server.service` | 中継（専用のユーザ `livekit`） |
| 前段（caddy-l4） | `/usr/local/bin/caddy-l4`・`/etc/caddy-l4/caddy.yaml`（見本 [`caddy-l4.yaml.example`](caddy-l4.yaml.example)）・[`caddy-l4.service`](caddy-l4.service) | 443 の 1 つの口で、HTTPS（`wss://<ホスト名>` → LiveKit・互換モードの受け口）と TURN/TLS（→ LiveKit の内蔵 TURN）を受ける。証明書は自動取得。層 4 の部品を組み込んだ Caddy（配布の Caddy では TURN を振り分けられない） |
| 合成プログラム（GPU のある機械だけ） | `/opt/lt-stage-compositor`・`/etc/lt-stage-compositor.env`・`stage-compositor.service` | サーバ合成（[`stage-compositor/README.md`](../../stage-compositor/README.md)） |
| 縮小変換 | `/opt/lt-preview-transcoder`・`/etc/lt-preview-transcoder.env`・`preview-transcoder.service` | 一括プレビュー（[`preview-transcoder/README.md`](../../preview-transcoder/README.md)） |
| 互換モードの受け口（要るなら） | `/usr/local/bin/fallback-sidecar`・`/etc/fallback-sidecar.env`・`fallback-sidecar.service`（[`fallback-sidecar/`](fallback-sidecar/)） | 発表ページの互換モード（WebCodecs の H.264 を受けて、そのまま LiveKit へ出す。Go。`go build` で作る） |
| 小道具 | `/usr/local/sbin/ltcs-relay` | 鍵の表示・キーの設定・状態の確認 |
| 確かめ | [`turn443-check.py`](turn443-check.py)（外の機械で動かす。Python 3 だけ） | 443 で TURN が応えるか |

## 前提

- ホスト名（DNS の A レコードがこの機械を指していること）。
- 外から届く口: 80/tcp（https へ送るだけ）・443/tcp（wss と TURN/TLS）・7881/tcp（映像の予備）・50000〜60000/udp（映像）。7880・5349 は外へ開けない（07 §20.2）。
- 外へ出ていく通信: LT（HTTPS。Webhook・仕事の問い合わせ）、導入のときに GitHub・npm。
- サーバ合成を使うなら、NVIDIA のドライバ（`nvidia-smi` で GPU が見えること）。

## 手順

```sh
# 1) LiveKit（配布物は https://github.com/livekit/livekit/releases の livekit_<版>_linux_amd64.tar.gz。checksums.txt で確かめる）
sudo install -m 755 livekit-server /usr/local/bin/livekit-server
sudo useradd --system --no-create-home --shell /usr/sbin/nologin livekit
sudo install -d -m 750 -o root -g livekit /etc/livekit
sudo install -m 640 -o root -g livekit livekit.yaml.example /etc/livekit/livekit.yaml
sudoedit /etc/livekit/livekit.yaml          # node_ip・turn.domain（この中継サーバのホスト名）・keys（API Key と Secret を新しく作る）・webhook の LT のホスト名
sudo install -m 644 livekit-server.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now livekit-server

# 2) 前段（caddy-l4。443 で HTTPS と TURN/TLS の両方を受ける）
#    作る（Go と xcaddy が要る。別の機械で作って写してもよい。版は 1 台目の実物と同じ）:
#      xcaddy build v2.11.4 --with github.com/mholt/caddy-l4@v0.1.2 --with github.com/abiosoft/caddy-yaml --output caddy-l4
#    すでに動いている中継サーバがあれば、その /usr/local/bin/caddy-l4 を写してもよい（秘密は入っていない。sha256 を見比べる）
sudo install -m 755 caddy-l4 /usr/local/bin/caddy-l4
getent passwd caddy >/dev/null || sudo useradd --system --home-dir /var/lib/caddy --create-home --shell /usr/sbin/nologin caddy
sudo install -d -m 755 /etc/caddy-l4
sed 's/<ホスト名>/<この中継サーバのホスト名>/g' caddy-l4.yaml.example | sudo tee /etc/caddy-l4/caddy.yaml >/dev/null
#    互換モードの受け口を入れない機械では、caddy.yaml の「/fb/*」の組を消す
caddy-l4 validate --config /etc/caddy-l4/caddy.yaml --adapter yaml      # 「Valid configuration」
sudo install -m 644 caddy-l4.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl disable --now caddy 2>/dev/null || true                  # 配布の Caddy を入れてある機械だけ（80・443 を空ける。取得済みの証明書は、そのまま使われる）
sudo systemctl enable --now caddy-l4
#    互換モードの受け口は FB_LISTEN=127.0.0.1:8090（/etc/fallback-sidecar.env）で動かし、LT のサーバ管理の「互換モードの受け口」に
#    wss://<ホスト名>/fb/ingest を入れる（/ingest まで。発表ページは、この URL をそのまま送出先に使う）

# 3) 口を開ける（SSH の口を先に許可してあること）
sudo ufw allow 80/tcp && sudo ufw allow 443/tcp && sudo ufw allow 7881/tcp && sudo ufw allow 50000:60000/udp

# 4) Node.js（20.6 以上）と、合成プログラム・縮小変換（それぞれの README の「導入」）
sudo apt-get install -y nodejs
sudo apt-get install -y nvidia-modprobe      # 合成プログラムを入れる機械だけ（起動のたびに GPU のデバイスを用意する。stage-compositor.service が使う）
#    /opt のプログラムは、常駐の専用ユーザが読める権限にする: sudo chmod -R a+rX,go-w /opt/lt-stage-compositor /opt/lt-preview-transcoder

# 5) 小道具
sudo install -m 755 ltcs-relay /usr/local/sbin/ltcs-relay

# 6) GPU のある機械（合成サーバ）だけ: 運用の設定（doc/v2/07_media_servers.md §20.9）
#    カーネルと NVIDIA のドライバを自動更新から外す（自動で入ると、再起動まで GPU の符号化が使えなくなるおそれ。更新は手で: apt full-upgrade → reboot）
printf '%s\n' 'Unattended-Upgrade::Package-Blacklist {' '    "linux-image"; "linux-headers"; "linux-modules"; "linux-generic"; "linux-virtual";' '    "nvidia-"; "libnvidia-"; "xserver-xorg-video-nvidia";' '};' | sudo tee /etc/apt/apt.conf.d/51ltcs-relay-hold-kernel-gpu
#    GPU の常駐モードを有効にする（待機明けの最初の符号化の立ち上がりを速くする）
sudo install -d /etc/systemd/system/nvidia-persistenced.service.d
printf '[Service]\nExecStart=\nExecStart=/usr/bin/nvidia-persistenced --user nvidia-persistenced --persistence-mode --verbose\n' | sudo tee /etc/systemd/system/nvidia-persistenced.service.d/ltcs-persistence.conf
sudo systemctl daemon-reload && sudo systemctl restart nvidia-persistenced
```

## LT の側（サーバ管理の画面）

1. `sudo ltcs-relay show-livekit` で出る 接続 URL・API Key・API Secret を、「サーバ管理」→「中継サーバ」に登録する（「疎通確認」で確かめる）。
2. テナントに使わせる（「サーバ管理」→ テナントの「設定」）。
3. その中継サーバの「…」から「合成キーを発行」「変換キーを発行」（表示は 1 回だけ）。
4. 中継サーバの機械で `sudo ltcs-relay set-compose-key`・`sudo ltcs-relay set-preview-key`（貼り付けたキーは表示されない。入れると、それぞれのサービスが起動する）。
5. `sudo ltcs-relay status` で、入れたサービス（LiveKit・前段・合成プログラム・縮小変換・互換モードの受け口）が `active` になっていること。

サーバ合成にするトラックは、大会の管理でトラックの中継サーバをこのサーバにし、演目の中継サーバもこのサーバにする（NanoKVM を使うなら、ホームもこのサーバにする）。条件を満たしていなければ、トラックの行に理由が出る。

## 確かめ

決まりは [`doc/v2/07_media_servers.md`](../../doc/v2/07_media_servers.md) §20.6。

- 外の機械から `python3 turn443-check.py <ホスト名>` が「合格」（443 で TURN が応える）。
- `curl -s -o /dev/null -w '%{http_code}\n' https://<ホスト名>/rtc/validate` が 401（トークンなしで断られる＝口は生きている）。`https://<ホスト名>/` は 200（固定の「OK」）、`https://<ホスト名>/fb/healthz` は 200（互換モードの受け口を入れた機械）。
- 外の機械から実際に映像を送受信して、経路が UDP になること（TCP 7881・TURN に落ちていないこと）。
- 443 しか外へ出られない回線の端末（ブラウザ）で、映像が出ること（`chrome://webrtc-internals` の選ばれた候補が `relay`・`tls`）。Node の LiveKit クライアントでは確かめられない（07 §20.6 の 4）。
- 合成している間、`nvidia-smi --query-gpu=encoder.stats.sessionCount --format=csv` が合成中のトラックの数。

## 設定を変えたとき

- 前段: `sudo systemctl reload caddy-l4`（つながっている通信は切れない）。
- LiveKit: `sudo systemctl restart livekit-server`（その中継サーバの映像が、すべて数秒切れる。端末はつなぎ直す）。
