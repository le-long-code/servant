FROM node:22-alpine

WORKDIR /app

# Copy zero-dependency companion service source
COPY package.json server.mjs state-store.mjs storage-driver.mjs vfs-store.mjs zip-vfs.mjs servant-client.mjs ./
COPY domains/ ./domains/

# Ensure persistent data directory is owned by non-root node user
RUN mkdir -p /app/data/vfs/blobs /app/data/vfs/packs /app/data/vfs/staging \
  && chown -R node:node /app

USER node

ENV NODE_ENV=production
ENV PORT=3100
ENV DATA_DIR=/app/data

EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3100/health || exit 1

CMD ["node", "server.mjs"]
