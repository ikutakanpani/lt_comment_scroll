# WebRTC 片方向映像配信システム 構築仕様書

> **v2 との関係**: この文書は v1（タグ `v1-final`）の記録として残します。v2 では [07_media_servers.md](../../v2/07_media_servers.md)（v2 の中継サーバ）に置き換わりました。仕様書群の入口は [doc/v2/](../../v2/README.md)。

- 作成日: 2026-08-23
- 状態: 設計確定 / **VM1(LiveKit コア)構築済(2026-09-13, webrtc.example.com)** / **配信管理機能は LT アプリ(lt.example.com)に統合・稼働中**(旧 VM2 / controller.webrtc.example.com は 2026-10-27 廃止) / **NanoKVM(配信元 publisher)構築済(別セッション)**
- 用語注記: 本書で「配信管理サーバ」「VM2」と記した論理ロール(トークン発行・RoomService 呼び出し・Webhook 受信・マトリクススイッチャー)は、**現在すべて LT アプリ(lt.example.com)が担う**。独立した VM2 / controller.webrtc.example.com は存在しない(2026-10-27 廃止)。以降の「配信管理サーバ」はこの LT アプリと読み替えること。実装の詳細(エンドポイント・DB・nginx 等)は LT アプリ側の仕様を正とし、本書 §7.5/§7.6/§12 は設計意図として残す。
- 改訂: 2026-08-24 — 配信元に **NanoKVM(HDMI キャプチャ機)** を追加し、既存 LT コメントシステム(lt_comment_scroll)への **下流 Bridge 中継** と **多 VM 構成** を反映(§12 で拡張)。当初は配信元をブラウザのみと想定していたが、ブラウザ画面共有が不調な端末を HDMI 経由で救済する当初要件を本系に統合した。
- 改訂: 2026-09-13 — VM1 を webrtc.example.com に構築(LiveKit 1.13.6 + Caddy、内蔵 TURN turn.example.com:5349)。**本 VM は転送量課金が発生しない**ため、配信画質を固定値から**可変(720p/3Mbps〜1080p/8Mbps、既定 1080p/6Mbps)へ拡張**し、画質優先(`degradationPreference: maintain-resolution` + `contentHint`)を導入。§6(帯域/転送量)・§7.1(エンコード)を更新。
- 改訂: 2026-09-14b — TCP443のみ/HTTPプロキシ環境の実地検証で `could not establish pc connection` が発生。原因は**プロキシが `webrtc.*` は許可するが `turn.*` を不許可**(=TURN リレー候補が生成されない)ため。対策として **TURN をシグナリングと同一ホスト `webrtc.*` に集約**(caddy-l4 で TLS 終端後に先頭バイトで STUN/HTTP を分岐)。あわせて caddy-l4 の内部 dial を `localhost`→`127.0.0.1` に固定(`::1` 起因の間欠 502 回避)。§2.1・§3.2・§5・§7.4・§8 を更新。`turn.*` SNI はレガシー残置。**実地結果**: ポートフィルタ型 TCP443 環境は集約後**成功**(§8-3b 合格)。一方 **Zscaler ZIA 等 SSL インスペクション型クラウドプロキシは対象外**(443 を復号検査し STUN を落とすため TURN/TLS 不可、サーバ側で回避不能 → §8-3c)。
- 改訂: 2026-09-14c — 検証完了を受け、レガシー `turn.example.com` の SNI 経路・証明書自動取得を**廃止**し、`webrtc.example.com` **単一ホスト**構成に確定(他 SNI は無ルートで遮断)。caddy-l4 は `webrtc.*` のみ ACME 管理。旧構成は `/etc/caddy-l4/caddy.yaml.bak.<ts>` から復旧可。§2.1・§3.2・§5(ネットワーク/DNS)・OPERATOR_NOTES を更新。DNS の `turn.*` A レコードは未使用(削除可・残置無害)。**Zscaler は §8-3c で対象外確定。** あわせて**日本国内のみの地域制限ファイアウォール**を実装(視聴者向け 443/7881/50000-50100 を JP IP に限定、SSH/ACME は除外。ipset+ufw、月次自動更新、再起動安全。§5 参照)。
- 改訂: 2026-10-17 — 運用方針の確定により 3 点を反映。(a) **マトリクススイッチャー(視聴側ルーム切替)を VM2 に追加**(入力=LiveKit ルーム、出力=名前付き視聴チャンネル、ルーティング表は VM2、SSE で視聴者へ切替を push、ビューアがダブルバッファで無瞬断切替)。新 §7.6 を追加し §7.2/§12.5 を更新。実験的に試みた VM1 側 program-bus(配信スイッチャー=metadata 切替/再 publish)は画質破綻のため**完全撤去**し、VM1 は純中継に徹する。(b) **下流 Bridge(VM3)/lt_comment_scroll 中継を本系から削除**(§1.1・§7.5-(4)・§12 の該当節・受入 #13/#14・`bridge-vm3-spec.md` を廃止)。(c) **NanoKVM 配信元 publisher は別セッションで構築済**(§12.2、`nanokvm-publisher-spec.md`)。
- 改訂: 2026-10-27 — **VM2(配信管理サーバ / controller.webrtc.example.com)を廃止**し、その全ロール(トークン発行・RoomService 呼び出し・Webhook 受信・マトリクススイッチャー/演目切替)を **LT アプリ(lt.example.com)へ統合**。livekit.yaml の webhook を `https://lt.example.com/api/livekit/webhook` 一本に変更(死んでいた controller URL を除去。イベント毎に約40秒のリトライ遅延が出ていた)。§1・§7.4/§7.5/§7.6・§12 の「VM2」記述を LT アプリ読み替えに更新。本書の VM2 実装詳細は設計意図として残置(実装の正は LT アプリ側)。
- 改訂: 2026-10-27 — VM1 の**静的ページ(index/publish/watch .html)を廃止**(視聴/配信 UI は LT アプリへ移行済)。caddy-l4 の web ルートは `file_server` を撤去し、疎通確認用に**一律 200「OK」を返す `static_response`** に変更(`/rtc`・`/twirp` のプロキシは不変)。旧ファイルは `/srv/_retired-livekit-pages.<ts>` へ退避、設定 backup は `caddy.yaml.bak.<ts>`。§4・§5・§7.1/§7.2・OPERATOR_NOTES を更新。
- 改訂: 2026-10-27 — 地域制限フェンスに **Zscaler egress 許可リスト**を追加(視聴/メディアポート 443/7881/50000-50100 のみ、IPv4 の `zscaler4` を OR 追加、SSH は jp4 のみ据置)。公開 CENR から `/usr/local/bin/zscaler-geo-build.sh` でビルド(約 587 CIDR)、`zscaler-geo-refresh.timer` で月次更新、`/etc/ipset.conf` 永続化。**ただし必要条件であって十分条件ではない**: 先方が `webrtc.example.com` を SSL インスペクション除外していない Zscaler テナントは依然 §8-3c のとおり不可。§5・OPERATOR_NOTES を更新。
- 改訂: 2026-10-28 — **WebRTC 系ポート(443/7881/50000-50100)の地域制限を解除**(利用者要望)。現在フェンス対象は **SSH(jp4/jp6 のみ)だけ**。理由: 海外/VPN/社内プロキシ経由で送信元が JP 外になる配信者/視聴者が 443 で DROP され、WSS シグナリングすら張れなかった(実例: ある発表者の接続が、サーバ全ユニットの journal に痕跡ゼロ=アプリ到達前に FW 遮断、443 DROP カウンタ計上を確認)。実装: before.rules/before6.rules の JP-GEO ブロックから 443/7881/50000-50100 の 3 行を削除(backup `before.rules.bak.<ts>`、SSH 行のみ残置)→`ufw reload`。`zscaler4` ipset と `zscaler-geo-refresh.timer` は残存するが**参照する DROP 行が無く FW 的に無効(無害)**。再フェンス化はバックアップから当該行を復元。注意: 443 開放後も Zscaler SSL インスペクション型は TURN/TLS で別途失敗し得る(§8-3c 不変)。§5・OPERATOR_NOTES を更新。
- 改訂: 2026-10-28(2) — **Zscaler egress 許可リストを完全撤去**(利用者要望)。前項で WebRTC ポートを全世界開放したため許可リストは無意味化。`zscaler-geo-refresh.timer`/`.service`・`/usr/local/bin/zscaler-geo-build.sh` を削除、ipset `zscaler4` を destroy、`/etc/ipset.conf` から zscaler4 の 588 行除去(backup あり)。残る地域制限は **SSH(SSH のポート)の jp4/jp6 のみ**。あわせて不要プロセス棚卸しを実施し、2026-10-17 に撤去した VM1 program-bus を tail し続けていた孤児 `journalctl -u vm1-program-bus -f`(14 日間稼働)を除去。failed unit なし、LISTEN は caddy-l4/livekit-server/sshd/systemd-resolved(ローカル)のみで異常なし。§5・OPERATOR_NOTES を更新。
- 本書の位置づけ: 設計セッションでの決定事項を、構築担当セッション(Claude)へ引き継ぐための仕様書。設計判断の背景も含む。§1〜§11 は LiveKit コア(VM1)、§12 は全体系(VM1 + 配信管理=LT アプリ[旧 VM2] + NanoKVM)。
- 構築担当への必須指示: 本書の設定キー名・ポート番号は 2026-08 時点の LiveKit 公式ドキュメントに基づく。**構築開始前に必ず最新の公式ドキュメント(docs.livekit.io)で設定キーとバージョン差分を確認すること。**

---

## 1. 目的と要件

### 1.1 機能要件

| 項目 | 内容 |
|---|---|
| 配信形態 | 片方向映像配信(1 配信者 → 視聴者、映像+音声) |
| 規模 | 視聴者 最大 10 人(同時) |
| 配信クライアント | ①ブラウザ(getUserMedia / getDisplayMedia) ②**NanoKVM(HDMI キャプチャ機、LiveKit SDK で publish)**。②はブラウザ画面共有が不調な配信元 PC の代替経路(§12.2) |
| 視聴クライアント | ブラウザのみ。アプリインストール不要 |
| 認証 | 必須。URL を知っているだけでは視聴・配信できないこと。ユーザー認証・グループ管理は**配信管理サーバ(= LT アプリ lt.example.com に統合済)**が担い、本システム(VM1)はトークン検証のみ行う(§7.5)。※視聴の例外として、管理者が発行する**視聴キー付き公開 URL**(§7.6)がある |

### 1.2 非機能要件

| 項目 | 内容 |
|---|---|
| 送信側負荷 | **最重要。** 上りストリーム 1 本・エンコード 1 回に固定。視聴者数に比例して増えないこと |
| 視聴者ネットワーク耐性 | 公衆 Wi-Fi(AP isolation)、CGN、UDP 遮断ネットワークからでも視聴可能なこと |
| 遅延 | WebRTC 相当(サブ秒)。HLS 等への変換は行わない |
| 運用規模 | 単一 VM、個人運用。冗長化不要 |

---

## 2. アーキテクチャ(決定事項)

### 2.1 方式: 単一 VM 上の SFU 構成

```
                        ┌─────────── 単一VM ───────────┐
配信者ブラウザ ──1本──▶ │  SFU (LiveKit)               │ ──最大10本──▶ 視聴者ブラウザ ×N
   (上り1本のみ)        │   ├─ シグナリング(WSS)       │   (通常: 直接UDP 50000-50100)
                        │   ├─ 内蔵TURN (TLSフォールバック)│   (UDP遮断: ICE/TCP 7881)
                        │   └─ トークン認証(JWT)       │ ‥‥破線経路‥‥▶ TCP443のみ許可の視聴者
                        │  caddy-l4 (443 L4 多重化)     │   (TURN/TLS turns:webrtc.*:443 経由)
                        └──────────────────────────────┘
```
視聴者→SFU の経路は 3 段フォールバック(ICE が自動選択): ①UDP直接(50000-50100) → ②ICE/TCP(7881) → ③TURN/TLS(`webrtc.*`:443、TCP443のみ許可NW/プロキシ環境向け。2026-09-14 実装、2026-09-14b でシグナリングと同一ホストへ集約、2026-09-14c でレガシー `turn.*` 経路を廃止し `webrtc.*` 単一に確定)。

### 2.2 設計判断の背景(経緯サマリ)

1. **フルメッシュ(P2P で 1→10)を不採用とした理由**: 送信側が視聴者ごとに PeerConnection・エンコード・上り帯域を消費し、負荷が 10 倍になるため。非機能要件 1.2 に反する。
2. **SFU 採用により NAT 越え問題がほぼ消える**: SFU 自体が WebRTC のピアとなり、全クライアントは「グローバル到達可能なサーバー」とだけ ICE を張る。クライアント間の NAT 越え(ホールパンチング、AP isolation、ヘアピン NAT)は構成上発生しない。
3. **TURN は常用ではなくフォールバック専用**: 通常経路はクライアント↔SFU の直接 UDP。TURN が使われるのは視聴者側ネットワークが UDP を遮断している場合のみで、その場合も TURN/TLS(tcp)→ 同一 VM 内で SFU へ届くため追加インフラ・追加ホップは実質ゼロ。
4. **coturn の個別構築は不要**: 当初 coturn 同居を検討したが、採用 SFU(LiveKit)が TURN サーバーを内蔵しており、視聴クライアントへの TURN 情報配布もシグナリング経由で自動化されるため、内蔵 TURN を採用。※SFU を mediasoup 等に変更する場合のみ coturn が必要(§9 代替案参照)。
5. **認可は配信管理サーバへ外出し**: LiveKit はユーザーもグループも保持せず、管理サーバが署名した JWT の grants に従って動くだけ。トークン発行は署名処理のみで LiveKit への通信を伴わないため、接続経路上に両サーバ間の同期的依存が存在しない(§7.5)。

---

## 3. 推奨ソフトウェア構成

### 3.1 OS

**Ubuntu Server 24.04 LTS (amd64/arm64)**

- 選定理由: LTS(2029 年まで標準サポート)、LiveKit / Docker / Caddy いずれも一次サポート対象、情報量が最多。
- 代替: Debian 12/13 でも可(構築手順はほぼ共通)。

### 3.2 ソフトウェア一覧

| 役割 | 採用 | 備考 |
|---|---|---|
| SFU + シグナリング + TURN | **LiveKit(OSS, self-hosted)** v1.13.6 | 単一 Go バイナリ。シグナリング(WSS)・トークン認証(JWT)・TURN 内蔵。TURN は `external_tls: true`(TLS は caddy-l4 が終端) |
| リバースプロキシ / TLS / L4 | **Caddy(カスタムビルド, layer4 プラグイン)** v2.11.4 | 443/tcp を L4 で占有。SNI `webrtc.*` を TLS 終端後、**先頭バイトで振り分け**(STUN=0x00–0x3F→TURN 127.0.0.1:5349 / HTTP='G'等≥0x41→内部HTTP 127.0.0.1:8080, /rtc・/twirp→7880。**静的ページ配信は 2026-10-27 廃止、web ルートは一律 200「OK」の疎通応答のみ**)。**`webrtc.*` 単一ホスト**(2026-09-14c にレガシー `turn.*` SNI 経路/証明書を廃止。他 SNI は無ルートで遮断)。Let's Encrypt 自動更新(`webrtc.*`)。**apt 版では layer4 を積めないため xcaddy でカスタムビルド**(更新は `/usr/local/bin/rebuild-caddy-l4.sh`、数ヶ月に1回想定) |
| トークン発行 | livekit-cli(`lk token create`)または数十行の発行 API | 10 人規模なら CLI で事前発行し URL 配布で十分。§7.3 参照 |
| プロセス管理 | **systemd(バイナリ直置き, 採用)** | livekit-server / caddy-l4 を systemd 管理。Docker は不採用 |
| ファイアウォール | ufw + クラウド側 SG | §5 のポート表に従う |

- LiveKit 選定理由: (a) TURN 内蔵で構成部品が最少 (b) `use_external_ip` により 1:1 NAT 環境(AWS 等)に一次対応 (c) クライアント JS SDK(livekit-client)が成熟しており視聴/配信ページの実装量が小さい (d) 認証がトークンベースで要件 1.1 を満たす。
- Redis は**不要**(単一ノードかつ Egress/Ingress 未使用のため)。録画(Egress)を将来追加する場合のみ必要。

---

## 4. VM 要件(プロバイダ未定 — 選定条件)

VM プロバイダは未決。以下を**必須条件**として選定すること。

1. **グローバル IP が NIC 直付け、または「ポート変換を伴わない 1:1 NAT」であること**(AWS の EIP はこれに該当し、採用可)。共有 IP・ポート変換型 NAT(NAT Gateway 配下のみ、等)しか提供されない環境は**不可**。
2. 任意の UDP ポートレンジをインバウンド開放できること(SG/FW で §5 の表を実現できること)。
3. 下り転送量の課金体系を事前確認すること(§6.2 の試算を使用)。

推奨スペック: **2 vCPU / 4 GB RAM / 20 GB ディスク**(SFU はコーデック処理を行わない転送装置のため CPU 要求は低い。ボトルネックは回線帯域)。

### 4.1 1:1 NAT 環境(AWS 等)での必須設定

- 現象: LiveKit は NIC を見て ICE 候補を作るため、放置するとプライベート IP(例: 172.31.x.x)を広告し、**シグナリングは成立するのに映像だけ届かない**という故障になる。本構成の最頻出故障パターン。
- 対策: `rtc.use_external_ip: true` を設定(STUN による自己アドレス検出)。
- Elastic IP を固定割り当てし(stop/start で変わる自動割当 IP は不可)、DNS A レコードをそこへ向けること。

---

## 5. ネットワーク / ポート設計

| ポート | プロトコル | 用途 | 待受 |
|---|---|---|---|
| 80/tcp | HTTP | ACME(証明書取得)→ 443 リダイレクト | caddy-l4 |
| 443/tcp | HTTPS/WSS + TURN/TLS | **L4 多重化**。`webrtc.*` を TLS 終端後、先頭バイトで Web/WSS(→内部HTTP :8080→7880)と TURN/TLS(→内蔵TURN 127.0.0.1:5349 平文)へ振り分け。`webrtc.*` 単一(レガシー `turn.*` 経路は 2026-09-14c 廃止) | caddy-l4 |
| 7881/tcp | ICE/TCP | UDP 不可時の直接 TCP フォールバック | LiveKit |
| 50000–50100/udp | SRTP | WebRTC メディア本体(通常経路)。既定は 50000–60000 だが 10 人規模のため絞る | LiveKit |
| 3478/udp | TURN/UDP | (任意)有効化する場合のみ | LiveKit 内蔵 TURN |
| SSH 用のポート/tcp（22 以外に変更） | SSH | 管理。鍵認証のみ(password 無効)。**日本 IP 限定**(2026-09-14c、国外 egress はロックアウト注意) | sshd |

- 上記以外は全閉塞。ufw とクラウド SG の**両方**に同じ表を適用。
- **地域制限(2026-09-14c 実装 → 2026-10-28 に WebRTC 系を解除)**: **現在のフェンス対象は SSH のポートのみ**(jp4/jp6)。視聴/メディアポート **443/7881/50000–50100 は全世界開放**(2026-10-28 利用者要望、理由は冒頭改訂履歴参照=非 JP egress の配信者/視聴者が 443 で DROP され WSS が張れなかった)。以下は SSH フェンスの実装詳細であり、かつては 443/7881/50000-50100 にも同じ仕組みが適用されていた(before.rules/before6.rules の該当 3 行を削除済、backup から復元可能)。〔旧記述〕**SSH のポート・443/tcp・7881/tcp・50000–50100/udp** を**日本の送信元 IP のみ許可**。実装は `ipset`(hash:net の `jp4`/`jp6`)+ ufw `before.rules`/`before6.rules` の `-m set ! --match-set jp4/jp6 src -j DROP`(RELATED,ESTABLISHED 許可の直後に挿入)。CIDR ソースは ipdeny 集約ゾーン(v4≈3200/v6≈660)。`jp-geo-refresh.timer` が毎月自動更新(atomic swap、<1000 件なら中断)、`ipset-restore.service`(`Before=ufw.service`)で再起動後も先にセット復元。**ACME(80/tcp)のみ地域制限しない**(Let's Encrypt 検証元が全世界のため制限すると証明書更新が壊れる)。**SSH も JP 限定にしたため、国外 egress(VPN/ローミング/一部社内プロキシ)からは接続不可=ロックアウト注意**。復旧は VPS のコンソールから該当 IP を `sudo ipset add jp4 <CIDR>` するか、before(6).rules の JP-GEO ブロックから SSH 行を削除→`ufw reload`。運用・確認・解除手順は OPERATOR_NOTES を正とする。注意: geo-IP は近似で、国外登録の egress を通る正規視聴者/管理者は弾かれ得る。
- **Zscaler egress 許可リスト(2026-10-27 実装 → 2026-10-28 に完全撤去)**: **撤去済み**。2026-10-28 に 443/7881/50000-50100 の地域制限自体を解除したため許可リストは無意味となり、`zscaler-geo-refresh.timer`/`.service` と `/usr/local/bin/zscaler-geo-build.sh` を削除、ipset `zscaler4` を destroy、`/etc/ipset.conf` から zscaler4 の 588 行を除去(backup `ipset.conf.bak.<ts>`)。残存 ipset は `jp4`/`jp6` のみ。以下は当時の設計意図の記録(復元する場合の参考)。〔旧記述〕社内 egress を Zscaler ZIA 経由にしている視聴者は送信元が JP ではなく Zscaler Cloud Enforcement Node (CEN) の IP になり、JP 限定フェンスで落ちる。これを救済するため `zscaler4`(ipset hash:net、約 587 CIDR)を**視聴/メディアポートのみ**(443/7881/50000-50100)の DROP 条件に OR 追加。ルールは `-m set ! --match-set jp4 src -m set ! --match-set zscaler4 src -j DROP`(2 連否定=「どちらのセットにも無い」時だけ DROP)。**SSH(SSH のポート)は拡張せず jp4 のみ**。IPv6 は `jp6` のみ(zscaler6 無し=利用者が IPv4 のみを選択)。ソースは公開 CENR JSON(`https://config.zscaler.com/api/<cloud>/cenr/json`、clouds: zscaler.net / zscalerone,two,three.net / zscloud.net / zscalerten.net)、ビルドは `/usr/local/bin/zscaler-geo-build.sh`(`range` キーを再帰抽出・IPv4 のみ・atomic swap・<200 件で中断・`/etc/ipset.conf` 再保存)、更新は `zscaler-geo-refresh.timer`(毎月 2 日 04:30 UTC)。**重要: 必要条件であって十分条件ではない** — FW で Zscaler IP を通すのは TCP パケットを FW 通過させるだけ。先方 IT が自社 Zscaler テナントで `webrtc.example.com` を**SSL インスペクション除外(バイパス)していない限り TURN/TLS は依然失敗**(§8-3c の対象外は不変)。つまりこの許可リストは「ドメインをバイパス済みの Zscaler テナント」にのみ有効。
- **5349/tcp は外部非公開**: TURN/TLS の TLS 終端を caddy-l4 が 443 で行い、LiveKit へは 127.0.0.1:5349 平文で転送するため、5349 は外部開放しない(loopback 限定)。
- **内部 dial は必ず `127.0.0.1`(`localhost` 禁止)**: `localhost` は `::1`(IPv6)を先に解決するが LiveKit / 内部 HTTP は IPv4 のみ待受のため、`localhost` 指定だと `[::1]` への接続拒否で **間欠的な 502 / 接続失敗** が発生する。caddy-l4 の全 upstream(7880/8080/5349)を 127.0.0.1 に固定。
- DNS: `webrtc.example.com`(シグナリング/**TURN/TLS** を集約。静的ページ配信は 2026-10-27 廃止、web ルートは 200「OK」の疎通応答のみ)を 203.0.113.10 に向ける。**構築済(2026-09-14)**。`turn.example.com` は 2026-09-14c に経路廃止済で**未使用**(A レコードは登録側で削除可、残しても無害)。`controller.webrtc.example.com`(旧 VM2)も 2026-10-27 廃止(配信管理は `lt.example.com` へ統合)。
- **TURN/TLS を 443・シグナリングと同一ホストで提供(実装 2026-09-14、集約 2026-09-14b)**: TCP 443 のみ許可の視聴環境(企業 HTTP プロキシ等)を救済。当初は `turn.*` 専用 SNI で提供したが、**実地検証で「プロキシがシグナリングホスト `webrtc.*` は許可するが `turn.*` は不許可 → 入室はできるが TURN リレーに到達できず `could not establish pc connection`」** となったため、TURN をシグナリングと同一ホスト `webrtc.*` に集約。caddy-l4 は `webrtc.*` の TLS 終端後、ストリーム先頭バイト(STUN は上位 2bit=00 で 0x00–0x3F、HTTP は 'G'/'P'/'H' 等 ≥0x41)で TURN(5349)と HTTP(8080)へ分岐する。LiveKit は `turn.external_tls: true` かつ `turn.domain: webrtc.example.com` で、クライアントへ `turns:webrtc.example.com:443?transport=tcp` を広告する(livekit `roommanager.go`)。専用 IP 追加は不要。詳細・更新手順・ロールバックは VM1 の `/etc/livekit/OPERATOR_NOTES.txt` を正とする。
- 視聴環境の relay 到達確認用に `watch.html?relay=1&token=...`(`iceTransportPolicy: relay` を強制、画面右上 `gathered:[...]` に `relay` が出れば TURN 到達 OK)を用意。

---

## 6. リソース・帯域見積もり

### 6.1 帯域

- 想定ビットレート: 映像 **3〜8 Mbps(可変、既定 1080p/6 Mbps)** + 音声 ~50 kbps / ストリーム(配信ページで選択。§7.1)
- VM 上り(配信者→VM): 約 3〜8 Mbps
- VM 下り(VM→視聴者): 映像ビットレート × 視聴者数 = **既定 6 Mbps 時 最大 ~60 Mbps / 8 Mbps 時 最大 ~80 Mbps**
- TURN フォールバック発生時も同一 VM 内折り返しのため合計帯域は増えない。
- 注: 本 VM は転送量課金が無いため画質に幅を持たせる方針。上限は VM の回線帯域(下り)がボトルネックとなる。

### 6.2 転送量(クラウド課金試算式)

`6 Mbps ≒ 2.7 GB/時/視聴者` → 10 人同時で **約 27 GB/時**(8 Mbps 時 約 36 GB/時)。
**現行 VM(webrtc.example.com)は転送量課金が発生しないため月額試算は不要。** 従量課金プロバイダへ移設する場合のみ、配信時間 × 上記 × GB 単価で試算し §4 条件 3 に反映すること。

---

## 7. アプリケーション仕様

### 7.1 配信ページ(publisher)

> **2026-10-27 変更**: VM1 が配信していた静的 HTML(publish/watch/index)は**廃止**。視聴/配信 UI は **LT アプリ側**に移行済(§12 の LT×LiveKit 連携)。caddy-l4 の web ルートは疎通確認用に**一律 200「OK」を返すのみ**(ファイル配信なし、`/rtc`・`/twirp` は従来どおり LiveKit へプロキシ)。以下の §7.1/§7.2 は UI 要件の設計意図として残すが、実体は LT アプリが担う。
- 静的 HTML + JS(livekit-client SDK)。~~Caddy から配信~~ → **LT アプリが提供**(VM1 では非配信)。
- カメラ(getUserMedia)と画面共有(getDisplayMedia)を選択可能にする。
- 配信元にはブラウザのほか **NanoKVM(HDMI キャプチャ機)** がある(§12.2)。両者は LiveKit から見て同等の participant。
- **コーデックは H.264 に統一する**: NanoKVM が H.264 出力であり、SFU は再エンコードしないため、ブラウザ publisher 側も H.264 に固定する(視聴側の非対応回避・マトリクス切替時の互換性のため)。
- **エンコードパラメータを明示設定(可変)**: 配信ページで画質を選択可能 — 720p/3Mbps(仕様準拠・従来既定)、**1080p/6Mbps(現行既定)**、1080p/8Mbps(高精細)。**本 VM は転送量課金が無いため画質に幅を持たせる**。SDK の publish オプションで解像度・maxBitrate を明示。simulcast は 10 人規模では不要(off で可)。
- **画質優先の劣化方針**: `degradationPreference: "maintain-resolution"` を指定し、回線/CPU 制約時も解像度を維持して fps を落とす(文字/スライドの粗さ対策)。ソースに応じ `contentHint` を設定(画面共有=`detail`、カメラ=`motion`)。
- 配信用トークン(`canPublish: true`)が無ければ接続不可であること。

### 7.2 視聴ページ(viewer)

- 静的 HTML + JS(livekit-client SDK)。subscribe 専用。**(2026-10-27: VM1 からは廃止。LT アプリが提供)**
- 視聴用トークンは `canSubscribe: true` / `canPublish: false` に制限。
- 視聴の既定経路は**マトリクススイッチャー(§7.6)のビューア**(出力を見る/視聴キー公開 URL/ダブルバッファ切替)。単一ルームを直接見る従来ビューアも併存可。
- ブラウザの autoplay ポリシー対応必須: muted 自動再生で開始し、タップ/クリックで音声有効化する UI にすること。
- 接続経路の自己診断表示(任意・推奨): 選択された ICE candidate 種別(udp / tcp / relay)を画面隅に表示すると受け入れテスト(§8)が容易になる。

### 7.3 認証・トークン

- **トークン発行の正式な主体は配信管理サーバ**(LiveKit とは別システム=現在は LT アプリ lt.example.com)。連携仕様は §7.5 を正とする。
- LiveKit の API key/secret を 1 組発行し、保持は LiveKit の config と配信管理サーバの 2 箇所のみ(パーミッション 600、リポジトリへコミット禁止。**クライアントへは絶対に渡さない**。ブラウザが持つのはトークンのみ)。
- 管理サーバ完成前の暫定運用として、`lk token create` による手動発行(配信用 1 枚 + 視聴用 N 枚、TTL はイベント時間+α)を許容する。
- TURN 利用時のクレデンシャルは LiveKit がシグナリング経由で自動配布するため、クライアント側での iceServers 手動設定は不要。

### 7.4 LiveKit 設定スケルトン(livekit.yaml)

キー名は構築時に最新ドキュメントで要検証。

```yaml
port: 7880                # シグナリング(Caddy からプロキシ)
rtc:
  tcp_port: 7881
  port_range_start: 50000
  port_range_end: 50100
  use_external_ip: true    # 1:1 NAT 環境では必須
keys:
  <API_KEY>: <API_SECRET>
turn:
  enabled: true
  domain: webrtc.example.com  # シグナリングと同一ホスト(プロキシのホスト許可リスト対策)
  tls_port: 5349           # LiveKit は平文で待受(caddy-l4 が 443 で TLS 終端し転送)
  external_tls: true       # TLS は外部(caddy-l4)で終端。クライアントへは turns:<domain>:443?transport=tcp を広告
  # cert_file/key_file は不要(TLS を LiveKit で終端しないため)
webhook:
  api_key: <API_KEY>              # 署名に使う key(keys に定義済みのもの)
  urls:
    - https://lt.example.com/api/livekit/webhook   # §7.5-(3)。現行の実値(LT アプリ)。旧 controller.webrtc.* は 2026-10-27 廃止
```

### 7.5 配信管理サーバとの連携(外部インターフェース)

前提: ユーザー認証・配信/視聴のグループ管理は**配信管理サーバ(現在は LT アプリ lt.example.com に統合・稼働中。旧 VM2 は 2026-10-27 廃止)**が担う。LiveKit 側(VM1)はユーザーもグループも一切保持しない。連携チャネルは次の 3 つ。

**(1) トークン発行(管理サーバ → クライアント)— 認可の本線**

- 管理サーバが自前の認証でユーザーを確認し、グループ所属に基づいて LiveKit アクセストークン(JWT、HS256、API secret で署名)を発行してクライアントへ返す。
- **発行は署名処理のみで LiveKit への通信は不要**(オフライン発行)。LiveKit は接続時に署名を検証するだけで、管理サーバへの照会も行わない。
- グループ → room のマッピング規約: 1 グループ(または 1 配信イベント)= 1 room。room 名は管理サーバが採番(例: `grp-{groupId}` / `evt-{eventId}`)。
- トークンに焼き込む内容: identity(管理サーバ側のユーザー ID)、room 名、grants(配信者: `roomJoin` + `canPublish` / 視聴者: `roomJoin` + `canSubscribe` のみ)、TTL。
- TTL 方針: JWT は発行後に失効できないため短め(接続開始用途で 10〜60 分目安)。視聴権の剥奪はトークン失効ではなく (2) の強制切断で行い、再入場は TTL 切れで自然に塞ぐ。
- 実装は LiveKit server SDK(Node.js / Go / Python 等)の AccessToken 生成を使用すること。

**(2) サーバー API(管理サーバ → LiveKit)— 運用操作**

- LiveKit の RoomService API(HTTPS、`https://webrtc.example.com` の `/twirp/*` 経由、API key/secret 認証)を管理サーバ(LT アプリ)から呼ぶ。
- 想定ユースケース: グループから外したユーザーの強制切断(RemoveParticipant)、配信終了(DeleteRoom)、在室者一覧(ListParticipants)、上限付き room の事前作成(CreateRoom、`max_participants: 11` 等)。
- (任意・推奨)Caddy で API パス(`/twirp/*`)への接続元を管理サーバの IP に制限する。

**(3) Webhook(LiveKit → 管理サーバ)— イベント通知**

- livekit.yaml の webhook 設定(§7.4)で管理サーバのエンドポイントへ HTTPS POST。**現行の送信先は `https://lt.example.com/api/livekit/webhook` のみ**(旧 controller.webrtc.example.com は 2026-10-27 に廃止・除去済)。
- 主イベント: `room_started` / `room_finished` / `participant_joined` / `participant_left`。視聴ログ・同時視聴数の記録、管理画面の在室表示に使用。
- 管理サーバ側の受信要件: **Authorization ヘッダの JWT 署名とボディ sha256 の検証を必須とする**(なりすまし対策。検証実装は LiveKit server SDK にある)。通知は at-least-once 前提で冪等に処理すること。

**(4) デバイス資格情報によるトークン発行(管理サーバ → 非ブラウザ機器)**

- ヘッドレスの配信元(NanoKVM=§12.2)はブラウザのログイン UI を持たないため、事前配布した**デバイスキー**を短命 JWT に交換する専用エンドポイントを管理サーバに設ける。
- **NanoKVM(publisher)**: FAT32 config に焼いた**デバイスキー**で管理サーバの発行 API を叩き `canPublish` トークンを取得。room はデバイス→room の割当規約に従う。
- 発行は署名処理のみ(LiveKit への通信不要)。TTL は短め、失効・再接続時は再取得。デバイスキーの失効(revoke)は管理サーバ側で管理する。これにより LiveKit の API secret をデバイスに配置せず、secret の所在を §7.3 の 2 箇所(LiveKit config + 管理サーバ)に維持する。

**責務分界**

| 関心事 | 配信管理サーバ | LiveKit VM |
|---|---|---|
| ユーザー認証・セッション管理 | ○ | −(関知しない) |
| グループ⇔room 対応・権限判定 | ○(トークン発行時に確定) | −(トークンの grants に従うのみ) |
| トークン発行 | ○ | −(署名検証のみ) |
| メディア転送・TURN・ICE | − | ○ |
| 強制切断・room 操作 | ○(API 呼び出し側) | ○(実行側) |
| 視聴ログ・在室状態 | ○(Webhook 受信で構築) | −(イベント送出のみ) |

---

## 7.6 マトリクススイッチャー(視聴側ルーム切替 — 2026-10-17 追加)

映像の入替を**視聴側(ビューア)で行う**方式。VM1 は純中継に徹し、映像のスイッチング/再エンコードは一切行わない(実験した VM1 側 program-bus は画質破綻のため撤去済)。

### 7.6.1 概念

- **入力(input)** = LiveKit ルーム(配信元が publish する room)。
- **出力(output)** = 名前付きの視聴チャンネル(例 `main`, `sub`)。視聴者は「出力」を見るだけで、背後のルームを意識しない。
- **ルーティング表(output → room)** = VM2 が権威的に保持(SQLite の `routes` テーブル)。コントローラ(管理コンソールの「マトリクス」タブ)がセルをクリックして出力→入力ルームを張り替える。

### 7.6.2 動作

1. コントローラが `POST /api/admin/route`(admin)で `output` の割当ルームを変更。
2. VM2 が当該出力を追従中の全視聴者へ **SSE で `route` イベントを push**(ペイロードは「変化した」合図のみ。ルーム名は信用しない)。
3. ビューアは合図を受け、**サーバに現ルートを再問い合わせ**してトークンを再取得(サーバが `getRoute` で権威的に解決)。
4. ビューアは**ダブルバッファ**で切替: 2 枚重ねた `<video>` のうち待機層へ新ルームを接続し、**最初のフレームを描画してから**旧ルームを切断・前面入替(黒落ち最小)。

### 7.6.3 視聴の 2 つの入口

| 入口 | URL | 認証 | API |
|---|---|---|---|
| 認証あり | `/ui/v?output=<名>` | 前段プロキシ(auth_request/SSO)配下 | `/api/view/*` |
| 公開 | `/v?k=<視聴キー>` | **認証なし**(URL 内の視聴キーで認可) | `/api/view/public/*` |

- **視聴キー(view key)**: 管理者が出力ごとに発行する公開 URL 用のキー。VM2 は **sha256 のみ保存**(`view_keys` テーブル)、平文は発行時に一度だけ表示。revoke 可。これが §1.1「認証必須」の明示的な例外(URL=ケイパビリティ)。
- 公開側(`/v`, `/vendor`, `/api/view/public/*`)は前段 nginx の auth_request を**免除**する location に置く。認証あり側は auth_request 配下。

### 7.6.4 nginx 必須設定(SSE)

SSE を中継する location(公開・認証ありの両 stream)は **バッファ無効が必須**。これが無いと切替イベントが届かない(リロード時の token 再取得では反映されるのにライブ切替が飛ばない症状になる)。

```nginx
location = /api/view/public/stream {   # 認証あり側は = /api/view/stream
    proxy_pass http://127.0.0.1:8080;
    proxy_buffering off;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    gzip off;
}
```

アプリ側も `X-Accel-Buffering: no` とハートビートを送る。`location` は**完全一致(`location =`)**で定義する。

### 7.6.5 エンドポイント(VM2)

- `GET /api/admin/routes`(admin): ルーティング表。`POST /api/admin/route`(admin): 出力→ルーム張替(空ルームで off-air)。`POST /api/admin/delete-output`、`GET/POST /api/admin/view-keys`、`POST /api/admin/revoke-view-key`。
- `POST /api/view/token` / `GET /api/view/stream`(認証あり)、`POST /api/view/public/token` / `GET /api/view/public/stream`(公開)。token 発行時にサーバが現ルートを解決する。

### 7.6.6 ドメイン

- 管理コンソール/コントローラ: **LT アプリ `lt.example.com`**(配信管理機能を統合、前段 SSO)。※旧 `controller.webrtc.example.com`(VM2)は 2026-10-27 廃止。
- LiveKit WS(ビューアの接続先): `wss://webrtc.example.com`(VM1)。
- 注: 本節 §7.6.1〜§7.6.5 の DB テーブル名・エンドポイントパス・nginx location は**旧 VM2 の設計記述**。現行の実装は LT アプリが担い、具体的な経路・構成は LT アプリ側の仕様を正とする(本書は設計意図として残置)。

---

## 8. 受け入れテスト(全項目必須)

| # | テスト | 合格条件 |
|---|---|---|
| 1 | 通常回線(自宅等)から視聴 | 映像到達。webrtc-internals で selected candidate が `udp`(SFU 直接) |
| 2 | スマホテザリング(CGN)から視聴 | 映像到達 |
| 3 | クライアント側 FW でアウトバウンド UDP を全 DROP して視聴 | 映像到達。selected candidate が `relay`(TURN/TLS)または `tcp` に切替わる |
| 3b | **TCP 443 のみ許可 / ポートフィルタ型プロキシ環境**で視聴(`watch.html?relay=1` で relay 強制) | 映像到達。`gathered:[...]` に `relay`、selected candidate が `relay`(TURN/TLS, `turns:webrtc.*:443?transport=tcp`)。§5 の同一ホスト集約の検証。**合格(2026-09-14b 集約後、実機確認済)** |
| 3c | **SSL インスペクション型クラウドプロキシ環境**(Zscaler ZIA 等)で視聴 | **対象外(サーバ側で回避不能)。** 443 を復号検査し中身が HTTP でない(STUN)通信を落とすため TURN/TLS が確立できない。対策は先方 IT 側で「`webrtc.example.com` を SSL インスペクション除外」/「WebRTC 許可」/ 別回線のいずれか。サーバ改修で欺瞞的に回避しない(越権)。 |
| 4 | 外部ネットワークからの接続で映像到達 | 「シグナリングのみ成立・映像なし」の場合は `use_external_ip` / SG の UDP レンジを疑う(§4.1) |
| 5 | 視聴 10 クライアント同時接続 | 全員映像到達。VM の CPU < 50%、下り帯域が想定内 |
| 6 | トークン無しアクセス | 配信・視聴とも拒否されること |
| 7 | 配信者側の負荷確認 | 視聴者 1 人時と 10 人時で配信端末の上り帯域・CPU が変わらないこと |
| 8 | 権限 grants の検証(§7.5) | `canSubscribe` のみのトークンで publish を試み、拒否されること |
| 9 | 強制切断(§7.5-(2)) | RemoveParticipant で対象視聴者のみが切断され、TTL 切れトークンでの再入場が拒否されること |
| 10 | Webhook 疎通(§7.5-(3)) | 入退室で管理サーバ(LT アプリ `lt.example.com/api/livekit/webhook`)にイベントが届き、署名検証を通ること。**2026-10-27 時点で 200 OK を確認済** |

---

## 9. 代替案(不採用理由の記録)

| 候補 | 評価 | 不採用/保留理由 |
|---|---|---|
| MediaMTX(WHIP/WHEP) | 単一バイナリで最も簡素。OBS 配信とも相性良 | 認証・TURN・SDK 面で LiveKit の方が要件適合。**さらに構成を削りたい場合の第一代替** |
| mediasoup | 柔軟性最大 | Node.js でサーバーアプリ実装が必要、TURN 別途(coturn 同居: `external-ip`, `use-auth-secret`, `denied-peer-ip` で RFC1918 宛中継禁止を必須とする) |
| Janus / SRS | 実績あり | 設定・プラグイン構成が本規模には過剰 |
| ブラウザフルメッシュ(サーバーレス P2P) | 構成最少 | 送信側負荷が視聴者数に比例するため要件違反(§2.2-1) |

---

## 10. 未決事項(構築セッションで決定・確認すること)

1. ~~VM プロバイダと リージョン~~ **解決: VM1 構築済(`webrtc.example.com` = 203.0.113.10、転送量課金なし)。**(本項は VM1 未構築時の検討メモ)
2. **ドメイン名**: 実質 `webrtc.example.com`(VM1)の 1 レコード。配信管理は別アプリの `lt.example.com`。旧 `turn.*`・`controller.webrtc.*` は廃止(§5)。
3. ~~デプロイ形態: バイナリ+systemd か Docker Compose か~~ **解決: バイナリ直置き + systemd を採用(Docker 不採用。§3.2)。**
4. トークン運用: **§7.3 のとおり**(正式=配信管理サーバ[LT アプリ]が署名発行、暫定=`lk token create` 手動発行)。※旧「案 A / 案 B」表記は廃止。
5. 配信ソースの拡張(解決済): **NanoKVM(HDMI キャプチャ機)を配信元に追加する**。LiveKit **Go SDK で通常の participant として H.264 を publish** するため、**LiveKit Ingress も WHIP も不要・追加ポートも不要**(§5 のポート表は不変)。詳細は §12.2。※ OBS 等からの WHIP/Ingress 取り込みは引き続き本仕様の範囲外(必要時に追補)。
6. 録画要否: 必要なら Egress + Redis を追補(本仕様では対象外)
7. 配信管理サーバ側の確定事項(§7.5): **管理サーバは LT アプリ(lt.example.com)に統合・稼働中(2026-10-27)。** Webhook 受信 URL は確定(`/api/livekit/webhook`)。**残論点**: API 呼び出し元 IP(`/twirp/*` を LT アプリ IP に制限する設定は未適用=OPERATOR_NOTES の TODO)、room 命名規約の最終形(現行 `lt-<uuid>`)、トークン TTL の値。

## 11. 構築セッションへの作業指示

1. 最新の LiveKit 公式ドキュメントで本書 §5, §7.4 の設定キー・既定値を検証し、差分があれば本書を更新してから着手する。
2. 構築物一式(livekit.yaml、Caddyfile、systemd unit または compose.yml、配信/視聴ページ、ufw 設定スクリプト)をリポジトリ化し、秘密情報(API secret)は環境変数または権限 600 のファイルに分離する。
3. §8 の受け入れテストを全て実施し、結果(selected candidate の実測値含む)を記録する。

---

## 12. 拡張アーキテクチャ(全体構成 — 2026-08-24 追補)

本章は §1〜§11(LiveKit コア = VM1)を実運用の全体系へ拡張する。追加要件:

- **HDMI 経由の救済**: ブラウザ画面共有が不調な配信元 PC を、その HDMI 出力を **NanoKVM** で取り込みブラウザ同等の publisher として配信する(当初の founding requirement)。

> 下流 Bridge(VM3)/lt_comment_scroll 中継は 2026-10-17 に本系から削除した(§7.6 マトリクススイッチャーによる視聴側切替へ方針転換したため)。旧 `bridge-vm3-spec.md` は廃止。

### 12.1 全体 VM 地図

| VM | 実体 | 役割 | 新規/既存 |
|---|---|---|---|
| VM1 | LiveKit SFU(+Caddy+内蔵 TURN) | §1〜§11 のコア。全配信元・視聴者・プレビューが接続。純中継(スイッチング/再エンコードしない) | 構築済 |
| ~~VM2~~ → LT アプリ | 配信管理サーバ(`lt.example.com`) | トークン発行(browser publish/subscribe + NanoKVM デバイス + 視聴キー)/RoomService API/Webhook 受信(§7.5)/**マトリクススイッチャー(§7.6)**。**独立 VM2 は廃止、LT アプリへ統合(2026-10-27)** | 統合・稼働中 |

```
問題PC ─HDMI→ NanoKVM ┐(publish, H.264)                          ┌→ 視聴者ブラウザ ×N(マトリクス §7.6)
正常PC ──ブラウザ──────┼──────────→ [VM1 LiveKit SFU] ──subscribe─┤
                       │                                           └→ プレビュー(オペレータのブラウザ)
          トークン取得 └─────── [LT アプリ=配信管理(lt.example.com)] ── API/Webhook/ルーティング/SSE ── VM1・視聴者
```

### 12.2 配信元① NanoKVM(HDMI キャプチャ機) — LiveKit publisher

- 位置づけ: ブラウザ画面共有が正常動作しない配信元 PC の**代替経路**。PC の HDMI 出力を NanoKVM が取り込み、ブラウザと同等の publisher として VM1 に参加する。
- LiveKit から見れば**ブラウザと区別されない通常の participant**。→ Ingress/WHIP 不要・§5 ポート表不変(§10 項目 5)。
- 実装: NanoKVM 上で LiveKit **Go SDK** を用い、HW エンコーダの **H.264 を再エンコードせず publish**(NanoKVM は pion ベースで H.264 サンプル生成の下地を持つため流用可能)。
- トークン: FAT32 config のデバイスキーで管理サーバから `canPublish` トークンを取得(§7.5-(4))。接続/再接続時に再取得。
- 設定(FAT32, 任意 PC で編集可): LiveKit URL・デバイスキー・room 割当・解像度/fps/bitrate。旧設計の「Bridge 宛先」は不要(NanoKVM は直接 VM1 に接続)。
- プレビュー: NanoKVM 映像の確認は **VM1 を subscribe する通常のビューア**(オペレータのブラウザ)で行う。専用経路は不要。
- NanoKVM ファーム: フル KVM 機能は不要なら削ぎ、HDMI キャプチャ→H.264→LiveKit publish に特化した専用イメージとする(SD ブートのため全面作り替え可)。

### 12.3 配信元② ブラウザ

- §7.1 のまま(getUserMedia / getDisplayMedia)。コーデックは H.264 固定。

### 12.4 配信管理サーバ(LT アプリ、旧 VM2)の拡張

- §7.5 の (1)(2)(3) に加え、(4) デバイス資格情報 → 短命 JWT 交換(NanoKVM 用 `canPublish` トークン発行)を提供。
- さらに **マトリクススイッチャー(§7.6)** を内蔵: 視聴ルーティング表(output→room)、SSE push、視聴キー、認証あり/公開の 2 ビューア入口。
- LiveKit API secret は VM1 と 配信管理サーバ(LT アプリ)のみが保持(§7.3 不変)。
- 2026-10-27: これらの機能は独立 VM2 ではなく **LT アプリ(lt.example.com)に統合**して稼働。

### 12.5 各 VM のポート概要(VM1 は §5 を正とする)

| VM | inbound | outbound |
|---|---|---|
| VM1 | §5 の表(443/tcp, 7881/tcp, 50000–50100/udp, 5349/tcp, 3478/udp 任意) | Webhook → LT アプリ(lt.example.com) |
| 配信管理(LT アプリ `lt.example.com`、旧 VM2) | 443/tcp(トークン API・Webhook 受信・マトリクス UI/SSE・公開視聴、前段で保護推奨。公開 `/v`・`/api/view/public/*` は auth 免除) | LiveKit RoomService(→ VM1 443 `/twirp`) |

### 12.6 受け入れテスト(§8 への追加)

| # | テスト | 合格条件 |
|---|---|---|
| 11 | NanoKVM から publish | HDMI 入力が視聴者ブラウザに H.264 で到達。管理・webrtc-internals で NanoKVM が participant として見える |
| 12 | ブラウザ不調端末の代替 | 当該 PC を HDMI→NanoKVM 経路に切替えて配信継続できる |
| 15 | デバイストークン | 失効/不正なデバイスキーでは publish トークンが得られないこと |
| 16 | マトリクス切替(§7.6) | コントローラで出力の割当ルームを変更すると、追従中の視聴者が SSE 経由で新ルームへ無瞬断(ダブルバッファ)で切替わる |
| 17 | 視聴キー(§7.6) | 有効な `k` 付き公開 URL で視聴でき、revoke 後は視聴不可。平文キーは発行時のみ表示されること |

### 12.7 未決事項(§10 への追加)

1. ~~VM2 のプロバイダ・リージョン~~ **解決: 独立 VM2 は設けず、配信管理機能は LT アプリ(lt.example.com)へ統合(2026-10-27)。**
2. NanoKVM デバイスキーの**発行・失効フロー**と保管(管理サーバ側)。
3. LiveKit room の命名と、デバイス(NanoKVM)→room 割当規約。§7.5 の room 命名規約と整合させること。
4. NanoKVM 側 publisher の実装形態(LiveKit Go SDK のバージョン・H.264 サンプル供給方法)を最新ドキュメントで確認。
