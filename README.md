# LT Comment Scroll

LT（ライトニングトーク）大会向けの、アカウント登録不要・リアルタイムコメント共有システム。

- **主催者**は固定の `/admin`（パスコード保護）で **LT 大会（イベント）を作成**すると、参加者・モニター用の**ランダム URL（秘匿）**が発行される。
- **参加者**は表示名を決めるだけ（Cookie 保存）で、演目（題名）ごとの部屋に入りコメントを投稿。
- 全員のコメントがグループチャットのように**リアルタイム共有**され、新着で**自動スクロール**。
- **自分のコメントは編集・削除**可能。コメントへ**いいね/笑顔/泣き/びっくり/賞賛**のリアクション、投稿欄の**拍手ボタン（👏888…）**も利用可能。
- **企画者**は会場の全面モニターに当該部屋のコメントを**自動スクロール表示**（最新が下端）。
- **発表者**は自端末の**画面共有（スライド等）をオンライン配信**でき、視聴者は**ライブ視聴画面**で閲覧。コメントは配信画面上を**ニコニコ動画風に右から左へ流れる**（重なり回避はあえて行わない）。
- **管理者**は部屋の作成・編集・削除、コメントのモデレーション、NG ワード管理（イベント単位）が可能。
- 全画面で**ダーク／ライトテーマ**を切替可能。

設計の意図・詳細は [`doc/`](doc/) を参照（要件定義 → 基本設計 → 詳細設計）。

## 技術構成

- サーバー: Node.js + Express + Socket.IO（単一プロセス）
- 永続化: SQLite（Node.js 組み込みの `node:sqlite`、ネイティブビルド不要）
- フロント: 素の HTML/CSS/JavaScript（ビルド工程なし）

> Node.js **22.5 以上**が必要です（`node:sqlite` を利用）。

## セットアップ

```bash
npm install
cp .env.example .env   # ADMIN_PASSCODE を必ず設定
npm start
```

起動後の入口:

| 画面 | URL |
| --- | --- |
| 管理（主催者・固定） | `http://localhost:3000/admin` |
| 参加者（モバイル想定） | `http://localhost:3000/<slug>/` |
| モニター表示（全画面） | `http://localhost:3000/<slug>/display/<roomId>` |
| ライブ視聴（画面共有 + 流れるコメント） | `http://localhost:3000/<slug>/live/<roomId>` |
| 発表者（画面共有の配信元・要配信キー） | `http://localhost:3000/<slug>/present/<roomId>?key=<presenterKey>` |

`<slug>` は管理画面で LT 大会（イベント）を作成すると発行されるランダム文字列、`<roomId>` と `<presenterKey>`（配信キー）は部屋作成時に発行されます。各 URL は管理画面からコピーできます（発表者 URL は配信キー入りのため発表者本人にのみ共有）。

## Docker Compose で起動

```bash
cp .env.example .env       # ADMIN_PASSCODE を必ず変更
docker compose up -d --build
```

- ホスト公開ポートは `.env` の `PORT`（既定 `3000`）。例: `http://localhost:3000/admin`。前段のリバースプロキシはこのポートへ転送します。
- SQLite データは名前付きボリューム `ltcs-data`（コンテナ内 `/app/data`）に**永続化**され、コンテナを作り直しても保持されます。
- 停止: `docker compose down`（データ保持） ／ データも削除: `docker compose down -v`
- ログ: `docker compose logs -f` ／ 状態: `docker compose ps`（`healthy` 表示で待受開始）

> コンテナ内の `DB_PATH` は `/app/data/lt_comment.db` に固定されます（`.env` の `DB_PATH` はローカル `npm start` 用）。

## 前段リバースプロキシ（外部）

SSL 終端などのリバースプロキシは**別途・前段に用意**する前提です（本スタックには含めません）。プロキシからは app の公開ポート（既定 `3000`）へ転送してください。

