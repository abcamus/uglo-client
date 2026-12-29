import { createLogger } from './utils/logger.js'
import { UgloApiClient, DriveTypeMeta } from './api-client.js'
import { driveProviderRegistry } from './drives/registry.js'

const logger = createLogger('drive-catalog')

const CACHE_TTL_MS = 10 * 60 * 1000

/** 目录状态：live 可用；coming_soon 服务端已登记但未上线；unsupported 暂不支持 */
export type DriveStatus = 'live' | 'coming_soon' | 'unsupported'

export interface CatalogEntry {
  type: string
  displayName: string
  authType: string
  source: 'server' | 'local'
  status: DriveStatus
}

/**
 * Uglo 云盘目录。
 *
 * 权威来源是 GET /api/drive-types（Bearer API key）。服务端目录决定可用
 * provider 与状态；本地仅补充 keys 直连类型（S3/WebDAV），保证服务端不可达时
 * 仍能枚举本地直连能力。服务端上线新 provider 后客户端无需升级即可发现。
 */
export class DriveCatalog {
  private apiClient: UgloApiClient
  private serverTypes: DriveTypeMeta[] | null = null
  private fetchedAt = 0
  private inflight: Promise<void> | null = null

  constructor(apiClient: UgloApiClient) {
    this.apiClient = apiClient
  }

  /** 启动时 best-effort 预取；不抛错、不阻塞 */
  prefetch(): void {
    void this.refresh()
  }

  private refresh(): Promise<void> {
    if (this.inflight) return this.inflight
    if (Date.now() - this.fetchedAt < CACHE_TTL_MS) return Promise.resolve()

    this.inflight = (async () => {
      try {
        const res: any = await this.apiClient.getDriveTypes()
        const items: any[] = Array.isArray(res) ? res : (res?.drives ?? res?.types ?? [])
        const types = normalizeServerTypes(items)
        if (types.length === 0) throw new Error('empty drive-types response')
        this.serverTypes = types
        logger.info(`Drive catalog loaded from server: ${types.map(t => t.type).join(', ')}`)
      } catch (e: any) {
        // 失败时保留旧缓存（若有）；fetchedAt 一并更新，避免每次调用都重试死掉的后端
        logger.warn(`Drive catalog fetch failed, using local adapters: ${e.message}`)
      } finally {
        this.fetchedAt = Date.now()
        this.inflight = null
      }
    })()
    return this.inflight
  }

  /** 目录快照：服务端类型在前，本地 keys 直连类型补齐（并集）。waitMs>0 时最多等待刷新这么久 */
  async types(waitMs = 0): Promise<CatalogEntry[]> {
    if (Date.now() - this.fetchedAt >= CACHE_TTL_MS) {
      const pending = this.refresh()
      if (waitMs > 0) await Promise.race([pending, sleep(waitMs)])
    }
    return this.snapshot()
  }

  private snapshot(): CatalogEntry[] {
    const entries: CatalogEntry[] = []
    const seen = new Set<string>()

    for (const t of this.serverTypes ?? []) {
      const type = t.type.toLowerCase()
      if (!type || seen.has(type)) continue
      seen.add(type)
      entries.push({
        type,
        displayName: t.displayName || type,
        authType: (t.authType || 'oauth').toLowerCase(),
        source: 'server',
        status: normalizeStatus(t.status, t.available),
      })
    }

    for (const p of driveProviderRegistry.getAllProviders()) {
      const type = p.type.toLowerCase()
      if (seen.has(type)) continue
      seen.add(type)
      entries.push({ type, displayName: p.displayName, authType: p.authType, source: 'local', status: 'live' })
    }

    return entries
  }

  /** 是否已成功拿到服务端目录；用于区分「未知类型」与「目录暂不可达」。 */
  hasServerCatalog(): boolean {
    return this.serverTypes !== null
  }

  async find(type: string, waitMs = 1000): Promise<CatalogEntry | null> {
    const t = String(type || '').toLowerCase()
    if (!t) return null
    const entries = await this.types(waitMs)
    return entries.find(e => e.type === t) ?? null
  }

  async displayName(type: string, waitMs = 1000): Promise<string> {
    const entry = await this.find(type, waitMs)
    return entry?.displayName || String(type || '').toLowerCase()
  }
}

function normalizeServerTypes(items: any[]): DriveTypeMeta[] {
  const out: DriveTypeMeta[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const type = String(item.type ?? item.cloudType ?? '').trim().toLowerCase()
    if (!type) continue
    out.push({
      type,
      displayName: String(item.displayName ?? item.name ?? type),
      authType: String(item.authType ?? 'oauth').toLowerCase(),
      status: item.status === undefined ? undefined : String(item.status),
      available: item.available === undefined ? undefined : Boolean(item.available),
    })
  }
  return out
}

function normalizeStatus(status?: string, available?: boolean): DriveStatus {
  const s = String(status ?? '').trim().toLowerCase().replace(/[-\s]+/g, '_')
  if (s === 'coming_soon' || s === 'preview' || s === 'beta' || s === 'planned' || s === 'pending') return 'coming_soon'
  if (s === 'unsupported' || s === 'disabled' || s === 'offline' || s === 'unavailable') return 'unsupported'
  if (s === 'live' || s === 'available' || s === 'ready' || s === 'ga') return 'live'
  if (available === false) return 'coming_soon'
  return 'live'
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
