import * as fs from 'node:fs'
import * as path from 'node:path'
import { createLogger } from './utils/logger.js'
import { machineKeyFor, encryptWithKey, decryptWithKey } from './utils/secret-box.js'

const logger = createLogger('store')

const FILE_MODE = 0o600
const DIR_MODE = 0o700

/** 本地仅保存 keys 类直连凭证（S3/WebDAV）；OAuth/Cookie 由服务端托管。 */
export interface StoredCredentials {
  /** 服务端实例 id；缺省时以 cloudType 作为文件名 */
  driveId?: string
  cloudType: string
  displayName: string
  /** 用户可见实例名称 */
  name?: string
  /** 非敏感连接参数（bucket/region/endpoint/baseUrl 等） */
  config?: Record<string, string>
  s3?: {
    accessKeyId: string
    secretAccessKey: string
    bucket: string
    region?: string
    endpoint?: string
    pathStyle?: boolean
  }
  webdav?: {
    baseUrl: string
    username?: string
    password?: string
  }
}

interface CredentialsMeta {
  id: string
  cloudType: string
  displayName: string
  loggedIn: boolean
  authType: 'keys'
  /** 非敏感连接信息（不含任何密钥） */
  bucket?: string
  endpoint?: string
  region?: string
  baseUrl?: string
  username?: string
}

const DEFAULT_DIR = path.join(
  process.env.HOME || process.env.USERPROFILE || '',
  '.config', 'uglo'
)

export class CredentialStore {
  private dir: string
  private encryptionKey: Buffer

  constructor(storePath?: string) {
    this.dir = storePath || DEFAULT_DIR
    if (!fs.existsSync(this.dir)) {
      fs.mkdirSync(this.dir, { recursive: true, mode: DIR_MODE })
    }
    try {
      fs.chmodSync(this.dir, DIR_MODE)
    } catch {}
    this.encryptionKey = machineKeyFor(this.dir)
  }

  private filePath(key: string): string {
    return path.join(this.dir, `${key}.enc`)
  }

  async save(cloudType: string, credentials: StoredCredentials): Promise<void> {
    const key = credentials.driveId || cloudType
    const payload = encryptWithKey(JSON.stringify(credentials), this.encryptionKey)

    const tmpPath = this.filePath(key) + '.tmp'
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf-8', mode: FILE_MODE })
    fs.renameSync(tmpPath, this.filePath(key))
    try {
      fs.chmodSync(this.filePath(key), FILE_MODE)
    } catch {}

    logger.info(`Saved credentials for ${key} (${cloudType})`)
  }

  async load(key: string): Promise<StoredCredentials | null> {
    const filePath = this.filePath(key)
    if (!fs.existsSync(filePath)) return null

    const payload = fs.readFileSync(filePath, 'utf-8')
    const decrypted = decryptWithKey(payload, this.encryptionKey)
    if (decrypted === null) {
      logger.warn(`Failed to decrypt credentials for ${key}`)
      return null
    }
    try {
      return JSON.parse(decrypted)
    } catch (e: any) {
      logger.warn(`Failed to parse credentials for ${key}: ${e.message}`)
      return null
    }
  }

  async remove(key: string): Promise<void> {
    const filePath = this.filePath(key)
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath)
      logger.info(`Removed credentials for ${key}`)
    }
  }

  async loadAll(): Promise<StoredCredentials[]> {
    const out: StoredCredentials[] = []
    for (const file of fs.readdirSync(this.dir).filter(f => f.endsWith('.enc'))) {
      const creds = await this.load(file.replace(/\.enc$/, ''))
      if (creds) out.push(creds)
    }
    return out
  }

  async list(): Promise<CredentialsMeta[]> {
    const files = fs.readdirSync(this.dir).filter(f => f.endsWith('.enc'))

    const results: CredentialsMeta[] = []
    for (const file of files) {
      const id = file.replace('.enc', '')
      const creds = await this.load(id)
      if (!creds) continue
      const cloudType = creds.cloudType || id
      results.push({
        id,
        cloudType,
        displayName: creds.name || creds.displayName || cloudType,
        loggedIn: true,
        authType: 'keys',
        ...(creds.s3
          ? {
              bucket: creds.s3.bucket,
              ...(creds.s3.endpoint ? { endpoint: creds.s3.endpoint } : {}),
              ...(creds.s3.region ? { region: creds.s3.region } : {}),
            }
          : {}),
        ...(creds.webdav
          ? {
              baseUrl: creds.webdav.baseUrl,
              ...(creds.webdav.username ? { username: creds.webdav.username } : {}),
            }
          : {}),
      })
    }

    return results
  }
}
