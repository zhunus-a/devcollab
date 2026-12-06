# DevCollab production image.
FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

# Dependencies first, for layer caching. Only runtime dependencies: the
# browser bundle (public/vendor/collab-libs.js) is already committed.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server ./server
COPY public ./public

# Run as the unprivileged "node" user.
USER node
EXPOSE 3000

# Readiness includes the database connection.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/api/ready" >/dev/null || exit 1

# Applies the idempotent migration, then serves. SIGTERM triggers a
# graceful shutdown (connections drained, pool closed).
CMD ["node", "server/index.js"]
