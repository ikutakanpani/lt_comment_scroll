# LT Comment Scroll

LT（ライトニングトーク）大会向けの、アカウント登録不要・リアルタイムコメント共有システム。

- **主催者**は固定の `/admin`（パスコード保護）で **LT 大会（イベント）を作成**すると、参加者・モニター用の**ランダム URL（秘匿）**が発行される。
- **参加者**は表示名を決めるだけ（Cookie 保存）で、演目（題名）ごとの部屋に入りコメントを投稿。
- 全員のコメントがグループチャットのように**リアルタイム共有**され、新着で**自動スクロール**。
- **自分のコメントは編集・削除**可能。コメントへ**いいね/笑顔/泣き/びっくり/賞賛**のリアクション、投稿欄の**拍手ボタン（👏888…）**も利用可能。
- **企画者**は会場の全面モニターに当該部屋のコメントを**自動スクロール表示**（最新が下端）。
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

`<slug>` は管理画面で LT 大会（イベント）を作成すると発行されるランダム文字列、`<roomId>` は部屋作成時に発行されます。各 URL は管理画面からコピーできます。

## Docker Compose で起動

```bash
cp .env.example .env       # ADMIN_PASSCODE を必ず変更
docker compose up -d --build
```

- ホスト公開ポートは `.env` の `PORT`（既定 `3000`）。例: `http://localhost:3000/admin`
- SQLite データは名前付きボリューム `ltcs-data`（コンテナ内 `/app/data`）に**永続化**され、コンテナを作り直しても保持されます。
- 停止: `docker compose down`（データ保持） ／ データも削除: `docker compose down -v`
- ログ: `docker compose logs -f` ／ 状態: `docker compose ps`（`healthy` 表示で待受開始）

> コンテナ内の `DB_PATH` は `/app/data/lt_comment.db` に固定されます（`.env` の `DB_PATH` はローカル `npm start` 用）。`PORT` はホスト公開ポートとして使われ、コンテナは常に 3000 を待受します。

## 使い方の流れ

1. `/admin` にパスコードでログインする。
2. **LT 大会（イベント）を作成** → 参加者用のランダム URL（`/<slug>/`）が発行される。
3. その大会の配下に、LT の題名ごとに**部屋**を作成する。
4. 参加者に `/<slug>/`（または各部屋の `/<slug>/room/<roomId>`）を共有する。参加者は表示名を決めて入室・投稿。
5. 企画者はモニター URL（`/<slug>/display/<roomId>`）を会場スクリーンに全画面表示する。
6. 必要に応じて管理画面でコメントの非表示／削除、NG ワード（大会単位）追加を行う。

> URL の `<slug>` は推測困難なランダム値で、公開面の秘匿に用います。管理面 `/admin` はパスコードで保護されます。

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
