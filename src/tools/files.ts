import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { createLogger } from '../utils/logger.js';
import { DriveRegistry } from '../drives/index.js';
import { driveProviderRegistry } from '../drives/registry.js';
import { RemoteDrive } from '../drives/remote.js';
import { copyDriveFileLocal } from '../drives/relay.js';
import { normalizeDriveError, driveError, requireCapability, isDriveError } from '../drives/adapter.js';
import { CloudDrive } from '../drives/types.js';
import { assertSafePath, assertSafeName, loadPathPolicy } from '../utils/policy.js';
import { CredentialStore } from '../store.js';
import { UgloApiClient } from '../api-client.js';
import { DriveCatalog } from '../catalog.js';
import { accountFromStored, loadInstanceAccount } from '../instances.js';

const logger = createLogger('tools');

const DRIVE_ID_PROP = {
  type: 'string',
  description:
    'Optional storage instance id (from list_cloud_credentials / the dashboard) when several instances share one cloudType, e.g. two S3 buckets. Omit when the cloudType has a single connection.',
};

function allTypesDesc(types: string[]): string {
  return `Cloud storage type. Available: ${types.map((t: string) => `'${t}'`).join(', ')}. Pass driveId when multiple instances of a type are configured.`;
}

type DataToolDefinition = {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
};

