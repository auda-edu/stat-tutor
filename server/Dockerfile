# SQLite 由 Node 內建 node:sqlite 提供（Node 24.15 內含 SQLite 3.51.3，已含 WAL 修補）；啟動日誌會印出實際版本。
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY scripts ./scripts
COPY public ./public
COPY public-admin ./public-admin
USER node
