# 機能2 WebRTC フォールバック配信 仕様書（WebCodecs H.264 パススルー / T2-Go）

> **v2 との関係**: この文書は v1（タグ `v1-final`）の記録として残します。v2 では [07_media_servers.md](../v2/07_media_servers.md)（v2 の中継サーバ（互換モードの受け口は §10・§15。中継サーバの台帳に持つ））に置き換わりました。仕様書群の入口は [doc/v2/](../v2/README.md)。

発表者端末の環境で **WebRTC/LiveKit への直接 publish が成立しない**場合（UDP 遮断・TURN 不在・
厳格な企業 FW 等）に、発表者ブラウザが **WebCodecs で H.264 にエンコード**したチャンクを **WSS
（TCP/443）で送出**し、VM1 上の **Go サイドカー**が LiveKit Go SDK の `NewLocalSampleTrack` +
`WriteSample` で **無変換（パススルー）のまま同じ LiveKit ルームへ publish** する経路を定義する。
視聴側（`/<slug>/stage/live` ほか）は一切変更しない。

- **方式**: T2-Go（低遅延最優先）。SFU まで **H.264 無変換**。LiveKit 公式がパススルー用に用意する
  正攻法で、サーバ側の再エンコードが無く理論上いちばん軽い。コストは「Go の小さな常駐サービスを
  1 本足す」こと。やることは明確: **WSS で H.264 チャンク受信 → WriteSample**。
- 対象バージョン: 実装予定は Go サイドカー（VM1・`cmd/fallback-sidecar/` 相当）/ `public/js/present.js`（発表者トグル）。
- 役割分担: **発表者端末は「H.264 チャンクの送出」だけ**を行う（エンコードはブラウザの WebCodecs）。
  サイドカーは**無変換でそのまま publish** する。視聴者は従来どおり LiveKit から subscribe する。

---

## 1. 背景と方針

- 現行（機能実装済み）: 発表者 `present.js` が `getDisplayMedia` を LiveKit へ WebRTC で直接 publish
  （[present.js](../../public/js/present.js)）。視聴者は LiveKit から subscribe（[live.js](../../public/js/live.js)）。
- 問題: 発表者ネットワークが WebRTC（UDP/ICE）を通さないと publish できず配信不能になる。
- 問題の核心: ブラウザの WebRTC publish は UDP/ICE 依存で、FW 環境で張れないことがある。
- **本機能の方針**: エンコードはブラウザの **WebCodecs** が担い（WebRTC スタックを使わない）、
  成果の **H.264 チャンクを WSS（TCP/443）で**サイドカーへ送る。サイドカーは **無変換**で
  LiveKit へ publish し、視聴経路を LiveKit に一本化する（視聴側二重実装なし）。サイドカーの
  WebRTC leg は VM1 内（SFU と同居）なのでループバック同然で確実に張れる。

```
通常時（機能既存）:
  [発表者ブラウザ] --WebRTC(H.264)--> [LiveKit SFU/VM1] --subscribe--> [視聴者]

フォールバック時（本機能・T2-Go）:
  [発表者ブラウザ/WebCodecs] --WSS(H.264 チャンク)--> [Go サイドカー/VM1] --WebRTC(H.264 無変換, ループバック)--> [LiveKit SFU/VM1] --subscribe--> [視聴者]
         H.264 エンコード          （TCP/443 で通る）      WriteSample でパススルー publish                （視聴側は無改修）
```

---

## 2. 発表者側（`present.js`）

### 2.1 トグル「WebRTC を使わない（低速・互換モード）」

- 発表者ページにチェックボックス/トグルを追加する。既定は **OFF（通常の WebRTC publish）**。
- ON のとき、配信開始で WebRTC publish の代わりに**フォールバック経路**を使う。
- 判断材料として、WebRTC publish に失敗した場合に「互換モードを試す」導線を出してもよい（任意）。

### 2.2 トークン取得（既存エンドポイントを流用・変更なし）

1. `POST /api/livekit/publish-token` に `{ roomId, presenterKey }`（現行と同一）。
2. 応答 `{ url, roomId, token, publishAudio }` を得る。`token` は
   room=`lt-<roomId>` / identity=`lt-present-<roomId>` の publish 権限付き JWT。

> フォールバックでもトークンは**発表者ブラウザが取得**し、サイドカーへ引き渡す。サイドカーに
> LiveKit API Secret は持たせない（LiveKit がトークンを検証する）。`presenter_key` の照合は
> 従来どおり `lt_comment_scroll` 内で完結する。