/** cloudType 枚举由调用方传入（MCP 运行时为 Uglo 目录快照；CLI 为本地 keys 类型） */
export function buildDataToolDefinitions(types: string[]): DataToolDefinition[] {
  const defs: DataToolDefinition[] = [
    {
      name: 'get_cloud_account_info',
      description: 'Get cloud storage account information including username, storage capacity, and usage statistics.',
      inputSchema: {
        type: 'object',
        properties: {
          cloudType: {
            type: 'string',
            description: allTypesDesc(types),
            enum: types,
          },
        },
        required: ['cloudType'],
      },
    },
    {
      name: 'list_cloud_files',
      description: 'List files and folders in a specific cloud storage directory. Items with isFolder: true are folders, isFolder: false are files.',
      inputSchema: {
        type: 'object',
        properties: {
          cloudType: {
            type: 'string',
            description: allTypesDesc(types),
            enum: types,
          },
          path: { type: 'string', description: "Directory path to list. Defaults to root '/'." },
          limit: { type: 'number', description: 'Number of items to return (default: 50, max: 200).' },
          offset: { type: 'number', description: 'Starting index for pagination.' },
        },
        required: ['path', 'cloudType'],
      },
    },
    {
      name: 'search_cloud_files',
      description: 'Fuzzy search for files and folders in cloud storage. Check the isFolder field: true = folder, false = file.',
      inputSchema: {
        type: 'object',
        properties: {
          cloudType: {
            type: 'string',
            description: allTypesDesc(types),
            enum: types,
          },
          query: { type: 'string', description: 'The search keyword.' },
          limit: { type: 'number', description: 'Number of results to return (default: 20, max: 100).' },
          offset: { type: 'number', description: 'Starting index for pagination.' },
        },
        required: ['query', 'cloudType'],
      },
    },
    {
      name: 'search_all_cloud_files',
      description:
        'Search every connected Uglo drive in one call. Results include driveId, cloudType, path and a stable ' +
        'uglo://<driveId>/<path> URI. Agent path policies are applied by the gateway.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The search keyword.' },
          limit: { type: 'number', description: 'Number of results to return (default: 20, max: 50).' },
          offset: { type: 'number', description: 'Starting index for pagination.' },
        },
        required: ['query'],
      },
    },
    {
      name: 'copy_cloud_file_across_drives',
      description:
        'Copy a file between two Uglo drives. Provide sourceUri/targetUri (uglo://<driveId>/<path>) or ' +
        'sourceDriveId+sourcePath / targetDriveId+targetPath. Local S3/WebDAV keys are relayed by this client ' +
        '(bytes never touch the gateway); server-side drives use the gateway (native same-instance copy, ' +
        'cross-instance relay up to 100 MiB).',
      inputSchema: {
        type: 'object',
        properties: {
          sourceUri: { type: 'string', description: 'Source file as uglo://<driveId>/<path>.' },
          sourceDriveId: { type: 'string', description: 'Source drive id from list_cloud_credentials.' },
          sourcePath: { type: 'string', description: 'Absolute source path.' },
          targetUri: { type: 'string', description: 'Destination file as uglo://<driveId>/<path>.' },
          targetDriveId: { type: 'string', description: 'Destination drive id from list_cloud_credentials.' },
          targetPath: { type: 'string', description: 'Absolute destination path.' },
          overwrite: { type: 'boolean', description: 'Allow replacing an existing destination. Defaults to false.' },
          approvalId: { type: 'string', description: 'Approval id returned by a previous APPROVAL_REQUIRED result.' },
        },
      },
    },
    {
      name: 'read_cloud_file',
      description:
        'Read a file from cloud storage. Provide uri (uglo://<driveId>/<path>, as returned by search_all_cloud_files ' +
        'or list_cloud_credentials) or cloudType + path. Supports text, markdown, code files, and PDF (basic text extraction).',
      inputSchema: {
        type: 'object',
        properties: {
          uri: { type: 'string', description: 'File as uglo://<driveId>/<path>. Takes precedence over cloudType + path.' },
          cloudType: {
            type: 'string',
            description: allTypesDesc(types),
            enum: types,
          },
          path: { type: 'string', description: 'Absolute path of the file in cloud storage.' },
          maxLength: { type: 'number', description: 'Limit bytes to read (default 50KB).' },
        },
        required: [],
      },
    },
    {
      name: 'create_cloud_file',
      description: 'Create a new file or folder in cloud storage.',
      inputSchema: {
        type: 'object',
        properties: {
          cloudType: {
            type: 'string',
            description: allTypesDesc(types),
            enum: types,
          },
          path: { type: 'string', description: "Absolute path for the new file or folder." },
          type: { type: 'string', description: "Type: 'file' or 'folder'.", enum: ['file', 'folder'] },
          content: { type: 'string', description: 'Content to write if creating a file.' },
          overwrite: { type: 'boolean', description: 'Allow replacing an existing file. Defaults to false (fails with CONFLICT).' },
        },
        required: ['path', 'cloudType', 'type'],
      },
    },
    {
      name: 'delete_cloud_file',
      description: 'Delete a file or folder from cloud storage.',
      inputSchema: {
        type: 'object',
        properties: {
          cloudType: {
            type: 'string',
            description: allTypesDesc(types),
            enum: types,
          },
          path: { type: 'string', description: 'Absolute path of the file or folder to delete.' },
          type: { type: 'string', description: "Type: 'file' or 'folder'.", enum: ['file', 'folder'] },
          confirm: { type: 'boolean', description: 'Must be true. Deletion is destructive and requires explicit confirmation.' },
        },
        required: ['path', 'cloudType', 'type'],
      },
    },
    {
      name: 'move_cloud_file',
      description: 'Move a file or folder within cloud storage.',
      inputSchema: {
        type: 'object',
        properties: {
          cloudType: {
            type: 'string',
            description: allTypesDesc(types),
            enum: types,
          },
          fromPath: { type: 'string', description: 'Absolute source path.' },
          toPath: { type: 'string', description: 'Absolute destination path.' },
          type: { type: 'string', description: "Type: 'file' or 'folder'.", enum: ['file', 'folder'] },
          confirm: { type: 'boolean', description: 'Must be true. Moving can overwrite the destination and requires explicit confirmation.' },
        },
        required: ['fromPath', 'toPath', 'cloudType', 'type'],
      },
    },
    {
      name: 'rename_cloud_file',
      description: 'Rename a file or folder in cloud storage.',
      inputSchema: {
        type: 'object',
        properties: {
          cloudType: {
            type: 'string',
            description: allTypesDesc(types),
            enum: types,
          },
          path: { type: 'string', description: 'Absolute path of the file or folder.' },
          newName: { type: 'string', description: 'New name.' },
          type: { type: 'string', description: "Type: 'file' or 'folder'.", enum: ['file', 'folder'] },
          confirm: { type: 'boolean', description: 'Must be true. Renaming can overwrite the destination and requires explicit confirmation.' },
        },
        required: ['path', 'newName', 'cloudType', 'type'],
      },
    },
    {
      name: 'download_cloud_file',
      description: 'Generate a download URL for a cloud file. Returns a temporary URL that can be used with curl/wget.',
      inputSchema: {
        type: 'object',
        properties: {
          cloudType: {
            type: 'string',
            description: allTypesDesc(types),
            enum: types,
          },
          path: { type: 'string', description: 'Absolute path of the file in cloud storage.' },
        },
        required: ['path', 'cloudType'],
      },
    },
    {
      name: 'copy_cloud_file',
      description: 'Copy a file or folder inside the same cloud storage without downloading it locally (where the provider supports server-side copy).',
      inputSchema: {
        type: 'object',
        properties: {
          cloudType: {
            type: 'string',
            description: allTypesDesc(types),
            enum: types,
          },
          fromPath: { type: 'string', description: 'Absolute source path.' },
          toPath: { type: 'string', description: 'Absolute destination path.' },
          overwrite: { type: 'boolean', description: 'Allow replacing an existing destination. Defaults to false (fails with CONFLICT).' },
        },
        required: ['fromPath', 'toPath', 'cloudType'],
      },
    },
    {
      name: 'get_cloud_upload_strategy',
      description:
        'Negotiate how to upload to a connected drive before transferring bytes. Returns transfer-session, ' +
        'presigned-direct (including S3 request leases), client-direct (WebDAV, presign locally), gateway-relay ' +
        'or unsupported, plus limits and endpoints.',
      inputSchema: {
        type: 'object',
        properties: {
          cloudType: {
            type: 'string',
            description: allTypesDesc(types),
            enum: types,
          },
          driveId: DRIVE_ID_PROP,
          size: { type: 'number', description: 'Optional expected upload size in bytes.' },
        },
        required: ['cloudType'],
      },
    },
    {
      name: 'request_cloud_lease',
      description:
        'Exchange a connected drive for one short-lived, single-request lease. S3 returns a 60-second presigned URL ' +
        '(GET for download, PUT for upload) scoped to one method and path; agent policy, approvals, quota and audit ' +
        'still run on the gateway. WebDAV stays client-direct and has no lease.',
      inputSchema: {
        type: 'object',
        properties: {
          cloudType: {
            type: 'string',
            description: allTypesDesc(types),
            enum: types,
          },
          operation: {
            type: 'string',
            enum: ['download', 'upload'],
            description: "'download' returns a presigned GET; 'upload' returns a presigned PUT.",
          },
          path: { type: 'string', description: 'Absolute file path this lease is scoped to.' },
          driveId: DRIVE_ID_PROP,
          size: { type: 'number', description: 'Upload size in bytes; required for upload leases on gateway-managed drives.' },
          approvalId: { type: 'string', description: 'Approval id returned by a previous APPROVAL_REQUIRED result.' },
        },
        required: ['operation', 'path', 'cloudType'],
      },
    },
    {
      name: 'get_cloud_upload_url',
      description: 'Create a presigned upload URL (HTTP PUT) for direct transfer to the storage vendor. Supported by S3-compatible storage.',
      inputSchema: {
        type: 'object',
        properties: {
          cloudType: {
            type: 'string',
            description: allTypesDesc(types),
            enum: types,
          },
          path: { type: 'string', description: 'Absolute destination path in cloud storage.' },
          expiresIn: { type: 'number', description: 'URL lifetime in seconds (default 3600, max 604800).' },
        },
        required: ['path', 'cloudType'],
      },
    },
    {
      name: 'upload_cloud_file_from_path',
      description:
        'Upload a file from the local filesystem to cloud storage. Large files use multipart/resumable transfer where supported ' +
        '(S3-compatible storage handles files over 5GB).',
      inputSchema: {
        type: 'object',
        properties: {
          cloudType: {
            type: 'string',
            description: allTypesDesc(types),
            enum: types,
          },
          localPath: { type: 'string', description: 'Absolute path of the local file to upload.' },
          remotePath: { type: 'string', description: 'Absolute destination path in cloud storage.' },
          overwrite: { type: 'boolean', description: 'Allow replacing an existing file. Defaults to false (fails with CONFLICT).' },
        },
        required: ['localPath', 'remotePath', 'cloudType'],
      },
    },
  ];

  return defs.map(def => ({
    ...def,
    inputSchema: {
      ...def.inputSchema,
      properties: { driveId: DRIVE_ID_PROP, ...def.inputSchema.properties },
    },
  }));
}