- **WebSocket 必須**: コメント投稿は Socket.io（WebSocket）を使うため、前段プロキシは `Upgrade`/`Connection` ヘッダを中継する必要があります（未対応だと投稿が不安定になります）。
- **レート制限**: IP ではなく `authorId`（端末ごとの Cookie）単位のため、全ユーザーがプロキシ IP に集約されても投稿はブロックされません。

nginx の最小設定例（抜粋）:

```nginx
location / {
    proxy_pass http://<app_host>:3000;
    proxy_http_version 1.1;
    proxy_set_header Host       $host;
    proxy_set_header X-Real-IP  $remote_addr;
    proxy_set_header Upgrade    $http_upgrade;     # WebSocket
    proxy_set_header Connection "upgrade";
}
```

## 使い方の流れ

1. `/admin` にパスコードでログインする。
2. **LT 大会（イベント）を作成** → 参加者用のランダム URL（`/<slug>/`）が発行される。
3. その大会の配下に、LT の題名ごとに**部屋**を作成する。
4. 参加者に `/<slug>/`（または各部屋の `/<slug>/room/<roomId>`）を共有する。参加者は表示名を決めて入室・投稿。
5. 企画者はモニター URL（`/<slug>/display/<roomId>`）を会場スクリーンに全画面表示する。
6. オンライン配信する場合は、発表者に発表者 URL（`/<slug>/present/<roomId>?key=…`）を渡して「画面共有を開始」してもらい、視聴者へライブ視聴 URL（`/<slug>/live/<roomId>`）を共有する。
7. 必要に応じて管理画面でコメントの非表示／削除、NG ワード（大会単位）追加を行う。

> URL の `<slug>` は推測困難なランダム値で、公開面の秘匿に用います。管理面 `/admin` はパスコードで保護されます。

## ライブ配信（画面共有 + ニコニコ風コメント）

- **方式**: 発表者ブラウザが `getDisplayMedia` で画面を取得し、JPEG フレーム（無変化時は間引き）を Socket.IO 経由でサーバーへ送り、サーバーが視聴者へファンアウトします。WebRTC を使わないため **STUN/TURN 等の追加インフラは不要**で、既存の WebSocket 対応リバースプロキシ構成のまま動き、視聴者数が増えても発表者端末の負荷は一定です（スライド向けの設計。動画のようななめらかさは対象外）。
- **画質**: 管理画面のサイト設定「ライブ配信の画質」で全部屋共通のプリセットを選べます — 低（960px/1fps）・標準（1280px/2fps）・高画質（1920px/3fps）・最高（2560px/5fps）。発表者が次に配信を開始したときから適用されます。高画質ほど帯域を使うため、視聴者数と回線に応じて選択してください（スライドは無変化フレームを間引くため、ページ送り時のみ帯域を消費します）。
- **配信キー**: 配信開始には部屋ごとの `presenterKey` が必要です（管理画面の「発表者 URL」に含まれます）。視聴はイベント slug を知っていれば可能です。
- **流れるコメント**: 視聴画面・発表者プレビューでは、コメントが画面上を右から左へ流れます。**コメント同士の重なり回避（レーン制御）は意図的に実装していません**（縦位置は毎回ランダム）。
- **注意**: `getDisplayMedia` はセキュアコンテキスト必須のため、`localhost` 以外で発表者画面を使うには **前段プロキシでの HTTPS 化が必要**です。途中入室した視聴者にも最新スライドが即時表示されます（サーバーが最新フレームを部屋ごとに保持）。

## 設定

環境変数は [`.env.example`](.env.example) を参照（ポート・管理パスコード・NG ワード方針・レート制限など）。

## ディレクトリ

```
src/            サーバー（config / db / repositories / services / http / realtime）
public/         フロント（index=参加者 / display=モニター / admin=管理）
doc/            設計文書
data/           SQLite ファイル（git 管理外）
```

## ライセンス

MIT
