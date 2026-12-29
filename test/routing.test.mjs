import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DriveRegistry } from '../dist/drives/index.js'
import { executeDataTool } from '../dist/tools/files.js'

const ALIYUN = { type: 'aliyun', displayName: '阿里云盘', authType: 'oauth', source: 'server', status: 'live' }

function makeEnv() {
  const calls = []
  const apiClient = {
    fsProxy: async (cloudType, op, opts) => {
      calls.push({ cloudType, op, opts })
      return { status: 501, data: { error: 'not implemented' }, text: 'not implemented' }
    },
    getDriveCredential: async () => ({ drive: { id: 'aliyun-1', cloudType: 'aliyun' }, credential: { kind: 'oauth' } }),
    listNamespace: async () => ({ mounts: [], total: 0 }),
    readNamespaceFile: async (uri) => ({
      uri,
      driveId: 'aliyun-1',
      cloudType: 'aliyun',
      path: '/a.txt',
      content: 'remote',
    }),
  }
  const catalog = {
    find: async (type) => (type === 'aliyun' ? ALIYUN : null),
    types: async () => [ALIYUN],
    displayName: async () => '阿里云盘',
    hasServerCatalog: () => true,
  }
  const store = { load: async () => null }
  return { registry: new DriveRegistry(), store, apiClient, catalog, calls }
}

function clearLegacyEnv() {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('UNIDRIVE_ALIYUN_')) delete process.env[key]
  }
}

test('server-managed OAuth drives without local credentials go through /api/fs', async () => {
  clearLegacyEnv()
  const env = makeEnv()
  const res = await executeDataTool('list_cloud_files', { cloudType: 'aliyun', path: '/' }, env.registry, env.store, env.apiClient, env.catalog)

  assert.equal(res.isError, true)
  const payload = JSON.parse(res.content[0].text)
  assert.equal(payload.code, 'NOT_SUPPORTED')
  assert.match(payload.error, /Coming Soon/)
  assert.match(payload.error, /\/api\/fs\/aliyun/)
  assert.equal(env.calls.length, 1)
  assert.equal(env.calls[0].cloudType, 'aliyun')
  assert.equal(env.calls[0].op, 'list')
})

test('server-managed drive addressed by driveId also routes to /api/fs', async () => {
  clearLegacyEnv()
  const env = makeEnv()
  const res = await executeDataTool(
    'list_cloud_files',
    { cloudType: 'aliyun', driveId: 'aliyun-instance-1', path: '/' },
    env.registry,
    env.store,
    env.apiClient,
    env.catalog,
  )

  assert.equal(res.isError, true)
  assert.equal(env.calls[0]?.cloudType, 'aliyun')
  assert.equal(env.calls[0]?.op, 'list')
})

test('cloudType is required for every data tool', async () => {
  const env = makeEnv()
  const res = await executeDataTool('list_cloud_files', { path: '/' }, env.registry, env.store, env.apiClient, env.catalog)

  assert.equal(res.isError, true)
  const payload = JSON.parse(res.content[0].text)
  assert.equal(payload.code, 'INVALID_ARGUMENT')
  assert.match(payload.error, /cloudType is required/)
  assert.equal(env.calls.length, 0)
})

test('unknown types are rejected once the gateway catalog is loaded', async () => {
  const env = makeEnv()
  const res = await executeDataTool('list_cloud_files', { cloudType: 'nope', path: '/' }, env.registry, env.store, env.apiClient, env.catalog)

  assert.equal(res.isError, true)
  const payload = JSON.parse(res.content[0].text)
  assert.match(payload.error, /Unsupported cloud type/)
  assert.equal(env.calls.length, 0)
})

test('read_cloud_file accepts uglo:// for a local keys drive', async () => {
  const env = makeEnv()
  const reads = []
  env.registry.addDrive('s3', {
    type: 's3',
    isLoggedIn: () => true,
    login: async () => {},
    readFile: async (path, maxLength) => {
      reads.push({ path, maxLength })
      return `local:${path}`
    },
  })

  const res = await executeDataTool(
    'read_cloud_file',
    { uri: 'uglo://s3/docs/a%20b.txt', maxLength: 64 },
    env.registry,
    env.store,
    env.apiClient,
    env.catalog,
  )

  assert.notEqual(res.isError, true, res.content?.[0]?.text)
  const payload = JSON.parse(res.content[0].text)
  assert.equal(payload.content, 'local:/docs/a b.txt')
  assert.equal(payload.cloudType, 's3')
  assert.equal(payload.path, '/docs/a b.txt')
  assert.deepEqual(reads, [{ path: '/docs/a b.txt', maxLength: 64 }])
})

test('read_cloud_file with a gateway-only uri uses /api/namespace/read', async () => {
  const env = makeEnv()
  const res = await executeDataTool(
    'read_cloud_file',
    { uri: 'uglo://aliyun-1/a.txt' },
    env.registry,
    env.store,
    env.apiClient,
    env.catalog,
  )

  assert.notEqual(res.isError, true, res.content?.[0]?.text)
  const payload = JSON.parse(res.content[0].text)
  assert.equal(payload.content, 'remote')
  assert.equal(payload.uri, 'uglo://aliyun-1/a.txt')
})
