import { createLogger } from './utils/logger.js'
import { loadConfig } from './config.js'
import { normalizeDriveError, parseRetryAfter } from './drives/adapter.js'

const logger = createLogger('api-client')

export interface DriveTypeMeta {
  type: string
  displayName: string
  authType: string
  status?: string
  available?: boolean
}

/** 服务端存储实例（v1.1）：同一 cloudType 可有多个，id 唯一。 */
export interface DriveInstance {
  id: string
  cloudType: string
  name: string
  config: Record<string, string>
  authType: string
  expiresAt: number | null
  connectedAt: string
}

export interface DriveCredentialResponse {
  drive: DriveInstance
  credential:
    | { kind: 'keys'; values: Record<string, string> }
    | { kind: 'oauth'; accessToken: string; refreshToken?: string; expiresAt: number | null }
    | { kind: 'cookie'; cookie: string; expiresAt: number | null }
}

export interface ProxyResponse {
  status: number
  data: any
  text: string
  headers?: Headers
}

export interface TransferPartTicket {
  url: string
  headers?: Record<string, string>
  size?: number
}

export interface TransferTicket {
  url: string
  method?: string
  headers?: Record<string, string>
  chunkSize?: number
  parts?: TransferPartTicket[]
  range?: boolean
  digest?: 'sha' | 'sha1'
  partParam?: string
  multipartField?: string
  complete?: 'aliyun' | 'box' | 'google' | 'quark' | 'baidu'
  done?: boolean
  completed?: number[]
}

export interface UploadProofPart {
  partId: string
  offset: number
  size: number
  sha1: string
}

export interface UploadProof {
  parts?: UploadProofPart[]
  sha1?: string
}

export interface CreatedTransfer {
  id: string
  kind: string
  op: 'download' | 'upload'
  type: string
  path: string
  size?: number
  expiresAt: string
  transfer: TransferTicket
}

/** GET /api/transfers/{id}：续期后的票据 + 厂商侧进度（v1.4.4）。 */
export interface RefreshedTransfer extends CreatedTransfer {
  progress?: { completed?: number[]; nextOffset?: number }
  manifest?: Array<{ index: number; partId: string; offset: number; size: number; sha1?: string }>
}

export interface CompletedTransfer {
  ok: boolean
  size: number
  verified: boolean
}

export interface NamespaceMount {
  driveId: string
  cloudType: string
  name: string
  uri: string
  authType: string
  serverSide: boolean
  capabilities: string[]
}

export interface NamespaceSearchResult {
  query: string
  results: Array<{
    driveId: string
    cloudType: string
    driveName: string
    path: string
    uri: string
    name: string
    isFolder: boolean
    size: number
    modified: string
    type: string
  }>
  total: number
  limit: number
  offset: number
  hasMore: boolean
  searched: number
  errors: Array<{ driveId: string; cloudType: string; code: string; message: string }>
}

export interface NamespaceReadResult {
  uri: string
  driveId: string
  cloudType: string
  path: string
  content: string
}

export interface NamespaceCopyResult {
  ok: boolean
  size: number
  verified: boolean
  relayed: boolean
  checksum?: { algorithm: 'sha256'; value: string }
  hashVerified?: boolean
  source: { driveId: string; cloudType: string; path: string; uri: string }
  target: { driveId: string; cloudType: string; path: string; uri: string }
}

/** GET /api/upload-strategy：上传前协商数据面路径（v1.5.0）。 */
export interface UploadStrategy {
  cloudType: string
  driveId: string
  name: string
  uri: string
  serverSide: boolean
  size: number | null
  strategy:
    | 'transfer-session'
    | 'presigned-direct'
    | 'client-direct'
    | 'gateway-relay'
    | 'unsupported'
  chunked: boolean | null
  requiresComplete: boolean
  verifiesSize: boolean
  supportsResume: boolean
  maxSingleRequestBytes: number | null
  fits: boolean | null
  endpoints: { create: string | null; complete: string | null }
  note: string
}

/** POST /api/leases：60 秒单请求租约（v1.6.0）。 */
export interface CloudLease {
  leaseId: string
  cloudType: string
  driveId: string | null
  operation: 'download' | 'upload'
  path: string
  method: string
  url: string
  headers?: Record<string, string>
  ttlSeconds: number
  expiresAt: string
  singleUse: boolean
  traceId: string
  note?: string
}

export class UgloApiClient {
  private baseUrl: string
  private apiKey: string

