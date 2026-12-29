# Uglo 客户端云存储接口文档

> 本文描述 Uglo 客户端（npm 包 `@uglo/cli` / 本地 MCP Server）实现的全部云存储接口。
> **维护约定**：接口与本文同步维护——改接口必改本文；文档中未标注 `Coming Soon` 的能力均已实现。
> 最后更新：2026-12-02（与代码 0.3.x 对应；OAuth/Cookie Provider 全部走网关，本地仅保留 S3/WebDAV keys 直连）

---

## 1. 产品定位与总体架构

Uglo 是 **AI Agent 的全球云存储统一网关**：一个 MCP Server 暴露一套统一工具；网关负责各家 Provider 的鉴权、令牌轮换、限流、分页与错误归一化；文件字节经由短期直链在 Agent 与厂商之间直连。

```
AI 客户端 (Claude / Cursor / VS Code…)
        │  stdio：JSON-RPC（Content-Length 分帧 / raw NDJSON 双协议）
        ▼
MCP Server 主循环 (src/index.ts)
        │  17 个统一工具（tools/list schema 随服务端目录动态扩充）
        ▼
统一驱动接口 CloudDrive (src/drives/types.ts)
        │
        ├── 本地直连适配器（keys 类，src/drives/*.ts）
        │     s3 / webdav —— 本地持有凭证，数据面直达厂商
        │
        └── 服务端网关适配器（src/drives/remote.ts）
              google / dropbox / onedrive / baidu / aliyun / 115 / 123 / quark / box …
              （目录驱动，自动发现；鉴权与令牌由网关托管）
```

分工原则：

- **OAuth / Cookie 类 Provider**（OneDrive、百度、阿里云盘、115、123、夸克、Google、Dropbox、Box…）**只在网关**：客户端本地不保存厂商 token/cookie，全部经 `/api/fs/{type}` 控制面调用。
- **keys 类直连例外**：S3 兼容存储与 WebDAV 由客户端本地实现，凭证存本地加密库或服务端实例（换取后缓存），数据面直达厂商。
- 服务端目录（`GET /api/drive-types`）是可用 Provider 与状态的权威来源；客户端无需升级即可发现新 Provider。

---

## 2. 统一驱动接口（CloudDrive / ProviderAdapter）

所有适配器实现同一接口（`src/drives/types.ts`，别名 `ProviderAdapter`）。核心操作必选，高级能力按需可选：

```ts
interface CloudDrive {
  readonly type: string
  readonly capabilities?: ReadonlySet<DriveCapability>  // 显式声明；缺省由已实现方法推断

  // 生命周期
  isLoggedIn(): boolean
  login(): Promise<void>
  logout(): Promise<void>
  setCredentials?(account: any): void                      // keys 类（S3/WebDAV）会话中途补载凭证

  // 文件操作
  listFiles(path: string, limit?: number, offset?: number): Promise<ListResult>
  searchFiles(query: string, limit?: number, offset?: number): Promise<ListResult>
  readFile(path: string, maxLength?: number): Promise<string>        // maxLength 字节，默认 50KB
  getDownloadUrl(path: string): Promise<string>                      // 短期直链，可直接 curl/wget
  uploadFile(path: string, content: string): Promise<boolean>
  createFolder(path: string): Promise<boolean>
  deleteFile(path: string): Promise<boolean>
  moveFile(fromPath: string, toPath: string): Promise<boolean>
  renameFile(path: string, newName: string): Promise<boolean>

  // 账户
  getAccountInfo(): Promise<AccountInfo>

  // 可选高级能力：未实现即视为不支持，调用前用 supports() 判断
  copyFile?(fromPath: string, toPath: string): Promise<boolean>
  shareFile?(path: string, options?: ShareOptions): Promise<ShareResult>
  getMetadata?(path: string): Promise<FileMetadata>
  setMetadata?(path: string, patch: MetadataPatch): Promise<boolean>
  getQuota?(): Promise<QuotaInfo>
  watch?(options?: WatchOptions): Promise<WatchSubscription>
  getUploadUrl?(path: string, expiresIn?: number): Promise<string>          // 预签名 PUT 直传
  uploadFileFromPath?(path: string, localPath: string): Promise<boolean>    // 本机文件流式上传（分片）
}
```

