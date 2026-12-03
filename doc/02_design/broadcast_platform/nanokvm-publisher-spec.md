# NanoKVM LiveKit Publisher ファーム 構築仕様書(担当: 別エージェント)

> **v2 との関係**: この文書は v1（タグ `v1-final`）の記録として残します。v2 では [08_devices.md](../../v2/08_devices.md)（v2 のデバイス（NanoKVM は §8、ホームの中継サーバは 07 §5。機器の設定は v1 と同じ））に置き換わりました。仕様書群の入口は [doc/v2/](../../v2/README.md)。

- 作成日: 2026-08-24
- 状態: 設計確定 / **構築実施済み(別セッション, 2026-10-17 時点)**
- 親仕様: [`webrtc-broadcast-spec.md`](webrtc-broadcast-spec.md)(§1.1 配信元②, §7.5-(4), §12.2)。**本書と親仕様が食い違う場合は親仕様を正とし、差分を親仕様側へ反映してから着手すること。**
- トークン API 契約: [`livekit-core-mgmt-supplement.md`](livekit-core-mgmt-supplement.md)(VM2 の `POST /api/device/token`)。**本ファームはこの契約に従う。**
- 参考コード: `~/NanoKVM`(Sipeed 製 IP-KVM, RISC-V SG2002, GPL-3.0)。**流用元は GPL-3.0。派生物のライセンス表記を維持すること。**
- 必須指示: 本書の LiveKit Go SDK / pion のバージョン・API は 2026-01 時点の知識に基づく推定を含む。**構築開始前に必ず最新の公式ドキュメント(docs.livekit.io の Go SDK, github.com/livekit/server-sdk-go / client-sdk 相当)で API 名・シグネチャ・H.264 供給方法を確認すること。** 本セッションのモデル知識カットオフは 2025-01、実日付は 2026-08-24。

---

## 1. 目的

ブラウザ画面共有(getDisplayMedia)が正常動作しない配信元 PC を救済するための**代替経路**。配信元 PC の **HDMI 出力を NanoKVM で取り込み**、**ブラウザと同等の LiveKit publisher** として VM1(LiveKit SFU)へ H.264 を publish する専用ファームを作る。

LiveKit から見れば NanoKVM は**ブラウザと区別されない通常の participant**。したがって **LiveKit Ingress も WHIP も不要**、VM1 の §5 ポート表は不変(親仕様 §10 項目 5, §12.2)。

## 2. 参考コード(NanoKVM リポジトリ内の再利用可能資産)

NanoKVM は SD ブートのため**全面作り替え可**。フル KVM 機能(HID エミュレーション, ATX 制御, Web 端末, IPMI 等)は本用途に不要なら削ぎ、HDMI キャプチャ → H.264 → LiveKit publish に特化させる。

| 参照 | パス | 内容 |
|---|---|---|
| HDMI/H.264 取得 API | `server/common/kvm_vision.go` | CGO で `kvmv_read_img` を叩き H.264 NAL / MJPEG を取り出す。`ReadH264` は NAL を返し、戻り値 3=I フレーム(SPS+PPS+IDR)、4=P フレーム |
| pion パイプライン | `server/service/stream/webrtc/`(`client.go` の H264Payloader, `manager.go` の `ReadH264`→`media.Sample`, `track.go`) | 既存の H.264 → WebRTC track 供給の下地。LiveKit publish へ流用可能 |
| Direct/MJPEG 経路 | `server/service/stream/direct/`, `server/service/stream/mjpeg/` | 他出力方式(本用途では原則不要) |
| HW エンコーダ | `support/sg2002/additional/kvm/src/kvm_vision.cpp` | VENC による H.264 ハードウェアエンコード。**再エンコードしない**方針の根拠 |
| ビルド | `server/build.sh`(BoringCrypto + `dl_lib` RPATH の release 相当), `Makefile`, `scripts/package.sh`(`nanokvm_<version>.tar.gz`) | クロスツールチェーン。`.devcontainer/` も利用可(README 参照) |

