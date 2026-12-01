#!/bin/sh
set -e
# Schema changes are applied before a deploy by .github/workflows/deploy-server.yml (prisma migrate deploy),
# not here: running the Prisma CLI on every boot added seconds to every wake-up and woke the database.
echo "[startup] Starting server..."
exec node packages/server/dist/index.js