### 2.3 エンコードと送出（WebCodecs）

- `getDisplayMedia` の映像トラックを **`MediaStreamTrackProcessor`** で `VideoFrame` ストリーム化する。
- **`VideoEncoder`** を H.264 で構成し、各 `VideoFrame` をエンコードする。
  - コーデック例 `avc1.42E01F`（Baseline/Constrained）。`avc: { format: 'annexb' }` を指定し、
    **Annex-B（開始コード付き NAL）** で出力する（サイドカー/pion パケッタイザがそのまま扱える）。
  - `width/height/framerate/bitrate` は画質プリセット（[common.js](../../public/js/common.js) の
    `STREAM_QUALITY_PRESETS`）の値を使う。キーフレーム間隔は復帰性のため短め（例 `fps×2`）に、
    開始直後と定期的に `encode(frame, { keyFrame: true })` を混ぜる。
- `VideoEncoder` の出力コールバックで得た `EncodedVideoChunk` を **WSS のバイナリメッセージ**として
  送る（§3.2 のフレームヘッダ付き）。
- 音声はフォールバックでは**対象外**（映像のみ。スライド用途前提）。
- **ブラウザ要件**: `MediaStreamTrackProcessor` + `VideoEncoder`（WebCodecs）は **Chromium 系
  （Chrome/Edge）** が必要。非対応ブラウザではトグルを無効化し、理由を表示する。

### 2.4 停止・切替

- ブラウザの「共有を停止」・タブクローズ・WSS 切断で配信終了（`VideoEncoder` を close し WSS を
  閉じる→サイドカーが LiveKit から離脱）。
- 通常モードとフォールバックモードは**同時併用しない**（同一 identity のため後勝ち）。

---

## 3. 送出プロトコル（発表者ブラウザ → サイドカー）

### 3.1 接続

```
WSS <sidecar-base>/ingest
```

- `<sidecar-base>` は VM1 のサイドカーへ前段リバースプロキシで WSS 終端（例 `wss://webrtc.example.com/fb`）。
- 接続直後、**最初の 1 テキストメッセージ**で以下の JSON を送る（ハンドシェイク）:

  ```json
  { "url": "<LiveKit wss url>", "token": "<publish JWT>", "room": "lt-<roomId>",
    "codec": "h264", "width": 1280, "height": 720, "fps": 15 }
  ```

  - `token` / `room` / `url` は 2.2 の応答そのまま。
  - `codec` は `h264`（当面固定）。`width/height/fps` は適用した画質プリセット値（参考情報・
    LiveKit の RTP コーデック capability 設定に用いる）。
- ハンドシェイク後、サイドカーが LiveKit への join と track publish に成功したら
  テキストで `{"ok":true}` を返す。失敗時は `{"ok":false,"code":"..."}` を返して WSS を閉じる。

### 3.2 フレーム（H.264 チャンク）

- 以降、発表者は **バイナリメッセージ**で H.264 の `EncodedVideoChunk` を 1 つずつ送る。
- 各メッセージは **12 バイトのヘッダ + Annex-B ペイロード**:

  | オフセット | 長さ | 内容 |
  |-----------|------|------|
  | 0 | 1 | フラグ（bit0: 1=keyframe / 0=delta） |
  | 1 | 3 | 予約（0） |
  | 4 | 8 | タイムスタンプ（マイクロ秒・`EncodedVideoChunk.timestamp`、ビッグエンディアン） |
  | 12 | n | H.264 Annex-B バイト列（1 チャンク分の NAL） |

  - サイドカーは連続するタイムスタンプ差からサンプル `Duration` を算出して `WriteSample` する
    （最初のチャンクは既定 `1/fps` 秒）。
- チャンク上限（既定 **2 MiB/チャンク**、`FB_MAX_FRAME_BYTES`）超過は破棄し、警告テキストを返す。

### 3.3 終了

- 発表者が WSS を閉じる、または一定時間（既定 10s、`FB_IDLE_TIMEOUT`）フレーム無しで
  サイドカーが LiveKit から離脱し、WSS を閉じる。

---

## 4. Go サイドカー（VM1・LiveKit SFU と同居）

### 4.1 役割

1. `/ingest` の WSS を受け、ハンドシェイクで `token/room/url` と `codec/width/height/fps` を受け取る。
2. 受け取った `token` で LiveKit ルームへ **publisher として join**（identity は token 既定の
   `lt-present-<roomId>`）。VM1 内のため WebRTC leg はループバック同然で確実。
