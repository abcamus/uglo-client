# Changelog

## 0.3.1 (2026-12-14)

### Changed

- Added `mcpName` to `package.json` and a `server.json` so the package can be published to the Official MCP Registry (`io.github.abcamus/uglo`).

## Unreleased

### Added

- **npm package renamed**: the registry rejects the bare name `uglo` as too similar to existing packages, so the published package is `@uglo/cli`. The command is still `uglo`.
- Transfer sessions (`POST /api/transfers`): gateway providers now issue a vendor ticket (`kind: ticket`) and the client streams bytes directly to/from the vendor; uploads report completion for server-side size verification (`POST /api/transfers/{id}/complete`). Gateways without the endpoint (404/501) fall back to the legacy `/api/fs/{type}/download|upload-url` flow automatically.
- `TRANSFER_EXPIRED` error code (HTTP 410): the short-lived transfer session must be created again.
- Unified namespace tools: `search_all_cloud_files` searches every connected drive and returns `uglo://<driveId>/<path>` URIs; `copy_cloud_file_across_drives` copies within or across drives (server relay ≤100 MiB, or a local temp-file relay when either side is a client-direct S3/WebDAV keys drive).
- `read_cloud_file` accepts a `uri` (`uglo://<driveId>/<path>`) as an alternative to `cloudType + path`; local S3/WebDAV keys drives are read directly, gateway drives go through `GET /api/namespace/read`.
- `request_cloud_lease` returns a 60-second presigned URL scoped to one method and path; gateway-managed S3 uses `POST /api/leases`, local S3 signs with the stored key, and WebDAV returns `NOT_SUPPORTED`.
- Cross-drive copies now report the relayed SHA-256 (`checksum`) and, when the target exposes a recognizable hash, `hashVerified`; failed verification triggers a target rollback on the gateway.
- Local S3/WebDAV reads, writes, deletes, moves, copies and client-side relays report best-effort to `POST /api/audit/direct` for gateway audit and agent budgets (byte counts where known, 0 for control operations). Reporting never changes the operation result; set `UNIDRIVE_DIRECT_METERING=0` to disable it.

## 0.3.0 (2026-12-02)

Repositioned the client around **Uglo — the unified cloud storage gateway for AI agents**. This release intentionally drops backward compatibility.

### Breaking changes

- **Package and command renamed**: `sync-vault-agent` → `uglo`, `mcp-agent` → `uglo`. Install with `npm i -g @uglo/cli`; run `uglo init` / `uglo start` / `uglo tools`. The old bins are no longer provided.
- **Config path moved** to `~/.config/uglo/` (was `~/.config/sync-vault/`). Existing config and encrypted credentials are not migrated.
- **API base env renamed**: `UNIDRIVE_AUTH_URL` → `UNIDRIVE_API_URL`. All `SYNC_VAULT_*` variables remain unsupported; only `UNIDRIVE_*` is read.
- **OAuth/Cookie providers are gateway-only**: removed the local adapters for `baidu`, `aliyun`, `115`, `quark`, and `onedrive`, the Baidu upstream MCP client (`src/mcp-client.ts`), local token issuance (`POST /api/token/issue`), `setToken`, and upstream tool passthrough (`getUpstreamTools` / `callUpstreamTool`). OneDrive, Baidu, Aliyun, 115, 123, Quark, Google, Dropbox, Box, etc. now go through `/api/fs/{type}`; the gateway owns auth, token rotation, rate limits, and errors.
- **Local data-plane adapters limited to keys types**: `s3` and `webdav` only. `s3` / `webdav` credentials are stored as a gateway instance when possible and cached in the local encrypted store for direct access.
- **Credential store schema is keys-only**: token / refresh token / cookie / `providerInfo` / `expiresAt` fields are gone from local storage.
- **`cloudType` is required** in every data tool. The legacy fallback to `baidu` (or the first catalog type) is removed.
- **Tool schemas were rewritten** for the new positioning; calls relying on optional `cloudType` or legacy provider aliases will fail rather than degrade silently.

### Added

