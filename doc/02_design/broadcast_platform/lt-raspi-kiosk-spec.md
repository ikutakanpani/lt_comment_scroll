# ラズパイ キオスク化 仕様書（lt_comment_scroll 出力端末）

> **v2 との関係**: この文書は v1（タグ `v1-final`）の記録として残します。v2 では [08_devices.md](../../v2/08_devices.md)（v2 のデバイス（キオスクは §7））に置き換わりました。仕様書群の入口は [doc/v2/](../../v2/README.md)。

最終更新: 2026-10-25 / 対象リポジトリ: `~/lt_comment_scroll`（本番: `/opt/lt_comment_scroll`）

改訂 2026-10-25: ラズパイ側を **Raspberry Pi OS Lite 64-bit + cage + Pi OS 版 Chromium（H.264 ハードウェアデコード、起動速度優先）** に変更し、**3B+ 実機で検証済み**（HW デコード・1080p60 出力・透明カーソル・翻訳抑止・音声なし・再起動後も正常）。**Pi 4 系で構築する場合の差分を §6.9 に追加**。**電源断耐性を §6.7 に設計として追加**（Chromium プロファイル tmpfs・journald volatile・Pi 4 系は Overlay FS 標準）。§2-3・2-5 / §3 図 / §5 / §6 全面 / §7 / §9 AC-3・AC-7〜12 / §10 / §11 / §12 を更新。

このドキュメントは **別セッションで単独で読み込んで実装する**ことを前提に、背景・現状・要件・設計・ラズパイ構築手順・受け入れ基準を自己完結でまとめたもの。

---

## 0. 用語

- **会場モニター（live）**: `/<slug>/stage/live`（`public/live.html` + `live.js`）。映像 + 流れるコメント。全画面表示用。ステージ（演目）切替に自動追従。
- **コメントスクロール（display）**: `/<slug>/stage/display`（`public/display.html`）。映像なし・コメントのみの予備表示。
- **slug**: 大会（event）の秘匿識別子（URL 先頭セグメント）。
- **ラズパイ（raspi）**: デバイス台帳の `kind='raspi'`。出力専用端末。映像を publish しない（`src/http/livekitRoutes.js` の device-token は raspi を拒否）。
- **デバイスキー**: 台帳登録時に 1 度だけ平文表示される接続キー。サーバは sha256 ハッシュ（`devices.key_hash`）のみ保持。現状 raspi のキーはコード上で未使用（台帳のみ）。本仕様で **キオスクの本人識別に転用**する。

---

## 1. 目的・背景

会場の表示端末（プロジェクタ/モニタに接続したラズパイ）を電源 ON だけで所定の映像を全画面表示するキオスク端末にする。既に `deploy/kiosk/`（`start-kiosk.sh` / `ltcs-kiosk.service`）に **固定 URL を Chromium で全画面表示する素朴なキオスク成果物**が存在するが、以下が未対応:

- 表示する大会（slug）と表示モード（live / display）を **ラズパイを再設定せずに大会管理画面から制御**できない。
- ラズパイ台帳エントリ（kind=raspi, 大会への括り付け）が **キオスク表示と連携していない**（現状は台帳のみ）。

---

## 2. 確定要件（2026-10-25 ユーザー確認済み）

1. **表示対象**: ラズパイは「**自分が括り付けられた大会**」の映像を表示する。表示内容はその大会の **会場モニター（映像+流れるコメント）と同じもの**。
2. **表示モードの選択**: 各ラズパイの表示を「**会場モニター（live）**」/「**コメントスクロール（display・映像なし予備）**」から選べる。**この選択は大会管理画面（admin）から行う**。ラズパイ側の再設定は不要（管理画面の変更が端末に反映される）。
3. **対象ハード/OS**: **Raspberry Pi 3B+**（検証済み）および **Raspberry Pi 4 系（Pi 4 / Pi 400 / CM4）**（差分は §6.9）。OS は **Raspberry Pi OS Lite 64-bit + cage + Pi OS 版 Chromium**（§6）。**起動速度を優先**し、映像は **H.264 ハードウェアデコード**で表示する。Pi 5 は H.264 の HW デコーダが無いため対象外。
4. 大会管理画面からの変更（モード切替・括り付け変更）は、端末の再起動なしに**自動反映**されること（ポーリング追従）。
5. **音声は出さない**。ブラウザの翻訳プロンプト（「翻訳しますか？」）を出さない。マウスカーソルを表示しない。
6. **電源ぶち切り前提**。シャットダウン操作なしで電源を抜かれても無操作で復帰し、SD カードを壊さない構成にする（§6.7）。Pi 4 系は Overlay FS を標準で有効にする。

> 注: 「演目ごとに別のラズパイへ別出力を割り当てる」ような**演目単位のルーティングは対象外**。ラズパイは大会単位でステージ（現在表示中の演目）に追従する。

---

## 3. 全体設計（デバイスキー・リゾルバ方式）

ラズパイには **サーバのベース URL とデバイスキーだけ**を持たせ、「どの大会を・どのモードで出すか」は**サーバが解決**する。管理画面の変更を端末がポーリングで追従するため、端末を触らずに表示を変えられる。

```
[ラズパイ起動]
  systemd → cage(tty1) → Chromium --kiosk file:///opt/ltcs-kiosk/boot.html#<URL>
    （サーバ到達後に https://lt.example.com/kiosk#k=<デバイスキー> へ遷移。§6.5）
        │
        ▼
  kiosk.html / kiosk.js
    1. hash(#k=) または localStorage からキー取得（取得後 hash は消して localStorage 保存）
    2. POST /api/kiosk/resolve { key }  → { assigned, slug, mode, view, eventTitle, deviceId, label }
    3. assigned=true なら iframe.src = view（/<slug>/stage/live か /<slug>/stage/display）
       assigned=false なら「未割り当て」案内を表示
    4. 15 秒ごとに再 resolve。slug か mode が変わっていれば iframe を貼り替え
        │
        ▼
  iframe 内の live.html / display.html が従来どおり演目/コメントにリアルタイム追従
```