> 上游工具透传（`getUpstreamTools` / `callUpstreamTool`）、本地 token 下发（`setToken`）已随 0.3.0 移除；厂商专属能力统一通过网关 `/api/fs` 暴露。

统一数据形状：

| 类型 | 字段 |
| --- | --- |
| `FileItem` | `id` / `path`（以 `/` 开头）/ `name` / `type` / `isFolder` / `size` / `modified` |
| `ListResult` | `files: FileItem[]` + `pagination { total, returned, limit, offset, hasMore, nextOffset, nextCursor? }`（`nextCursor` 供游标型适配器使用） |
| `AccountInfo` | `username` / `userId` / `vipLevel` / `storage { total, used, free }` |
| `FileMetadata` | 在 `FileItem` 上扩展 `mimeType` / `created` / `etag` / `contentHash` / `owner` / `extra` |
| `QuotaInfo` | `total` / `used` / `free`（未知为 `null`）/ `unlimited` / `trashed` |
| `ShareResult` | `url` / `role: 'view' \| 'edit' \| 'comment'` / `expiresAt` / `passwordProtected` |
| `WatchSubscription` | `cursor` + `next(): { events: WatchEvent[], cursor }` + `close()`（统一轮询式变更订阅） |

适配器元数据 `DriveProvider`：`type` / `displayName` / `authType: 'oauth' | 'cookie' | 'keys'` / `envPrefix` / `display`，可选 `capabilities`。

### 2.1 能力模型（`src/drives/adapter.ts`）

能力集合：`auth` / `list` / `search` / `read` / `write` / `move` / `copy` / `delete` / `share` / `metadata` / `quota` / `watch`。

- 核心能力：`auth` / `list` / `search` / `read` / `write` / `move` / `delete`，所有适配器必须实现。
- 可选能力：`copy` / `share` / `metadata` / `quota` / `watch`，按适配器实现的方法推断（或显式声明）。
- `capabilitiesOf(drive)` 计算实际能力；`supports(drive, cap)` 判定；`requireCapability(drive, cap)` 在不支持时抛 `NOT_SUPPORTED`，避免方法缺失导致 `TypeError`。

### 2.2 错误模型（`src/drives/adapter.ts`）

各适配器把厂商/网关错误统一为 `DriveError`，错误码固定为：`AUTH_REQUIRED` / `PERMISSION_DENIED` / `NOT_FOUND` / `CONFLICT` / `RATE_LIMITED` / `NOT_SUPPORTED` / `INVALID_ARGUMENT` / `QUOTA_EXCEEDED` / `NETWORK` / `PROVIDER_ERROR`。

- `DriveError` 携带 `code` / `provider` / `operation` / `status` / `serverCode` / `retriable` / `retryAfterMs` / `details`，`toJSON()` 输出稳定结构。
- `normalizeDriveError(err, ctx)` 优先按 HTTP 状态码分类，无状态码时按消息特征兜底；`RATE_LIMITED`、`NETWORK`、5xx 默认可重试。服务端错误码 `AUTH_EXPIRED → AUTH_REQUIRED`、`UNSUPPORTED → NOT_SUPPORTED`、`PROVIDER_UNAVAILABLE → PROVIDER_ERROR`；`Retry-After` 头解析为 `retryAfterMs` 并透传给调用方。
- MCP 工具失败时返回 `{ error, code, retriable }` + `isError: true`，不抛穿进程。

---

## 3. 本地直连适配器（2 个，keys 类）

| 云盘 | authType | 厂商接口 | 说明 |
| --- | --- | --- | --- |
| S3 兼容 `s3` | keys | 任意 S3 端点（见 §4） | 本地 SigV4，数据面直达厂商 |
| WebDAV `webdav` | keys | 任意 WebDAV 服务（Nextcloud、群晖、坚果云、InfiniCLOUD…，见 §4.4） | 本地 Basic Auth，数据面直达厂商 |

