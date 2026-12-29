import { createLogger } from '../utils/logger.js'
import { driveProviderRegistry } from '../drives/registry.js'
import { CredentialStore, StoredCredentials } from '../store.js'
import { UgloApiClient } from '../api-client.js'
import { DriveCatalog } from '../catalog.js'
import { S3Drive } from '../drives/s3.js'
import { WebDavDrive } from '../drives/webdav.js'
import { normalizeDriveError } from '../drives/adapter.js'
import { storedFromServer } from '../instances.js'
import type { DriveInstance } from '../api-client.js'

const logger = createLogger('tools/credentials')

export interface CredentialTypeSets {
  all: string[]
  oauth: string[]
  /** keys / cookie —— 由 save_cloud_credentials 录入 */
  nonOauth: string[]
}

function localTypeSets(): CredentialTypeSets {
  const providers = driveProviderRegistry.getAllProviders()
  return {
    all: providers.map(p => p.type.toLowerCase()),
    oauth: providers.filter(p => p.authType === 'oauth').map(p => p.type.toLowerCase()),
    nonOauth: providers.filter(p => p.authType !== 'oauth').map(p => p.type.toLowerCase()),
  }
}

/** cloudType 枚举由调用方传入：OAuth 类进 login，keys/cookie 类进 save_cloud_credentials */
export function buildCredentialToolDefinitions(sets: CredentialTypeSets) {
  return [
    {
      name: 'list_cloud_drives',
      description:
        'List every cloud drive known to the Uglo catalog (server-driven, auto-updated) with its auth type and availability status: ' +
        'live = usable now, coming_soon = registered on the gateway but not live yet, unsupported = not available.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'login',
      description: 'Initiate OAuth authorization for a cloud drive. Returns an authorize URL for the user to open in their browser.',
      inputSchema: {
        type: 'object',
        properties: {
          cloudType: {
            type: 'string',
            description: 'OAuth-capable cloud storage type.',
            enum: sets.oauth,
          },
        },
        required: ['cloudType'],
      },
    },
    {
      name: 'save_cloud_credentials',
      description:
        'Save credentials for a non-OAuth drive. Cookie-based drives are stored in the Uglo gateway. ' +
        'S3-compatible storage (AWS S3, Cloudflare R2, MinIO, B2, Wasabi, Aliyun OSS, Tencent COS) takes accessKeyId/secretAccessKey/bucket plus optional region/endpoint/pathStyle. ' +
        'WebDAV takes baseUrl plus optional username/password. S3/WebDAV credentials are stored as a gateway instance; this client uses them for direct data-plane access, and gateway-managed S3 can also be leased per request with request_cloud_lease.',
      inputSchema: {
        type: 'object',
        properties: {
          cloudType: {
            type: 'string',
            description: 'Non-OAuth cloud storage type (cookie or keys based).',
            enum: sets.nonOauth,
          },
          name: { type: 'string', description: 'Optional display name for the new instance, e.g. "S3 · prod bucket".' },
          cookie: { type: 'string', description: 'Cookie string for cookie-based drives.' },
          accessKeyId: { type: 'string', description: 'S3-compatible storage: access key ID.' },
          secretAccessKey: { type: 'string', description: 'S3-compatible storage: secret access key.' },
          bucket: { type: 'string', description: 'S3-compatible storage: bucket name.' },
          region: { type: 'string', description: 'S3-compatible storage: region (AWS; R2 uses "auto"). Defaults to us-east-1.' },
          endpoint: { type: 'string', description: 'S3-compatible storage: custom endpoint URL (R2/MinIO/B2/Wasabi/OSS/COS). Omit for AWS S3.' },
          pathStyle: { type: 'boolean', description: 'S3-compatible storage: force path-style addressing. Defaults to true with a custom endpoint.' },
          baseUrl: { type: 'string', description: 'WebDAV: server URL, e.g. https://dav.example.com/remote.php/dav/files/user.' },
          username: { type: 'string', description: 'WebDAV: username (Basic auth).' },
          password: { type: 'string', description: 'WebDAV: password or app password (Basic auth).' },
        },
        required: ['cloudType'],
      },
    },
    {
      name: 'list_cloud_credentials',
      description: 'List all configured cloud drives and their login status.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'remove_cloud_credentials',
      description:
        'Remove saved cloud drive credentials. Server-connected drives are disconnected server-side as well. ' +
        'Pass driveId to remove a single instance; otherwise the whole cloudType is disconnected.',
      inputSchema: {
        type: 'object',
        properties: {
          cloudType: {
            type: 'string',
            description: 'Cloud storage type.',
            enum: sets.all,
          },
          driveId: { type: 'string', description: 'Optional storage instance id to remove only that instance.' },
        },
        required: ['cloudType'],
      },
    },
  ]
}

