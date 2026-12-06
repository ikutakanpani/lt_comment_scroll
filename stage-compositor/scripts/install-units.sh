#!/usr/bin/env bash
# 利用者の systemd（systemctl --user）に常駐サービスを 2 つ置いて起動する（特権は要らない）。
#   ltcs-compose-livekit … 試験用の中継サーバ   ltcs-compose … 合成プログラム
# ログアウトの後も動かし続けるには、一度だけ: sudo loginctl enable-linger "$USER"（特権。利用者が実行）
set -euo pipefail
cd "$(dirname "$0")/.."
DIR="$PWD"
NODE="$( [ -x "$DIR/node/bin/node" ] && echo "$DIR/node/bin/node" || command -v node )"
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/ltcs-compose-livekit.service <<UNIT
[Unit]
Description=LT compose test: LiveKit (test relay)

[Service]
WorkingDirectory=$DIR/livekit
ExecStart=$DIR/livekit/livekit-server --config $DIR/livekit/livekit.yaml
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
UNIT
cat > ~/.config/systemd/user/ltcs-compose.service <<UNIT
[Unit]
Description=LT compose test: stage compositor
After=ltcs-compose-livekit.service
Wants=ltcs-compose-livekit.service

[Service]
WorkingDirectory=$DIR
ExecStart=$NODE --env-file=$DIR/.env $DIR/index.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now ltcs-compose-livekit.service ltcs-compose.service
systemctl --user --no-pager status ltcs-compose-livekit.service ltcs-compose.service | grep -E "●|Active:" || true
echo "記録を見る: journalctl --user -u ltcs-compose -f"
