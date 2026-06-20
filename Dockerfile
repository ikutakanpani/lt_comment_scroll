# LT Comment Scroll — Node.js 24（組み込み node:sqlite を使用）
FROM node:24-slim

ENV NODE_ENV=production
WORKDIR /app

# 依存だけ先に入れてレイヤキャッシュを効かせる（express / socket.io のみ・ネイティブビルド無し）
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# アプリ本体
COPY src ./src
COPY public ./public

# SQLite データ格納先（compose で名前付きボリュームをマウント）。非 root 実行のため所有権を付与。
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node

ENV PORT=3000
ENV DB_PATH=/app/data/lt_comment.db
EXPOSE 3000

CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]
