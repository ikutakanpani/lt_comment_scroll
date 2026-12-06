# LT Comment Scroll

LT（ライトニングトーク）大会向けの、リアルタイムのコメント共有と配信の仕組み（v2）。

- **マルチテナント**: 団体（テナント）ごとに、大会 → トラック（同時に進む会場）→ 演目の順に用意する。ログインの URL は共通で、1 人が複数のテナントに参加できる。
- **アカウント**: パスワードを使わずに**パスキー**でログインする。保存するのはメールアドレス（連絡先。確認のメールは送らない）とニックネーム程度。**招待制**（テナントの招待リンクから登録し、テナント管理者が承認するか自動で承認）。パスキーを失くしたら、管理者が出す**回復リンク**で戻れる。
- **ゲスト参加**: アカウントを作らずに、ニックネームだけで 1 つの大会に参加できるリンク（会場の参加 QR にもできる）。リンクごとに、同じ入口からのログイン・アカウントの作成（承認制／自動承認）も受けられる。
- **ロール**: サーバ管理者（サーバの CLI で一般のアカウントから昇格）・テナント管理者・大会管理者・発表者・聴講者・ゲスト。
- **コメント**: 演目ごとにグループチャットのように共有・自動スクロール。自分のコメントの編集・削除、リアクション（いいね・笑顔・泣き・びっくり・賞賛）。会場モニターと配信の上には**ニコニコ動画風に右から左へ流れる**（重なりの回避はあえて行わない）。リアクションが付いたコメントはもう一度流れる。
- **配信**: 発表者は発表ページから画面共有（WebRTC・LiveKit）。中継サーバは**複数を台帳で管理**し、演目ごとに割り当てる（トラック単位で自動の振り分け）。HDMI の入力（NanoKVM）も入力ソースに選べる。
- **会場の運営**: 会場コントロール（オンエアの切替・入力ソース・PIP・演者映像（演者のカメラを重ねる・割り込ませる）・参加 QR・並び替え・運用メモ・一括プレビュー・Stream Deck）、モデレーター（コメントの確認・非表示・投影・ランキング）、発表者モニター（IoT 液晶）。
- **デバイス**: キオスク（会場モニターのラズパイ）・NanoKVM・オーバーレイ送出・発表者モニターをテナントの台帳で管理し、入力は大会に括り付け、出力は 1 つの割当先（トラック追従／演目固定）へ。
- **アプリ化（PWA）**: スマホ・PC のホーム画面に追加できる。つながらないときはオフラインの画面、新しい版は案内を出して切り替える。
- **運用**: 監査ログ、死活（`/healthz`）、サーバの状態の画面（LT サーバと中継サーバの CPU・メモリ・ネットワーク・接続数。直近 1 時間）、期限切れのデータの自動削除、DB のバックアップ（毎日と大会の開催中は毎時）。

文書:

- **構築手順（v2）**: [`doc/v2/13_setup.md`](doc/v2/13_setup.md)（新しいサーバに入れる・更新する）
- **仕様（v2）**: [`doc/v2/`](doc/v2/README.md)（要件・構成・認証・権限・DB・API・中継サーバ・デバイス・画面と PWA・移行・実装の計画）
- **利用マニュアル（v2）**: [`doc/usersmanual/`](doc/usersmanual/README.md)（役割ごとの使い方。v1 の版は [`v1.md`](doc/usersmanual/v1.md)）
- **セキュリティの点検の記録**: [`doc/03_security/security_audit.md`](doc/03_security/security_audit.md)（§v2）
- v1 の文書（要件・設計）は [`doc/01_requirements/`](doc/01_requirements/)・[`doc/02_design/`](doc/02_design/) に記録として残す。v1 のコードはタグ `v1-final`。

## 技術構成

- サーバ: Node.js（22.12 以上）＋ Express ＋ Socket.IO（単一プロセス）
- DB: **PostgreSQL 18**（行単位セキュリティでテナントを分ける。アプリの接続は ltcs_app／ltcs_system の 2 系統、表の所有者は ltcs_owner）
- 認証: パスキー（`@simplewebauthn/server`）。セッションは HttpOnly の Cookie
- 配信: LiveKit（`livekit-server-sdk`。トークンの署名・Webhook の検証・照合は LT が行う）
- フロント: 素の HTML/CSS/JavaScript（ビルド工程なし）。PWA（manifest・Service Worker）
- 発表者モニター（任意）: 画面の合成に `@napi-rs/canvas`（既製のバイナリ。`optionalDependencies`）と同梱のフォント（`assets/fonts/`）

## 構築（/opt 直置き・systemd）

**手順は [`doc/v2/13_setup.md`](doc/v2/13_setup.md)**（何も無いサーバから、最初の管理者がログインできるまで。更新の手順・うまくいかないときも）。流れ:

