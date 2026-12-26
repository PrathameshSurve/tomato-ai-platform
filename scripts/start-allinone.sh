#!/bin/sh
set -e

export PORT="${PORT:-10000}"
export GATEWAY_PORT=3001
export CONTROL_PLANE_PORT=3002
export REFUND_AGENT_PORT=3003
export MCP_SERVER_PORT=3004
export GATEWAY_URL="http://127.0.0.1:3001"
export CONTROL_PLANE_URL="http://127.0.0.1:3002"
export REFUND_AGENT_URL="http://127.0.0.1:3003"
export MCP_SERVER_URL="http://127.0.0.1:3004"

# Use embedded Redis if REDIS_URL is not externally provided
if [ -z "${REDIS_URL}" ]; then
  export REDIS_URL="redis://127.0.0.1:6379"
  redis-server --daemonize yes --save "" --appendonly no --maxmemory 32mb --maxmemory-policy allkeys-lru --port 6379
fi

# Run nginx template substitution (only substitute ${PORT})
envsubst '${PORT}' < /etc/nginx/templates/allinone.conf.template > /etc/nginx/http.d/default.conf

# Run idempotent DB migrations + demo seed once before accepting traffic
echo "[allinone] Running idempotent seed..."
npx tsx scripts/seed.ts || echo "[allinone] Seed warning (continuing)"

# Start all backend services with lean heap limits (fits comfortably in 512 MB RAM)
NODE_OPTIONS="--max-old-space-size=96" node services/gateway/dist/index.js &
NODE_OPTIONS="--max-old-space-size=80" node services/control-plane/dist/index.js &
NODE_OPTIONS="--max-old-space-size=48" node services/trace-worker/dist/index.js &
NODE_OPTIONS="--max-old-space-size=48" node services/eval-runner/dist/index.js &
NODE_OPTIONS="--max-old-space-size=48" node services/refund-agent/dist/index.js &
NODE_OPTIONS="--max-old-space-size=56" node services/mcp-server/dist/index.js &

# Wait for gateway :3001 before opening edge proxy
for i in $(seq 1 20); do
  if wget -qO- http://127.0.0.1:3001/health >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

echo "[allinone] Starting nginx edge proxy on port ${PORT}..."
exec nginx -g "daemon off;"
