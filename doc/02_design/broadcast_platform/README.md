# 配信基盤（LiveKit / HDMI→配信）施策 仕様書群

> **v2 との関係**: この文書は v1（タグ `v1-final`）の記録として残します。v2 では [07_media_servers.md](../../v2/07_media_servers.md)（v2 の中継サーバの台帳と演目ごとの割当）に置き換わりました。仕様書群の入口は [doc/v2/](../../v2/README.md)。

HDMI 映像を WebRTC(LiveKit)配信基盤へ載せ、`lt_comment_scroll` と連携させる一連の施策仕様をまとめたもの。
home 直下に散在していた仕様書を集約した（相互参照リンクを保つためファイル名は原名のまま・同一ディレクトリ配置）。

> 注: これらは本施策の広域設計仕様であり、LT アプリ本体の設計は上位の
> [`../basic_design.md`](../basic_design.md) / [`../detail_design.md`](../detail_design.md) を正とする。
> 本群と実装が食い違う場合はリポジトリ内の実装・設計書を優先する。

## 文書構成と依存関係

```
webrtc-broadcast-spec.md（親仕様: WebRTC 片方向配信システム全体）
├─ livekit-core-mgmt-supplement.md（VM1 LiveKit コア + 旧 VM2 トークン API 契約の補足）
├─ nanokvm-publisher-spec.md（配信元②: NanoKVM HDMI publisher ファーム）
└─ lt-webrtc-integration-spec.md（LT×LiveKit 連携 = LT 専用化 as-built 設計）

lt-raspi-kiosk-spec.md（視聴出力端末: ラズパイ kiosk 化 仕様）
└─ lt-raspi-kiosk-pi4-setup.md（Pi 4 系の構築手順）
```

## 一覧

| ファイル | 内容 | 状態（各文書記載時点） |
|---|---|---|
| [webrtc-broadcast-spec.md](webrtc-broadcast-spec.md) | WebRTC 片方向映像配信システム全体（親仕様）。VM1=LiveKit コア。配信管理機能は LT アプリへ統合済（旧 VM2 は 2026-10-27 廃止） | VM1 構築済 / LT 統合稼働中 |
| [livekit-core-mgmt-supplement.md](livekit-core-mgmt-supplement.md) | VM1 コア + 旧 VM2 構築の補足。トークン発行 API 契約を確定 | 設計確定 |
| [nanokvm-publisher-spec.md](nanokvm-publisher-spec.md) | NanoKVM を LiveKit publisher 化するファーム構築仕様（配信元②） | 構築実施済（2026-10-17 時点） |
| [lt-webrtc-integration-spec.md](lt-webrtc-integration-spec.md) | lt_comment_scroll 映像の WebRTC(LiveKit)化。トークン署名・webhook・RoomService・演目切替を LT へ統合（LT 専用化） | 実装完了 / デプロイ・受入待ち |
| [lt-raspi-kiosk-spec.md](lt-raspi-kiosk-spec.md) | 視聴出力端末（ラズパイ kiosk）化 仕様。Pi OS Lite + cage + Chromium H.264 HW デコード | 3B+ 実機検証済 |
| [lt-raspi-kiosk-pi4-setup.md](lt-raspi-kiosk-pi4-setup.md) | 上記仕様の Pi 4 / Pi 400 / CM4 向け構築手順 | 手順書 |

## 補足

- 一部文書が参照する `bridge-vm3-spec.md`（旧 VM3 Bridge 構想）は破棄済みのため本群には含まない（リンクはダングリング）。現行は LT 専用化（VM1 SFU のみ分離）に収束している。