1. OS のユーザ `ltcs` を作り、`/opt/lt_comment_scroll` に展開して `npm ci --omit=dev`。CLI のラッパー `deploy/ltcs` を `/usr/local/bin/ltcs` に置く。
2. PostgreSQL 18 に 3 つのロールと DB を作る（パスワードは URL に埋め込むので、記号の無い値に。例 `openssl rand -hex 24`）。
3. `/etc/ltcs.env`（[`deploy/ltcs.env.example`](deploy/ltcs.env.example)。root:ltcs 0640）と `/etc/ltcs-owner.env`（`DATABASE_OWNER_URL`。root だけ）を置き、`sudo ltcs migrate`。
4. systemd の単位: `ltcs.service`（本体）・`ltcs-purge.timer`（毎日の掃除）・`ltcs-backup.timer`（バックアップ。先にグループ `ltcs-backup` と `/var/backups/ltcs` を作る）。
5. 最初のサーバ管理者を作る:
   `sudo ltcs tenant create …` → `sudo ltcs invite create …` → 招待リンクから登録 → `sudo ltcs user promote <自分>` → `sudo ltcs tenant add-admin <slug> <自分>`。
6. 中継サーバ（LiveKit）をつなぐ: `sudo ltcs media-server add …` → `sudo ltcs media-server test <名前>` → `sudo ltcs media-server allow <名前> --tenant <slug> --default`（これが無いと演目を作れない）。LiveKit の側には Webhook の送り先を設定する。
7. サーバ管理の画面（`/sys`）で、利用規約・プライバシーポリシー（ひな形を読み込んで書き換える）とサイト名を設定する。

CLI の一覧は `sudo ltcs help`。v1 から移すときは [`doc/v2/10_migration_cutover.md`](doc/v2/10_migration_cutover.md)（`sudo ltcs migrate-v1 …`。テナントと中継サーバも作られる）。

## Docker Compose で起動（手元の確認・別の環境向け）

```bash
cp .env.example .env          # パスワード（4 つ。記号の無い値に。例 openssl rand -hex 24）とマスターキーを埋める
docker compose up -d --build  # db（初回にロールと DB を作る）→ migrate（表を作る）→ app
docker compose exec app node src/cli.js tenant create --slug demo --name Demo
```

続き（招待リンク・最初の管理者・中継サーバ）は [`doc/v2/13_setup.md`](doc/v2/13_setup.md) §8・§9 と同じ（`sudo ltcs …` を `docker compose exec app node src/cli.js …` に読み替える）。

- パスキーは HTTPS か `http://localhost` でしか使えない。公開するときは前段で TLS を終端し、`PUBLIC_ORIGIN` をその URL にする。
- 更新は `docker compose run --rm migrate` のあと `docker compose up -d --build app`。
- 設定は [`.env.example`](.env.example)、構成は [`compose.yaml`](compose.yaml)。

## 前段のリバースプロキシ

TLS の終端は前段のリバースプロキシで行う（このリポジトリには含めない）。

- **WebSocket が必須**（Socket.IO）。`Upgrade`・`Connection` のヘッダを中継する。
- 前段の数を `TRUST_PROXY` に合わせる（レート制限・監査ログの IP は `X-Forwarded-For` から取る）。
- LiveKit の Webhook の送り先は `https://<このホスト>/api/livekit/webhook`。

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host              $host;
    proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade           $http_upgrade;     # WebSocket
    proxy_set_header Connection        "upgrade";
}
```

## 開発と試験

```bash
npm ci
npm test       # PostgreSQL の initdb・pg_ctl・pg_dump・psql が PATH に要る（使い捨てのクラスタを立てて試す）
```

- 試験は実際の PostgreSQL・HTTP・Socket.IO で動かす。画面は jsdom の上で実物の画面の JS を動かす（見た目は確かめない）。
- 一時ファイルの置き場所は `TMPDIR` で変えられる。

## ディレクトリ

```
src/            サーバ（app・server・config・cli、auth 認証・authz 権限・db・domain 業務・http API と画面のルート・
                media 中継サーバ・realtime Socket.IO・services・lcd 発表者モニターの描画）
public/         画面（HTML・js・css・icons・sw.js・legal/ 規約のひな形）
deploy/         サーバへの配置（systemd の単位・CLI のラッパー・バックアップ・env の例・docker/ の初期化・kiosk/）
test/           試験（node:test）
doc/            文書（v2/ が現行の仕様）
assets/         発表者モニターの画面に使うフォント（Source Han Sans JP Bold・SIL Open Font License 1.1）
preview-transcoder/  一括プレビューの縮小変換（中継サーバの VM で動かす）
```

## ライセンス

MIT（[LICENSE](LICENSE)）。同梱している他者の成果物（livekit-client・Stream Deck 用のライブラリ・QR コードの生成・フォント）のライセンスは [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) にあります。
