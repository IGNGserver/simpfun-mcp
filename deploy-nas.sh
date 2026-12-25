#!/usr/bin/env bash
# 在 NAS 上执行：构建并启动 simpfun-mcp，然后把 simpfun 注册进 MCPHub。
#
# 用法：
#   ./deploy-nas.sh                      # 自动探测 mcphub 的 mcp_settings.json
#   MCPHUB_SETTINGS=/path/mcp_settings.json ./deploy-nas.sh
#   MCPHUB_URL=http://127.0.0.1:3000 MCPHUB_TOKEN=xxx ./deploy-nas.sh   # 额外触发 API reload
#   MCPHUB_CONTAINER=mcphub ./deploy-nas.sh                             # 通过 docker cp + restart 注入
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_NAME="simpfun"
ENDPOINT="http://127.0.0.1:19301/mcp"

echo "==> 1/5 构建并启动 simpfun-mcp"
cd "$HERE"
docker compose up -d --build

echo "==> 2/5 等待健康检查"
for i in $(seq 1 30); do
  if curl -fsS -m 2 http://127.0.0.1:19301/healthz >/dev/null 2>&1; then
    echo "    simpfun-mcp 已就绪"
    break
  fi
  if [ "$i" = 30 ]; then echo "    simpfun-mcp 健康检查超时，请查看 docker logs simpfun-mcp"; exit 1; fi
  sleep 1
done

echo "==> 3/5 定位 MCPHub 配置"
# 若 mcphub 在 docker 里，让 simpfun-mcp 加入同一网络，并把 endpoint 改为容器名
MCPHUB_CT="$(docker ps --format '{{.Names}}' | grep -i mcphub | head -1 || true)"
if [ -n "$MCPHUB_CT" ]; then
  for net in $(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$MCPHUB_CT"); do
    docker network connect "$net" simpfun-mcp 2>/dev/null || true
  done
  ENDPOINT="http://simpfun-mcp:19301/mcp"
  echo "    检测到 mcphub 容器 $MCPHUB_CT，endpoint 改为 $ENDPOINT"
fi

SETTINGS="${MCPHUB_SETTINGS:-}"
if [ -z "$SETTINGS" ]; then
  # 从 mcphub 容器的挂载里找 mcp_settings.json（文件挂载或 /app/data 目录挂载）
  CT="$(docker ps --format '{{.Names}}' | grep -i mcphub | head -1 || true)"
  if [ -n "$CT" ]; then
    SETTINGS="$(docker inspect -f '{{range .Mounts}}{{.Source}}|{{.Destination}}{{println}}{{end}}' "$CT" 2>/dev/null | while IFS='|' read -r src dst; do
      if [ "$dst" = "/app/data" ] && [ -f "$src/mcp_settings.json" ]; then echo "$src/mcp_settings.json"; break; fi
      if [ -f "$src" ] && [ "${src##*/}" = "mcp_settings.json" ]; then echo "$src"; break; fi
    done | head -1)"
  fi
fi
if [ -z "$SETTINGS" ]; then
  # 常见路径 + 从 mcphub 进程 cwd 推断
  for cand in /opt/mcphub/data/mcp_settings.json /srv/mcphub/data/mcp_settings.json /root/mcphub/data/mcp_settings.json \
              "$HOME/mcphub/data/mcp_settings.json" /volume1/docker/mcphub/data/mcp_settings.json \
              /opt/mcphub/mcp_settings.json /app/data/mcp_settings.json; do
    if [ -f "$cand" ]; then SETTINGS="$cand"; break; fi
  done
  if [ -z "$SETTINGS" ]; then
    cwd="$(pgrep -f mcphub | head -1 | xargs -r -I{} readlink /proc/{}/cwd 2>/dev/null || true)"
    [ -n "$cwd" ] && [ -f "$cwd/data/mcp_settings.json" ] && SETTINGS="$cwd/data/mcp_settings.json"
    [ -z "$SETTINGS" ] && [ -n "$cwd" ] && [ -f "$cwd/mcp_settings.json" ] && SETTINGS="$cwd/mcp_settings.json"
  fi
fi
if [ -z "$SETTINGS" ] && [ -n "${MCPHUB_CONTAINER:-}" ]; then
  SETTINGS="$HERE/.mcphub-mcp_settings.json"
  docker cp "$MCPHUB_CONTAINER:/app/mcp_settings.json" "$SETTINGS" 2>/dev/null || \
  docker cp "$MCPHUB_CONTAINER:/app/data/mcp_settings.json" "$SETTINGS" 2>/dev/null || true
fi
if [ -z "$SETTINGS" ] || [ ! -f "$SETTINGS" ]; then
  echo "    未找到 mcp_settings.json。请设置 MCPHUB_SETTINGS=/path/to/mcp_settings.json 后重跑。"
  exit 1
fi
echo "    使用：$SETTINGS"

echo "==> 4/5 写入 simpfun 条目（幂等合并）"
python3 - "$SETTINGS" "$SERVER_NAME" "$ENDPOINT" <<'PY'
import json, sys
path, name, url = sys.argv[1], sys.argv[2], sys.argv[3]
with open(path, 'r', encoding='utf-8') as f:
    data = json.load(f)
servers = data.setdefault('mcpServers', {})
servers[name] = {
    'type': 'streamable-http',
    'url': url,
    'description': '简幻欢（simpfun.cn）：账号、实例、SFTP 文件、终端控制台、社区文档',
    'tags': ['simpfun', 'minecraft', 'server'],
    'enableKeepAlive': True,
    'keepAliveInterval': 60000,
}
with open(path, 'w', encoding='utf-8') as f:
    json.dump(data, f, ensure_ascii=False, indent=2)
    f.write('\n')
print('    已写入 mcpServers.%s' % name)
PY

if [ -n "${MCPHUB_CONTAINER:-}" ] && [ "$SETTINGS" = "$HERE/.mcphub-mcp_settings.json" ]; then
  docker cp "$SETTINGS" "$MCPHUB_CONTAINER:/app/data/mcp_settings.json" 2>/dev/null || \
  docker cp "$SETTINGS" "$MCPHUB_CONTAINER:/app/mcp_settings.json"
  docker restart "$MCPHUB_CONTAINER" >/dev/null
  echo "    已注入容器并重启 $MCPHUB_CONTAINER"
fi

echo "==> 5/5 通知 MCPHub 重新加载"
if [ -n "${MCPHUB_URL:-}" ] && [ -n "${MCPHUB_TOKEN:-}" ]; then
  curl -fsS -m 10 -X POST "${MCPHUB_URL%/}/api/servers/${SERVER_NAME}/reload" \
    -H "Authorization: Bearer ${MCPHUB_TOKEN}" && echo "    已触发 reload"
else
  echo "    未提供 MCPHUB_URL/MCPHUB_TOKEN：文件模式会自动热加载；若未生效请在 MCPHub 面板点 reload 或重启 mcphub。"
fi

echo
echo "部署完成。下一步登录简幻欢："
echo "  docker exec -it simpfun-mcp node cli.js login"
echo "登录后 MCPHub 里会出现 14 个 simpfun_* 工具。"
