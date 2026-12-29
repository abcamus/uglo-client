<div align="center">

# Uglo Agent

**One MCP gateway for global cloud storage — let AI clients read and write every connected drive**

[![npm version](https://img.shields.io/npm/v/@uglo/cli?style=flat-square)](https://www.npmjs.com/package/@uglo/cli)
[![npm downloads](https://img.shields.io/npm/dm/@uglo/cli?style=flat-square)](https://www.npmjs.com/package/@uglo/cli)
[![License](https://img.shields.io/npm/l/@uglo/cli?style=flat-square)](LICENSE)
[![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen?style=flat-square)](https://www.npmjs.com/package/@uglo/cli)
[![GitHub](https://img.shields.io/badge/github-abcamus/uglo--client-181717?style=flat-square&logo=github)](https://github.com/abcamus/uglo-client)

[中文](README_zh.md) · **English**

</div>

## What is this?

`uglo` is the local MCP server for [Uglo](https://uglohub.com), an AI-agent gateway for global cloud storage. Your AI client (Claude Code, Cursor, VS Code, Windsurf, opencode) gets one stable tool surface; Uglo handles provider authentication, token rotation, rate limits, pagination and error normalization behind it.

Provider connections live in the Uglo Dashboard. The Agent reads the server-driven catalog (`/api/drive-types`) and metadata operations go through the gateway (`/api/fs/{type}`). File bytes are transferred directly between the Agent and the storage vendor through short-lived presigned URLs — Uglo never stores your files.

Two exceptions run client-side because they use raw keys instead of OAuth: **S3-compatible storage** and **WebDAV**. Their credentials are created as gateway instances and used locally for SigV4 / Basic-auth data-plane access. S3 can also stay gateway-managed: `request_cloud_lease` exchanges the stored keys for a 60-second, single-request presigned URL; WebDAV always runs client-side.

## Quick start

```bash
# 1. Install the Agent
npm install -g @uglo/cli

# 2. Configure the API key (create one in the Uglo Dashboard)
uglo init

# 3. Connect drives in the Uglo Dashboard
```

Add the generated entry to `claude_desktop_config.json`, `~/.cursor/mcp.json`, or VS Code Continue:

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

Restart your AI client and ask about files in any connected drive.

## Supported storage

The catalog is authoritative and server-driven: providers become available automatically after Uglo ships their adapter, without a client upgrade.

| Provider | Auth | Path |
| --- | --- | --- |
| OneDrive | OAuth | Uglo gateway |
| Baidu Netdisk | OAuth | Uglo gateway |
| Aliyun Drive | OAuth | Uglo gateway |
| Quark Drive | Cookie | Uglo gateway |
| Google Drive / Dropbox / Box | OAuth | Uglo gateway |
| S3-compatible (AWS S3, Cloudflare R2, MinIO, B2, Wasabi, Aliyun OSS, Tencent COS) | Access keys | Direct data plane or 60s request lease |
| WebDAV (Nextcloud, ownCloud, Synology, Nutstore, …) | Basic auth | Direct data plane |

Run `list_cloud_drives` to see the live status (`live` / `coming_soon` / `unsupported`) reported by the gateway.

## Tools

- **Credentials & catalog** — `list_cloud_drives`, `login`, `save_cloud_credentials`, `list_cloud_credentials`, `remove_cloud_credentials`
- **Files** — `list_cloud_files`, `search_cloud_files`, `search_all_cloud_files`, `read_cloud_file`, `download_cloud_file`, `create_cloud_file`, `delete_cloud_file`, `move_cloud_file`, `rename_cloud_file`, `copy_cloud_file`, `copy_cloud_file_across_drives`, `get_cloud_upload_strategy`, `request_cloud_lease`, `get_cloud_upload_url`, `upload_cloud_file_from_path`
- **Account** — `get_cloud_account_info`

Write safety is on by default: destructive tools (`delete` / `move` / `rename`) require `confirm: true`; writes refuse to replace an existing destination unless `overwrite: true`; paths are checked against `UNIDRIVE_ALLOWED_PATHS` / `UNIDRIVE_DENIED_PATHS`.

`copy_cloud_file_across_drives` uses the gateway for server-side drives (native same-instance copy, cross-instance relay ≤100 MiB). When either side is a local S3/WebDAV keys drive, the client streams the file through a local temp file instead, so bytes never pass through the gateway.

`read_cloud_file` also accepts a `uri` (`uglo://<driveId>/<path>`, as returned by `search_all_cloud_files`). Local S3/WebDAV keys drives are read directly by the client; other drives go through `GET /api/namespace/read`.

`request_cloud_lease` returns a 60-second presigned URL scoped to one method and path — a GET for `download`, a PUT for `upload` (gateway-managed drives require `size`). Policy, approvals, quota and audit still run on the gateway. A lease is issued once, but the vendor URL itself cannot be revoked before it expires, so treat it as short-lived rather than strictly single-use. WebDAV returns `NOT_SUPPORTED`; keep using its stored Basic-auth credentials directly.

## Configuration

Config lives at `~/.config/uglo/agent.json`; the API key is encrypted at rest (AES-256-GCM, `0600`).

| Variable | Default | Description |
| --- | --- | --- |
| `UNIDRIVE_API_KEY` | — | API key from the [Uglo Dashboard](https://uglohub.com/dashboard) |
| `UNIDRIVE_AGENT_TOKEN` | — | Governed `ag-` token created via `/api/agents`; policy, approvals and audit are enforced by the gateway |
| `UNIDRIVE_DIRECT_METERING` | — | Set to `0` to disable best-effort byte reports for local S3/WebDAV direct access; reports go to `POST /api/audit/direct` |
| `UNIDRIVE_API_URL` | `https://api.uglohub.com` | Uglo gateway API base URL |
| `UNIDRIVE_STORE_PATH` | `~/.config/uglo/` | Credential store directory |
| `UNIDRIVE_S3_ACCESS_KEY_ID` / `UNIDRIVE_S3_SECRET_ACCESS_KEY` / `UNIDRIVE_S3_BUCKET` | — | S3-compatible credentials (or use `save_cloud_credentials`) |
| `UNIDRIVE_S3_REGION` / `UNIDRIVE_S3_ENDPOINT` / `UNIDRIVE_S3_PATH_STYLE` | — | S3 region / custom endpoint / path-style addressing |
| `UNIDRIVE_WEBDAV_BASE_URL` / `UNIDRIVE_WEBDAV_USERNAME` / `UNIDRIVE_WEBDAV_PASSWORD` | — | WebDAV endpoint and Basic-auth credentials |
| `UNIDRIVE_ALLOWED_PATHS` / `UNIDRIVE_DENIED_PATHS` | — | Comma-separated absolute path prefixes; deny wins |
| `UNIDRIVE_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` (stderr only) |

Governed agents use an `ag-` token instead of a user API key. When an operation requires owner approval, the tool returns `APPROVAL_REQUIRED` with an approval ID; after the owner approves it in the Dashboard, retry the same call.

Local S3/WebDAV reads, writes, deletes, moves, copies and client-side relays report best-effort to `POST /api/audit/direct` for audit and agent budgets (byte counts where known, 0 for control operations). The report never changes the operation result and failures are logged only; set `UNIDRIVE_DIRECT_METERING=0` to disable it.

## Architecture

```
AI client ──stdio JSON-RPC──▶ uglo Agent
                               │
                 ┌─────────────┴─────────────┐
                 ▼                           ▼
        Uglo gateway (/api/fs)       S3 lease / WebDAV direct
        auth, tokens, metadata       local SigV4 / Basic auth
                 │                           │
                 │                           │
                 └──────────┬────────────────┘
                            ▼
                     storage provider
```

- OAuth/Cookie providers never expose vendor tokens to the Agent.
- The gateway handles control-plane calls (list/search/account/mutations) and issues short-lived direct URLs for file bytes.
- S3/WebDAV keys are held locally in the encrypted store for direct data-plane access; gateway-managed S3 can instead be exchanged for a 60-second request lease.

## Breaking change in 0.3.0

This release intentionally drops backward compatibility with the old `sync-vault-agent` package:

- package name is now `uglo`, and the only command is `uglo` (no `mcp-agent` / `sync-vault-agent` binaries)
- config moved to `~/.config/uglo/` and the old plaintext API key format is rejected
- `UNIDRIVE_AUTH_URL` is replaced by `UNIDRIVE_API_URL`
- legacy client-side adapters for Baidu / Aliyun / Quark / OneDrive were removed; those providers are gateway-only

Re-run `uglo init` after upgrading.

## Development

```bash
git clone https://github.com/abcamus/uglo-client.git
cd uglo-client
npm ci
npm run build
npm test
```

## Links

- [Product site](https://uglohub.com)
- [Dashboard](https://uglohub.com/dashboard)
- [npm package](https://www.npmjs.com/package/@uglo/cli)
- [Issues](https://github.com/abcamus/uglo-client/issues)
- [OpenAPI spec](openapi.json)
- [Changelog](CHANGELOG.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and contribution guidelines. Please report security issues as described in [SECURITY.md](SECURITY.md), and follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

MIT © [Camus Qiu](https://github.com/abcamus)
