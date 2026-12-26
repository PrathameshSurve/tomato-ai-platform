# syntax=docker/dockerfile:1
FROM node:20-alpine AS builder
WORKDIR /app

COPY apps/admin-ui/package.json ./
RUN npm install --no-audit --no-fund

COPY apps/admin-ui ./
RUN npm run build

FROM nginx:1.27-alpine AS runner
ENV GATEWAY_UPSTREAM=http://gateway:3001
ENV CONTROL_PLANE_UPSTREAM=http://control-plane:3002
ENV REFUND_AGENT_UPSTREAM=http://refund-agent:3003
ENV MCP_UPSTREAM=http://mcp-server:3004

COPY apps/admin-ui/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=builder /app/dist /usr/share/nginx/html

EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