- **なぜ iframe か**: ラッパ（kiosk.js）側でポーリングを維持したまま、内側の表示だけ差し替えるため。内側の live/display ページは一切改修不要で再利用できる。
- **なぜデバイスキーをハッシュ(#)に載せるか**: フラグメントはサーバへ送信されずアクセスログに残らない。初回に localStorage へ退避し、以後はキー無し URL でも動作可能にする。

### 代替（簡易・後方互換）案 — 参考
バックエンド改修を避ける最小案として「管理画面が各ラズパイ用の固定 URL（slug・mode 込み）を提示し、それを端末に設定する」方法もある。ただし**モード/大会を変えるたびに端末再設定が必要**で要件 2・4 を満たさないため、本仕様では採用しない（将来の緊急回避策としてのみ記載）。

---

## 4. バックエンド変更

対象: `~/lt_comment_scroll/src`

### 4.1 DB マイグレーション（`src/db.js`）
`event_devices` に表示モード列を追加（冪等）。括り付け（event×device）単位でモードを持つ。

```sql
-- PRAGMA table_info(event_devices) に display_mode が無ければ:
ALTER TABLE event_devices ADD COLUMN display_mode TEXT NOT NULL DEFAULT 'live'; -- 'live' | 'display'
```
既存マイグレーション群（rooms.presenter_key 等）と同じ PRAGMA+ALTER パターンで追記する。

### 4.2 `src/repositories/deviceRepo.js`
以下を追加:

- `setDisplayMode(eventId, deviceId, mode)`: `UPDATE event_devices SET display_mode=? WHERE event_id=? AND device_id=?`（mode は 'live'|'display' に正規化、それ以外は 'live'）。
- `listEventsByDevice(deviceInternalId)`: デバイス→大会の逆引き。
  ```sql
  SELECT e.id, e.slug, e.title, ed.display_mode AS display_mode, ed.created_at AS assoc_created_at
  FROM event_devices ed JOIN events e ON e.id = ed.event_id
  WHERE ed.device_id = ? ORDER BY ed.created_at DESC
  ```
- `listByEvent` の SELECT を拡張し `ed.display_mode AS display_mode` も返す（admin 一覧でモード表示に使う）。

### 4.3 新エンドポイント: `POST /api/kiosk/resolve`
配置: 新規 `src/http/kioskRoutes.js`（`app.use('/api/kiosk', kioskRoutes)` を `src/server.js` に追加。`/api` 公開ルートより前に登録）。認可はデバイスキー。

- 入力: body `{ key }`（または header `X-Device-Key`）。
- 処理:
  1. `dev = deviceRepo.findByKey(key)`。`!dev || dev.kind !== 'raspi'` → **403** `{ error: { code: 'FORBIDDEN' } }`。
  2. `rows = deviceRepo.listEventsByDevice(dev.id)`。
  3. `rows.length === 0` → **200** `{ assigned:false, deviceId: dev.device_id, label: dev.label }`。
  4. それ以外は最新括り付け `r = rows[0]` を採用し **200**:
     ```json
     {
       "assigned": true,
       "deviceId": "raspi-01",
       "label": "入口モニタ",
       "slug": "<slug>",
       "eventTitle": "<大会名>",
       "mode": "live",            // 'live' | 'display'
       "view": "/<slug>/stage/live" // mode=display なら /<slug>/stage/display
     }
     ```
- 備考: 複数大会に括り付いている場合は**最新の括り付けを表示**する（運用上ラズパイは 1 大会に括り付ける想定。admin 側で明示する）。

### 4.4 admin: 括り付けモードの設定
`src/http/adminRoutes.js`（既存の括り付け API は 228–249 行付近）。

- 既存 `GET /api/admin/events/:slug/devices`: 返却に `displayMode` を含める（`listByEvent` の `display_mode` を presenter で載せる）。
- 追加 `PATCH /api/admin/events/:slug/devices/:id` body `{ displayMode: 'live'|'display' }`:
  - event 解決 → 当該 device が括り付け済みか確認 → `deviceRepo.setDisplayMode(event.id, id, displayMode)` → 更新後の一覧を返す。
- 認可は既存どおり `X-Admin-Passcode`（adminRoutes 冒頭ミドルウェア）。

### 4.5 `src/presenters.js`
`publicDevice(row)` に、`row.display_mode` が存在する場合のみ `displayMode` を含める（device 単体 API では undefined のまま、括り付け一覧 API でのみ値が入る）。キー（key_hash）は従来どおり出さない。

### 4.6 `src/server.js`
- ページルート追加: `app.get('/kiosk', sendFile('kiosk.html'))`。
- ルート登録: `app.use('/api/kiosk', kioskRoutes)`。
- **CSP 確認**: 現状 `default-src 'self'` のため**同一オリジン iframe は許可済み**（`frame-src` 未指定は `default-src` にフォールバック）。追加変更は不要。厳密化する場合のみ `frame-src 'self'` を足す。`frame-ancestors 'self'` は維持。

---

## 5. フロントエンド変更

対象: `~/lt_comment_scroll/public`

### 5.1 新規 `public/kiosk.html`
全画面 iframe + オーバーレイ案内。例:
```html
<!DOCTYPE html><html lang="ja" data-theme="light"><head>
<meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>LT Kiosk</title><link rel="stylesheet" href="/css/style.css"/>
<style>
  html,body{margin:0;height:100%;background:#000;overflow:hidden}
  *{cursor:none !important}
  #k-frame{position:fixed;inset:0;width:100vw;height:100vh;border:0}
  #k-msg{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;
    color:#fff;font-size:5vmin;text-align:center;padding:5vmin;background:#000}
  .hidden{display:none}
</style></head><body>
  <iframe id="k-frame" class="hidden" allow="autoplay; fullscreen"></iframe>
  <div id="k-msg">起動中…</div>
  <script type="module" src="/js/kiosk.js"></script>
</body></html>
```

### 5.2 新規 `public/js/kiosk.js`
責務: キー取得・resolve・iframe 制御・ポーリング追従・エラー時の自己回復。

- キー取得: `location.hash` の `#k=<key>` を読み、あれば `localStorage.setItem('ltcs_kiosk_key', key)` して `history.replaceState` で hash を除去。無ければ localStorage から読む。どちらも無ければ `#k-msg` に「キー未設定（URL に #k=… を付けてください）」を表示して終了。
- `api('/api/kiosk/resolve', {method:'POST', body: JSON.stringify({key})})`（`common.js` の `api` を利用）。
- 状態保持 `cur = { slug, mode }`。resolve 結果が前回と異なるときだけ `iframe.src = view` を更新（無駄な再読込を避ける）。
- `assigned:false` → iframe を隠し `#k-msg`「未割り当て：管理画面でこの端末（deviceId / label）を大会に括り付けてください」を表示。
- 成功 → `#k-msg` を隠し iframe を表示。
- 任意（保険）: カーソル非表示は端末側の透明カーソルテーマ（§6.5）で完結しているので必須ではない。`/kiosk` を他のブラウザで開く運用に備えるなら、iframe の `load` ごとに同一オリジンの `contentDocument` へ `<style>*{cursor:none !important}</style>` を注入する（親の CSS は iframe 内には効かない。live/display は無改修のまま）:
  ```js
  frame.addEventListener('load', () => {
    const d = frame.contentDocument; if (!d) return;
    const s = d.createElement('style'); s.textContent = '*{cursor:none !important}';
    d.head.appendChild(s);
  });
  ```
- `setInterval(resolve, 15000)` で追従。fetch 失敗時は現在の表示を維持し、次回リトライ（連続失敗が一定回数を超えたら小さく「再接続中…」表示でも可）。
- 時刻ずれ対策等は不要。再起動耐性は localStorage + systemd Restart で担保。

### 5.3 admin UI（括り付け一覧にモード選択）
`public/admin.html` / `public/js/admin.js`。

- `renderEventDevices(devices)`（admin.js 405 行付近）で、`d.kind === 'raspi'` の行にだけ **モード選択 `<select>`** を追加:
  - 選択肢: `会場モニター（映像+コメント）` = `live` / `コメントスクロール（映像なし）` = `display`。
  - 初期値 = `d.displayMode || 'live'`。
  - `change` で `PATCH /api/admin/events/<slug>/devices/<d.id>` `{ displayMode }` を呼び、成功で再描画。
- NanoKVM（kind=nanokvm）の行にはモード選択を出さない（出力専用=raspi のみ）。
- 文言補足: 括り付けセクションの説明（admin.html 131 行付近）に「ラズパイは選んだ大会の表示をキオスク端末に出します。モードは会場モニター/コメントスクロールから選べます」を追記。

---

## 6. ラズパイ セットアップ（3B+ 検証済み / Pi 4 系は 6.9 — Lite + cage + Chromium / H.264 ハードウェアデコード）

> 2026-10-25 改訂。旧版の「Desktop/X11 推奨」は廃止し、**起動速度優先の Lite 構成**と **H.264 ハードウェアデコード**を正とする。既存 `deploy/kiosk/*`（X11 前提）は本章の成果物で置き換える。

### 6.1 方針と根拠（結論: Raspberry Pi OS Lite 64-bit（Trixie）+ cage + Pi OS 同梱 Chromium）
- **起動速度 → Lite**: デスクトップ（labwc/X11・パネル・PipeWire・各種エージェント）を持たず、tty1 に `cage`（wlroots ベースの単一アプリ Wayland コンポジタ）を systemd から直接起動し、その中で Chromium を 1 枚だけ全画面表示する。ログインマネージャもデスクトップセッションも経由しない。
- **ハードウェアデコード → Pi OS 同梱 `chromium` 一択**: Pi 財団ビルドだけが V4L2 M2M（`bcm2835-codec`、`/dev/video10`）経由の H.264 HW デコードに対応する。Flatpak/Snap/他ディストリの Chromium や Firefox は VA-API 前提で Pi の V4L2 を使えず、全てソフトデコードになる。WebRTC も `<video>` と同じ GPU プロセスのデコーダを使うため、H.264 で受けていれば追加フラグなしに HW デコードが効く。Pi 3B+ / Trixie / Chromium 152 / cage で GPU プロセスが `/dev/video10` を掴んで再生する構成の動作報告あり。ただし同環境で `<video loop>` のファイル再生末尾に V4L2 デコーダが止まる不具合報告（raspberrypi/linux#7618）がある。WebRTC は終端が無いので該当しない想定だが、同じデコードパスなので AC-8 で実機確認する。
- **コーデック前提**: 3B+ の HW デコーダは **H.264 のみ・1080p30 まで**（VP8/VP9/AV1 は全 Pi で HW なし。HEVC の rpivid は Pi 4 以降）。配信が H.264・1080p・24〜30fps（`STREAM_QUALITY_PRESETS`）なので HW デコードの範囲内。**VP8 で交渉されると全部ソフトになる**ため、受信コーデックが H.264 であることを AC-8 に含める。
- **64-bit を採用**（既存方針どおり）。1GB RAM で arm64 Chromium は重めだが単一タブ運用なら実用範囲。メモリ不足が顕在化したときだけ 32-bit Lite（同じく Pi 版 chromium あり）へ切替える。
- **ボトルネックの移動**: HW デコードで CPU からデコードは消えるが、次は VideoCore IV 上の合成（1080p 動画 + 流れるコメントの DOM 描画）が律速になる。3B+ 実測では 1080p 出力のままで快適だったので、落ちる場合だけ 6.6 の順で対処する。
- **3B+ 実機での検証結果（2026-10-25）**: Trixie Lite 64-bit + cage + Chromium 152 で、1080p60 出力・1080p H.264 配信を HW デコード（GPU プロセスが `/dev/video10` を保持）で視聴し、体感は快適。再起動後も同様。CMA は既定の 256MB で枯渇なし。Chromium のログに `eglCreateContext ES 3.0 failed ... EGL_BAD_ATTRIBUTE` が数回出るが、VC4 は GLES 2.0 までなので ES2 にフォールバックするだけで無害。`00-rpi-vars` に HW デコード関連のフラグは無く、Pi 版 chromium 本体の既定で有効。
- 参考: ブラウザを捨てて GStreamer（`webrtcbin`→`v4l2h264dec`→`kmssink`）にすれば起動はさらに速いが、流れるコメント（live.html の DOM）を作り直すことになるため不採用。

### 6.2 ベースイメージ（Raspberry Pi Imager）
1. **Raspberry Pi OS Lite (64-bit)**（Trixie。Bookworm Lite 64-bit でも手順は同じ）を選択。
2. OS カスタマイズで設定して書き込む（初回起動の対話を無くす）: ホスト名、ユーザ名/パスワード（以下 `pi` と表記。実名に読み替え）、必要なら WiFi、**SSH 有効**、ロケール/TZ。有線 LAN を推奨。
3. 起動後: `sudo apt update && sudo apt full-upgrade -y && sudo reboot`。

### 6.3 パッケージ
```
sudo apt install -y --no-install-recommends cage          # Recommends の Xwayland を入れない
sudo apt install -y chromium rpi-chromium-mods fonts-noto-cjk fonts-noto-color-emoji
sudo usermod -aG video,render,input pi
```
- `chromium` は Pi OS 公式リポジトリの版（`apt-cache policy chromium` で `+rpt` 付き）。`rpi-chromium-mods` は `/etc/chromium.d/00-rpi-vars`（Pi 向け既定フラグ）と `master_preferences` を入れるだけの小パッケージで、`/usr/bin/chromium` ラッパがこれを読む。
- Lite には日本語フォントが無いので **CJK フォントは必須**（コメントが豆腐になる）。容量が厳しければ `fonts-ipaexfont` に置換可。絵文字は `fonts-noto-color-emoji`。
- 音声は出さない（確定）。PipeWire/PulseAudio は入れず、Chromium は `--mute-audio` で起動する（6.5）。

### 6.4 ブート設定（起動高速化・HW デコード）
`/boot/firmware/config.txt`（`[all]` に追記）:
```
gpu_mem=128            # firmware 側 H.264 デコーダの作業メモリ。1080p 用に 128 を確保（既定 76）
disable_splash=1       # 起動時のレインボー画面を出さない
boot_delay=0
initial_turbo=30       # 起動後 30 秒間 CPU を最大クロックに固定（force_turbo は使わない）
dtoverlay=disable-bt   # BT 不要なら。hciuart の初期化待ちが消える
dtparam=audio=off      # 音声なし（既存の dtparam=audio=on 行を書き換える）
# dtoverlay=vc4-kms-v3d は既定のまま（KMS 必須。fkms/legacy にしない）
```
`/boot/firmware/cmdline.txt`（1 行のまま末尾に追記）:
```
quiet loglevel=3 consoleblank=0 video=HDMI-A-1:1920x1080@60D
```
- `video=…@60D`: EDID が取れないプロジェクタ/切替器でも 1080p60 を強制出力（`D` = ホットプラグ未検出でも有効化）。合成負荷が厳しければ `1280x720@60D` に下げる（6.6）。
- `consoleblank=0`: コンソールブランク無効。cage/Chromium 側にスクリーンセーバは無い。

不要サービス停止（BT・起動時ネットワーク待ち・定期ジョブ・upower・cloud-init。無いユニットはエラーになるだけ）:
```
sudo systemctl disable --now bluetooth hciuart ModemManager NetworkManager-wait-online \
  apt-daily.timer apt-daily-upgrade.timer man-db.timer e2scrub_all.timer upower
sudo systemctl mask upower
sudo touch /etc/cloud/cloud-init.disabled   # 初回カスタマイズ適用後。cloud-init-main が systemd-user-sessions をネットワーク待ちに縛るのを外す
# swap は Trixie 標準の rpi-swap（zram、/etc/rpi/swap.conf）に任せる。zram-tools や dphys-swapfile は入れない/止めない
```
- `systemd-timesyncd` は**残す**（TLS 検証に時刻が要る）。`fake-hwclock` も**残す**（RTC は使わない。§6.7）。いずれも起動を**時刻同期やネットワーク到達に待たせない**。Chromium を先に上げ、接続可否は 6.5 の `boot.html` が自前でリトライする。
- `ssh` と `avahi-daemon` は保守用に残す。

### 6.5 キオスク成果物（`deploy/kiosk/` を置き換え）
配置: `/opt/ltcs-kiosk/{start-kiosk.sh,boot.html}`、`/opt/ltcs-kiosk/icons/`（透明カーソルテーマ）、`/etc/default/ltcs-kiosk`、`/etc/systemd/system/ltcs-kiosk.service`、`/etc/chromium/policies/managed/ltcs-kiosk.json`、プロファイル `/var/lib/ltcs-kiosk/profile`。旧版の X11 前提（`DISPLAY`/`XAUTHORITY`/`xset`）は全て撤去する。

**環境ファイル** `/etc/default/ltcs-kiosk`（root:root 0600。systemd が root で読む）:
```
LTCS_KIOSK_URL="https://lt.example.com/kiosk#k=<このラズパイのデバイスキー>"
```
- デバイスキーは admin でこのラズパイを登録/キー再発行した際に 1 度だけ表示される値（従来どおり）。

**systemd ユニット** `ltcs-kiosk.service` — tty1 の getty を置き換えて cage を直接起動する。`PAMName=login` で logind セッションを作るので、ログインシェル・autologin・seatd は不要:
```ini
[Unit]
Description=LTCS kiosk (cage + chromium) on tty1
Conflicts=getty@tty1.service
After=systemd-user-sessions.service getty@tty1.service
# network-online.target / time-sync.target は意図的に待たない（boot.html が接続を待つ）

[Service]
Type=simple
User=pi
PAMName=login
EnvironmentFile=/etc/default/ltcs-kiosk
Environment=WLR_LIBINPUT_NO_DEVICES=1 XCURSOR_PATH=/opt/ltcs-kiosk/icons XCURSOR_THEME=default XCURSOR_SIZE=24
ExecStartPre=-/bin/rm -rf /var/lib/ltcs-kiosk/profile
ExecStart=/opt/ltcs-kiosk/start-kiosk.sh
Restart=always
RestartSec=2
TTYPath=/dev/tty1
TTYReset=yes
TTYVHangup=yes
TTYVTDisallocate=yes
StandardInput=tty-fail
StandardOutput=journal
StandardError=journal
UtmpIdentifier=tty1
UtmpMode=user

[Install]
WantedBy=multi-user.target
```
- `WLR_LIBINPUT_NO_DEVICES=1`: キーボード/マウス未接続でも wlroots が起動を拒否しないため。
- `XCURSOR_PATH=/opt/ltcs-kiosk/icons XCURSOR_THEME=default XCURSOR_SIZE=24`: 透明カーソルテーマ（後述）だけを cage と Chromium に見せる。`XCURSOR_PATH` を自前ディレクトリに限定することで、システムの Adwaita 等にフォールバックして見えるカーソルが出ることを防ぐ。
- `systemctl status ltcs-kiosk` が `Tasks: 0` と表示し cage の PID に `‣` が付くのは、pam_systemd がプロセスをセッション scope へ移すためで正常。
- `Restart=always`: Chromium/cage が落ちても自動復帰（既存方針を踏襲）。
- `ExecStartPre` でプロファイルを毎回捨てる（置き場は tmpfs、§6.7）。クラッシュ後の `SingletonLock` 残骸や壊れた LevelDB を引きずらない。

**Chromium ポリシー** `/etc/chromium/policies/managed/ltcs-kiosk.json`（Debian 系 chromium の managed policy。翻訳プロンプト抑止と、キオスクで不要な UI の停止）:
```json
{
  "TranslateEnabled": false,
  "DefaultBrowserSettingEnabled": false,
  "PasswordManagerEnabled": false,
  "BrowserSignin": 0,
  "MetricsReportingEnabled": false,
  "BackgroundModeEnabled": false,
  "PromotionsEnabled": false,
  "AutoplayAllowlist": ["https://lt.example.com"]
}
```
- 適用確認は `chrome://policy`。未知のポリシー名は警告になるだけで致命ではない。

**ランチャ** `/opt/ltcs-kiosk/start-kiosk.sh`:
```bash
#!/bin/bash
set -u
: "${LTCS_KIOSK_URL:?LTCS_KIOSK_URL が未設定}"
PROFILE="${LTCS_KIOSK_PROFILE:-/var/lib/ltcs-kiosk/profile}"   # 実行ユーザが書けること
ENC_URL=$(python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1],safe=""))' "$LTCS_KIOSK_URL")
exec cage -d -- chromium \
  --ozone-platform=wayland \
  --kiosk --noerrdialogs --disable-infobars --no-first-run \
  --disable-session-crashed-bubble --disable-features=TranslateUI \
  --lang=ja --mute-audio \
  --autoplay-policy=no-user-gesture-required \
  --password-store=basic \
  --check-for-update-interval=31536000 \
  --disk-cache-size=8388608 \
  --user-data-dir="$PROFILE" \
  "file:///opt/ltcs-kiosk/boot.html#${ENC_URL}"
```
- HW デコードは Pi OS 版 chromium（+ `rpi-chromium-mods`）で既定有効。**ランチャ側では明示フラグを足さない**。切り分け用: `--disable-accelerated-video-decode` を付けるとソフトに落ちる。逆に `chrome://gpu` が Software only の場合は `/etc/chromium.d/00-rpi-vars` の有無を確認し、無ければ `CHROMIUM_FLAGS` に `--enable-accelerated-video-decode` を足す。
- URL は `--app=` ではなく `--kiosk` の位置引数で渡す（`file://` → `https://` のオリジン遷移で app ウィンドウの制約を踏まないため）。
- `--user-data-dir`（`/var/lib/ltcs-kiosk/profile`）は **tmpfs 上**（§6.7。fstab で `/var/lib/ltcs-kiosk` を 64MB の tmpfs にする）。キーは毎回 URL で渡るのでプロファイルに保持すべき物は無く、起動のたびに作り直す。Chromium の SD 書き込みがゼロになり、電源断で壊れる物が無くなる。代償はプロファイル生成の 1〜3 秒。`--disk-cache-size=8388608` で RAM 使用を抑える（WebRTC 視聴にキャッシュは要らない）。
- 翻訳プロンプト: ポリシー `TranslateEnabled=false` で機能ごと無効化し、`--lang=ja` で UI 言語をページ（`lang="ja"`）と揃える。`--disable-features=TranslateUI` は保険。
- 音声: `--mute-audio` で Chromium の出力を常時ミュート（PipeWire 等は入れない。`dtparam=audio=off` と併せて音は一切出ない）。
- カーソル非表示: **透明カーソルテーマ**で解決する（3B+ で検証済み。再起動後も有効）。cage（wlroots）も Chromium（libwayland-cursor）もカーソル画像を Xcursor テーマから読むので、よく使われる名前を全て 1×1 透明画像にしたテーマを `XCURSOR_PATH` で唯一のテーマとして与える。cage が起動直後に描く矢印も、Chromium がページの CSS に応じて差し替えるカーソルも全部透明になり、マウスを挿したまま動かしても出ない。udev でマウスを隠す方式（cage がポインタ無しでもカーソルを描くため効かなかった）や、ページ側の `cursor:none`（親の CSS は iframe 内に効かない）には依存しない。`boot.html` / `kiosk.html` の `*{cursor:none}` は残して良いが必須ではない。
- `rpi-chromium-mods` の `00-rpi-vars` は `--force-renderer-accessibility --enable-remote-extensions` のみ（HW デコード関連のフラグは無く、Pi 版 chromium 本体の既定で有効。実機確認済み）。`--force-renderer-accessibility` はキオスクには不要で renderer の負荷になるので、`00-rpi-vars` から削ってよい（任意。CPU を比較して判断）。

**透明カーソルテーマ生成** `deploy/kiosk/make-blank-cursors.py`（`sudo python3` で実行。xcursorgen 不要。`/opt/ltcs-kiosk/icons/default/cursors/*` と `Adwaita → default` のシンボリックリンクを作る）:
```python
#!/usr/bin/env python3
# Xcursor ファイルを直接生成: header(16) + toc(12) + image chunk(36 + 1px ARGB=0)
import struct, os
names = """default left_ptr arrow top_left_arrow left-arrow pointer pointing_hand hand hand1 hand2
openhand grab closedhand grabbing text xterm ibeam crosshair cross move fleur all-scroll wait watch
progress left_ptr_watch help question_arrow context-menu not-allowed crossed_circle forbidden no-drop
copy dnd-copy link alias dnd-link dnd-move dnd-none cell plus vertical-text zoom-in zoom-out
col-resize row-resize ew-resize ns-resize nesw-resize nwse-resize n-resize s-resize e-resize w-resize
ne-resize nw-resize se-resize sw-resize sb_h_double_arrow sb_v_double_arrow h_double_arrow v_double_arrow
top_side bottom_side left_side right_side top_left_corner top_right_corner bottom_left_corner
bottom_right_corner fd_double_arrow bd_double_arrow X_cursor size_all size_hor size_ver size_fdiag size_bdiag""".split()
hdr = struct.pack('<4sIII', b'Xcur', 16, 0x10000, 1)
toc = struct.pack('<III', 0xfffd0002, 24, 28)
img = struct.pack('<IIIIIIIII', 36, 0xfffd0002, 24, 1, 1, 1, 0, 0, 0) + struct.pack('<I', 0)
base = '/opt/ltcs-kiosk/icons'
d = os.path.join(base, 'default', 'cursors')
os.makedirs(d, exist_ok=True)
for n in names:
    open(os.path.join(d, n), 'wb').write(hdr + toc + img)
open(os.path.join(base, 'default', 'index.theme'), 'w').write('[Icon Theme]\nName=default\n')
alias = os.path.join(base, 'Adwaita')          # GTK 経由でテーマ名が Adwaita になっても同じ物を返す
if not os.path.islink(alias):
    os.symlink('default', alias)
```
- 名前は Chromium（`wayland_cursor_factory` が引く X カーソル名）と cage（`default`/`left_ptr`）が要求するものを網羅している。足りない名前があると Chromium は内蔵ビットマップの矢印にフォールバックして見えてしまうので、増やす場合はこのリストに追加する。
- 保守でマウスを使いたいときは、SSH から `sudo systemctl stop ltcs-kiosk` → `WLR_LIBINPUT_NO_DEVICES=1 cage -- chromium --ozone-platform=wayland`（環境変数を付けずに起動すれば通常のカーソルが出る）。

**接続待ちページ** `/opt/ltcs-kiosk/boot.html` — RTC 無し・DHCP 前・NTP 前でも Chromium を先に上げ、サーバに到達できた時点で本番 URL へ遷移する。TLS エラー（時刻未同期で証明書が未来日付）やリンク未確立では `fetch` が例外になるのでそのままリトライする:
```html
<!doctype html><html lang="ja"><meta charset="utf-8"><title>LT Kiosk boot</title>
<style>*{cursor:none}html,body{margin:0;height:100%;background:#000;color:#777;font:4vmin sans-serif;display:flex;align-items:center;justify-content:center}</style>
<div id="m">接続中…</div>
<script>
const target = decodeURIComponent(location.hash.slice(1));
const probe = new URL('/kiosk', target).href;        // フラグメント(#k=)はプローブに載らない
let n = 0;
(async function go(){
  n++;
  try {
    await fetch(probe, {method:'HEAD', mode:'no-cors', cache:'no-store'});
    location.replace(target);                        // #k=… ごと本番へ。以降は kiosk.js が担当
  } catch (e) {
    document.getElementById('m').textContent = '接続中… (' + n + ')';
    setTimeout(go, Math.min(1000 * n, 5000));
  }
})();
</script>
```
- `mode:'no-cors'` なのでサーバ側に CORS/CSP の追加設定は不要（opaque 応答でよい。到達できたかだけを見る）。
- 導入:
```
sudo install -d -m0755 /opt/ltcs-kiosk
sudo install -m0755 deploy/kiosk/start-kiosk.sh /opt/ltcs-kiosk/
sudo install -m0644 deploy/kiosk/boot.html /opt/ltcs-kiosk/
sudo install -d -m0755 /etc/chromium/policies/managed
sudo install -m0644 deploy/kiosk/ltcs-kiosk-policy.json /etc/chromium/policies/managed/ltcs-kiosk.json
sudo python3 deploy/kiosk/make-blank-cursors.py                                  # 透明カーソルテーマ
sudo install -m0600 deploy/kiosk/ltcs-kiosk.env.example /etc/default/ltcs-kiosk   # キーを書き込む
sudo install -d -m0700 -o pi -g pi /var/lib/ltcs-kiosk
echo "tmpfs /var/lib/ltcs-kiosk tmpfs size=64m,uid=$(id -u pi),gid=$(id -g pi),mode=0700,nosuid,nodev 0 0" | sudo tee -a /etc/fstab >/dev/null
sudo systemctl daemon-reload && sudo mount /var/lib/ltcs-kiosk                    # プロファイルを tmpfs に（§6.7）
sudo install -d /etc/systemd/journald.conf.d
printf '[Journal]\nStorage=volatile\nRuntimeMaxUse=16M\n' | sudo tee /etc/systemd/journald.conf.d/ltcs-kiosk.conf >/dev/null   # journal を RAM に（§6.7）
sudo cp deploy/kiosk/ltcs-kiosk.service /etc/systemd/system/ && sudo systemctl daemon-reload
sudo systemctl enable ltcs-kiosk && sudo reboot
```
- 動作: 電源 ON → systemd → cage（tty1）→ Chromium が `boot.html` を即表示 → サーバ到達で `/kiosk#k=` に遷移 → `/api/kiosk/resolve` → 割り当て大会の映像を HW デコードで全画面表示。
- **初回起動の注意（3B+ で実際に発生）**: セットアップ直後の初回起動は Chromium のプロファイル生成と各サービスの初期化で SD の I/O が飽和し、Chromium のネットワークサービスが落ちて `boot.html` の読み込みごと消え、白画面（カーソルのみ）で止まることがある。GPU 経路の故障ではない。**セットアップ後は必ずもう一度再起動し、2 回目以降の起動で判定する**。再発する場合は `journalctl -b -u ltcs-kiosk -o cat | grep -i 'network service'` を確認。

### 6.6 HW デコードの確認と性能チューニング
確認（AC-8）:
1. live モード再生中に GPU プロセスが V4L2 デコーダを開いているか: `ls -l /proc/$(pgrep -f -- --type=gpu-process)/fd | grep video` → `/dev/video10` が出れば HW デコード中。
2. `top` で Chromium 群の CPU 合計。3B+ の 1080p30 ソフトデコードは全コア張り付きになるので、明確に低ければ HW。
3. 詳細（キーボードを挿して一時的に）: `sudo systemctl stop ltcs-kiosk` → `WLR_LIBINPUT_NO_DEVICES=1 cage -- chromium --ozone-platform=wayland` でキオスク無しに起動し、1 タブで live ページ、別タブで `chrome://webrtc-internals`。`inbound-rtp` の `decoderImplementation` が `ExternalDecoder(...)`／`powerEfficientDecoder: true`、コーデックが `video/H264` であること。`FFmpeg` なら H.264 ソフト、`libvpx` なら VP8 で交渉されている（publisher/SFU 側を H.264 に戻す）。`chrome://gpu` の Video Decode が Hardware accelerated であることも確認。
4. simulcast/adaptiveStream のレイヤ切替（受信解像度変化）時に映像が止まらないか（意図的に帯域を絞って確認）。
5. 翻訳バブルが出ないこと（`chrome://policy` に `TranslateEnabled: false` が載る）、マウスを挿して動かしてもカーソルが出ないこと（透明テーマ）、音が出ないこと。

チューニング（3B+ 実測では 1080p 出力のままで快適。コマ落ちが出た場合のみ、優先度順）:
1. **出力解像度を 720p に**（`video=HDMI-A-1:1280x720@60D`）。デコードは 1080p のまま HW、合成画素数が 44% に減る。
2. **配信を 720p に**（`STREAM_QUALITY_PRESETS` / admin の `stream_quality`）。デコード・合成とも軽くなる。
3. **レイヤ切替の抑止**: 受信解像度が途中で変わると V4L2 デコーダの再初期化が走る。切替時に止まる症状が出たら live.js で `VideoQuality.HIGH` 固定（`setVideoQuality`）か publisher 側 `simulcast: false`（§12）。
4. それでも厳しい端末は **display モード**運用、映像出力は Pi 4 以降へ。

起動時間（AC-9）: `systemd-analyze` / `systemd-analyze blame` / `journalctl -b -u ltcs-kiosk` で内訳を取り、電源 ON → 映像表示をストップウォッチで記録する。目安 **30 秒前後**（microSD A1/A2、Chromium 2 回目以降の起動）。超える場合は blame 上位から潰す。

### 6.7 電源断耐性（ぶち切り前提の設計）
前提: 会場では電源を抜いて片付ける。シャットダウン操作は要求しない。ext4 ジャーナル + `fsck.repair=yes`（Pi OS 既定の cmdline）で起動時に自動修復されるが、**書き込み中に電源を切られた microSD は FTL ごと壊れることがあり、これはジャーナルでは防げない**。方針は「定常時に SD へ書かない」。

**共通（3B+ / Pi 4 系とも）**
1. **Chromium プロファイルを tmpfs に**（§6.5 の fstab 行・`ExecStartPre` の削除・`--disk-cache-size`）。起動後 1 分間に集中する Chromium の SD 書き込みがゼロになる。tmpfs は 64MB 上限（通常使用 20〜30MB）。
2. **journald を RAM に**（§6.5 の `journald.conf.d/ltcs-kiosk.conf`: `Storage=volatile` / `RuntimeMaxUse=16M`）。`journalctl -b` は現在の起動分だけ見られる。過去 boot のログは残らないので、不具合調査のときだけこのファイルを外す。
3. **時刻（RTC は使わない）**。`fake-hwclock`（毎時保存）+ `systemd-timesyncd`。短い停電なら保存済みの時刻で TLS が通り、古くなっていても NTP 同期まで `boot.html` が待つ。前提は**会場ネットで NTP（123/UDP）が通ること**。通らない会場なら `/etc/systemd/timesyncd.conf` の `NTP=` をルータか `lt` ホストに向けておく。
4. **カードと電源**: High Endurance 系の microSD を使い、設定完了後に Imager/`dd` でクローンした**予備カードを現地に持つ**（最速の復旧手段。デバイスキーも入っているので同一端末用）。`vcgencmd get_throttled` が `0x0` であること（電圧降下はカード破損の主因。3B+ は 5V 2.5A 以上の電源）。
5. **やってはいけないこと**: `apt full-upgrade` 中の電源断（FAT の boot パーティションとカーネルが中途半端になり、起動不能になり得る）。

**Pi 4 系（2GB 以上）は Overlay FS を標準で有効にする**
root を読み取り専用 + RAM オーバレイにし、`/boot/firmware` も RO にする。定常時の SD アクセスが読み込みだけになり、FS 破損・FTL 破損・fsck 失敗の三つが実質消える。
```
sudo raspi-config nonint enable_overlayfs
sudo raspi-config nonint enable_bootro
sudo reboot
findmnt / -o SOURCE,FSTYPE; findmnt /boot/firmware -o OPTIONS   # / が overlay、/boot/firmware が ro
df -h /                                   # upper(tmpfs) の使用量。free -m と合わせて RAM 余裕を見る
```
- 書き込みは全部 RAM に行く。共通対策 1・2 で大物（Chromium プロファイル・journal）は既に RAM 側に寄せてあるので、Overlay による増分は数十 MB。
- 設定変更・apt 更新のときは Overlay だけ外す → 作業 → 戻す。**Overlay 有効中は `/etc/fstab` が RAM 上なので `disable_bootro` は効かない**（再起動で消える）。boot RO は fstab に残したまま、必要なときだけ `remount,rw` する:
  ```
  sudo mount -o remount,rw /boot/firmware && sudo raspi-config nonint disable_overlayfs && sudo reboot
  # 再起動後: root は書き込み可。/boot/firmware も触るなら sudo mount -o remount,rw /boot/firmware
  # 作業（apt 等）
  sudo mount -o remount,rw /boot/firmware && sudo raspi-config nonint enable_overlayfs && sudo reboot
  findmnt / -o FSTYPE                      # overlay に戻ったことを確認（戻し忘れ防止）
  ```
- `enable_overlayfs` は `update-initramfs` を走らせるので 3B+ では 1〜2 分かかる。`nonint` が無い版なら対話の `sudo raspi-config` → Performance Options → Overlay File System で同じ。
- Overlay 下では `fake-hwclock` の毎時保存が RAM に行って残らないため、毎回「Overlay を有効にした時点」の時刻から起動する。証明書の有効期間（Let's Encrypt なら更新ごとに 90 日）を過ぎると NTP 同期まで TLS が通らず `boot.html` が待つ。会場ネットで NTP が通ることが前提（共通 3）。
- **3B+（1GB）でも有効化済み（2026-10-25 実測）**: 共通対策適用後 avail 374MB → Overlay 有効後 313MB、upper(tmpfs) 使用 0.6MB、HW デコード・映像とも変化なし。zram は rpi-swap が再計算して 427MB（RAM の 50%）になり、live 視聴中の使用 75MB 程度。`vmstat 5 3` で `si`/`so` が回り続けないことだけ定期確認する。
- Trixie の raspi-config は `overlayroot` パッケージを使う。本物の root は `/media/root-ro`（ext4, ro）、RAM 側は `/media/root-rw`（tmpfs, RAM の 50% 上限）にマウントされ、`/` はその overlay。`/boot/firmware` は overlay の外（FAT を直接 ro マウント）。

**Overlay 有効中に設定を変える（再起動 1 回で済ませる）**
`/` 配下への書き込みは RAM に行き再起動で消えるので、デバイスキー・WiFi・ホスト名などは本物の root に書く。方法は 2 つ。小さい設定ファイルを書いたら**すぐ再起動**が作法（overlayfs 的には下層の直接変更は未定義扱い。apt はこの方法でやらない）。
- 直接編集（`overlayroot-chroot` = 本物の root を rw で chroot。抜けると ro に戻る）:
  ```
  sudo overlayroot-chroot
  nano /etc/default/ltcs-kiosk        # デバイスキー変更。/etc/hostname, /etc/hosts 等も同様
  exit
  sudo reboot
  ```
- RAM 上で試してから写す（WiFi のように動作確認してから確定したいもの。nmcli は chroot 内では NetworkManager に届かない）:
  ```
  sudo nmcli dev wifi connect '<SSID>' password '<PSK>'          # まず RAM 上で接続確認
  sudo mount -o remount,rw /media/root-ro
  sudo cp -a /etc/NetworkManager/system-connections/*.nmconnection /media/root-ro/etc/NetworkManager/system-connections/
  sudo mount -o remount,ro /media/root-ro
  ```
- `config.txt` / `cmdline.txt` は overlay の外なので remount だけ（次回起動から有効）:
  ```
  sudo mount -o remount,rw /boot/firmware && sudo nano /boot/firmware/config.txt && sudo mount -o remount,ro /boot/firmware
  ```
- apt 更新・カーネル更新・パッケージ追加は上の「外す → 作業 → 戻す」で行う。

**復帰動作**: 電源再投入 → fsck（必要時）→ cage → `boot.html` → `/kiosk`。無操作。LiveKit への再接続はページ再読込で view-token を取り直すだけで、サーバ側に端末の状態は無い。

### 6.8 既存 live/display 画面の確認事項
- 会場モニター（live）は**上部バナーを撤去済み**で映像+流れるコメントのみ。iframe にフルサイズ表示して問題ない。
- 手動全画面ボタンは無いが、cage + Chromium `--kiosk` と iframe 100vw/100vh で全画面になる。

### 6.9 Raspberry Pi 4 系（Pi 4 / Pi 400 / CM4）で構築する場合の差分
手順（6.2〜6.6）と成果物（6.5）は 3B+ と共通。違いは以下だけ。

| 項目 | 3B+（検証済み） | Pi 4 系 |
|---|---|---|
| SoC / GPU | BCM2837B0 / VideoCore IV（GLES 2.0。`eglCreateContext ES 3.0 failed` のログは無害） | BCM2711 / VideoCore VI（GLES 3.1。ES3 のエラーは出ない） |
| RAM | 1GB（arm64 Chromium 単一タブでぎりぎり実用） | **2GB 以上を推奨**。1GB モデルは 3B+ と同じ扱い |
| H.264 HW デコード | 1080p30 まで。`/dev/video10` | 1080p60 まで。同じ `/dev/video10`（別途 HEVC の rpivid `/dev/video19` があるが本件では未使用） |
| HDMI | 1 ポート = `HDMI-A-1` | micro-HDMI 2 ポート。**HDMI0（USB-C 電源側）**に接続 = `HDMI-A-1`。HDMI1 を使うなら cmdline の `video=` を `HDMI-A-2` にする |
| config.txt | 6.4 のとおり | 同じ（`[all]` に追記）。`[pi4]` 既定の `arm_boost=1` / `max_framebuffers=2` は触らない。`gpu_mem=128` も同じ |
| 停止するサービス | 6.4 のとおり | 6.4 に加えて `rpi-eeprom-update`（先に `sudo rpi-eeprom-update -a && sudo reboot` で EEPROM を最新にしてから `sudo systemctl disable rpi-eeprom-update`。毎回の起動チェックと不意の EEPROM 書換えを避ける） |
| 期待性能 | 1080p30 で快適（実測） | 余裕あり。6.6 のチューニング（720p 等）は原則不要 |
| 起動時間 | 目安 30 秒前後 | SD インターフェースと CPU が速い分だけ短い。さらに詰めるなら USB SSD ブート（Imager で USB に書き込むだけ。電源断にも SD より強い） |
| 電源断耐性 | §6.7 の共通対策（プロファイル tmpfs・journald volatile・予備カード）+ Overlay FS（1GB でも有効化済み、avail 313MB） | 共通対策に加えて **Overlay FS + boot RO を標準で有効**（§6.7）。RAM に余裕があるので代償なし |

- 検証項目（AC-3〜AC-11）と確認コマンド（`/dev/video10` の確認など）は同一。
- 2 台目以降は検証済みカードのイメージから複製し、個体差分（hostname / hosts / デバイスキー / SSH ホスト鍵 / machine-id）だけを本物の root に書き換える（手順書 `lt-raspi-kiosk-pi4-setup.md` §13。Overlay 下では自動再生成に任せると毎回起動で作り直しになるので、PC での直接編集か `overlayroot-chroot` で置く）。
- cage/wlroots・Chromium の Wayland 経路は Pi 4 のデスクトップ既定（labwc）と同じ V3D ドライバなので、3B+ より枯れている。
- Pi 5 は H.264 の HW デコーダが無く、本構成（H.264 配信）では対象外（6.1）。

---

## 7. セキュリティ考慮
- デバイスキーは秘密情報。`/etc/default/ltcs-kiosk` は root:root・`0600`（§6.5）。物理的に管理された端末のみに配布。
- `#k=` フラグメントはサーバ送信・ログ記録されないが、初回に localStorage へ退避したら URL からは消える実装にする（kiosk.js）。
- `POST /api/kiosk/resolve` は**キーが有効な raspi でなければ 403**。slug や大会内容は漏らさない。
- raspi は映像 publish 不可（既存 device-token の raspi 拒否を維持）。resolve は視聴 URL を返すだけで視聴トークンは返さない（トークンは iframe 内 live.js が従来どおり `/api/livekit/view-token` で取得）。
- デバイスキーは Chromium のコマンドライン引数経由で `ps`/`/proc` から読める（従来構成と同じ）。端末は単一ユーザ・物理管理前提のため許容。`/etc/default/ltcs-kiosk` は root:root 0600（systemd が root で読むため実行ユーザに読ませる必要はない）。

---

## 8. 影響範囲・非互換
- 既存機能への破壊的変更なし。追加のみ（新テーブル列・新ルート・新ページ）。
- `event_devices.display_mode` はデフォルト `'live'` で、既存括り付けは自動的に会場モニター扱い。
- NanoKVM 運用・演目ソース切替・参加者自動追従には影響しない。

---

## 9. 受け入れ基準（AC）
- **AC-1**: admin で raspi を登録し大会へ括り付けると、括り付け一覧にモード選択（会場モニター/コメントスクロール）が表示される（nanokvm には出ない）。
- **AC-2**: `POST /api/kiosk/resolve` に有効な raspi キーで叩くと、括り付け大会の `slug` / `mode` / `view` が返る。未括り付けなら `assigned:false`。無効キー/非 raspi は 403。
- **AC-3**: ラズパイの電源を入れるだけで（ログイン・操作なし）`boot.html` → `https://lt.example.com/kiosk#k=<key>` と遷移し、割り当て大会の会場モニターが全画面表示される。URL から hash が消えても再読込で動作継続（localStorage）。
- **AC-4**: admin でモードを「コメントスクロール」に変更すると、**端末を触らず 15 秒以内に** iframe が `/<slug>/stage/display` に切り替わる。live に戻すと会場モニターに戻る。
- **AC-5**: admin で括り付け大会を別大会に変更すると、15 秒以内にその大会の表示へ切り替わる。括り付けを全解除すると「未割り当て」案内になる。
- **AC-6**: 演目/ソース切替・コメント投稿が iframe 内で従来どおりリアルタイム反映される（live モード）。
- **AC-7**: **Pi 3B+ 実機で live モード（1080p30・H.264）の体感を確認**。コマ落ちが実用に耐えない場合は §6.6 の順（出力 720p → 配信 720p → レイヤ固定 → display 運用）に当て、採用した設定を記録する。
- **AC-8（HW デコード）**: live 再生中に GPU プロセスが `/dev/video10` を開いており、`chrome://webrtc-internals` の `inbound-rtp` で `decoderImplementation` が `ExternalDecoder`、コーデックが `video/H264` であること（§6.6）。ソフトデコード（`FFmpeg`/`libvpx`）で動いている状態は不合格。レイヤ切替時に映像が止まらないことも確認。
- **AC-9（起動）**: 電源 ON から映像表示まで**無操作**（ログイン・クリック不要）で到達し、所要時間を計測して記録する（目安 30 秒前後、Chromium 2 回目以降の起動）。
- **AC-10（自己回復）**: LAN 未接続/サーバ未到達で起動しても「接続中…」のまま待ち、到達後に自動で表示へ進む。`pkill chromium` 後 5 秒以内に再表示する。電源断→再投入で無操作で復帰する。
- **AC-11（表示まわり）**: 「翻訳しますか？」のバブル/バーが出ない。マウスを挿して動かしても画面にカーソルが出ない（透明カーソルテーマ）。音声が出ない。（3B+ で確認済み）
- **AC-12（Pi 4 系）**: §6.9 の差分を適用した Pi 4 系でも AC-3〜AC-11 が通る。HDMI0 で 1080p60 出力、`/dev/video10` で HW デコード。
- **AC-13（電源断）**: 映像表示中に電源を抜いて再投入を 10 回繰り返しても毎回無操作で映像まで復帰し、`journalctl -b | grep -i fsck` にエラーが無い。Overlay 有効機は `mount` で `/` が overlay、`/boot/firmware` が ro。`/var/lib/ltcs-kiosk` が tmpfs であること。

---

## 10. 作業タスク（実装チェックリスト）
1. [ ] `db.js`: `event_devices.display_mode` マイグレーション追加。
2. [ ] `deviceRepo.js`: `setDisplayMode` / `listEventsByDevice` 追加、`listByEvent` に `display_mode` 追加。
3. [ ] `presenters.js`: `publicDevice` に条件付き `displayMode`。
4. [ ] `kioskRoutes.js` 新設（`POST /resolve`）、`server.js` に `/api/kiosk` と `/kiosk` ページ登録。
5. [ ] `adminRoutes.js`: 括り付け一覧に `displayMode` 返却、`PATCH .../devices/:id` 追加。
6. [ ] `public/kiosk.html` / `public/js/kiosk.js` 新設。
7. [ ] `public/admin.html` + `admin.js`: raspi 括り付け行にモード選択 UI。
8. [ ] `deploy/kiosk`: `start-kiosk.sh` / `ltcs-kiosk.service` を cage/Wayland 版に書き換え、`boot.html` / `ltcs-kiosk.env.example` / `ltcs-kiosk-policy.json` / `make-blank-cursors.py` / README（§6 の手順）を追加。
9. [ ] ローカル構文チェック（`node --check`）→ LT へデプロイ（§11 手順）→ AC 検証。
10. [ ] Pi 3B+（Lite + cage）を §6.2〜6.5 で構築し、AC-3〜AC-11 を確認（端末側は 2026-10-25 に 1 台で確認済み。サーバ側 §4・§5 の実装後に AC-1〜6 を通す）。
11. [ ] Pi 4 系を §6.9 の差分込みで構築し、AC-12 を確認。
12. [ ] 電源断耐性（§6.7）: 全台にプロファイル tmpfs・journald volatile・Overlay FS（3B+ 1 台は適用済み）・予備カードを適用し、AC-13 を確認。Overlay の「外す → 戻す」サイクルを本番前に 1 度通しておく。

---

## 11. 参考: 環境・デプロイ

- **本番ホスト**: `lt`（社内 LAN の中。Arch, node v26 系。サービス実行ユーザ `ltcs`）。
- **アプリ本番パス**: `/opt/lt_comment_scroll`。systemd `ltcs.service`（`EnvironmentFile=/etc/ltcs.env`, port 8080）。公開 URL `https://lt.example.com`。
- **LiveKit SFU**: `vm1`（`wss://webrtc.example.com`）。
- **デプロイ手順（静的/サーバ共通の型）**:
  ```bash
  # 例（サーバ側 .js を変更したらサービス再起動が必要／public の静的のみなら再起動不要）
  scp <files> lt:/tmp/
  ssh lt 'sudo -n cp /tmp/<f> /opt/lt_comment_scroll/<path> && sudo -n chown ltcs:ltcs /opt/lt_comment_scroll/<path>'
  # DB マイグレーションやルート追加（サーバコード変更）時:
  ssh lt 'sudo -n systemctl restart ltcs.service && sudo -n systemctl is-active ltcs.service'
  ```
  - `src/` を変更した場合（本仕様の 4 章）は **`ltcs.service` の再起動が必要**（DB マイグレーションは起動時に実行）。
  - `public/` のみ（HTML/JS/CSS）は静的配信のため再起動不要。
- **admin 認可**: `X-Admin-Passcode`（値は `/etc/ltcs.env` の `ADMIN_PASSCODE`）。
- **関連ファイル索引**:
  - キオスク: `deploy/kiosk/start-kiosk.sh`, `deploy/kiosk/ltcs-kiosk.service`, `deploy/kiosk/boot.html`, `deploy/kiosk/ltcs-kiosk.env.example`, `deploy/kiosk/ltcs-kiosk-policy.json`, `deploy/kiosk/make-blank-cursors.py`（§6.5）
  - 構築手順書（実行順）: `deploy/kiosk/README.md` ← `lt-raspi-kiosk-pi4-setup.md`（Pi 4 系向け。3B+ は §6.9 の差分を逆に読む）
  - ステージ画面: `public/live.html`/`js/live.js`（live）, `public/display.html`（display）
  - デバイス台帳: `src/repositories/deviceRepo.js`, `src/db.js`（devices / event_devices）
  - admin 括り付け: `src/http/adminRoutes.js`（228–249 行付近）, `public/js/admin.js`（renderEventDevices 405 行付近）
  - ソース解決/トークン: `src/services/sourceResolve.js`, `src/http/livekitRoutes.js`
  - CSP/ルート: `src/server.js`（CSP 27–39 行, ルート 86–96 行付近）

---

## 12. 未決事項（実装前に確認推奨）
- 配信画質（1080p 固定）: HW デコードで 1080p30 のデコード自体は賄えるため、下げるかは合成負荷の実測（AC-7）で決める。先に出力側 720p（§6.6）を試す。
- simulcast/adaptiveStream のレイヤ切替で V4L2 デコーダの再初期化が問題になるか（AC-8）。問題なら live.js のレイヤ固定か publisher 側 simulcast off。
- 3B+ の Overlay FS は有効化済み（§6.7）。会場本番の長時間視聴で `vmstat` の si/so を一度確認する。
- Pi 4 系の調達: RAM 容量（2GB 以上推奨）と、SD か USB SSD ブートか（§6.9）。
- ラズパイを複数大会に括り付ける運用があるか（基本は 1 大会想定。複数時は最新括り付けを表示）。
- モード/大会変更の反映を**ポーリング 15 秒**で十分とするか、Socket.IO 即時反映に格上げするか（まずはポーリングで実装）。
