# simpfun-mcp

把 [`shenbimicro233/dsh-simpfun-helper`](https://github.com/shenbimicro233/dsh-simpfun-helper) 的简幻欢（simpfun.cn）能力改造成独立 MCP 服务器，供 NAS 上的 MCPHub 聚合调用。

## 改造要点

原插件是 DSH 宿主插件：工具经 `ctx.tools.register` 注册、凭据走 `ctx.credentials`、变更操作经 `ctx.userQuestions` 审批、传输走 DSH 后台任务。本服务器：

| 原插件能力 | MCP 化实现 |
| --- | --- |
| 14 个 `simpfun_*` 工具 | 同名 14 个 MCP 工具（`server.js` 注册） |
| `ctx.credentials` 凭据记录 | `~/.simpfun-mcp/credentials.json`（0600，原子写入），或 `SIMPFUN_TOKEN` 环境变量 |
| 侧栏账号卡登录 | `simpfun_login` 工具 + `node cli.js login` 交互式登录 |
| DSH 审批门 / 免审批名单 | `SIMPFUN_MCP_READONLY=1` 全局只读开关（默认允许变更） |
| DSH 后台任务 | MCP 同步执行（无 job 概念） |
| 在线文档经 DSH `web.fetch` | 直接 `fetch` 适配层（`lib/web.js`） |
| 纯逻辑（API 客户端、脱敏、渲染、SFTP 客户端、WebSocket 终端、文档检索） | 原样复用 `lib/`，语义不变 |

## 工具清单（14）

- 账号：`simpfun_login`、`simpfun_logout`、`simpfun_status`、`simpfun_account`
- 实例：`simpfun_instances`、`simpfun_instance`、`simpfun_properties`、`simpfun_tasks`、`simpfun_schedule`、`simpfun_action`
- 文件：`simpfun_sftp`（list/read/stat/write/edit/mkdir/delete/rename/upload/download）
- 终端：`simpfun_terminal`（info/logs/exec）
- 文档：`simpfun_docs_search`、`simpfun_docs_read`

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `MCP_TRANSPORT` | `stdio` | `http` 时启用 Streamable HTTP |
| `PORT` / `HOST` | `19301` / `0.0.0.0` | HTTP 监听 |
| `SIMPFUN_MCP_DATA_DIR` | `~/.simpfun-mcp` | 凭据文件目录（容器内 `/data`） |
| `SIMPFUN_TOKEN` | — | 直接注入 API 令牌（优先于文件） |
| `SIMPFUN_MCP_READONLY` | 未设置 | `1` 时禁用 action / sftp 写 / terminal exec |
| `SIMPFUN_API_BASE` | `https://api.simpfun.cn` | API 基址 |
| `SIMPFUN_DOCS_BASE` | `https://legacy.simpdoc.top/llms.txt` | 在线维基索引 |
| `SIMPFUN_REQUEST_TIMEOUT_MS` | `30000` | API 超时 |

## 本地运行

```bash
pnpm install
node cli.js login          # 交互式输入账号密码，令牌写入 ~/.simpfun-mcp/credentials.json
node cli.js status
node server.js             # stdio MCP
MCP_TRANSPORT=http node server.js   # Streamable HTTP: http://127.0.0.1:19301/mcp
```

## NAS / MCPHub 部署

### 方式 A：mcphub 容器内 stdio（当前 NAS 实际采用，无需 docker build）

```bash
# 在 NAS 上，进入本目录
./deploy-in-mcphub.sh
docker exec -it -e SIMPFUN_MCP_DATA_DIR=/app/data/simpfun-mcp-data mcphub node /app/data/simpfun-mcp/cli.js login
```

说明：代码复制到 `/vol2/1000/Docker/mcphub/data/simpfun-mcp`（容器内 `/app/data/simpfun-mcp`），
在 mcphub 容器内 `npm install --omit=dev`，再通过 `POST /api/servers` 注册 stdio 条目。
凭据目录为 `/app/data/simpfun-mcp-data`（宿主机 `/vol2/1000/Docker/mcphub/data/simpfun-mcp-data`）。

### 方式 B：独立容器 + Streamable HTTP

```bash
# 在 NAS 上，进入本目录
./deploy-nas.sh
# 可选：MCPHUB_SETTINGS=/path/mcp_settings.json 或 MCPHUB_CONTAINER=mcphub
docker exec -it simpfun-mcp node cli.js login
```

MCPHub 的 `mcp_settings.json` 追加（见 `mcphub-server.json`）：

```json
{
  "mcpServers": {
    "simpfun": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:19301/mcp",
      "enableKeepAlive": true,
      "keepAliveInterval": 60000
    }
  }
}
```

若 MCPHub 也在容器里，把 `url` 改为 `http://simpfun-mcp:19301/mcp` 并让两个容器在同一 docker 网络。

## 注意

- `simpfun_sftp` 的 `upload` / `download` 的 `localPath` 指 **MCP 服务器所在主机/容器** 的文件系统，不是调用方电脑。
- 登录令牌与 SFTP 凭据缓存都在 `/data/credentials.json`，备份/迁移时注意该文件权限。
- 平台 SFTP 不支持 `chmod`；权限或文件名乱码用 `simpfun_action` 的 `fix_permission_and_charset`。
- 原插件明确不提供的增值服务/额外积分操作、新建/重装/变配/备份/绑定 QQ 等高风险操作，本服务器同样不提供。
