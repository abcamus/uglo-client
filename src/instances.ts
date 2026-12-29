import { createLogger } from './utils/logger.js'
import type { UgloApiClient, DriveCredentialResponse, DriveInstance } from './api-client.js'
import type { CredentialStore, StoredCredentials } from './store.js'

const logger = createLogger('instances')

/** 服务端 keys 实例 → 本地加密凭证（S3/WebDAV 直连）。 */
export function storedFromServer(response: DriveCredentialResponse): StoredCredentials | null {
  if (response.credential.kind !== 'keys') return null
  const values = response.credential.values
  const config = response.drive.config || {}

  if (response.drive.cloudType === 's3') {
    const accessKeyId = values.accessKeyId
    const secretAccessKey = values.secretAccessKey
    if (!accessKeyId || !secretAccessKey) return null
    return {
      driveId: response.drive.id,
      cloudType: 's3',
      displayName: response.drive.name,
      name: response.drive.name,
      config,
      s3: {
        accessKeyId,
        secretAccessKey,
        bucket: config.bucket || values.bucket || '',
        ...(config.region ? { region: config.region } : {}),
        ...(config.endpoint ? { endpoint: config.endpoint } : {}),
        pathStyle: config.pathStyle === 'true' || config.pathStyle === '1' ? true : config.pathStyle === 'false' ? false : undefined,
      },
    }
  }

  if (response.drive.cloudType === 'webdav') {
    const baseUrl = config.baseUrl || values.baseUrl || ''
    if (!baseUrl) return null
    return {
      driveId: response.drive.id,
      cloudType: 'webdav',
      displayName: response.drive.name,
      name: response.drive.name,
      config,
      webdav: {
        baseUrl,
        ...(values.username ? { username: values.username } : {}),
        ...(values.password ? { password: values.password } : {}),
      },
    }
  }

  return null
}

/** 本地凭证 → 适配器构造参数。 */
export function accountFromStored(creds: StoredCredentials): any {
  if (creds.s3) {
    return { type: 's3', ...creds.s3 }
  }
  if (creds.webdav) {
    return { type: 'webdav', ...creds.webdav }
  }
  return null
}

/** 按实例 id 取 keys 账号：优先本地缓存，缺失时向服务端换取并落盘。 */
export async function loadInstanceAccount(
  apiClient: UgloApiClient,
  store: CredentialStore,
  driveId: string
): Promise<{ cloudType: string; account: any } | null> {
  const cached = await store.load(driveId)
  if (cached) {
    const account = accountFromStored(cached)
    return account ? { cloudType: cached.cloudType, account } : null
  }

  try {
    const response = await apiClient.getDriveCredential(driveId)
    const stored = storedFromServer(response)
    if (!stored) return null
    const account = accountFromStored(stored)
    if (!account) return null
    await store.save(stored.cloudType, stored)
    return { cloudType: stored.cloudType, account }
  } catch (e: any) {
    logger.warn(`Failed to load instance ${driveId} from server: ${e?.message || e}`)
    return null
  }
}

/** 预取服务端 keys 实例并缓存到本地（best-effort）。 */
export async function syncServerInstances(apiClient: UgloApiClient, store: CredentialStore): Promise<DriveInstance[]> {
  const { drives } = await apiClient.getAuthorizedDrives()
  for (const drive of drives) {
    if (drive.authType !== 'keys') continue
    if (await store.load(drive.id)) continue
    try {
      const response = await apiClient.getDriveCredential(drive.id)
      const stored = storedFromServer(response)
      if (stored) {
        await store.save(stored.cloudType, stored)
        logger.info(`Cached storage instance ${drive.cloudType}/${drive.name} (${drive.id})`)
      }
    } catch (e: any) {
      logger.warn(`Failed to cache instance ${drive.id}: ${e?.message || e}`)
    }
  }
  return drives
}
