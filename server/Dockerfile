# SQLite 由 Node 內建 node:sqlite 提供（Node 24.15 內含 SQLite 3.51.3，已含 WAL 修補）；啟動日誌會印出實際版本。
FROM node:24.15.0-alpine3.23@sha256:d1b3b4da11eefd5941e7f0b9cf17783fc99d9c6fc34884a665f40a06dbdfc94f
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY scripts ./scripts
COPY public ./public
COPY public-admin ./public-admin
USER node