// CLI `tools` 命令等离线场景使用本地 keys 类型
export const dataToolDefinitions = buildDataToolDefinitions(driveProviderRegistry.getTypes());

/**
 * 确保实例可用并注册。
 * - S3/WebDAV：本地 keys 适配器直连厂商（env 或加密库凭证）；
 * - 其余类型：一律由服务端网关 `/api/fs` 托管，本地不保存厂商 token。
 */
async function ensureDrive(
  ref: string,
  cloudType: string,
  registry: DriveRegistry,
  store: CredentialStore,
  apiClient: UgloApiClient,
  catalog: DriveCatalog
): Promise<void> {
  try {
    registry.get(ref)
    return
  } catch {
  }

  if (driveProviderRegistry.hasType(cloudType)) {
    if (ref !== cloudType) {
      const loaded = await loadInstanceAccount(apiClient, store, ref)
      if (loaded?.account && loaded.cloudType === cloudType) {
        registry.addDrive(ref, driveProviderRegistry.createDrive(cloudType, loaded.account))
        logger.info(`Loaded storage instance ${cloudType} (${ref})`)
        return
      }
    }

    const stored = await store.load(ref !== cloudType ? ref : cloudType)
    const account = driveProviderRegistry.loadFromEnv(cloudType)
      || (stored ? accountFromStored(stored) : null)
      || { type: cloudType }
    registry.addDrive(ref, driveProviderRegistry.createDrive(cloudType, account))
    return
  }

  const entry = await catalog.find(cloudType, 1500)
  if (entry?.status === 'unsupported') {
    throw driveError('NOT_SUPPORTED', `${cloudType}: not supported by the Uglo gateway`, {
      provider: cloudType,
      operation: 'ensureDrive',
    })
  }
  if (catalog.hasServerCatalog() && !entry) {
    const available = (await catalog.types(1000)).map(t => t.type).join(', ')
    throw new Error(`Unsupported cloud type: '${cloudType}'. Available: ${available}`)
  }

  registry.addDrive(ref, new RemoteDrive(cloudType, entry?.displayName || cloudType, apiClient))
  logger.info(`Remote drive created via Uglo gateway: ${cloudType}`)
}