> 注意(重要): 本エージェントは NanoKVM 既存コードの**解析・流用構造の把握**は行ってよいが、参考コードを「マルウェア的に改良/秘匿化」する目的の作業は行わないこと。本タスクは正規のファーム作り替えであり、GPL-3.0 のライセンス継承を守る。

## 3. 要件

### 3.1 メディア
- NanoKVM の **HW エンコード済み H.264 を再エンコードせず** LiveKit へ publish(SG2002 は 1080p、CPU/メモリが貧弱=256MB のため再エンコード非現実的)。
- コーデックは **H.264 に統一**(親仕様 §7.1)。SFU はトランスコードしないため、視聴者・下流 Bridge の双方が H.264 前提。
- **キーフレーム制御**: LiveKit/視聴者からの **PLI(Picture Loss Indication)** 受信時に IDR を要求できること。NanoKVM 側で GOP/IDR 挿入を制御(VENC 設定 or `ReadH264` の I フレーム要求)。publish 開始直後・新規 subscriber 参加時に IDR が出るようにする。
- 解像度/fps/bitrate は設定ファイル(§3.3)から与える。

### 3.2 LiveKit 接続
- **LiveKit Go SDK**(`server-sdk-go` のルーム参加 / track publish 相当)で participant として接続。H.264 サンプルの供給方法(`media.Sample` / SampleProvider 相当)は**最新 SDK ドキュメントで確認**。
- 接続先 URL・room・identity はトークンに含まれる/設定で与える(§3.3, §4)。
- 再接続・ICE 再ネゴシエーションに追従。切断時はトークン再取得(§4)して再参加。

### 3.3 設定(FAT32, 任意 PC で編集可)
SD カードの FAT32 領域に config を置き、任意の PC(Win/Mac)で編集できること。旧設計の「Bridge 宛先」は**不要**(NanoKVM は VM1 に直接接続)。

必須キー:
- `livekit_url`(例 `wss://live.example.com`)
- `token_endpoint`(VM2 の `POST /api/device/token` の URL, §4)
- `device_key`(デバイスキー。VM2 が短命 JWT に交換, §4)
- `room`(省略時は VM2 のデバイス→room 割当規約に従う, 親仕様 §12.8-3)
- `width` / `height` / `fps` / `bitrate_kbps`
- (任意)`identity` サフィックス, ログレベル

### 3.4 削減/専用化
- KVM の対話系(HID, ATX, Web 端末, IPMI, ファイルマウント)は不要なら削除しフットプリントとアタックサーフェスを縮小。
- OLED/LCD があれば「配信中/room/接続状態」の簡易表示に転用してよい(任意)。

### 3.5 ネットワーク接続(有線 / USB ホスト + USB WiFi ドングル)

対象機体は **オンボード WiFi 非搭載**。接続手段は以下から選択・併用する。**SDIO 接続 WiFi は本機体では非対応のため対象外**(既存ファームの SDIO WiFi 経路 = `S15kvmhwd` の SDIO ピン設定 + `WiFi_EN_Pin`, `S30wifi` の wlan0 は、SDIO モジュール前提。**流用するのは "wlan0 が上がった後" の部分のみ**)。

**(a) 有線 RJ45(既定・最も確実)**
- 追加作業なし。可能ならこれを一次経路とし、WiFi は敷設不可の現場向けの代替とする。

**(b) USB ホスト + USB WiFi ドングル(本命の追加要件)**

要件を 4 点に分解する:

1. **USB を恒久ホストモードに固定**
   - 既存の OTG ロール切替(`echo host > /proc/cviusb/otg_role`、dwc2 `4340000.usb`。参考: NanoKVM `kvmapp/system/init.d/S03usbdev` の `start_usb_host`)を利用し、**起動時から host に固定**する。publisher 専用機のため **HID ガジェット(ターゲットへのキー/マウス)は載せない**(OTG は単一ポートで host/device 排他。HID を捨てる代わりに USB ホストを得る)。
   - init から HID ガジェット構成(`S03usbhid`/`S03usbdev` の gadget 生成)を除去し、host 起動のみ残す。