凭证通道（二者等价，环境变量优先）：

- 环境变量：`UNIDRIVE_S3_*` / `UNIDRIVE_WEBDAV_*`（见 §4.1 / §4.4）。
- 本地加密库：`save_cloud_credentials` 写入 `~/.config/uglo/<instanceId>.enc`（AES-256-GCM，密钥派生自 machine-id）。
- 服务端实例：`save_cloud_credentials` 先尝试在网关创建实例，成功后把凭据缓存到本地加密库；`driveId` 即实例 id。

> 其余 Provider 不注册本地适配器。调用 `ensureDrive` 时若类型不在本地注册表，则要求服务端目录中存在该类型（`live` / `coming_soon`），并用 `RemoteDrive` 经网关访问；`unsupported` 或目录中不存在则报错。

---

## 4. 本地直连细节

### 4.1 S3 兼容存储配置

覆盖：AWS S3、Cloudflare R2、MinIO、Backblaze B2、Wasabi、阿里云 OSS、腾讯云 COS 等一切 S3 API 兼容服务。零运行时依赖——SigV4 纯本地实现（Node crypto），签名正确性由黄金向量回归锁定（`test/s3.test.mjs`）。

| 通道     | 字段                                                                                                                                                                                                                  |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 环境变量   | `UNIDRIVE_S3_ACCESS_KEY_ID`、`UNIDRIVE_S3_SECRET_ACCESS_KEY`、`UNIDRIVE_S3_BUCKET`，可选 `UNIDRIVE_S3_REGION`（R2 用 `auto`，默认 `us-east-1`）、`UNIDRIVE_S3_ENDPOINT`（自定义端点）、`UNIDRIVE_S3_PATH_STYLE`（`1`/`true`） |
| MCP 工具 | `save_cloud_credentials { cloudType: 's3', accessKeyId, secretAccessKey, bucket, region?, endpoint?, pathStyle?, name? }` |

寻址规则：配置 `endpoint` 时默认 **path-style**（`{endpoint}/{bucket}/{key}`），否则 AWS **虚拟主机式**（`{bucket}.s3.{region}.amazonaws.com`）；`pathStyle: true/false` 可显式覆盖。

### 4.2 S3 操作语义与边界

| 操作 | 语义 |
| --- | --- |
| 读 `readFile` | GET + `Range: bytes=0-(maxLength-1)` 只取所需字节；UTF-8 解码后截断（默认 50KB） |
| 下载 `getDownloadUrl` | 预签名 GET 直链，有效期 **3600 秒**（查询串签名，`UNSIGNED-PAYLOAD`） |
| 写 `uploadFile` | ≤8MB 单 PUT 直传；>8MB 自动 multipart（8MB 分片，init/part/complete，失败自动 abort） |
| 本机文件上传 `uploadFileFromPath` | 流式读取本机文件，>8MB 走 multipart，内存占用有界（支持 >5GB）；文件不存在返回 `INVALID_ARGUMENT` |
| 预签名上传 `getUploadUrl` | 签发 PUT 直链（数据面直连厂商），默认 3600 秒，可配置 60–604800 秒 |
| 复制 `copyFile` | 服务端 CopyObject（单次 ≤5GB；S3 限制更大对象需分片复制） |
| 列表分页 `listFiles` | ListObjectsV2 continuation-token 跨页拉取（单次最多 10 页），文件夹优先排序，返回 `nextOffset` / `nextCursor` / `hasMore` |
| 文件夹 | key 以 `/` 结尾的零字节对象；列表经 `delimiter=/` 映射为目录树 |
| 删除 `deleteFile` | 若存在子对象：`POST /?delete` 批量清理（含 Content-MD5）后删标记；**单次上限 1000 个**，超出需多次调用（stderr 告警） |
| 移动/重命名 | CopyObject + DeleteObject；文件夹自动递归（单次上限 1000 个）；移动/重命名前会先扫描前缀 |
| 搜索 `searchFiles` | S3 无服务端搜索：**扫描前 1000 个 key** 做包含匹配，大桶不保证完整 |
| 凭证校验 `login` | 每个会话一次最小 ListObjectsV2 请求验证凭证/bucket；并发调用共享同一次校验（in-flight 去重）；校验失败给出可读错误 |

