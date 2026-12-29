import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DriveError,
  driveError,
  normalizeDriveError,
  isDriveError,
  parseRetryAfter,
  capabilitiesOf,
  supports,
  requireCapability,
  ALL_CAPABILITIES,
  CORE_CAPABILITIES,
  OPTIONAL_CAPABILITIES,
} from '../dist/drives/adapter.js'

// 具备全部核心方法的最小适配器桩；可通过 extra 增补可选方法或 capabilities。
function fakeDrive(extra = {}) {
  return {
    type: 'fake',
    isLoggedIn() { return true },
    async login() {},
    async logout() {},
    async listFiles() { return { files: [], pagination: {} } },
    async searchFiles() { return { files: [], pagination: {} } },
    async readFile() { return '' },
    async getDownloadUrl() { return 'https://x/y' },
    async uploadFile() { return true },
    async getAccountInfo() { return { username: '', userId: '', vipLevel: '', storage: { total: 0, used: 0, free: 0 } } },
    async createFolder() { return true },
    async deleteFile() { return true },
    async moveFile() { return true },
    async renameFile() { return true },
    ...extra,
  }
}

test('driveError carries code and default retriable flag', () => {
  const notFound = driveError('NOT_FOUND', 'gone', { provider: 's3', operation: 'readFile' })
  assert.ok(notFound instanceof DriveError)
  assert.equal(notFound.code, 'NOT_FOUND')
  assert.equal(notFound.retriable, false)
  assert.equal(notFound.provider, 's3')

  const limited = driveError('RATE_LIMITED', 'slow down')
  assert.equal(limited.retriable, true)

  const override = new DriveError({ code: 'PROVIDER_ERROR', message: 'x', retriable: true })
  assert.equal(override.retriable, true)
})

test('DriveError.toJSON exposes the stable shape', () => {
  const json = driveError('AUTH_REQUIRED', 'connect first', { provider: 'onedrive', status: 401 }).toJSON()
  assert.deepEqual(json, {
    name: 'DriveError',
    code: 'AUTH_REQUIRED',
    message: 'connect first',
    provider: 'onedrive',
    operation: undefined,
    status: 401,
    retriable: false,
  })
})

test('normalizeDriveError maps server contract error codes before HTTP status', () => {
  const expired = normalizeDriveError({ message: 'expired', status: 500, code: 'AUTH_EXPIRED' }, { provider: 'server' })
  assert.equal(expired.code, 'AUTH_REQUIRED')
  assert.equal(expired.serverCode, 'AUTH_EXPIRED')
  assert.equal(expired.retriable, false)

  const unavailable = normalizeDriveError({ message: 'down', status: 200, code: 'PROVIDER_UNAVAILABLE' })
  assert.equal(unavailable.code, 'PROVIDER_ERROR')
  assert.equal(unavailable.retriable, true, 'provider unavailable is transient')

  const unsupported = normalizeDriveError({ message: 'nope' }, { serverCode: 'UNSUPPORTED' })
  assert.equal(unsupported.code, 'NOT_SUPPORTED')

  const approval = normalizeDriveError({ message: 'approve', status: 403, code: 'APPROVAL_REQUIRED' })
  assert.equal(approval.code, 'APPROVAL_REQUIRED')
  assert.equal(approval.retriable, false)
})

test('parseRetryAfter handles seconds and HTTP dates', () => {
  assert.equal(parseRetryAfter('2'), 2000)
  assert.equal(parseRetryAfter('0.5'), 500)
  assert.equal(parseRetryAfter('later'), undefined)
  assert.equal(parseRetryAfter(null), undefined)
  const now = Date.parse('2026-01-01T00:00:00Z')
  assert.equal(parseRetryAfter(new Date(now + 3000).toUTCString(), now), 3000)
  assert.equal(parseRetryAfter(new Date(now - 3000).toUTCString(), now), 0)
})

test('DriveError keeps retryAfterMs in JSON output', () => {
  const err = driveError('RATE_LIMITED', 'slow down', { retryAfterMs: 1500, serverCode: 'RATE_LIMITED' })
  assert.equal(err.retryAfterMs, 1500)
  assert.deepEqual(err.toJSON(), {
    name: 'DriveError',
    code: 'RATE_LIMITED',
    message: 'slow down',
    provider: undefined,
    operation: undefined,
    status: undefined,
    serverCode: 'RATE_LIMITED',
    retryAfterMs: 1500,
    retriable: true,
  })
})