2. **USB WiFi ドライバをカーネルに組み込む(最大の作業。in-tree/mac80211 系に限定)**
   - SG2002 のカーネル/rootfs に **cfg80211 + mac80211 + 対象ドングルのドライバ + 必要な firmware blob** をビルド時に組み込む(モジュール or ビルトイン)。
   - **選定方針: メインライン(in-tree)ドライバが存在し枯れているチップに限定**。独自 out-of-tree ドライバは避ける(カーネルバージョン追従で壊れやすいため)。推奨候補(**着手時に採用カーネルの対応状況を必ず確認**):
     | ドライバ | 代表チップ | firmware blob |
     |---|---|---|
     | `ath9k_htc` | AR9271 / AR7010 | 要(`htc_9271.fw` 等) |
     | `rt2800usb` | RT5370 / RT5372 | 不要(多くは内蔵) |
     | `mt7601u` / `mt76x0u` | MT7601U / MT7610U | 要 |
     | `rtl8xxxu` | RTL8188CU/8192CU/8188EU 系 | 一部要 |
     | `rtw88`(USB) | RTL8811AU/8821CU/8812AU | 要 |
   - `/lib/firmware/` に必要 blob を同梱すること。ドライバ選定=**入手可能なドングルのチップ実物**と付き合わせて確定(現物のチップ刻印/USB VID:PID を確認)。
   - 目標: ドングル挿入で **`wlan0` が生成される**こと。生成後は既存 `S30wifi` の接続処理を流用する((c) 参照)。

3. **電源(必要ならハード改造可)**
   - USB ホスト給電(VBUS)でドングルの消費電流を賄えるかは実機依存。**足りなければ VBUS/5V の別給電・Y 字給電・セルフパワー HUB 等のハード改造で対応してよい**(ユーザー了承済み)。
   - ホストモードで VBUS を供給する構成(OTG の VBUS 制御 GPIO 有無)を実機で確認し、供給できない場合は外部給電で補う。

4. **設定は FAT32 の既存機構を流用(そのまま使える)**
   - WiFi 認証情報は既存の **`/boot/wifi.ssid` / `/boot/wifi.pass`**(FAT32 ブート領域)を使用。起動時に `/etc/kvm/` へ取り込み `wpa_supplicant -i wlan0` で接続(参考: `S30wifi`)。固定 IP は `/boot/wifi.nodhcp` で DHCP 抑止(参考実装あり)。
   - **`wlan0` が USB ドングル由来で上がる前提**に修正する(SDIO 検出/`WiFi_EN` GPIO 依存部分は除去)。WiFi 有効判定フラグ `/etc/kvm/wifi_exist` に相当する扱いは本機では不要(publisher 専用のため接続可否は起動ログ/OLED で確認)。
   - §3.3 の FAT32 config に WiFi キー(`wifi_ssid` / `wifi_pass` / 任意 `wifi_static_ip`)を含めるか、既存の `wifi.ssid`/`wifi.pass` ファイル方式を踏襲するかは実装で統一する。

> 注意: 本節の目的は正規のネットワーク機能追加。既存 GPL-3.0 コードの解析・流用構造把握は可、秘匿化目的の改変は不可。

## 4. トークン取得(親仕様 §7.5-(4) / supplement の契約)

ヘッドレスのためブラウザログイン UI を持たない。**FAT32 の `device_key` を短命 JWT に交換**する。

