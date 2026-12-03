# LT Comment Scroll v2 — コンテナ（PostgreSQL は別のコンテナ。compose.yaml）
#   本番（lt）は /opt 直置き・systemd で動かす（deploy/ と doc/v2/10_migration_cutover.md）。これは手元の確認・別の環境向け。
FROM node:24-slim

ENV NODE_ENV=production
WORKDIR /app

# 依存だけ先に入れてレイヤキャッシュを効かせる（ネイティブビルド無し。発表者モニター用の
# @napi-rs/canvas は optionalDependencies で、OS・CPU ごとの既製のバイナリが入る）
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# アプリ本体（DB のマイグレーションは src/db/migrations。assets = 発表者モニターの画面のフォント）
COPY src ./src
COPY public ./public
COPY assets ./assets

# v2 はディスクに書かない（DB は PostgreSQL、PIP の画像はメモリ、ログは標準出力）
USER node
ENV PORT=3000
EXPOSE 3000

CMD ["node", "src/server.js"]