签名细节：SignedHeaders = `host` + 全部 `x-amz-*` + `content-type` + `content-md5` + `content-length`（`Range` 不签名，符合 SigV4 规范）。

### 4.3 S3 错误归一化

| 服务端返回 | 客户端错误 |
| --- | --- |
| 403 / `InvalidAccessKeyId` / `SignatureDoesNotMatch` / `AccessDenied` | `S3: access denied — check accessKeyId/secretAccessKey/bucket (...)` |
| 404 / `NoSuchKey` / `NoSuchBucket` | `S3: not found — ...` |
| 未配置凭证（login 时） | `S3: not configured — provide ... via save_cloud_credentials or set UNIDRIVE_S3_*` |
| 网络不可达 | `S3: cannot reach endpoint (...)` |

### 4.4 WebDAV 配置与语义

| 通道 | 字段 |
| --- | --- |
| 环境变量 | `UNIDRIVE_WEBDAV_BASE_URL`，可选 `UNIDRIVE_WEBDAV_USERNAME`、`UNIDRIVE_WEBDAV_PASSWORD` |
| MCP 工具 | `save_cloud_credentials { cloudType: 'webdav', baseUrl, username?, password?, name? }` |

- `baseUrl` 为 DAV 根（如 Nextcloud `https://cloud.example.com/remote.php/dav/files/<user>`）。客户端统一按 `/` 根路径操作，内部映射为相对 `baseUrl` 的路径。
- 坚果云：`baseUrl` 固定为 `https://dav.jianguoyun.com/dav/`，密码使用「应用密码」（账户信息 → 安全选项 → 第三方应用管理），不要使用登录密码。
- 列表使用 `PROPFIND`（`Depth: 1`）解析 `d:response`；文件读写/上传/删除走 `GET` / `PUT` / `DELETE`；移动/重命名优先 `MOVE`（`Destination` 头）。
- Basic Auth；密码建议使用应用专用密码。`401` 归一化为 `AUTH_REQUIRED`。
- 目录创建 `MKCOL`；已存在返回冲突时按幂等成功处理。

---

## 5. 服务端网关适配器（RemoteDrive）

触发条件：请求的 `cloudType` **不在本地注册表**（即非 `s3` / `webdav`）且出现在服务端目录（`GET /api/drive-types`）中。服务端上线新 Provider 后客户端零改动自动支持；目录不可达时降级为本地 2 个 keys 类型。

### 5.1 传输模型

- **控制面**（鉴权、令牌轮换、元数据、计量、审计，小流量）→ Uglo 网关
- **数据面**（文件字节流）→ 网关签发厂商短期直链，客户端**直连厂商**，不经营关网

### 5.2 v1 契约（未实现的 op 返回 501）

```
控制面：
GET  /api/fs/{type}/list?path=&limit=&offset=     → ListResult
GET  /api/fs/{type}/search?query=&limit=&offset=  → ListResult
GET  /api/fs/{type}/account                       → AccountInfo
POST /api/fs/{type}/folder  { path }              → { success }
POST /api/fs/{type}/delete  { path }              → { success }
POST /api/fs/{type}/move    { fromPath, toPath }  → { success }
POST /api/fs/{type}/rename  { path, newName }     → { success }

数据面：
GET  /api/fs/{type}/download?path=                → { downloadUrl, method?, headers? }   # 短期直链
POST /api/fs/{type}/upload-url { path, size }     → { uploadUrl, method?, headers? }     # 预签名直传（v1 ≤5GB）
GET  /api/fs/{type}/read?path=&maxLength=         → { content }   # 兜底：厂商无法签发直链时的小文本中转
```

### 5.3 错误归一化