- 呼び出し: `POST {token_endpoint}`、ヘッダ `X-Device-Key: <device_key>`(詳細は [`livekit-core-mgmt-supplement.md`](livekit-core-mgmt-supplement.md) を正とする)。
- 応答: `{ url, room, identity, token(canPublish JWT), expiresAt }`。
- grants は `roomJoin` + `canPublish`(subscribe 不要)。TTL は短め、`expiresAt` 前に再取得。失効/不正キーでは 401/403(受入 #15)。
- **LiveKit API secret は NanoKVM に置かない**(secret の所在は VM1 + VM2 のみ, 親仕様 §7.3)。

## 5. プレビュー
- NanoKVM 映像の確認は **VM1 を subscribe する通常のブラウザビューア**(オペレータ)で行う。NanoKVM 側に専用プレビュー経路は作らない(親仕様 §12.2)。

## 6. ポート
- VM1 のポート表(親仕様 §5)は不変。NanoKVM は**アウトバウンドのみ**: `token_endpoint`(HTTPS→VM2)、LiveKit シグナリング(WSS 443→VM1)、メディア(UDP 50000–50100 / フォールバック TURN-TLS 5349→VM1)。inbound 開放不要。

## 7. 受け入れテスト(親仕様 §12.7)
- **#11**: NanoKVM から publish → HDMI 入力が視聴者ブラウザに H.264 で到達。webrtc-internals / LiveKit 管理で participant として可視。
- **#12**: ブラウザ不調端末を HDMI→NanoKVM 経路へ切替えて配信継続できる。
- **#15**: 失効/不正な `device_key` では publish トークンが得られない(VM2 側と結合テスト)。
- 追加確認: 新規 subscriber 参加時に PLI→IDR で数秒以内に映像が出る / 再接続でトークン再取得して復帰する。
- **WiFi 追加確認(§3.5-b)**: USB ホスト固定 + ドングル挿入で `wlan0` が生成される / FAT32 の `wifi.ssid`・`wifi.pass` で AP に接続しトークン取得〜publish まで到達する / 有線を抜いても WiFi 単独で配信継続できる。

## 8. 成果物
- 専用ファームイメージ(SD ブート)と `scripts/package.sh` 相当の更新パッケージ。
- FAT32 config のサンプルとキー説明(任意 PC で編集する手順)。
- ライセンス: GPL-3.0 継承の表記。
- 検証記録(#11/#12/#15、PLI/IDR、再接続)。

## 9. ビルド / 書き込み / デバッグ手順

### 9.1 大前提: 2 層に分けて考える(最重要)

NanoKVM のファームは **2 層**あり、変更内容で担当が分かれる。

| 層 | 実体 | 本リポジトリ | 反映方法 |
|---|---|---|---|
| **アプリ層** | `/kvmapp`(Go サーバ = publisher 本体、`init.d` スクリプト、`libkvm.so`、web) | ✅ ビルド対象 | scp 差し替え / OTA / オフライン更新 |
| **ベースイメージ層** | カーネル・rootfs・buildroot・`.ko`・firmware | ❌ 対象外(**LicheeRV Nano SDK** 側) | **SD イメージを書き込み** |

- **§3.5(b) の USB WiFi 対応(USB ホスト化・USB WiFi ドライバ・cfg80211/mac80211・firmware blob)はベースイメージ層**。本リポジトリのパッケージだけでは実現できず、**LicheeRV Nano SDK でカーネル/rootfs を再ビルド → SD イメージ書込**が必要。
- LiveKit publisher の Go 実装・init スクレット・設定はアプリ層。

### 9.2 ビルド(アプリ層、Docker)

- 前提: Docker、**非 root**(`make check-root`)。web はホストに Node 22 / pnpm 11。
- ビルダーイメージ: `make builder-image`(RISC-V musl toolchain + Go[boringcrypto] + MaixCDK)。確認 `make check-image`、対話環境 `make shell`。
- 個別ターゲット:
  - `make app`(開発用 Go バイナリ) / **本番同等は `server/build.sh`**(BoringCrypto + RPATH `$ORIGIN/dl_lib`)。cross 設定: `GOARCH=riscv64`, `CC=riscv64-unknown-linux-musl-gcc`, `CGO_CFLAGS="-mcpu=c906fdv -march=rv64imafdcv0p7xthead ..."`。
  - `make support`(kvm_system, MaixCDK)
  - `make vision`(`libkvm.so` → `kvmapp/server/dl_lib`。ReadH264 等の映像ライブラリ)
  - `make web`(`web/dist`、ホスト pnpm)
- 一括リリース: `make release VERSION=x.y.z` → `build/release/nanokvm_<v>.tar.gz` + `latest.json`(sha512 は **base64**、tar はトップ 1 ディレクトリ `nanokvm_<v>/`)。
- **publisher 専用化の影響**: KVM 系 UI(web)・HID gadget・IPMI 等を削ぐ方針(§3.4)なので、`make web` / HID gadget / kvm_system の要否をこの機体に合わせて取捨。

### 9.3 書き込み / デプロイ

- **ベースイメージ(初回・カーネル/ドライバ変更時)**: LicheeRV Nano SDK で生成したイメージを microSD に `dd` / balenaEtcher で書込。**FAT32 ブート領域に config**(LiveKit URL・device_key・room・解像度/fps/bitrate、`wifi.ssid`/`wifi.pass`)を配置。§3.5 の USB ホスト化・WiFi ドライバはこの経路でのみ入る。
- **アプリ層(反復開発)**:
  - **dev scp**: `scp server/NanoKVM-Server root@<ip>:/kvmapp/server/` / `scp .../kvm_system ...:/kvmapp/kvm_system/` / `scp libkvm.so ...:/kvmapp/server/dl_lib/` の後 **`/etc/init.d/S95nanokvm restart`**。※起動時に `/kvmapp`→`/tmp` へコピーして `/tmp` から実行するため(参考: `S95nanokvm` の `start_services`)、置換後は必ず restart。
  - **OTA**: `latest.json` + tar を HTTP 配信 → 端末 updater(`server/service/application/`)が pull・sha512(base64)検証 → `install.go` が **`/kvmapp` を丸ごと置換**。
  - **オフライン更新**: web UI からパッケージ投入(`update_offline.go`)。
- **注意**: `install.go` は `/kvmapp` を wholesale 置換 → `kvm/` のランタイム状態(解像度等)がリセットされ、**init.d への独自改変も上書き**される。専用化した init は必ずパッケージ側に反映。

### 9.4 デバッグ

- **アクセス**: SSH root(`S50sshd`)。サービス制御 `/etc/init.d/S95nanokvm {start|stop|restart}`。稼働実体は `/tmp/server/NanoKVM-Server`・`/tmp/kvm_system/kvm_system`。
- **Go サーバ**: logrus。手動フォアグラウンド起動でログ観察・レベル引上げ。VI/VPSS(MMF)はサーバが保持するため停止順序に注意(`S95nanokvm` は先に `NanoKVM-Server` を INT → 後に `kvm_system`)。
- **映像ライブラリ**: `libkvm.so`(ReadH264)は `support/sg2002/kvm_vision_test` で単体確認可。
- **USB ホスト / WiFi(§3.5)**:
  - ホスト固定確認: `cat /proc/cviusb/otg_role`(=`host`)。PHY 再 bind: `4340000.usb` を dwc2 に unbind/bind(参考: `S03usbdev` の `restart_phy`)。
  - `dmesg | grep -i dwc2` / `lsusb` / `dmesg | grep -i <driver名>`(probe と firmware ロード)。
  - `ip link`(wlan0 出現) / `iw dev` / `wpa_cli -i wlan0 status` / `udhcpc` ログ / `ping`。
- **LiveKit publish**: 視聴側ブラウザ `chrome://webrtc-internals`(candidate・映像・PLI)、VM1 の LiveKit ログ、VM2 のトークン発行ログ。
- **web(必要時)**: `cd web && pnpm dev`(mock モード, port 3001。実機を指す手順は `web/README.md`)。
- **iptables 注意**: `S95nanokvm` が eth0 前提の 80/22 ACCEPT・:8000 DROP 等を入れる。publisher 機ではネットワーク経路(WiFi/有線)と**アウトバウンド(LiveKit=VM1 / トークン=VM2)を塞がない**ようルールを用途に合わせて見直す。
