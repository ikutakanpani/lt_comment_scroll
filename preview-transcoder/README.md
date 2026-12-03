# プレビュー変換（LT 一括プレビュー用）

LT の「一括プレビュー」（会場コントロール → 一括プレビュー）で見る小さい映像を作る常駐プログラムです。
**中継サーバ（LiveKit）と同じ機械**で、中継サーバごとに 1 つ動かします。仕様は [`doc/v2/07_media_servers.md`](../doc/v2/07_media_servers.md) §9（もとの設計は `doc/02_design/multiview_spec.md`）。

- LT に「いま変換する対象」を 2 秒ごとに聞きます（見ている人がいない間は、対象が空なので何もしません）。
- 対象のソース（画面共有・NanoKVM の元の映像）を LiveKit から受信して復号し、**480×270・10fps・約 200kbps** に縮めて、
  プレビュー用ルーム `lt-pv-<トラックの ID>` へ出し直します（トラック名＝ソースの識別子）。
- 配信側（発表者・NanoKVM）と視聴側（会場モニター・キオスク）には触れません。
- 持つ秘密は LT 用の**変換キー**（サービスキー）だけです（LiveKit の API Secret は不要）。変換キーで、LT はどの中継サーバの分の仕事かを見分けます。

## 必要なもの

- Node.js 20 以上（`@livekit/rtc-node` は同梱のネイティブ部品を使うので、ビルド環境は不要。x86_64 の glibc 系 Linux）
- LT 側: 中継サーバを台帳に登録し、その中継サーバの**変換キーを発行**する（下の 1）。LT の `/etc/ltcs.env` には書かない（v1 の `PREVIEW_SERVICE_KEY` は v2 では読まない）

## 導入（中継サーバの機械。特権操作を含みます）

```sh
# 1) LT 側: この中継サーバの変換キーを発行する（表示は 1 回だけ。発行し直すと前のキーは無効になる）
#    サーバ管理の画面（/sys →「中継サーバ」→「変換キーを発行」）か、LT のサーバで:
sudo ltcs media-server preview-key <中継サーバの名前>

# 2) （LT の再起動は要らない。キーは LT の DB にハッシュで保存される）

# 3) 中継サーバ側: プログラムを置く（このディレクトリを /opt/lt-preview-transcoder へ。node_modules は含めない）
sudo mkdir -p /opt/lt-preview-transcoder
sudo cp -r index.mjs selftest.mjs selftest-publisher.mjs src package.json package-lock.json /opt/lt-preview-transcoder/
cd /opt/lt-preview-transcoder && sudo npm ci --omit=dev

# 4) 設定ファイル（env.example を参考に）
sudo install -m 600 -o root -g root env.example /etc/lt-preview-transcoder.env
sudoedit /etc/lt-preview-transcoder.env     # LT_URL と PREVIEW_SERVICE_KEY（1 で発行した変換キー）を入れる

# 5) 常駐サービス
sudo install -m 644 preview-transcoder.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now preview-transcoder.service
journalctl -u preview-transcoder.service -f
```

正常なら `[preview] 起動しました（LT=…）` と出て、一括プレビューを開くと `変換を始めます` `＋ <ソース>` が出ます。
閉じて 30 秒ほどで `変換を止めました` になります。

## 自己診断（最初に一度。実際の映像を通して確かめる）

LiveKit サーバに試験用のルームを作り、**H.264 1080p の送出 → 変換 → 受信**を通して、復号できるか・フレームレート・CPU を測ります。
既存のルームには触れません。API キー／シークレットは、その中継サーバの LiveKit の設定（`livekit.yaml` の `keys`）のものを使います。

```sh
cd /opt/lt-preview-transcoder && sudo npm ci        # 自己診断は開発用の依存（livekit-server-sdk）も使う
LIVEKIT_URL=ws://127.0.0.1:7880 LIVEKIT_API_KEY=<key> LIVEKIT_API_SECRET=<secret> NODE_ENV=production node selftest.mjs
```

`自己診断 OK` と、`CPU: … %` が出れば成功です（CPU の数字が 1 本あたりの負荷の目安）。

## 設定（環境変数）

| 名前 | 必須 | 内容 |
|---|---|---|
| `LT_URL` | ○ | LT サーバの URL（例 `https://lt.example.com`） |
| `PREVIEW_SERVICE_KEY` | ○ | LT で発行した、この中継サーバの変換キー（32 文字以上・空白なし） |
| `LIVEKIT_URL_OVERRIDE` |  | LiveKit への接続先の差し替え。同じ機械の LiveKit なら `ws://127.0.0.1:7880`（外向きの wss を通さない） |
| `PREVIEW_CODEC` |  | 送出の符号化方式。`vp8`（既定）／`h264`／`vp9` |
| `HOST_METRICS` |  | `off` にすると、この機械の状態を LT へ報告しない（既定は報告する。下の「機械の状態の報告」） |
| `HOST_NET_IF` |  | ネットワークを数えるインターフェース（省くと、既定の経路を持つもの） |
| `NODE_ENV` |  | `production` にすると SDK のデバッグ出力が止まる（サービス定義で設定済み） |

変換後の大きさ・フレームレート・ビットレートは **LT 側**の設定（`PREVIEW_WIDTH` / `PREVIEW_HEIGHT` / `PREVIEW_FPS` / `PREVIEW_BITRATE`）で決まり、LT から伝えられます。

## 機械の状態の報告（LT のメトリクス画面）

LT に仕事を聞くたびに（2 秒ごと）、この機械の **CPU の使用率・メモリ・ネットワークの受信と送信**を一緒に送ります。
LT のサーバ管理 →「メトリクス」の、その中継サーバのカードに出ます（LT は直近 1 時間ぶんをメモリに持つだけで、保存はしません）。

- 読むのは `/proc`（`/proc/meminfo`・`/proc/net/dev`・`/proc/net/route`）と OS の CPU 時間だけです。追加の権限は要りません。
- ネットワークは、既定の経路を持つインターフェースを数えます。別のものにするときは `HOST_NET_IF`。
- 一括プレビューを使わない中継サーバでも、このプログラムを入れておけば報告されます（見ている人がいない間は変換をしません）。
- 送りたくないときは `HOST_METRICS=off`。
- LT の側が古い版でも害はありません（読まれないだけ）。

## 動きと、うまくいかないとき

| ログ | 意味 |
|---|---|
| `LT に接続できません` | LT へ届かない。60 秒続くと変換を全て止め、届くようになると再開する |
| `LT が変換キーを受け付けません` | `PREVIEW_SERVICE_KEY` が、LT で発行した変換キーと違う（発行し直すと前のキーは無効。入れ直す） |
| `LT の台帳で、この中継サーバが停止中です` | サーバ管理の画面で、その中継サーバの状態が「停止」になっている（「使用中」に戻すと再開する） |
| `送出先へ接続できません` / `… を受信できません` | LiveKit に届かない。`LIVEKIT_URL_OVERRIDE` と LiveKit の稼働を確かめる |
| `変換中 N 本・CPU …%` | 1 分ごとの状況（変換している間だけ） |

- サービスは `Restart=always`（設定の不足＝終了コード 78 のときは起動し直さない）、CPU は 4 コア中 2.5 コアまで（`CPUQuota=250%`。SFU の分を残す）。
- 止める: `sudo systemctl disable --now preview-transcoder.service`（一括プレビューは「映像を準備中…」のままになるだけで、配信には影響しません）。