const DESTRUCTIVE_TOOLS = new Set(['delete_cloud_file', 'move_cloud_file', 'rename_cloud_file'])
const PATH_ARG_KEYS = ['path', 'fromPath', 'toPath', 'remotePath', 'sourcePath', 'targetPath']

/** 所有写/删操作先过路径策略；破坏性操作必须显式 confirm。 */
function enforceWriteSafety(name: string, args: any): void {
  const policy = loadPathPolicy()
  for (const key of PATH_ARG_KEYS) {
    const value = args?.[key]
    if (value !== undefined) assertSafePath(value, { operation: name, policy })
  }
  if (args?.newName !== undefined) assertSafeName(args.newName, { operation: name })

  if (DESTRUCTIVE_TOOLS.has(name) && args?.confirm !== true) {
    throw driveError('INVALID_ARGUMENT', `${name}: destructive operation requires confirm: true`, { operation: name })
  }
}

/** 解析 uglo://<driveId>/<path>，用于按 URI 读取。 */
function parseUgoUri(uri: string, operation: string): { driveId: string; path: string } {
  const match = /^uglo:\/\/([^/]+)(\/.*)?$/.exec(uri.trim())
  if (!match) {
    throw driveError('INVALID_ARGUMENT', `${operation}: invalid uri '${uri}'; expected uglo://<driveId>/<path>`, {
      operation,
    })
  }
  const path = match[2] && match[2] !== '' ? match[2] : '/'
  const decoded = path
    .split('/')
    .map(segment => {
      try {
        return decodeURIComponent(segment)
      } catch {
        throw driveError('INVALID_ARGUMENT', `${operation}: uri contains invalid percent-encoding`, {
          operation,
        })
      }
    })
    .join('/')
  return { driveId: match[1].toLowerCase(), path: decoded }
}

/** 解析 uglo://<driveId>/<path> 或 <side>DriveId+<side>Path 两种入参。 */
function copyEndpoint(args: any, side: 'source' | 'target'): { driveId: string; path: string } {
  const operation = 'copy_cloud_file_across_drives'
  const uri = args?.[`${side}Uri`]
  if (uri) {
    const match = /^uglo:\/\/([^/]+)(\/.*)?$/.exec(String(uri).trim())
    if (!match) {
      throw driveError('INVALID_ARGUMENT', `${operation}: invalid ${side}Uri '${uri}'; expected uglo://<driveId>/<path>`, {
        operation,
      })
    }
    return { driveId: match[1].toLowerCase(), path: match[2] && match[2] !== '' ? match[2] : '/' }
  }

  const driveId = args?.[`${side}DriveId`]
  const rawPath = args?.[`${side}Path`]
  if (!driveId || rawPath === undefined || rawPath === '') {
    throw driveError('INVALID_ARGUMENT', `${operation}: provide ${side}Uri or ${side}DriveId+${side}Path`, { operation })
  }
  const value = String(rawPath)
  return { driveId: String(driveId).toLowerCase(), path: value.startsWith('/') ? value : `/${value}` }
}