| 服务端返回 | 客户端错误 |
| --- | --- |
| 501 | `file proxy for this drive is not live on the server yet (Coming Soon)` |
| 404 | `path not found` |
| 401 / 403 | `drive is not connected or authorization expired — connect it in the Uglo Dashboard and retry` |
| 429 | `rate limited, please retry later` |

---

## 6. MCP 工具参考（17 个）

`cloudType` 为**必填**参数，枚举由目录快照动态构建（服务端目录 ∪ 本地 `s3`/`webdav`）。不再有默认云盘（旧版缺省回退 `baidu` 的行为已移除）。

所有数据类工具额外接受可选 `driveId`：当同一 `cloudType` 配置了多个实例（如两个 S3 bucket）时，用它精确定位实例；省略时若该类型有多个实例会报 `INVALID_ARGUMENT`。

### 凭证类

| 工具 | 必填参数 | 说明 |
| --- | --- | --- |
| `login` | `cloudType`（OAuth 类） | 返回 `authorizeUrl`，用户浏览器完成授权（网关托管） |
| `list_cloud_drives` | — | 云盘目录快照：`cloudType` / `displayName` / `authType` / `status`(`live`\|`coming_soon`\|`unsupported`) / `source`(`server`\|`local`) |
| `save_cloud_credentials` | `cloudType`（非 OAuth 类）+ `cookie`（Cookie 类）或 keys 字段（S3/WebDAV） | Cookie 类只存网关（`PUT /api/drives/{type}`）；S3/WebDAV 优先创建网关实例并缓存本地加密库 |
| `list_cloud_credentials` | — | 合并服务端已连接实例 + 本地 keys 凭证 |
| `remove_cloud_credentials` | `cloudType`，可选 `driveId` | 服务端断开实例并清理本地缓存；省略 `driveId` 时断开整个类型 |

### 数据类

| 工具 | 必填参数 | 说明 |
| --- | --- | --- |
| `get_cloud_account_info` | `cloudType` | 用户名 / 容量 / 用量 |
| `list_cloud_files` | `path`, `cloudType` | 目录视图；`limit`（默认 50，上限 200）/ `offset` |
| `search_cloud_files` | `query`, `cloudType` | 模糊搜索；`limit`（默认 20，上限 100） |
| `read_cloud_file` | `path`, `cloudType` | `maxLength` 默认 50KB |
| `create_cloud_file` | `path`, `cloudType`, `type`(`file`\|`folder`) | file 时 `content` 为文本内容；目标已存在时返回 `CONFLICT`，需 `overwrite: true` 才覆盖 |
| `delete_cloud_file` | `path`, `cloudType`, `type` | **必须 `confirm: true`**；S3 文件夹自动批量清理子对象 |
| `move_cloud_file` | `fromPath`, `toPath`, `cloudType`, `type` | **必须 `confirm: true`**（可能覆盖目标） |
| `rename_cloud_file` | `path`, `newName`, `cloudType`, `type` | **必须 `confirm: true`**（可能覆盖目标）；`newName` 必须是单段名称 |
| `download_cloud_file` | `path`, `cloudType` | 返回可直接 curl/wget 的短期直链 |
| `copy_cloud_file` | `fromPath`, `toPath`, `cloudType` | 需适配器支持 `copy` 能力；目标已存在时返回 `CONFLICT`，需 `overwrite: true` |
| `get_cloud_upload_url` | `path`, `cloudType` | 返回预签名 PUT 直链；`expiresIn` 默认 3600 秒（60–604800） |
| `upload_cloud_file_from_path` | `remotePath`, `localPath`, `cloudType` | 本机文件流式上传（S3 自动分片）；目标已存在时返回 `CONFLICT`，需 `overwrite: true` |

写/删类工具在触达云盘前统一做路径校验：拒绝空路径、控制字符、`..` 越界段，并按 `UNIDRIVE_ALLOWED_PATHS` / `UNIDRIVE_DENIED_PATHS` 限制前缀（见 §8）。

失败响应统一 `{ error, code, retriable }` + `isError: true`，不抛穿进程。

---

## 7. 服务端 API（客户端调用面）

