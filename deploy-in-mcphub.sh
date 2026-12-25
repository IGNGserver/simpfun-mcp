#!/usr/bin/env bash
# 在 NAS 上执行：把 simpfun-mcp 以 stdio 方式挂进 MCPHub 容器（无需 docker build / 无需拉镜像）。
# 适用于 Docker Hub 不可达、但 mcphub 容器内已有 Node 22 的环境。
#
# 用法（在 NAS 上）：
#   ./deploy-in-mcphub.sh
# 可选环境变量：
#   MCPHUB_CONTAINER=mcphub
#   MCPHUB_DATA=/vol2/1000/Docker/mcphub/data
#   MCPHUB_URL=http://127.0.0.1:11235
#   MCPHUB_TOKEN=<JWT>     # 不传则用容器内 ADMIN_PASSWORD 自动登录
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CT="${MCPHUB_CONTAINER:-mcphub}"
DATA="${MCPHUB_DATA:-/vol2/1000/Docker/mcphub/data}"
URL="${MCPHUB_URL:-http://127.0.0.1:11235}"
APP_DIR="$DATA/simpfun-mcp"
CRED_DIR="$DATA/simpfun-mcp-data"

echo "==> 1/5 复制代码到 MCPHub 数据目录"
mkdir -p "$APP_DIR" "$CRED_DIR"
tar -C "$HERE" --exclude=node_modules --exclude=data --exclude=.git -cf - . | tar -C "$APP_DIR" -xf -

echo "==> 2/5 在 mcphub 容器内安装依赖"
docker exec "$CT" sh -c "cd /app/data/simpfun-mcp && npm install --omit=dev --no-audit --no-fund 2>&1 | tail -2"

echo "==> 3/5 准备 MCPHub 令牌"
if [ -z "${MCPHUB_TOKEN:-}" ]; then
  MCPHUB_TOKEN="$(docker exec "$CT" printenv ADMIN_PASSWORD | python3 -c '
import sys,json,urllib.request
pw=sys.stdin.read().strip()
r=urllib.request.Request("'"$URL"'/api/auth/login",data=json.dumps({"username":"admin","password":pw}).encode(),headers={"Content-Type":"application/json"},method="POST")
print(json.loads(urllib.request.urlopen(r,timeout=10).read())["token"])')"
fi

echo "==> 4/5 通过 API 创建/更新 simpfun 服务器"
MCPHUB_TOKEN="$MCPHUB_TOKEN" python3 - "$URL" <<'PY'
import json, os, sys, urllib.request, urllib.error, time
url, token = sys.argv[1], os.environ["MCPHUB_TOKEN"]
config = {
    "type": "stdio",
    "command": "node",
    "args": ["/app/data/simpfun-mcp/server.js"],
    "env": {"SIMPFUN_MCP_DATA_DIR": "/app/data/simpfun-mcp-data"},
    "description": "简幻欢（simpfun.cn）：账号、实例、SFTP 文件、终端控制台、社区文档",
    "tags": ["simpfun", "minecraft", "server"],
}
def call(method, path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    rq = urllib.request.Request(url + path, data=data, method=method,
        headers={"x-auth-token": token, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(rq, timeout=30) as r:
            return r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()
st, _ = call("GET", "/api/servers/simpfun")
if st == 200:
    st, _ = call("PUT", "/api/servers/simpfun", {"config": config})
    print("    updated:", st)
else:
    st, _ = call("POST", "/api/servers", {"name": "simpfun", "config": config})
    print("    created:", st)
for _ in range(8):
    time.sleep(3)
    st, body = call("GET", "/api/servers/simpfun")
    d = json.loads(body)["data"]
    if d.get("status") == "connected":
        print("    connected, tools:", len(d.get("tools", [])))
        break
else:
    print("    status:", d.get("status"), "tools:", len(d.get("tools", [])), "（若为 connecting，重启 mcphub 容器）")
PY

echo "==> 5/5 完成"
echo "登录简幻欢（在 NAS 终端交互输入，密码不回显）："
echo "  docker exec -it -e SIMPFUN_MCP_DATA_DIR=/app/data/simpfun-mcp-data $CT node /app/data/simpfun-mcp/cli.js login"
echo "验证："
echo "  docker exec -e SIMPFUN_MCP_DATA_DIR=/app/data/simpfun-mcp-data $CT node /app/data/simpfun-mcp/cli.js status"