/** 目标已存在且未显式 overwrite 时返回 CONFLICT，避免静默覆盖。 */
async function assertNoSilentOverwrite(drive: CloudDrive, path: string, args: any, operation: string): Promise<void> {
  if (args?.overwrite === true || args?.confirm === true) return
  const idx = path.lastIndexOf('/')
  const base = path.slice(idx + 1)
  if (!base) return
  const parent = idx > 0 ? path.slice(0, idx) : '/'

  try {
    const res = await drive.listFiles(parent, 200, 0)
    if (res.files.some(f => f.name === base)) {
      throw driveError('CONFLICT', `${operation}: destination '${path}' already exists; pass overwrite: true to replace it`, {
        provider: drive.type,
        operation,
      })
    }
  } catch (e) {
    if (isDriveError(e) && e.code === 'CONFLICT') throw e
    logger.warn(`${operation}: could not check destination existence (${(e as Error)?.message || 'unknown'})`)
  }
}

function jsonResult(result: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] }
}

/**
 * 本地 S3/WebDAV 直连的字节不经过网关；完成后 best-effort 回传审计与预算。
 * 只对本地直连盘上报，避免与 RemoteDrive 的网关计量重复计数。
 */
function reportDirectUsage(
  apiClient: UgloApiClient,
  drive: CloudDrive,
  ref: string,
  operation: 'read' | 'write' | 'copy' | 'move' | 'rename' | 'delete' | 'folder',
  path: string,
  bytes: number,
  toPath?: string
): void {
  if (drive instanceof RemoteDrive) return
  if (bytes < 0) return
  if (process.env.UNIDRIVE_DIRECT_METERING === '0') return
  if (typeof apiClient.reportDirectUsage !== 'function') return
  if (typeof apiClient.hasCredentials === 'function' && !apiClient.hasCredentials()) return
  void apiClient
    .reportDirectUsage({
      cloudType: drive.type,
      ...(ref && ref !== drive.type ? { driveId: ref } : {}),
      operation,
      path,
      ...(toPath ? { toPath } : {}),
      bytes,
      traceId: `direct-${randomUUID()}`,
    })
    .catch((error) => {
      logger.warn(`direct usage report failed for ${drive.type}: ${(error as Error)?.message || 'unknown'}`)
    })
}

const LEASE_TTL_SECONDS = 60

/** 本地 S3 直接预签名 60 秒租约；WebDAV 无租约能力，保持客户端直连。 */
async function localLease(drive: CloudDrive, operation: 'download' | 'upload', path: string) {
  if (drive.type !== 's3' || typeof drive.getDownloadUrl !== 'function') {
    throw driveError(
      'NOT_SUPPORTED',
      `${drive.type}: request leases are available for S3; WebDAV stays client-direct — use the locally stored keys directly`,
      { provider: drive.type, operation: 'request_cloud_lease' }
    )
  }
  const url = operation === 'upload'
    ? await drive.getUploadUrl?.(path, LEASE_TTL_SECONDS)
    : await drive.getDownloadUrl(path, LEASE_TTL_SECONDS)
  if (!url) {
    throw driveError('NOT_SUPPORTED', `${drive.type}: cannot presign a ${operation} URL locally`, {
      provider: drive.type,
      operation: 'request_cloud_lease',
    })
  }
  return {
    leaseId: `ls_local_${randomUUID()}`,
    cloudType: drive.type,
    driveId: null,
    operation,
    path,
    method: operation === 'upload' ? 'PUT' : 'GET',
    url,
    ...(operation === 'upload' ? { headers: { 'Content-Type': 'application/octet-stream' } } : {}),
    ttlSeconds: LEASE_TTL_SECONDS,
    expiresAt: new Date(Date.now() + LEASE_TTL_SECONDS * 1000).toISOString(),
    singleUse: true,
    traceId: 'local',
    note: 'Presigned locally with the stored S3 key for 60 seconds (single method + path). The vendor URL cannot be revoked before it expires.',
  }
}

