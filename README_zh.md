<div align="center">

# Uglo Agent

**统一全球云存储的 MCP 网关 — 让 AI 客户端直接读写所有已连接的云盘**

[![npm version](https://img.shields.io/npm/v/@uglo/cli?style=flat-square)](https://www.npmjs.com/package/@uglo/cli)
[![npm downloads](https://img.shields.io/npm/dm/@uglo/cli?style=flat-square)](https://www.npmjs.com/package/@uglo/cli)
[![License](https://img.shields.io/npm/l/@uglo/cli?style=flat-square)](LICENSE)
[![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen?style=flat-square)](https://www.npmjs.com/package/@uglo/cli)
[![GitHub](https://img.shields.io/badge/github-abcamus/uglo--client-181717?style=flat-square&logo=github)](https://github.com/abcamus/uglo-client)

**中文** · [English](README.md)

</div>

## 这是什么？

`uglo` 是 [Uglo](https://uglohub.com) 的本地 MCP Server。Uglo 是面向 AI Agent 的全球云存储统一网关：Claude Code、Cursor、VS Code、Windsurf、opencode 等客户端只面对一套稳定工具接口，鉴权、令牌轮换、限流、分页与错误归一化全部由 Uglo 处理。

云盘连接在 Uglo 控制台完成。Agent 读取服务端目录（`/api/drive-types`），元数据操作经网关（`/api/fs/{type}`）执行；文件字节通过短期预签名直链在 Agent 与厂商之间直传，Uglo 不存储你的文件。

只有两类存储因使用原始密钥而在客户端直连：**S3 兼容存储**与 **WebDAV**。它们以网关实例保存凭证，客户端用 SigV4 / Basic Auth 访问数据面。

## 快速开始

```bash
# 1. 安装 Agent
npm install -g @uglo/cli

# 2. 配置 API Key（在 Uglo 控制台生成）
uglo init

# 3. 在 Uglo 控制台连接云盘
```

将生成的配置加入 `claude_desktop_config.json`、`~/.cursor/mcp.json` 或 VS Code Continue：

```json
{
  "mcpServers": {
    "uglo": {
      "command": "uglo",
      "args": ["start"]
    }
  }
}
```

重启 AI 客户端，即可询问任意已连接云盘中的文件。

## 支持的存储

目录由服务端驱动：Uglo 上线新 provider 后自动出现，客户端无需升级。

| 平台 | 认证 | 路径 |
| --- | --- | --- |
| OneDrive | OAuth | Uglo 网关 |
| 百度网盘 | OAuth | Uglo 网关 |
| 阿里云盘 | OAuth | Uglo 网关 |
| 115 网盘 | OAuth | Uglo 网关 |
| 123 云盘 | OAuth | Uglo 网关 |
| 夸克网盘 | Cookie | Uglo 网关 |
| Google Drive / Dropbox / Box | OAuth | Coming Soon |
| S3 兼容（AWS S3、Cloudflare R2、MinIO、B2、Wasabi、阿里云 OSS、腾讯云 COS） | Access Key | 直连数据面 |
| WebDAV（Nextcloud、ownCloud、群晖、坚果云等） | Basic Auth | 直连数据面 |

调用 `list_cloud_drives` 可查看网关返回的实时状态（`live` / `coming_soon` / `unsupported`）。

## 工具

- **凭证与目录** — `list_cloud_drives`、`login`、`save_cloud_credentials`、`list_cloud_credentials`、`remove_cloud_credentials`
- **文件** — `list_cloud_files`、`search_cloud_files`、`search_all_cloud_files`、`read_cloud_file`、`download_cloud_file`、`create_cloud_file`、`delete_cloud_file`、`move_cloud_file`、`rename_cloud_file`、`copy_cloud_file`、`copy_cloud_file_across_drives`、`get_cloud_upload_strategy`、`request_cloud_lease`、`get_cloud_upload_url`、`upload_cloud_file_from_path`
- **账户** — `get_cloud_account_info`

写删默认受保护：删除/移动/重命名必须传 `confirm: true`；目标已存在时需显式 `overwrite: true`；路径受 `UNIDRIVE_ALLOWED_PATHS` / `UNIDRIVE_DENIED_PATHS` 约束。

`search_all_cloud_files` 一次搜索所有已连接网盘，返回 `uglo://<driveId>/<path>` 稳定地址；`copy_cloud_file_across_drives` 支持同盘原生复制与跨盘复制（服务端中继 ≤100 MiB；任一侧为本地 S3/WebDAV keys 盘时改用本机临时文件中继，字节不经网关）。

`read_cloud_file` 支持直接用 `uri`（`uglo://<driveId>/<path>`）读取，本地 S3/WebDAV keys 盘由客户端直读，其他网盘走 `GET /api/namespace/read`。

`request_cloud_lease` 返回 60 秒、单方法单路径的预签名 URL；网关托管的 S3 走 `POST /api/leases`，本地 S3 用本机密钥直接签名，WebDAV 返回 `NOT_SUPPORTED`。

## 配置

配置文件：`~/.config/uglo/agent.json`，API Key 以 AES-256-GCM 加密落盘（`0600`）。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `UNIDRIVE_API_KEY` | — | 在 [Uglo 控制台](https://uglohub.com/dashboard)生成的 API Key |
| `UNIDRIVE_AGENT_TOKEN` | — | 通过 `/api/agents` 创建的受治理 `ag-` token；策略、审批与审计由网关强制执行 |
| `UNIDRIVE_DIRECT_METERING` | — | 设为 `0` 可关闭本地 S3/WebDAV 直连字节的 best-effort 回传（`POST /api/audit/direct`） |
| `UNIDRIVE_API_URL` | `https://api.uglohub.com` | Uglo 网关 API 地址 |
| `UNIDRIVE_STORE_PATH` | `~/.config/uglo/` | 本地凭证目录 |
| `UNIDRIVE_S3_ACCESS_KEY_ID` / `UNIDRIVE_S3_SECRET_ACCESS_KEY` / `UNIDRIVE_S3_BUCKET` | — | S3 兼容凭证（也可用 `save_cloud_credentials`） |
| `UNIDRIVE_S3_REGION` / `UNIDRIVE_S3_ENDPOINT` / `UNIDRIVE_S3_PATH_STYLE` | — | S3 区域 / 自定义端点 / path-style |
| `UNIDRIVE_WEBDAV_BASE_URL` / `UNIDRIVE_WEBDAV_USERNAME` / `UNIDRIVE_WEBDAV_PASSWORD` | — | WebDAV 地址与 Basic Auth 凭证 |
| `UNIDRIVE_ALLOWED_PATHS` / `UNIDRIVE_DENIED_PATHS` | — | 逗号分隔的绝对路径前缀，拒绝优先 |
| `UNIDRIVE_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error`（仅 stderr） |

受治理 Agent 使用 `ag-` token（也可继续放在 `UNIDRIVE_API_KEY`）。当操作需要 owner 审批时，工具返回 `APPROVAL_REQUIRED` 与审批单号；owner 在控制台批准后，重试同一调用即可。

本地 S3/WebDAV 直连的读、写、删除、移动、复制与本机中继完成后，客户端会 best-effort 回传 `POST /api/audit/direct`（字节已知时计字节，控制类操作计 0），用于审计与 Agent 预算；不改变操作结果，失败只记日志。设置 `UNIDRIVE_DIRECT_METERING=0` 可关闭。

## 架构

```
AI 客户端 ──stdio JSON-RPC──▶ uglo Agent
                               │
                 ┌─────────────┴─────────────┐
                 ▼                           ▼
          Uglo 网关 (/api/fs)          S3 / WebDAV 直连
          鉴权、令牌、元数据            本地 SigV4 / Basic Auth
                 │                           │
                 └──────────┬────────────────┘
                            ▼
                        云存储平台
```

- OAuth/Cookie 云盘的厂商 token 永不进入 Agent。
- 网关处理控制面（列表/搜索/账户/变更），并为文件字节签发短期直链。
- S3/WebDAV 的 keys 保存在本地加密库，用于直连数据面。

## 0.3.0 破坏性变更

本次发布**不保留旧版兼容**：

- 包名改为 `uglo`，仅提供 `uglo` 命令（不再有 `mcp-agent` / `sync-vault-agent`）
- 配置迁移到 `~/.config/uglo/`，旧的明文 API Key 配置不再接受
- `UNIDRIVE_AUTH_URL` 改为 `UNIDRIVE_API_URL`
- 删除百度 / 阿里云 / 115 / 夸克 / OneDrive 的本地适配器，这些平台只走网关

升级后请重新执行 `uglo init`。

## 从源码构建

```bash
git clone https://github.com/abcamus/uglo-client.git
cd uglo-client
npm ci
npm run build
npm test
```

## 链接

- [产品主页](https://uglohub.com)
- [控制台](https://uglohub.com/dashboard)
- [npm 包](https://www.npmjs.com/package/@uglo/cli)
- [问题反馈](https://github.com/abcamus/uglo-client/issues)
- [OpenAPI 规范](openapi.json)
- [更新日志](CHANGELOG.md)

## 参与贡献

开发与贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)；安全问题请按 [SECURITY.md](SECURITY.md) 报告，并遵守 [行为准则](CODE_OF_CONDUCT.md)。

## 许可证

MIT © [Camus Qiu](https://github.com/abcamus)
