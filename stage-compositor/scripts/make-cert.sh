#!/usr/bin/env bash
# 確認用ページの証明書を作る（このテスト用の認証局 ＋ サーバの証明書。LAN の IP 入り）。
#   scripts/make-cert.sh <LAN の IP> [ほかの名前や IP ...]
# 出力: certs/ca.crt（端末に入れて信頼させる）・certs/ca.key・certs/server.crt・certs/server.key
set -euo pipefail
cd "$(dirname "$0")/.."
[ $# -ge 1 ] || { echo "使い方: $0 <LAN の IP> [ほかの名前や IP ...]" >&2; exit 2; }
umask 077
mkdir -p certs
san=""
for n in "$@" 127.0.0.1 localhost; do
  if [[ "$n" =~ ^[0-9.]+$ ]]; then san="${san}IP:${n},"; else san="${san}DNS:${n},"; fi
done
san="${san%,}"
if [ ! -f certs/ca.key ]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 825 \
    -subj "/CN=LT compose test CA" -keyout certs/ca.key -out certs/ca.crt \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
  echo "認証局を作りました: certs/ca.crt"
fi
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$1" \
  -keyout certs/server.key -out certs/server.csr 2>/dev/null
printf 'subjectAltName=%s\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n' "$san" > certs/server.ext
# 端末（iPhone など）は、有効期間の長いサーバ証明書を受け付けない（398 日まで）
openssl x509 -req -in certs/server.csr -CA certs/ca.crt -CAkey certs/ca.key -CAcreateserial \
  -days 397 -sha256 -extfile certs/server.ext -out certs/server.crt 2>/dev/null
rm -f certs/server.csr certs/server.ext
chmod 644 certs/ca.crt certs/server.crt
echo "サーバの証明書を作りました: certs/server.crt（${san}）"
openssl x509 -in certs/ca.crt -noout -fingerprint -sha256 | sed 's/^/認証局の指紋: /'