3. 受信 H.264 チャンクを **無変換のまま** LiveKit の映像トラックへ `WriteSample` で publish。
4. WSS 切断/アイドルで LiveKit から離脱。

### 4.2 パススルー publish（無変換・ffmpeg 不要）

- [LiveKit Go SDK](https://github.com/livekit/server-sdk-go)（`github.com/livekit/server-sdk-go/v2`）で:
  1. `lksdk.ConnectToRoomWithToken(url, token, ...)` でルームへ join。
  2. `track, _ := lksdk.NewLocalSampleTrack(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264})`
     を作成し、`room.LocalParticipant.PublishTrack(track, &lksdk.TrackPublicationOptions{ Source: ScreenShare })`。
  3. WSS で受けた各チャンク（§3.2）について
     `track.WriteSample(media.Sample{Data: annexb, Duration: dur}, nil)`。
     pion の H.264 パケッタイザが Annex-B を RTP 化するため、サーバ側の**再エンコードは発生しない**。
- サイドカーは**デコード/エンコードをしない**（CPU はほぼ WS I/O とパケッタイズのみ）。
- 期待フレームレートは通常配信と同等（WebCodecs 側の `fps` 次第）。`maxBitrate` 制御は
  ブラウザの `VideoEncoder` 設定側で行う（サイドカーはビットレートに関与しない）。

### 4.3 認可

- サイドカーは **LiveKit API Secret を保持しない**。発表者が持ち込んだ `token` を使って join する
  ため、不正な token は LiveKit 側で弾かれる。
- `room` とトークンの grant 整合は LiveKit が検証する。サイドカーはトークンの `video.room` と
  ハンドシェイクの `room` の一致を軽くチェックしてもよい（任意・多層防御）。

### 4.4 設定（環境変数）

| 変数 | 既定 | 意味 |
|------|------|------|
| `FB_LISTEN` | `:8090` | サイドカーの待受（前段 proxy から WSS 終端） |
| `FB_MAX_FRAME_BYTES` | `2097152` | 1 チャンク上限（超過は破棄） |
| `FB_IDLE_TIMEOUT` | `10s` | チャンク無しで離脱するまでの猶予 |

---

## 5. 前段リバースプロキシ

- `/fb`（または専用サブドメイン）→ サイドカー `FB_LISTEN` へ WSS を中継する。
  `Upgrade`/`Connection` ヘッダを透過し、`proxy_buffering off`、十分な read timeout を設定する。
- 既存の LiveKit/`lt_comment_scroll` の proxy 設定とは別 location として追加する。

---

## 6. 視聴側・制御側

- **無改修**。視聴者は従来どおり `view-token` → LiveKit subscribe。publisher が「実発表者 WebRTC」か
  「サイドカー再 publish」かは視聴側から区別不要（同一 room/identity のため）。
- LIVE 状態（webhook 由来）もサイドカーの track publish/unpublish で従来どおり遷移する。

---

## 7. 実装フェーズ（段階導入）

1. **サイドカー骨格**: WSS `/ingest`、ハンドシェイク、H.264 チャンク受信、ログのみ（LiveKit 未接続）。
2. **LiveKit publish**: token で join、`NewLocalSampleTrack`(H264) + `WriteSample` でパススルー publish。
3. **present.js トグル**: フォールバック送出（WebCodecs H.264→WSS）の実装と UI。
4. **前段 proxy / デプロイ**: VM1 に systemd でサイドカー常駐、proxy location 追加。
5. **検証**: UDP 遮断を模した環境で通常 publish 失敗 → フォールバックで視聴可を確認。

---

## 8. テストプログラムの要件（別セッションで実装・機能1と同様）

本仕様に対し、最低限次を検証する送出テストプログラムを作成できること。

1. **ハンドシェイク**: 有効な `token/room/url` でハンドシェイク → `{"ok":true}`。
2. **チャンク中継**: 既知の H.264 Annex-B チャンク列（先頭 keyframe）を §3.2 ヘッダ付きで送出 →
   LiveKit に映像トラックが publish され、視聴トークンで subscribe して受信できること。
3. **認可失敗**: 不正/期限切れ token → join 失敗で `{"ok":false}`＋切断。
4. **サイズ超過**: 上限超チャンク → 破棄され、配信は継続すること。
5. **アイドル離脱**: チャンク停止で `FB_IDLE_TIMEOUT` 後に LiveKit から離脱すること。

> 注意: 検証は本番大会とは別の検証用イベント／部屋（presenter_key）で行うこと。
