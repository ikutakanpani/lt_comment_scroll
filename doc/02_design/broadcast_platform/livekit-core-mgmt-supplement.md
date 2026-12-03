# LiveKit コア(VM1)+ 配信管理サーバ(VM2)構築 補足仕様(担当: 別エージェント)

> **v2 との関係**: この文書は v1（タグ `v1-final`）の記録として残します。v2 では [07_media_servers.md](../../v2/07_media_servers.md)（v2 の中継サーバ（トークン・Webhook・照合は LT が行う））に置き換わりました。仕様書群の入口は [doc/v2/](../../v2/README.md)。

- 作成日: 2026-08-24
- 状態: 設計確定 / 構築未着手
- 親仕様: [`webrtc-broadcast-spec.md`](webrtc-broadcast-spec.md)。**本書は親仕様の補足であり、VM1(§1〜§11)+ VM2(§7.5, §12.5)の構築を担当する別エージェント向け。食い違い時は親仕様を正とする。**
- 本書の役割: NanoKVM publisher([`nanokvm-publisher-spec.md`](nanokvm-publisher-spec.md))と VM3 Bridge([`bridge-vm3-spec.md`](bridge-vm3-spec.md))が依存する **VM2 のトークン発行 API 契約**を確定させ、両下流仕様から参照できる 1 ファイルにまとめる。
- 必須指示: LiveKit の設定キー・server SDK(AccessToken 生成、Webhook 検証)・RoomService API は 2026-08 の実態を**最新ドキュメント(docs.livekit.io)で確認**してから実装する。カットオフ 2025-01 / 実日付 2026-08-24。

---

## 1. スコープ

- **VM1**: 親仕様 §1〜§11 のまま(LiveKit SFU + Caddy + 内蔵 TURN + livekit.yaml/Caddyfile/systemd or compose + 配信/視聴ページ + ufw)。本書に VM1 の設計変更は無い。§5 ポート表・§7.4 livekit.yaml を正として構築する。
- **VM2**: 配信管理サーバ(親仕様 §7.5 (1)(2)(3) + §12.5 の (4))。**VM3 とは別 VM**。LiveKit API secret は **VM1 と VM2 のみ**が保持(親仕様 §7.3 不変)。
- 本書が新規に確定させるのは §3 の **(4) デバイス/サービス資格情報 → 短命 JWT 交換 API** の具体契約。

## 2. コーデック / room 前提(下流依存の確定事項)

- **コーデックは H.264 に統一**(親仕様 §7.1)。SFU はトランスコードしない → 配信元(ブラウザ/NanoKVM)も視聴者も Bridge も H.264 前提。
- **room 命名規約**: 親仕様 §7.5 の `grp-{groupId}` / `evt-{eventId}` を基本とする。**デバイス(NanoKVM)→room 割当規約**を VM2 が定義し、NanoKVM/Bridge の双方が同じ room を指すこと(親仕様 §12.8-3)。この規約は本書 §3 の API 応答 `room` として下流へ伝える。

## 3. トークン発行 API 契約(§7.5-(4) の具体化 — 下流が依存)

ヘッドレス機器/常駐サービスはブラウザログイン UI を持たないため、事前配布した**資格情報**を短命 JWT に交換する専用エンドポイントを VM2 に設ける。**発行は署名処理のみ(LiveKit への通信不要)。LiveKit API secret は VM2 内に留め、応答 JWT にのみ焼き込む。**

### 3.1 `POST /api/device/token` — NanoKVM publisher 用

