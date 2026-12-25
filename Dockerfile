FROM node:22-bookworm-slim

WORKDIR /app

# 只装生产依赖；ssh2 的可选 native 扩展（cpu-features）失败不影响纯 JS 回退。
COPY package.json pnpm-lock.yaml ./
RUN corepack enable && pnpm install --prod --frozen-lockfile

COPY server.js cli.js ./
COPY lib ./lib

ENV MCP_TRANSPORT=http \
    PORT=19301 \
    HOST=0.0.0.0 \
    SIMPFUN_MCP_DATA_DIR=/data

EXPOSE 19301
VOLUME ["/data"]

CMD ["node", "server.js"]
