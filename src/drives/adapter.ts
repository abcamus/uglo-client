import type { CloudDrive, DriveCapability } from './types.js';

/**
 * 厂商无关的错误码。上层（MCP 工具 / CLI）据此决定提示文案与重试策略，
 * 不需要理解各厂商的错误体结构。
 */
export type DriveErrorCode =
  | 'AUTH_REQUIRED'
  | 'PERMISSION_DENIED'
  | 'APPROVAL_REQUIRED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'TRANSFER_EXPIRED'
  | 'RATE_LIMITED'
  | 'NOT_SUPPORTED'
  | 'INVALID_ARGUMENT'
  | 'QUOTA_EXCEEDED'
  | 'NETWORK'
  | 'PROVIDER_ERROR';

/** 默认是否可重试：限流与网络抖动可重试，其余需先修正条件。 */
const RETRIABLE: Record<DriveErrorCode, boolean> = {
  AUTH_REQUIRED: false,
  PERMISSION_DENIED: false,
  APPROVAL_REQUIRED: false,
  NOT_FOUND: false,
  CONFLICT: false,
  TRANSFER_EXPIRED: false,
  RATE_LIMITED: true,
  NOT_SUPPORTED: false,
  INVALID_ARGUMENT: false,
  QUOTA_EXCEEDED: false,
  NETWORK: true,
  PROVIDER_ERROR: false,
};

export interface DriveErrorContext {
  provider?: string;
  operation?: string;
  status?: number;
  /** 服务端/厂商返回的错误码（如 AUTH_EXPIRED、PROVIDER_UNAVAILABLE），用于稳定映射。 */
  serverCode?: string;
  /** 服务端 Retry-After 换算出的等待毫秒数。 */
  retryAfterMs?: number;
  details?: unknown;
  cause?: unknown;
}

export interface DriveErrorInit extends DriveErrorContext {
  code: DriveErrorCode;
  message: string;
  retriable?: boolean;
}

/** 统一的云存储错误：携带稳定错误码、来源 provider/操作与可重试标记。 */
export class DriveError extends Error {
  readonly code: DriveErrorCode;
  readonly provider?: string;
  readonly operation?: string;
  readonly status?: number;
  readonly serverCode?: string;
  readonly retryAfterMs?: number;
  readonly retriable: boolean;
  readonly details?: unknown;