- 認証: リクエストヘッダ `X-Device-Key: <device_key>`(NanoKVM の FAT32 config に格納, `nanokvm-publisher-spec.md` §4)。
- リクエストボディ(任意): `{ "room": "<省略時は割当規約>", "identity": "<省略可>" }`。
- 処理: device_key を VM2 のデバイス台帳で検証 → 有効なら room 割当規約に従って `canPublish` トークンを署名して返す。失効/不正キーは **401/403**(受入 #15)。
- レスポンス(200):
  ```json
  {
    "url": "wss://live.example.com",
    "room": "evt-123",
    "identity": "nanokvm-<deviceId>",
    "token": "<JWT: roomJoin + canPublish>",
    "expiresAt": "2026-08-24T12:34:56Z"
  }
  ```
- grants: `roomJoin`, `canPublish`(subscribe 不要)。TTL 短め(10〜60 分目安, 親仕様 §7.5-(1))。

### 3.2 `POST /api/service/token` — VM3 Bridge subscriber 用

- 認証: `Authorization: Bearer <service_credential>`(Bridge に配布したサービス資格情報, `bridge-vm3-spec.md` §5)。
- リクエストボディ: `{ "room": "evt-123" }`(Bridge のマッチング UI で選んだ LiveKit room)。
- 処理: サービス資格情報を検証 → `canSubscribe` トークンを署名して返す。失効/不正は 401/403。
- レスポンス(200):
  ```json
  {
    "url": "wss://live.example.com",
    "room": "evt-123",
    "identity": "bridge-<instanceId>",
    "token": "<JWT: roomJoin + canSubscribe>",
    "expiresAt": "2026-08-24T12:34:56Z"
  }
  ```
- grants: `roomJoin`, `canSubscribe` のみ(publish 不可)。**これにより LiveKit API secret を VM3 に置かない**(受入 #14)。

### 3.3 共通事項

- JWT は LiveKit server SDK の AccessToken 生成を使用(HS256, API secret で署名)。**実装は最新 SDK で確認**。
- device_key / service_credential の**発行・失効(revoke)フローと保管**は VM2 側で管理(親仕様 §12.8-2)。台帳は VM2 に永続化。
- 全エンドポイントは前段(Caddy 等)で TLS/保護。トークン API と Webhook 受信は同 VM2(443)、前段保護推奨(親仕様 §12.6)。

## 4. VM2 のその他責務(親仕様 §7.5 (1)(2)(3) の再掲・要点)

- **(1) ブラウザ向けトークン発行**: 自前認証 + グループ所属で `canPublish`(配信) / `canSubscribe`(視聴)を発行。
- **(2) RoomService API 呼び出し**: 強制切断(RemoveParticipant)、DeleteRoom、ListParticipants、CreateRoom(`max_participants: 11` 等)。Caddy で `/twirp/*` を VM2 の IP に制限推奨。
- **(3) Webhook 受信**: `room_started`/`room_finished`/`participant_joined`/`participant_left`。**Authorization JWT 署名 + ボディ sha256 検証を必須**、at-least-once 前提で冪等処理。

## 5. ポート(親仕様 §12.6)

| VM | inbound | outbound |
|---|---|---|
| VM1 | §5 の表(443/tcp, 7881/tcp, 50000–50100/udp, 5349/tcp, 3478/udp 任意) | Webhook → VM2 |
| VM2 | 443/tcp(トークン API + §3 の 2 エンドポイント + Webhook 受信、前段保護) / 22 | LiveKit RoomService → VM1(443) |

## 6. 受け入れテスト(VM2 側条件, 親仕様 §8 / §12.7)

- **#6/#8**: トークン無し拒否 / grants 検証(`canSubscribe` のみで publish 不可)。
- **#9**: RemoveParticipant で対象のみ切断、TTL 切れ再入場拒否。
- **#10**: Webhook 疎通 + 署名検証。
- **#14**(Bridge 連携): `POST /api/service/token` の `canSubscribe` JWT のみで VM3 が動作(secret を渡さない)。
- **#15**(NanoKVM 連携): 失効/不正 device_key で `POST /api/device/token` が 401/403。

## 7. 未決事項(親仕様 §10 / §12.8 の VM2 関連)

1. VM2 のプロバイダ・リージョン(VM1 と別ホスト, §4 条件準拠)。
2. device_key / service_credential の発行・失効フローと保管方式(台帳スキーマ)。
3. room 命名規約の最終形とデバイス→room 割当(§2, 親仕様 §7.5 と整合)。
4. トークン TTL の確定値。
5. 管理サーバ完成前は親仕様 §7.3 の暫定運用(手動トークン)+ Webhook 受信スタブで疎通確認。

## 8. 構築順の推奨

1. VM1(親仕様 §1〜§11)を先に立て、ブラウザ間で受入 #1〜#10 を通す。
2. VM2 の §3 API を実装 → NanoKVM(#11/#15)・Bridge(#13/#14)と結合。
3. 着手前に最新 LiveKit ドキュメントで設定キー・SDK API・Webhook 検証を検証し、差分は親仕様へ反映。