基址 `UNIDRIVE_API_URL`（默认 `https://api.uglohub.com`），鉴权 `Bearer UNIDRIVE_API_KEY`（`src/api-client.ts`，类名 `UgloApiClient`）。受治理 Agent 可用 `UNIDRIVE_AGENT_TOKEN` 或 `--agent-token` 传入 `ag-` token；网关会按 Agent 策略限制 provider/路径/操作，并拒绝访问 `/api/drives/{id}/credential` 等凭证端点。需审批的操作返回 403 `APPROVAL_REQUIRED`（`details.approvalId`），owner 在控制台批准后重试同一调用即可。

| 端点 | 用途 |
| --- | --- |
| `GET /api/oauth/{type}/authorize` | 创建 OAuth 授权会话（login 工具） |
| `GET /api/drives` | 已连接云盘实例列表（凭证工具展示 / 启动预取） |
| `GET /api/drives/{id}/credential` | 取 keys 实例凭证（S3/WebDAV 本地缓存缺失时） |
| `POST /api/drives` | 创建云盘实例（`{ cloudType, name, config, credentials }`；S3/WebDAV 优先走此通道） |
| `PUT /api/drives/{type}` | Cookie 类凭证入库服务端（与控制台一致） |
| `DELETE /api/drives/{type}` | 断开云盘（与控制台一致） |
| `GET /api/drive-types` | **云盘目录权威来源**（DriveCatalog，TTL 10 分钟；失败降级本地 `s3`/`webdav`） |
| `/api/fs/{type}/...` | 文件网关（§5.2 v1 契约） |

---

## 8. 凭证与安全约束

- `UNIDRIVE_API_KEY`、access/refresh token、Cookie、S3 secretAccessKey **禁止**打印、入日志、入仓库、入文档示例（示例一律 `sk-xxx` 占位）
- 本地凭证目录：`~/.config/uglo/`（`UNIDRIVE_STORE_PATH` 可覆盖），AES-256-GCM 加密，密钥派生自 machine-id（salt `uglo-agent-v1`）；目录 `0700`、文件 `0600`，写入为原子替换
- `agent.json` 中的 API Key 同样加密落盘（`apiKeyEnc`）；**明文 `apiKey` 字段被忽略**，不提供旧格式迁移。CLI 只显示「已配置，已隐藏」
- S3 secretAccessKey / WebDAV password 仅存本地加密库；预签名 URL 含签名参数，**不写日志**，即取即用不缓存
- 路径策略（可选）：`UNIDRIVE_ALLOWED_PATHS` / `UNIDRIVE_DENIED_PATHS`（逗号分隔的绝对前缀）。配置允许列表后，列表外的路径一律 `PERMISSION_DENIED`；拒绝列表优先于允许列表
- 破坏性操作（删除/移动/重命名）必须 `confirm: true`；创建/复制/上传默认不覆盖已有目标（`CONFLICT`），仅 `overwrite: true` 放行
- stdout 专用于 MCP 协议帧，日志仅写 stderr；同时支持 `Content-Length` 分帧与 raw NDJSON 两种输入

---

## 9. 0.3.0 破坏性变更摘要

| 项目 | 0.2.x | 0.3.x（当前） |
| --- | --- | --- |
| npm 包 / 命令 | `sync-vault-agent` / `mcp-agent` | `uglo` / `uglo` |
| 配置目录 | `~/.config/sync-vault/` | `~/.config/uglo/` |
| API 基址变量 | `UNIDRIVE_AUTH_URL` | `UNIDRIVE_API_URL` |
| 本地适配器 | baidu/aliyun/115/quark/onedrive/s3 共 6 个 | 仅 s3/webdav |
| OAuth/Cookie | 客户端发短时 token 直连（`POST /api/token/issue`） | 网关 `/api/fs` 托管，本地不落厂商 token |
| 凭证库 schema | token/expiresAt/providerInfo 等 | 仅 keys（S3/WebDAV） |
| `cloudType` | 可省略，缺省 `baidu` | **必填** |
| 工具 schema | 仅增量兼容 | 按新定位重写，不保证旧调用兼容 |