  constructor(baseUrl?: string, apiKey?: string) {
    const config = loadConfig()
    this.baseUrl = (baseUrl || config.apiUrl).replace(/\/+$/, '')
    this.apiKey = apiKey || config.apiKey
  }

  hasCredentials(): boolean {
    return Boolean(this.apiKey)
  }

  private async rawRequest(method: string, path: string, body?: any, timeoutMs?: number): Promise<ProxyResponse> {
    const url = `${this.baseUrl}${path}`
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }

    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`
    }

    const controller = timeoutMs ? new AbortController() : null
    const timer = controller ? setTimeout(() => controller.abort(new Error('request timeout')), timeoutMs) : null

    let res: Response
    try {
      res = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller?.signal,
      })
    } catch (e) {
      // 网络/超时统一为 DriveError(NETWORK)，上层无需区分 fetch 的异常形态
      throw normalizeDriveError(e, { provider: 'server', operation: `${method} ${path}` })
    } finally {
      if (timer) clearTimeout(timer)
    }

    const text = await res.text().catch(() => '')
    let data: any = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = null
      }
    }
    return { status: res.status, data, text, headers: res.headers }
  }

  private async request(method: string, path: string, body?: any, timeoutMs?: number): Promise<any> {
    const { status, data, text, headers } = await this.rawRequest(method, path, body, timeoutMs)

    if (status < 200 || status >= 300) {
      const detail = (data && (data.error || data.message)) || text.slice(0, 200)
      const serverCode = data?.code ?? data?.error_code ?? data?.errorCode
      throw normalizeDriveError(
        { message: `Uglo API error (${status}): ${detail}`, status },
        {
          provider: 'server',
          operation: `${method} ${path}`,
          serverCode: typeof serverCode === 'string' ? serverCode : undefined,
          retryAfterMs: parseRetryAfter(headers?.get('retry-after')),
          details: data,
        }
      )
    }

    return data ?? {}
  }

  async createOAuthSession(cloudType: string): Promise<{ sessionId: string; authorizeUrl: string }> {
    return this.request('GET', `/api/oauth/${encodeURIComponent(cloudType)}/authorize`)
  }

  async getAuthorizedDrives(): Promise<{ drives: DriveInstance[] }> {
    return this.request('GET', '/api/drives')
  }

  /** 取某个存储实例的凭证（服务端加密托管 → 客户端数据面直连）。 */
  async getDriveCredential(id: string): Promise<DriveCredentialResponse> {
    return this.request('GET', `/api/drives/${encodeURIComponent(id)}/credential`)
  }

  /** 新建 keys 类实例（S3/WebDAV）；same cloudType 可重复调用。 */
  async createDriveInstance(input: {
    cloudType: string
    name: string
    config: Record<string, string>
    credentials: Record<string, string>
  }): Promise<{ drive: DriveInstance }> {
    return this.request('POST', '/api/drives', input)
  }

  /**
   * 服务端云盘目录（权威来源）。服务端上线新 provider 后自动出现；
   * 拉取失败由调用方（DriveCatalog）降级为本地 keys 类型。
   */
  async getDriveTypes(): Promise<{ drives: DriveTypeMeta[] }> {
    return this.request('GET', '/api/drive-types', undefined, 10000)
  }

  /** Cookie 类凭证保存到服务端（与 Web 控制台 PUT /api/drives/{type} 一致） */
  async saveDriveCookie(cloudType: string, cookie: string): Promise<any> {
    return this.request('PUT', `/api/drives/${encodeURIComponent(cloudType)}`, { cookie })
  }

  /** 断开服务端连接；参数可为实例 id（优先）或旧版 cloudType。 */
  async deleteDrive(idOrType: string): Promise<any> {
    return this.request('DELETE', `/api/drives/${encodeURIComponent(idOrType)}`)
  }

  /** 传输会话：服务端签发短期直链/票据，客户端负责搬字节（v1.4.2 起，v1.4.3 分片）。 */
  async createTransfer(input: {
    type: string
    op: 'download' | 'upload'
    path: string
    size?: number
    driveId?: string
    approvalId?: string
    /** 百度 precreate 需要每 4 MiB 块的 MD5 */
    partDigests?: string[]
  }): Promise<CreatedTransfer> {
    return this.request('POST', '/api/transfers', input, 60_000)
  }

  /** 续传：重签票据并取回厂商侧已上传分片（v1.4.4）。 */
  async getTransfer(id: string): Promise<RefreshedTransfer> {
    return this.request('GET', `/api/transfers/${encodeURIComponent(id)}`, undefined, 30_000)
  }

  /** 上传完成校验：服务端读取厂商 metadata 核对大小，分片上传时同时执行 commit/complete。 */
  async completeTransfer(id: string, proof?: UploadProof): Promise<CompletedTransfer> {
    return this.request(
      'POST',
      `/api/transfers/${encodeURIComponent(id)}/complete`,
      proof,
      60_000
    )
  }

  /** 统一命名空间：当前账号下所有存储实例的稳定 uglo:// 地址（v1.5.0）。 */
  async listNamespace(): Promise<{ mounts: NamespaceMount[]; total: number }> {
    return this.request('GET', '/api/namespace')
  }

  /** 跨盘搜索：一次覆盖所有已连接且服务端可用的 provider。 */
  async searchNamespace(query: string, limit = 20, offset = 0): Promise<NamespaceSearchResult> {
    const qs = new URLSearchParams({
      query,
      limit: String(limit),
      offset: String(offset),
    }).toString()
    return this.request('GET', `/api/namespace/search?${qs}`)
  }

  /** 命名空间读取：用 uglo://<driveId>/<path> 直接读取文件（v1.8.0）。 */
  async readNamespaceFile(uri: string, maxLength?: number): Promise<NamespaceReadResult> {
    const qs = new URLSearchParams({ uri })
    if (maxLength !== undefined) qs.set('maxLength', String(maxLength))
    return this.request('GET', `/api/namespace/read?${qs.toString()}`)
  }

  /** 跨盘复制：服务端原生 copy 或 ≤100 MiB 单请求中继（v1.5.0）。 */
  async copyAcrossDrives(input: {
    sourceUri?: string
    targetUri?: string
    source?: { driveId?: string; cloudType?: string; path: string }
    target?: { driveId?: string; cloudType?: string; path: string }
    overwrite?: boolean
    approvalId?: string
  }): Promise<NamespaceCopyResult> {
    return this.request('POST', '/api/namespace/copy', input, 10 * 60_000)
  }

  /** 统一预签名直传协商：返回该盘应走的数据面策略（v1.5.0）。 */
  async getUploadStrategy(input: {
    cloudType: string
    driveId?: string
    size?: number
  }): Promise<UploadStrategy> {
    const qs = new URLSearchParams({ cloudType: input.cloudType })
    if (input.driveId) qs.set('driveId', input.driveId)
    if (input.size !== undefined) qs.set('size', String(input.size))
    return this.request('GET', `/api/upload-strategy?${qs.toString()}`)
  }

  /**
   * 按请求换取短期作用域租约（v1.6.0）：60 秒、单方法单路径，
   * S3 返回预签名直连 URL；治理、审批、配额与审计仍在网关执行。
   */
  async requestLease(input: {
    cloudType: string
    operation: 'download' | 'upload'
    path: string
    driveId?: string
    size?: number
    approvalId?: string
  }): Promise<CloudLease> {
    return this.request('POST', '/api/leases', input)
  }

  /**
   * 直连数据面计量（v1.9.0）：本地 S3/WebDAV 已完成字节传输后回传审计事件。
   * 只记录用量与预算，不改变操作结果；调用方应 best-effort 处理失败。
   */
  async reportDirectUsage(input: {
    cloudType: string
    driveId?: string
    operation:
      | 'read'
      | 'write'
      | 'download'
      | 'upload-url'
      | 'copy'
      | 'move'
      | 'rename'
      | 'delete'
      | 'folder'
      | 'share'
    path: string
    toPath?: string
    bytes: number
    traceId?: string
  }): Promise<{ ok: boolean; duplicate: boolean; traceId: string; eventId?: string }> {
    return this.request('POST', '/api/audit/direct', input, 10_000)
  }

  /**
   * 服务端文件代理（v1 契约，端点定义见 src/drives/remote.ts）。
   * 返回原始 status/data，由 RemoteDrive 做错误归一化。
   */
  async fsProxy(
    cloudType: string,
    op: string,
    opts?: { query?: Record<string, string>; body?: any; timeoutMs?: number }
  ): Promise<ProxyResponse> {
    const method = opts?.body !== undefined ? 'POST' : 'GET'
    const qs = opts?.query ? `?${new URLSearchParams(opts.query).toString()}` : ''
    return this.rawRequest(method, `/api/fs/${encodeURIComponent(cloudType)}/${op}${qs}`, opts?.body, opts?.timeoutMs ?? 30000)
  }
}