test('normalizeDriveError passes through an existing DriveError', () => {
  const original = driveError('NOT_FOUND', 'nope')
  assert.equal(normalizeDriveError(original, { provider: 'x' }), original)
})

test('normalizeDriveError maps HTTP status codes', () => {
  const cases = [
    [400, 'INVALID_ARGUMENT', false],
    [401, 'AUTH_REQUIRED', false],
    [403, 'PERMISSION_DENIED', false],
    [404, 'NOT_FOUND', false],
    [409, 'CONFLICT', false],
    [429, 'RATE_LIMITED', true],
    [501, 'NOT_SUPPORTED', false],
    [507, 'QUOTA_EXCEEDED', false],
    [500, 'PROVIDER_ERROR', true],
    [502, 'PROVIDER_ERROR', true],
  ]
  for (const [status, code, retriable] of cases) {
    const err = normalizeDriveError({ message: `http ${status}`, status }, { provider: 'p', operation: 'op' })
    assert.equal(err.code, code, `status ${status}`)
    assert.equal(err.retriable, retriable, `retriable for ${status}`)
    assert.equal(err.status, status)
    assert.equal(err.provider, 'p')
    assert.equal(err.operation, 'op')
  }
})

test('normalizeDriveError classifies plain errors by message', () => {
  const cases = [
    ['S3: cannot reach endpoint (fetch failed)', 'NETWORK', true],
    ['Google Drive: file proxy is not live on the server yet (Coming Soon).', 'NOT_SUPPORTED', false],
    ['OneDrive: rate limited, please retry later.', 'RATE_LIMITED', true],
    ['Baidu: quota exceeded', 'QUOTA_EXCEEDED', false],
    ['S3: access denied — check keys', 'PERMISSION_DENIED', false],
    ['Google Drive: drive is not connected or authorization expired', 'AUTH_REQUIRED', false],
    ['OneDrive: path not found: /nope', 'NOT_FOUND', false],
    ['folder already exists', 'CONFLICT', false],
    ['something odd happened', 'PROVIDER_ERROR', false],
  ]
  for (const [message, code, retriable] of cases) {
    const err = normalizeDriveError(new Error(message))
    assert.equal(err.code, code, message)
    assert.equal(err.retriable, retriable, message)
    assert.ok(isDriveError(err))
  }
})

test('capabilities are inferred from implemented methods', () => {
  const base = capabilitiesOf(fakeDrive())
  assert.deepEqual([...base].sort(), [...CORE_CAPABILITIES].sort())
  for (const cap of OPTIONAL_CAPABILITIES) assert.equal(base.has(cap), false, cap)

  const withCopy = capabilitiesOf(fakeDrive({ copyFile: async () => true, getMetadata: async () => ({}) }))
  assert.equal(withCopy.has('copy'), true)
  assert.equal(withCopy.has('metadata'), true)
  assert.equal(withCopy.has('share'), false)
})

test('explicit capabilities are an upper bound and still require the method', () => {
  const declared = new Set(['list', 'copy'])
  const drive = fakeDrive({ capabilities: declared, copyFile: async () => true, shareFile: async () => ({}) })
  const caps = capabilitiesOf(drive)
  assert.deepEqual([...caps].sort(), ['copy', 'list'])

  // 声明了 share 却没实现方法 → 不认为支持
  const lying = fakeDrive({ capabilities: new Set(['share']) })
  assert.equal(capabilitiesOf(lying).has('share'), false)
  assert.equal(supports(lying, 'share'), false)
})

test('supports and requireCapability guard optional operations', () => {
  const drive = fakeDrive()
  assert.equal(supports(drive, 'read'), true)
  assert.equal(supports(drive, 'watch'), false)
  assert.doesNotThrow(() => requireCapability(drive, 'list'))

  assert.throws(() => requireCapability(drive, 'watch'), (e) => {
    assert.ok(e instanceof DriveError)
    assert.equal(e.code, 'NOT_SUPPORTED')
    assert.match(e.message, /watch/)
    return true
  })
})

test('ALL_CAPABILITIES is the union of core and optional', () => {
  assert.deepEqual([...CORE_CAPABILITIES, ...OPTIONAL_CAPABILITIES].sort(), [...ALL_CAPABILITIES].sort())
  assert.equal(new Set(ALL_CAPABILITIES).size, ALL_CAPABILITIES.length, 'no duplicate capabilities')
})