export async function executeDataTool(name: string, args: any, registry: DriveRegistry, store: CredentialStore, apiClient: UgloApiClient, catalog: DriveCatalog) {  logger.info(`Executing tool: ${name}`, args);

  const cloudType = args?.cloudType ? String(args.cloudType).toLowerCase() : '';
  const driveId = args?.driveId ? String(args.driveId).toLowerCase() : '';
  const ref = driveId || cloudType;

  try {
    enforceWriteSafety(name, args ?? {})

    if (name === 'read_cloud_file' && args?.uri) {
      if (args?.cloudType !== undefined || args?.path !== undefined) {
        throw driveError('INVALID_ARGUMENT', `${name}: provide either uri or cloudType + path, not both`, {
          operation: name,
        })
      }
      const parsed = parseUgoUri(String(args.uri), name)
      if (parsed.path === '/') {
        throw driveError('INVALID_ARGUMENT', `${name}: uri must point to a file, not a drive root`, {
          operation: name,
        })
      }
      const maxLength =
        args?.maxLength === undefined
          ? undefined
          : Math.min(Math.max(Number(args.maxLength), 1), 1_000_000)
      if (maxLength !== undefined && (!Number.isInteger(maxLength) || maxLength < 1)) {
        throw driveError('INVALID_ARGUMENT', `${name}: maxLength must be a positive integer`, {
          operation: name,
        })
      }
      assertSafePath(parsed.path, { operation: name })

      let local = registry.has(parsed.driveId) ? registry.get(parsed.driveId) : null
      if (!local && driveProviderRegistry.hasType(parsed.driveId)) {
        // uglo://s3/<path> 这类以 cloudType 作 host 的写法
        await ensureDrive(parsed.driveId, parsed.driveId, registry, store, apiClient, catalog)
        local = registry.has(parsed.driveId) ? registry.get(parsed.driveId) : null
      }
      if (!local) {
        const mounts = await apiClient.listNamespace().catch(() => null)
        const mount = mounts?.mounts.find(m => m.driveId === parsed.driveId)
        if (mount && driveProviderRegistry.hasType(mount.cloudType)) {
          await ensureDrive(parsed.driveId, mount.cloudType, registry, store, apiClient, catalog)
          local = registry.has(parsed.driveId) ? registry.get(parsed.driveId) : null
        }
      }

      if (local && !(local instanceof RemoteDrive)) {
        if (!local.isLoggedIn() && driveProviderRegistry.hasType(local.type)) {
          const creds = await store.load(parsed.driveId)
          const account = creds ? accountFromStored(creds) : null
          if (account) local.setCredentials?.(account)
        }
        await local.login()
        if (!local.isLoggedIn()) {
          throw driveError('AUTH_REQUIRED', `${local.type}: connect this drive first`, {
            provider: local.type,
            operation: name,
          })
        }
        return jsonResult({
          uri: `uglo://${parsed.driveId}${parsed.path}`,
          driveId: parsed.driveId,
          cloudType: local.type,
          path: parsed.path,
          content: await local.readFile(parsed.path, maxLength ?? 50000),
        })
      }

      return jsonResult(await apiClient.readNamespaceFile(String(args.uri), maxLength))
    }

    if (name === 'search_all_cloud_files') {
      const query = String(args?.query ?? '')
      if (!query) throw driveError('INVALID_ARGUMENT', `${name}: query is required`, { operation: name })
      const limit = Math.min(Math.max(Number(args?.limit ?? 20), 1), 50)
      const offset = Math.max(0, Number(args?.offset ?? 0))
      const result = await apiClient.searchNamespace(query, limit, offset)
      return jsonResult(result)
    }

    if (name === 'copy_cloud_file_across_drives') {
      const source = copyEndpoint(args, 'source')
      const target = copyEndpoint(args, 'target')
      const policy = loadPathPolicy()
      assertSafePath(source.path, { operation: name, policy })
      assertSafePath(target.path, { operation: name, policy })
      const sourceDrive = registry.has(source.driveId) ? registry.get(source.driveId) : null
      const targetDrive = registry.has(target.driveId) ? registry.get(target.driveId) : null
      const sourceLocal = sourceDrive !== null && !(sourceDrive instanceof RemoteDrive)
      const targetLocal = targetDrive !== null && !(targetDrive instanceof RemoteDrive)

      if (sourceLocal || targetLocal) {
        if (!sourceDrive || !targetDrive) {
          const missing = !sourceDrive ? source.driveId : target.driveId
          throw driveError(
            'NOT_SUPPORTED',
            `${name}: drive '${missing}' is not configured in this client; connect it locally (S3/WebDAV keys) ` +
              'or use the gateway copy with both drives connected server-side',
            { operation: name }
          )
        }
        await assertNoSilentOverwrite(targetDrive, target.path, args, name)
        const nativeCopy = (sourceDrive as CloudDrive).copyFile
        if (sourceDrive === targetDrive && typeof nativeCopy === 'function') {
          await nativeCopy.call(sourceDrive, source.path, target.path)
          reportDirectUsage(apiClient, targetDrive, target.driveId, 'copy', source.path, 0, target.path)
          return jsonResult({ copied: true, mode: 'native', source, target })
        }
        const relayed = await copyDriveFileLocal(sourceDrive, source.path, targetDrive, target.path)
        reportDirectUsage(
          apiClient,
          targetDrive,
          target.driveId,
          'copy',
          source.path,
          relayed.bytes,
          target.path
        )
        return jsonResult({ copied: true, mode: 'client-relay', source, target, bytes: relayed.bytes })
      }

      const result = await apiClient.copyAcrossDrives({
        ...(args?.sourceUri ? { sourceUri: String(args.sourceUri) } : {}),
        ...(args?.targetUri ? { targetUri: String(args.targetUri) } : {}),
        ...(args?.sourceDriveId || args?.sourcePath
          ? {
              source: {
                ...(args?.sourceDriveId ? { driveId: String(args.sourceDriveId) } : {}),
                path: String(args?.sourcePath ?? ''),
              },
            }
          : {}),
        ...(args?.targetDriveId || args?.targetPath
          ? {
              target: {
                ...(args?.targetDriveId ? { driveId: String(args.targetDriveId) } : {}),
                path: String(args?.targetPath ?? ''),
              },
            }
          : {}),
        overwrite: args?.overwrite === true,
        ...(args?.approvalId ? { approvalId: String(args.approvalId) } : {}),
      })
      return jsonResult(result)
    }

    if (name === 'get_cloud_upload_strategy') {
      const type = String(args?.cloudType ?? '').toLowerCase()
      if (!type) throw driveError('INVALID_ARGUMENT', `${name}: cloudType is required`, { operation: name })
      const ref = driveId || type
      const size = args?.size === undefined ? undefined : Math.max(0, Number(args.size))
      if (registry.has(ref)) {
        const drive = registry.get(ref)
        if (drive instanceof RemoteDrive) {
          const result = await apiClient.getUploadStrategy({
            cloudType: drive.type,
            ...(driveId ? { driveId } : {}),
            ...(size === undefined ? {} : { size }),
          })
          return jsonResult(result)
        }
        const presign = typeof drive.getUploadUrl === 'function'
        return jsonResult({
          cloudType: drive.type,
          driveId: ref,
          name: ref,
          uri: `local://${ref}/`,
          serverSide: false,
          size: size ?? null,
          strategy: 'client-direct',
          chunked: null,
          requiresComplete: false,
          verifiesSize: false,
          supportsResume: false,
          maxSingleRequestBytes: null,
          fits: null,
          endpoints: { create: null, complete: null },
          presign,
          note: presign
            ? 'Local client drive: presign the vendor upload locally with get_cloud_upload_url, or take a 60-second single-request lease with request_cloud_lease.'
            : 'Local client drive: upload bytes directly to the vendor with the stored credentials (no presign endpoint).',
        })
      }
      const result = await apiClient.getUploadStrategy({
        cloudType: type,
        ...(driveId ? { driveId } : {}),
        ...(size === undefined ? {} : { size }),
      })
      return jsonResult(result)
    }

    if (!cloudType) {
      throw driveError('INVALID_ARGUMENT', `${name}: cloudType is required`, { operation: name })
    }

    if (name === 'request_cloud_lease') {
      const operation = String(args?.operation ?? '').toLowerCase()
      if (operation !== 'download' && operation !== 'upload') {
        throw driveError('INVALID_ARGUMENT', `${name}: operation must be download or upload`, { operation: name })
      }
      const path = String(args?.path ?? '')
      if (!path) throw driveError('INVALID_ARGUMENT', `${name}: path is required`, { operation: name })
      const size = args?.size === undefined ? undefined : Number(args.size)
      if (size !== undefined && (!Number.isInteger(size) || size < 0)) {
        throw driveError('INVALID_ARGUMENT', `${name}: size must be a non-negative integer`, { operation: name })
      }

      if (registry.has(ref)) {
        const drive = registry.get(ref)
        if (!(drive instanceof RemoteDrive)) {
          if (!drive.isLoggedIn() && driveProviderRegistry.hasType(cloudType)) {
            const creds = await store.load(ref)
            const account = creds ? accountFromStored(creds) : null
            if (account) drive.setCredentials?.(account)
          }
          if (!drive.isLoggedIn()) {
            throw driveError('AUTH_REQUIRED', `${cloudType}: connect this drive first (login or save_cloud_credentials)`, {
              provider: cloudType,
              operation: name,
            })
          }
          return jsonResult(await localLease(drive, operation, path))
        }
      }

      const lease = await apiClient.requestLease({
        cloudType,
        operation,
        path,
        ...(driveId ? { driveId } : {}),
        ...(size === undefined ? {} : { size }),
        ...(args?.approvalId ? { approvalId: String(args.approvalId) } : {}),
      })
      return jsonResult(lease)
    }

    await ensureDrive(ref, cloudType, registry, store, apiClient, catalog)

    const drive = registry.get(ref);

    // 会话中途保存的本地 keys 凭证（S3/WebDAV）：未登录时从加密库补载
    if (!drive.isLoggedIn() && driveProviderRegistry.hasType(cloudType)) {
      const creds = await store.load(ref)
      const account = creds ? accountFromStored(creds) : null
      if (account) drive.setCredentials?.(account)
    }

    await drive.login();
    if (!drive.isLoggedIn()) {
      throw new Error(`${cloudType}: login failed`);
    }

    let result: any;

    switch (name) {
      case 'list_cloud_files': {
        const path = args.path || '/';
        const limit = Math.min(Number(args.limit ?? 50), 200);
        const offset = Math.max(0, Number(args.offset ?? 0));
        result = await drive.listFiles(path, limit, offset);
        break;
      }

      case 'search_cloud_files': {
        const query = args.query || '';
        const limit = Math.min(Number(args.limit ?? 20), 100);
        const offset = Math.max(0, Number(args.offset ?? 0));
        result = await drive.searchFiles(query, limit, offset);
        break;
      }

      case 'read_cloud_file': {
        const path = args.path;
        const maxLength = args.maxLength || 50000;
        const content = await drive.readFile(path, maxLength);
        reportDirectUsage(apiClient, drive, ref, 'read', path, Buffer.byteLength(content, 'utf8'));
        result = { content };
        break;
      }

      case 'get_cloud_account_info': {
        const info = await drive.getAccountInfo();
        result = info;
        break;
      }

      case 'create_cloud_file': {
        if (args.type === 'folder') {
          result = { success: await drive.createFolder(args.path) };
          reportDirectUsage(apiClient, drive, ref, 'folder', args.path, 0);
        } else {
          await assertNoSilentOverwrite(drive, args.path, args, name)
          const content = args.content || ''
          result = { success: await drive.uploadFile(args.path, content) };
          reportDirectUsage(apiClient, drive, ref, 'write', args.path, Buffer.byteLength(content, 'utf8'));
        }
        break;
      }

      case 'delete_cloud_file': {
        result = { success: await drive.deleteFile(args.path) };
        reportDirectUsage(apiClient, drive, ref, 'delete', args.path, 0);
        break;
      }

      case 'move_cloud_file': {
        result = { success: await drive.moveFile(args.fromPath, args.toPath) };
        reportDirectUsage(apiClient, drive, ref, 'move', args.fromPath, 0, args.toPath);
        break;
      }

      case 'rename_cloud_file': {
        result = { success: await drive.renameFile(args.path, args.newName) };
        reportDirectUsage(apiClient, drive, ref, 'rename', args.path, 0);
        break;
      }

      case 'download_cloud_file': {
        const downloadUrl = await drive.getDownloadUrl(args.path);
        result = { downloadUrl };
        break;
      }

      case 'copy_cloud_file': {
        requireCapability(drive, 'copy');
        await assertNoSilentOverwrite(drive, args.toPath, args, name)
        result = { success: await drive.copyFile!(args.fromPath, args.toPath) };
        reportDirectUsage(apiClient, drive, ref, 'copy', args.fromPath, 0, args.toPath);
        break;
      }

      case 'get_cloud_upload_url': {
        if (typeof drive.getUploadUrl !== 'function') {
          throw driveError('NOT_SUPPORTED', `${cloudType}: presigned upload URLs are not supported by this provider`, {
            provider: cloudType,
            operation: name,
          });
        }
        const expiresIn = Math.min(Math.max(Number(args.expiresIn ?? 3600), 60), 604800);
        result = { uploadUrl: await drive.getUploadUrl(args.path, expiresIn) };
        break;
      }

      case 'upload_cloud_file_from_path': {
        if (typeof drive.uploadFileFromPath !== 'function') {
          throw driveError('NOT_SUPPORTED', `${cloudType}: uploading from a local path is not supported by this provider`, {
            provider: cloudType,
            operation: name,
          });
        }
        await assertNoSilentOverwrite(drive, args.remotePath, args, name)
        const stat = await fs.promises.stat(args.localPath).catch(() => null)
        result = { success: await drive.uploadFileFromPath(args.remotePath, args.localPath) };
        if (stat?.isFile()) {
          reportDirectUsage(apiClient, drive, ref, 'write', args.remotePath, stat.size)
        }
        break;
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }

    logger.info(`Tool ${name} completed`);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (e: any) {
    const err = normalizeDriveError(e, { provider: cloudType || 'unknown', operation: name });
    logger.error(`Tool ${name} failed:`, err.message);
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({ error: err.message, code: err.code, retriable: err.retriable }, null, 2),
      }],
      isError: true,
    };
  }
}