  constructor(init: DriveErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = 'DriveError';
    this.code = init.code;
    this.provider = init.provider;
    this.operation = init.operation;
    this.status = init.status;
    this.serverCode = init.serverCode;
    this.retryAfterMs = init.retryAfterMs;
    this.retriable = init.retriable ?? RETRIABLE[init.code];
    this.details = init.details;
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      provider: this.provider,
      operation: this.operation,
      status: this.status,
      ...(this.serverCode === undefined ? {} : { serverCode: this.serverCode }),
      ...(this.retryAfterMs === undefined ? {} : { retryAfterMs: this.retryAfterMs }),
      retriable: this.retriable,
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}

/** 构造 DriveError 的统一入口。 */
export function driveError(code: DriveErrorCode, message: string, ctx: DriveErrorContext = {}): DriveError {
  return new DriveError({ code, message, ...ctx });
}

const STATUS_TO_CODE: Record<number, DriveErrorCode> = {
  400: 'INVALID_ARGUMENT',
  401: 'AUTH_REQUIRED',
  403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  410: 'TRANSFER_EXPIRED',
  412: 'CONFLICT',
  429: 'RATE_LIMITED',
  501: 'NOT_SUPPORTED',
  507: 'QUOTA_EXCEEDED',
};

/**
 * 服务端契约错误码（AGENTS/服务端任务 §4）→ DriveErrorCode。
 * 服务端码优先于 HTTP 状态，保证双端语义一致。
 */
const SERVER_CODE_TO_DRIVE: Record<string, DriveErrorCode> = {
  AUTH_EXPIRED: 'AUTH_REQUIRED',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  UNAUTHORIZED: 'AUTH_REQUIRED',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  FORBIDDEN: 'PERMISSION_DENIED',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  TRANSFER_EXPIRED: 'TRANSFER_EXPIRED',
  RATE_LIMITED: 'RATE_LIMITED',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  UNSUPPORTED: 'NOT_SUPPORTED',
  NOT_SUPPORTED: 'NOT_SUPPORTED',
  NOT_IMPLEMENTED: 'NOT_SUPPORTED',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NETWORK: 'NETWORK',
  PROVIDER_ERROR: 'PROVIDER_ERROR',
  PROVIDER_UNAVAILABLE: 'PROVIDER_ERROR',
};

/** 将 Retry-After（秒数或 HTTP 日期）换算为毫秒；非法值返回 undefined。 */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  const raw = String(value ?? '').trim();
  if (!raw) return undefined;
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.max(0, Math.round(Number(raw) * 1000));
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** 无 HTTP 状态码时的消息兜底分类（本地适配器普遍只抛 message）。 */
function classifyByMessage(message: string): DriveErrorCode | null {
  const m = message.toLowerCase();
  if (/cannot reach|fetch failed|network error|request timeout|timed out|econn|enotfound|etimedout/.test(m)) return 'NETWORK';
  if (/coming soon|not (?:live|available|implemented|supported)|501/.test(m)) return 'NOT_SUPPORTED';
  if (/rate limit|too many|429/.test(m)) return 'RATE_LIMITED';
  if (/quota|storage full|insufficient storage|507/.test(m)) return 'QUOTA_EXCEEDED';
  if (/permission denied|access denied|forbidden/.test(m)) return 'PERMISSION_DENIED';
  if (/unauthori[sz]ed|not connected|authorization expired|login failed|invalidaccesskeyid|signaturedoesnotmatch|auth/.test(m)) return 'AUTH_REQUIRED';
  if (/not found|nosuchkey|nosuchbucket|path not found|source not found|target parent not found|404/.test(m)) return 'NOT_FOUND';
  if (/already exists|conflict/.test(m)) return 'CONFLICT';
  return null;
}

/**
 * 将任意异常归一化为 DriveError。已是 DriveError 的原样返回；
 * 优先按服务端错误码，其次按 HTTP 状态码，最后按消息特征兜底。
 */
export function normalizeDriveError(input: unknown, ctx: DriveErrorContext = {}): DriveError {
  if (input instanceof DriveError) return input;

  const err = input as { message?: unknown; name?: unknown; status?: unknown; code?: unknown } | null | undefined;
  const rawMessage = typeof err?.message === 'string' ? err.message : String(input ?? 'unknown error');
  const message = rawMessage || 'unknown error';
  const status = ctx.status ?? (typeof err?.status === 'number' ? (err.status as number) : undefined);
  const serverCode = ctx.serverCode
    ?? (typeof err?.code === 'string' && SERVER_CODE_TO_DRIVE[err.code as string] ? String(err.code) : undefined);

  if (serverCode && SERVER_CODE_TO_DRIVE[serverCode]) {
    const code = SERVER_CODE_TO_DRIVE[serverCode];
    const retriable = serverCode === 'PROVIDER_UNAVAILABLE' ? true : RETRIABLE[code];
    return new DriveError({ code, message, ...ctx, serverCode, status, retriable, cause: input });
  }

  if (status !== undefined) {
    const code = STATUS_TO_CODE[status] ?? 'PROVIDER_ERROR';
    // 5xx 视为瞬时故障可重试；其余按错误码默认值
    const retriable = code === 'PROVIDER_ERROR' ? status >= 500 : RETRIABLE[code];
    return new DriveError({ code, message, ...ctx, status, retriable, cause: input });
  }

  const byMessage = classifyByMessage(message);
  if (byMessage) {
    return new DriveError({ code: byMessage, message, ...ctx, cause: input });
  }
  return new DriveError({ code: 'PROVIDER_ERROR', message, ...ctx, cause: input });
}

export function isDriveError(input: unknown): input is DriveError {
  return input instanceof DriveError;
}

/** 全部能力，按契约声明顺序排列。 */
export const ALL_CAPABILITIES: readonly DriveCapability[] = [
  'auth', 'list', 'search', 'read', 'write', 'move', 'copy', 'delete', 'share', 'metadata', 'quota', 'watch',
];

/** 所有适配器都必须实现的核心能力。 */
export const CORE_CAPABILITIES: readonly DriveCapability[] = [
  'auth', 'list', 'search', 'read', 'write', 'move', 'delete',
];

/** 按需可选的高级能力。 */
export const OPTIONAL_CAPABILITIES: readonly DriveCapability[] = [
  'copy', 'share', 'metadata', 'quota', 'watch',
];

/** 能力与代表性方法的映射；方法存在即认为该能力可用。 */
const CAPABILITY_METHODS: Record<DriveCapability, string> = {
  auth: 'login',
  list: 'listFiles',
  search: 'searchFiles',
  read: 'readFile',
  write: 'uploadFile',
  move: 'moveFile',
  copy: 'copyFile',
  delete: 'deleteFile',
  share: 'shareFile',
  metadata: 'getMetadata',
  quota: 'getQuota',
  watch: 'watch',
};

type MethodBag = Record<string, unknown>;

/**
 * 计算适配器实际支持的能力：
 * - 适配器显式声明了 `capabilities` 时，以声明为准，但仍要求对应方法存在；
 * - 未声明时，依据已实现的方法推断（核心能力 + 已实现的可选能力）。
 */
export function capabilitiesOf(drive: CloudDrive): Set<DriveCapability> {
  const declared = drive.capabilities;
  const bag = drive as unknown as MethodBag;
  const result = new Set<DriveCapability>();
  for (const cap of ALL_CAPABILITIES) {
    if (typeof bag[CAPABILITY_METHODS[cap]] !== 'function') continue;
    if (declared && !declared.has(cap)) continue;
    result.add(cap);
  }
  return result;
}

export function supports(drive: CloudDrive, capability: DriveCapability): boolean {
  return typeof (drive as unknown as MethodBag)[CAPABILITY_METHODS[capability]] === 'function'
    && (!drive.capabilities || drive.capabilities.has(capability));
}

/** 调用前的能力守卫：不支持时抛 NOT_SUPPORTED，而不是让方法缺失导致 TypeError。 */
export function requireCapability(drive: CloudDrive, capability: DriveCapability): void {
  if (!supports(drive, capability)) {
    throw driveError('NOT_SUPPORTED', `${drive.type}: capability '${capability}' is not supported by this provider`, {
      provider: drive.type,
      operation: capability,
    });
  }
}
