#!/usr/bin/env bash
# ラズパイ視聴 kiosk ランチャ: 電源を入れるだけで、割り当てられた会場の画面を全画面表示する。
# URL は /etc/default/ltcs-kiosk の LTCS_KIOSK_URL で指定する。v2 はキオスクの入口（/kiosk）にデバイスキーを付けて開く
# （表示する大会・トラックは管理画面の割当で決まる。doc/v2/08_devices.md §7）。
#   例: LTCS_KIOSK_URL="https://lt.example.com/kiosk#k=<デバイスキー>"
#   ※ v1 の「…/<slug>/stage/live」を直接開く形は、v2 ではログインの画面で止まる（会場の画面はログインかキオスクが要る）
set -euo pipefail

: "${LTCS_KIOSK_URL:?LTCS_KIOSK_URL を /etc/default/ltcs-kiosk に設定してください}"

# 画面ブランク / スクリーンセーバ / DPMS を抑止（無人表示のため）
xset s off || true
xset -dpms || true
xset s noblank || true

# Raspberry Pi OS は chromium-browser、環境により chromium の場合がある
BROWSER="$(command -v chromium-browser || command -v chromium)"

exec "$BROWSER" \
  --kiosk \
  --noerrdialogs \
  --disable-infobars \
  --disable-session-crashed-bubble \
  --autoplay-policy=no-user-gesture-required \
  --check-for-update-interval=31536000 \
  --app="$LTCS_KIOSK_URL"
