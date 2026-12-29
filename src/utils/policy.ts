import { driveError } from '../drives/adapter.js'

export interface PathPolicy {
  /** 非空时，只允许这些前缀下的路径（默认全部允许）。 */
  allowedRoots: string[]
  /** 显式拒绝的前缀。 */
  deniedPrefixes: string[]
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

function normalizePrefix(value: string): string {
  const parts = String(value || '').trim().split('/').filter(Boolean)
  return parts.length ? '/' + parts.join('/') : '/'
}

function splitList(value: string | undefined): string[] {
  return String(value ?? '')
    .split(',')
    .map(v => v.trim())
    .filter(Boolean)
    .map(normalizePrefix)
}

/** 从环境变量读取路径策略：UNIDRIVE_ALLOWED_PATHS / UNIDRIVE_DENIED_PATHS（逗号分隔前缀）。 */
export function loadPathPolicy(env: NodeJS.ProcessEnv = process.env): PathPolicy {
  return {
    allowedRoots: splitList(env.UNIDRIVE_ALLOWED_PATHS),
    deniedPrefixes: splitList(env.UNIDRIVE_DENIED_PATHS),
  }
}

function withinPrefix(path: string, prefix: string): boolean {
  return prefix === '/' || path === prefix || path.startsWith(prefix + '/')
}

/**
 * 校验云端绝对路径：拒绝控制字符与 `..` 越界段，并按策略限制允许/拒绝前缀。
 * 返回原路径（不改写，保持各厂商 key 语义）。
 */
export function assertSafePath(path: unknown, opts: { operation?: string; policy?: PathPolicy } = {}): string {
  if (typeof path !== 'string' || path === '') {
    throw driveError('INVALID_ARGUMENT', `${opts.operation || 'operation'}: path must be a non-empty string`, {
      operation: opts.operation,
    })
  }
  if (CONTROL_CHARS.test(path)) {
    throw driveError('INVALID_ARGUMENT', `${opts.operation || 'operation'}: path contains control characters`, {
      operation: opts.operation,
    })
  }
  const segments = path.split('/')
  if (segments.includes('..')) {
    throw driveError('INVALID_ARGUMENT', `${opts.operation || 'operation'}: path traversal ('..') is not allowed`, {
      operation: opts.operation,
    })
  }

  const policy = opts.policy ?? loadPathPolicy()
  const normalized = normalizePrefix(path)
  if (policy.deniedPrefixes.some(prefix => withinPrefix(normalized, prefix))) {
    throw driveError('PERMISSION_DENIED', `${opts.operation || 'operation'}: path is explicitly denied by policy`, {
      operation: opts.operation,
    })
  }
  if (policy.allowedRoots.length > 0 && !policy.allowedRoots.some(root => withinPrefix(normalized, root))) {
    throw driveError('PERMISSION_DENIED', `${opts.operation || 'operation'}: path is outside the allowed roots`, {
      operation: opts.operation,
    })
  }
  return path
}

/** 校验新名称：单段、不能包含路径分隔符或遍历段。 */
export function assertSafeName(name: unknown, opts: { operation?: string } = {}): string {
  if (typeof name !== 'string' || name.trim() === '') {
    throw driveError('INVALID_ARGUMENT', `${opts.operation || 'operation'}: name must be a non-empty string`, {
      operation: opts.operation,
    })
  }
  if (name === '.' || name === '..' || /[\\/]/.test(name) || CONTROL_CHARS.test(name)) {
    throw driveError('INVALID_ARGUMENT', `${opts.operation || 'operation'}: name must be a single path segment`, {
      operation: opts.operation,
    })
  }
  return name
}