export const credentialToolDefinitions = buildCredentialToolDefinitions(localTypeSets())

export async function executeCredentialTool(
  name: string,
  args: any,
  store: CredentialStore,
  apiClient: UgloApiClient,
  catalog: DriveCatalog
): Promise<any> {
  switch (name) {
    case 'list_cloud_drives': {
      const entries = await catalog.types(1500)
      return {
        drives: entries.map(e => ({
          cloudType: e.type,
          displayName: e.displayName,
          authType: e.authType,
          status: e.status,
          source: e.source,
        })),
      }
    }

    case 'login': {
      const { authorizeUrl } = await apiClient.createOAuthSession(args.cloudType)
      return { status: 'pending_authorization', cloudType: args.cloudType, authorizeUrl }
    }

    case 'save_cloud_credentials': {
      const cloudType = String(args.cloudType || '').toLowerCase()
      const entry = await catalog.find(cloudType)

      if (entry?.authType === 'cookie') {
        if (!args.cookie) throw new Error('cookie is required')
        if (entry.source !== 'server') {
          throw new Error(`${cloudType}: cookie drives are managed by the Uglo gateway and cannot be stored locally`)
        }
        await apiClient.saveDriveCookie(cloudType, String(args.cookie))
        return { status: 'ok', cloudType, storage: 'server' }
      }

      if (cloudType !== 's3' && cloudType !== 'webdav') {
        throw new Error(
          `${cloudType}: only OAuth (login) or cookie/keys (save_cloud_credentials) drives are supported`
        )
      }

      const name = args.name ? String(args.name) : undefined
      let localCreds: StoredCredentials
      let verify: () => Promise<void>
      let details: Record<string, unknown>
      let config: Record<string, string>
      let credentials: Record<string, string>

      if (cloudType === 'webdav') {
        if (!args.baseUrl) throw new Error('baseUrl is required for WebDAV')
        const baseUrl = String(args.baseUrl)
        const username = args.username ? String(args.username) : undefined
        const password = args.password ? String(args.password) : undefined
        config = { baseUrl }
        credentials = {
          ...(username ? { username } : {}),
          ...(password ? { password } : {}),
        }
        localCreds = {
          cloudType,
          displayName: 'WebDAV',
          ...(name ? { name } : {}),
          config,
          webdav: { baseUrl, ...(username ? { username } : {}), ...(password ? { password } : {}) },
        }
        verify = () => new WebDavDrive({ type: 'webdav', baseUrl, username, password }).login()
        details = { baseUrl, ...(username ? { username } : {}) }
      } else {
        if (!args.accessKeyId || !args.secretAccessKey || !args.bucket) {
          throw new Error('accessKeyId, secretAccessKey and bucket are required for S3-compatible storage')
        }
        const accessKeyId = String(args.accessKeyId)
        const secretAccessKey = String(args.secretAccessKey)
        const bucket = String(args.bucket)
        const region = args.region ? String(args.region) : undefined
        const endpoint = args.endpoint ? String(args.endpoint) : undefined
        const pathStyle = args.pathStyle === undefined ? undefined : Boolean(args.pathStyle)
        config = {
          bucket,
          ...(region ? { region } : {}),
          ...(endpoint ? { endpoint } : {}),
          ...(pathStyle !== undefined ? { pathStyle: String(pathStyle) } : {}),
        }
        credentials = { accessKeyId, secretAccessKey }
        localCreds = {
          cloudType,
          displayName: 'S3 兼容存储',
          ...(name ? { name } : {}),
          config,
          s3: { accessKeyId, secretAccessKey, bucket, region, endpoint, pathStyle },
        }
        verify = () => new S3Drive({ type: 's3', accessKeyId, secretAccessKey, bucket, region, endpoint, pathStyle }).login()
        details = {
          bucket,
          ...(region ? { region } : {}),
          ...(endpoint ? { endpoint } : {}),
        }
      }

      const server = await tryCreateServerInstance(apiClient, store, {
        cloudType,
        name: name || localCreds.displayName,
        config,
        credentials,
      })
      if (server) {
        return { status: 'ok', cloudType, storage: 'server', driveId: server.id, name: server.name, ...details }
      }

      await store.save(cloudType, localCreds)

      // 保存后立即校验连通性；失败不回滚，但明确告知（不泄露任何密钥）
      let verified = false
      let warning: string | undefined
      try {
        await verify()
        verified = true
      } catch (e) {
        const err = normalizeDriveError(e, { provider: cloudType, operation: 'verify_credentials' })
        warning = `credentials saved but verification failed: ${err.message}`
        logger.warn(`${cloudType} credential verification failed: ${err.code}`)
      }

      return {
        status: 'ok',
        cloudType,
        storage: 'local',
        verified,
        ...details,
        ...(warning ? { warning } : {}),
      }
    }

    case 'list_cloud_credentials': {
      const localDrives = await store.list()
      let serverDrives: DriveInstance[] = []
      try {
        const res = await apiClient.getAuthorizedDrives()
        serverDrives = res.drives || []
      } catch (e: any) {
        logger.warn(`Failed to fetch authorized drives from server: ${e.message}`)
      }

      // 服务端实例（含同类多实例）+ 本地未出现在服务端的 keys 凭证；只回传非敏感元数据
      const serverIds = new Set(serverDrives.map(d => d.id))
      const merged = [
        ...serverDrives.map(d => ({
          driveId: d.id,
          cloudType: d.cloudType,
          name: d.name,
          displayName: d.name,
          uri: `uglo://${d.id}/`,
          authType: d.authType,
          expiresAt: d.expiresAt,
          config: d.config,
        })),
        ...localDrives.filter(d => !serverIds.has(d.id)).map(d => ({
          driveId: d.id,
          cloudType: d.cloudType,
          displayName: d.displayName,
          uri: `uglo://${d.id}/`,
          authType: d.authType,
          ...(d.bucket ? { bucket: d.bucket } : {}),
          ...(d.endpoint ? { endpoint: d.endpoint } : {}),
          ...(d.region ? { region: d.region } : {}),
          ...(d.baseUrl ? { baseUrl: d.baseUrl } : {}),
          ...(d.username ? { username: d.username } : {}),
        })),
      ]
      return { drives: merged }
    }

    case 'remove_cloud_credentials': {
      const cloudType = String(args.cloudType || '').toLowerCase()
      const driveId = args.driveId ? String(args.driveId) : ''

      if (driveId || await catalog.find(cloudType)) {
        try {
          await apiClient.deleteDrive(driveId || cloudType)
        } catch (e: any) {
          logger.warn(`Server-side disconnect failed for ${driveId || cloudType}: ${e.message}`)
        }
      }

      await store.remove(driveId || cloudType)
      return { status: 'ok', cloudType, ...(driveId ? { driveId } : {}) }
    }

    default:
      throw new Error(`Unknown credential tool: ${name}`)
  }
}

/**
 * 在服务端创建 keys 实例并缓存凭证到本地。
 * 服务端不可用 / 未实现时返回 null，由调用方回退到本地加密保存。
 */
async function tryCreateServerInstance(
  apiClient: UgloApiClient,
  store: CredentialStore,
  input: { cloudType: string; name: string; config: Record<string, string>; credentials: Record<string, string> }
): Promise<{ id: string; name: string } | null> {
  try {
    const { drive } = await apiClient.createDriveInstance(input)
    try {
      const response = await apiClient.getDriveCredential(drive.id)
      const stored = storedFromServer(response)
      if (stored) await store.save(stored.cloudType, stored)
    } catch (e: any) {
      logger.warn(`Created instance ${drive.id} but failed to cache credentials locally: ${e.message}`)
    }
    return { id: drive.id, name: drive.name }
  } catch (e: any) {
    logger.warn(`Server-side instance creation unavailable, falling back to local storage: ${e.message}`)
    return null
  }
}
