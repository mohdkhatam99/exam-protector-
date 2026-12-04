# ---- build ----
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY scripts ./scripts
COPY public ./public
COPY src ./src
RUN npm run build

# ---- run ----
FROM node:22-alpine
ENV NODE_ENV=production PORT=8080 APP_DIR=/app
WORKDIR /app
# The server is a single bundled file (pg included); no node_modules needed.
COPY --from=build /app/dist/server.cjs ./dist/server.cjs
COPY migrations ./migrations
COPY scripts/seed.sql ./scripts/seed.sql
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "dist/server.cjs"]
