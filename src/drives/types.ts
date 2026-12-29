export interface FileItem {
  id: string;
  path: string;
  name: string;
  type: string;
  isFolder: boolean;
  size: number;
  modified: string;
}

export interface Pagination {
  total: number;
  returned: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number | null;
  /** 基于游标的适配器（S3 continuation-token 等）返回的不透明续传游标。 */
  nextCursor?: string | null;
}

export interface ListResult {
  files: FileItem[];
  pagination: Pagination;
}

export interface AccountInfo {
  username: string;
  userId: string;
  vipLevel: string;
  storage: {
    total: number;
    used: number;
    free: number;
  };
}

/**
 * Provider Adapter 的统一能力集合。适配器只需实现自己具备的操作，
 * 未实现的能力调用方通过能力探针判断后再调用，不支持的调用统一抛
 * `DriveError(NOT_SUPPORTED)`（见 adapter.ts）。
 */
export type DriveCapability =
  | 'auth'
  | 'list'
  | 'search'
  | 'read'
  | 'write'
  | 'move'
  | 'copy'
  | 'delete'
  | 'share'
  | 'metadata'
  | 'quota'
  | 'watch';

/** 比 FileItem 更完整的元数据，支持 metadata 能力的适配器返回。 */
export interface FileMetadata extends FileItem {
  mimeType?: string;
  created?: string;
  etag?: string;
  contentHash?: string;
  owner?: string;
  extra?: Record<string, unknown>;
}

/** 可更新元数据字段；重命名/移动请走 moveFile / renameFile。 */
export interface MetadataPatch {
  name?: string;
  mimeType?: string;
  extra?: Record<string, unknown>;
}

/** 配额快照；数值为 null 表示厂商未提供该项（区别于 0）。 */
export interface QuotaInfo {
  total: number | null;
  used: number | null;
  free: number | null;
  unlimited?: boolean;
  trashed?: number;
}

export type ShareRole = 'view' | 'edit' | 'comment';

export interface ShareOptions {
  role?: ShareRole;
  /** 链接有效期（秒）；缺省沿用厂商默认。 */
  expiresIn?: number;
  password?: string;
}

export interface ShareResult {
  url: string;
  role: ShareRole;
  expiresAt?: string | null;
  passwordProtected?: boolean;
}

export type ChangeType = 'created' | 'updated' | 'moved' | 'deleted';

export interface WatchEvent {
  type: ChangeType;
  path: string;
  /** moved 事件的来源路径。 */
  fromPath?: string;
  item?: FileMetadata;
  at: string;
}

export interface WatchOptions {
  path?: string;
  recursive?: boolean;
  /** 上次轮询游标；缺省从当前时刻开始。 */
  cursor?: string | null;
  intervalMs?: number;
}

/**
 * 轮询式变更订阅。客户端不依赖厂商 webhook：各适配器把厂商变更源
 * （S3 列表 diff、Graph delta、服务端 watch）归一化为 next()，上层统一消费。
 */
export interface WatchSubscription {
  readonly cursor: string | null;
  next(): Promise<{ events: WatchEvent[]; cursor: string | null }>;
  close(): Promise<void>;
}

export interface DriveProvider {
  type: string;
  displayName: string;
  authType: 'oauth' | 'cookie' | 'keys';
  envPrefix: string;
  display: {
    icon: string;
    color: string;
  };
  /** provider 宣称支持的能力，用于工具/文档展示；缺省按适配器已实现方法推断。 */
  capabilities?: readonly DriveCapability[];
}

/**
 * 统一 Provider Adapter 契约：屏蔽各厂商鉴权、分页、限流与错误语义差异的
 * 唯一客户端入口。核心操作必选，高级能力（copy / share / metadata /
 * quota / watch）按需可选，调用前用 adapter.ts 的 `supports()` 判断。
 */
export interface CloudDrive {
  readonly type: string;
  /** 显式声明支持的能力；缺省由 `capabilitiesOf()` 依据已实现方法推断。 */
  readonly capabilities?: ReadonlySet<DriveCapability>;

  // 生命周期 / 鉴权
  isLoggedIn(): boolean;
  login(): Promise<void>;
  logout(): Promise<void>;
  /** keys 类适配器（S3/WebDAV）用完整凭证配置 */
  setCredentials?(account: any): void;

  // 核心文件操作
  listFiles(path: string, limit?: number, offset?: number): Promise<ListResult>;
  searchFiles(query: string, limit?: number, offset?: number): Promise<ListResult>;
  readFile(path: string, maxLength?: number): Promise<string>;
  getDownloadUrl(path: string, expiresIn?: number): Promise<string>;
  uploadFile(path: string, content: string): Promise<boolean>;

  getAccountInfo(): Promise<AccountInfo>;
  createFolder(path: string): Promise<boolean>;
  deleteFile(path: string): Promise<boolean>;
  moveFile(fromPath: string, toPath: string): Promise<boolean>;
  renameFile(path: string, newName: string): Promise<boolean>;

  // 可选高级能力（未实现即视为不支持，调用前先判断）
  copyFile?(fromPath: string, toPath: string): Promise<boolean>;
  shareFile?(path: string, options?: ShareOptions): Promise<ShareResult>;
  getMetadata?(path: string): Promise<FileMetadata>;
  setMetadata?(path: string, patch: MetadataPatch): Promise<boolean>;
  getQuota?(): Promise<QuotaInfo>;
  watch?(options?: WatchOptions): Promise<WatchSubscription>;
  /** 签发可直接 PUT 的预签名上传 URL（数据面直连厂商）。 */
  getUploadUrl?(path: string, expiresIn?: number): Promise<string>;
  /** 从本机文件路径流式上传（大文件分片，内存占用有界）。 */
  uploadFileFromPath?(path: string, localPath: string): Promise<boolean>;
  /** 将远端文件流式下载到本机路径，返回字节数（无法预签名的厂商使用）。 */
  downloadToFile?(path: string, localPath: string): Promise<number>;
}

/** CloudDrive 的语义别名，表示「统一 Provider Adapter」。 */
export type ProviderAdapter = CloudDrive;
