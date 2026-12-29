FROM node:26-alpine

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server.mjs plugin-manager.mjs plugin-worker.mjs mcp-server.mjs ./

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1

RUN mkdir -p /app/data/plugins && chown -R node:node /app/data

USER node
CMD ["node", "server.mjs"]