- Unified Provider Adapter abstraction (`src/drives/adapter.ts`, `CloudDrive` alias `ProviderAdapter`): a capability model over `auth/list/search/read/write/move/copy/delete/share/metadata/quota/watch` with `capabilitiesOf` / `supports` / `requireCapability` guards, plus optional `copyFile` / `shareFile` / `getMetadata` / `setMetadata` / `getQuota` / `watch` methods and richer result types (`FileMetadata`, `QuotaInfo`, `ShareResult`, `WatchSubscription`)
- Provider-agnostic error model (`DriveError` + `DriveErrorCode` + `normalizeDriveError`): maps vendor/HTTP failures to stable codes with a `retriable` flag; failing data tools return `{ error, code, retriable }` with `isError: true`
- Server errors preserve the upstream `code`/`error_code` and `Retry-After` header (`retryAfterMs`); `AUTH_EXPIRED` / `UNSUPPORTED` / `PROVIDER_UNAVAILABLE` are normalized to `AUTH_REQUIRED` / `NOT_SUPPORTED` / retriable `PROVIDER_ERROR`
- Server-driven drive catalog (`GET /api/drive-types`) with `status` (`live` / `coming_soon` / `unsupported`) and alias normalization (`beta`, `disabled`, `GA`, `available: false`); the `list_cloud_drives` tool returns the snapshot. When the server is unreachable, the catalog falls back to the two local keys types.
- `RemoteDrive`, a gateway adapter with a control-plane/data-plane split (`/api/fs/{type}/...` v1 contract): metadata goes through the gateway for metering and audit, while file bytes use short-lived presigned URLs (`download` / `upload-url`); not-yet-live operations return a clear "Coming Soon" error.
- Storage instances: multiple connections per `cloudType` are addressed by `driveId`; an ambiguous `cloudType` is rejected instead of picking one arbitrarily.
- S3-compatible storage client-side: zero-dependency SigV4 signing verified against aws4 golden vectors (AWS S3, Cloudflare R2, MinIO, Backblaze B2, Wasabi, Aliyun OSS, Tencent COS), direct data plane (presigned download URLs, PUT uploads, copy+delete moves, batch delete for folders), credentials via `UNIDRIVE_S3_*` env vars or `save_cloud_credentials` (encrypted locally)
- S3 large-file and pagination support: continuation-token list pagination (`nextOffset` / `nextCursor`), 8 MB multipart upload (init/part/complete, auto-abort on failure), presigned PUT URLs (`get_cloud_upload_url`), server-side copy (`copy_cloud_file`), and streaming uploads from a local path (`upload_cloud_file_from_path`, memory-bounded for >5 GB files)
- WebDAV local keys adapter with `UNIDRIVE_WEBDAV_*` env vars or `save_cloud_credentials` (Basic auth, encrypted locally)
- Saving S3/WebDAV credentials verifies connectivity and reports `verified` / warning without echoing secrets; `list_cloud_credentials` returns only non-secret metadata
- Write/delete safety: destructive tools (`delete_cloud_file`, `move_cloud_file`, `rename_cloud_file`) require `confirm: true`; create/copy/upload refuse to overwrite an existing destination unless `overwrite: true`; all write paths reject control characters and `..` traversal and honor `UNIDRIVE_ALLOWED_PATHS` / `UNIDRIVE_DENIED_PATHS`
- Local secrets hardened: API key in `agent.json` is encrypted at rest (`apiKeyEnc`, AES-256-GCM, plaintext `apiKey` is ignored), credential dir/files use `0700`/`0600` and atomic writes, and the CLI masks configured keys
- `node:test` suites covering the adapter capability/error layers, catalog fallback, remote proxy error mapping, instance routing, credential security, write policy, and MCP protocol regression (Content-Length framed + raw NDJSON, initialize/ping/tools/list/tools/call, stdout purity) — `npm test`

### Fixed

- `search_cloud_files` read `limit` from `query` by mistake
- `uglo init` now reads answers reliably when stdin is piped/scripted (previously the second prompt could hang or return empty because each question created a new readline interface)

## 0.2.1 (2026-07-20)

- Fix CI publish workflow with OIDC + Trusted Publishing
- Add package-lock.json

## 0.2.0 (2026-07-20)

- Extract to standalone GitHub repo `abcamus/sync-vault-agent`
- Add CI workflow (auto-publish on tag)
- Bilingual README (English + Chinese)
- Zero dependencies — pure Node.js

## 0.1.2 (2026-07-14)

- Initial npm publish
