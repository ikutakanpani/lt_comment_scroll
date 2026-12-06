#!/usr/bin/env bash
# テストサーバの用意（特権は要らない。すべてこのディレクトリの中に置く）。何度実行してもよい（あるものは作り直さない）。
#   scripts/setup.sh [LAN の IP]
# すること: ①Node.js（無ければ ./node へ）②依存（npm ci）③試験用の中継サーバ（./livekit）と設定 ④証明書（./certs）⑤.env
set -euo pipefail
cd "$(dirname "$0")/.."
IP="${1:-$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "src") print $(i + 1)}')}"
[ -n "$IP" ] || { echo "LAN の IP が分かりません。引数で渡してください" >&2; exit 2; }
LIVEKIT_VERSION="${LIVEKIT_VERSION:-1.13.11}"
NODE_LINE="${NODE_LINE:-latest-v24.x}"
umask 077
echo "== LAN の IP: $IP"

# ① Node.js（20.6 以上があればそれを使う）
if [ -x node/bin/node ]; then
  PATH="$PWD/node/bin:$PATH"
elif ! command -v node >/dev/null || ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>20||(a===20&&b>=6)?0:1)'; then
  echo "== Node.js を ./node へ入れます（$NODE_LINE）"
  base="https://nodejs.org/dist/$NODE_LINE"
  curl -fsSL "$base/SHASUMS256.txt" -o /tmp/node-shasums.$$
  file="$(grep -o 'node-v[0-9.]*-linux-x64\.tar\.xz' /tmp/node-shasums.$$ | head -1)"
  curl -fsSL "$base/$file" -o "/tmp/$file"
  (cd /tmp && grep " $file\$" node-shasums.$$ | sha256sum -c - >/dev/null) || { echo "Node.js の配布物の確かめに失敗しました" >&2; exit 1; }
  mkdir -p node && tar -xJf "/tmp/$file" -C node --strip-components=1
  rm -f "/tmp/$file" /tmp/node-shasums.$$
  PATH="$PWD/node/bin:$PATH"
fi
echo "== Node.js $(node --version)"

# ② 依存
echo "== 依存を入れます"
if [ -f package-lock.json ]; then npm ci --omit=dev --no-audit --no-fund >/dev/null; else npm install --omit=dev --no-audit --no-fund >/dev/null; fi
echo "   済み"

# ③ 試験用の中継サーバ（LiveKit）
mkdir -p livekit
if [ ! -x livekit/livekit-server ]; then
  echo "== LiveKit サーバ $LIVEKIT_VERSION を ./livekit へ入れます"
  rel="https://github.com/livekit/livekit/releases/download/v$LIVEKIT_VERSION"
  file="livekit_${LIVEKIT_VERSION}_linux_amd64.tar.gz"
  curl -fsSL "$rel/$file" -o "/tmp/$file"
  if curl -fsSL "$rel/checksums.txt" -o /tmp/lk-checksums.$$ 2>/dev/null; then
    (cd /tmp && grep " $file\$" lk-checksums.$$ | sha256sum -c - >/dev/null) || { echo "LiveKit の配布物の確かめに失敗しました" >&2; exit 1; }
    rm -f /tmp/lk-checksums.$$
  fi
  tar -xzf "/tmp/$file" -C livekit livekit-server
  rm -f "/tmp/$file"
fi
echo "== $(livekit/livekit-server --version)"

# ⑤ .env（無いときだけ作る。キーはこのテストだけのもの）
if [ ! -f .env ]; then
  api_key="APIcompose$(openssl rand -hex 4)"
  api_secret="$(openssl rand -hex 32)"
  page_key="$(openssl rand -hex 8)"
  sed -e "s|^LIVEKIT_API_KEY=.*|LIVEKIT_API_KEY=$api_key|" -e "s|^LIVEKIT_API_SECRET=.*|LIVEKIT_API_SECRET=$api_secret|" \
      -e "s|^PAGE_KEY=.*|PAGE_KEY=$page_key|" env.example > .env
  chmod 600 .env
  echo "== .env を作りました（LT_URL と KIOSK_KEY を入れてください）"
fi
api_key="$(grep '^LIVEKIT_API_KEY=' .env | cut -d= -f2-)"
api_secret="$(grep '^LIVEKIT_API_SECRET=' .env | cut -d= -f2-)"

# 中継サーバの設定（合図の口は 127.0.0.1 だけ。映像は UDP 7882／TCP 7881 を LAN の IP で）
cat > livekit/livekit.yaml <<YAML
port: 7880
bind_addresses:
  - 127.0.0.1
rtc:
  tcp_port: 7881
  udp_port: 7882
  use_external_ip: false
  node_ip: $IP
keys:
  $api_key: $api_secret
logging:
  level: info
YAML
chmod 600 livekit/livekit.yaml

# ④ 証明書
if [ ! -f certs/server.crt ] || ! openssl x509 -in certs/server.crt -noout -ext subjectAltName 2>/dev/null | grep -q "IP Address:$IP\b"; then
  scripts/make-cert.sh "$IP"
fi

echo
echo "用意ができました。次にすること:"
echo "  1) .env の LT_URL と KIOSK_KEY を入れる（README の「本番 LT の側」）"
echo "  2) scripts/install-units.sh で常駐にする（または README の手動の起動）"
echo "  3) 端末から https://$IP:$(grep '^HTTPS_PORT=' .env | cut -d= -f2-)/?k=$(grep '^PAGE_KEY=' .env | cut -d= -f2-) を開く"
