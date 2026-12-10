# ─── Build stage ─────────────────────────────────────────────────────────────
FROM node:24-alpine AS builder

WORKDIR /app

# Copy workspace manifests first (layer-cache friendly)
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/server/package.json ./packages/server/

# Install all deps (including devDeps needed to compile)
RUN npm ci

# Copy source
COPY packages/shared ./packages/shared
COPY packages/server/src ./packages/server/src
COPY packages/server/tsconfig.json ./packages/server/
COPY packages/server/prisma ./packages/server/prisma

# Generate Prisma client and compile TypeScript
RUN cd packages/server && npx prisma generate
RUN cd packages/server && npx tsc

# ─── Production stage ────────────────────────────────────────────────────────
FROM node:24-alpine AS runner

# openssl: Prisma's query engine. tini: runs as PID 1, passes SIGTERM on to Node (which saves open documents
# before exiting) and reaps child processes that exit.
RUN apk add --no-cache openssl tini

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/server/package.json ./packages/server/

# Install production deps only
RUN npm ci --omit=dev && npm cache clean --force

# Compiled server + Prisma schema
COPY --from=builder /app/packages/server/dist ./packages/server/dist
COPY --from=builder /app/packages/server/prisma ./packages/server/prisma

# Generated Prisma query engine (created by prisma generate, not npm install)
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma

# Startup script: starts the server. Migrations run before the deploy (GitHub Action), not at boot,
# so the Prisma CLI isn't in this image. The sed strips CRs in case the file was checked out on Windows.
COPY start.sh ./start.sh
RUN sed -i 's/\r$//' start.sh && chmod +x start.sh

RUN mkdir -p /data

# V8's compiled form of the server and its libraries, built into the image: about 1 s off a cold start at 0.1 CPU
ENV NODE_COMPILE_CACHE=/app/.compile-cache
RUN node -e "require('./packages/server/dist/app'); require('./packages/server/dist/socket'); require('module').flushCompileCache(); process.exit(0)"

EXPOSE 3001

ENV NODE_ENV=production
ENV DATA_DIR=/data
# Render's free plan has 512 MB. Collect garbage harder before the heap gets near that, leaving room for
# buffers, Prisma's engine, WebAssembly (SQL judging) and the worker threads.
ENV NODE_OPTIONS=--max-old-space-size=384

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["sh", "start.sh"]
